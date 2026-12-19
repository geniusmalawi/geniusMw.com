import assert from "node:assert/strict";
import test from "node:test";
import {
  GOOGLE_DRIVE_BOOK_FOLDER_COUNT,
  GOOGLE_DRIVE_BOOK_FOLDER_IDS,
  deduplicateDriveBooks,
  isSupportedDriveBook,
  listGoogleDriveFolderTree,
  parseGoogleDriveBookFolderIds,
  rankDriveBook,
} from "../supabase/functions/_shared/msofi-drive-library.mjs";

const folderIds = Array.from({ length: GOOGLE_DRIVE_BOOK_FOLDER_COUNT }, (_, index) =>
  `folder_id_${String(index).padStart(3, "0")}`
);

test("accepts exactly twenty unique configured Google Drive folders", () => {
  assert.deepEqual(parseGoogleDriveBookFolderIds(JSON.stringify(GOOGLE_DRIVE_BOOK_FOLDER_IDS)), GOOGLE_DRIVE_BOOK_FOLDER_IDS);
});

test("rejects malformed, incomplete, duplicate, and invalid folder configuration", () => {
  assert.throws(() => parseGoogleDriveBookFolderIds("not-json"), /valid JSON/);
  assert.throws(() => parseGoogleDriveBookFolderIds(JSON.stringify(folderIds.slice(1))), /exactly 20/);
  assert.throws(() => parseGoogleDriveBookFolderIds(JSON.stringify([...folderIds.slice(1), folderIds[1]])), /unique/);
  assert.throws(() => parseGoogleDriveBookFolderIds(JSON.stringify([...folderIds.slice(1), "bad id"])), /invalid folder ID/);
});

test("recognizes supported book formats and excludes unsupported files", () => {
  for (const mimeType of [
    "application/pdf",
    "application/epub+zip",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.google-apps.document",
    "text/plain",
  ]) {
    assert.equal(isSupportedDriveBook(mimeType), true);
  }
  assert.equal(isSupportedDriveBook("image/png"), false);
  assert.equal(isSupportedDriveBook("application/zip"), false);
});

test("matches relevant book metadata without matching unrelated titles", () => {
  assert.ok(rankDriveBook({ name: "Biology for Secondary Schools.pdf" }, ["biology"]));
  assert.ok(rankDriveBook({ name: "Algebra", description: "mathematics textbook" }, ["mathematics"]));
  assert.equal(rankDriveBook({ name: "A history of Malawi" }, ["computer science"]), 0);
});

test("finds biology, mathematics, and computer science books by metadata", () => {
  const books = [
    { name: "Biology for Secondary Schools.pdf" },
    { name: "Mathematics: Form Four.epub" },
    { name: "Introduction to Computer Science.docx" },
  ];
  assert.ok(rankDriveBook(books[0], ["biology"]));
  assert.ok(rankDriveBook(books[1], ["mathematics"]));
  assert.ok(rankDriveBook(books[2], ["computer science"]));
});

test("deduplicates books by stable Google Drive file ID", () => {
  const first = { id: "document-a", drive_file_id: "drive-file-1", title: "First" };
  const duplicate = { id: "document-b", drive_file_id: "drive-file-1", title: "Duplicate" };
  const other = { id: "document-c", drive_file_id: "drive-file-2", title: "Other" };
  assert.deepEqual(deduplicateDriveBooks([first, duplicate, other]), [first, other]);
});

test("traverses nested folders, follows pagination, and deduplicates file IDs", async () => {
  const pages = new Map([
    ["root:", {
      nextPageToken: "page-2",
      files: [
        { id: "subfolder-1", mimeType: "application/vnd.google-apps.folder" },
        { id: "file-1", mimeType: "application/pdf" },
      ],
    }],
    ["root:page-2", {
      files: [{ id: "file-2", mimeType: "application/epub+zip" }],
    }],
    ["subfolder-1:", {
      files: [
        { id: "file-1", mimeType: "application/pdf" },
        { id: "file-3", mimeType: "text/plain" },
      ],
    }],
  ]);
  const result = await listGoogleDriveFolderTree("root", async (folderId, pageToken) => {
    const page = pages.get(`${folderId}:${pageToken}`);
    assert.ok(page, `unexpected folder page ${folderId}:${pageToken}`);
    return page;
  });
  assert.deepEqual(result.map((file) => file.id).sort(), ["file-1", "file-2", "file-3"]);
});

test("rejects a repeated Drive pagination token rather than looping forever", async () => {
  await assert.rejects(
    listGoogleDriveFolderTree("root", async (_folderId, pageToken) => ({
      nextPageToken: pageToken ? "repeat" : "repeat",
      files: [],
    })),
    /repeated a page token/
  );
});
