import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createAgentPassage,
  MemorySessionStore,
  type AgentDetection,
  type AgentPassage
} from "agent-passage";

export type DiscoveredAgentKind = "dsh" | "codex" | "codebuddy";

export interface DiscoveredAgent {
  kind: DiscoveredAgentKind;
  displayName: string;
  available: boolean;
}

export interface AgentDiscoveryResult {
  agents: DiscoveredAgent[];
}

const DETECTION_TIMEOUT_MS = 15_000;
const DISCOVERY_TIMEOUT_MS = 20_000;
const MAX_DISPLAY_NAME_LENGTH = 80;
const TEMPORARILY_UNAVAILABLE = Symbol("temporarily-unavailable");

const SUPPORTED_CLIENTS: readonly {
  sdkKind: string;
  kind: DiscoveredAgentKind;
  fallbackName: string;
}[] = [
  {
    sdkKind: "deepseek-harness",
    kind: "dsh",
    fallbackName: "DeepSeek Harness"
  },
  { sdkKind: "codex", kind: "codex", fallbackName: "Codex" },
  { sdkKind: "codebuddy", kind: "codebuddy", fallbackName: "CodeBuddy" }
];

function displayNameFor(
  detection: AgentDetection,
  sdkKind: string,
  fallbackName: string
): string {
  const cleaned =
    typeof detection.displayName === "string"
      ? detection.displayName
          .replace(/[\u0000-\u001f\u007f]+/g, " ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, MAX_DISPLAY_NAME_LENGTH)
      : "";
  return cleaned && cleaned !== sdkKind ? cleaned : fallbackName;
}

function mapDetections(raw: unknown): DiscoveredAgent[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const bySdkKind = new Map<string, AgentDetection>();
  for (const value of raw) {
    if (
      value &&
      typeof value === "object" &&
      typeof (value as { kind?: unknown }).kind === "string"
    ) {
      const detection = value as AgentDetection;
      bySdkKind.set(detection.kind, detection);
    }
  }
  return SUPPORTED_CLIENTS.flatMap(({ sdkKind, kind, fallbackName }) => {
    const detection = bySdkKind.get(sdkKind);
    if (!detection) {
      return [];
    }
    return [
      {
        kind,
        displayName: displayNameFor(detection, sdkKind, fallbackName),
        available: detection.available === true
      }
    ];
  });
}

function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number
): Promise<T | typeof TEMPORARILY_UNAVAILABLE> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TEMPORARILY_UNAVAILABLE>((resolve) => {
    timer = setTimeout(() => resolve(TEMPORARILY_UNAVAILABLE), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([operation, timeout]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
}

let activeScan: Promise<AgentDiscoveryResult> | undefined;

export function discoverAgents(): Promise<AgentDiscoveryResult> {
  // Multiple settings tabs can share the same short-lived SDK probes.
  activeScan ??= scan().finally(() => { activeScan = undefined; });
  return activeScan;
}

async function scan(): Promise<AgentDiscoveryResult> {
  let directory: string | undefined;
  let sdk: AgentPassage | undefined;
  try {
    directory = await mkdtemp(join(tmpdir(), "interviewall-agent-discovery-"));
    sdk = createAgentPassage({
      autoDetect: false,
      detectionTimeoutMs: DETECTION_TIMEOUT_MS,
      directory,
      getAccess: () => undefined,
      projectId: "interviewall-agent-discovery",
      store: new MemorySessionStore()
    });
    const detected = await withTimeout(
      sdk.inspectConnection(),
      DISCOVERY_TIMEOUT_MS
    );
    if (detected === TEMPORARILY_UNAVAILABLE) {
      return { agents: [] };
    }
    return { agents: mapDetections(detected) };
  } catch {
    return { agents: [] };
  } finally {
    if (sdk) {
      await sdk.close().catch(() => undefined);
    }
    if (directory) {
      await rm(directory, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 25
      }).catch(() => undefined);
    }
  }
}
