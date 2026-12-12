export type GeminiFailureCategory =
  | "configuration"
  | "authentication"
  | "permission"
  | "invalid_request"
  | "invalid_request_configuration"
  | "unsupported_model_parameter"
  | "invalid_conversation_history"
  | "invalid_tool_declaration"
  | "input_token_limit"
  | "model_unavailable"
  | "rate_limit"
  | "quota_exhaustion"
  | "timeout"
  | "internal_provider_error"
  | "temporary_provider_failure"
  | "provider_unavailable";

export type GeminiProviderError = {
  code?: number | string;
  status?: string;
  message: string;
  details?: unknown;
};

export type GeminiAttemptFailure = {
  model: string;
  status: number | null;
  category: GeminiFailureCategory;
  retryable: boolean;
  providerError?: GeminiProviderError;
  cooldownUntil?: string;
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
  modelCooldowns?: Map<string, { expiresAt: number; status: number; category: "rate_limit" | "quota_exhaustion" }>;
};

const MODEL_NAME_PATTERN = /^[a-z][a-z0-9.-]{1,79}$/i;
const CHAT_MODEL_FAMILY_PATTERN = /^gemini-(?:(?:\d+(?:\.\d+)?)-)?(?:flash(?:-lite)?|pro)(?:-|$)/i;
const GEMINI_MODEL_COOLDOWNS = new Map<string, {
  expiresAt: number;
  status: number;
  category: "rate_limit" | "quota_exhaustion";
}>();

export const DEFAULT_GEMINI_MODEL = "gemini-flash-latest";
export const DEFAULT_GEMINI_FALLBACK_MODELS: string[] = [];

function deduplicateModelNames(models: string[]) {
  const unique = new Map<string, string>();
  for (const model of models) {
    const key = model.toLowerCase();
    if (!unique.has(key)) unique.set(key, model);
  }
  return [...unique.values()];
}

export type GeminiPart =
  | { text: string }
  | { inlineData: { mimeType: string; data: string } };

export type GeminiContent = {
  role: "user" | "model";
  parts: GeminiPart[];
};

export type GeminiModelMetadata = Record<string, unknown> & {
  name?: string;
  baseModelId?: string;
  displayName?: string;
  description?: string;
  supportedGenerationMethods?: unknown[];
};

export function buildGeminiGenerateContentRequest(
  contents: GeminiContent[],
  systemInstructionText: string,
) {
  if (
    contents.length === 0 ||
    contents[0].role !== "user" ||
    contents[contents.length - 1].role !== "user" ||
    contents.some((content) =>
      (content.role !== "user" && content.role !== "model") ||
      !Array.isArray(content.parts) ||
      content.parts.length === 0 ||
      content.parts.some((part) => {
        if (!part || typeof part !== "object") return true;
        const hasText = "text" in part;
        const hasInlineData = "inlineData" in part;
        if (hasText === hasInlineData) return true;
        if (hasText) return typeof part.text !== "string";
        return typeof part.inlineData?.mimeType !== "string" ||
          typeof part.inlineData?.data !== "string";
      })
    )
  ) {
    throw new Error("Gemini GenerateContent requires valid contents ending with a user message.");
  }

  return {
    contents,
    systemInstruction: {
      parts: [{ text: systemInstructionText }],
    },
  };
}

export function sanitizeGeminiProviderError(
  error: GeminiProviderError,
  privateText = "",
): GeminiProviderError {
  const redactString = (value: string) => {
    let sanitized = value
      .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED]")
      .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
      .replace(/([?&]key=)[^&\s"'`]+/gi, "$1[REDACTED]");
    if (privateText.length >= 8) sanitized = sanitized.replaceAll(privateText, "[USER_INPUT]");
    return sanitized.slice(0, 2_000);
  };
  const sanitizeValue = (value: unknown, key = "", depth = 0): unknown => {
    if (/api.?key|authorization|access.?token|prompt|user.?data|user.?content/i.test(key)) {
      return "[REDACTED]";
    }
    if (typeof value === "string") return redactString(value);
    if (value === null || typeof value === "number" || typeof value === "boolean") return value;
    if (depth >= 4) return "[TRUNCATED]";
    if (Array.isArray(value)) return value.slice(0, 10).map((item) => sanitizeValue(item, "", depth + 1));
    if (typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .slice(0, 20)
          .map(([entryKey, entryValue]) => [
            redactString(entryKey),
            sanitizeValue(entryValue, entryKey, depth + 1),
          ]),
      );
    }
    return String(value);
  };

  return sanitizeValue(error) as GeminiProviderError;
}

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

  return deduplicateModelNames([...(primary ? [primary] : []), ...fallbacks]);
}

