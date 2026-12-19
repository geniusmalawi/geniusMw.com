import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const sourcePath = new URL("../js/msofi-ai.js", import.meta.url);
const sourceFile = fileURLToPath(sourcePath);

test("Msofi AI frontend parses as a complete JavaScript module", () => {
  const result = spawnSync(process.execPath, ["--check", sourceFile], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("Msofi AI keeps the speak icon and composer listeners in valid functions", async () => {
  const source = await readFile(sourcePath, "utf8");
  const iconFunction = source.slice(
    source.indexOf("function getMessageActionIcon"),
    source.indexOf("function buildMessageToolbarHtml")
  );
  const composerFunction = source.slice(
    source.indexOf("function setupMessagingSubmission")
  );

  assert.match(iconFunction, /if \(action === 'speak'\)[\s\S]*?return `<svg/);
  assert.match(composerFunction, /input\.addEventListener\('keydown'/);
  assert.match(composerFunction, /form\.addEventListener\('submit'/);
  assert.match(composerFunction, /event\.key !== 'Enter'/);
  assert.match(composerFunction, /event\.shiftKey/);
});
