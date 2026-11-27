import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import {
  createServer,
  type RequestListener,
  type Server
} from "node:http";
import {
  access,
  mkdtemp,
  readFile,
  rm,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  attachOrStartService,
  DESKTOP_WEB_PREFERENCES,
  isAllowedMediaPermission,
  isSameLocalOrigin,
  type ServiceEntrypoint
} from "../apps/desktop/src/lifecycle.js";
import { ProviderSettingsService } from "../apps/service/src/providers.js";
import { startServer, type LocalServer } from "../apps/service/src/server.js";
import { resolveWorkspaceIdentity } from "../apps/service/src/workspace.js";

const temporaryDirectories: string[] = [];
const servers = new Set<Server | LocalServer>();

async function createTemporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

async function startHttpServer(
  handler: RequestListener
): Promise<{ origin: string; server: Server }> {
  const server = createServer(handler);
  servers.add(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Synthetic server did not expose a TCP address");
  }
  return {
    origin: `http://127.0.0.1:${address.port}`,
    server
  };
}

async function startInterviewAllService(): Promise<{
  server: LocalServer;
  workspaceId: string;
}> {
  const dataDir = await createTemporaryDirectory("interviewall-desktop-unit-");
  const server = await startServer({ dataDir, port: 0 });
  servers.add(server);
  const workspace = await resolveWorkspaceIdentity(dataDir);
  return { server, workspaceId: workspace.id };
}

async function reserveLoopbackPort(): Promise<number> {
  const { origin, server } = await startHttpServer((_request, response) => {
    response.end("unused");
  });
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
  servers.delete(server);
  return Number(new URL(origin).port);
}

async function createSyntheticOwnedService(
  behavior: "ready" | "delayed-ready" | "exit" | "lose-bind" | "exit-after-launch",
  workspaceId = `ws_${"a".repeat(32)}`
): Promise<{
  entrypoint: ServiceEntrypoint;
  launchMarker: string;
  shutdownMarker: string;
  bindMarker: string;
  lossMarker: string;
  workspaceId: string;
}> {
  const directory = await createTemporaryDirectory(
    `interviewall-desktop-child-${behavior}-`
  );
  const scriptPath = join(directory, "service.mjs");
  const launchMarker = join(directory, "launched.txt");
  const shutdownMarker = join(directory, "shutdown.txt");
  const bindMarker = join(directory, "bind.txt");
  const lossMarker = join(directory, "lost.txt");
  await writeFile(
    scriptPath,
    `
import { createServer } from "node:http";
import { access, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

const behavior = ${JSON.stringify(behavior)};
const origin = "http://127.0.0.1:" + process.env.INTERVIEWALL_PORT;

if (behavior === "exit") {
  console.error("synthetic owned service refused to start");
  process.exit(7);
}

await writeFile(${JSON.stringify(launchMarker)}, "launched", "utf8");
if (behavior === "lose-bind" || behavior === "exit-after-launch") {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    try {
      await access(${JSON.stringify(bindMarker)});
      break;
    } catch {
      await delay(10);
    }
  }
  await delay(1100);
  if (behavior === "exit-after-launch") {
    console.error("synthetic child failed for a reason unrelated to binding");
    process.exit(7);
  }
}

const server = createServer((request, response) => {
  if (request.url === "/api/health") {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({
      app: "interviewall",
      protocolVersion: 1,
      workspaceId: ${JSON.stringify(workspaceId)}
    }));
    return;
  }
  response.writeHead(404);
  response.end();
});

server.once("error", async (error) => {
  console.error(error.message);
  process.exitCode = 9;
  if (error.code === "EADDRINUSE" && process.connected) {
    await writeFile(${JSON.stringify(lossMarker)}, "lost", "utf8");
    process.send({ origin, type: "interviewall-service-bind-lost" }, () => {
      process.disconnect();
    });
  }
});
server.once("listening", async () => {
  if (behavior === "delayed-ready") {
    await delay(2000);
  }
  if (process.send) {
    process.send({
      origin,
      type: "interviewall-service-ready",
      workspaceId: ${JSON.stringify(workspaceId)}
    });
  }
});
server.listen(Number(process.env.INTERVIEWALL_PORT), "127.0.0.1");

let stopping = false;
async function stop() {
  if (stopping) {
    return;
  }
  stopping = true;
  await new Promise((resolve) => server.close(resolve));
  await writeFile(${JSON.stringify(shutdownMarker)}, "closed", "utf8");
  process.exit(0);
}

process.on("message", (message) => {
  if (message?.type === "shutdown") {
    void stop();
  }
});
`,
    "utf8"
  );

  return {
    entrypoint: {
      command: process.execPath,
      args: [scriptPath]
    },
    bindMarker,
    lossMarker,
    launchMarker,
    shutdownMarker,
    workspaceId
  };
}

