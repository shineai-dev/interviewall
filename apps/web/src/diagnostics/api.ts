import type { CallDiagnostic } from "../../../../packages/contracts/src/index.js";

interface DiagnosticsResponse {
  entries: CallDiagnostic[];
}

export class DiagnosticsApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "DiagnosticsApiError";
  }
}

function errorDetails(payload: unknown): { code: string; message: string } {
  if (typeof payload !== "object" || payload === null || !("error" in payload)) {
    return { code: "REQUEST_FAILED", message: "调用诊断服务请求失败。" };
  }
  const error = payload.error;
  if (typeof error !== "object" || error === null) {
    return { code: "REQUEST_FAILED", message: "调用诊断服务请求失败。" };
  }
  const code =
    "code" in error && typeof error.code === "string"
      ? error.code
      : "REQUEST_FAILED";
  const message =
    "message" in error && typeof error.message === "string"
      ? error.message
      : "调用诊断服务请求失败。";
  return { code, message };
}

async function requestDiagnostics(
  method: "GET" | "DELETE",
  signal?: AbortSignal
): Promise<CallDiagnostic[]> {
  let response: Response;
  try {
    response = await fetch("/api/diagnostics", { method, signal });
  } catch (error) {
    if (
      (error instanceof Error || error instanceof DOMException) &&
      error.name === "AbortError"
    ) {
      throw error;
    }
    throw new DiagnosticsApiError(
      0,
      "NETWORK_ERROR",
      error instanceof Error
        ? error.message
        : "无法连接本地调用诊断服务。"
    );
  }

  let payload: unknown = null;
  try {
    payload = (await response.json()) as unknown;
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const error = errorDetails(payload);
    throw new DiagnosticsApiError(response.status, error.code, error.message);
  }
  if (
    typeof payload !== "object" ||
    payload === null ||
    !("entries" in payload) ||
    !Array.isArray(payload.entries)
  ) {
    throw new DiagnosticsApiError(
      response.status,
      "INVALID_RESPONSE",
      "调用诊断服务返回了无效数据。"
    );
  }
  return (payload as DiagnosticsResponse).entries;
}

export function readDiagnostics(signal?: AbortSignal): Promise<CallDiagnostic[]> {
  return requestDiagnostics("GET", signal);
}

export function clearDiagnostics(
  signal?: AbortSignal
): Promise<CallDiagnostic[]> {
  return requestDiagnostics("DELETE", signal);
}
