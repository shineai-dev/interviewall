import { spawn, type ChildProcess } from "node:child_process";

import {
  APP_ID,
  PROTOCOL_VERSION,
  type ApiErrorResponse,
  type HealthResponse
} from "../../../packages/contracts/src/index.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 1_500;
const DEFAULT_STARTUP_TIMEOUT_MS = 20_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;
const STARTUP_POLL_MS = 50;
const MAX_CHILD_OUTPUT_CHARACTERS = 8_192;

export const DESKTOP_WEB_PREFERENCES = Object.freeze({
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
  webSecurity: true
});

export interface ServiceEntrypoint {
  command: string;
  args?: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface AttachOrStartServiceOptions {
  origin: string;
  serviceEntrypoint: ServiceEntrypoint;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  workspaceId: string;
}

export interface ServiceHandle {
  origin: string;
  owned: boolean;
  close(): Promise<void>;
}

export type ServiceLifecycleErrorCode =
  | "INVALID_ORIGIN"
  | "SERVICE_IDENTITY_MISMATCH"
  | "SERVICE_UNREACHABLE"
  | "START_FAILED"
  | "SERVICE_EXITED"
  | "STARTUP_TIMEOUT"
  | "WORKSPACE_MISMATCH";

export class ServiceLifecycleError extends Error {
  constructor(
    readonly code: ServiceLifecycleErrorCode,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "ServiceLifecycleError";
  }
}

export interface MediaPermissionInput {
  isMainFrame: boolean;
  mediaType?: string | null;
  mediaTypes?: readonly string[];
  permission: string;
  requestingOrigin: string;
  trustedWindow: boolean;
  verifiedOrigin: string;
}

function verifiedOriginUrl(origin: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw new ServiceLifecycleError(
      "INVALID_ORIGIN",
      `InterviewAll origin is not a valid URL: ${origin}`
    );
  }

  if (
    parsed.protocol !== "http:" ||
    parsed.hostname !== "127.0.0.1" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    parsed.port === ""
  ) {
    throw new ServiceLifecycleError(
      "INVALID_ORIGIN",
      "InterviewAll must use an explicit http://127.0.0.1:<port> origin"
    );
  }

  return parsed;
}

export function isSameLocalOrigin(
  verifiedOrigin: string,
  candidate: string
): boolean {
  try {
    const verified = verifiedOriginUrl(verifiedOrigin);
    const parsedCandidate = new URL(candidate);
    return (
      parsedCandidate.protocol === "http:" &&
      parsedCandidate.hostname === "127.0.0.1" &&
      parsedCandidate.origin === verified.origin
    );
  } catch {
    return false;
  }
}

export function isAllowedMediaPermission(
  input: MediaPermissionInput
): boolean {
  if (
    input.permission !== "media" ||
    !input.isMainFrame ||
    !input.trustedWindow ||
    !isSameLocalOrigin(input.verifiedOrigin, input.requestingOrigin)
  ) {
    return false;
  }

  if (input.mediaTypes !== undefined) {
    return (
      input.mediaTypes.length === 1 && input.mediaTypes[0] === "audio"
    );
  }

  return input.mediaType === "audio";
}

function isHealthResponse(value: unknown): value is HealthResponse {
  if (value === null || typeof value !== "object") {
    return false;
  }

  const health = value as Partial<HealthResponse>;
  return (
    health.app === APP_ID &&
    health.protocolVersion === PROTOCOL_VERSION &&
    typeof health.workspaceId === "string" &&
    /^ws_[a-f0-9]{32}$/.test(health.workspaceId)
  );
}

class ServiceStartingError extends Error {}