afterEach(async () => {
  await Promise.all(
    [...servers].map(async (server) => {
      if ("closeAllConnections" in server) {
        await new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        });
        return;
      }
      await server.close();
    })
  );
  servers.clear();
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true }))
  );
});

describe("desktop service lifecycle", () => {
  it("reuses a matching service and leaves an independently launched service running", async () => {
    const existing = await startInterviewAllService();
    const handle = await attachOrStartService({
      origin: existing.server.origin,
      serviceEntrypoint: {
        command: "must-not-start"
      },
      workspaceId: existing.workspaceId
    });

    expect(handle.owned).toBe(false);
    expect(handle.origin).toBe(existing.server.origin);
    await handle.close();

    const health = await fetch(`${existing.server.origin}/api/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({
      app: "interviewall",
      protocolVersion: 1,
      workspaceId: existing.workspaceId
    });
  });

  it("diagnoses another application already occupying the configured origin", async () => {
    const occupied = await startHttpServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ app: "some-other-app" }));
    });

    await expect(
      attachOrStartService({
        origin: occupied.origin,
        serviceEntrypoint: {
          command: "must-not-start"
        },
        workspaceId: `ws_${"b".repeat(32)}`
      })
    ).rejects.toMatchObject({
      code: "SERVICE_IDENTITY_MISMATCH",
      message: expect.stringContaining(occupied.origin)
    });
  });

  it("diagnoses an InterviewAll service bound to another workspace", async () => {
    const existing = await startInterviewAllService();

    await expect(
      attachOrStartService({
        origin: existing.server.origin,
        serviceEntrypoint: {
          command: "must-not-start"
        },
        workspaceId: `ws_${"c".repeat(32)}`
      })
    ).rejects.toMatchObject({
      code: "WORKSPACE_MISMATCH",
      message: expect.stringContaining(existing.workspaceId)
    });
  });

  it("starts an app-owned child and stops only that child on close", async () => {
    const port = await reserveLoopbackPort();
    const synthetic = await createSyntheticOwnedService("ready");
    const origin = `http://127.0.0.1:${port}`;

    const handle = await attachOrStartService({
      origin,
      serviceEntrypoint: synthetic.entrypoint,
      startupTimeoutMs: 5_000,
      workspaceId: synthetic.workspaceId
    });

    expect(handle.owned).toBe(true);
    expect((await fetch(`${origin}/api/health`)).status).toBe(200);
    await handle.close();
    expect(await readFile(synthetic.shutdownMarker, "utf8")).toBe("closed");
    await expect(fetch(`${origin}/api/health`)).rejects.toThrow();
  });

  it("keeps a healthy child owned when its IPC ready message takes two seconds", async () => {
    const port = await reserveLoopbackPort();
    const synthetic = await createSyntheticOwnedService("delayed-ready");
    const handle = await attachOrStartService({
      origin: `http://127.0.0.1:${port}`,
      serviceEntrypoint: synthetic.entrypoint,
      startupTimeoutMs: 5_000,
      shutdownTimeoutMs: 500,
      workspaceId: synthetic.workspaceId
    });

    try {
      expect(handle.owned).toBe(true);
      expect((await fetch(`${handle.origin}/api/health`)).status).toBe(200);
    } finally {
      await handle.close();
    }
    expect(await readFile(synthetic.shutdownMarker, "utf8")).toBe("closed");
  });

  it("surfaces an app-owned child that exits before becoming healthy", async () => {
    const port = await reserveLoopbackPort();
    const synthetic = await createSyntheticOwnedService("exit");

    await expect(
      attachOrStartService({
        origin: `http://127.0.0.1:${port}`,
        serviceEntrypoint: synthetic.entrypoint,
        startupTimeoutMs: 5_000,
        workspaceId: synthetic.workspaceId
      })
    ).rejects.toMatchObject({
      code: "SERVICE_EXITED",
      message: expect.stringContaining("synthetic owned service refused to start")
    });
  });

  it.each([
    ["lose-bind", true],
    ["exit-after-launch", false]
  ] as const)("attaches to a concurrent winner only with explicit bind loss (%s)", async (behavior, bindLost) => {
    const port = await reserveLoopbackPort();
    const dataDir = await createTemporaryDirectory("interviewall-desktop-concurrent-bind-");
    const workspace = await resolveWorkspaceIdentity(dataDir);
    const synthetic = await createSyntheticOwnedService(behavior, workspace.id);
    const origin = `http://127.0.0.1:${port}`;

    const attaching = attachOrStartService({
      origin,
      serviceEntrypoint: synthetic.entrypoint,
      startupTimeoutMs: 5_000,
      shutdownTimeoutMs: 500,
      workspaceId: workspace.id
    });
    void attaching.catch(() => undefined);
    await vi.waitFor(() => access(synthetic.launchMarker));

    const independent = await startServer({ dataDir, port });
    servers.add(independent);
    await writeFile(synthetic.bindMarker, "bind", "utf8");

    if (bindLost) {
      const handle = await attaching;
      expect(handle.owned).toBe(false);
      // The child cannot bind until after the original ownership grace period.
      expect(await readFile(synthetic.lossMarker, "utf8").catch(() => "missing")).toBe("lost");
      await handle.close();
    } else {
      await expect(attaching).rejects.toMatchObject({
        code: "SERVICE_EXITED",
        message: expect.stringContaining("synthetic child failed for a reason unrelated to binding")
      });
    }
    expect((await fetch(`${origin}/api/health`)).status).toBe(200);
  });

  it("waits through a slow probe of an independently starting InterviewAll service", async () => {
    const workspaceId = `ws_${"d".repeat(32)}`;
    let acknowledgeStarting!: () => void;
    const startingResponse = new Promise<void>((resolve) => {
      acknowledgeStarting = resolve;
    });
    let ready = false;
    let slowProbeSeen = false;
    const existing = await startHttpServer((_request, response) => {
      response.setHeader("Content-Type", "application/json");
      if (!ready) {
        response.writeHead(503);
        response.end(JSON.stringify({
          error: {
            app: "interviewall",
            protocolVersion: 1,
            code: "SERVICE_STARTING"
          }
        }));
        acknowledgeStarting();
        return;
      }
      if (!slowProbeSeen) {
        slowProbeSeen = true;
        return;
      }
      response.end(JSON.stringify({ app: "interviewall", protocolVersion: 1, workspaceId }));
    });
    const attaching = attachOrStartService({
      origin: existing.origin,
      serviceEntrypoint: { command: "must-not-start" },
      workspaceId,
      startupTimeoutMs: 2_000,
      requestTimeoutMs: 300
    });
    void attaching.catch(() => undefined);
    await startingResponse;
    ready = true;
    expect(await attaching).toMatchObject({ owned: false });
  });

  it("keeps a foreign 503 diagnostic", async () => {
    const existing = await startHttpServer((_request, response) => {
      response.writeHead(503);
      response.end(JSON.stringify({ error: { code: "SERVICE_STARTING" } }));
    });
    await expect(attachOrStartService({
      origin: existing.origin,
      serviceEntrypoint: { command: "must-not-start" },
      workspaceId: `ws_${"d".repeat(32)}`
    })).rejects.toMatchObject({ code: "SERVICE_IDENTITY_MISMATCH" });
  });

  it("rejects after the startup deadline if an interview service stays unavailable", async () => {
    const existing = await startHttpServer((_request, response) => {
      response.writeHead(503);
      response.end(JSON.stringify({
        error: { app: "interviewall", protocolVersion: 1, code: "SERVICE_STARTING" }
      }));
    });
    await expect(attachOrStartService({
      origin: existing.origin,
      serviceEntrypoint: { command: "must-not-start" },
      workspaceId: `ws_${"d".repeat(32)}`,
      startupTimeoutMs: 300
    })).rejects.toMatchObject({ code: "STARTUP_TIMEOUT" });
  });

});

describe("desktop service HTTP protocol", () => {
  it("reserves the listener before initialization and releases it on partial failure", async () => {
    const port = await reserveLoopbackPort();
    const origin = `http://127.0.0.1:${port}`;
    const dataDir = await createTemporaryDirectory("interviewall-desktop-init-");
    let failInitialization!: (error: Error) => void;
    const blockedInitialization = new Promise<void>((_resolve, reject) => {
      failInitialization = reject;
    });
    const load = vi.spyOn(ProviderSettingsService.prototype, "load")
      .mockReturnValueOnce(blockedInitialization);
    const starting = startServer({ dataDir, port });
    void starting.catch(() => undefined);

    try {
      await vi.waitFor(() => expect(load).toHaveBeenCalled());
      // A tagged 503 is available while the real service is still initializing.
      const startingHealth = await fetch(`${origin}/api/health`);
      expect(startingHealth.status).toBe(503);
      expect(await startingHealth.json()).toMatchObject({
        error: { app: "interviewall", protocolVersion: 1, code: "SERVICE_STARTING" }
      });
      expect((await fetch(`${origin}/`)).status).toBe(503);
    } finally {
      failInitialization(new Error("synthetic initialization failure"));
      load.mockRestore();
      await expect(starting).rejects.toThrow("synthetic initialization failure");
    }

    const retry = await startServer({ dataDir, port });
    servers.add(retry);
    expect((await fetch(`${origin}/api/health`)).status).toBe(200);
  });

  it("returns the actual identity and rejects stale workspace pins on document and API requests", async () => {
    const existing = await startInterviewAllService();
    const { origin, address } = existing.server;
    const identityHeader = "X-InterviewAll-Workspace-Id";
    const headers = {
      [identityHeader]: existing.workspaceId,
      Connection: "close"
    };
    const matched = await fetch(`${origin}/api/health`, { headers });
    expect(matched.status).toBe(200);
    expect(matched.headers.get(identityHeader)).toBe(existing.workspaceId);

    await existing.server.close();
    servers.delete(existing.server);
    const dataDir = await createTemporaryDirectory("interviewall-desktop-replacement-");
    const replacement = await startServer({ dataDir, port: address.port });
    servers.add(replacement);
    const { id: replacementId } = await resolveWorkspaceIdentity(dataDir);
    expect(replacementId).not.toBe(existing.workspaceId);

    const document = await fetch(origin, { headers });
    expect(document.status).toBe(409);
    expect(document.headers.get(identityHeader)).toBe(replacementId);
    expect(await document.text()).toContain("重新启动 InterviewAll");

    const write = await fetch(`${origin}/api/resumes`, {
      method: "POST",
      headers,
      body: "x".repeat(65_537)
    });
    expect(write.status).toBe(409);
    expect(write.headers.get(identityHeader)).toBe(replacementId);
    expect(await write.json()).toMatchObject({ error: { code: "WORKSPACE_MISMATCH" } });

    const browser = await fetch(`${origin}/api/health`);
    expect(browser.status).toBe(200);
    expect(browser.headers.get(identityHeader)).toBe(replacementId);
    expect(await browser.json()).toMatchObject({ workspaceId: replacementId });
  });
});

describe("real service CLI", () => {
  let cliPath: string;
  let buildDirectory: string | undefined;
  const runFile = promisify(execFile);

  beforeAll(async () => {
    // Compile in an isolated output directory so npm test also works before npm run build.
    const directory = await mkdtemp(join(process.cwd(), "node_modules", ".interviewall-cli-"));
    buildDirectory = directory;
    await writeFile(join(directory, "package.json"), JSON.stringify({ type: "module" }));
    await runFile(process.execPath, [
      "node_modules/typescript/bin/tsc",
      "-p", "tsconfig.service.build.json",
      "--outDir", directory
    ], { timeout: 15_000, windowsHide: true });
    cliPath = join(directory, "apps", "service", "src", "cli.js");
  }, 20_000);

  afterAll(async () => {
    if (buildDirectory) {
      await rm(buildDirectory, { force: true, recursive: true });
    }
  });

  it("leaves an active synthetic ASR claim and settings intact when another CLI loses the bind", async () => {
    const dataDir = await createTemporaryDirectory("interviewall-desktop-active-claim-");
    const existing = await startServer({
      dataDir,
      port: 0,
      modelGateway: {
        async complete({ purpose }) {
          if (purpose === "intro") {
            return JSON.stringify({
              text: "请用一分钟介绍最相关的项目、职责和结果。",
              version: 1
            });
          }
          if (purpose === "plan") {
            return JSON.stringify({
              version: 1,
              topics: [{ id: "synthetic", title: "Synthetic", objective: "Synthetic" }]
            });
          }
          return JSON.stringify({
            version: 1,
            action: "ask",
            topicId: "synthetic",
            kind: "question",
            followUpNumber: 0,
            text: "Synthetic question"
          });
        }
      }
    });
    servers.add(existing);
    async function post(path: string, body: unknown): Promise<Response> {
      const response = await fetch(`${existing.origin}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      });
      expect(response.status).toBe(201);
      return response;
    }
    const resume = await (await post("/api/resumes", {
      name: "Synthetic resume", markdown: "# Synthetic", requestId: "resume"
    })).json() as { id: string };
    const interview = await (await post("/api/interviews", {
      resumeId: resume.id, role: "Synthetic role", requestId: "interview"
    })).json() as { id: string };
    const initialRound = await (await post(`/api/interviews/${interview.id}/rounds`, {
      route: { connectionId: "synthetic", model: "synthetic" },
      ignoreHistory: false,
      requestId: "round"
    })).json() as {
      id: string;
      currentPrompt: { id: string } | null;
    };
    let round = initialRound;
    const roundDeadline = Date.now() + 3_000;
    while (
      Date.now() < roundDeadline &&
      round.currentPrompt === null
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      const response = await fetch(
        `${existing.origin}/api/rounds/${initialRound.id}`
      );
      expect(response.status).toBe(200);
      round = (await response.json()) as typeof initialRound;
    }
    expect(round.currentPrompt).not.toBeNull();

    const settingsResponse = await fetch(`${existing.origin}/api/settings/voice`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        backend: "whisper_http",
        endpoint: `${existing.origin}/synthetic-asr`,
        language: "zh",
        timeoutMs: 1_000
      })
    });
    expect(settingsResponse.status).toBe(200);
    const settings = await settingsResponse.json();

    // Seed the same durable fields as an in-flight ASR job, without a provider call.
    const claimedAt = Date.now();
    const database = new DatabaseSync(join(dataDir, "interviewall.sqlite"));
    try {
      database.prepare(`
        INSERT INTO voice_drafts (
          id, owner_id, round_id, prompt_id, request_id, request_hash, status,
          revision, content_type, audio_bytes, recording_duration_ms,
          uploaded_at, expires_at, created_at, updated_at,
          transcription_token, transcription_claimed_at
        ) VALUES (
          'synthetic-draft', 'local-owner', ?, ?, 'synthetic-request', 'synthetic-hash',
          'transcribing', 4, 'audio/wav', 64, 400, ?, ?, ?, ?, 'synthetic-claim', ?
        )
      `).run(round.id, round.currentPrompt!.id, claimedAt, claimedAt + 60_000,
        claimedAt, claimedAt, claimedAt);
      const loser = spawn(process.execPath, [cliPath], {
        env: {
          ...process.env,
          INTERVIEWALL_DATA_DIR: dataDir,
          INTERVIEWALL_PORT: String(existing.address.port)
        },
        stdio: ["ignore", "ignore", "pipe", "ipc"],
        windowsHide: true,
        timeout: 4_000
      });
      let diagnostics = "";
      loser.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
        diagnostics += chunk;
      });
      const messages: unknown[] = [];
      loser.on("message", (message) => messages.push(message));

      const [exitCode] = await once(loser, "close");
      expect(exitCode).not.toBe(0);
      expect(diagnostics).toContain("EADDRINUSE");
      expect(database.prepare(`
        SELECT status, revision, transcription_token, transcription_claimed_at
        FROM voice_drafts WHERE id = 'synthetic-draft'
      `).get()).toEqual({
        status: "transcribing",
        revision: 4,
        transcription_token: "synthetic-claim",
        transcription_claimed_at: claimedAt
      });
      expect(messages).toContainEqual({
        origin: existing.origin,
        type: "interviewall-service-bind-lost"
      });
      const unchanged = await fetch(`${existing.origin}/api/settings/voice`);
      expect(await unchanged.json()).toEqual(settings);
    } finally {
      database.close();
    }
  }, 10_000);

  it("releases the reserved listener when its IPC parent disconnects during startup", async () => {
    const dataDir = await createTemporaryDirectory("interviewall-cli-parent-loss-");
    const port = await reserveLoopbackPort();
    const child = spawn(process.execPath, [cliPath], {
      env: {
        ...process.env,
        INTERVIEWALL_DATA_DIR: dataDir,
        INTERVIEWALL_PORT: String(port)
      },
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      windowsHide: true,
      timeout: 3_000
    });
    const exited = once(child, "exit");
    child.disconnect();
    expect(await exited).toEqual([0, null]);
    const retry = await startServer({ dataDir, port });
    servers.add(retry);
  });
});

describe("desktop navigation and permission policy", () => {
  const origin = "http://127.0.0.1:4185";

  it("allows audio permission only for the trusted verified window and origin", () => {
    expect(
      isAllowedMediaPermission({
        isMainFrame: true,
        mediaTypes: ["audio"],
        permission: "media",
        requestingOrigin: origin,
        trustedWindow: true,
        verifiedOrigin: origin
      })
    ).toBe(true);

    expect(
      isAllowedMediaPermission({
        isMainFrame: true,
        mediaType: "audio",
        permission: "media",
        requestingOrigin: origin,
        trustedWindow: true,
        verifiedOrigin: origin
      })
    ).toBe(true);
  });

  it("denies camera, mixed media, untrusted windows, other origins, and non-media permissions", () => {
    const base = {
      isMainFrame: true,
      permission: "media",
      requestingOrigin: origin,
      trustedWindow: true,
      verifiedOrigin: origin
    };

    expect(
      isAllowedMediaPermission({
        ...base,
        mediaTypes: ["video"]
      })
    ).toBe(false);
    expect(
      isAllowedMediaPermission({
        ...base,
        isMainFrame: false,
        mediaTypes: ["audio"]
      })
    ).toBe(false);
    expect(
      isAllowedMediaPermission({
        ...base,
        mediaTypes: ["audio", "video"]
      })
    ).toBe(false);
    expect(
      isAllowedMediaPermission({
        ...base,
        mediaType: "video"
      })
    ).toBe(false);
    expect(
      isAllowedMediaPermission({
        ...base,
        trustedWindow: false,
        mediaTypes: ["audio"]
      })
    ).toBe(false);
    expect(
      isAllowedMediaPermission({
        ...base,
        mediaTypes: ["audio"],
        requestingOrigin: "http://127.0.0.1:4199"
      })
    ).toBe(false);
    expect(
      isAllowedMediaPermission({
        ...base,
        mediaTypes: ["audio"],
        permission: "notifications"
      })
    ).toBe(false);
  });

  it("recognizes only the exact verified local HTTP origin", () => {
    expect(isSameLocalOrigin(origin, `${origin}/#/rounds/example`)).toBe(true);
    expect(isSameLocalOrigin(origin, "http://localhost:4185/")).toBe(false);
    expect(isSameLocalOrigin(origin, "https://127.0.0.1:4185/")).toBe(false);
    expect(isSameLocalOrigin(origin, "https://example.com/")).toBe(false);
  });

  it("disables renderer Node access and enables isolation and sandboxing", () => {
    expect(DESKTOP_WEB_PREFERENCES).toEqual({
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true
    });
  });
});
