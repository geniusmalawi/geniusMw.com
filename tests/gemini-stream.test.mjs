import assert from "node:assert/strict";
import test from "node:test";
import { readGeminiEventStream } from "../js/gemini-stream.js";

function createChunkedResponse(text, splits) {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(text);
  const stream = new ReadableStream({
    start(controller) {
      let offset = 0;
      for (const split of splits) {
        if (split > offset && split < bytes.length) {
          controller.enqueue(bytes.slice(offset, split));
          offset = split;
        }
      }
      controller.enqueue(bytes.slice(offset));
      controller.close();
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
}

test("joins ordered SSE text chunks across partial network reads and ignores thought signatures", async () => {
  const events = [
    { candidates: [{ content: { parts: [{ text: "Hello! How can I help" }] } }] },
    { candidates: [{ content: { parts: [{ text: " you today?" }] } }] },
    { candidates: [{ content: { parts: [{ text: "", thoughtSignature: "private-signature" }] } }] },
  ];
  const wireText = `${events.map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`).join("")}data: [DONE]\r\n\r\n`;
  const response = createChunkedResponse(wireText, [8, 41, 96, 153, 212, wireText.length - 4]);
  let displayed = "";
  let completed = false;

  await readGeminiEventStream(response, (chunk) => {
    displayed += chunk;
  });
  completed = true;

  assert.equal(displayed, "Hello! How can I help you today?");
  assert.equal(completed, true);
  assert.doesNotMatch(displayed, /private-signature/);
});

test("parses multi-line SSE data fields and reports malformed provider events", async () => {
  const response = createChunkedResponse(
    'data: {"candidates":[\ndata: {"content":{"parts":[{"text":"Complete"}]}}]}\n\n',
    [13, 30, 55],
  );
  let displayed = "";
  await readGeminiEventStream(response, (chunk) => {
    displayed += chunk;
  });
  assert.equal(displayed, "Complete");

  const malformedResponse = createChunkedResponse("data: {not-json}\n\n", [7]);
  await assert.rejects(
    readGeminiEventStream(malformedResponse, () => {}),
    /invalid streamed response event/,
  );
});
