import { existsSync } from "node:fs";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { discoverAgents } from "../apps/service/src/agent-discovery.js";

const sdkMocks = vi.hoisted(() => ({
  createAgentPassage: vi.fn()
}));

vi.mock("agent-passage", () => ({
  MemorySessionStore: class MemorySessionStore {},
  createAgentPassage: sdkMocks.createAgentPassage
}));

function sdkDouble() {
  return {
    close: vi.fn(async () => undefined),
    inspectConnection: vi.fn(async (): Promise<unknown[]> => [])
  };
}

describe("discoverAgents", () => {
  beforeEach(() => {
    sdkMocks.createAgentPassage.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("maps supported clients to provider kinds and returns only safe fields", async () => {
    const sdk = sdkDouble();
    sdk.inspectConnection.mockResolvedValue([
      {
        available: true,
        connectionId: "C:\\Users\\private\\connection",
        displayName: "DeepSeek Harness",
        kind: "deepseek-harness",
        protocol: "acp",
        reason: "private reason",
        version: "secret-version"
      },
      {
        available: false,
        displayName: "Codex",
        kind: "codex",
        protocol: "app-server"
      },
      {
        available: true,
        displayName: "CodeBuddy\nACP",
        kind: "codebuddy",
        protocol: "acp"
      },
      {
        available: true,
        displayName: "Unsupported",
        kind: "agy"
      }
    ]);
    sdkMocks.createAgentPassage.mockReturnValue(sdk);

    const result = await discoverAgents();

    expect(result).toEqual({
      agents: [
        {
          available: true,
          displayName: "DeepSeek Harness",
          kind: "dsh"
        },
        {
          available: false,
          displayName: "Codex",
          kind: "codex"
        },
        {
          available: true,
          displayName: "CodeBuddy ACP",
          kind: "codebuddy"
        }
      ]
    });
    const options = sdkMocks.createAgentPassage.mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(options).toMatchObject({
      autoDetect: false,
      projectId: "interviewall-agent-discovery"
    });
    expect(options).not.toHaveProperty("connections");
    expect(options.store).toBeDefined();
    expect(options.directory).toEqual(expect.any(String));
    expect(sdk.close).toHaveBeenCalledTimes(1);
    expect(existsSync(String(options.directory))).toBe(false);
    expect(JSON.stringify(result)).not.toContain("private");
    expect(JSON.stringify(result)).not.toContain("secret-version");
  });

  it("returns an empty result and releases resources when discovery times out", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const sdk = sdkDouble();
    sdk.inspectConnection.mockImplementation(() => new Promise(() => undefined));
    sdkMocks.createAgentPassage.mockReturnValue(sdk);

    const pending = discoverAgents();
    while (sdk.inspectConnection.mock.calls.length === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    await vi.advanceTimersByTimeAsync(30_000);

    await expect(pending).resolves.toEqual({ agents: [] });
    const options = sdkMocks.createAgentPassage.mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(sdk.close).toHaveBeenCalledTimes(1);
    expect(existsSync(String(options.directory))).toBe(false);
  });

  it("returns an empty result when SDK discovery finds no supported client", async () => {
    const sdk = sdkDouble();
    sdkMocks.createAgentPassage.mockReturnValue(sdk);

    await expect(discoverAgents()).resolves.toEqual({ agents: [] });
    expect(sdk.close).toHaveBeenCalledTimes(1);
  });

  it("returns an empty result without leaking SDK errors and still closes the SDK", async () => {
    const sdk = sdkDouble();
    sdk.inspectConnection.mockRejectedValue(
      new Error("C:\\Users\\private\\token=secret")
    );
    sdkMocks.createAgentPassage.mockReturnValue(sdk);

    await expect(discoverAgents()).resolves.toEqual({ agents: [] });
    const options = sdkMocks.createAgentPassage.mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(sdk.close).toHaveBeenCalledTimes(1);
    expect(existsSync(String(options.directory))).toBe(false);
  });
});