function getModelOutputModalities(model: GeminiModelMetadata): string[] | null {
  const rawModalities = model.outputModalities ??
    model.output_modalities ??
    model.supportedOutputModalities ??
    model.supported_output_modalities;
  if (Array.isArray(rawModalities)) {
    return rawModalities
      .map((modality) => typeof modality === "string"
        ? modality
        : modality && typeof modality === "object"
        ? String((modality as Record<string, unknown>).name || (modality as Record<string, unknown>).type || "")
        : "")
      .filter(Boolean)
      .map((modality) => modality.toLowerCase());
  }
  if (typeof rawModalities === "string") {
    return rawModalities.split(/[,\s]+/).filter(Boolean).map((modality) => modality.toLowerCase());
  }
  return null;
}

export function isEligibleGeminiChatModel(model: GeminiModelMetadata): boolean {
  const modelName = typeof model.name === "string"
    ? model.name.replace(/^models\//, "")
    : typeof model.baseModelId === "string"
    ? model.baseModelId
    : "";
  if (
    !modelName ||
    !/^gemini-[a-z0-9.-]+$/i.test(modelName) ||
    !Array.isArray(model.supportedGenerationMethods) ||
    !model.supportedGenerationMethods.includes("generateContent")
  ) {
    return false;
  }

  const modelIdentity = `${modelName} ${String(model.displayName || "")}`.toLowerCase();
  const modelDescription = String(model.description || "").toLowerCase();
  const modelStatus = model.modelStatus && typeof model.modelStatus === "object"
    ? model.modelStatus as Record<string, unknown>
    : {};
  const modelStage = String(
    model.modelStage ||
    model.model_stage ||
    modelStatus.modelStage ||
    modelStatus.model_stage ||
    model.lifecycleState ||
    model.status ||
    "",
  ).toUpperCase();
  if (
    /(?:^|[-_\s])(?:tts|embedding|embed|live)(?:[-_\s]|$)|text[- ]to[- ]speech|speech[- ](?:generation|synthesis)|embedding[- ]only/.test(`${modelIdentity} ${modelDescription}`) ||
    /(?:^|[-_\s])audio(?:[-_\s]|$)/.test(modelIdentity) ||
    /audio[- ](?:only|generation|output)|generates audio/i.test(modelDescription) ||
    model.retired === true ||
    model.available === false ||
    ["RETIRED", "DEPRECATED", "DISABLED", "UNAVAILABLE"].includes(modelStage) ||
    (typeof model.retirementTime === "string" && Date.parse(model.retirementTime) <= Date.now())
  ) {
    return false;
  }

  const outputModalities = getModelOutputModalities(model);
  if (outputModalities) return outputModalities.includes("text");

  if (
    /(?:^|[-_\s])(?:image|nano[- ]banana)(?:[-_\s]|$)/.test(modelIdentity) ||
    /image[- ]only|image[- ]generation/.test(modelDescription)
  ) {
    return false;
  }

  const descriptionConfirmsText = /\boutput\b.{0,30}\btext\b|\btext generation\b|\bgenerates text\b/i
    .test(String(model.description || ""));
  return descriptionConfirmsText || CHAT_MODEL_FAMILY_PATTERN.test(modelName);
}

function modelPreferenceRank(modelName: string) {
  const name = modelName.toLowerCase();
  return [
    /(?:preview|experimental|exp[-.])/.test(name) ? 1 : 0,
    name.includes("flash") ? 0 : name.includes("pro") ? 1 : 2,
  ];
}

export function prioritizeGeminiModelCandidates(
  verifiedModels: string[],
  preferredModels: string[],
  limit = 6,
) {
  const uniqueVerified = deduplicateModelNames(verifiedModels);
  const verifiedByKey = new Map(uniqueVerified.map((model) => [model.toLowerCase(), model]));
  const preferred = preferredModels
    .map((model) => verifiedByKey.get(model.toLowerCase()))
    .filter((model): model is string => Boolean(model));
  const preferredKeys = new Set(preferred.map((model) => model.toLowerCase()));
  const remaining = uniqueVerified
    .filter((model) => !preferredKeys.has(model.toLowerCase()))
    .sort((left, right) => {
      const leftRank = modelPreferenceRank(left);
      const rightRank = modelPreferenceRank(right);
      return leftRank[0] - rightRank[0] || leftRank[1] - rightRank[1] || left.localeCompare(right);
    });
  return [...new Set([...preferred, ...remaining])].slice(0, limit);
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
  const eligible = models
    .filter((model: GeminiModelMetadata) => isEligibleGeminiChatModel(model))
    .map((model: GeminiModelMetadata) => String(model.name || model.baseModelId).replace(/^models\//, ""));
  return prioritizeGeminiModelCandidates(eligible, [], 8);
}

function classifyProviderFailure(status: number, error: GeminiProviderError): GeminiFailureCategory {
  const normalizedMessage = `${error.status || ""} ${error.message} ${JSON.stringify(error.details || "")}`.toLowerCase();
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
  if (
    /input token.{0,30}(limit|maximum)|token limit exceeded|maximum input tokens|context length exceeded/.test(normalizedMessage)
  ) {
    return "input_token_limit";
  }
  if (
    /function declaration|tool.{0,30}(schema|declaration)|schema.{0,30}tool/.test(normalizedMessage)
  ) {
    return "invalid_tool_declaration";
  }
  if (
    /contents?.{0,50}(role|history|conversation)|history.{0,30}(invalid|malformed|role)|conversation.{0,30}(invalid|malformed|role)/.test(normalizedMessage)
  ) {
    return "invalid_conversation_history";
  }
  if (
    /unsupported.{0,30}(parameter|generation.?config)|(?:parameter|temperature|top.?p|top.?k|max.?output.?tokens).{0,40}(not supported|unsupported|not allowed)|only supports? temperature/.test(normalizedMessage)
  ) {
    return "unsupported_model_parameter";
  }
  if (status === 429) {
    if (/quota|billing|usage limit|daily limit|free.?tier|per[_\s-]day/.test(normalizedMessage)) {
      return "quota_exhaustion";
    }
    if (/too many requests|rate.?limit|per[_\s-](?:minute|second)|requests per (?:minute|second)/.test(normalizedMessage)) {
      return "rate_limit";
    }
    if (/resource_exhausted/.test(normalizedMessage)) return "quota_exhaustion";
    return "rate_limit";
  }
  if (status === 504) return "timeout";
  if (status === 500) return "internal_provider_error";
  if (status === 503) return "temporary_provider_failure";
  if (status === 400) return "invalid_request_configuration";
  return "provider_unavailable";
}

function isRetryable(category: GeminiFailureCategory) {
  return category === "internal_provider_error" ||
    category === "temporary_provider_failure" ||
    category === "provider_unavailable" ||
    category === "timeout";
}

async function getProviderError(response: Response): Promise<GeminiProviderError> {
  const payload = await response.json().catch(() => null);
  const error = payload && typeof payload === "object" ? payload.error : null;
  if (typeof error === "string") return { message: error.slice(0, 2_000) };
  if (error && typeof error === "object") {
    return {
      ...(typeof error.code === "number" || typeof error.code === "string" ? { code: error.code } : {}),
      ...(typeof error.status === "string" ? { status: error.status } : {}),
      message: typeof error.message === "string"
        ? error.message.slice(0, 2_000)
        : `Google Gemini returned HTTP ${response.status}.`,
      ...("details" in error ? { details: error.details } : {}),
    };
  }
  return { message: `Google Gemini returned HTTP ${response.status}.` };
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

function parseRetryDelay(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = value.trim().match(/^(\d+(?:\.\d+)?)(ms|s|m|h)$/i);
  if (!match) return null;
  const unit = match[2].toLowerCase();
  const multiplier = unit === "ms" ? 1 : unit === "s" ? 1_000 : unit === "m" ? 60_000 : 3_600_000;
  return Math.min(7 * 24 * 60 * 60 * 1_000, Math.max(0, Number(match[1]) * multiplier));
}

function getRetryInfoDelay(value: unknown, depth = 0): number | null {
  if (!value || typeof value !== "object" || depth > 5) return null;
  if (Array.isArray(value)) {
    for (const entry of value) {
      const delay = getRetryInfoDelay(entry, depth + 1);
      if (delay !== null) return delay;
    }
    return null;
  }
  const detail = value as Record<string, unknown>;
  const typeName = String(detail["@type"] || "").toLowerCase();
  if (typeName.endsWith("retryinfo") || "retryDelay" in detail || "retry_delay" in detail) {
    const delay = parseRetryDelay(detail.retryDelay ?? detail.retry_delay);
    if (delay !== null) return delay;
  }
  for (const nested of Object.values(detail)) {
    const delay = getRetryInfoDelay(nested, depth + 1);
    if (delay !== null) return delay;
  }
  return null;
}

function getRetryAfterHeaderMs(response: Response): number | null {
  const retryAfter = response.headers.get("retry-after");
  if (!retryAfter) return null;
  const seconds = Number(retryAfter);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1_000);
  const timestamp = Date.parse(retryAfter);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : null;
}

function getModelCooldownMs(response: Response, error: GeminiProviderError): number {
  const retryDelay = getRetryInfoDelay(error.details);
  const retryAfter = getRetryAfterHeaderMs(response);
  const details = JSON.stringify(error.details || "").toLowerCase();
  const isDailyQuota = /daily|per.?day|day.?quota|free.?tier.*request|request.*free.?tier/.test(
    `${error.status || ""} ${error.message} ${details}`.toLowerCase(),
  );
  const retryWindow = Math.max(retryDelay || 0, retryAfter || 0);
  if (retryWindow > 0) return Math.min(7 * 24 * 60 * 60 * 1_000, retryWindow);
  return isDailyQuota ? 24 * 60 * 60 * 1_000 : 60 * 1_000;
}

function selectFinalFailure(failures: GeminiAttemptFailure[]): GeminiAttemptFailure {
  if (failures.every((failure) => failure.category === "model_unavailable")) {
    return failures[failures.length - 1];
  }
  return failures.find((failure) =>
    failure.category === "authentication" ||
    failure.category === "permission" ||
    failure.category === "invalid_request" ||
    failure.category === "invalid_request_configuration" ||
    failure.category === "unsupported_model_parameter" ||
    failure.category === "invalid_conversation_history" ||
    failure.category === "invalid_tool_declaration" ||
    failure.category === "input_token_limit"
  ) || failures.find((failure) => failure.category === "rate_limit") ||
    failures.find((failure) => failure.category === "quota_exhaustion") ||
    failures.find((failure) => failure.category === "timeout") ||
    failures.find((failure) => failure.category === "internal_provider_error") ||
    failures.find((failure) => failure.category === "temporary_provider_failure") ||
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
  const modelCooldowns = options.modelCooldowns || GEMINI_MODEL_COOLDOWNS;
  const uniqueModels = deduplicateModelNames(models);

  for (const model of uniqueModels) {
    const modelKey = model.toLowerCase();
    const cooldown = modelCooldowns.get(modelKey);
    if (cooldown && cooldown.expiresAt > Date.now()) {
      const failure: GeminiAttemptFailure = {
        model,
        status: cooldown.status,
        category: cooldown.category,
        retryable: false,
        cooldownUntil: new Date(cooldown.expiresAt).toISOString(),
      };
      failures.push(failure);
      options.onFailure?.(failure);
      continue;
    }
    if (cooldown) modelCooldowns.delete(modelKey);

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
            modelCooldowns.delete(modelKey);
            return { response, model, failures, failure: null };
          }
          failure = {
            model,
            status: 502,
            category: "provider_unavailable",
            retryable: true,
          };
        } else {
          const providerError = await getProviderError(response);
          const category = classifyProviderFailure(response.status, providerError);
          failure = {
            model,
            status: response.status,
            category,
            retryable: isRetryable(category),
            providerError,
          };
          if (response.status === 429) {
            const expiresAt = Date.now() + getModelCooldownMs(response, providerError);
            const cooldownCategory = category === "quota_exhaustion" ? "quota_exhaustion" : "rate_limit";
            modelCooldowns.set(modelKey, {
              expiresAt,
              status: response.status,
              category: cooldownCategory,
            });
            failure.cooldownUntil = new Date(expiresAt).toISOString();
          }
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
        failure.category === "invalid_request_configuration" ||
        failure.category === "unsupported_model_parameter" ||
        failure.category === "invalid_conversation_history" ||
        failure.category === "invalid_tool_declaration" ||
        failure.category === "input_token_limit" ||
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
      failure.category === "invalid_request" ||
      failure.category === "invalid_request_configuration" ||
      failure.category === "unsupported_model_parameter" ||
      failure.category === "invalid_conversation_history" ||
      failure.category === "invalid_tool_declaration" ||
      failure.category === "input_token_limit"
    )) {
      break;
    }
  }

  const failure = failures.length
    ? selectFinalFailure(failures)
    : { model: uniqueModels[0] || "", status: 504, category: "timeout" as const, retryable: true };
  return { response: null, model: null, failures, failure };
}
