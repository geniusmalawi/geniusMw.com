import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

const platformFunction = await readFile(
  new URL("../supabase/functions/msofi-platform/index.ts", import.meta.url),
  "utf8"
);
const platformMigration = await readFile(
  new URL("../supabase/migrations/20261219210000_msofi_academic_platform.sql", import.meta.url),
  "utf8"
);
const frontend = await readFile(
  new URL("../js/msofi-ai.js", import.meta.url),
  "utf8"
);

test("platform function exposes study, workspace, creation and download actions", () => {
  for (const action of [
    "workspace_save",
    "workspace_list",
    "progress_upsert",
    "bookmark_create",
    "highlight_create",
    "note_create",
    "study_generate",
    "revision_plan",
    "create_document",
    "download_document",
  ]) {
    assert.match(platformFunction, new RegExp(`action === "${action}"`));
  }
});

test("platform migration enables RLS and private generated-file storage", () => {
  assert.match(platformMigration, /ALTER TABLE public\.msofi_workspace_documents ENABLE ROW LEVEL SECURITY/);
  assert.match(platformMigration, /auth\.uid\(\) = user_id/);
  assert.match(platformMigration, /'msofi-generated'/);
  assert.match(platformMigration, /public = false/);
});

test("frontend provides working Study, Workspace and Create sidebar entry points", () => {
  assert.match(frontend, /openAcademicPlatformModal/);
  assert.match(frontend, /data-platform-study="true"/);
  assert.match(frontend, /data-platform-workspace="true"/);
  assert.match(frontend, /data-platform-create="true"/);
});
