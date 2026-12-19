import type { ModelCompletionRequest } from "../../../packages/contracts/src/index.js";

class ModelClientError extends Error {
  readonly code: string;
  readonly status: number | undefined;

  constructor(message: string, options: ErrorOptions & { code: string; status?: number | undefined }) {
    super(message, options);
    this.name = "ModelClientError";
    this.code = options.code;
    this.status = options.status;
  }
}

const SECRET_QUERY_PARAMETER =
  /^(?:x-)?(?:api[-_]?key|subscription[-_]?key|auth|authorization|bearer|credential|access[-_]?token|client[-_]?secret|key|password|passwd|secret|sig|signature|token)$/i;

export interface NormalizeEndpointOptions {
  credentialed?: boolean;
}

export interface CompleteApiInput {
  onUsage?: (input: unknown, output: unknown) => void;
  endpoint: string;
  apiKey?: string;
  model: string;
  messages: ModelCompletionRequest["messages"];
  signal: AbortSignal;
}

interface SseFrame {
  data: string;
  event: string;
}

function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "::1" ||
    hostname === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/.test(hostname)
  );
}

export function normalizeOpenAIEndpoint(
  endpoint: string,
  options: NormalizeEndpointOptions = {}
): string {
  const trimmed = endpoint.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (cause) {
    throw new Error("Endpoint must be a valid URL.", { cause });
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("Endpoint must use HTTP or HTTPS.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Endpoint URL userinfo is not allowed.");
  }
  for (const name of parsed.searchParams.keys()) {
    if (SECRET_QUERY_PARAMETER.test(name)) {
      throw new Error("Endpoint query parameters must not contain secrets.");
    }
  }
  if (
    options.credentialed &&
    parsed.protocol !== "https:" &&
    !isLoopbackHostname(parsed.hostname)
  ) {
    throw new Error("Credentialed remote endpoints must use HTTPS.");
  }

  parsed.hash = "";
  parsed.pathname = parsed.pathname.replace(/\/+$/, "") || "/";
  return parsed.toString().replace(/\/$/, "");
}

function appendEndpointPath(endpoint: string, path: string): string {
  const url = new URL(endpoint);
  const suffix = path.startsWith("/") ? path : `/${path}`;
  const currentPath = url.pathname.replace(/\/+$/, "");
  if (!currentPath.endsWith(suffix)) {
    url.pathname = `${currentPath}${suffix}`;
  }
  url.hash = "";
  return url.toString();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function textFromContent(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (!Array.isArray(value)) {
    return "";
  }
  return value
    .map((part) => {
      if (!isRecord(part)) {
        return "";
      }
      return typeof part.text === "string" ? part.text : "";
    })
    .join("");
}

function parseSseFrames(buffer: string): {
  frames: SseFrame[];
  rest: string;
} {
  const holdTrailingCarriageReturn =
    buffer.endsWith("\r") && !buffer.endsWith("\r\r");
  const source = holdTrailingCarriageReturn ? buffer.slice(0, -1) : buffer;
  const normalized = `${source.replace(/\r\n|\r/g, "\n")}${
    holdTrailingCarriageReturn ? "\r" : ""
  }`;
  const parts = normalized.split("\n\n");
  const rest = parts.pop() ?? "";
  const frames: SseFrame[] = [];

  for (const block of parts) {
    const data: string[] = [];
    let event = "message";
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) {
        event = line.slice(6).trim() || "message";
      } else if (line.startsWith("data:")) {
        data.push(line.slice(5).trimStart());
      }
    }
    if (data.length > 0 || event !== "message") {
      frames.push({ data: data.join("\n"), event });
    }
  }
  return { frames, rest };
}

function redact(value: string, apiKey: string | undefined): string {
  let detail = value;
  if (apiKey) {
    detail = detail.replaceAll(apiKey, "[redacted]");
  }
  return detail
    .replace(/sk-[A-Za-z0-9._-]{8,}/g, "[redacted]")
    .slice(0, 240);
}

function errorDetail(error: unknown): string | undefined {
  if (typeof error === "string") {
    return error;
  }
  if (isRecord(error) && typeof error.message === "string") {
    return error.message;
  }
  return undefined;
}

function streamErrorMessage(
  data: string,
  apiKey: string | undefined
): string {
  let detail = data.trim();
  try {
    const payload = JSON.parse(data) as Record<string, unknown>;
    if (isRecord(payload)) {
      const nested = errorDetail(payload.error);
      if (nested !== undefined) {
        detail = nested;
      } else if (typeof payload.message === "string") {
        detail = payload.message;
      }
    }
  } catch {
    // Plain SSE error data is used as-is.
  }
  const safe = redact(detail, apiKey);
  return safe ? `模型服务流错误：${safe}` : "模型服务流返回错误。";
}