async function verifyHealth(
  origin: string,
  workspaceId: string,
  requestTimeoutMs: number
): Promise<void> {
  const response = await fetch(`${origin}/api/health`, {
    redirect: "manual",
    signal: AbortSignal.timeout(requestTimeoutMs)
  });
  // Invalid JSON is a foreign response. Network failures still reach the caller.
  const value: unknown = await response.json().catch((error: unknown) => {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    return null;
  });

  if (response.status === 503 && value !== null && typeof value === "object") {
    const error = (value as Partial<ApiErrorResponse>).error;
    if (
      error?.code === "SERVICE_STARTING" &&
      error.app === APP_ID &&
      error.protocolVersion === PROTOCOL_VERSION
    ) {
      throw new ServiceStartingError("InterviewAll is starting");
    }
  }

  if (!response.ok || !isHealthResponse(value)) {
    throw new ServiceLifecycleError(
      "SERVICE_IDENTITY_MISMATCH",
      `The listener at ${origin} did not return InterviewAll health (HTTP ${response.status})`
    );
  }
  if (value.workspaceId !== workspaceId) {
    throw new ServiceLifecycleError(
      "WORKSPACE_MISMATCH",
      `InterviewAll is running at ${origin} for workspace ${value.workspaceId}, expected ${workspaceId}`
    );
  }
}

function attachedHandle(origin: string): ServiceHandle {
  return { origin, owned: false, async close() {} };
}

function errorCode(error: unknown): string | undefined {
  if (error === null || typeof error !== "object") {
    return undefined;
  }
  const cause = "cause" in error ? error.cause : undefined;
  if (cause === null || typeof cause !== "object" || !("code" in cause)) {
    return undefined;
  }
  return typeof cause.code === "string" ? cause.code : undefined;
}

function isPortClosed(error: unknown): boolean {
  return errorCode(error) === "ECONNREFUSED";
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (hasExited(child) || child.pid === undefined) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      child.off("exit", finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    child.once("exit", finish);
  });
}

function waitForNextProbe(deadline: number): Promise<void> {
  return new Promise((resolve) =>
    setTimeout(resolve, Math.min(STARTUP_POLL_MS, Math.max(0, deadline - Date.now())))
  );
}

async function stopChild(
  child: ChildProcess,
  shutdownTimeoutMs: number
): Promise<void> {
  if (hasExited(child) || child.pid === undefined) {
    return;
  }
  if (child.connected) {
    try {
      child.send({ type: "shutdown" }, () => undefined);
    } catch {
      // The channel can close between checking it and sending the message.
    }
  }
  await waitForExit(child, shutdownTimeoutMs);

  if (!hasExited(child)) {
    child.kill("SIGTERM");
    await waitForExit(child, shutdownTimeoutMs);
  }
  if (!hasExited(child)) {
    child.kill("SIGKILL");
    await waitForExit(child, 1_000);
  }
}

