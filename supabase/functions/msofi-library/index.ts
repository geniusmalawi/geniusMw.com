import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { embedTexts, toVectorLiteral } from "../_shared/library_embeddings.ts";
import { cleanQuery, extractBookSearchTerms } from "../_shared/msofi-search-terms.mjs";
import {
  deduplicateDriveBooks,
  isSupportedDriveBook,
  listGoogleDriveFolderTree,
  parseGoogleDriveBookFolderIds,
  rankDriveBook,
} from "../_shared/msofi-drive-library.mjs";
import {
  buildTextThumbnail,
  validatedThumbnailMime,
} from "../_shared/msofi-thumbnail.mjs";

const VECTOR_DIMENSIONS = 768;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_THUMBNAIL_BYTES = 5 * 1024 * 1024;
const LIBRARY_THUMBNAIL_BUCKET = "msofi-library-thumbnails";
const MAX_PDF_PAGES = 250;
const MAX_EXTRACTED_CHARS = 1_500_000;
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const DRIVE_API = "https://www.googleapis.com/drive/v3";
const ALLOWED_ORIGINS = new Set([
  "http://127.0.0.1:5500",
  "http://localhost:5500",
  "https://geniusmalawi.com",
  "https://www.geniusmalawi.com",
  "https://geniusmw-com.pages.dev",
]);

type RuntimeConfig = {
  supabaseUrl: string;
  supabaseAnonKey: string;
  supabaseServiceRoleKey: string;
  mebvSupabaseUrl: string;
  mebvServiceRoleKey: string;
  googleServiceAccountJson: string;
  geminiApiKey: string;
  embeddingModel: string;
};

function getRuntimeConfig(): RuntimeConfig {
  return {
    supabaseUrl: Deno.env.get("SUPABASE_URL") || "",
    supabaseAnonKey: Deno.env.get("SUPABASE_ANON_KEY") || "",
    supabaseServiceRoleKey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "",
    mebvSupabaseUrl: Deno.env.get("MEBV_SUPABASE_URL") || "",
    mebvServiceRoleKey: Deno.env.get("MEBV_SUPABASE_SERVICE_ROLE_KEY") || "",
    googleServiceAccountJson: Deno.env.get("GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON") || "",
    geminiApiKey: Deno.env.get("GEMINI_API_KEY") || "",
    embeddingModel: Deno.env.get("MSOFI_EMBEDDING_MODEL") || "gemini-embedding-001",
  };
}

let supabaseAdmin: ReturnType<typeof createClient> | null = null;
let mebvClient: ReturnType<typeof createClient> | null = null;

type AuthenticatedUser = {
  id: string;
  email?: string;
};

type DocumentSection = {
  pageNumber: number | null;
  text: string;
};

type LibraryDocument = {
  id: string;
  drive_file_id: string;
  title: string;
  source_provider: "mebv" | "google_drive";
  visibility: "public" | "private";
  current_revision: string | null;
  status: string;
  source_modified_at: string | null;
  source_checksum: string | null;
};

class LibraryServiceError extends Error {
  category: string;
  status: number;

  constructor(message: string, category: string, status: number) {
    super(message);
    this.name = "LibraryServiceError";
    this.category = category;
    this.status = status;
  }
}

const ALLOWED_CORS_REQUEST_HEADERS = new Set([
  "authorization",
  "apikey",
  "content-type",
  "x-client-info",
  "x-correlation-id",
  "x-supabase-api-version",
  "x-supabase-client-platform",
  "x-supabase-client-platform-version",
  "x-supabase-client-runtime",
  "x-supabase-client-runtime-version",
]);

function corsHeaders(origin: string | null, requestedHeaders = "") {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Headers": [...ALLOWED_CORS_REQUEST_HEADERS].join(", "),
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Expose-Headers": "X-Correlation-ID, Content-Disposition, Accept-Ranges, Content-Range",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin, Access-Control-Request-Headers",
  };
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    const requested = requestedHeaders.split(",").map((header) => header.trim().toLowerCase()).filter(Boolean);
    if (requested.every((header) => /^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(header))) {
      headers["Access-Control-Allow-Headers"] = [...new Set([
        ...ALLOWED_CORS_REQUEST_HEADERS,
        ...requested,
      ])].join(", ");
    }
  }
  return headers;
}

function jsonResponse(payload: unknown, status: number, origin: string | null, requestId = "") {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...corsHeaders(origin),
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...(requestId ? { "X-Correlation-ID": requestId } : {}),
    },
  });
}

function getServiceClient() {
  const config = getRuntimeConfig();
  if (!config.supabaseUrl || !config.supabaseServiceRoleKey) {
    throw new Error("Configuration error: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.");
  }
  if (!supabaseAdmin) supabaseAdmin = createClient(config.supabaseUrl, config.supabaseServiceRoleKey);
  return supabaseAdmin;
}

function getMebvClient() {
  const config = getRuntimeConfig();
  if (!config.mebvSupabaseUrl || !config.mebvServiceRoleKey) {
    throw new Error("Configuration error: MEBV_SUPABASE_URL and MEBV_SUPABASE_SERVICE_ROLE_KEY are required.");
  }
  if (!mebvClient) mebvClient = createClient(config.mebvSupabaseUrl, config.mebvServiceRoleKey);
  return mebvClient;
}

async function authenticate(req: Request): Promise<AuthenticatedUser> {
  const authorization = req.headers.get("Authorization");
  if (!authorization?.startsWith("Bearer ")) {
    throw new Error("Authentication required.");
  }
  const config = getRuntimeConfig();
  if (!config.supabaseUrl || !config.supabaseAnonKey) {
    throw new Error("Configuration error: SUPABASE_URL and SUPABASE_ANON_KEY are required for authentication.");
  }

  const response = await fetch(`${config.supabaseUrl.replace(/\/$/, "")}/auth/v1/user`, {
    headers: { Authorization: authorization, apikey: config.supabaseAnonKey },
  });
  if (!response.ok) {
    throw new Error("Your session is invalid or expired. Please sign in again.");
  }
  const user = await response.json();
  if (!user?.id) throw new Error("The authenticated user could not be verified.");
  return { id: String(user.id), email: user.email };
}

async function requireSuperAdmin(user: AuthenticatedUser) {
  const { data, error } = await getServiceClient()
    .from("profiles")
    .select("role, account_status")
    .eq("id", user.id)
    .maybeSingle();
  if (error) throw new Error(`Unable to verify administrator access: ${error.message}`);
  if (data?.role !== "super_admin" || data.account_status === "suspended") {
    throw new Error("Super Admin access is required for library indexing.");
  }
}

function getDriveFileId(rawUrl: unknown) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  try {
    const url = new URL(rawUrl.trim());
    const host = url.hostname.toLowerCase();
    if (!["drive.google.com", "docs.google.com"].includes(host)) return null;
    const pathMatch = url.pathname.match(/\/(?:file\/d|document\/d|spreadsheets\/d|presentation\/d)\/([a-zA-Z0-9_-]+)/);
    const id = pathMatch?.[1] || url.searchParams.get("id");
    return id && /^[a-zA-Z0-9_-]{10,}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

function catalogText(value: unknown): string {
  if (typeof value === "string" || typeof value === "number") return String(value).trim();
  if (Array.isArray(value)) return value.map(catalogText).filter(Boolean).join(", ");
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return catalogText(record.name || record.title || record.full_name);
  }
  return "";
}

function firstCatalogValue(record: Record<string, unknown>, keys: string[]) {
  for (const key of keys) {
    const value = catalogText(record[key]);
    if (value) return value;
  }
  return "";
}

function safeCatalogUrl(value: unknown) {
  const raw = catalogText(value);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function normalizeCatalogRecord(record: Record<string, unknown>) {
  const url = String(
    record.download_url || record.file_url || record.fileUrl || record.url || record.external_url || "",
  ).trim();
  const driveFileId = getDriveFileId(url);
  if (!driveFileId) return null;
  const visibilityValue = String(record.visibility || "").toLowerCase();
  const statusValue = String(record.status || "").toLowerCase();
  const explicitPublic = [record.is_public, record.is_published, record.public, record.published]
    .find((value) => typeof value === "boolean");
  const visibility = typeof explicitPublic === "boolean"
    ? (explicitPublic ? "public" : "private")
      : visibilityValue === "public" || visibilityValue === "private"
        ? visibilityValue
        : statusValue === "published"
          ? "public"
          : statusValue === "draft" || statusValue === "private"
            ? "private"
            : null;
  const rawYear = firstCatalogValue(record, ["publication_year", "published_year", "year"]);
  const publicationYear = Number.parseInt(rawYear, 10);
  return {
    source_book_id: record.id == null ? null : String(record.id),
    source_catalog_updated_at: record.updated_at || record.created_at || null,
    drive_file_id: driveFileId,
    title: String(record.title || record.name || "Untitled resource").trim().slice(0, 300),
    description: String(record.description || record.summary || "").trim().slice(0, 4000),
    subject: String(record.subject || record.category || "").trim().slice(0, 160),
    level: String(record.class || record.form || record.level || "").trim().slice(0, 100),
    category: String(record.category || record.type || "Library").trim().slice(0, 100),
    author: firstCatalogValue(record, ["author", "authors", "written_by", "writer"]).slice(0, 500) || null,
    cover_url: safeCatalogUrl(firstCatalogValue(record, ["cover_url", "cover_image_url", "cover_image", "thumbnail_url", "image_url"])),
    publisher: firstCatalogValue(record, ["publisher", "publishing_house"]).slice(0, 300) || null,
    publication_year: Number.isInteger(publicationYear) && publicationYear >= 1000 && publicationYear <= new Date().getFullYear() + 1
      ? publicationYear
      : null,
    license: firstCatalogValue(record, ["license", "license_name"]).slice(0, 500) || null,
    source_url: safeCatalogUrl(firstCatalogValue(record, ["source_url", "source_link", "official_url"])),
    visibility,
  };
}

function base64Encode(bytes: Uint8Array) {
  let binary = "";
  const stride = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += stride) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + stride, bytes.length)));
  }
  return btoa(binary);
}

function base64UrlEncode(value: string | Uint8Array) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  return base64Encode(bytes).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function pemToArrayBuffer(pem: string) {
  const base64 = pem.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, "");
  const decoded = atob(base64);
  const bytes = new Uint8Array(decoded.length);
  for (let i = 0; i < decoded.length; i += 1) bytes[i] = decoded.charCodeAt(i);
  return bytes.buffer;
}

let cachedDriveToken: { value: string; expiresAt: number } | null = null;

