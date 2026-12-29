import { createServer, type IncomingMessage, type Server } from "node:http";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  AnswerRequest,
  CreateInterviewRequest,
  CreateResumeRequest,
  Interview,
  ModelCompletionRequest,
  ResumeDetail,
  RoundControlRequest,
  RoundDetail,
  StartRoundRequest
} from "@interviewall/contracts";
import { openLocalDatabase } from "../apps/service/src/db.js";
import { describeFailure } from "../apps/service/src/diagnostics.js";
import {
  MemoryCredentialVault,
  openProviderSettings,
  ProviderGateway
} from "../apps/service/src/providers.js";
import { startServer, type LocalServer } from "../apps/service/src/server.js";
import { resolveWorkspaceIdentity } from "../apps/service/src/workspace.js";

interface CapturedRequest {
  body: Record<string, any>;
  headers: IncomingMessage["headers"];
}

interface ProviderResponse {
  status: number;
  body: string;
}

interface SettingsView {
  connections: Array<{
    id: string;
    kind: string;
    name: string;
    models: string[];
    credentialStored: boolean;
    [key: string]: unknown;
  }>;
  defaultRoute: { connectionId: string; model: string } | null;
}

const directory = dirname(fileURLToPath(import.meta.url));
const codexFixture = join(directory, "fixtures", "codex-protocol-fixture.mjs");
const agentFixture = join(directory, "fixtures", "local-agent-fixture.mjs");
const servers = new Set<LocalServer>();
const upstreams = new Set<Server>();
const directories: string[] = [];
let requestSequence = 0;

class MemoryVault {
  readonly values = new Map<string, string>();

  async delete(reference: string): Promise<void> {
    this.values.delete(reference);
  }

  async has(reference: string): Promise<boolean> {
    return this.values.has(reference);
  }

  async read(reference: string): Promise<string | undefined> {
    return this.values.get(reference);
  }

  async write(reference: string, value: string): Promise<void> {
    this.values.set(reference, value);
  }
}

class HeldReadVault extends MemoryVault {
  #readRelease: ((value: string | undefined) => void) | undefined;
  #readStarted: () => void = () => undefined;
  readonly readStarted = new Promise<void>((resolve) => {
    this.#readStarted = resolve;
  });

  override async read(): Promise<string | undefined> {
    this.#readStarted();
    return new Promise((resolve) => {
      this.#readRelease = resolve;
    });
  }

  release(value: string | undefined): void {
    this.#readRelease?.(value);
  }
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function settleWithin<T>(
  milliseconds: number,
  operation: Promise<T>
): Promise<"fulfilled" | "rejected" | "pending"> {
  return Promise.race([
    operation.then(
      () => "fulfilled" as const,
      () => "rejected" as const
    ),
    new Promise<"pending">((resolve) =>
      setTimeout(() => resolve("pending"), milliseconds)
    )
  ]);
}

function nextId(prefix: string): string {
  requestSequence += 1;
  return `${prefix}-${requestSequence}`;
}

async function createWorkspace(): Promise<string> {
  const created = await mkdtemp(join(tmpdir(), "interviewall-providers-"));
  directories.push(created);
  return created;
}

function agentCommand(kind: "codex" | "dsh" | "codebuddy") {
  return kind === "codex"
    ? { args: [codexFixture], executable: process.execPath }
    : { args: [agentFixture, "acp"], executable: process.execPath };
}

function codexCommand(logPath?: string, releasePath?: string) {
  return {
    args:
      logPath === undefined
        ? [codexFixture]
        : releasePath === undefined
          ? [codexFixture, logPath]
          : [codexFixture, logPath, releasePath],
    executable: process.execPath
  };
}

async function readProtocolLog(
  path: string
): Promise<Array<{ method?: string; params?: Record<string, unknown> }>> {
  const content = await readFile(path, "utf8");
  return content
    .split(/\r?\n/)
    .filter(Boolean)
    .map(
      (line) =>
        JSON.parse(line) as {
          method?: string;
          params?: Record<string, unknown>;
        }
    );
}

async function waitForProtocolLog(
  path: string,
  predicate: (
    entries: Array<{ method?: string; params?: Record<string, unknown> }>
  ) => boolean,
  timeoutMs = 3_000
): Promise<Array<{ method?: string; params?: Record<string, unknown> }>> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const entries = await readProtocolLog(path);
      if (predicate(entries)) {
        return entries;
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(
    `protocol condition timed out: ${lastError instanceof Error ? lastError.message : path}`
  );
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function startWorkspace(
  dataDir: string,
  options: {
    vault?: MemoryVault;
    commandResolver?: (kind: "codex" | "dsh" | "codebuddy") => Promise<unknown>;
    providerTimeoutMs?: number;
  } = {}
): Promise<LocalServer> {
  const start = startServer as unknown as (
    input: Record<string, unknown>
  ) => Promise<LocalServer>;
  const server = await start({
    commandResolver:
      options.commandResolver ?? ((kind: "codex" | "dsh" | "codebuddy") =>
        Promise.resolve(agentCommand(kind))),
    credentialVault: options.vault ?? new MemoryVault(),
    dataDir,
    port: 0,
    providerTimeoutMs: options.providerTimeoutMs
  });
  servers.add(server);
  return server;
}

function call(
  server: LocalServer,
  method: string,
  path: string,
  body?: unknown
): Promise<ProviderResponse> {
  return fetch(`${server.origin}${path}`, {
    body: body === undefined ? undefined : JSON.stringify(body),
    headers:
      body === undefined
        ? undefined
        : { "Content-Type": "application/json" },
    method
  }).then(async (response) => ({
    body: await response.text(),
    status: response.status
  }));
}

async function callJson<T>(
  server: LocalServer,
  method: string,
  path: string,
  body?: unknown
): Promise<{ status: number; data: T; raw: string }> {
  const response = await call(server, method, path, body);
  return {
    data: JSON.parse(response.body) as T,
    raw: response.body,
    status: response.status
  };
}

async function createResume(server: LocalServer): Promise<ResumeDetail> {
  const input: CreateResumeRequest = {
    markdown:
      "# 合成 SRE\n\n负责交易链路容量治理、故障处置和跨团队协作。",
    name: "合成 SRE 简历",
    requestId: nextId("resume")
  };
  const response = await callJson<ResumeDetail>(
    server,
    "POST",
    "/api/resumes",
    input
  );
  expect(response.status).toBe(201);
  return response.data;
}

async function createInterview(
  server: LocalServer,
  resumeId: string
): Promise<Interview> {
  const input: CreateInterviewRequest = {
    jd: "负责合成交易系统的稳定性、容量和故障响应。",
    requestId: nextId("interview"),
    resumeId,
    role: "高级 SRE"
  };
  const response = await callJson<Interview>(
    server,
    "POST",
    "/api/interviews",
    input
  );
  expect(response.status).toBe(201);
  return response.data;
}

async function startRound(
  server: LocalServer,
  interviewId: string,
  connectionId: string,
  model: string
): Promise<RoundDetail> {
  const input: StartRoundRequest = {
    ignoreHistory: false,
    requestId: nextId("start"),
    route: { connectionId, model }
  };
  const response = await callJson<RoundDetail>(
    server,
    "POST",
    `/api/interviews/${interviewId}/rounds`,
    input
  );
  expect(response.status).toBe(201);
  const deadline = Date.now() + 3_000;
  let detail = response.data;
  while (Date.now() < deadline) {
    if (
      detail.status === "awaiting_intro" &&
      detail.currentPrompt?.kind === "intro"
    ) {
      return detail;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    const current = await callJson<RoundDetail>(
      server,
      "GET",
      `/api/rounds/${roundIdPath(detail.id)}`
    );
    detail = current.data;
  }
  throw new Error(`generated intro timed out: ${JSON.stringify(detail)}`);
}

async function answerIntro(
  server: LocalServer,
  round: RoundDetail
): Promise<RoundDetail> {
  const input: AnswerRequest = {
    input: { mode: "text" },
    requestId: nextId("answer"),
    text: "八年合成系统 SRE 经验，主导过容量治理和故障演练。"
  };
  const response = await callJson<RoundDetail>(
    server,
    "POST",
    `/api/rounds/${round.id}/prompts/${round.currentPrompt!.id}/answer`,
    input
  );
  expect(response.status).toBe(200);
  return response.data;
}

async function saveConnection(
  server: LocalServer,
  id: string,
  input: Record<string, unknown>
): Promise<SettingsView> {
  const response = await callJson<SettingsView>(
    server,
    "PUT",
    `/api/settings/connections/${id}`,
    input
  );
  expect(response.status).toBe(200);
  return response.data;
}

async function startOpenAIUpstream(
  responder: (
    request: CapturedRequest
  ) => string | Promise<string>
): Promise<{ origin: string; requests: CapturedRequest[] }> {
  const requests: CapturedRequest[] = [];
  const upstream = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(Buffer.from(chunk));
    }
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const captured = {
      body: bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {},
      headers: request.headers
    };
    requests.push(captured);

    if (request.url === "/v1/models") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "fixture-api" }] }));
      return;
    }

    const content = await responder(captured);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(
      `data: ${JSON.stringify({
        choices: [{ delta: { content }, finish_reason: "stop" }]
      })}\n\n`
    );
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  upstreams.add(upstream);
  const address = upstream.address();
  if (address === null || typeof address === "string") {
    throw new Error("Fixture upstream did not expose a port");
  }
  return {
    origin: `http://127.0.0.1:${address.port}`,
    requests
  };
}

