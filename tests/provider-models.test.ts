import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  MemoryCredentialVault,
  openProviderSettings,
  ProviderGateway
} from "../apps/service/src/providers.js";

const directory = dirname(fileURLToPath(import.meta.url));
const agentFixture = join(directory, "fixtures", "local-agent-fixture.mjs");
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(
    cleanups.splice(0).map((cleanup) => cleanup().catch(() => undefined))
  );
});

async function workspace(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "interviewall-provider-models-"));
  cleanups.push(() => rm(path, { force: true, recursive: true }));
  return path;
}

async function readAgentLog(path: string): Promise<Array<Record<string, unknown>>> {
  try {
    return (await readFile(path, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

describe("automatic provider model discovery", () => {
  it("probes draft API credentials without persisting the connection", async () => {
    const requests: Array<{ authorization?: string }> = [];
    const upstream = createServer((request, response) => {
      requests.push({ authorization: request.headers.authorization });
      if (request.url === "/v1/models") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ data: [{ id: "draft-discovered" }] }));
        return;
      }
      response.writeHead(404);
      response.end();
    });
    await new Promise<void>((resolve) =>
      upstream.listen(0, "127.0.0.1", resolve)
    );
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          upstream.closeAllConnections();
          upstream.close(() => resolve());
        })
    );
    const address = upstream.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected an API fixture address");
    }
    const dataDir = await workspace();
    const vault = new MemoryCredentialVault();
    const settings = await openProviderSettings({ dataDir, vault });
    const gateway = new ProviderGateway({
      dataDir,
      settings,
      timeoutMs: 5_000
    });
    cleanups.unshift(() => gateway.close());

    await expect(
      gateway.probeConnection(
        {
          apiKey: "draft-secret",
          endpoint: `http://127.0.0.1:${address.port}/v1`,
          kind: "api"
        },
        new AbortController().signal
      )
    ).resolves.toMatchObject({
      models: [{ id: "draft-discovered" }],
      valid: true
    });
    expect(requests[0]?.authorization).toBe("Bearer draft-secret");
    expect((await settings.getPublicSettings()).connections).toEqual([]);
    expect(vault.values.size).toBe(0);
  });

  it("discovers API models after credentials are saved without a model", async () => {
    const requests: Array<{ authorization?: string }> = [];
    const upstream = createServer((request, response) => {
      requests.push({ authorization: request.headers.authorization });
      if (request.url === "/v1/models") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ data: [{ id: "discovered-api" }] }));
        return;
      }
      response.writeHead(404);
      response.end();
    });
    await new Promise<void>((resolve) =>
      upstream.listen(0, "127.0.0.1", resolve)
    );
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          upstream.closeAllConnections();
          upstream.close(() => resolve());
        })
    );
    const address = upstream.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected an API fixture address");
    }

    const dataDir = await workspace();
    const settings = await openProviderSettings({
      dataDir,
      vault: new MemoryCredentialVault()
    });
    await settings.saveConnection("api", {
      apiKey: "sk-automatic-discovery",
      defaultModel: "",
      endpoint: `http://127.0.0.1:${address.port}/v1`,
      kind: "api",
      name: "Automatic API"
    });
    const gateway = new ProviderGateway({
      dataDir,
      settings,
      timeoutMs: 5_000
    });
    cleanups.unshift(() => gateway.close());

    await expect(gateway.checkConnection("api", "")).resolves.toMatchObject({
      models: [{ id: "discovered-api" }],
      valid: true
    });
    expect(requests[0]?.authorization).toBe(
      "Bearer sk-automatic-discovery"
    );
    expect((await settings.getPublicSettings()).connections[0]).toMatchObject({
      defaultModel: "discovered-api",
      models: ["discovered-api"]
    });
  });

  it("re-reads the ACP native default for every completion without another check", async () => {
    const dataDir = await workspace();
    const modelFile = join(dataDir, "acp-models.json");
    const requestLog = join(dataDir, "acp-requests.jsonl");
    await writeFile(
      modelFile,
      JSON.stringify({
        currentModelId: "native-current-one",
        models: ["native-catalog-first", "native-current-one"]
      })
    );
    const settings = await openProviderSettings({
      dataDir,
      vault: new MemoryCredentialVault()
    });
    await settings.saveConnection("acp", {
      defaultModel: "",
      kind: "dsh",
      name: "Dynamic ACP"
    });
    const gateway = new ProviderGateway({
      commandResolver: async () => ({
        args: [agentFixture, "acp", modelFile, requestLog],
        executable: process.execPath
      }),
      dataDir,
      settings,
      timeoutMs: 5_000
    });
    cleanups.unshift(() => gateway.close());

    const request = {
      conversationId: "native-default",
      messages: [{ content: "Reply with CERULEAN", role: "user" as const }],
      purpose: "plan" as const,
      requestId: "native-default",
      route: { connectionId: "acp", model: "auto" }
    };
    await expect(
      gateway.complete(request, new AbortController().signal)
    ).resolves.toBe("CERULEAN");
    await writeFile(
      modelFile,
      JSON.stringify({
        currentModelId: "native-current-two",
        models: ["native-catalog-first", "native-current-two"]
      })
    );
    await expect(
      gateway.complete(
        { ...request, requestId: "native-default-2", conversationId: "native-round-2" },
        new AbortController().signal
      )
    ).resolves.toBe("CERULEAN");

    const messages = await readAgentLog(requestLog);
    expect(
      messages
        .filter((message) => message.method === "session/prompt")
        .map((message) => message.model)
    ).toEqual(["native-current-one", "native-current-two"]);
    expect(
      messages.filter((message) => message.method === "session/set_config_option")
    ).toEqual([]);
    expect((await settings.getPublicSettings()).connections[0]).toMatchObject({
      defaultModel: "auto",
      models: ["auto"]
    });
  });

  it("discovers Codex client models and uses the advertised default for auto", async () => {
    const dataDir = await workspace();
    const requestLog = join(dataDir, "codex-models.jsonl");
    const settings = await openProviderSettings({
      dataDir,
      vault: new MemoryCredentialVault()
    });
    await settings.saveConnection("codex", {
      defaultModel: "",
      kind: "codex",
      name: "Codex catalog"
    });
    const gateway = new ProviderGateway({
      commandResolver: async () => ({
        args: [
          join(directory, "fixtures", "codex-protocol-fixture.mjs"),
          requestLog
        ],
        executable: process.execPath
      }),
      dataDir,
      settings,
      timeoutMs: 5_000
    });
    cleanups.unshift(() => gateway.close());

    await expect(gateway.checkConnection("codex", "")).resolves.toMatchObject({
      models: [
        { id: "fixture-codex", label: "Fixture Codex" },
        { id: "fixture-codex-alt", label: "Fixture Codex Alt" }
      ],
      valid: true
    });
    await expect(
      gateway.complete(
        {
          conversationId: "codex-auto-default",
          messages: [{ content: "client default", role: "user" }],
          purpose: "question",
          requestId: "codex-auto-default",
          route: { connectionId: "codex", model: "auto" }
        },
        new AbortController().signal
      )
    ).resolves.toBe("CODEX");

    const messages = await readAgentLog(requestLog);
    const thread = messages.find((message) => message.method === "thread/start");
    expect(thread?.params).toMatchObject({
      model: "fixture-codex"
    });
    expect((await settings.getPublicSettings()).connections[0]).toMatchObject({
      defaultModel: "auto",
      models: ["auto", "fixture-codex", "fixture-codex-alt"]
    });
  });

  it("uses an arbitrary advertised ACP model option id for an explicit pin", async () => {
    const dataDir = await workspace();
    const modelFile = join(dataDir, "acp-models.json");
    const requestLog = join(dataDir, "acp-requests.jsonl");
    await writeFile(
      modelFile,
      JSON.stringify({
        currentModelId: "native-default",
        modelOptionId: "model-selection",
        models: ["native-pinned", "native-default"]
      })
    );
    const settings = await openProviderSettings({
      dataDir,
      vault: new MemoryCredentialVault()
    });
    await settings.saveConnection("acp", {
      defaultModel: "native-pinned",
      kind: "dsh",
      models: ["native-pinned"],
      name: "Dynamic ACP"
    });
    const gateway = new ProviderGateway({
      commandResolver: async () => ({
        args: [agentFixture, "acp", modelFile, requestLog],
        executable: process.execPath
      }),
      dataDir,
      settings,
      timeoutMs: 5_000
    });
    cleanups.unshift(() => gateway.close());

    await expect(
      gateway.checkConnection("acp", "native-pinned")
    ).resolves.toMatchObject({ valid: true });
    const messages = await readAgentLog(requestLog);
    expect(messages).toContainEqual({
      method: "session/set_config_option",
      model: "native-pinned",
      optionId: "model-selection"
    });
    expect(
      messages.find((message) => message.method === "session/prompt")
    ).toMatchObject({ model: "native-pinned" });
  });

  it("rejects an explicitly pinned ACP model that is not advertised", async () => {
    const dataDir = await workspace();
    const modelFile = join(dataDir, "acp-models.json");
    const requestLog = join(dataDir, "acp-requests.jsonl");
    await writeFile(
      modelFile,
      JSON.stringify({
        currentModelId: "native-default",
        models: ["native-default", "native-other"]
      })
    );
    const settings = await openProviderSettings({
      dataDir,
      vault: new MemoryCredentialVault()
    });
    await settings.saveConnection("acp", {
      defaultModel: "native-missing",
      kind: "dsh",
      models: ["native-missing"],
      name: "Pinned ACP"
    });
    const gateway = new ProviderGateway({
      commandResolver: async () => ({
        args: [agentFixture, "acp", modelFile, requestLog],
        executable: process.execPath
      }),
      dataDir,
      settings,
      timeoutMs: 5_000
    });
    cleanups.unshift(() => gateway.close());

    await expect(
      gateway.checkConnection("acp", "native-missing")
    ).resolves.toMatchObject({
      message: expect.stringContaining("native-missing"),
      models: [
        { id: "native-default", label: "Fixture native-default" },
        { id: "native-other", label: "Fixture native-other" }
      ],
      valid: false
    });
    const messages = await readAgentLog(requestLog);
    expect(
      messages.filter(
        (message) =>
          message.method === "session/prompt" ||
          message.method === "session/set_config_option"
      )
    ).toEqual([]);
    expect((await settings.getPublicSettings()).connections[0]).toMatchObject({
      defaultModel: "native-missing"
    });
  });

  it("preserves an explicit ACP pin while refreshing the discovered catalog", async () => {
    const dataDir = await workspace();
    const modelFile = join(dataDir, "acp-models.json");
    await writeFile(
      modelFile,
      JSON.stringify({
        currentModelId: "native-default",
        models: ["native-new-first", "native-pinned"]
      })
    );
    const settings = await openProviderSettings({
      dataDir,
      vault: new MemoryCredentialVault()
    });
    await settings.saveConnection("acp", {
      defaultModel: "native-pinned",
      kind: "dsh",
      models: ["native-pinned"],
      name: "Pinned ACP"
    });
    const gateway = new ProviderGateway({
      commandResolver: async () => ({
        args: [agentFixture, "acp", modelFile],
        executable: process.execPath
      }),
      dataDir,
      settings,
      timeoutMs: 5_000
    });
    cleanups.unshift(() => gateway.close());

    await expect(gateway.checkConnection("acp", "")).resolves.toMatchObject({
      models: [
        { id: "native-new-first", label: "Fixture native-new-first" },
        { id: "native-pinned", label: "Fixture native-pinned" },
        { id: "native-default", label: "native-default" }
      ],
      valid: true
    });
    expect((await settings.getPublicSettings()).connections[0]).toMatchObject({
      defaultModel: "native-pinned",
      models: ["native-pinned", "native-new-first", "native-default"]
    });
  });
});