async function getDriveAccessToken() {
  if (cachedDriveToken && cachedDriveToken.expiresAt > Date.now() + 60_000) {
    return cachedDriveToken.value;
  }
  const serviceAccountJson = getRuntimeConfig().googleServiceAccountJson;
  if (!serviceAccountJson) {
    throw new Error("Configuration error: GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON is required for Google Drive access.");
  }

  let account: Record<string, string>;
  try {
    account = JSON.parse(serviceAccountJson);
  } catch {
    throw new Error("Configuration error: GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON must contain valid JSON.");
  }
  if (!account.client_email || !account.private_key) {
    throw new Error("The Google Drive service-account configuration is incomplete.");
  }
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64UrlEncode(JSON.stringify({
    iss: account.client_email,
    scope: "https://www.googleapis.com/auth/drive.readonly",
    aud: GOOGLE_TOKEN_URL,
    iat: now,
    exp: now + 3600,
  }))}`;
  const signingKey = await crypto.subtle.importKey(
    "pkcs8",
    pemToArrayBuffer(account.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    signingKey,
    new TextEncoder().encode(unsigned),
  ));
  const assertion = `${unsigned}.${base64UrlEncode(signature)}`;
  const tokenResponse = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  const tokenPayload = await tokenResponse.json();
  if (!tokenResponse.ok || !tokenPayload.access_token) {
    throw new Error(`Google Drive authorization failed: ${tokenPayload.error_description || tokenPayload.error || tokenResponse.status}`);
  }
  cachedDriveToken = {
    value: tokenPayload.access_token,
    expiresAt: Date.now() + Number(tokenPayload.expires_in || 3600) * 1000,
  };
  return cachedDriveToken.value;
}

async function driveRequest(fileId: string, exportMimeType?: string) {
  const token = await getDriveAccessToken();
  const endpoint = exportMimeType
    ? `${DRIVE_API}/files/${encodeURIComponent(fileId)}/export?mimeType=${encodeURIComponent(exportMimeType)}`
    : `${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`;
  const response = await fetch(endpoint, { headers: { Authorization: `Bearer ${token}` } });
  if (!response.ok) {
    const details = await response.text().catch(() => "");
    throw new Error(`Google Drive could not read this file (${response.status}): ${details.slice(0, 240)}`);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Google Drive returned an empty document response.");
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.length;
    if (totalBytes > MAX_FILE_BYTES) {
      await reader.cancel();
      throw new Error("This document is larger than the 25 MB indexing limit.");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return { bytes };
}

async function getDriveMetadata(fileId: string) {
  const token = await getDriveAccessToken();
  const response = await fetch(
    `${DRIVE_API}/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,size,description,modifiedTime,md5Checksum,parents,thumbnailLink,capabilities(canDownload)&supportsAllDrives=true`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(`Google Drive metadata lookup failed (${response.status}): ${payload.error?.message || "access denied"}`);
  }
  return payload;
}

function canDownloadDriveFile(metadata: Record<string, unknown>) {
  const capabilities = metadata.capabilities;
  return !(
    capabilities &&
    typeof capabilities === "object" &&
    "canDownload" in capabilities &&
    capabilities.canDownload === false
  );
}

function getConfiguredDriveFolderIds() {
  const rawIds = Deno.env.get("GOOGLE_DRIVE_BOOK_FOLDER_IDS") || "";
  try {
    return parseGoogleDriveBookFolderIds(rawIds);
  } catch (error) {
    throw new Error(`Configuration error: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function listDriveFolderPage(folderId: string, pageToken = "") {
  const token = await getDriveAccessToken();
  const params = new URLSearchParams({
    q: `'${folderId}' in parents and trashed = false`,
    pageSize: "1000",
    orderBy: "name",
    supportsAllDrives: "true",
    includeItemsFromAllDrives: "true",
    fields: "nextPageToken,files(id,name,mimeType,size,description,modifiedTime,md5Checksum,parents,thumbnailLink,capabilities(canDownload))",
  });
  if (pageToken) params.set("pageToken", pageToken);
  const response = await fetch(`${DRIVE_API}/files?${params.toString()}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(`Google Drive folder listing failed (${response.status}): ${payload.error?.message || "access denied"}`);
  }
  return payload as { nextPageToken?: string; files?: Array<Record<string, unknown>> };
}

async function fetchDriveFileResponse(fileId: string, exportMimeType = "", range = "") {
  const token = await getDriveAccessToken();
  const endpoint = exportMimeType
    ? `${DRIVE_API}/files/${encodeURIComponent(fileId)}/export?mimeType=${encodeURIComponent(exportMimeType)}`
    : `${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`;
  return await fetch(endpoint, {
    headers: {
      Authorization: `Bearer ${token}`,
      ...(range && !exportMimeType ? { Range: range } : {}),
    },
  });
}

function csvToRows(csv: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < csv.length; i += 1) {
    const char = csv[i];
    if (char === '"' && quoted && csv[i + 1] === '"') {
      field += '"';
      i += 1;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (char === "," && !quoted) {
      row.push(field);
      field = "";
    } else if ((char === "\n" || char === "\r") && !quoted) {
      if (char === "\r" && csv[i + 1] === "\n") i += 1;
      row.push(field);
      if (row.some((cell) => cell.trim())) rows.push(row);
      row = [];
      field = "";
    } else {
      field += char;
    }
  }
  row.push(field);
  if (row.some((cell) => cell.trim())) rows.push(row);
  return rows;
}

function splitIntoSections(text: string, pageNumber: number | null): DocumentSection[] {
  const normalized = text.replace(/\u0000/g, "").replace(/\r\n?/g, "\n").trim();
  if (!normalized) return [];
  const sections: DocumentSection[] = [];
  const maxChars = 3600;
  const overlap = 240;
  let start = 0;
  while (start < normalized.length) {
    let end = Math.min(start + maxChars, normalized.length);
    if (end < normalized.length) {
      const boundary = normalized.lastIndexOf("\n", end);
      if (boundary > start + maxChars * 0.6) end = boundary;
    }
    const content = normalized.slice(start, end).trim();
    if (content) sections.push({ pageNumber, text: content });
    if (end >= normalized.length) break;
    start = Math.max(start + 1, end - overlap);
  }
  return sections;
}

function decodeHtmlText(value: string) {
  return value
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(Number.parseInt(code, 16)));
}

function resolveEpubPath(basePath: string, href: string) {
  const cleanHref = decodeURIComponent(href.split(/[?#]/, 1)[0]);
  const parts = `${basePath}/${cleanHref}`.split("/");
  const resolved: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") resolved.pop();
    else resolved.push(part);
  }
  return resolved.join("/");
}

async function extractEpubSections(bytes: Uint8Array) {
  const { unzipSync } = await import("npm:fflate@0.8.2");
  const archive = unzipSync(bytes);
  const decoder = new TextDecoder();
  const readText = (path: string) => archive[path] ? decoder.decode(archive[path]) : "";
  const container = readText("META-INF/container.xml");
  const packagePath = container.match(/<rootfile\b[^>]*\bfull-path=["']([^"']+)["']/i)?.[1] || "";
  const packageXml = readText(packagePath);
  const packageDirectory = packagePath.includes("/") ? packagePath.slice(0, packagePath.lastIndexOf("/")) : "";
  const manifest = new Map<string, string>();
  for (const item of packageXml.matchAll(/<item\b([^>]*)\/?>/gi)) {
    const id = item[1].match(/\bid=["']([^"']+)["']/i)?.[1];
    const href = item[1].match(/\bhref=["']([^"']+)["']/i)?.[1];
    const mediaType = item[1].match(/\bmedia-type=["']([^"']+)["']/i)?.[1] || "";
    if (id && href && /application\/xhtml\+xml|text\/html/i.test(mediaType)) {
      manifest.set(id, resolveEpubPath(packageDirectory, href));
    }
  }
  const spineIds = [...packageXml.matchAll(/<itemref\b[^>]*\bidref=["']([^"']+)["']/gi)]
    .map((item) => item[1]);
  const orderedPaths = spineIds.map((id) => manifest.get(id)).filter((path): path is string => Boolean(path));
  const htmlPaths = orderedPaths.length
    ? orderedPaths
    : Object.keys(archive).filter((path) => /\.(?:xhtml|html?)$/i.test(path)).sort();
  const text = htmlPaths.map((path) =>
    decodeHtmlText(readText(path)
      .replace(/<(?:script|style|svg)\b[^>]*>[\s\S]*?<\/(?:script|style|svg)\s*>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " "))
  ).filter(Boolean);
  return text.flatMap((page) => splitIntoSections(page, null));
}

async function extractEpubThumbnail(bytes: Uint8Array) {
  const { unzipSync } = await import("npm:fflate@0.8.2");
  const archive = unzipSync(bytes);
  const decoder = new TextDecoder();
  const readText = (path: string) => archive[path] ? decoder.decode(archive[path]) : "";
  const container = readText("META-INF/container.xml");
  const packagePath = container.match(/<rootfile\b[^>]*\bfull-path=["']([^"']+)["']/i)?.[1] || "";
  const packageXml = readText(packagePath);
  const packageDirectory = packagePath.includes("/") ? packagePath.slice(0, packagePath.lastIndexOf("/")) : "";
  const manifest = [...packageXml.matchAll(/<item\b([^>]*)\/?>/gi)].map((match) => {
    const attributes = match[1];
    return {
      id: attributes.match(/\bid=["']([^"']+)["']/i)?.[1] || "",
      path: resolveEpubPath(packageDirectory, attributes.match(/\bhref=["']([^"']+)["']/i)?.[1] || ""),
      type: attributes.match(/\bmedia-type=["']([^"']+)["']/i)?.[1] || "",
      properties: attributes.match(/\bproperties=["']([^"']+)["']/i)?.[1] || "",
    };
  });
  const legacyCoverId = [...packageXml.matchAll(/<meta\b([^>]*)\/?>/gi)]
    .map((match) => {
      const name = match[1].match(/\bname=["']([^"']+)["']/i)?.[1];
      return name?.toLowerCase() === "cover"
        ? match[1].match(/\bcontent=["']([^"']+)["']/i)?.[1] || ""
        : "";
    })
    .find(Boolean) || "";
  const cover = manifest.find((entry) =>
    entry.properties.split(/\s+/).includes("cover-image") || entry.id === legacyCoverId
  );
  if (cover?.type.startsWith("image/") && archive[cover.path]?.byteLength <= MAX_THUMBNAIL_BYTES) {
    const coverBytes = archive[cover.path];
    const coverType = validatedThumbnailMime(coverBytes, cover.type);
    if (coverType) return { bytes: coverBytes, type: coverType };
  }

  const spineIds = [...packageXml.matchAll(/<itemref\b[^>]*\bidref=["']([^"']+)["']/gi)]
    .map((match) => match[1]);
  const firstPage = spineIds.map((id) => manifest.find((entry) => entry.id === id))
    .find((entry) => entry && /application\/xhtml\+xml|text\/html/i.test(entry.type));
  const pageText = firstPage
    ? decodeHtmlText(readText(firstPage.path)
      .replace(/<(?:script|style|svg)\b[^>]*>[\s\S]*?<\/(?:script|style|svg)\s*>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " "))
    : "";
  if (!pageText.trim()) throw new Error("The EPUB has no embedded cover or readable first page.");
  return { bytes: buildTextThumbnail(pageText, "TXT"), type: "image/svg+xml" };
}

async function extractPdfSections(bytes: Uint8Array) {
  const pdfjs = await import("npm:pdfjs-dist@4.10.38/legacy/build/pdf.mjs");
  const pdf = await pdfjs.getDocument({ data: bytes, disableWorker: true, useWorkerFetch: false }).promise;
  if (pdf.numPages > MAX_PDF_PAGES) {
    throw new Error(`This PDF has ${pdf.numPages} pages. The indexing limit is ${MAX_PDF_PAGES} pages.`);
  }

  const pageTexts: Array<{ pageNumber: number; text: string }> = [];
  const missingTextPages: number[] = [];
  const metadata = await pdf.getMetadata().catch(() => null);
  const documentInfo = (metadata?.info || {}) as Record<string, unknown>;
  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
    const page = await pdf.getPage(pageNumber);
    const textContent = await page.getTextContent();
    const pageText = textContent.items
      .map((item: { str?: string }) => item.str || "")
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    pageTexts.push({ pageNumber, text: pageText });
    if (pageText.length < 24) missingTextPages.push(pageNumber);
  }

  let ocrPages = new Map<number, string>();
  if (missingTextPages.length) {
    const extractedPages = await extractScannedPdfWithGemini(bytes, pdf.numPages, missingTextPages);
    ocrPages = new Map(extractedPages.map((page) => [page.pageNumber!, page.text]));
  }
  return {
    sections: pageTexts.flatMap((page) =>
      splitIntoSections(page.text || ocrPages.get(page.pageNumber) || "", page.pageNumber)
    ),
    title: String(documentInfo.Title || "").trim(),
    subject: String(documentInfo.Subject || "").trim(),
    author: String(documentInfo.Author || "").trim(),
  };
}

async function extractScannedPdfWithGemini(
  bytes: Uint8Array,
  pageCount: number,
  targetPages: number[],
): Promise<DocumentSection[]> {
  const config = getRuntimeConfig();
  if (!config.geminiApiKey) {
    throw new Error("Configuration error: GEMINI_API_KEY is required to OCR scanned library pages.");
  }
  if (targetPages.length > 40) {
    throw new Error("Scanned PDF OCR is limited to 40 pages per document. This file has too many pages without searchable text.");
  }
  if (bytes.length > 18 * 1024 * 1024) {
    throw new Error("Scanned PDF OCR is limited to 18 MB per file.");
  }
  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(config.geminiApiKey)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{
          role: "user",
          parts: [
            { text: `Transcribe the readable text from these PDF pages exactly: ${targetPages.join(", ")}. Return JSON only as {"pages":[{"page":1,"text":"..."}]}. Include every requested page number exactly once; use an empty string for pages with no readable text. Do not summarize, infer, or add facts. The PDF has ${pageCount} pages.` },
            { inlineData: { mimeType: "application/pdf", data: base64Encode(bytes) } },
          ],
        }],
        generationConfig: { responseMimeType: "application/json", temperature: 0, maxOutputTokens: 8192 },
      }),
    },
  );
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(`Scanned PDF OCR failed: ${payload.error?.message || response.status}`);
  }
  const rawText = payload.candidates?.[0]?.content?.parts?.find((part: { text?: string }) => part.text)?.text;
  if (!rawText) throw new Error("Scanned PDF OCR returned no extracted text.");
  let parsed: { pages?: Array<{ page?: number; text?: string }> };
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error("Scanned PDF OCR returned an unreadable page index.");
  }
  const pages = (parsed.pages || [])
    .filter((page) => Number.isInteger(page.page) && targetPages.includes(page.page!))
    .map((page) => ({ pageNumber: page.page!, text: String(page.text || "") }));
  const pageNumbers = new Set(pages.map((page) => page.pageNumber));
  if (pageNumbers.size !== targetPages.length) {
    throw new Error("Scanned PDF OCR did not return a result for every scanned page; indexing was stopped to avoid incomplete results.");
  }
  if (!pages.some((page) => page.text.trim())) throw new Error("Scanned PDF OCR could not find readable document text.");
  return pages;
}

async function extractDocumentSections(fileId: string, metadata: Record<string, unknown>) {
  const mimeType = String(metadata.mimeType || "");
  let exportMimeType: string | undefined;
  if (mimeType === "application/vnd.google-apps.document") exportMimeType = "text/plain";
  if (mimeType === "application/vnd.google-apps.presentation") exportMimeType = "application/pdf";
  if (mimeType === "application/vnd.google-apps.spreadsheet") exportMimeType = "text/csv";
  const { bytes } = await driveRequest(fileId, exportMimeType);
  let sections: DocumentSection[] = [];
  let extractedMetadata: Record<string, string> = {};

  if (mimeType === "application/pdf" || exportMimeType === "application/pdf") {
    const extractedPdf = await extractPdfSections(bytes);
    sections = extractedPdf.sections;
    extractedMetadata = {
      ...(extractedPdf.title ? { bookTitle: extractedPdf.title } : {}),
      ...(extractedPdf.subject ? { bookSubject: extractedPdf.subject } : {}),
      ...(extractedPdf.author ? { bookAuthor: extractedPdf.author } : {}),
    };
  } else if (mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") {
    const mammoth = await import("npm:mammoth@1.9.0");
    const raw = await mammoth.default.extractRawText({
      arrayBuffer: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    });
    sections = splitIntoSections(String(raw.value || ""), null);
  } else if (mimeType === "application/epub+zip") {
    sections = await extractEpubSections(bytes);
  } else if (mimeType === "application/vnd.google-apps.spreadsheet" || exportMimeType === "text/csv") {
    const rows = csvToRows(new TextDecoder().decode(bytes));
    sections = rows.map((row, index) => ({
      pageNumber: null,
      text: `Sheet row ${index + 1}: ${row.join(" | ")}`,
    })).filter((section) => section.text.length > 12);
  } else if (
    mimeType === "application/vnd.google-apps.document" ||
    mimeType === "text/plain" ||
    mimeType === "text/markdown"
  ) {
    sections = splitIntoSections(new TextDecoder().decode(bytes), null);
  } else {
    throw new Error(`Unsupported document type for indexing: ${mimeType || "unknown MIME type"}.`);
  }

  const totalChars = sections.reduce((total, section) => total + section.text.length, 0);
  if (!sections.length || totalChars < 40) {
    throw new Error("No usable text was extracted from this document.");
  }
  if (totalChars > MAX_EXTRACTED_CHARS) {
    throw new Error("Extracted text exceeds the 1.5 MB indexing limit.");
  }
  return { bytes, sections, extractedMetadata };
}

async function listCatalogBooks() {
  const catalogClient = getMebvClient();
  const records: Array<Record<string, unknown>> = [];
  const pageSize = 500;
  for (let offset = 0; offset < 50_000; offset += pageSize) {
    const { data, error } = await catalogClient
      .from("books")
      .select("*")
      .order("created_at", { ascending: true })
      .range(offset, offset + pageSize - 1);
    if (error) throw new Error(`MEBV catalog sync failed: ${error.message}`);
    const page = (data || []) as Array<Record<string, unknown>>;
    records.push(...page);
    if (page.length < pageSize) break;
    if (offset + pageSize >= 50_000) {
      throw new Error("The catalog exceeded the 50,000-record safety limit. Sync the catalog in smaller batches.");
    }
  }
  return records;
}

async function enqueueIndexJob(documentId: string) {
  const { error } = await getServiceClient().from("library_index_jobs").insert({
    job_type: "index_document",
    document_id: documentId,
    status: "queued",
  });
  if (error && error.code !== "23505") throw new Error(`Unable to queue document indexing: ${error.message}`);
}

async function saveGoogleDriveBook(file: Record<string, unknown>, rootFolderId: string) {
  const client = getServiceClient();
  const fileId = String(file.id || "");
  const fileName = String(file.name || "Untitled book").slice(0, 500);
  const mimeType = String(file.mimeType || "");
  const modifiedAt = String(file.modifiedTime || "") || null;
  const checksum = String(file.md5Checksum || "") || null;
  const { data: existing, error: lookupError } = await client.from("library_documents")
    .select("id, source_book_id, source_provider, source_modified_at, source_checksum, title, description, mime_type, file_size, status, visibility")
    .eq("drive_file_id", fileId)
    .maybeSingle();
  if (lookupError) throw new Error(`Unable to look up Google Drive book ${fileName}: ${lookupError.message}`);

  if (existing?.source_book_id || (existing && existing.source_provider !== "google_drive")) {
    return null;
  }
  const row = {
    source_provider: "google_drive",
    source_folder_id: rootFolderId,
    parent_folder_id: Array.isArray(file.parents) ? String(file.parents[0] || rootFolderId) : rootFolderId,
    drive_file_id: fileId,
    title: fileName,
    description: String(file.description || "").slice(0, 4000),
    subject: "",
    category: "Google Drive",
    mime_type: mimeType,
    file_name: fileName,
    file_size: Number.isFinite(Number(file.size)) ? Number(file.size) : null,
    thumbnail_url: typeof file.thumbnailLink === "string" ? file.thumbnailLink : null,
    can_download: canDownloadDriveFile(file),
    visibility: "public",
    updated_at: new Date().toISOString(),
  };
  let documentId: string;
  let needsIndex = !existing;
  if (existing) {
    const changed = String(existing.source_modified_at || "") !== String(modifiedAt || "") ||
      String(existing.source_checksum || "") !== String(checksum || "");
    const { data, error } = await client.from("library_documents")
      .update({
        ...row,
        visibility: existing.visibility,
        ...(!changed ? { source_modified_at: modifiedAt, source_checksum: checksum } : {}),
        ...(changed ? { status: "queued", error_message: null } : {}),
      })
      .eq("id", existing.id)
      .eq("source_provider", "google_drive")
      .is("source_book_id", null)
      .select("id")
      .maybeSingle();
    if (error) throw new Error(`Unable to refresh Google Drive book ${fileName}: ${error.message}`);
    if (!data) return null;
    documentId = data.id;
    needsIndex = changed;
  } else {
    const { data, error } = await client.from("library_documents")
      .insert({ ...row, source_modified_at: modifiedAt, source_checksum: checksum, status: "queued" })
      .select("id")
      .single();
    if (error?.code === "23505") {
      const { data: raced, error: raceError } = await client.from("library_documents")
        .select("id, source_book_id, source_provider")
        .eq("drive_file_id", fileId)
        .maybeSingle();
      if (raceError) throw new Error(`Unable to verify concurrent Google Drive book ${fileName}: ${raceError.message}`);
      if (!raced || raced.source_book_id || raced.source_provider !== "google_drive") return null;
      documentId = raced.id;
    } else {
      if (error) throw new Error(`Unable to register Google Drive book ${fileName}: ${error.message}`);
      documentId = data.id;
    }
  }
  if (needsIndex) await enqueueIndexJob(documentId);
  return {
    id: documentId,
    document_id: documentId,
    drive_file_id: fileId,
    title: fileName,
    description: row.description,
    subject: row.subject,
    category: row.category,
    mime_type: mimeType,
    file_name: fileName,
    file_size: row.file_size,
    thumbnail_url: row.thumbnail_url,
    can_download: row.can_download,
    status: existing?.status || "queued",
    source_provider: "google_drive",
  };
}

async function syncGoogleDriveFolders(
  options: { searchValues?: string[]; author?: string; includeAll?: boolean; maxFolders?: number } = {},
) {
  const client = getServiceClient();
  const folderIds = getConfiguredDriveFolderIds();
  const matchingBooks: Array<Record<string, unknown>> = [];
  const folderResults: Array<Record<string, unknown>> = [];
  const { data: indexCounts, error: indexCountError } = await client
    .from("library_drive_folder_index_counts")
    .select("folder_id, status, document_count");
  if (indexCountError) throw new Error(`Unable to read Google Drive folder indexing state: ${indexCountError.message}`);
  const countsByFolder = new Map<string, Record<string, number>>();
  for (const row of indexCounts || []) {
    const folderCounts = countsByFolder.get(row.folder_id) || {};
    folderCounts[row.status] = Number(row.document_count) || 0;
    countsByFolder.set(row.folder_id, folderCounts);
  }
  const foldersToInspect = options.maxFolders && options.maxFolders > 0
    ? folderIds.slice(0, options.maxFolders)
    : folderIds;
  for (const folderId of foldersToInspect) {
    let accessStatus = "connected";
    let discoveredFiles = 0;
    let supportedFiles = 0;
    let errorMessage: string | null = null;
    const supportedFilesForIndex: Array<Record<string, unknown>> = [];
    try {
      const rootMetadata = await getDriveMetadata(folderId);
      if (rootMetadata.mimeType !== "application/vnd.google-apps.folder") {
        throw new Error(`Google Drive folder check failed: ${folderId} is not a folder.`);
      }
      const discovered = await listGoogleDriveFolderTree(folderId, listDriveFolderPage);
      discoveredFiles = discovered.length;
      supportedFilesForIndex.push(...discovered.filter((file) => isSupportedDriveBook(file.mimeType)));
      supportedFiles = supportedFilesForIndex.length;

      for (const file of supportedFilesForIndex) {
        const score = options.searchValues?.length
          ? rankDriveBook(file, options.searchValues, options.author || "")
          : 0;
        if (options.includeAll || score > 0) {
          const registered = await saveGoogleDriveBook(file, folderId);
          if (registered && score > 0) matchingBooks.push({ ...registered, relevance: score });
        }
      }
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error);
      accessStatus = /(?:403|404|permission|access denied|not authorized)/i.test(errorMessage)
        ? "inaccessible"
        : discoveredFiles || supportedFiles ? "partial" : "error";
      console.error(JSON.stringify({
        event: "msofi_drive_folder_sync_failed",
        folder_id: folderId,
        access_status: accessStatus,
        error: errorMessage,
      }));
    }

    const indexingCounts = countsByFolder.get(folderId) || {};
    const indexingStatus = (indexingCounts.failed || 0) > 0
      ? "errors"
      : (indexingCounts.queued || 0) + (indexingCounts.processing || 0) > 0
        ? "indexing"
        : (indexingCounts.indexed || 0) >= supportedFiles
          ? "complete"
          : (indexingCounts.indexed || 0) > 0
            ? "partial"
            : "not_started";
    const statusRow = {
      folder_id: folderId,
      access_status: accessStatus,
      discovered_file_count: discoveredFiles,
      supported_file_count: supportedFiles,
      indexed_file_count: indexingCounts.indexed || 0,
      queued_file_count: (indexingCounts.queued || 0) + (indexingCounts.processing || 0),
      failed_file_count: indexingCounts.failed || 0,
      indexing_status: indexingStatus,
      most_recent_sync: new Date().toISOString(),
      error_message: errorMessage,
      updated_at: new Date().toISOString(),
    };
    const { error: statusError } = await client.from("library_drive_folder_syncs")
      .upsert(statusRow, { onConflict: "folder_id" });
    if (statusError) throw new Error(`Unable to record Google Drive folder status: ${statusError.message}`);
    folderResults.push(statusRow);
  }
  return {
    success: true,
    configured_folders: folderIds.length,
    connected_folders: folderResults.filter((folder) => folder.access_status === "connected").length,
    inaccessible_folders: folderResults.filter((folder) => folder.access_status === "inaccessible").length,
    folder_results: folderResults,
    matching_books: deduplicateDriveBooks(matchingBooks),
  };
}

async function syncCatalog() {
  const client = getServiceClient();
  const records = await listCatalogBooks();
  const catalogSourceIds = new Set<string>();
  let queued = 0;
  let skipped = 0;

  for (const record of records) {
    const document = normalizeCatalogRecord(record);
    if (!document) {
      skipped += 1;
      continue;
    }
    if (document.source_book_id) catalogSourceIds.add(document.source_book_id);

    const sourceInactive = record.active === false || record.is_active === false;
    const lookup = client.from("library_documents").select("id, drive_file_id, current_revision");
    const { data: existing, error: lookupError } = document.source_book_id
      ? await lookup.eq("source_book_id", document.source_book_id).maybeSingle()
      : await lookup.eq("drive_file_id", document.drive_file_id).maybeSingle();
    if (lookupError) throw new Error(`Unable to find catalog document ${document.title}: ${lookupError.message}`);

    if (sourceInactive) {
      if (existing) {
        const { error } = await client.from("library_documents")
          .update({ visibility: "private", updated_at: new Date().toISOString() })
          .eq("id", existing.id);
        if (error) throw new Error(`Unable to hide inactive document ${document.title}: ${error.message}`);
      }
      skipped += 1;
      continue;
    }

    let documentId: string;
    if (existing) {
      const sourceChanged = existing.drive_file_id !== document.drive_file_id;
      const { visibility, ...catalogFields } = document;
      const update = {
        ...catalogFields,
        ...(visibility ? { visibility } : {}),
        updated_at: new Date().toISOString(),
        ...(sourceChanged ? {
          current_revision: null,
          content_sha256: null,
          source_checksum: null,
          source_modified_at: null,
          section_count: 0,
          status: "queued",
          indexed_at: null,
          error_message: null,
        } : {}),
      };
      const { data, error } = await client.from("library_documents")
        .update(update)
        .eq("id", existing.id)
        .select("id")
        .single();
      if (error) throw new Error(`Unable to update catalog document ${document.title}: ${error.message}`);
      documentId = data.id;
      if (sourceChanged) {
        const { error: deleteError } = await client.from("library_document_chunks").delete().eq("document_id", existing.id);
        if (deleteError) throw new Error(`Unable to remove the previous document index: ${deleteError.message}`);
      }
    } else {
      const { data, error } = await client.from("library_documents")
        .insert({ ...document, visibility: document.visibility || "private" })
        .select("id")
        .single();
      if (error) throw new Error(`Unable to store catalog document ${document.title}: ${error.message}`);
      documentId = data.id;
    }
    await enqueueIndexJob(documentId);
    queued += 1;
  }

  if (records.length) {
    const obsoleteIds: string[] = [];
    for (let offset = 0; offset < 50_000; offset += 500) {
      const { data, error } = await client.from("library_documents")
        .select("id, source_book_id")
        .not("source_book_id", "is", null)
        .range(offset, offset + 499);
      if (error) throw new Error(`Unable to check for removed catalog documents: ${error.message}`);
      const documents = data || [];
      obsoleteIds.push(...documents
        .filter((document: { source_book_id: string }) => !catalogSourceIds.has(document.source_book_id))
        .map((document: { id: string }) => document.id));
      if (documents.length < 500) break;
      if (offset + 500 >= 50_000) {
        throw new Error("The indexed library exceeded the 50,000-document catalog reconciliation limit.");
      }
    }
    for (let offset = 0; offset < obsoleteIds.length; offset += 100) {
      const { error } = await client.from("library_documents")
        .update({ visibility: "private", updated_at: new Date().toISOString() })
        .in("id", obsoleteIds.slice(offset, offset + 100));
      if (error) throw new Error(`Unable to hide removed catalog documents: ${error.message}`);
    }
  }
  return { catalog_records: records.length, queued, skipped };
}

async function saveIndexedRevision(
  document: LibraryDocument,
  metadata: Record<string, unknown>,
  sections: DocumentSection[],
  bytes: Uint8Array,
) {
  const client = getServiceClient();
  const sourceHash = String(metadata.md5Checksum || "");
  const { data: current, error: currentError } = await client
    .from("library_documents")
    .select("drive_file_id, content_sha256, current_revision, source_modified_at, source_checksum")
    .eq("id", document.id)
    .single();
  if (currentError) throw new Error(`Unable to read existing document index: ${currentError.message}`);
  if (current.drive_file_id !== document.drive_file_id) {
    throw new Error("The catalog source changed during indexing. Queue the document again.");
  }
  if (
    current.current_revision &&
    String(current.source_modified_at || "") === String(metadata.modifiedTime || "") &&
    String(current.source_checksum || "") === sourceHash
  ) {
    const { data, error } = await client.from("library_documents").update({
      status: "indexed",
      error_message: null,
      updated_at: new Date().toISOString(),
    }).eq("id", document.id).eq("drive_file_id", document.drive_file_id).select("id").maybeSingle();
    if (error) throw new Error(`Unable to update document index status: ${error.message}`);
    if (!data) throw new Error("The catalog source changed during indexing. Queue the document again.");
    return;
  }

  const chunks = sections.flatMap((section, index) => {
    const pieces = splitIntoSections(section.text, section.pageNumber);
    return pieces.map((piece) => ({
      sectionNumber: index + 1,
      pageNumber: piece.pageNumber,
      text: piece.text,
    }));
  });
  const config = getRuntimeConfig();
  const embeddings = await embedTexts(
    chunks.map((chunk) => chunk.text),
    "RETRIEVAL_DOCUMENT",
    config.geminiApiKey,
    config.embeddingModel,
  );
  const revisionId = crypto.randomUUID();
  const rows = chunks.map((chunk, index) => ({
    document_id: document.id,
    revision_id: revisionId,
    section_number: index + 1,
    page_number: chunk.pageNumber,
    content: chunk.text,
    embedding: toVectorLiteral(embeddings[index]),
  }));
  const oldRevision = current.current_revision;

  for (let offset = 0; offset < rows.length; offset += 100) {
    const { error } = await client.from("library_document_chunks").insert(rows.slice(offset, offset + 100));
    if (error) {
      await client.from("library_document_chunks").delete().eq("document_id", document.id).eq("revision_id", revisionId);
      throw new Error(`Unable to store document search sections: ${error.message}`);
    }
  }

  const { data: published, error: updateError } = await client.from("library_documents").update({
    current_revision: revisionId,
    content_sha256: await crypto.subtle.digest("SHA-256", bytes).then((hash) =>
      Array.from(new Uint8Array(hash)).map((byte) => byte.toString(16).padStart(2, "0")).join("")
    ),
    source_modified_at: metadata.modifiedTime || null,
    source_checksum: sourceHash || null,
    mime_type: String(metadata.mimeType || ""),
    file_name: String(metadata.name || document.title).slice(0, 500),
    ...(document.source_provider === "google_drive" ? {
      title: String(metadata.bookTitle || metadata.name || document.title).slice(0, 300),
      ...(metadata.bookSubject ? { subject: String(metadata.bookSubject).slice(0, 160) } : {}),
      ...(metadata.bookAuthor ? { author: String(metadata.bookAuthor).slice(0, 500) } : {}),
    } : {}),
    file_size: Number.isFinite(Number(metadata.size)) ? Number(metadata.size) : null,
    section_count: rows.length,
    indexed_at: new Date().toISOString(),
    status: "indexed",
    error_message: null,
    updated_at: new Date().toISOString(),
  }).eq("id", document.id).eq("drive_file_id", document.drive_file_id).select("id").maybeSingle();
  if (updateError || !published) {
    await client.from("library_document_chunks").delete().eq("document_id", document.id).eq("revision_id", revisionId);
    if (updateError) throw new Error(`Unable to publish the document index: ${updateError.message}`);
    throw new Error("The catalog source changed during indexing. Queue the document again.");
  }

  if (oldRevision) {
    const { error } = await client.from("library_document_chunks")
      .delete().eq("document_id", document.id).neq("revision_id", revisionId);
    if (error) console.warn("Could not remove an outdated library index revision:", error.message);
  }
}

async function processIndexJob(job: Record<string, unknown>) {
  const client = getServiceClient();
  if (job.job_type === "sync_catalog") {
    return await syncCatalog();
  }
  if (job.job_type === "sync_drive_folders") {
    const result = await syncGoogleDriveFolders({ includeAll: true });
    return {
      configured_folders: result.configured_folders,
      connected_folders: result.connected_folders,
      inaccessible_folders: result.inaccessible_folders,
    };
  }

  const { data: document, error } = await client
    .from("library_documents")
    .select("id, drive_file_id, title, source_provider, visibility, current_revision, status, source_modified_at, source_checksum")
    .eq("id", job.document_id)
    .single();
  if (error || !document) throw new Error(`Unable to load the queued document: ${error?.message || "not found"}`);
  const metadata = await getDriveMetadata(document.drive_file_id);
  if (
    document.current_revision &&
    String(document.source_modified_at || "") === String(metadata.modifiedTime || "") &&
    String(document.source_checksum || "") === String(metadata.md5Checksum || "")
  ) {
    const { data: unchanged, error: unchangedError } = await client.from("library_documents").update({
      status: "indexed",
      mime_type: String(metadata.mimeType || ""),
      file_name: String(metadata.name || document.title).slice(0, 500),
      file_size: Number.isFinite(Number(metadata.size)) ? Number(metadata.size) : null,
      error_message: null,
      updated_at: new Date().toISOString(),
    }).eq("id", document.id).eq("drive_file_id", document.drive_file_id).select("id").maybeSingle();
    if (unchangedError) throw new Error(`Unable to update document status: ${unchangedError.message}`);
    if (!unchanged) throw new Error("The catalog source changed during indexing. Queue the document again.");
    return { document_id: document.id, title: document.title, unchanged: true };
  }
  const { bytes, sections, extractedMetadata } = await extractDocumentSections(document.drive_file_id, metadata);
  await saveIndexedRevision(document as LibraryDocument, { ...metadata, ...extractedMetadata }, sections, bytes);
  return { document_id: document.id, title: document.title, sections: sections.length };
}

async function processQueue() {
  const client = getServiceClient();
  let processed = 0;
  for (; processed < 1; processed += 1) {
    const { data: claimed, error: claimError } = await client.rpc("claim_msofi_library_job");
    if (claimError) {
      console.error("Unable to claim a library indexing job:", claimError.message);
      return;
    }
    const job = Array.isArray(claimed) ? claimed[0] : claimed;
    if (!job) return;

    try {
      await processIndexJob(job as Record<string, unknown>);
      const { error } = await client.from("library_index_jobs").update({
        status: "succeeded",
        finished_at: new Date().toISOString(),
        error_message: null,
      }).eq("id", job.id);
      if (error) throw new Error(`Unable to complete indexing job: ${error.message}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("Library indexing job failed:", message);
      const { error: jobUpdateError } = await client.from("library_index_jobs").update({
        status: "failed",
        finished_at: new Date().toISOString(),
        error_message: message.slice(0, 800),
      }).eq("id", job.id);
      if (jobUpdateError) console.error("Unable to mark the library indexing job as failed:", jobUpdateError.message);
      if (job.document_id) {
        const { data: document, error: documentLookupError } = await client.from("library_documents")
          .select("current_revision")
          .eq("id", job.document_id)
          .maybeSingle();
        if (documentLookupError) {
          console.error("Unable to read library document after an indexing failure:", documentLookupError.message);
        } else {
          const { error: documentUpdateError } = await client.from("library_documents").update({
            status: document?.current_revision ? "indexed" : "failed",
            error_message: message.slice(0, 800),
            updated_at: new Date().toISOString(),
          }).eq("id", job.document_id);
          if (documentUpdateError) {
            console.error("Unable to record library document indexing failure:", documentUpdateError.message);
          }
        }
      }
    }
  }
  if (processed === 1) {
    const { count, error } = await client.from("library_index_jobs")
      .select("id", { count: "exact", head: true })
      .eq("status", "queued");
    if (error) {
      console.error("Unable to check for queued library jobs:", error.message);
      return;
    }
    if (count) {
      const runtime = globalThis as typeof globalThis & {
        EdgeRuntime?: { waitUntil: (promise: Promise<unknown>) => void };
      };
      const continuation = new Promise((resolve) => setTimeout(resolve, 750)).then(processQueue);
      if (runtime.EdgeRuntime?.waitUntil) runtime.EdgeRuntime.waitUntil(continuation);
      else void continuation;
    }
  }
}

function runQueueInBackground() {
  const task = processQueue();
  const runtime = globalThis as typeof globalThis & {
    EdgeRuntime?: { waitUntil: (promise: Promise<unknown>) => void };
  };
  if (runtime.EdgeRuntime?.waitUntil) runtime.EdgeRuntime.waitUntil(task);
  else void task;
}

async function embedQuery(query: string) {
  const synonyms: Record<string, string> = {
    bio: "biology",
    chem: "chemistry",
    maths: "mathematics",
    math: "mathematics",
    f4: "form four",
    msce: "Malawi School Certificate of Education",
    jce: "Junior Certificate of Education",
  };
  let expanded = query.replace(/\b(bio|chem|maths|math|f4|msce|jce)\b/gi, (term) =>
    `${term} ${synonyms[term.toLowerCase()] || ""}`
  ).trim();
  if (/\bbiology\b/i.test(expanded)) {
    expanded = `${expanded} biology textbook general biology cell biology human biology genetics ecology microbiology`;
  } else if (/\baccounting\b/i.test(expanded)) {
    expanded = `${expanded} accounting textbook financial accounting management accounting`;
  } else if (/\bcomputer science\b/i.test(expanded)) {
    expanded = `${expanded} computer science programming algorithms data structures`;
  } else if (/\bphysics\b/i.test(expanded)) {
    expanded = `${expanded} physics textbook mechanics electricity magnetism thermodynamics`;
  } else if (/\bagriculture\b/i.test(expanded)) {
    expanded = `${expanded} agriculture crop science livestock agricultural economics`;
  }
  const config = getRuntimeConfig();
  const [embedding] = await embedTexts([expanded || query], "RETRIEVAL_QUERY", config.geminiApiKey, config.embeddingModel);
  return embedding;
}

function getLibrarySearchValues(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => cleanQuery(entry))
    .filter(Boolean)
    .slice(0, 12);
}