function embeddedErrorMessage(
  payload: Record<string, unknown>,
  apiKey: string | undefined
): string {
  const detail =
    errorDetail(payload.error) ??
    (typeof payload.message === "string" ? payload.message : "");
  const safe = redact(detail, apiKey);
  return safe ? `模型服务错误：${safe}` : "模型服务返回错误。";
}

function httpError(
  status: number,
  body: string,
  apiKey: string | undefined
): ModelClientError {
  let detail = body;
  try {
    const parsed = JSON.parse(body) as unknown;
    if (isRecord(parsed)) {
      const nested = errorDetail(parsed.error);
      if (nested !== undefined) {
        detail = nested;
      }
    }
  } catch {
    // Plain response bodies are used as-is.
  }
  const safe = redact(detail, apiKey);
  const prefix =
    status === 401
      ? "API 凭据无效"
      : status === 429
        ? "模型服务限流"
        : status >= 500
          ? "模型服务失败"
          : `模型请求失败 (${status})`;
  return new ModelClientError(safe ? `${prefix}：${safe}` : prefix, {
    code:
      status === 401
        ? "unauthorized"
        : status === 429
          ? "rate_limited"
          : status >= 500
            ? "server"
            : "upstream",
    status
  });
}

function reportUsage(payload: Record<string,unknown>, onUsage?: CompleteApiInput["onUsage"]) {
  const usage = record(payload.usage);
  if (onUsage && (usage.prompt_tokens != null || usage.completion_tokens != null)) {
    onUsage(usage.prompt_tokens, usage.completion_tokens);
  }
}

function applySseFrames(
  frames: readonly SseFrame[],
  apiKey: string | undefined,
  onUsage?: CompleteApiInput["onUsage"]
): { delta: string; done: boolean } {
  let delta = "";
  for (const frame of frames) {
    if (frame.event.toLowerCase() === "error") {
      throw new ModelClientError(streamErrorMessage(frame.data, apiKey), {
        code: "upstream"
      });
    }
    if (frame.data.trim() === "[DONE]") {
      return { delta, done: true };
    }

    let payload: unknown;
    try {
      payload = JSON.parse(frame.data);
    } catch (cause) {
      throw new ModelClientError("模型流包含无效的 JSON 事件。", {
        cause,
        code: "malformed_response"
      });
    }
    if (!isRecord(payload)) {
      throw new ModelClientError("模型流包含无效的 JSON 事件。", {
        code: "malformed_response"
      });
    }
    if (
      payload.error !== undefined &&
      payload.error !== null &&
      payload.error !== false
    ) {
      throw new ModelClientError(streamErrorMessage(frame.data, apiKey), {
        code: "upstream"
      });
    }

    reportUsage(payload, onUsage);
    const choices = Array.isArray(payload.choices) ? payload.choices : [];
    for (const choiceValue of choices) {
      const choice = record(choiceValue);
      const part = record(choice.delta);
      delta += textFromContent(part.content);
    }
  }
  return { delta, done: false };
}

function parseJsonCompletion(
  body: string,
  apiKey: string | undefined,
  onUsage?: CompleteApiInput["onUsage"]
): string {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch (cause) {
    throw new ModelClientError("模型服务返回了无效 JSON。", {
      cause,
      code: "malformed_response"
    });
  }
  if (!isRecord(payload)) {
    throw new ModelClientError("模型服务返回了无法识别的数据。", {
      code: "malformed_response"
    });
  }
  if (
    payload.error !== undefined &&
    payload.error !== null &&
    payload.error !== false
  ) {
    throw new ModelClientError(embeddedErrorMessage(payload, apiKey), {
      code: "upstream"
    });
  }

  reportUsage(payload, onUsage);
  const choices = payload.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new ModelClientError("模型响应缺少 choices。", {
      code: "malformed_response"
    });
  }
  const choice = record(choices[0]);
  if (isRecord(choice.message)) {
    const content = choice.message.content;
    if (
      typeof content === "string" ||
      Array.isArray(content) ||
      content === null
    ) {
      return textFromContent(content);
    }
  }
  if (isRecord(choice.delta)) {
    const content = choice.delta.content;
    if (
      typeof content === "string" ||
      Array.isArray(content) ||
      content === null
    ) {
      return textFromContent(content);
    }
  }
  if (typeof choice.text === "string") {
    return choice.text;
  }
  throw new ModelClientError("模型响应缺少可用正文。", {
    code: "malformed_response"
  });
}

function throwIfCancelled(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new ModelClientError("模型请求已取消。", { code: "cancelled" });
  }
}