function responseJson(value: unknown): string {
  return JSON.stringify(value);
}

function roundIdPath(roundId: string): string {
  return encodeURIComponent(roundId);
}

function createHeldPlanUpstream(
  onStarted: () => void,
  onClosed: () => void
): Server {
  return createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(Buffer.from(chunk));
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      messages?: Array<{ content?: string }>;
    };
    const context = JSON.parse(body.messages?.[1]?.content ?? "{}") as {
      task?: string;
    };
    if (context.task === "interview_intro") {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                content: responseJson({
                  text: "请用一分钟介绍最相关的项目、职责和结果。",
                  version: 1
                })
              },
              finish_reason: "stop"
            }
          ]
        })}\n\ndata: [DONE]\n\n`
      );
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(
      `data: ${JSON.stringify({
        choices: [{ delta: { content: "partial" } }]
      })}\n\n`
    );
    response.flushHeaders();
    onStarted();
    response.once("close", onClosed);
  });
}

afterEach(async () => {
  await Promise.all([...servers].map((server) => server.close()));
  servers.clear();
  await Promise.all(
    [...upstreams].map(
      (server) =>
        new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve()))
        )
    )
  );
  upstreams.clear();
  await Promise.all(
    directories.splice(0).map((path) =>
      rm(path, { force: true, maxRetries: 3, recursive: true, retryDelay: 50 })
    )
  );
});

describe("provider settings and four routes", () => {
  it("checks API, Codex, DSH, and CodeBuddy without returning credentials", async () => {
    const apiKey = "sk-interviewall-never-return";
    const upstream = await startOpenAIUpstream(() => "API-OK");
    const vault = new MemoryVault();
    const workspace = await startWorkspace(await createWorkspace(), { vault });

    const apiSettings = await saveConnection(workspace, "api-local", {
      apiKey,
      defaultModel: "fixture-api",
      endpoint: `${upstream.origin}/v1`,
      kind: "api",
      models: ["fixture-api"],
      name: "兼容接口"
    });
    expect(apiSettings.connections[0]).toMatchObject({
      credentialStored: true,
      id: "api-local",
      kind: "api"
    });
    expect(apiSettings.defaultRoute).toEqual({
      connectionId: "api-local",
      model: "fixture-api"
    });

    for (const [kind, model] of [
      ["codex", "fixture-codex"],
      ["dsh", "fixture-agent"],
      ["codebuddy", "fixture-agent"]
    ] as const) {
      await saveConnection(workspace, `${kind}-local`, {
        defaultModel: model,
        kind,
        models: [model],
        name: `${kind} 本地连接`
      });
    }

    const publicSettings = await callJson<SettingsView>(
      workspace,
      "GET",
      "/api/settings"
    );
    expect(publicSettings.status).toBe(200);
    expect(publicSettings.data.connections).toHaveLength(4);
    expect(publicSettings.raw).not.toContain(apiKey);
    expect([...vault.values.values()].join("\n")).toContain(apiKey);

    for (const [connectionId, model] of [
      ["api-local", "fixture-api"],
      ["codex-local", "fixture-codex"],
      ["dsh-local", "fixture-agent"],
      ["codebuddy-local", "fixture-agent"]
    ]) {
      const checked = await callJson<{
        valid: boolean;
        models: Array<{ id: string }>;
        message: string;
      }>(workspace, "POST", `/api/settings/connections/${connectionId}/check`, {
        model
      });
      expect(checked.status).toBe(200);
      expect(checked.data, connectionId + checked.data.message).toMatchObject({
        valid: true,
        models: expect.arrayContaining([expect.objectContaining({ id: model })])
      });
      expect(checked.raw).not.toContain(apiKey);
    }

    expect(upstream.requests[0]?.headers.authorization).toBe(`Bearer ${apiKey}`);
  }, 15_000);

  it("reports a failed connection without exposing its key", async () => {
    const apiKey = "sk-failed-connection-secret";
    const workspace = await startWorkspace(await createWorkspace());
    await saveConnection(workspace, "broken-api", {
      apiKey,
      defaultModel: "fixture-api",
      endpoint: "http://127.0.0.1:1/v1",
      kind: "api",
      models: ["fixture-api"],
      name: "不可用接口"
    });

    const checked = await callJson<{
      message: string;
      valid: boolean;
    }>(workspace, "POST", "/api/settings/connections/broken-api/check", {
      model: "fixture-api"
    });
    expect(checked.status).toBe(200);
    expect(checked.data.valid).toBe(false);
    expect(checked.raw).not.toContain(apiKey);
  });

  it("rejects destination and kind changes before mutating a stored credential", async () => {
    const vault = new MemoryVault();
    const workspace = await startWorkspace(await createWorkspace(), { vault });
    const apiKey = "sk-destination-must-stay";
    await saveConnection(workspace, "pinned-api", {
      apiKey,
      defaultModel: "fixture-api",
      endpoint: "http://127.0.0.1:11/v1",
      kind: "api",
      models: ["fixture-api"],
      name: "固定目标"
    });

    const endpointChange = await callJson<{
      error: { code: string };
    }>(workspace, "PUT", "/api/settings/connections/pinned-api", {
      defaultModel: "fixture-api",
      endpoint: "http://127.0.0.1:12/v1",
      kind: "api",
      models: ["fixture-api"],
      name: "试图改地址"
    });
    expect(endpointChange.status).toBe(409);
    expect(endpointChange.data.error.code).toBe(
      "PROVIDER_DESTINATION_IMMUTABLE"
    );

    const kindChange = await callJson<{
      error: { code: string };
    }>(workspace, "PUT", "/api/settings/connections/pinned-api", {
      apiKey: "stale-hidden-agent-key",
      defaultModel: "fixture-codex",
      kind: "codex",
      models: ["fixture-codex"],
      name: "试图改为 Agent"
    });
    expect(kindChange.status).toBe(400);
    expect(kindChange.data.error.code).toBe("INVALID_PROVIDER_INPUT");

    const settings = await callJson<SettingsView>(
      workspace,
      "GET",
      "/api/settings"
    );
    expect(settings.data.connections[0]).toMatchObject({
      credentialStored: true,
      defaultModel: "fixture-api",
      endpoint: "http://127.0.0.1:11/v1",
      id: "pinned-api",
      kind: "api",
      name: "固定目标"
    });
    expect([...vault.values.values()].join("\n")).toContain(apiKey);
    expect([...vault.values.values()].join("\n")).not.toContain(
      "stale-hidden-agent-key"
    );
  });

  it("keeps an active round on its locked model after same-destination edits", async () => {
    const upstream = await startOpenAIUpstream((request) => {
      const task = readTask(request);
      if (task === "interview_intro") {
        return responseJson({
          text: "请用一分钟介绍最相关的项目、职责和结果。",
          version: 1
        });
      }
      if (task === "interview_plan") {
        return responseJson({
          topics: Array.from({ length: 6 }, (_, index) => ({
            id: `topic_${index + 1}`,
            objective: `目标 ${index + 1}`,
            title: `主题 ${index + 1}`
          })),
          version: 1
        });
      }
      return responseJson({
        action: "ask",
        followUpNumber: 0,
        kind: "question",
        text: "请说明不可变目标测试的结果。",
        topicId: "topic_1",
        version: 1
      });
    });
    const workspace = await startWorkspace(await createWorkspace());
    await saveConnection(workspace, "stable-api", {
      apiKey: "sk-stable-destination",
      defaultModel: "locked-model",
      endpoint: `${upstream.origin}/v1`,
      kind: "api",
      models: ["locked-model"],
      name: "原名称"
    });
    const resume = await createResume(workspace);
    const interview = await createInterview(workspace, resume.id);
    const round = await startRound(
      workspace,
      interview.id,
      "stable-api",
      "locked-model"
    );

    const updated = await saveConnection(workspace, "stable-api", {
      defaultModel: "new-default-model",
      endpoint: `${upstream.origin}/v1`,
      kind: "api",
      models: ["locked-model", "new-default-model"],
      name: "已重命名"
    });
    expect(updated.connections[0]).toMatchObject({
      credentialStored: true,
      defaultModel: "new-default-model",
      name: "已重命名"
    });

    const answered = await answerIntro(workspace, round);
    expect(answered.status).toBe("awaiting_answer");
    const completions = upstream.requests.filter(
      (request) => request.body.messages !== undefined
    );
    expect(completions).toHaveLength(3);
    expect(
      completions.every((request) => request.body.model === "locked-model")
    ).toBe(true);
  });

  it("does not recycle a deleted connection ID for another destination", async () => {
    const workspace = await startWorkspace(await createWorkspace());
    await saveConnection(workspace, "retired-api", {
      apiKey: "sk-retired-api",
      defaultModel: "fixture-api",
      endpoint: "http://127.0.0.1:11/v1",
      kind: "api",
      models: ["fixture-api"],
      name: "旧目标"
    });
    const deleted = await callJson<SettingsView>(
      workspace,
      "DELETE",
      "/api/settings/connections/retired-api"
    );
    expect(deleted.status).toBe(200);
    expect(deleted.data.connections).toEqual([]);

    const recreated = await callJson<{
      error: { code: string };
    }>(workspace, "PUT", "/api/settings/connections/retired-api", {
      apiKey: "sk-replacement",
      defaultModel: "fixture-api",
      endpoint: "http://127.0.0.1:12/v1",
      kind: "api",
      models: ["fixture-api"],
      name: "新目标"
    });
    expect(recreated.status).toBe(409);
    expect(recreated.data.error.code).toBe(
      "PROVIDER_DESTINATION_IMMUTABLE"
    );
  });
});

describe("model transport integration", () => {
  it("times out a held credential read and closes without waiting for it", async () => {
    const dataDir = await createWorkspace();
    const vault = new HeldReadVault();
    const settings = await openProviderSettings({ dataDir, vault });
    await settings.saveConnection("held-credential", {
      apiKey: "sk-held-credential",
      defaultModel: "fixture-api",
      endpoint: "http://127.0.0.1:1/v1",
      kind: "api",
      models: ["fixture-api"],
      name: "挂起凭据"
    });
    const gateway = new ProviderGateway({
      dataDir,
      settings,
      timeoutMs: 10
    });
    const input: ModelCompletionRequest = {
      conversationId: "held-credential-conversation",
      messages: [{ content: "Reply with OK", role: "user" }],
      purpose: "plan",
      requestId: "held-credential-request",
      route: { connectionId: "held-credential", model: "fixture-api" }
    };
    const started = performance.now();
    const outcome = await settleWithin(
      150,
      gateway.complete(input, new AbortController().signal)
    );
    const elapsed = performance.now() - started;
    const closed = await settleWithin(150, gateway.close());

    expect(outcome).toBe("rejected");
    expect(elapsed).toBeLessThan(150);
    expect(closed).toBe("fulfilled");
    vault.release(undefined);
  });

  it("discards a command resolution that finishes after the attempt deadline", async () => {
    const dataDir = await createWorkspace();
    const logPath = join(dataDir, "late-codex.jsonl");
    const settings = await openProviderSettings({
      dataDir,
      vault: new MemoryCredentialVault()
    });
    await settings.saveConnection("held-command", {
      defaultModel: "fixture-codex",
      kind: "codex",
      models: ["fixture-codex"],
      name: "挂起命令"
    });
    const command = deferred<{
      args: string[];
      executable: string;
    }>();
    const gateway = new ProviderGateway({
      commandResolver: () => command.promise,
      dataDir,
      settings,
      timeoutMs: 10
    });
    const outcome = await settleWithin(
      150,
      gateway.complete(
        {
          conversationId: "held-command-conversation",
          messages: [{ content: "Reply with OK", role: "user" }],
          purpose: "plan",
          requestId: "held-command-request",
          route: { connectionId: "held-command", model: "fixture-codex" }
        },
        new AbortController().signal
      )
    );

    expect(outcome).toBe("rejected");
    command.resolve(codexCommand(logPath));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await fileExists(`${logPath}.started`)).toBe(false);
    expect(await fileExists(logPath)).toBe(false);
    expect(await settleWithin(150, gateway.close())).toBe("fulfilled");
  });

  it.each(["default route", "model catalog"] as const)(
    "keeps a live SDK session when another service changes only the %s",
    async (changedSetting) => {
      const dataDir = await createWorkspace();
      const vault = new MemoryCredentialVault();
      const logPath = join(dataDir, "live-sdk.jsonl");
      const releasePath = join(dataDir, "release-first.jsonl");
      const writer = await openProviderSettings({ dataDir, vault });
      await writer.saveConnection("cached-agent", {
        defaultModel: "fixture-codex",
        kind: "codex",
        models: ["fixture-codex", "alternate"],
        name: "Synthetic Agent"
      });
      const reader = await openProviderSettings({ dataDir, vault });
      const gateway = new ProviderGateway({
        commandResolver: async () =>
          codexCommand(logPath, releasePath),
        dataDir,
        settings: reader,
        timeoutMs: 5_000
      });
      const complete = (text: string) => gateway.complete(
        {
          conversationId:
            text === "first" ? "live-first-conversation" : "live-second-conversation",
          messages: [
            {
              content: text === "first" ? "__fixture_hold__" : text,
              role: "user"
            }
          ],
          purpose: "question",
          requestId: `request-${text}`,
          route: { connectionId: "cached-agent", model: "fixture-codex" }
        },
        new AbortController().signal
      );
      const first = complete("first");
      let firstObserved = false;
      try {
        await waitForProtocolLog(
          logPath,
          (entries) => entries.some((entry) => entry.method === "turn/start")
        );
        if (changedSetting === "default route") {
          await writer.setDefaultRoute({ connectionId: "cached-agent", model: "alternate" });
        } else {
          await writer.setModels("cached-agent", ["discovered"]);
        }
        await expect(complete("second")).resolves.toBe("CODEX");
        firstObserved = true;
        await writeFile(releasePath, "release\n");
        await expect(first).resolves.toBe("CODEX");
      } finally {
        if (!firstObserved) {
          await writeFile(releasePath, "release\n").catch(() => undefined);
        }
        await gateway.close();
        await first.catch(() => undefined);
      }
    }
  );

  it("replaces a cached Agent transport after another service deletes and recreates it", async () => {
    const dataDir = await createWorkspace();
    const vault = new MemoryCredentialVault();
    const now = () => 1;
    const writer = await openProviderSettings({ dataDir, now, vault });
    const registration = {
      defaultModel: "fixture-codex",
      kind: "codex",
      name: "Synthetic Agent"
    } as const;
    await writer.saveConnection("cached-agent", registration);
    const reader = await openProviderSettings({ dataDir, now, vault });
    const logPaths: string[] = [];
    const gateway = new ProviderGateway({
      commandResolver: async () => {
        const logPath = join(dataDir, `transport-${logPaths.length + 1}.jsonl`);
        logPaths.push(logPath);
        return codexCommand(logPath);
      },
      dataDir,
      settings: reader,
      timeoutMs: 5_000
    });
    const complete = (id: string) => gateway.complete(
      {
        conversationId: id,
        messages: [{ content: "Hello", role: "user" }],
        purpose: "question",
        requestId: id,
        route: { connectionId: "cached-agent", model: "fixture-codex" }
      },
      new AbortController().signal
    );

    try {
      await expect(complete("before")).resolves.toBe("CODEX");
      await writer.deleteConnection("cached-agent");
      await writer.saveConnection("cached-agent", registration);
      await expect(complete("after")).resolves.toBe("CODEX");

      expect(logPaths.length).toBeGreaterThanOrEqual(2);
      const logs = await Promise.all(
        logPaths.map(async (path) => ({
          entries: await readProtocolLog(path).catch(() => []),
          path
        }))
      );
      const beforeLogs = logs.filter(({ entries }) =>
        entries.some(
          (entry) =>
            entry.method === "turn/start" &&
            JSON.stringify(entry.params).includes("before")
        )
      );
      const afterLogs = logs.filter(({ entries }) =>
        entries.some(
          (entry) =>
            entry.method === "turn/start" &&
            JSON.stringify(entry.params).includes("after")
        )
      );
      expect(beforeLogs).toHaveLength(1);
      expect(afterLogs).toHaveLength(1);
      expect(afterLogs[0]?.path).not.toBe(beforeLogs[0]?.path);
    } finally {
      await gateway.close();
    }
  });

  it("uses a rotated API key written by another service at the same timestamp", async () => {
    const upstream = await startOpenAIUpstream(() => "OK");
    const dataDir = await createWorkspace();
    const vault = new MemoryCredentialVault();
    const now = () => 1;
    const writer = await openProviderSettings({ dataDir, now, vault });
    const api = {
      kind: "api",
      endpoint: `${upstream.origin}/v1`,
      defaultModel: "fixture-api",
      name: "Synthetic API"
    } as const;
    await writer.saveConnection("cached-api", { ...api, apiKey: "fixture-initial-key" });
    const reader = await openProviderSettings({ dataDir, now, vault });
    const gateway = new ProviderGateway({ dataDir, settings: reader, timeoutMs: 5_000 });

    const complete = (requestId: string) => gateway.complete(
      {
        conversationId: "api-rotation",
        messages: [{ content: "Reply with OK", role: "user" }],
        purpose: "question",
        requestId,
        route: { connectionId: "cached-api", model: api.defaultModel }
      },
      new AbortController().signal
    );
    try {
      await expect(complete("before-rotation")).resolves.toBe("OK");
      await writer.saveConnection("cached-api", { ...api, apiKey: "fixture-rotated-key" });
      await expect(complete("after-rotation")).resolves.toBe("OK");
      expect(upstream.requests.map(({ headers }) => headers.authorization)).toEqual([
        "Bearer fixture-initial-key",
        "Bearer fixture-rotated-key"
      ]);
    } finally {
      await gateway.close();
    }
  });

  it("repairs malformed plan text in the same round session with a new request id", async () => {
    const dataDir = await createWorkspace();
    const logPath = join(dataDir, "codex-protocol.jsonl");
    const workspace = await startWorkspace(dataDir, {
      commandResolver: () => Promise.resolve(codexCommand(logPath))
    });
    await saveConnection(workspace, "stateful-codex", {
      defaultModel: "fixture-codex",
      kind: "codex",
      models: ["fixture-codex"],
      name: "有状态 Codex"
    });
    const resume = await createResume(workspace);
    const interview = await createInterview(workspace, resume.id);
    const round = await startRound(
      workspace,
      interview.id,
      "stateful-codex",
      "fixture-codex"
    );
    const failed = await answerIntro(workspace, round);
    expect(failed.status).toBe("needs_retry");
    expect(failed.answers).toHaveLength(1);

    const advanced = await callJson<RoundDetail>(
      workspace,
      "POST",
      `/api/rounds/${round.id}/advance`
    );
    const entries = await readProtocolLog(logPath);
    const protocolSummary = entries
      .map((entry) => entry.method ?? "unknown")
      .join(",");
    expect(advanced.status).toBe(200);
    expect(
      advanced.data.status,
      `${advanced.data.generation.lastError ?? "no generation error"} [${protocolSummary}]`
    ).toBe("awaiting_answer");
    expect(advanced.data.currentPrompt?.text).toContain("容量治理");
    expect(advanced.data.answers).toHaveLength(1);

    const methods = entries.map((entry) => entry.method);
    expect(methods.filter((method) => method === "thread/start")).toHaveLength(1);
    expect(methods.filter((method) => method === "thread/resume")).toHaveLength(3);
    const planTurns = entries.filter(
      (entry) =>
        entry.method === "turn/start" &&
        JSON.stringify(entry.params).includes("interview_plan")
    );
    expect(planTurns).toHaveLength(2);
    expect(planTurns.map((entry) => entry.params?.clientUserMessageId)).toEqual([
      expect.any(String),
      expect.any(String)
    ]);
    expect(planTurns[0]?.params?.clientUserMessageId).not.toBe(
      planTurns[1]?.params?.clientUserMessageId
    );
    expect(JSON.stringify(planTurns[1]?.params)).toContain(
      "八年合成系统 SRE 经验"
    );
  });

  it("uses conversationId as the SDK session identity and isolates report from resume", async () => {
    const dataDir = await createWorkspace();
    const logPath = join(dataDir, "codex-stages.jsonl");
    const settings = await openProviderSettings({
      dataDir,
      vault: new MemoryCredentialVault()
    });
    await settings.saveConnection("stage-codex", {
      defaultModel: "fixture-codex",
      kind: "codex",
      models: ["fixture-codex"],
      name: "阶段隔离 Codex"
    });
    const gateway = new ProviderGateway({
      commandResolver: () => Promise.resolve(codexCommand(logPath)),
      dataDir,
      settings,
      timeoutMs: 5_000
    });
    const signal = new AbortController().signal;
    const report = await gateway.complete(
      {
        conversationId: "durable-report-conversation",
        messages: [{ content: "provider_stage_report", role: "user" }],
        purpose: "report",
        requestId: "durable-report-job",
        route: { connectionId: "stage-codex", model: "fixture-codex" }
      },
      signal
    );
    const resume = await gateway.complete(
      {
        conversationId: "durable-resume-conversation",
        messages: [{ content: "provider_stage_resume", role: "user" }],
        purpose: "resume",
        requestId: "durable-resume-job",
        route: { connectionId: "stage-codex", model: "fixture-codex" }
      },
      signal
    );
    const reportFollowUp = await gateway.complete(
      {
        conversationId: "durable-report-conversation",
        messages: [{ content: "provider_stage_report", role: "user" }],
        purpose: "report",
        requestId: "durable-report-follow-up",
        route: { connectionId: "stage-codex", model: "fixture-codex" }
      },
      signal
    );

    expect(report).toBe("REPORT");
    expect(resume).toBe("RESUME");
    expect(reportFollowUp).toBe("REPORT");
    const entries = await readProtocolLog(logPath);
    const methods = entries.map((entry) => entry.method);
    expect(methods.filter((method) => method === "thread/start")).toHaveLength(2);
    expect(methods.filter((method) => method === "thread/resume")).toHaveLength(1);
    const started = entries.filter((entry) => entry.method === "thread/started");
    const resumed = entries.find((entry) => entry.method === "thread/resume");
    expect(resumed?.params?.threadId).toBe(started[0]?.params?.threadId);
    expect(resumed?.params?.threadId).not.toBe(started[1]?.params?.threadId);
    await gateway.close();
  });

  it("retries invalid JSON with a new transport attempt, then switches route from saved answers", async () => {
    let planCalls = 0;
    let questionCalls = 0;
    const firstUpstream = await startOpenAIUpstream((request) => {
      const task = readTask(request);
      if (task === "interview_intro") {
        return responseJson({
          text: "请用一分钟介绍最相关的项目、职责和结果。",
          version: 1
        });
      }
      if (task === "interview_plan") {
        planCalls += 1;
        return planCalls === 1
          ? "not-json"
          : responseJson({
              topics: Array.from({ length: 6 }, (_, index) => ({
                id: `topic_${index + 1}`,
                objective: `说明合成主题 ${index + 1} 的取舍与结果`,
                title: `合成主题 ${index + 1}`
              })),
              version: 1
            });
      }
      if (task === "interview_question") {
        questionCalls += 1;
        return questionCalls === 1 ? "still-not-json" : "unexpected";
      }
      return "unexpected";
    });
    const secondUpstream = await startOpenAIUpstream((request) => {
      expect(readTask(request)).toBe("interview_question");
      const context = request.body.messages?.[1] as
        | { content?: string }
        | undefined;
      const material = JSON.parse(context?.content ?? "{}") as {
        answers?: Array<{ text?: string }>;
        plan?: Array<{ id?: string }>;
      };
      expect(material.answers?.map((answer) => answer.text)).toContain(
        "八年合成系统 SRE 经验，主导过容量治理和故障演练。"
      );
      expect(material.plan).toHaveLength(6);
      return responseJson({
        action: "ask",
        followUpNumber: 0,
        kind: "question",
        text: "请讲一次你主导的容量治理，最初的约束是什么？",
        topicId: "topic_1",
        version: 1
      });
    });
    const workspace = await startWorkspace(await createWorkspace());

    await saveConnection(workspace, "first-api", {
      apiKey: "sk-first-route",
      defaultModel: "fixture-api",
      endpoint: `${firstUpstream.origin}/v1`,
      kind: "api",
      models: ["fixture-api"],
      name: "第一条路由"
    });
    await saveConnection(workspace, "second-api", {
      apiKey: "sk-second-route",
      defaultModel: "fixture-api",
      endpoint: `${secondUpstream.origin}/v1`,
      kind: "api",
      models: ["fixture-api"],
      name: "第二条路由"
    });

    const resume = await createResume(workspace);
    const interview = await createInterview(workspace, resume.id);
    const round = await startRound(
      workspace,
      interview.id,
      "first-api",
      "fixture-api"
    );
    const failedPlan = await answerIntro(workspace, round);
    expect(failedPlan.status).toBe("needs_retry");
    expect(failedPlan.answers).toHaveLength(1);
    expect(planCalls).toBe(1);

    const advanced = await callJson<RoundDetail>(
      workspace,
      "POST",
      `/api/rounds/${round.id}/advance`
    );
    expect(advanced.status).toBe(200);
    expect(advanced.data.status).toBe("needs_retry");
    expect(planCalls).toBe(2);
    expect(questionCalls).toBe(1);
    expect(advanced.data.answers).toHaveLength(1);

    const switchRequest = {
      requestId: "switch-after-question-failure",
      route: { connectionId: "second-api", model: "fixture-api" }
    };
    const switched = await callJson<RoundDetail>(
      workspace,
      "POST",
      `/api/rounds/${round.id}/route`,
      switchRequest
    );
    expect(switched.status).toBe(200);
    expect(switched.data.route).toEqual(switchRequest.route);
    expect(switched.data.conversationId).not.toBe(round.conversationId);
    expect(switched.data.routeHistory).toEqual([
      {
        changedAt: expect.any(Number),
        fromRoute: { connectionId: "first-api", model: "fixture-api" },
        toRoute: switched.data.route
      }
    ]);

    const replay = await callJson<RoundDetail>(
      workspace,
      "POST",
      `/api/rounds/${round.id}/route`,
      switchRequest
    );
    expect(replay.status).toBe(200);
    expect(replay.data.updatedAt).toBe(switched.data.updatedAt);

    const recovered = await callJson<RoundDetail>(
      workspace,
      "POST",
      `/api/rounds/${round.id}/advance`
    );
    expect(recovered.status).toBe(200);
    expect(recovered.data.status).toBe("awaiting_answer");
    expect(recovered.data.currentPrompt?.text).toContain("容量治理");
    expect(recovered.data.answers.map((answer) => answer.text)).toEqual([
      "八年合成系统 SRE 经验，主导过容量治理和故障演练。"
    ]);

    const refreshed = await callJson<RoundDetail>(
      workspace,
      "GET",
      `/api/rounds/${round.id}`
    );
    expect(refreshed.data.route.connectionId).toBe("second-api");
    expect(refreshed.data.currentPrompt?.id).toBe(
      recovered.data.currentPrompt?.id
    );
    expect(firstUpstream.requests).toHaveLength(4);
    expect(secondUpstream.requests).toHaveLength(1);
  });

  it("resumes after restart with only new interview evidence and deletes the SDK history", async () => {
    const dataDir = await createWorkspace();
    const logPath = join(dataDir, "ongoing.jsonl");
    const settings = await openProviderSettings({ dataDir, vault: new MemoryCredentialVault() });
    await settings.saveConnection("ongoing", {
      defaultModel: "fixture-codex", kind: "codex", models: ["fixture-codex"], name: "Codex"
    });
    const open = () => new ProviderGateway({
      commandResolver: async () => codexCommand(logPath), dataDir, settings
    });
    const send = (gateway: ProviderGateway, answers: string[]) => gateway.complete({
      conversationId: "ongoing-round", requestId: "turn-" + answers.length,
      route: { connectionId: "ongoing", model: "fixture-codex" },
      purpose: "question",
      messages: [{ role: "user", content: JSON.stringify({
        task: "interview_question", currentTopicId: "topic_1", resume: "LOCKED_RESUME",
        plan: [{ id: "topic_1" }], prompts: [], answers: answers.map(text => ({ text }))
      }) }]
    }, new AbortController().signal);
    const first = open();
    try {
      await send(first, ["ORIGINAL_ANSWER"]);
    } finally {
      await first.close();
    }
    const second = open();
    try {
      await send(second, ["ORIGINAL_ANSWER", "NEW_EVIDENCE"]);
      const turns = (await readProtocolLog(logPath)).filter(row => row.method === "turn/start");
      expect(turns).toHaveLength(2);
      expect(JSON.stringify(turns[1])).toContain("NEW_EVIDENCE");
      expect(JSON.stringify(turns[1])).not.toContain("ORIGINAL_ANSWER");
      expect(JSON.stringify(turns[1])).not.toContain("LOCKED_RESUME");
      await second.complete({
        conversationId: "ongoing-round", requestId: "polish-unique",
        route: {connectionId: "ongoing", model: "fixture-codex"},
        purpose: "polish",
        messages: [{role: "user", content: JSON.stringify({
          task: "refine_answer", answerId: "specific_turn", answerText: "ORIGINAL_ANSWER"
        })}]
      }, new AbortController().signal);
      const polishTurn = (await readProtocolLog(logPath)).filter(row => row.method === "turn/start").at(-1);
      expect(polishTurn?.params?.threadId).toBe(turns[1]?.params?.threadId);
      expect(JSON.stringify(polishTurn)).toContain("specific_turn");
      expect(JSON.stringify(polishTurn)).toContain("ORIGINAL_ANSWER");
      await second.deleteSession("ongoing-round");
      await expect(send(second, ["STALE_JOB"])).rejects.toThrow("MODEL_SESSION_DELETED");
    } finally {
      await second.close();
    }
  });

  it("keeps one SDK session context across a connection switch", async () => {
    const dataDir = await createWorkspace();
    const codexLog = join(dataDir, "switch-codex.jsonl");
    const acpLog = join(dataDir, "switch-acp.jsonl");
    const modelFile = join(dataDir, "switch-models.json");
    await writeFile(
      modelFile,
      JSON.stringify({
        currentModelId: "fixture-agent",
        models: ["fixture-agent"]
      })
    );
    const settings = await openProviderSettings({
      dataDir,
      vault: new MemoryCredentialVault()
    });
    await settings.saveConnection("source-codex", {
      defaultModel: "fixture-codex",
      kind: "codex",
      models: ["fixture-codex"],
      name: "源 Codex"
    });
    await settings.saveConnection("target-acp", {
      defaultModel: "fixture-agent",
      kind: "dsh",
      models: ["fixture-agent"],
      name: "目标 ACP"
    });
    const gateway = new ProviderGateway({
      commandResolver: async (kind) =>
        kind === "codex"
          ? codexCommand(codexLog)
          : {
              args: [agentFixture, "acp", modelFile, acpLog],
              executable: process.execPath
            },
      dataDir,
      settings,
      timeoutMs: 5_000
    });
    const signal = new AbortController().signal;

    try {
      await expect(
        gateway.complete(
          {
            conversationId: "shared-round-session",
            messages: [{ content: "remember ORCHID", role: "user" }],
            purpose: "question",
            requestId: "switch-context-1",
            route: {
              connectionId: "source-codex",
              model: "fixture-codex"
            }
          },
          signal
        )
      ).resolves.toBe("CODEX");
      await expect(
        gateway.complete(
          {
            conversationId: "shared-round-session",
            messages: [{ content: "provider_context_probe", role: "user" }],
            purpose: "question",
            requestId: "switch-context-2",
            route: {
              connectionId: "target-acp",
              model: "fixture-agent"
            }
          },
          signal
        )
      ).resolves.toBe("CONTEXT:ORCHID");

      const acpEntries = await readProtocolLog(acpLog);
      const prompts = acpEntries.filter((entry) => entry.method === "session/prompt");
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toMatchObject({ text: expect.stringContaining("ORCHID") });
    } finally {
      await gateway.close();
    }
  });

  it("extends interactive and report deadlines together without shortening reports", async () => {
    const { modelDeadlines } = await import("../apps/service/src/model-deadlines.js");
    expect(modelDeadlines(undefined)).toMatchObject({ interactive: 120_000, report: 300_000 });
    expect(modelDeadlines("180")).toMatchObject({ interactive: 180_000, report: 300_000 });
    expect(modelDeadlines("600")).toEqual({
      interactive: 600_000, report: 600_000, agent: 615_000,
      generationLease: 630_000, reportLease: 630_000
    });
    for (const invalid of ["45", "120.5", "oops", "1801"]) {
      expect(() => modelDeadlines(invalid)).toThrow(/INTERVIEWALL_MODEL_TIMEOUT_SECONDS/);
    }
  });

  it.each(["report", "polish", "practice", "question", "resume"] as const)("uses the correct CodeBuddy deadline for %s", async purpose => {
    const dataDir = await createWorkspace();
    const settings = await openProviderSettings({ dataDir, vault: new MemoryCredentialVault() });
    await settings.saveConnection("slow-report", {
      defaultModel: "fixture-agent", kind: "codebuddy", models: ["fixture-agent"], name: "CodeBuddy"
    });
    const gateway = new ProviderGateway({
      commandResolver: async kind => agentCommand(kind), dataDir, settings
    });
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      timers.mockClear();
      await gateway.complete({
        conversationId: "deadline-" + purpose, purpose,
        messages: [{role: "user", content: "synthetic"}],
        requestId: purpose + ":1", route: {connectionId: "slow-report", model: "fixture-agent"}
      }, new AbortController().signal);
      const delays = timers.mock.calls.map(call => call[1]);
      expect(delays).toContain(["question", "resume"].includes(purpose) ? 120_000 : 300_000);
      if (!["question", "resume"].includes(purpose)) {
        expect(delays).toContain(315_000);
        expect(delays).not.toContain(90_000);
        expect(delays).not.toContain(120_000);
      }
    } finally {
      timers.mockRestore();
      await gateway.close();
    }
  });

  it("identifies an interrupted report command without exposing its content", async () => {
    const dataDir = await createWorkspace();
    const settings = await openProviderSettings({ dataDir, vault: new MemoryCredentialVault() });
    await settings.saveConnection("report-agent", {
      defaultModel: "fixture-agent", kind: "codebuddy",
      models: ["fixture-agent"], name: "CodeBuddy"
    });
    const gateway = new ProviderGateway({
      commandResolver: async (kind) => agentCommand(kind), dataDir, settings, timeoutMs: 5000
    });
    try {
      const issue = await gateway.complete({
        conversationId: "report_conversation_fixture", purpose: "report",
        messages: [{role: "user", content: "__fixture_report_tool__"}],
        requestId: "report:1", route: {connectionId: "report-agent", model: "fixture-agent"}
      }, new AbortController().signal).catch(describeFailure);
      expect(issue).toMatchObject({errorCode: "REPORT_TOOL_INTERRUPTED"});
      expect(JSON.stringify(issue)).not.toContain("private");
    } finally {
      await gateway.close();
    }
  });

  it("denies protocol permission requests by default", async () => {
    const dataDir = await createWorkspace();
    const logPath = join(dataDir, "permission-codex.jsonl");
    const settings = await openProviderSettings({
      dataDir,
      vault: new MemoryCredentialVault()
    });
    await settings.saveConnection("permission-codex", {
      defaultModel: "fixture-codex",
      kind: "codex",
      models: ["fixture-codex"],
      name: "权限测试 Codex"
    });
    const gateway = new ProviderGateway({
      commandResolver: async () => codexCommand(logPath),
      dataDir,
      settings,
      timeoutMs: 5_000
    });

    try {
      await expect(
        gateway.complete(
          {
            conversationId: "permission-conversation",
            messages: [{ content: "__fixture_permission__", role: "user" }],
            purpose: "question",
            requestId: "permission-request",
            route: {
              connectionId: "permission-codex",
              model: "fixture-codex"
            }
          },
          new AbortController().signal
        )
      ).resolves.toBe("PERMISSION_DENIED");
      const response = (await readProtocolLog(logPath)).find(
        (entry) => entry.method === "server/response"
      );
      expect(response?.params?.result).toEqual({ decision: "decline" });
    } finally {
      await gateway.close();
    }
  });

  it.each(["timeout", "cancel"] as const)(
    "propagates AgentPassage %s to a held protocol turn",
    async (mode) => {
      const dataDir = await createWorkspace();
      const logPath = join(dataDir, `${mode}-codex.jsonl`);
      const settings = await openProviderSettings({
        dataDir,
        vault: new MemoryCredentialVault()
      });
      await settings.saveConnection("held-agent", {
        defaultModel: "fixture-codex",
        kind: "codex",
        models: ["fixture-codex"],
        name: "挂起协议"
      });
      const gateway = new ProviderGateway({
        commandResolver: async () => codexCommand(logPath),
        dataDir,
        settings,
        timeoutMs: mode === "timeout" ? 120 : 5_000
      });
      const controller = new AbortController();
      try {
        const pending = gateway.complete(
          {
            conversationId: `held-${mode}`,
            messages: [{ content: "__fixture_hold__", role: "user" }],
            purpose: "question",
            requestId: `held-${mode}`,
            route: {
              connectionId: "held-agent",
              model: "fixture-codex"
            }
          },
          controller.signal
        );
        if (mode === "cancel") {
          await waitForProtocolLog(logPath, (entries) =>
            entries.some((entry) => entry.method === "turn/start")
          );
          controller.abort(new Error("synthetic cancellation"));
        }
        await expect(pending).rejects.toThrow(
          mode === "timeout" ? "MODEL_TIMEOUT" : "MODEL_CANCELLED"
        );
      } finally {
        controller.abort();
        await gateway.close();
      }
    }
  );

  it("does not leak cached SDK history into stateless API calls", async () => {
    const upstream = await startOpenAIUpstream((request) => {
      const task = readTask(request);
      if (task === "interview_intro") {
        return responseJson({
          text: "请用一分钟介绍最相关的项目、职责和结果。",
          version: 1
        });
      }
      if (task === "interview_plan") {
        return responseJson({
          topics: Array.from({ length: 6 }, (_, index) => ({
            id: `topic_${index + 1}`,
            objective: `目标 ${index + 1}`,
            title: `主题 ${index + 1}`
          })),
          version: 1
        });
      }
      return responseJson({
        action: "ask",
        followUpNumber: 0,
        kind: "question",
        text: "请说明第一题的验证结果。",
        topicId: "topic_1",
        version: 1
      });
    });
    const workspace = await startWorkspace(await createWorkspace());
    await saveConnection(workspace, "history-api", {
      apiKey: "sk-history-route",
      defaultModel: "fixture-api",
      endpoint: `${upstream.origin}/v1`,
      kind: "api",
      models: ["fixture-api"],
      name: "历史可见性"
    });
    const resume = await createResume(workspace);
    const interview = await createInterview(workspace, resume.id);
    const round = await startRound(
      workspace,
      interview.id,
      "history-api",
      "fixture-api"
    );
    const generated = await answerIntro(workspace, round);
    expect(generated.status).toBe("awaiting_answer");

    const completionBodies = upstream.requests.filter(
      (request) => request.body.model === "fixture-api"
    );
    expect(completionBodies).toHaveLength(3);
    for (const request of completionBodies) {
      expect(request.body.messages).toHaveLength(2);
      expect(
        request.body.messages.map((message: { role: string }) => message.role)
      ).toEqual(["system", "user"]);
    }
  });

  it("propagates round cancellation through the installed model package", async () => {
    let signalStarted: (() => void) | undefined;
    let signalClosed: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    const closed = new Promise<void>((resolve) => {
      signalClosed = resolve;
    });
    const upstream = createHeldPlanUpstream(
      () => signalStarted?.(),
      () => signalClosed?.()
    );
    await new Promise<void>((resolve) =>
      upstream.listen(0, "127.0.0.1", resolve)
    );
    upstreams.add(upstream);
    const address = upstream.address();
    if (address === null || typeof address === "string") {
      throw new Error("Cancellation fixture did not expose a port");
    }

    const workspace = await startWorkspace(await createWorkspace(), {
      providerTimeoutMs: 10_000
    });
    await saveConnection(workspace, "cancel-api", {
      apiKey: "sk-cancel-route",
      defaultModel: "fixture-api",
      endpoint: `http://127.0.0.1:${address.port}/v1`,
      kind: "api",
      models: ["fixture-api"],
      name: "取消测试"
    });
    const resume = await createResume(workspace);
    const interview = await createInterview(workspace, resume.id);
    const round = await startRound(
      workspace,
      interview.id,
      "cancel-api",
      "fixture-api"
    );
    const pendingAnswer = answerIntro(workspace, round);
    await started;

    const finished = await callJson<RoundDetail>(
      workspace,
      "POST",
      `/api/rounds/${round.id}/finish`,
      { requestId: nextId("finish-during-provider") }
    );
    expect(finished.status).toBe(200);
    await expect(pendingAnswer).resolves.toMatchObject({ status: "ended" });
    await Promise.race([
      closed,
      new Promise<never>((_resolve, reject) =>
        setTimeout(
          () => reject(new Error("upstream request was not cancelled")),
          2_000
        )
      )
    ]);
  }, 15_000);
});

