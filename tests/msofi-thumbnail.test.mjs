import assert from "node:assert/strict";
import test from "node:test";
import {
  buildTextThumbnail,
  validatedThumbnailMime,
} from "../supabase/functions/_shared/msofi-thumbnail.mjs";

test("TXT thumbnail includes the real opening excerpt and escapes markup", () => {
  const thumbnail = new TextDecoder().decode(buildTextThumbnail("First <chapter>\nActual opening", "TXT"));
  assert.match(thumbnail, /First &lt;chapter&gt;/);
  assert.match(thumbnail, /Actual opening/);
  assert.match(thumbnail, /MSOFI AI LIBRARY/);
});

test("CSV thumbnail shows the opening rows while respecting quoted commas", () => {
  const thumbnail = new TextDecoder().decode(buildTextThumbnail('Title,Author\n"Heart, lungs",A. Reader\nThird row,B. Writer', "CSV"));
  assert.match(thumbnail, /Title  \|  Author/);
  assert.match(thumbnail, /Heart, lungs/);
  assert.match(thumbnail, /Third row/);
});

test("thumbnail MIME validation requires matching raster signatures", () => {
  assert.equal(validatedThumbnailMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), "image/png"), "image/png");
  assert.equal(validatedThumbnailMime(new Uint8Array([0xff, 0xd8, 0xff]), "image/jpeg"), "image/jpeg");
  assert.equal(validatedThumbnailMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), "image/jpeg"), "");
  assert.equal(validatedThumbnailMime(new TextEncoder().encode("<svg></svg>"), "image/svg+xml"), "");
});