function getReadableFileFormat(mimeType: string, fileName = "") {
  const normalizedMime = String(mimeType || "").toLowerCase();
  const name = String(fileName || "").toLowerCase();
  if (normalizedMime === "application/pdf" || name.endsWith(".pdf")) return "PDF";
  if (normalizedMime.includes("wordprocessingml.document") || name.endsWith(".docx")) return "DOCX";
  if (normalizedMime === "application/msword" || name.endsWith(".doc")) return "DOC";
  if (normalizedMime.includes("presentationml.presentation") || name.endsWith(".pptx")) return "PPTX";
  if (normalizedMime === "application/vnd.ms-powerpoint" || name.endsWith(".ppt")) return "PPT";
  if (normalizedMime.includes("spreadsheetml.sheet") || name.endsWith(".xlsx")) return "XLSX";
  if (normalizedMime === "application/vnd.ms-excel" || name.endsWith(".xls")) return "XLS";
  if (normalizedMime === "application/epub+zip" || name.endsWith(".epub")) return "EPUB";
  if (normalizedMime === "text/csv" || name.endsWith(".csv")) return "CSV";
  if (normalizedMime === "text/plain" || name.endsWith(".txt")) return "TXT";
  if (normalizedMime === "text/markdown" || name.endsWith(".md")) return "MD";
  if (normalizedMime === "application/rtf" || name.endsWith(".rtf")) return "RTF";
  if (normalizedMime === "application/vnd.oasis.opendocument.text" || name.endsWith(".odt")) return "ODT";
  if (normalizedMime === "application/vnd.oasis.opendocument.presentation" || name.endsWith(".odp")) return "ODP";
  if (normalizedMime === "application/vnd.oasis.opendocument.spreadsheet" || name.endsWith(".ods")) return "ODS";
  if (normalizedMime === "image/png" || name.endsWith(".png")) return "PNG";
  if (normalizedMime === "image/jpeg" || name.endsWith(".jpg") || name.endsWith(".jpeg")) return "JPG";
  if (normalizedMime === "image/webp" || name.endsWith(".webp")) return "WEBP";
  if (normalizedMime === "application/vnd.google-apps.document") return "DOC";
  if (normalizedMime === "application/vnd.google-apps.presentation") return "PPT";
  if (normalizedMime === "application/vnd.google-apps.spreadsheet") return "SHEET";
  return "Document";
}