describe("round route changes", () => {
  it("rejects a route switch while a paused round still has a live model claim", async () => {
    let signalStarted: (() => void) | undefined;
    let signalClosed: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    const closed = new Promise<void>((resolve) => {
      signalClosed = resolve;
    });
    const upstream = createHeldPlanUpstream(
      () => signalStarted?.(),
      () => signalClosed?.()
    );
    await new Promise<void>((resolve) =>
      upstream.listen(0, "127.0.0.1", resolve)
    );
    upstreams.add(upstream);
    const address = upstream.address();
    if (address === null || typeof address === "string") {
      throw new Error("Paused claim fixture did not expose a port");
    }

    const workspace = await startWorkspace(await createWorkspace(), {
      providerTimeoutMs: 2_000
    });
    await saveConnection(workspace, "live-route", {
      apiKey: "sk-live-route",
      defaultModel: "fixture-api",
      endpoint: `http://127.0.0.1:${address.port}/v1`,
      kind: "api",
      models: ["fixture-api"],
      name: "在途路由"
    });
    await saveConnection(workspace, "replacement-route", {
      defaultModel: "fixture-api",
      endpoint: "http://127.0.0.1:1/v1",
      kind: "api",
      models: ["fixture-api"],
      name: "替换路由"
    });
    const resume = await createResume(workspace);
    const interview = await createInterview(workspace, resume.id);
    const round = await startRound(
      workspace,
      interview.id,
      "live-route",
      "fixture-api"
    );
    const pendingAnswer = answerIntro(workspace, round);
    await started;

    const paused = await callJson<RoundDetail>(
      workspace,
      "POST",
      `/api/rounds/${round.id}/pause`,
      {
        requestId: nextId("pause-live-route")
      } satisfies RoundControlRequest
    );
    expect(paused.status).toBe(200);
    expect(paused.data.status).toBe("paused");

    const switched = await callJson<{
      error: { code: string };
    }>(workspace, "POST", `/api/rounds/${round.id}/route`, {
      requestId: nextId("switch-live-route"),
      route: { connectionId: "replacement-route", model: "fixture-api" }
    });
    expect(switched.status).toBe(409);
    expect(switched.data.error.code).toBe("ROUND_STATE_CONFLICT");

    const current = await callJson<RoundDetail>(
      workspace,
      "GET",
      `/api/rounds/${round.id}`
    );
    expect(current.data.route).toEqual({
      connectionId: "live-route",
      model: "fixture-api"
    });
    expect(current.data.routeHistory).toEqual([]);
    expect(current.data.generation.status).toBe("in_flight");

    const finished = await callJson<RoundDetail>(
      workspace,
      "POST",
      `/api/rounds/${round.id}/finish`,
      { requestId: nextId("finish-live-route") }
    );
    expect(finished.status).toBe(200);
    await expect(pendingAnswer).resolves.toMatchObject({ status: "ended" });
    await closed;
  }, 15_000);

  async function openingEndpoint() {
    const upstream = await startOpenAIUpstream(request =>
      readTask(request) === "interview_intro"
        ? responseJson({ version: 1, text: "请简单介绍一下你的工作经历。" })
        : responseJson({})
    );
    return upstream.origin + "/v1";
  }

  it("returns an empty route history when replaying a legacy Task 3 receipt", async () => {
    const dataDir = await createWorkspace();
    const workspace = await startWorkspace(dataDir);
    await saveConnection(workspace, "legacy-api", {
      defaultModel: "fixture-api",
      endpoint: await openingEndpoint(),
      kind: "api",
      models: ["fixture-api"],
      name: "旧版回执"
    });
    const resume = await createResume(workspace);
    const interview = await createInterview(workspace, resume.id);
    const round = await startRound(
      workspace,
      interview.id,
      "legacy-api",
      "fixture-api"
    );
    const answer: AnswerRequest = {
      input: { mode: "text" },
      requestId: "legacy-task-3-answer",
      text: "八年合成系统 SRE 经验。"
    };
    const first = await callJson<RoundDetail>(
      workspace,
      "POST",
      `/api/rounds/${round.id}/prompts/${round.currentPrompt!.id}/answer`,
      answer
    );
    expect(first.status).toBe(200);
    expect(first.data.routeHistory).toEqual([]);

    const database = await openLocalDatabase({
      workspace: await resolveWorkspaceIdentity(dataDir)
    });
    try {
      const receipt = database.connection
        .prepare(`
          SELECT result_json
          FROM request_receipts
          WHERE operation = 'answer_prompt' AND request_id = ?
        `)
        .get(answer.requestId) as { result_json: string } | undefined;
      expect(receipt).toBeTruthy();
      const legacyResult = JSON.parse(receipt!.result_json) as Record<
        string,
        unknown
      >;
      delete legacyResult.routeHistory;
      database.connection
        .prepare(`
          UPDATE request_receipts
          SET result_json = ?
          WHERE operation = 'answer_prompt' AND request_id = ?
        `)
        .run(JSON.stringify(legacyResult), answer.requestId);
    } finally {
      database.close();
    }

    const replay = await callJson<RoundDetail>(
      workspace,
      "POST",
      `/api/rounds/${round.id}/prompts/${round.currentPrompt!.id}/answer`,
      answer
    );
    expect(replay.status).toBe(200);
    expect(replay.data.routeHistory).toEqual([]);
  });

  it("rejects a route change after the round ends", async () => {
    const workspace = await startWorkspace(await createWorkspace());
    await saveConnection(workspace, "api-only", {
      defaultModel: "fixture-api",
      kind: "api",
      models: ["fixture-api"],
      name: "仅测试路由",
      endpoint: await openingEndpoint()
    });
    const resume = await createResume(workspace);
    const interview = await createInterview(workspace, resume.id);
    const round = await startRound(
      workspace,
      interview.id,
      "api-only",
      "fixture-api"
    );
    const ended = await callJson<RoundDetail>(
      workspace,
      "POST",
      `/api/rounds/${round.id}/finish`,
      { requestId: nextId("finish") } satisfies RoundControlRequest
    );
    expect(ended.status).toBe(200);

    const switched = await callJson<{
      error: { code: string };
    }>(workspace, "POST", `/api/rounds/${round.id}/route`, {
      requestId: nextId("late-switch"),
      route: { connectionId: "api-only", model: "fixture-api" }
    });
    expect(switched.status).toBe(409);
    expect(switched.data.error.code).toBe("ROUND_ENDED");
  });
});

function readTask(request: CapturedRequest): string | undefined {
  const user = request.body.messages?.[1] as { content?: string } | undefined;
  if (!user?.content) {
    return undefined;
  }
  return (JSON.parse(user.content) as { task?: string }).task;
}
