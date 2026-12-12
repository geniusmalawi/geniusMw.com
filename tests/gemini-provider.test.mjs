import assert from "node:assert/strict";
import test from "node:test";
import {
  buildGeminiGenerateContentRequest,
  DEFAULT_GEMINI_FALLBACK_MODELS,
  DEFAULT_GEMINI_MODEL,
  discoverVerifiedGeminiModels,
  getGeminiModelCandidates,
  isEligibleGeminiChatModel,
  prioritizeGeminiModelCandidates,
  runGeminiWithFallback,
  sanitizeGeminiProviderError,
} from "../supabase/functions/_shared/gemini_provider.ts";

test("uses documented production model identifiers and deduplicates configured fallbacks", () => {
  assert.deepEqual(DEFAULT_GEMINI_MODEL, "gemini-flash-latest");
  assert.deepEqual(DEFAULT_GEMINI_FALLBACK_MODELS, []);
  assert.deepEqual(
    getGeminiModelCandidates(DEFAULT_GEMINI_MODEL, "gemini-3.6-flash, gemini-3.5-flash-lite"),
    ["gemini-flash-latest", "gemini-3.6-flash", "gemini-3.5-flash-lite"],
  );
  assert.deepEqual(getGeminiModelCandidates("gemini-flash-latest", "GEMINI-FLASH-LATEST"), [
    "gemini-flash-latest",
  ]);
  assert.deepEqual(
    getGeminiModelCandidates("gemini-3.8-flash", "gemini-3.6-flash, gemini-3.5-flash-lite"),
    ["gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite"],
  );
  assert.throws(() => getGeminiModelCandidates("not a model", "gemini-3.6-flash"), /GEMINI_MODEL/);
});