function mapLibraryBook(row: Record<string, unknown>, fromContentIndex = false) {
  const documentId = String(row.document_id || row.id || "");
  const mimeType = String(row.mime_type || "");
  const downloadable = isSupportedDriveBook(mimeType) && row.can_download !== false;
  const previewAvailable = new Set([
    "application/pdf",
    "text/plain",
    "text/markdown",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/msword",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/vnd.ms-powerpoint",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.ms-excel",
    "application/epub+zip",
    "application/rtf",
    "application/vnd.oasis.opendocument.text",
    "application/vnd.oasis.opendocument.presentation",
    "application/vnd.oasis.opendocument.spreadsheet",
    "text/csv",
    "image/png",
    "image/jpeg",
    "image/webp",
    "application/vnd.google-apps.document",
    "application/vnd.google-apps.presentation",
    "application/vnd.google-apps.spreadsheet",
  ]).has(mimeType);
  return {
    id: documentId,
    document_id: documentId,
    drive_file_id: row.drive_file_id || null,
    source_provider: row.source_provider || (row.drive_file_id ? "google_drive" : "mebv"),
    title: row.title || "",
    description: row.description || "",
    subject: row.subject || "",
    level: row.level || "",
    category: row.category || "Library",
    author: row.author || "",
    publisher: row.publisher || "",
    publication_year: row.publication_year || null,
    license: row.license || "",
    file_name: row.file_name || "",
    file_size: row.file_size == null ? null : Number(row.file_size),
    mime_type: mimeType,
    file_format: getReadableFileFormat(mimeType, String(row.file_name || row.title || "")),
    downloadable,
    preview_available: previewAvailable,
    ...(fromContentIndex ? {
      page_number: row.page_number,
      section_number: row.section_number,
      excerpt: row.excerpt,
    } : {}),
    relevance: Number(row.relevance) || 0,
    source: "Msofi AI Library",
  };
}

