import assert from "node:assert/strict";
import test from "node:test";
import { extractBookSearchTerms, isPreviousSearchFollowUp } from "../supabase/functions/_shared/msofi-search-terms.mjs";

const searchCases = [
  ["Find me biology textbooks.", "biology"],
  ["I want a biology book.", "biology"],
  ["Search for human anatomy books.", "human anatomy"],
  ["Download a mathematics textbook.", "mathematics"],
  ["Find books about physics.", "physics"],
  ["Find agricultural science textbooks.", "agricultural science"],
  ["Search for computer science books.", "computer science"],
  ["I want to download a biology textbook.", "biology"],
  ["Find me mathematics books.", "mathematics"],
  ["Download an introduction to computer science.", "computer science"],
  ["Find books about agricultural economics.", "agricultural economics"],
  ["Please give me physics textbooks.", "physics"],
];

for (const [message, expectedQuery] of searchCases) {
  test(`extracts "${expectedQuery}" from "${message}"`, () => {
    const extracted = extractBookSearchTerms(message);
    assert.equal(extracted.query, expectedQuery);
    assert.equal(extracted.originalQuery, message);
    assert.doesNotMatch(extracted.query, /^(?:me|books?|find|search|download)\b/i);
    assert.doesNotMatch(extracted.query, /[.!?]$/);
  });
}

test("preserves author names as a searchable field", () => {
  const extracted = extractBookSearchTerms("Find books written by Chinua Achebe.");
  assert.equal(extracted.author, "Chinua Achebe");
  assert.equal(extracted.query, "Chinua Achebe");
});

test("preserves meaningful title words while removing book-request wording", () => {
  const extracted = extractBookSearchTerms("Find books about Me Before You.");
  assert.equal(extracted.query, "Me Before You");
});

test("removes leftover book-request words and punctuation", () => {
  const extracted = extractBookSearchTerms("books biology .");
  assert.equal(extracted.query, "biology");
});

test("adds related biological search phrases without replacing the primary query", () => {
  const extracted = extractBookSearchTerms("Find me biology textbooks.");
  assert.equal(extracted.query, "biology");
  assert.ok(extracted.alternateQueries.includes("human biology"));
  assert.ok(extracted.alternateQueries.includes("genetics"));
});

test("understands imperfect anatomy presentation requests", () => {
  const extracted = extractBookSearchTerms("Looking of anatomy and physiology presentation cardiovascular system.");
  assert.equal(extracted.documentType, "presentation");
  assert.equal(extracted.preferredFormat, "PPTX");
  assert.equal(extracted.academicDiscipline, "human anatomy");
  assert.ok(extracted.alternateQueries.includes("cardiovascular system"));
  assert.doesNotMatch(extracted.query, /\bme biology\b/i);
});

test("extracts presentation and file format intent", () => {
  const extracted = extractBookSearchTerms("Anatomy cardiovascular system ppt.");
  assert.equal(extracted.documentType, "presentation");
  assert.equal(extracted.preferredFormat, "PPTX");
});

test("recognizes list-them follow-up requests", () => {
  assert.equal(isPreviousSearchFollowUp("List them"), true);
  assert.equal(isPreviousSearchFollowUp("Show the results"), true);
  assert.equal(isPreviousSearchFollowUp("Find biology textbooks"), false);
});
