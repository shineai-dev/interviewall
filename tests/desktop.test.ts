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
import { afterEach, describe, expect, it } from "vitest";

import {
  attachOrStartService,
  DESKTOP_WEB_PREFERENCES,
  isAllowedMediaPermission,
  isSameLocalOrigin,
  type ServiceEntrypoint
} from "../apps/desktop/src/lifecycle.js";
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
  behavior: "ready" | "exit" | "lose-bind",
  workspaceId = `ws_${"a".repeat(32)}`
): Promise<{
  entrypoint: ServiceEntrypoint;
  launchMarker: string;
  shutdownMarker: string;
  workspaceId: string;
}> {
  const directory = await createTemporaryDirectory(
    `interviewall-desktop-child-${behavior}-`
  );
  const scriptPath = join(directory, "service.mjs");
  const launchMarker = join(directory, "launched.txt");
  const shutdownMarker = join(directory, "shutdown.txt");
  await writeFile(
    scriptPath,
    `
import { createServer } from "node:http";
import { writeFile } from "node:fs/promises";

if (${JSON.stringify(behavior)} === "exit") {
  console.error("synthetic owned service refused to start");
  process.exit(7);
}

await writeFile(${JSON.stringify(launchMarker)}, "launched", "utf8");
if (${JSON.stringify(behavior)} === "lose-bind") {
  await new Promise((resolve) => setTimeout(resolve, 250));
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

server.listen(Number(process.env.INTERVIEWALL_PORT), "127.0.0.1");
server.once("error", async (error) => {
  console.error(error.message);
  process.exit(9);
});
server.once("listening", () => {
  if (process.send) {
    process.send({
      origin: "http://127.0.0.1:" + process.env.INTERVIEWALL_PORT,
      type: "interviewall-service-ready",
      workspaceId: ${JSON.stringify(workspaceId)}
    });
  }
});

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

  it("reuses a matching independent service that wins a concurrent port bind", async () => {
    const port = await reserveLoopbackPort();
    const dataDir = await createTemporaryDirectory(
      "interviewall-desktop-concurrent-bind-"
    );
    const workspace = await resolveWorkspaceIdentity(dataDir);
    const synthetic = await createSyntheticOwnedService(
      "lose-bind",
      workspace.id
    );
    const origin = `http://127.0.0.1:${port}`;

    const attaching = attachOrStartService({
      origin,
      serviceEntrypoint: synthetic.entrypoint,
      startupTimeoutMs: 5_000,
      workspaceId: workspace.id
    });

    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      try {
        await access(synthetic.launchMarker);
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    await access(synthetic.launchMarker);

    const independent = await startServer({ dataDir, port });
    servers.add(independent);
    const handle = await attaching;

    expect(handle.owned).toBe(false);
    expect((await fetch(`${origin}/api/health`)).status).toBe(200);
    await handle.close();
    expect((await fetch(`${origin}/api/health`)).status).toBe(200);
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