export async function attachOrStartService(
  options: AttachOrStartServiceOptions
): Promise<ServiceHandle> {
  const parsedOrigin = verifiedOriginUrl(options.origin);
  const origin = parsedOrigin.origin;
  const requestTimeoutMs =
    options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const startupTimeoutMs =
    options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const shutdownTimeoutMs =
    options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const existingDeadline = Date.now() + startupTimeoutMs;
  let existingServiceStarting = false;
  while (true) {
    const remaining = existingDeadline - Date.now();
    if (remaining <= 0) {
      throw new ServiceLifecycleError(
        "STARTUP_TIMEOUT",
        `The InterviewAll service already starting at ${origin} did not become healthy within ${startupTimeoutMs}ms`
      );
    }
    try {
      await verifyHealth(origin, options.workspaceId, Math.min(requestTimeoutMs, remaining));
      return attachedHandle(origin);
    } catch (error) {
      if (isPortClosed(error)) {
        break;
      }
      if (error instanceof ServiceLifecycleError) {
        throw error;
      }
      if (error instanceof ServiceStartingError) {
        existingServiceStarting = true;
      } else if (!existingServiceStarting) {
        throw new ServiceLifecycleError(
          "SERVICE_UNREACHABLE",
          `Could not verify whether ${origin} is a free InterviewAll origin`,
          { cause: error }
        );
      }
    }
    await waitForNextProbe(existingDeadline);
  }

  let child: ChildProcess;
  try {
    child = spawn(options.serviceEntrypoint.command, options.serviceEntrypoint.args ?? [], {
      cwd: options.serviceEntrypoint.cwd,
      env: {
        ...process.env,
        ...options.serviceEntrypoint.env,
        INTERVIEWALL_PORT: parsedOrigin.port
      },
      shell: false,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true
    });
  } catch (error) {
    throw new ServiceLifecycleError(
      "START_FAILED",
      `Could not start the InterviewAll service at ${origin}`,
      { cause: error }
    );
  }

  let childOutput = "";
  let childExitError: Error | undefined;
  let childClosed = false;
  let spawnError: Error | undefined;
  let protocolError: Error | undefined;
  let outcome: "ready" | "bind-lost" | undefined;

  const capture = (chunk: Buffer) => {
    childOutput = (childOutput + chunk.toString("utf8")).slice(-MAX_CHILD_OUTPUT_CHARACTERS);
  };
  child.stdout?.on("data", capture);
  child.stderr?.on("data", capture);
  child.on("message", (message: unknown) => {
    if (message === null || typeof message !== "object") {
      return;
    }
    const status = message as { origin?: unknown; type?: unknown; workspaceId?: unknown };
    const isReady = status.type === "interviewall-service-ready";
    if (!isReady && status.type !== "interviewall-service-bind-lost") {
      return;
    }
    const next = isReady ? "ready" : "bind-lost";
    if (
      status.origin !== origin ||
      (isReady && status.workspaceId !== options.workspaceId) ||
      (outcome !== undefined && next !== outcome)
    ) {
      protocolError = new Error("Owned service IPC did not match the expected origin and workspace");
      return;
    }
    outcome = next;
  });
  child.on("error", (error) => {
    spawnError = error;
  });
  child.once("exit", (code, signal) => {
    childExitError = new Error(
      `InterviewAll service exited before startup completed (code ${String(code)}, signal ${String(signal)})`
    );
  });
  child.once("close", () => {
    childClosed = true;
  });

  const deadline = Date.now() + startupTimeoutMs;
  let lastHealthError: unknown;
  try {
    while (true) {
      const remaining = deadline - Date.now();
      if (spawnError !== undefined) {
        throw new ServiceLifecycleError(
          "START_FAILED",
          `Could not start the InterviewAll service at ${origin}: ${spawnError.message}`,
          { cause: spawnError }
        );
      }
      if (protocolError !== undefined) {
        throw new ServiceLifecycleError("SERVICE_IDENTITY_MISMATCH", protocolError.message);
      }
      if (childExitError !== undefined && outcome !== "bind-lost") {
        // Give the pipes time to drain so the diagnostic includes the CLI's error.
        if (childClosed || remaining <= 0) {
          throw new ServiceLifecycleError(
            "SERVICE_EXITED",
            `${childExitError.message}\n${childOutput.trim()}`.trim()
          );
        }
      } else if (remaining > 0) {
        if (outcome === "ready" || (outcome === "bind-lost" && childClosed)) {
          try {
            await verifyHealth(origin, options.workspaceId, Math.min(requestTimeoutMs, remaining));
            if (outcome === "bind-lost") {
              return attachedHandle(origin);
            }
            if (!hasExited(child) && child.connected && protocolError === undefined) {
              let closePromise: Promise<void> | undefined;
              return {
                origin,
                owned: true,
                close() {
                  closePromise ??= stopChild(child, shutdownTimeoutMs);
                  return closePromise;
                }
              };
            }
          } catch (error) {
            if (error instanceof ServiceLifecycleError) {
              throw error;
            }
            lastHealthError = error;
          }
        }
      }
      if (remaining <= 0) {
        throw new ServiceLifecycleError(
          "STARTUP_TIMEOUT",
          `InterviewAll service did not become healthy at ${origin} within ${startupTimeoutMs}ms\n${childOutput.trim()}`.trim(),
          { cause: lastHealthError }
        );
      }
      await waitForNextProbe(deadline);
    }
  } catch (error) {
    await stopChild(child, shutdownTimeoutMs);
    throw error;
  }
}