function isMissingLibraryIndexError(message: string) {
  return /search_msofi_library|library_documents|library_document_chunks|library_index_jobs|schema cache|does not exist|not found/i.test(message);
}

function rankMetadataBook(book: Record<string, unknown>, searchValues: string[], author: string) {
  const title = String(book.title || "").toLowerCase();
  const authorText = String(book.author || "").toLowerCase();
  if (author && authorText.includes(author.toLowerCase())) return 1000;
  const searchableMetadata = [
    book.subject,
    book.category,
    book.description,
    book.publisher,
  ].join(" ").toLowerCase();
  return searchValues.reduce((bestScore, value, index) => {
    const candidate = value.toLowerCase();
    const candidateScore = title === candidate ? 1.1 - index * 0.001
      : title.includes(candidate) ? 0.95 - index * 0.001
        : authorText.includes(candidate) ? 0.9 - index * 0.001
          : String(book.subject || "").toLowerCase().includes(candidate) ? 0.8 - index * 0.001
            : searchableMetadata.includes(candidate) ? 0.65 - index * 0.001
              : 0.5 - index * 0.001;
    return Math.max(bestScore, candidateScore);
  }, 0);
}

async function searchMetadataBooks(searchValues: string[], author: string) {
  const values = [...new Set([author, ...searchValues]
    .map((value) => cleanQuery(value).replace(/['%_*]/g, ""))
    .filter((value) => value.length >= 2))].slice(0, 10);
  if (!values.length) return [];

  const fields = ["title", "author", "subject", "category", "description", "publisher"];
  const filters = values.flatMap((value) =>
    fields.map((field) => `${field}.ilike.%${value}%`)
  );
  const { data, error } = await getServiceClient()
    .from("library_documents")
    .select("id, source_book_id, source_provider, drive_file_id, title, description, subject, level, category, author, cover_url, publisher, publication_year, license, source_url, file_name, file_size, mime_type, thumbnail_url, parent_folder_id, can_download")
    .eq("visibility", "public")
    .in("status", ["queued", "processing", "indexed", "failed"])
    .or(filters.join(","))
    .limit(50);
  if (error) {
    const missingIndex = isMissingLibraryIndexError(error.message);
    throw new LibraryServiceError(
      `Library metadata search failed: ${error.message}`,
      missingIndex ? "missing_index" : "database",
      missingIndex ? 503 : 502,
    );
  }
  return (data || []) as Array<Record<string, unknown>>;
}

async function getIndexDiagnostics() {
  const client = getServiceClient();
  const [publicDocs, queuedJobs, failedJobs, syncJob] = await Promise.all([
    client.from("library_documents").select("id", { count: "exact", head: true }).eq("visibility", "public"),
    client.from("library_index_jobs").select("id", { count: "exact", head: true })
      .in("status", ["queued", "processing"]),
    client.from("library_index_jobs").select("id", { count: "exact", head: true })
      .eq("status", "failed"),
    client.from("library_index_jobs").select("id, status, error_message")
      .eq("job_type", "sync_catalog").order("created_at", { ascending: false }).limit(1).maybeSingle(),
  ]);
  const failure = publicDocs.error || queuedJobs.error || failedJobs.error || syncJob.error;
  if (failure) {
    const missingIndex = isMissingLibraryIndexError(failure.message);
    throw new LibraryServiceError(
      `Unable to inspect library index state: ${failure.message}`,
      missingIndex ? "missing_index" : "database",
      missingIndex ? 503 : 502,
    );
  }
  return {
    publicDocuments: publicDocs.count || 0,
    queuedJobs: queuedJobs.count || 0,
    failedJobs: failedJobs.count || 0,
    latestSync: syncJob.data || null,
  };
}

async function startInitialCatalogSyncIfNeeded(diagnostics: Awaited<ReturnType<typeof getIndexDiagnostics>>) {
  if (diagnostics.publicDocuments > 0 || diagnostics.queuedJobs > 0) return false;
  if (diagnostics.latestSync) return false;

  console.info(JSON.stringify({
    event: "msofi_library_initial_catalog_sync_started",
    reason: "public_library_index_empty",
  }));
  await enqueueCatalogSync();
  return true;
}

async function searchLibrary(body: Record<string, unknown>, user: AuthenticatedUser, requestId: string) {
  const originalQuery = String(body.original_query || body.message || body.query || "").trim().slice(0, 1000);
  const terms = extractBookSearchTerms(originalQuery);
  const suppliedQuery = cleanQuery(String(body.query || ""));
  const query = terms.query || suppliedQuery;
  if (!query) throw new LibraryServiceError("Enter a topic or question to search the indexed library.", "invalid_request", 400);
  const searchValues = [...new Set([
    query,
    suppliedQuery,
    ...terms.alternateQueries,
    ...getLibrarySearchValues(body.alternate_queries),
  ].map(cleanQuery).filter(Boolean))].slice(0, 12);
  const author = cleanQuery(String(body.author || terms.author || ""));
  console.info(JSON.stringify({
    event: "msofi_library_search_terms_extracted",
    request_id: requestId,
    original_query: originalQuery,
    query,
    alternate_queries: searchValues.slice(1),
    author: author || null,
  }));
  const documentId = body.document_id == null ? "" : String(body.document_id);
  if (documentId) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(documentId)) {
      throw new LibraryServiceError("A valid document identifier is required.", "invalid_request", 400);
    }
    const { data: document, error: documentError } = await getServiceClient()
      .from("library_documents")
      .select("id, visibility, status")
      .eq("id", documentId)
      .maybeSingle();
    if (documentError) throw new Error(`Unable to verify library document access: ${documentError.message}`);
    if (!document || document.status !== "indexed") throw new Error("The requested library document is not available.");
    if (document.visibility !== "public") await requireSuperAdmin(user);
  }

  let embedding: number[] | null = null;
  let embeddingWarning: string | null = null;
  try {
    embedding = await embedQuery(query);
  } catch (error) {
    embeddingWarning = error instanceof Error ? error.message : String(error);
    console.error("Semantic library query failed; using indexed full-text matches:", embeddingWarning);
  }

  const { data, error } = await getServiceClient().rpc("search_msofi_library", {
    p_query: query,
    p_embedding: embedding ? toVectorLiteral(embedding) : null,
    p_subject: null,
    p_level: String(body.level || "").slice(0, 100) || null,
    p_document_id: documentId || null,
    p_limit: 5,
  });
  let contentIndexIssue: string | null = null;
  if (error) {
    const message = `Library content search failed: ${error.message}`;
    contentIndexIssue = message;
    console.error("Msofi content search unavailable; trying other configured library sources:", error.message);
  }

  const contentRows = (data || []) as Array<Record<string, unknown>>;
  const sourceDocuments = new Map<string, Record<string, unknown>>();
  const contentDocumentIds = contentRows
    .map((row) => String(row.document_id || row.id || ""))
    .filter(Boolean);
  if (contentDocumentIds.length) {
    const { data: sourceRecords, error: sourceRecordsError } = await getServiceClient()
      .from("library_documents")
      .select("id, source_book_id, source_provider, drive_file_id, can_download, thumbnail_url, parent_folder_id")
      .in("id", contentDocumentIds);
    if (sourceRecordsError) {
      contentIndexIssue = `Unable to map content matches to source books: ${sourceRecordsError.message}`;
      console.error("Msofi content result metadata lookup failed:", sourceRecordsError.message);
    } else {
      for (const record of sourceRecords || []) {
        sourceDocuments.set(String(record.id), record);
      }
    }
  }
  const contentResults = contentRows.map((row) => {
    const result = mapLibraryBook(row, true);
    const sourceDocument = sourceDocuments.get(String(result.document_id)) || {};
    const sourceProvider = String(sourceDocument.source_provider || result.source_provider || "mebv");
    return {
      ...result,
      ...sourceDocument,
      source_book_id: sourceDocument.source_book_id || null,
      source_provider: sourceProvider,
      source: "Msofi AI Library",
    };
  });
  let metadataRows: Array<Record<string, unknown>> = [];
  let metadataSearchIssue = "";
  try {
    metadataRows = await searchMetadataBooks(searchValues, author);
  } catch (error) {
    metadataSearchIssue = error instanceof Error ? error.message : String(error);
    console.error("Msofi metadata search unavailable; trying configured Google Drive folders:", metadataSearchIssue);
  }
  const metadataResults = metadataRows.map((row) => ({
    ...mapLibraryBook(row),
    relevance: rankMetadataBook(row, searchValues, author),
  }));
  let driveResults: Array<Record<string, unknown>> = [];
  let driveSearchIssue = "";
  if (!documentId) {
    try {
      const driveSearch = await syncGoogleDriveFolders({ searchValues, author, maxFolders: 5 });
      driveResults = driveSearch.matching_books.map((book) => ({
        ...mapLibraryBook(book),
        relevance: Number(book.relevance) || 0,
      }));
    } catch (error) {
      driveSearchIssue = error instanceof Error ? error.message : String(error);
      console.error("Msofi configured Google Drive search failed:", driveSearchIssue);
    }
  }
  const byDocumentId = new Map<string, Record<string, unknown>>();
  const byDriveFileId = new Set<string>();
  for (const result of [...contentResults, ...metadataResults, ...driveResults]) {
    const documentKey = String(result.document_id || result.id || "");
    if (!documentKey) continue;
    const driveFileId = String(result.drive_file_id || "");
    if (driveFileId && byDriveFileId.has(driveFileId)) continue;
    if (driveFileId) byDriveFileId.add(driveFileId);
    const existing = byDocumentId.get(documentKey);
    byDocumentId.set(documentKey, existing
      ? { ...existing, ...result, excerpt: result.excerpt || existing.excerpt, relevance: Math.max(Number(existing.relevance) || 0, Number(result.relevance) || 0) }
      : result);
  }
  const results = [...byDocumentId.values()]
    .sort((left, right) => {
      const leftPrimary = String(left.source_provider || "") === "google_drive" ? 1 : 0;
      const rightPrimary = String(right.source_provider || "") === "google_drive" ? 1 : 0;
      const sourcePriority = rightPrimary - leftPrimary;
      return sourcePriority || (Number(right.relevance) || 0) - (Number(left.relevance) || 0);
    })
    .slice(0, 5);
  const publicResults = results.map((result) => {
    const publicResult = { ...result };
    for (const field of [
      "drive_file_id",
      "source_book_id",
      "source_provider",
      "thumbnail_url",
      "cover_url",
      "source_url",
      "parent_folder_id",
    ]) delete publicResult[field];
    return publicResult;
  });
  const diagnostics = {
    layers: [
      ...(contentIndexIssue
        ? ["content_index_missing"]
        : contentResults.length
          ? ["semantic_and_full_text"]
          : ["semantic_and_full_text_no_matches"]),
      ...(metadataResults.length ? ["metadata"] : ["metadata_no_matches"]),
      ...(driveResults.length ? ["google_drive"] : ["google_drive_no_matches"]),
    ],
    indexed_content_matches: contentResults.length,
    metadata_matches: metadataResults.length,
    google_drive_matches: driveResults.length,
  };
  let searchState = "complete";
  if (!results.length) {
    const indexState = await getIndexDiagnostics().catch(() => null);
    if (indexState?.queuedJobs > 0) {
      searchState = "indexing";
      diagnostics.layers.push("catalog_indexing_in_progress");
    } else if (indexState?.failedJobs > 0) {
      searchState = "partial_index";
      diagnostics.layers.push("some_indexing_jobs_failed");
    } else {
      searchState = "no_matches";
      diagnostics.layers.push("no_matching_records");
    }
    try {
      await enqueueDriveFolderSync();
    } catch (error) {
      diagnostics.layers.push("drive_discovery_retry_failed");
      console.error("Unable to queue Msofi library discovery:", error instanceof Error ? error.message : String(error));
    }
  }

  return {
    success: true,
    query,
    original_query: originalQuery,
    search_state: searchState,
    results: publicResults,
    count: publicResults.length,
    ...(metadataSearchIssue || driveSearchIssue
      ? { warning: results.length
        ? "Some book sources could not be checked; successful results are shown."
        : "One or more book sources could not be checked." }
      : {}),
    ...(contentIndexIssue ? { warning: results.length
      ? "The content search index is unavailable; successful metadata and Drive results are shown."
      : "The content search index is currently unavailable." } : {}),
    ...(embeddingWarning && !contentIndexIssue ? { warning: `Semantic matching was unavailable; results use text matching. ${embeddingWarning}` } : {}),
  };
}

async function getBookDetails(documentId: string, user: AuthenticatedUser) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(documentId)) {
    throw new Error("A valid book identifier is required.");
  }
  const { data, error } = await getServiceClient()
    .from("library_documents")
    .select("id, title, description, subject, level, category, author, cover_url, publisher, publication_year, license, source_url, file_name, file_size, mime_type, visibility, status, drive_file_id, source_provider, thumbnail_url, parent_folder_id, can_download")
    .eq("id", documentId)
    .maybeSingle();
  if (error) throw new Error(`Unable to retrieve the selected book: ${error.message}`);
  if (!data || (data.status !== "indexed" && data.source_provider !== "google_drive")) {
    throw new Error("The selected book is no longer available in the library.");
  }
  if (data.visibility !== "public") await requireSuperAdmin(user);

  const metadata = await getDriveMetadata(data.drive_file_id);
  const mimeType = String(metadata.mimeType || data.mime_type || "");
  const downloadable = isSupportedDriveBook(mimeType) && data.can_download !== false &&
    canDownloadDriveFile(metadata);
  const previewAvailable = new Set([
    "application/pdf",
    "text/plain",
    "text/markdown",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/msword",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/vnd.ms-powerpoint",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.ms-excel",
    "application/epub+zip",
    "application/rtf",
    "application/vnd.oasis.opendocument.text",
    "application/vnd.oasis.opendocument.presentation",
    "application/vnd.oasis.opendocument.spreadsheet",
    "text/csv",
    "image/png",
    "image/jpeg",
    "image/webp",
    "application/vnd.google-apps.document",
    "application/vnd.google-apps.presentation",
    "application/vnd.google-apps.spreadsheet",
  ]).has(mimeType);
  return {
    success: true,
    book: {
      id: data.id,
      title: data.title,
      description: data.description || "",
      subject: data.subject || "",
      level: data.level || "",
      category: data.category || "Library",
      author: data.author || "",
      publisher: data.publisher || "",
      publication_year: data.publication_year || null,
      license: data.license || "",
      file_name: String(metadata.name || data.file_name || data.title).slice(0, 500),
      file_size: metadata.size == null ? (data.file_size == null ? null : Number(data.file_size)) : Number(metadata.size),
      mime_type: mimeType,
      file_format: getReadableFileFormat(mimeType, String(metadata.name || data.file_name || data.title)),
      downloadable,
      preview_available: previewAvailable,
      source: "Msofi AI Library",
    },
  };
}

