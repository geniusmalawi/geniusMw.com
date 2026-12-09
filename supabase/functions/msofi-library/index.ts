import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { embedTexts, toVectorLiteral } from "../_shared/library_embeddings.ts";
import { cleanQuery, extractBookSearchTerms } from "../_shared/msofi-search-terms.mjs";

const VECTOR_DIMENSIONS = 768;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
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
    `${DRIVE_API}/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,size,modifiedTime,md5Checksum&supportsAllDrives=true`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(`Google Drive metadata lookup failed (${response.status}): ${payload.error?.message || "access denied"}`);
  }
  if (Number(payload.size || 0) > MAX_FILE_BYTES) {
    throw new Error("This document is larger than the 25 MB indexing limit.");
  }
  return payload;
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

async function extractPdfSections(bytes: Uint8Array) {
  const pdfjs = await import("npm:pdfjs-dist@4.10.38/legacy/build/pdf.mjs");
  const pdf = await pdfjs.getDocument({ data: bytes, disableWorker: true, useWorkerFetch: false }).promise;
  if (pdf.numPages > MAX_PDF_PAGES) {
    throw new Error(`This PDF has ${pdf.numPages} pages. The indexing limit is ${MAX_PDF_PAGES} pages.`);
  }

  const pageTexts: Array<{ pageNumber: number; text: string }> = [];
  const missingTextPages: number[] = [];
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
  return pageTexts.flatMap((page) =>
    splitIntoSections(page.text || ocrPages.get(page.pageNumber) || "", page.pageNumber)
  );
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

  if (mimeType === "application/pdf" || exportMimeType === "application/pdf") {
    sections = await extractPdfSections(bytes);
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
    throw new Error(`Unsupported document type for indexing: ${mimeType || "unknown MIME type"}. Use PDF or Google Docs, Slides, or Sheets.`);
  }

  const totalChars = sections.reduce((total, section) => total + section.text.length, 0);
  if (!sections.length || totalChars < 40) {
    throw new Error("No usable text was extracted from this document.");
  }
  if (totalChars > MAX_EXTRACTED_CHARS) {
    throw new Error("Extracted text exceeds the 1.5 MB indexing limit.");
  }
  return { bytes, sections };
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

  const { data: document, error } = await client
    .from("library_documents")
    .select("id, drive_file_id, title, visibility, current_revision, status, source_modified_at, source_checksum")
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
  const { bytes, sections } = await extractDocumentSections(document.drive_file_id, metadata);
  await saveIndexedRevision(document as LibraryDocument, metadata, sections, bytes);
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

function mapLibraryBook(row: Record<string, unknown>, fromContentIndex = false) {
  const documentId = String(row.document_id || row.id || "");
  const mimeType = String(row.mime_type || "");
  const supportedMimeTypes = new Set([
    "application/pdf",
    "text/plain",
    "text/markdown",
    "application/vnd.google-apps.document",
    "application/vnd.google-apps.presentation",
    "application/vnd.google-apps.spreadsheet",
  ]);
  return {
    id: documentId,
    document_id: documentId,
    source_book_id: row.source_book_id || null,
    title: row.title || "",
    description: row.description || "",
    subject: row.subject || "",
    level: row.level || "",
    category: row.category || "Library",
    author: row.author || "",
    cover_url: safeCatalogUrl(row.cover_url),
    publisher: row.publisher || "",
    publication_year: row.publication_year || null,
    license: row.license || "",
    source_url: safeCatalogUrl(row.source_url),
    file_name: row.file_name || "",
    file_size: row.file_size == null ? null : Number(row.file_size),
    mime_type: mimeType,
    file_format: mimeType.replace("application/vnd.google-apps.", "Google ").replace("application/", "").replace("text/", "").toUpperCase(),
    downloadable: supportedMimeTypes.has(mimeType),
    preview_available: supportedMimeTypes.has(mimeType),
    ...(fromContentIndex ? {
      page_number: row.page_number,
      section_number: row.section_number,
      excerpt: row.excerpt,
    } : {}),
    relevance: Number(row.relevance) || 0,
    source: "MEBV Library document",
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
    .select("id, source_book_id, title, description, subject, level, category, author, cover_url, publisher, publication_year, license, source_url, file_name, file_size, mime_type")
    .eq("visibility", "public")
    .eq("status", "indexed")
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
    const missingIndex = isMissingLibraryIndexError(error.message);
    if (!missingIndex) throw new LibraryServiceError(message, "database", 502);
    contentIndexIssue = message;
  }

  const contentRows = (data || []) as Array<Record<string, unknown>>;
  const sourceBookIds = new Map<string, unknown>();
  const contentDocumentIds = contentRows
    .map((row) => String(row.document_id || row.id || ""))
    .filter(Boolean);
  if (contentDocumentIds.length) {
    const { data: sourceRecords, error: sourceRecordsError } = await getServiceClient()
      .from("library_documents")
      .select("id, source_book_id")
      .in("id", contentDocumentIds);
    if (sourceRecordsError) {
      throw new LibraryServiceError(`Unable to map content matches to source books: ${sourceRecordsError.message}`, "database", 502);
    }
    for (const record of sourceRecords || []) {
      sourceBookIds.set(String(record.id), record.source_book_id);
    }
  }
  const contentResults = contentRows.map((row) => {
    const result = mapLibraryBook(row, true);
    return {
      ...result,
      source_book_id: sourceBookIds.get(String(result.document_id)) || null,
    };
  });
  const metadataRows = await searchMetadataBooks(searchValues, author);
  const metadataResults = metadataRows.map((row) => ({
    ...mapLibraryBook(row),
    relevance: rankMetadataBook(row, searchValues, author),
  }));
  if (contentIndexIssue && !metadataResults.length) {
    throw new LibraryServiceError(contentIndexIssue, "missing_index", 503);
  }
  const byDocumentId = new Map<string, Record<string, unknown>>();
  for (const result of [...contentResults, ...metadataResults]) {
    const documentKey = String(result.document_id || "");
    if (!documentKey) continue;
    const existing = byDocumentId.get(documentKey);
    byDocumentId.set(documentKey, existing
      ? { ...existing, ...result, excerpt: result.excerpt || existing.excerpt, relevance: Math.max(Number(existing.relevance) || 0, Number(result.relevance) || 0) }
      : result);
  }
  const results = [...byDocumentId.values()]
    .sort((left, right) => (Number(right.relevance) || 0) - (Number(left.relevance) || 0))
    .slice(0, 5);
  const diagnostics = {
    layers: [
      ...(contentIndexIssue
        ? ["content_index_missing"]
        : contentResults.length
          ? ["semantic_and_full_text"]
          : ["semantic_and_full_text_no_matches"]),
      ...(metadataResults.length ? ["metadata"] : ["metadata_no_matches"]),
    ],
    indexed_content_matches: contentResults.length,
    metadata_matches: metadataResults.length,
  };
  let searchState = "complete";
  if (!results.length) {
    const indexState = await getIndexDiagnostics();
    const syncStarted = await startInitialCatalogSyncIfNeeded(indexState);
    if (syncStarted || indexState.queuedJobs > 0) {
      searchState = "indexing";
      diagnostics.layers.push(syncStarted ? "catalog_sync_started" : "catalog_indexing_in_progress");
    } else if (indexState.latestSync?.status === "failed" || indexState.failedJobs > 0) {
      throw new LibraryServiceError(
        indexState.latestSync?.status === "failed"
          ? `Catalog indexing failed: ${indexState.latestSync.error_message || "No details were recorded."}`
          : "Library documents are present, but indexing jobs have failed. Check the Msofi library indexing status.",
        "indexing",
        502,
      );
    } else {
      searchState = indexState.publicDocuments === 0 && indexState.latestSync
        ? "empty_catalog"
        : indexState.publicDocuments > 0
          ? "indexing"
          : "no_matches";
      diagnostics.layers.push(indexState.latestSync ? "catalog_sync_completed" : "no_indexed_catalog_records");
    }
  }

  return {
    success: true,
    source: contentResults.length && metadataResults.length
      ? "indexed_document_content+metadata"
      : contentResults.length
        ? "indexed_document_content"
        : metadataResults.length
          ? "library_metadata"
          : "indexed_document_content+metadata",
    query,
    original_query: originalQuery,
    search_state: searchState,
    diagnostics,
    results,
    count: results.length,
    ...(contentIndexIssue ? { warning: "The content search index is unavailable; results were found through library metadata." } : {}),
    ...(embeddingWarning && !contentIndexIssue ? { warning: `Semantic matching was unavailable; results use text matching. ${embeddingWarning}` } : {}),
  };
}

async function getBookDetails(documentId: string, user: AuthenticatedUser) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(documentId)) {
    throw new Error("A valid book identifier is required.");
  }
  const { data, error } = await getServiceClient()
    .from("library_documents")
    .select("id, title, description, subject, level, category, author, cover_url, publisher, publication_year, license, source_url, file_name, file_size, mime_type, visibility, status, drive_file_id")
    .eq("id", documentId)
    .maybeSingle();
  if (error) throw new Error(`Unable to retrieve the selected book: ${error.message}`);
  if (!data || data.status !== "indexed") throw new Error("The selected book is no longer available in the library.");
  if (data.visibility !== "public") await requireSuperAdmin(user);

  const metadata = await getDriveMetadata(data.drive_file_id);
  const mimeType = String(metadata.mimeType || data.mime_type || "");
  const supportedMimeTypes = new Set([
    "application/pdf",
    "text/plain",
    "text/markdown",
    "application/vnd.google-apps.document",
    "application/vnd.google-apps.presentation",
    "application/vnd.google-apps.spreadsheet",
  ]);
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
      cover_url: safeCatalogUrl(data.cover_url),
      publisher: data.publisher || "",
      publication_year: data.publication_year || null,
      license: data.license || "",
      source_url: safeCatalogUrl(data.source_url),
      file_name: String(metadata.name || data.file_name || data.title).slice(0, 500),
      file_size: metadata.size == null ? (data.file_size == null ? null : Number(data.file_size)) : Number(metadata.size),
      mime_type: mimeType,
      file_format: mimeType.replace("application/vnd.google-apps.", "Google ").replace("application/", "").replace("text/", "").toUpperCase(),
      downloadable: supportedMimeTypes.has(mimeType),
      preview_available: supportedMimeTypes.has(mimeType),
      source: "MEBV Library",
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