test("discovers general chat models and excludes TTS, embedding, image-only, and retired models", async () => {
  const originalFetch = globalThis.fetch;
  const models = [
    {
      name: "models/gemini-2.5-flash-preview-tts",
      description: "Text to speech generation",
      supportedGenerationMethods: ["generateContent"],
      outputModalities: ["AUDIO"],
    },
    {
      name: "models/gemini-embedding-001",
      description: "Embedding model",
      supportedGenerationMethods: ["generateContent"],
    },
    {
      name: "models/gemini-3.1-flash-image",
      description: "Image generation",
      supportedGenerationMethods: ["generateContent"],
      outputModalities: ["IMAGE"],
    },
    {
      name: "models/gemini-2.5-flash-audio",
      description: "General-purpose text and audio generation",
      supportedGenerationMethods: ["generateContent"],
      outputModalities: ["TEXT", "AUDIO"],
    },
    {
      name: "models/gemini-3.6-flash",
      description: "Text generation model",
      supportedGenerationMethods: ["generateContent"],
      modelStage: "RETIRED",
    },
    {
      name: "models/gemini-2.5-pro",
      description: "Text generation model",
      supportedGenerationMethods: ["generateContent"],
    },
    {
      name: "models/gemini-flash-latest",
      description: "General-purpose conversational model",
      supportedGenerationMethods: ["generateContent"],
    },
  ];

  globalThis.fetch = async () => Response.json({ models });
  try {
    assert.deepEqual(await discoverVerifiedGeminiModels("test-key"), [
      "gemini-flash-latest",
      "gemini-2.5-pro",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("uses a configured preference only when it is present in verified chat candidates", () => {
  assert.deepEqual(
    prioritizeGeminiModelCandidates(
      ["gemini-flash-latest", "GEMINI-FLASH-LATEST", "gemini-2.5-pro"],
      ["gemini-2.5-pro", "gemini-2.5-flash-preview-tts"],
    ),
    ["gemini-2.5-pro", "gemini-flash-latest"],
  );
  assert.equal(isEligibleGeminiChatModel({
    name: "models/gemini-custom-chat",
    supportedGenerationMethods: ["generateContent"],
    outputModalities: ["TEXT", "IMAGE"],
  }), true);
  assert.equal(isEligibleGeminiChatModel({
    name: "models/gemini-custom-chat",
    supportedGenerationMethods: ["generateContent"],
    outputModalities: ["AUDIO"],
  }), false);
  assert.equal(isEligibleGeminiChatModel({
    name: "models/gemini-2.5-flash-audio",
    supportedGenerationMethods: ["generateContent"],
    outputModalities: ["TEXT", "AUDIO"],
  }), false);
  assert.equal(isEligibleGeminiChatModel({
    name: "models/gemini-2.5-flash",
    description: "General-purpose text model with audio understanding",
    supportedGenerationMethods: ["generateContent"],
    outputModalities: ["TEXT"],
  }), true);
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

test("builds the minimal GenerateContent body for a new short message", () => {
  const request = buildGeminiGenerateContentRequest(
    [{ role: "user", parts: [{ text: "Hello." }] }],
    "You are Msofi AI, a helpful assistant.",
  );

  assert.deepEqual(request, {
    contents: [{ role: "user", parts: [{ text: "Hello." }] }],
    systemInstruction: { parts: [{ text: "You are Msofi AI, a helpful assistant." }] },
  });
  assert.equal("generationConfig" in request, false);
  assert.equal("tools" in request, false);
});

test("preserves user/model history and ends the GenerateContent request with the current user turn", () => {
  const request = buildGeminiGenerateContentRequest(
    [
      { role: "user", parts: [{ text: "Earlier question" }] },
      { role: "model", parts: [{ text: "Earlier answer" }] },
      { role: "user", parts: [{ text: "Help me debug a programming problem." }] },
    ],
    "Standard Msofi AI instruction.",
  );

  assert.deepEqual(request.contents.map(({ role }) => role), ["user", "model", "user"]);
  assert.equal(request.contents.at(-1).parts[0].text, "Help me debug a programming problem.");
});

test("retains attachment parts but does not add unsupported generation settings or tools", () => {
  const request = buildGeminiGenerateContentRequest(
    [{
      role: "user",
      parts: [
        { text: "Summarize this file." },
        { inlineData: { mimeType: "application/pdf", data: "JVBERi0=" } },
      ],
    }],
    "Standard Msofi AI instruction.",
  );

  assert.deepEqual(request.contents[0].parts[1], {
    inlineData: { mimeType: "application/pdf", data: "JVBERi0=" },
  });
  assert.equal("generationConfig" in request, false);
  assert.equal("tools" in request, false);
});

test("rejects malformed or non-user-ending GenerateContent histories before sending", () => {
  assert.throws(() => buildGeminiGenerateContentRequest([], "instruction"), /valid contents/);
  assert.throws(() => buildGeminiGenerateContentRequest([
    { role: "model", parts: [{ text: "answer" }] },
  ], "instruction"), /valid contents/);
  assert.throws(() => buildGeminiGenerateContentRequest([
    { role: "user", parts: [{ text: "question" }] },
    { role: "model", parts: [{ text: "answer" }] },
  ], "instruction"), /valid contents/);
});

test("keeps Gemini's original invalid-request response and stops before fallback models", async () => {
  const attempted = [];
  const providerError = {
    code: 400,
    status: "INVALID_ARGUMENT",
    message: "temperature is unsupported for this model",
    details: [{ field: "generationConfig.temperature" }],
  };
  const result = await runGeminiWithFallback(
    ["primary", "fallback"],
    async (model) => {
      attempted.push(model);
      return Response.json({ error: providerError }, { status: 400 });
    },
  );

  assert.deepEqual(attempted, ["primary"]);
  assert.equal(result.failure.category, "unsupported_model_parameter");
  assert.equal(result.failure.status, 400);
  assert.deepEqual(result.failure.providerError, providerError);
});

test("distinguishes provider token-limit errors from generic invalid requests", async () => {
  const tokenResult = await runGeminiWithFallback(["model"], async () =>
    Response.json({
      error: {
        code: 400,
        status: "INVALID_ARGUMENT",
        message: "The input token count exceeds this model's input token limit.",
        details: [{ field: "contents" }],
      },
    }, { status: 400 }));
  const invalidResult = await runGeminiWithFallback(["model"], async () =>
    Response.json({
      error: { code: 400, status: "INVALID_ARGUMENT", message: "Unsupported request property." },
    }, { status: 400 }));

  assert.equal(tokenResult.failure.category, "input_token_limit");
  assert.equal(invalidResult.failure.category, "invalid_request_configuration");
  assert.equal(invalidResult.failure.providerError.code, 400);
  assert.equal(invalidResult.failure.providerError.status, "INVALID_ARGUMENT");
});

test("redacts private input and credentials from structured provider diagnostics", () => {
  const diagnostic = sanitizeGeminiProviderError({
    message: "Rejected prompt: explain this private project-specific phrase",
    details: [{ field: "prompt", value: "explain this private project-specific phrase" }],
  }, "explain this private project-specific phrase");

  assert.match(diagnostic.message, /\[USER_INPUT\]/);
  assert.equal(diagnostic.details[0].value, "[USER_INPUT]");
  assert.doesNotMatch(JSON.stringify(diagnostic), /private project-specific phrase/);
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

test("falls back immediately after a rate-limited response without retrying that model", async () => {
  const attempted = [];
  const result = await runGeminiWithFallback([
    "gemini-2.5-flash-preview-tts",
    "gemini-flash-latest",
  ], async (model) => {
    attempted.push(model);
    return model === "gemini-2.5-flash-preview-tts"
      ? Response.json({
        error: {
          code: 429,
          status: "RESOURCE_EXHAUSTED",
          message: "Free-tier daily request quota exceeded.",
          details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "2s" }],
        },
      }, { status: 429 })
      : Response.json({ candidates: [{ content: { parts: [{ text: "Hello from fallback." }] } }] });
  }, {
    modelCooldowns: new Map(),
    sleep: async () => assert.fail("A quota failure must not retry the same model."),
  });

  assert.deepEqual(attempted, ["gemini-2.5-flash-preview-tts", "gemini-flash-latest"]);
  assert.equal(result.model, "gemini-flash-latest");
  assert.equal(result.response.ok, true);
  assert.equal(result.failure, null);
  assert.equal(result.failures[0].category, "quota_exhaustion");
  assert.ok(result.failures[0].cooldownUntil);
  assert.ok(Date.parse(result.failures[0].cooldownUntil) - Date.now() > 1_000);
  assert.ok(Date.parse(result.failures[0].cooldownUntil) - Date.now() < 10_000);
  const fallbackPayload = await result.response.json();
  assert.equal(fallbackPayload.candidates[0].content.parts[0].text, "Hello from fallback.");
});

test("does not attempt a quota-exhausted model again before its cooldown expires", async () => {
  const attempted = [];
  const modelCooldowns = new Map();
  const first = await runGeminiWithFallback(["daily", "backup-one"], async (model) => {
    attempted.push(model);
    return model === "daily"
      ? Response.json({
        error: {
          code: 429,
          status: "RESOURCE_EXHAUSTED",
          message: "Daily request quota exceeded.",
        },
      }, { status: 429 })
      : Response.json({ candidates: [{ content: { parts: [{ text: "Fallback one." }] } }] });
  }, { modelCooldowns, maxRetries: 1 });
  const second = await runGeminiWithFallback(["daily", "backup-two"], async (model) => {
    attempted.push(model);
    return Response.json({ candidates: [{ content: { parts: [{ text: "Fallback two." }] } }] });
  }, { modelCooldowns, maxRetries: 1 });

  assert.equal(first.model, "backup-one");
  assert.equal(second.model, "backup-two");
  assert.deepEqual(attempted, ["daily", "backup-one", "backup-two"]);
  assert.equal(second.failures[0].category, "quota_exhaustion");
  assert.ok(Date.parse(second.failures[0].cooldownUntil) > Date.now());
});

test("normal chat, programming, debugging, and summarization inputs all form valid user turns", async () => {
  const prompts = [
    "Hello, how are you?",
    "Help me with programming.",
    "Help me debug this code: const result = 1 + 1; I expected 3.",
    "Summarize this paragraph: The library opened in 1990 and serves students.",
  ];

  for (const prompt of prompts) {
    const request = buildGeminiGenerateContentRequest(
      [{ role: "user", parts: [{ text: prompt }] }],
      "You are Msofi AI, a helpful assistant.",
    );
    const result = await runGeminiWithFallback(["gemini-flash-latest"], async () => {
      assert.equal(request.contents[0].parts[0].text, prompt);
      return Response.json({ candidates: [{ content: { parts: [{ text: "A useful response." }] } }] });
    }, { maxRetries: 0 });

    assert.equal(result.response.ok, true);
  }
});

test("keeps provider HTTP failures in distinct user-facing categories", async () => {
  const cases = [
    [401, { message: "Invalid API key." }, "authentication"],
    [403, { message: "Permission denied." }, "permission"],
    [404, { message: "Model not found." }, "model_unavailable"],
    [429, { status: "RESOURCE_EXHAUSTED", message: "Daily quota exceeded." }, "quota_exhaustion"],
    [429, { status: "RESOURCE_EXHAUSTED", message: "Too many requests; rate limit exceeded." }, "rate_limit"],
    [500, { message: "Internal provider error." }, "internal_provider_error"],
    [503, { message: "Temporarily unavailable." }, "temporary_provider_failure"],
    [400, { message: "Invalid request." }, "invalid_request_configuration"],
  ];

  for (const [status, error, expectedCategory] of cases) {
    const result = await runGeminiWithFallback(["model"], async () =>
      Response.json({ error }, { status }), { maxRetries: 0, modelCooldowns: new Map() });
    assert.equal(result.failure.status, status);
    assert.equal(result.failure.category, expectedCategory);
  }
});

test("deduplicates repeated model names before making provider requests", async () => {
  const attempted = [];
  const result = await runGeminiWithFallback(["limited", "LIMITED", "limited"], async (model) => {
    attempted.push(model);
    return Response.json({
      error: { status: "RESOURCE_EXHAUSTED", message: "Daily request quota exceeded." },
    }, { status: 429 });
  }, { modelCooldowns: new Map(), maxRetries: 1 });

  assert.deepEqual(attempted, ["limited"]);
  assert.equal(result.failure.category, "quota_exhaustion");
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

  assert.equal(result.failure.category, "temporary_provider_failure");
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