async function enqueueCatalogSync() {
  getMebvClient();
  const { data, error } = await getServiceClient().from("library_index_jobs")
    .insert({ job_type: "sync_catalog", status: "queued" })
    .select("id")
    .single();
  if (error) {
    if (error.code === "23505") {
      runQueueInBackground();
      return { success: true, queued: false, message: "A catalog sync is already running." };
    }
    throw new Error(`Unable to queue the catalog sync: ${error.message}`);
  }
  runQueueInBackground();
  return { success: true, queued: true, job_id: data.id, message: "Catalog sync queued. Documents will be indexed in the background." };
}

async function enqueueDriveFolderSync() {
  getConfiguredDriveFolderIds();
  await getDriveAccessToken();
  const { data, error } = await getServiceClient().from("library_index_jobs")
    .insert({ job_type: "sync_drive_folders", status: "queued" })
    .select("id")
    .single();
  if (error) {
    if (error.code === "23505") {
      runQueueInBackground();
      return { success: true, queued: false, message: "A Google Drive folder sync is already running." };
    }
    throw new Error(`Unable to queue the Google Drive folder sync: ${error.message}`);
  }
  runQueueInBackground();
  return {
    success: true,
    queued: true,
    job_id: data.id,
    message: "Google Drive folder access checks and indexing have started in the background.",
  };
}

