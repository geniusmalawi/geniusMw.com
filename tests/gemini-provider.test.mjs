import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_GEMINI_FALLBACK_MODELS,
  DEFAULT_GEMINI_MODEL,
  getGeminiModelCandidates,
  runGeminiWithFallback,
} from "../supabase/functions/_shared/gemini_provider.ts";

test("uses documented production model identifiers and deduplicates configured fallbacks", () => {
  assert.deepEqual(DEFAULT_GEMINI_MODEL, "gemini-3.8-flash");
  assert.deepEqual(DEFAULT_GEMINI_FALLBACK_MODELS, ["gemini-3.6-flash", "gemini-3.5-flash-lite"]);
  assert.deepEqual(
    getGeminiModelCandidates("gemini-3.8-flash", "gemini-3.6-flash, gemini-3.5-flash-lite"),
    ["gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite"],
  );
  assert.throws(() => getGeminiModelCandidates("not a model", "gemini-3.6-flash"), /GEMINI_MODEL/);
});

test("does not retry or fall back after invalid Gemini credentials", async () => {
  const attempted = [];
  const result = await runGeminiWithFallback(
    ["primary", "fallback"],
    async (model) => {
      attempted.push(model);
      return Response.json({ error: { message: "API key not valid. Please pass a valid API key." } }, { status: 400 });
    },
    { sleep: async () => assert.fail("Authentication failures must not retry.") },
  );

  assert.deepEqual(attempted, ["primary"]);
  assert.equal(result.failure.category, "authentication");
});

test("does not retry or fall back after Gemini denies API access", async () => {
  const attempted = [];
  const result = await runGeminiWithFallback(
    ["primary", "fallback"],
    async (model) => {
      attempted.push(model);
      return Response.json({ error: { message: "Permission denied." } }, { status: 403 });
    },
    { sleep: async () => assert.fail("Permission failures must not retry.") },
  );

  assert.deepEqual(attempted, ["primary"]);
  assert.equal(result.failure.category, "permission");
});

test("skips a missing model and succeeds with the next configured model", async () => {
  const attempted = [];
  const result = await runGeminiWithFallback(["missing", "available"], async (model) => {
    attempted.push(model);
    return model === "missing"
      ? Response.json({ error: { message: "Model not found." } }, { status: 404 })
      : Response.json({ candidates: [{ content: { parts: [{ text: "OK" }] } }] });
  });

  assert.deepEqual(attempted, ["missing", "available"]);
  assert.equal(result.model, "available");
});

test("retries a rate-limited model with bounded exponential delay", async () => {
  const attempted = [];
  const delays = [];
  const result = await runGeminiWithFallback(["limited"], async () => {
    attempted.push("limited");
    return attempted.length === 1
      ? Response.json({ error: { message: "Quota exceeded." } }, {
        status: 429,
        headers: { "Retry-After": "1" },
      })
      : Response.json({ candidates: [{ content: { parts: [{ text: "OK" }] } }] });
  }, {
    sleep: async (milliseconds) => delays.push(milliseconds),
    requestTimeoutMs: 100,
  });

  assert.equal(result.model, "limited");
  assert.equal(attempted.length, 2);
  assert.deepEqual(delays, [1_000]);
});

test("retries a temporary provider outage, then falls back once", async () => {
  const attempted = [];
  const result = await runGeminiWithFallback(["down", "backup"], async (model) => {
    attempted.push(model);
    return model === "backup"
      ? Response.json({ candidates: [{ content: { parts: [{ text: "OK" }] } }] })
      : Response.json({ error: { message: "Temporary provider failure." } }, { status: 503 });
  }, { sleep: async () => {}, requestTimeoutMs: 100 });

  assert.deepEqual(attempted, ["down", "down", "backup"]);
  assert.equal(result.model, "backup");
});

test("keeps a temporary provider failure as the final diagnostic when other models are missing", async () => {
  const result = await runGeminiWithFallback(["down", "missing"], async (model) =>
    model === "down"
      ? Response.json({ error: { message: "Temporary provider failure." } }, { status: 503 })
      : Response.json({ error: { message: "Model not found." } }, { status: 404 }), {
    sleep: async () => {},
    maxRetries: 0,
    requestTimeoutMs: 100,
  });

  assert.equal(result.failure.category, "provider_unavailable");
});

test("stops retrying at the total request deadline", async () => {
  const result = await runGeminiWithFallback(["slow", "backup"], async () => {
    throw new DOMException("Timed out.", "TimeoutError");
  }, {
    totalTimeoutMs: 0,
    maxRetries: 0,
  });

  assert.equal(result.failure.category, "timeout");
});
