import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

const functionSource = await readFile(
  new URL("../supabase/functions/msofi-admin/index.ts", import.meta.url),
  "utf8"
);
const migrationSource = await readFile(
  new URL("../supabase/migrations/20261220010000_msofi_admin_command_centre.sql", import.meta.url),
  "utf8"
);
const frontendSource = await readFile(
  new URL("../js/admin.js", import.meta.url),
  "utf8"
);

test("admin function enforces server-side role and permission checks", () => {
  assert.match(functionSource, /role === "super_admin"/);
  assert.match(functionSource, /function requirePermission/);
  assert.match(functionSource, /Administrator access is required/);
  assert.match(functionSource, /Only Super Admin can create accounts/);
});

test("admin migration adds restricted roles and protected audit tables", () => {
  assert.match(migrationSource, /ADD VALUE IF NOT EXISTS 'admin'/);
  assert.match(migrationSource, /CREATE TABLE IF NOT EXISTS public\.msofi_admin_permissions/);
  assert.match(migrationSource, /CREATE TABLE IF NOT EXISTS public\.msofi_admin_audit/);
  assert.match(migrationSource, /REVOKE ALL ON public\.msofi_admin_audit FROM anon, authenticated/);
});

test("command-centre frontend uses the secure admin function", () => {
  assert.match(frontendSource, /functions\.invoke\('msofi-admin'/);
  assert.match(frontendSource, /action: 'command_overview'/);
  assert.match(frontendSource, /metric-active-users/);
  assert.match(frontendSource, /command-recent-audit/);
});