async function listIndexStatus() {
  const client = getServiceClient();
  const [documents, jobs, driveFolders, driveDocumentCounts] = await Promise.all([
    client.from("library_documents")
      .select("id, title, subject, level, category, visibility, status, section_count, indexed_at, updated_at, error_message")
      .order("updated_at", { ascending: false })
      .limit(200),
    client.from("library_index_jobs")
      .select("id, job_type, document_id, status, attempts, error_message, created_at, finished_at")
      .order("created_at", { ascending: false })
      .limit(30),
    client.from("library_drive_folder_syncs")
      .select("folder_id, access_status, discovered_file_count, supported_file_count, indexed_file_count, queued_file_count, failed_file_count, indexing_status, most_recent_sync, error_message")
      .order("folder_id"),
    client.from("library_drive_folder_index_counts")
      .select("folder_id, status, document_count"),
  ]);
  if (documents.error) throw new Error(`Unable to load indexed documents: ${documents.error.message}`);
  if (jobs.error) throw new Error(`Unable to load indexing jobs: ${jobs.error.message}`);
  if (driveFolders.error) throw new Error(`Unable to load Google Drive folder diagnostics: ${driveFolders.error.message}`);
  if (driveDocumentCounts.error) throw new Error(`Unable to load Google Drive document indexing state: ${driveDocumentCounts.error.message}`);
  const folderIds = getConfiguredDriveFolderIds();
  const knownFolders = new Map((driveFolders.data || []).map((folder: Record<string, unknown>) => [String(folder.folder_id), folder]));
  const currentCounts = new Map<string, Record<string, number>>();
  for (const document of driveDocumentCounts.data || []) {
    const folderId = String(document.folder_id || "");
    if (!folderId) continue;
    const counts = currentCounts.get(folderId) || {};
    counts[String(document.status)] = Number(document.document_count) || 0;
    currentCounts.set(folderId, counts);
  }
  const folders = folderIds.map((folderId) => {
    const stored = knownFolders.get(folderId) || {
    folder_id: folderId,
    access_status: "not_tested",
    discovered_file_count: 0,
    supported_file_count: 0,
    indexed_file_count: 0,
    queued_file_count: 0,
    failed_file_count: 0,
    indexing_status: "not_started",
    most_recent_sync: null,
    error_message: null,
    };
    const counts = currentCounts.get(folderId) || {};
    return {
      ...stored,
      indexed_file_count: counts.indexed || 0,
      queued_file_count: (counts.queued || 0) + (counts.processing || 0),
      failed_file_count: counts.failed || 0,
      indexing_status: (counts.failed || 0) > 0
        ? "errors"
        : (counts.queued || 0) + (counts.processing || 0) > 0
          ? "indexing"
          : counts.indexed > 0
            ? "complete"
            : stored.indexing_status,
    };
  });
  return { success: true, documents: documents.data || [], jobs: jobs.data || [], drive_folders: folders };
}

async function checkLibraryHealth(requestId: string) {
  const config = getRuntimeConfig();
  const drive: {
    configured: boolean;
    reachable: boolean;
    testedFolders: number;
    connectedFolders: number;
    inaccessibleFolders: number;
    category?: string;
  } = {
    configured: Boolean(config.googleServiceAccountJson),
    reachable: false,
    testedFolders: 0,
    connectedFolders: 0,
    inaccessibleFolders: 0,
  };
  let folderIds: string[] = [];
  try {
    folderIds = getConfiguredDriveFolderIds();
  } catch (error) {
    drive.category = error instanceof Error ? error.message : String(error);
    drive.configured = false;
  }
  const index: { configured: boolean; reachable: boolean; category?: string } = {
    configured: Boolean(config.supabaseUrl && config.supabaseServiceRoleKey),
    reachable: false,
  };
  const catalog: { configured: boolean; reachable: boolean; category?: string } = {
    configured: Boolean(config.mebvSupabaseUrl && config.mebvServiceRoleKey),
    reachable: false,
  };

  if (index.configured) {
    const { error } = await getServiceClient().from("library_documents").select("id").limit(1);
    index.reachable = !error;
    if (error) {
      index.category = "database_unavailable";
      console.error(JSON.stringify({
        event: "msofi_library_health_failed",
        request_id: requestId,
        provider: "msofi_library_index",
        status: error.code || null,
        category: index.category,
      }));
    }
  } else {
    index.category = "not_configured";
  }
  if (catalog.configured) {
    const { error } = await getMebvClient().from("books").select("id").limit(1);
    catalog.reachable = !error;
    if (error) {
      catalog.category = "database_unavailable";
      console.error(JSON.stringify({
        event: "msofi_library_health_failed",
        request_id: requestId,
        provider: "mebv_catalog",
        status: error.code || null,
        category: catalog.category,
      }));
    }
  } else {
    catalog.category = "not_configured";
  }
  if (drive.configured && folderIds.length) {
    const { data: folders, error } = await getServiceClient().from("library_drive_folder_syncs")
      .select("folder_id, access_status")
      .in("folder_id", folderIds);
    if (error) {
      drive.category = "folder_diagnostics_unavailable";
    } else {
      drive.testedFolders = (folders || []).filter((folder: { access_status: string }) =>
        folder.access_status !== "not_tested"
      ).length;
      drive.connectedFolders = (folders || []).filter((folder: { access_status: string }) =>
        folder.access_status === "connected" || folder.access_status === "partial"
      ).length;
      drive.inaccessibleFolders = (folders || []).filter((folder: { access_status: string }) =>
        folder.access_status === "inaccessible"
      ).length;
      drive.reachable = drive.connectedFolders > 0;
      if (!drive.testedFolders) drive.category = "not_tested";
      else if (!drive.reachable) drive.category = "no_accessible_folders";
    }
  } else if (!drive.configured) {
    drive.category = drive.category || "not_configured";
  }
  return {
    success: true,
    correlation_id: requestId,
    health: {
      reachable: index.reachable && (catalog.reachable || drive.reachable),
      index,
      catalog,
      google_drive: drive,
    },
  };
}

async function retryDocument(documentId: string) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(documentId)) {
    throw new Error("A valid document identifier is required.");
  }
  const client = getServiceClient();
  const { error: updateError } = await client.from("library_documents").update({
    status: "queued",
    error_message: null,
    updated_at: new Date().toISOString(),
  }).eq("id", documentId);
  if (updateError) throw new Error(`Unable to reset the document status: ${updateError.message}`);
  const { error } = await client.from("library_index_jobs").insert({
    job_type: "index_document",
    document_id: documentId,
    status: "queued",
  });
  if (error) {
    if (error.code === "23505") {
      runQueueInBackground();
      return { success: true, queued: false, message: "This document is already queued." };
    }
    throw new Error(`Unable to retry document indexing: ${error.message}`);
  }
  runQueueInBackground();
  return { success: true, queued: true };
}

async function setDocumentVisibility(documentId: string, visibility: unknown) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(documentId)) {
    throw new Error("A valid document identifier is required.");
  }
  if (visibility !== "public" && visibility !== "private") {
    throw new Error("Choose whether the document should be public or private.");
  }
  const { data, error } = await getServiceClient().from("library_documents")
    .update({ visibility, updated_at: new Date().toISOString() })
    .eq("id", documentId)
    .select("id, visibility")
    .maybeSingle();
  if (error) throw new Error(`Unable to update document visibility: ${error.message}`);
  if (!data) throw new Error("The requested library document was not found.");
  return { success: true, document_id: data.id, visibility: data.visibility };
}

async function readThumbnailResponse(response: Response) {
  const declaredSize = Number(response.headers.get("content-length") || 0);
  if (declaredSize > MAX_THUMBNAIL_BYTES) {
    await response.body?.cancel();
    throw new Error("The generated document thumbnail is too large.");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("The thumbnail provider returned an empty image.");
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_THUMBNAIL_BYTES) {
      await reader.cancel();
      throw new Error("The generated document thumbnail is too large.");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

async function serveLibraryThumbnail(req: Request, body: Record<string, unknown>, user: AuthenticatedUser, requestId: string) {
  const documentId = String(body.document_id || "");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(documentId)) {
    throw new Error("A valid document identifier is required.");
  }
  const { data, error } = await getServiceClient()
    .from("library_documents")
    .select("id, drive_file_id, title, visibility, status, source_provider, thumbnail_url")
    .eq("id", documentId)
    .maybeSingle();
  if (error) throw new Error("Unable to verify thumbnail access.");
  if (!data || (data.status !== "indexed" && data.status !== "queued" && data.status !== "failed")) {
    throw new Error("This document is not available.");
  }
  if (data.visibility !== "public") await requireSuperAdmin(user);

  const metadata = await getDriveMetadata(data.drive_file_id);
  const mimeType = String(metadata.mimeType || "");
  const size = Number(metadata.size || 0);
  if (size > MAX_FILE_BYTES) throw new Error("This document is too large to generate a safe thumbnail.");
  const version = `${metadata.md5Checksum || ""}:${metadata.modifiedTime || ""}:${size}`;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(version)));
  const versionKey = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const cachePath = `${documentId}/${versionKey}`;
  const storage = getServiceClient().storage.from(LIBRARY_THUMBNAIL_BUCKET);
  const { data: cached, error: cacheError } = await storage.download(cachePath);
  if (cacheError && String((cacheError as { statusCode?: string }).statusCode || "") !== "404") {
    throw new Error(`Unable to read the private thumbnail cache: ${cacheError.message}`);
  }

  let imageBytes: Uint8Array;
  let imageType: string;
  if (cached) {
    imageBytes = new Uint8Array(await cached.arrayBuffer());
    imageType = cached.type;
  } else if (mimeType === "application/epub+zip") {
    const { bytes } = await driveRequest(data.drive_file_id);
    const preview = await extractEpubThumbnail(bytes);
    imageBytes = preview.bytes;
    imageType = preview.type;
  } else if (mimeType === "text/plain" || mimeType === "text/markdown" || mimeType === "text/csv") {
    const { bytes } = await driveRequest(data.drive_file_id);
    const sourceText = new TextDecoder().decode(bytes);
    const format = mimeType === "text/csv" ? "CSV" : "TXT";
    imageBytes = buildTextThumbnail(sourceText, format);
    imageType = "image/svg+xml";
  } else {
    let response: Response | null = null;
    if (mimeType.startsWith("image/") && size > 0 && size <= MAX_THUMBNAIL_BYTES) {
      response = await fetchDriveFileResponse(data.drive_file_id);
    } else {
      const thumbnailUrl = String(metadata.thumbnailLink || data.thumbnail_url || "");
      if (thumbnailUrl) {
        const url = new URL(thumbnailUrl);
        const trustedHost = url.hostname === "drive.google.com" || url.hostname.endsWith(".googleusercontent.com");
        if (url.protocol !== "https:" || !trustedHost) throw new Error("The document preview provider returned an invalid URL.");
        const token = await getDriveAccessToken();
        response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
      }
    }
    if (!response?.ok) throw new Error("An actual document thumbnail is not available.");
    imageBytes = await readThumbnailResponse(response);
    imageType = validatedThumbnailMime(imageBytes, response.headers.get("content-type") || "");
    if (!imageType) throw new Error("The document preview provider returned an unsupported image.");
  }

  if (imageBytes.byteLength > MAX_THUMBNAIL_BYTES) throw new Error("The generated document thumbnail is too large.");
  const { error: cacheWriteError } = await storage.upload(cachePath, imageBytes, {
    contentType: imageType,
    cacheControl: "31536000",
    upsert: true,
  });
  if (cacheWriteError) throw new Error(`Unable to cache the document thumbnail: ${cacheWriteError.message}`);

  return new Response(imageBytes, {
    status: 200,
    headers: {
      ...corsHeaders(req.headers.get("origin")),
      "Content-Type": imageType,
      "Cache-Control": "private, max-age=3600",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      "X-Content-Type-Options": "nosniff",
      "X-Correlation-ID": requestId,
    },
  });
}

