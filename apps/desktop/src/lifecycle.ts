import { spawn, type ChildProcess } from "node:child_process";

import type { HealthResponse } from "../../../packages/contracts/src/index.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 1_500;
const DEFAULT_STARTUP_TIMEOUT_MS = 20_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;
const DEFAULT_OWNERSHIP_GRACE_MS = 750;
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
  ownershipGraceMs?: number;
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
    health.app === "interviewall" &&
    health.protocolVersion === 1 &&
    typeof health.workspaceId === "string" &&
    /^ws_[a-f0-9]{32}$/.test(health.workspaceId)
  );
}

async function readHealth(
  origin: string,
  requestTimeoutMs: number
): Promise<HealthResponse> {
  const response = await fetch(`${origin}/api/health`, {
    redirect: "error",
    signal: AbortSignal.timeout(requestTimeoutMs)
  });
  if (!response.ok) {
    throw new Error(`Health check returned HTTP ${response.status}`);
  }

  const value: unknown = await response.json();
  if (!isHealthResponse(value)) {
    throw new Error("Health response is not an InterviewAll identity");
  }
  return value;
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

function waitForExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => child.once("exit", () => resolve()));
}

function waitForTimeout(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function stopChild(
  child: ChildProcess,
  shutdownTimeoutMs: number
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  if (child.connected) {
    await new Promise<void>((resolve) => {
      try {
        child.send({ type: "shutdown" }, () => resolve());
      } catch {
        resolve();
      }
    });
  }
  await Promise.race([
    waitForExit(child),
    waitForTimeout(shutdownTimeoutMs)
  ]);

  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  child.kill("SIGTERM");
  await Promise.race([
    waitForExit(child),
    waitForTimeout(shutdownTimeoutMs)
  ]);

  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await Promise.race([waitForExit(child), waitForTimeout(1_000)]);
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
  const ownershipGraceMs =
    options.ownershipGraceMs ?? DEFAULT_OWNERSHIP_GRACE_MS;

  try {
    const health = await readHealth(origin, requestTimeoutMs);
    if (health.workspaceId !== options.workspaceId) {
      throw new ServiceLifecycleError(
        "WORKSPACE_MISMATCH",
        `InterviewAll is running at ${origin} for workspace ${health.workspaceId}, expected ${options.workspaceId}`
      );
    }
    return {
      origin,
      owned: false,
      async close() {
        return;
      }
    };
  } catch (error) {
    if (error instanceof ServiceLifecycleError) {
      throw error;
    }
    if (!isPortClosed(error)) {
      if (
        error instanceof Error &&
        (error.name === "SyntaxError" ||
          error.message.includes("Health response") ||
          error.message.includes("Health check"))
      ) {
        throw new ServiceLifecycleError(
          "SERVICE_IDENTITY_MISMATCH",
          `The port at ${origin} is occupied by another application, not InterviewAll`,
          { cause: error }
        );
      }
      throw new ServiceLifecycleError(
        "SERVICE_UNREACHABLE",
        `Could not verify whether ${origin} is a free InterviewAll origin`,
        { cause: error }
      );
    }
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
  let stdoutRemainder = "";
  let childExitError: Error | undefined;
  let startupError: Error | undefined;
  let childReady = false;
  let childReadyError: Error | undefined;
  const capture = (chunk: Buffer) => {
    childOutput += chunk.toString("utf8");
    if (childOutput.length > MAX_CHILD_OUTPUT_CHARACTERS) {
      childOutput = childOutput.slice(-MAX_CHILD_OUTPUT_CHARACTERS);
    }
  };
  child.stdout?.on("data", (chunk: Buffer) => {
    capture(chunk);
    stdoutRemainder += chunk.toString("utf8");
    const lines = stdoutRemainder.split(/\r?\n/);
    stdoutRemainder = lines.pop() ?? "";
    for (const line of lines) {
      const prefix = "INTERVIEWALL_SERVICE_READY ";
      if (!line.startsWith(prefix)) {
        continue;
      }
      try {
        const value = JSON.parse(line.slice(prefix.length)) as {
          origin?: unknown;
          workspaceId?: unknown;
        };
        if (
          value.origin === origin &&
          value.workspaceId === options.workspaceId
        ) {
          childReady = true;
        } else {
          childReadyError = new Error(
            "Owned service readiness did not match the verified origin and workspace"
          );
        }
      } catch (error) {
        childReadyError =
          error instanceof Error
            ? error
            : new Error("Owned service readiness was invalid");
      }
    }
  });
  child.stderr?.on("data", capture);
  child.on("message", (message: unknown) => {
    if (message === null || typeof message !== "object") {
      return;
    }
    const ready = message as {
      origin?: unknown;
      type?: unknown;
      workspaceId?: unknown;
    };
    if (ready.type !== "interviewall-service-ready") {
      return;
    }
    if (
      ready.origin === origin &&
      ready.workspaceId === options.workspaceId
    ) {
      childReady = true;
    } else {
      childReadyError = new Error(
        "Owned service readiness did not match the verified origin and workspace"
      );
    }
  });
  child.once("error", (error) => {
    startupError = error;
  });
  child.once("exit", (code, signal) => {
    childExitError = new Error(
      `InterviewAll service exited before startup completed (code ${String(code)}, signal ${String(signal)})`
    );
  });

  const deadline = Date.now() + startupTimeoutMs;
  let matchingHealthSeenAt: number | undefined;
  while (Date.now() < deadline) {
    if (startupError) {
      await stopChild(child, shutdownTimeoutMs);
      throw new ServiceLifecycleError(
        "START_FAILED",
        `Could not start the InterviewAll service at ${origin}: ${startupError.message}`,
        { cause: startupError }
      );
    }
    if (childReadyError) {
      await stopChild(child, shutdownTimeoutMs);
      throw new ServiceLifecycleError(
        "SERVICE_IDENTITY_MISMATCH",
        childReadyError.message
      );
    }

    try {
      const health = await readHealth(origin, requestTimeoutMs);
      if (health.workspaceId !== options.workspaceId) {
        await stopChild(child, shutdownTimeoutMs);
        throw new ServiceLifecycleError(
          "WORKSPACE_MISMATCH",
          `The started service is bound to workspace ${health.workspaceId}, expected ${options.workspaceId}`
        );
      }

      if (!childReady) {
        matchingHealthSeenAt ??= Date.now();
        if (
          childExitError !== undefined ||
          Date.now() - matchingHealthSeenAt >= ownershipGraceMs
        ) {
          await stopChild(child, shutdownTimeoutMs);
          return {
            origin,
            owned: false,
            async close() {
              return;
            }
          };
        }
        await waitForTimeout(50);
        continue;
      }

      let closePromise: Promise<void> | undefined;
      return {
        origin,
        owned: true,
        close() {
          closePromise ??= stopChild(child, shutdownTimeoutMs);
          return closePromise;
        }
      };
    } catch (error) {
      if (error instanceof ServiceLifecycleError) {
        throw error;
      }
      if (
        childExitError !== undefined &&
        error instanceof Error &&
        error.name !== "AbortError"
      ) {
        throw new ServiceLifecycleError(
          "SERVICE_EXITED",
          `${childExitError.message}\n${childOutput.trim()}`.trim()
        );
      }
      await waitForTimeout(100);
    }
  }

  await stopChild(child, shutdownTimeoutMs);
  throw new ServiceLifecycleError(
    "STARTUP_TIMEOUT",
    `InterviewAll service did not become healthy at ${origin} within ${startupTimeoutMs}ms\n${childOutput.trim()}`.trim()
  );
}