function normalizeOperationError(
  cause: unknown,
  apiKey: string | undefined,
  signal: AbortSignal
): ModelClientError {
  if (signal.aborted) {
    return new ModelClientError("模型请求已取消。", {
      cause,
      code: "cancelled"
    });
  }
  if (cause instanceof ModelClientError) {
    const message = redact(cause.message, apiKey);
    if (message === cause.message) {
      return cause;
    }
    return new ModelClientError(message, {
      cause,
      code: cause.code,
      status: cause.status
    });
  }
  return new ModelClientError("无法连接到模型服务。", {
    cause,
    code: "network"
  });
}

function parseTextCompletion(
  body: string,
  apiKey: string | undefined,
  onUsage?: CompleteApiInput["onUsage"]
): string {
  const probe = body.trimStart();
  if (!probe) {
    throw new ModelClientError("模型服务返回了无法识别的数据。", {
      code: "malformed_response"
    });
  }
  if (probe.startsWith("{")) {
    return parseJsonCompletion(body, apiKey, onUsage);
  }
  const applied = applySseFrames(
    parseSseFrames(`${body}\n\n`).frames,
    apiKey, onUsage
  );
  if (!applied.done) {
    throw new ModelClientError("模型流在结束标记前中断。", {
      code: "malformed_response"
    });
  }
  return applied.delta;
}

async function readCompletionText(
  response: Response,
  apiKey: string | undefined,
  signal: AbortSignal,
  onUsage?: CompleteApiInput["onUsage"]
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    const body = await response.text();
    throwIfCancelled(signal);
    return parseTextCompletion(body, apiKey, onUsage);
  }

  const decoder = new TextDecoder();
  let buffer = "";
  let jsonBuffer = "";
  let mode: "detect" | "json" | "sse" = "detect";
  let result = "";
  let sawDone = false;
  let ended = false;

  try {
    while (!sawDone) {
      const next = await reader.read();
      throwIfCancelled(signal);
      const chunk = next.done
        ? decoder.decode()
        : decoder.decode(next.value, { stream: true });

      if (next.done) {
        ended = true;
        if (mode === "json") {
          jsonBuffer += chunk;
        } else {
          buffer += chunk;
        }
        break;
      }

      if (mode === "detect") {
        buffer += chunk;
        const probe = buffer.trimStart();
        if (!probe) {
          continue;
        }
        if (probe.startsWith("{")) {
          mode = "json";
          jsonBuffer = buffer;
          buffer = "";
          continue;
        }
        mode = "sse";
      } else if (mode === "json") {
        jsonBuffer += chunk;
        continue;
      } else {
        buffer += chunk;
      }

      const parsed = parseSseFrames(buffer);
      buffer = parsed.rest;
      const applied = applySseFrames(parsed.frames, apiKey, onUsage);
      result += applied.delta;
      if (applied.done) {
        sawDone = true;
      }
    }

    if (sawDone) {
      return result;
    }
    if (mode === "detect") {
      return parseTextCompletion(buffer, apiKey, onUsage);
    }
    if (mode === "json") {
      return parseJsonCompletion(jsonBuffer, apiKey, onUsage);
    }

    const parsed = parseSseFrames(`${buffer}\n\n`);
    const applied = applySseFrames(parsed.frames, apiKey, onUsage);
    result += applied.delta;
    if (!applied.done) {
      throw new ModelClientError("模型流在结束标记前中断。", {
        code: "malformed_response"
      });
    }
    return result;
  } catch (cause) {
    throw normalizeOperationError(cause, apiKey, signal);
  } finally {
    if (!ended) {
      await reader.cancel().catch(() => undefined);
    }
  }
}

export async function completeApi({
  endpoint,
  apiKey: rawApiKey,
  onUsage,
  model,
  messages,
  signal
}: CompleteApiInput): Promise<string> {
  const apiKey = rawApiKey?.trim() || undefined;
  throwIfCancelled(signal);
  if (typeof model !== "string" || !model.trim()) {
    throw new ModelClientError("请选择或填写模型名称。", {
      code: "configuration"
    });
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new ModelClientError("至少需要一条消息。", {
      code: "configuration"
    });
  }

  let chatUrl: string;
  try {
    chatUrl = appendEndpointPath(
      normalizeOpenAIEndpoint(endpoint, { credentialed: Boolean(apiKey) }),
      "/chat/completions"
    );
  } catch (cause) {
    throw new ModelClientError("API 端点配置无效。", {
      cause,
      code: "configuration"
    });
  }

  const headers: Record<string, string> = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {})
  };

  try {
    const response = await fetch(chatUrl, {
      body: JSON.stringify({
        messages: [...messages],
        model,
        stream: true
      }),
      headers,
      method: "POST",
      redirect: "error",
      signal
    });
    throwIfCancelled(signal);
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw httpError(response.status, body, apiKey);
    }
    const text = await readCompletionText(response, apiKey, signal, onUsage);
    throwIfCancelled(signal);
    return text;
  } catch (cause) {
    throw normalizeOperationError(cause, apiKey, signal);
  }
}
