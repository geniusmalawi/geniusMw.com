export const GOOGLE_DRIVE_BOOK_FOLDER_COUNT = 20;

const DRIVE_ID_PATTERN = /^[A-Za-z0-9_-]{10,}$/;

export function parseGoogleDriveBookFolderIds(rawValue) {
  let parsed;
  try {
    parsed = JSON.parse(String(rawValue || ""));
  } catch {
    throw new Error("GOOGLE_DRIVE_BOOK_FOLDER_IDS must be valid JSON.");
  }
  if (!Array.isArray(parsed) || parsed.length !== GOOGLE_DRIVE_BOOK_FOLDER_COUNT) {
    throw new Error(`GOOGLE_DRIVE_BOOK_FOLDER_IDS must contain exactly ${GOOGLE_DRIVE_BOOK_FOLDER_COUNT} folder IDs.`);
  }
  if (parsed.some((id) => typeof id !== "string" || !DRIVE_ID_PATTERN.test(id))) {
    throw new Error("GOOGLE_DRIVE_BOOK_FOLDER_IDS contains an invalid folder ID.");
  }
  if (new Set(parsed).size !== parsed.length) {
    throw new Error("GOOGLE_DRIVE_BOOK_FOLDER_IDS must contain unique folder IDs.");
  }
  return parsed;
}

const SUPPORTED_DRIVE_MIME_TYPES = new Set([
  "application/pdf",
  "application/epub+zip",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.google-apps.document",
  "application/vnd.google-apps.presentation",
  "application/vnd.google-apps.spreadsheet",
  "text/plain",
  "text/markdown",
]);

export function isSupportedDriveBook(mimeType) {
  return SUPPORTED_DRIVE_MIME_TYPES.has(String(mimeType || ""));
}

export async function listGoogleDriveFolderTree(rootFolderId, listPage) {
  const pendingFolders = [rootFolderId];
  const visitedFolders = new Set();
  const filesById = new Map();
  while (pendingFolders.length) {
    const folderId = pendingFolders.pop();
    if (visitedFolders.has(folderId)) continue;
    visitedFolders.add(folderId);
    const visitedPageTokens = new Set();
    let pageToken = "";
    do {
      if (pageToken && visitedPageTokens.has(pageToken)) {
        throw new Error(`Google Drive pagination repeated a page token while listing folder ${folderId}.`);
      }
      if (pageToken) visitedPageTokens.add(pageToken);
      const page = await listPage(folderId, pageToken);
      for (const file of page.files || []) {
        if (file.mimeType === "application/vnd.google-apps.folder") {
          if (file.id) pendingFolders.push(String(file.id));
        } else if (file.id) {
          filesById.set(String(file.id), file);
        }
      }
      pageToken = page.nextPageToken || "";
    } while (pageToken);
  }
  return [...filesById.values()];
}

export function rankDriveBook(file, searchValues, author = "") {
  const title = String(file.name || "").toLocaleLowerCase();
  const searchableText = [
    title,
    file.description,
    file.subject,
    file.author,
    file.mimeType,
  ].join(" ").toLocaleLowerCase();
  const normalizedAuthor = String(author || "").trim().toLocaleLowerCase();
  if (normalizedAuthor && searchableText.includes(normalizedAuthor)) return 1;

  let bestScore = 0;
  for (const rawValue of searchValues) {
    const value = String(rawValue || "").trim().toLocaleLowerCase();
    if (!value) continue;
    if (title === value) bestScore = Math.max(bestScore, 1);
    else if (title.includes(value)) bestScore = Math.max(bestScore, 0.95);
    else if (searchableText.includes(value)) bestScore = Math.max(bestScore, 0.8);
    else {
      const terms = value.split(/\s+/).filter((term) => term.length > 2);
      if (!terms.length) continue;
      const matched = terms.filter((term) => searchableText.includes(term)).length;
      if (matched) bestScore = Math.max(bestScore, 0.45 * matched / terms.length);
    }
  }
  return bestScore;
}

export function deduplicateDriveBooks(books) {
  const byDriveId = new Map();
  for (const book of books) {
    const key = String(book.drive_file_id || book.id || "");
    if (key && !byDriveId.has(key)) byDriveId.set(key, book);
  }
  return [...byDriveId.values()];
}
