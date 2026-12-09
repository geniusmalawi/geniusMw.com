export type GeminiFailureCategory =
  | "configuration"
  | "authentication"
  | "permission"
  | "invalid_request"
  | "model_unavailable"
  | "rate_limit"
  | "timeout"
  | "provider_unavailable";

export type GeminiAttemptFailure = {
  model: string;
  status: number | null;
  category: GeminiFailureCategory;
  retryable: boolean;
};

type GeminiFallbackOptions = {
  signal?: AbortSignal;
  requestTimeoutMs?: number;
  totalTimeoutMs?: number;
  maxRetries?: number;
  retryBaseMs?: number;
  sleep?: (milliseconds: number) => Promise<void>;
  validateResponse?: (response: Response) => Promise<boolean>;
  onFailure?: (failure: GeminiAttemptFailure) => void;
};

const MODEL_NAME_PATTERN = /^[a-z][a-z0-9.-]{1,79}$/i;

export const DEFAULT_GEMINI_MODEL = "";
export const DEFAULT_GEMINI_FALLBACK_MODELS: string[] = [];

export function getGeminiModelCandidates(primaryValue: string, fallbackValue: string) {
  const primary = primaryValue.trim();
  if (primary && !MODEL_NAME_PATTERN.test(primary)) {
    throw new Error("GEMINI_MODEL must contain one valid Gemini model identifier.");
  }

  const fallbacks = fallbackValue
    .split(",")
    .map((model) => model.trim())
    .filter(Boolean);
  if (fallbacks.length > 2 || fallbacks.some((model) => !MODEL_NAME_PATTERN.test(model))) {
    throw new Error("GEMINI_FALLBACK_MODELS must contain at most two valid comma-separated model identifiers.");
  }

  return [...new Set([...(primary ? [primary] : []), ...fallbacks])];
}