function safeFilename(value: string) {
  return value.replace(/[\\/:*?"<>|\r\n]/g, "_").trim().slice(0, 240) || "library-document";
}

async function serveDocument(req: Request, body: Record<string, unknown>, user: AuthenticatedUser, requestId: string) {
  const documentId = String(body.document_id || "");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(documentId)) {
    throw new Error("A valid document identifier is required.");
  }
  const { data, error } = await getServiceClient()
    .from("library_documents")
    .select("id, drive_file_id, title, visibility, status, source_provider, can_download")
    .eq("id", documentId)
    .maybeSingle();
  if (error) throw new Error(`Unable to verify document access: ${error.message}`);
  if (!data || (data.status !== "indexed" && data.source_provider !== "google_drive")) {
    throw new Error("This document is not available.");
  }
  if (data.visibility !== "public") {
    await requireSuperAdmin(user);
  }

  const metadata = await getDriveMetadata(data.drive_file_id);
  const mimeType = String(metadata.mimeType || "application/octet-stream");
  if (!isSupportedDriveBook(mimeType) || data.can_download === false || !canDownloadDriveFile(metadata)) {
    throw new Error("Secure preview or download is not supported for this file type.");
  }
  if (body.download === false && (
    mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    mimeType === "application/msword"
  )) {
    const driveResponse = await fetchDriveFileResponse(data.drive_file_id);
    if (!driveResponse.ok) throw new Error("The Word document preview could not be retrieved.");
    const bytes = new Uint8Array(await driveResponse.arrayBuffer());
    const mammoth = await import("npm:mammoth@1.9.0");
    const result = await mammoth.default.extractRawText({
      arrayBuffer: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    });
    const text = String(result.value || "").trim();
    if (!text) throw new Error("No readable text was available for this Word document.");
    return new Response(text, {
      status: 200,
      headers: {
        ...corsHeaders(req.headers.get("origin")),
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Disposition": `inline; filename="${safeFilename(String(metadata.name || data.title))}.txt"`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Correlation-ID": requestId,
      },
    });
  }
  let responseMimeType = mimeType;
  let extension = "";
  let exportType = "";
  if (mimeType.startsWith("application/vnd.google-apps.")) {
    if (body.download === true) {
      exportType = mimeType.endsWith(".document")
        ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        : mimeType.endsWith(".presentation")
          ? "application/vnd.openxmlformats-officedocument.presentationml.presentation"
          : mimeType.endsWith(".spreadsheet")
            ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            : null;
    } else {
      exportType = mimeType.endsWith(".document")
        ? "application/pdf"
        : mimeType.endsWith(".presentation")
          ? "application/pdf"
          : mimeType.endsWith(".spreadsheet")
            ? "text/csv"
            : null;
    }
    if (!exportType) throw new Error("Preview or download is not supported for this Google Drive file type.");
    responseMimeType = exportType;
    extension = exportType === "application/pdf" ? ".pdf"
      : exportType === "text/csv" ? ".csv"
        : exportType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ? ".docx"
          : exportType === "application/vnd.openxmlformats-officedocument.presentationml.presentation" ? ".pptx"
            : exportType === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ? ".xlsx"
              : "";
  } else {
    extension = mimeType === "application/pdf" ? ".pdf"
      : mimeType === "application/epub+zip" ? ".epub"
        : mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ? ".docx"
          : mimeType === "text/markdown" ? ".md"
            : mimeType === "text/plain" ? ".txt" : "";
  }

  const disposition = body.download === true ? "attachment" : "inline";
  const filename = safeFilename(String(metadata.name || data.title));
  const outputFilename = extension && !filename.toLowerCase().endsWith(extension.toLowerCase())
    ? `${filename}${extension}`
    : filename;
  const asciiFilename = outputFilename.replace(/[^\x20-\x7E]/g, "_");
  const rangeHeader = body.download === true || mimeType !== "application/pdf" ? "" : (req.headers.get("range") || "");
  if (!exportType) {
    const driveResponse = await fetchDriveFileResponse(data.drive_file_id, "", rangeHeader);
    if (driveResponse.status === 416) {
      return new Response(null, {
        status: 416,
        headers: {
          ...corsHeaders(req.headers.get("origin")),
          "Content-Range": driveResponse.headers.get("content-range") || "bytes */*",
          "Accept-Ranges": "bytes",
          "Cache-Control": "private, no-store",
          "X-Correlation-ID": requestId,
        },
      });
    }
    if (!driveResponse.ok) {
      const details = await driveResponse.text().catch(() => "");
      throw new Error(`Google Drive file download failed (${driveResponse.status}): ${details.slice(0, 240)}`);
    }
    return new Response(driveResponse.body, {
      status: driveResponse.status,
      headers: {
        ...corsHeaders(req.headers.get("origin")),
        "Content-Type": mimeType,
        "Content-Disposition": `${disposition}; filename="${asciiFilename}"; filename*=UTF-8''${encodeURIComponent(outputFilename)}`,
        "Accept-Ranges": mimeType === "application/pdf" ? "bytes" : "none",
        ...(driveResponse.headers.get("content-length")
          ? { "Content-Length": driveResponse.headers.get("content-length")! }
          : {}),
        ...(driveResponse.headers.get("content-range")
          ? { "Content-Range": driveResponse.headers.get("content-range")! }
          : {}),
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Correlation-ID": requestId,
      },
    });
  }

  const { bytes: fileBytes } = await driveRequest(data.drive_file_id, exportType);
  const rangeMatch = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  let status = 200;
  let outputBytes = fileBytes;
  let contentRange: string | null = null;
  if (rangeMatch && !body.download) {
    const start = rangeMatch[1] ? Number(rangeMatch[1]) : 0;
    const end = rangeMatch[2] ? Number(rangeMatch[2]) : fileBytes.byteLength - 1;
    if (Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end >= start && start < fileBytes.byteLength) {
      const boundedEnd = Math.min(end, fileBytes.byteLength - 1);
      outputBytes = fileBytes.slice(start, boundedEnd + 1);
      status = 206;
      contentRange = `bytes ${start}-${boundedEnd}/${fileBytes.byteLength}`;
    }
  }
  return new Response(outputBytes, {
    status,
    headers: {
      ...corsHeaders(req.headers.get("origin")),
      "Content-Type": responseMimeType,
      "Content-Disposition": `${disposition}; filename="${asciiFilename}"; filename*=UTF-8''${encodeURIComponent(outputFilename)}`,
      "Accept-Ranges": "bytes",
      "Content-Length": String(outputBytes.byteLength),
      ...(contentRange ? { "Content-Range": contentRange } : {}),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Correlation-ID": requestId,
    },
  });
}

Deno.serve(async (req) => {
  const forwardedRequestId = req.headers.get("x-correlation-id") || "";
  const requestId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(forwardedRequestId)
    ? forwardedRequestId
    : crypto.randomUUID();
  const origin = req.headers.get("origin");
  const requestedHeaders = req.headers.get("access-control-request-headers") || "";
  console.info(JSON.stringify({
    event: "msofi_library_request_received",
    request_id: requestId,
    method: req.method,
    origin,
  }));
  if (req.method === "OPTIONS") {
    console.info(JSON.stringify({
      event: "msofi_library_preflight_completed",
      request_id: requestId,
      method: req.method,
      status: 200,
    }));
    return new Response(null, {
      status: 200,
      headers: {
        ...corsHeaders(origin, requestedHeaders),
        "X-Correlation-ID": requestId,
      },
    });
  }

  const finish = (response: Response) => {
    console.info(JSON.stringify({
      event: "msofi_library_request_completed",
      request_id: requestId,
      method: req.method,
      status: response.status,
    }));
    return response;
  };
  if (req.method !== "POST") {
    return finish(jsonResponse({ success: false, error: "Method not allowed.", category: "invalid_request" }, 405, origin, requestId));
  }
  if (origin && !ALLOWED_ORIGINS.has(origin)) {
    return finish(jsonResponse({ success: false, error: "Origin is not allowed.", category: "permission" }, 403, origin, requestId));
  }

  try {
    const user = await authenticate(req);
    const body = await req.json();
    const action = String(body.action || "search");

    if (action === "health") {
      await requireSuperAdmin(user);
      return finish(jsonResponse(await checkLibraryHealth(requestId), 200, origin, requestId));
    }

    if (
      action === "sync_catalog" || action === "sync_drive_folders" || action === "list_status" ||
      action === "retry_document" || action === "set_visibility"
    ) {
      await requireSuperAdmin(user);
      if (action === "sync_catalog") return finish(jsonResponse(await enqueueCatalogSync(), 202, origin, requestId));
      if (action === "sync_drive_folders") {
        return finish(jsonResponse(await enqueueDriveFolderSync(), 202, origin, requestId));
      }
      if (action === "list_status") return finish(jsonResponse(await listIndexStatus(), 200, origin, requestId));
      if (action === "set_visibility") {
        return finish(jsonResponse(await setDocumentVisibility(String(body.document_id || ""), body.visibility), 200, origin, requestId));
      }
      const documentId = String(body.document_id || "");
      return finish(jsonResponse(await retryDocument(documentId), 202, origin, requestId));
    }
    if (action === "document") {
      return finish(await serveDocument(req, body, user, requestId));
    }
    if (action === "thumbnail") {
      return finish(await serveLibraryThumbnail(req, body, user, requestId));
    }
    if (action === "book_details") {
      return finish(jsonResponse(await getBookDetails(String(body.document_id || ""), user), 200, origin, requestId));
    }
    if (action !== "search") {
      return finish(jsonResponse({ success: false, error: "Unsupported library action.", category: "invalid_request" }, 400, origin, requestId));
    }
    return finish(jsonResponse(await searchLibrary(body, user, requestId), 200, origin, requestId));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const category = error instanceof LibraryServiceError
      ? error.category
      : /configuration error|not configured|configuration is unavailable|configuration is incomplete|configuration must|required for authentication|SUPABASE_URL|MEBV_SUPABASE|GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON|GOOGLE_DRIVE_BOOK_FOLDER_IDS|GEMINI_API_KEY/i.test(message)
      ? "configuration"
      : /super admin|permission to access/i.test(message)
        ? "permission"
        : /authentication required|authentication is not configured|invalid or expired|session|user could not be verified/i.test(message)
          ? "authentication"
          : /google drive|drive file|service.account|google token/i.test(message)
            ? "google_drive"
            : /database|catalog|library search failed|unable to (?:retrieve|load|update|queue|verify|check|store|remove|publish|read|reset|retry|complete|find|hide)|supabase|indexing job/i.test(message)
              ? "database"
              : /valid .*identifier|enter a topic|unsupported library action|not available|not found|not supported|too many pages|limited to/i.test(message)
                ? "invalid_request"
                : "internal";
    const status = error instanceof LibraryServiceError ? error.status : category === "configuration" ? 503
      : category === "authentication" ? 401
        : category === "permission" ? 403
          : category === "invalid_request" ? 400
            : category === "database" || category === "google_drive" ? 502
              : 500;
    console.error(JSON.stringify({
      event: category === "database" || category === "missing_index" ? "msofi_library_database_failed"
        : category === "google_drive" ? "msofi_library_drive_failed"
          : "msofi_library_request_failed",
      request_id: requestId,
      method: req.method,
      category,
      status,
      error: message,
    }));
    return finish(jsonResponse({ success: false, results: [], error: message, category, correlation_id: requestId }, status, origin, requestId));
  }
});
