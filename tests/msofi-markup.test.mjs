import assert from "node:assert/strict";
import test from "node:test";
import { isLibraryMarkup } from "../js/msofi-markup.mjs";

test("does not classify ordinary conversation as library markup", () => {
  assert.equal(isLibraryMarkup("Hello. How can I help?"), false);
  assert.equal(isLibraryMarkup("<p>Here is a regular answer.</p>"), false);
  assert.equal(isLibraryMarkup("<article class='msofi-book-card'>Quoted example</article>"), false);
});

test("recognizes a genuine library result card with document actions", () => {
  const markup = `
    <article class="msofi-library-result-card msofi-book-card" data-library-recommendation-id="doc-1">
      <div class="msofi-book-card-content">
        <button data-library-document-action="preview" data-library-document-id="doc-1">Preview</button>
      </div>
    </article>
  `;
  assert.equal(isLibraryMarkup(markup), true);
});

test("rejects library-looking user input and safely handles missing or malformed markup", () => {
  assert.equal(isLibraryMarkup(null), false);
  assert.equal(isLibraryMarkup(undefined), false);
  assert.equal(isLibraryMarkup("<article class='msofi-book-card'>unfinished"), false);
  assert.equal(isLibraryMarkup("<article class='msofi-book-card' data-library-document-action='download'>x", "user"), false);
  assert.doesNotThrow(() => isLibraryMarkup("<article class='msofi-book-card'>unfinished"));
});