export async function discoverVerifiedGeminiModels(apiKey: string, signal?: AbortSignal) {
  if (!apiKey) return [];
  const url = new URL("https://generativelanguage.googleapis.com/v1beta/models");
  url.searchParams.set("key", apiKey);
  const response = await fetch(url, { method: "GET", signal });
  if (!response.ok) {
    return [];
  }
  const payload = await response.json().catch(() => null);
  const models = Array.isArray(payload?.models) ? payload.models : [];
  return [...new Set(models
    .filter((model: Record<string, unknown>) =>
      typeof model.name === "string"
      && Array.isArray(model.supportedGenerationMethods)
      && model.supportedGenerationMethods.includes("generateContent")
      && /^models\/gemini-[a-z0-9.-]+$/i.test(model.name)
    )
    .map((model: Record<string, unknown>) => String(model.name).replace(/^models\//, "")))
  ].slice(0, 8);
}

function classifyProviderFailure(status: number, message: string): GeminiFailureCategory {
  const normalizedMessage = message.toLowerCase();
  if (
    status === 401 ||
    /api[_ ]key.{0,30}(invalid|not valid|rejected)|invalid.{0,20}api[_ ]key/.test(normalizedMessage)
  ) {
    return "authentication";
  }
  if (
    status === 403 ||
    /permission denied|access denied|api.{0,20}not enabled|billing.{0,20}(disabled|not enabled)/.test(normalizedMessage)
  ) {
    return "permission";
  }
  if (status === 404) return "model_unavailable";
  if (status === 429) return "rate_limit";
  if (status === 504) return "timeout";
  if (status === 400) return "invalid_request";
  return "provider_unavailable";
}

function isRetryable(category: GeminiFailureCategory) {
  return category === "rate_limit" || category === "timeout" || category === "provider_unavailable";
}

async function getProviderErrorMessage(response: Response) {
  const payload = await response.json().catch(() => null);
  const error = payload && typeof payload === "object" ? payload.error : null;
  if (typeof error === "string") return error.slice(0, 500);
  if (error && typeof error === "object" && "message" in error) {
    return String(error.message || `Google Gemini returned HTTP ${response.status}.`).slice(0, 500);
  }
  return `Google Gemini returned HTTP ${response.status}.`;
}

function getRetryAfterMs(response: Response, retryBaseMs: number, attempt: number) {
  const exponentialDelay = retryBaseMs * (2 ** attempt);
  const retryAfter = response.headers.get("retry-after");
  if (!retryAfter) return Math.min(5_000, exponentialDelay);

  const seconds = Number(retryAfter);
  const retryAfterMs = Number.isFinite(seconds)
    ? seconds * 1_000
    : Math.max(0, Date.parse(retryAfter) - Date.now());
  return Math.min(5_000, Math.max(exponentialDelay, retryAfterMs));
}

function selectFinalFailure(failures: GeminiAttemptFailure[]): GeminiAttemptFailure {
  if (failures.every((failure) => failure.category === "model_unavailable")) {
    return failures[failures.length - 1];
  }
  return failures.find((failure) =>
    failure.category === "authentication" ||
    failure.category === "permission" ||
    failure.category === "invalid_request"
  ) || failures.find((failure) => failure.category === "rate_limit") ||
    failures.find((failure) => failure.category === "timeout") ||
    failures.find((failure) => failure.category === "provider_unavailable") ||
    failures.find((failure) => failure.category === "model_unavailable") ||
    failures[failures.length - 1];
}

export async function runGeminiWithFallback(
  models: string[],
  requestModel: (model: string, signal: AbortSignal) => Promise<Response>,
  options: GeminiFallbackOptions = {},
) {
  const requestTimeoutMs = options.requestTimeoutMs ?? 25_000;
  const totalTimeoutMs = options.totalTimeoutMs ?? 75_000;
  const maxRetries = options.maxRetries ?? 1;
  const retryBaseMs = options.retryBaseMs ?? 300;
  const sleep = options.sleep || ((milliseconds: number) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds)));
  const deadline = Date.now() + totalTimeoutMs;
  const failures: GeminiAttemptFailure[] = [];

  for (const model of models) {
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      if (options.signal?.aborted) throw options.signal.reason || new DOMException("Request aborted.", "AbortError");
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        failures.push({ model, status: 504, category: "timeout", retryable: true });
        break;
      }

      const timeoutSignal = AbortSignal.timeout(Math.min(requestTimeoutMs, remainingMs));
      const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
      let response: Response | null = null;
      let failure: GeminiAttemptFailure;

      try {
        response = await requestModel(model, signal);
        if (response.ok) {
          if (!options.validateResponse || await options.validateResponse(response)) {
            return { response, model, failures, failure: null };
          }
          failure = {
            model,
            status: 502,
            category: "provider_unavailable",
            retryable: true,
          };
        } else {
          const category = classifyProviderFailure(response.status, await getProviderErrorMessage(response));
          failure = {
            model,
            status: response.status,
            category,
            retryable: isRetryable(category),
          };
        }
      } catch (error) {
        if (options.signal?.aborted) throw options.signal.reason || error;
        const category = error instanceof Error && error.name === "TimeoutError"
          ? "timeout"
          : "provider_unavailable";
        failure = {
          model,
          status: category === "timeout" ? 504 : null,
          category,
          retryable: true,
        };
      }

      failures.push(failure);
      options.onFailure?.(failure);

      if (
        failure.category === "authentication" ||
        failure.category === "permission" ||
        failure.category === "invalid_request" ||
        failure.category === "model_unavailable" ||
        !failure.retryable ||
        attempt >= maxRetries
      ) {
        break;
      }

      const delayMs = response
        ? getRetryAfterMs(response, retryBaseMs, attempt)
        : Math.min(5_000, retryBaseMs * (2 ** attempt));
      if (Date.now() + delayMs >= deadline) break;
      await sleep(delayMs);
    }

    if (failures.some((failure) =>
      failure.category === "authentication" ||
      failure.category === "permission" ||
      failure.category === "invalid_request"
    )) {
      break;
    }
  }

  const failure = failures.length
    ? selectFinalFailure(failures)
    : { model: models[0] || "", status: 504, category: "timeout" as const, retryable: true };
  return { response: null, model: null, failures, failure };
}