async function listIndexStatus() {
  const client = getServiceClient();
  const [documents, jobs] = await Promise.all([
    client.from("library_documents")
      .select("id, title, subject, level, category, visibility, status, section_count, indexed_at, updated_at, error_message")
      .order("updated_at", { ascending: false })
      .limit(200),
    client.from("library_index_jobs")
      .select("id, job_type, document_id, status, attempts, error_message, created_at, finished_at")
      .order("created_at", { ascending: false })
      .limit(30),
  ]);
  if (documents.error) throw new Error(`Unable to load indexed documents: ${documents.error.message}`);
  if (jobs.error) throw new Error(`Unable to load indexing jobs: ${jobs.error.message}`);
  return { success: true, documents: documents.data || [], jobs: jobs.data || [] };
}

async function checkLibraryHealth(requestId: string) {
  const config = getRuntimeConfig();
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
  return {
    success: true,
    correlation_id: requestId,
    health: {
      reachable: index.reachable && catalog.reachable,
      index,
      catalog,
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
    .select("id, drive_file_id, title, visibility, status")
    .eq("id", documentId)
    .maybeSingle();
  if (error) throw new Error(`Unable to verify document access: ${error.message}`);
  if (!data || data.status !== "indexed") throw new Error("This document is not available.");
  if (data.visibility !== "public") {
    await requireSuperAdmin(user);
  }

  const metadata = await getDriveMetadata(data.drive_file_id);
  const mimeType = String(metadata.mimeType || "application/octet-stream");
  const downloadableMimeTypes = new Set(["application/pdf", "text/plain", "text/markdown"]);
  const supportedWorkspaceTypes = new Set([
    "application/vnd.google-apps.document",
    "application/vnd.google-apps.presentation",
    "application/vnd.google-apps.spreadsheet",
  ]);
  if (!downloadableMimeTypes.has(mimeType) && !supportedWorkspaceTypes.has(mimeType)) {
    throw new Error("Secure preview or download is not supported for this file type.");
  }
  let fileBytes: Uint8Array;
  let responseMimeType = mimeType;
  let extension = "";
  if (mimeType.startsWith("application/vnd.google-apps.")) {
    const exportType = mimeType.endsWith(".document")
      ? "application/pdf"
      : mimeType.endsWith(".presentation")
        ? "application/pdf"
        : mimeType.endsWith(".spreadsheet")
          ? "text/csv"
          : null;
    if (!exportType) throw new Error("Preview or download is not supported for this Google Drive file type.");
    ({ bytes: fileBytes } = await driveRequest(data.drive_file_id, exportType));
    responseMimeType = exportType;
    extension = exportType === "application/pdf" ? ".pdf" : ".csv";
  } else {
    ({ bytes: fileBytes } = await driveRequest(data.drive_file_id));
    extension = mimeType === "application/pdf" ? ".pdf" : "";
  }

  const disposition = body.download === true ? "attachment" : "inline";
  const filename = safeFilename(String(metadata.name || data.title));
  const outputFilename = extension && !filename.toLowerCase().endsWith(extension.toLowerCase())
    ? `${filename}${extension}`
    : filename;
  const asciiFilename = outputFilename.replace(/[^\x20-\x7E]/g, "_");
  const rangeHeader = body.download === true ? "" : (req.headers.get("range") || "");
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

    if (action === "sync_catalog" || action === "list_status" || action === "retry_document" || action === "set_visibility") {
      await requireSuperAdmin(user);
      if (action === "sync_catalog") return finish(jsonResponse(await enqueueCatalogSync(), 202, origin, requestId));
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
      : /configuration error|not configured|configuration is unavailable|configuration is incomplete|configuration must|required for authentication|SUPABASE_URL|MEBV_SUPABASE|GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON|GEMINI_API_KEY/i.test(message)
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
