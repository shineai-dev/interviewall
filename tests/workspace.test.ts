import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { mkdir, mkdtemp, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { openLocalDatabase, runInTransaction } from "../apps/service/src/db.js";
import { MemoryCredentialVault, openProviderSettings } from "../apps/service/src/providers.js";
import { startServer, type LocalServer } from "../apps/service/src/server.js";
import { resolveWorkspaceIdentity } from "../apps/service/src/workspace.js";

interface HttpResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

const servers = new Set<LocalServer>();
const workspaceDirectories: string[] = [];

async function createWorkspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "interviewall-workspace-"));
  workspaceDirectories.push(directory);
  return directory;
}

async function startWorkspace(dataDir: string, port = 0): Promise<LocalServer> {
  const server = await startServer({ dataDir, port });
  servers.add(server);
  return server;
}

async function stopWorkspace(server: LocalServer): Promise<void> {
  await server.close();
  servers.delete(server);
}

function call(
  port: number,
  options: {
    method?: string;
    path?: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
  } = {}
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    let responseStarted = false;
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: options.path ?? "/",
        headers: options.headers
      },
      (response) => {
        responseStarted = true;
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString("utf8")
          });
        });
      }
    );

    request.on("error", (error) => {
      if (!responseStarted) {
        reject(error);
      }
    });
    request.end(options.body);
  });
}

function withTimeout<T>(promise: Promise<T>, milliseconds: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error(`${label} timed out after ${milliseconds}ms`));
    }, milliseconds);

    promise.then(
      (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      (error) => {
        clearTimeout(timeout);
        reject(error);
      }
    );
  });
}

async function waitFor(
  condition: () => boolean,
  milliseconds: number,
  label: string
): Promise<void> {
  const deadline = Date.now() + milliseconds;
  while (!condition()) {
    if (Date.now() >= deadline) {
      throw new Error(`${label} timed out after ${milliseconds}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

afterEach(async () => {
  await Promise.all([...servers].map((server) => server.close()));
  servers.clear();

  await Promise.all(
    workspaceDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    )
  );
});

describe("local workspace service", () => {
  it("reads startup workspace provider settings and credential status after junction retargeting", async () => {
    const original = await createWorkspace();
    const outside = await createWorkspace();
    const junction = join(await createWorkspace(), "workspace");
    await symlink(original, junction, "junction");
    const vault = new MemoryCredentialVault();
    const originalSettings = await openProviderSettings({ dataDir: original, vault });
    const outsideSettings = await openProviderSettings({ dataDir: outside });
    const provider = {
      defaultModel: "fixture-api",
      endpoint: "http://127.0.0.1:1/v1",
      kind: "api"
    } as const;
    await originalSettings.saveConnection("api", {
      ...provider, name: "Original workspace", apiKey: "fixture-key"
    });
    await outsideSettings.saveConnection("api", { ...provider, name: "Other workspace" });
    const [reference] = vault.values.keys();
    await mkdir(join(original, "credentials"));
    await writeFile(join(original, "credentials", `${reference}.dpapi`), "fixture");
    const server = await startWorkspace(junction);
    const port = Number(new URL(server.origin).port);

    await rmdir(junction);
    await symlink(outside, junction, "junction");

    const response = await call(port, { path: "/api/settings" });
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body).connections).toMatchObject([
      { id: "api", name: "Original workspace", credentialStored: true }
    ]);
  });

  it("health identifies only the requested workspace", async () => {
    const primaryDirectory = await createWorkspace();
    const first = await startWorkspace(primaryDirectory);
    const firstPort = Number(new URL(first.origin).port);

    const firstHealthResponse = await call(firstPort, { path: "/api/health" });
    expect(firstHealthResponse.status).toBe(200);
    expect(firstHealthResponse.headers["content-type"]).toContain("application/json");

    const firstHealth = JSON.parse(firstHealthResponse.body) as {
      app: string;
      protocolVersion: number;
      workspaceId: string;
    };
    expect(firstHealth).toMatchObject({
      app: "interviewall",
      protocolVersion: 1
    });
    expect(firstHealth.workspaceId).toMatch(/^ws_[a-f0-9]{32}$/);
    expect(firstHealthResponse.body).not.toContain(primaryDirectory);

    const repeatedHealthResponse = await call(firstPort, { path: "/api/health" });
    expect(JSON.parse(repeatedHealthResponse.body).workspaceId).toBe(firstHealth.workspaceId);

    await stopWorkspace(first);

    const restarted = await startWorkspace(primaryDirectory, firstPort);
    expect(new URL(restarted.origin).port).toBe(String(firstPort));
    const restartedHealthResponse = await call(firstPort, { path: "/api/health" });
    expect(JSON.parse(restartedHealthResponse.body).workspaceId).toBe(firstHealth.workspaceId);

    const otherDirectory = await createWorkspace();
    const other = await startWorkspace(otherDirectory);
    const otherPort = Number(new URL(other.origin).port);
    const otherHealthResponse = await call(otherPort, { path: "/api/health" });
    const otherHealth = JSON.parse(otherHealthResponse.body) as { workspaceId: string };

    expect(otherHealth.workspaceId).not.toBe(firstHealth.workspaceId);
  });

  it("rejects writes from a different browser origin", async () => {
    const server = await startWorkspace(await createWorkspace());
    const port = Number(new URL(server.origin).port);

    const foreignOriginResponse = await call(port, {
      method: "POST",
      path: "/api/health",
      headers: {
        Origin: "https://example.invalid",
        "Content-Type": "application/json"
      },
      body: "{}"
    });
    expect(foreignOriginResponse.status).toBe(403);
    expect(JSON.parse(foreignOriginResponse.body)).toMatchObject({
      error: { code: "ORIGIN_NOT_ALLOWED" }
    });

    const foreignHostResponse = await call(port, {
      method: "POST",
      path: "/api/health",
      headers: {
        Host: `example.invalid:${port}`,
        Origin: server.origin,
        "Content-Type": "application/json"
      },
      body: "{}"
    });
    expect(foreignHostResponse.status).toBe(403);
    expect(JSON.parse(foreignHostResponse.body)).toMatchObject({
      error: { code: "HOST_NOT_ALLOWED" }
    });

    const sameOriginWriteResponse = await call(port, {
      method: "POST",
      path: "/api/health",
      headers: {
        Origin: server.origin,
        "Content-Type": "application/json"
      },
      body: "{}"
    });
    expect(sameOriginWriteResponse.status).toBe(405);
    expect(JSON.parse(sameOriginWriteResponse.body)).toMatchObject({
      error: { code: "METHOD_NOT_ALLOWED" }
    });
  });

  it("resolves a junction and its target to one workspace binding", async () => {
    const root = await createWorkspace();
    const target = join(root, "target");
    const junction = join(root, "junction");
    await mkdir(target);
    await symlink(target, junction, "junction");

    const targetServer = await startWorkspace(target);
    const targetPort = Number(new URL(targetServer.origin).port);
    const targetHealth = JSON.parse(
      (await call(targetPort, { path: "/api/health" })).body
    ) as { workspaceId: string };
    await stopWorkspace(targetServer);

    const junctionServer = await startWorkspace(junction);
    const junctionPort = Number(new URL(junctionServer.origin).port);
    const junctionHealth = JSON.parse(
      (await call(junctionPort, { path: "/api/health" })).body
    ) as { workspaceId: string };

    expect(junctionHealth.workspaceId).toBe(targetHealth.workspaceId);

    const database = new DatabaseSync(join(target, "interviewall.sqlite"));
    try {
      const bindingRows = database
        .prepare("SELECT workspace_id FROM workspace_owners")
        .all() as Array<{ workspace_id: string }>;
      expect(bindingRows).toEqual([{ workspace_id: targetHealth.workspaceId }]);
    } finally {
      database.close();
    }
  });

  it("rejects a database already bound to another workspace", async () => {
    const dataDir = await createWorkspace();
    const first = await startWorkspace(dataDir);
    await stopWorkspace(first);

    const database = new DatabaseSync(join(dataDir, "interviewall.sqlite"));
    try {
      database
        .prepare(
          "UPDATE workspace_owners SET workspace_id = ?, normalized_path = ?"
        )
        .run("ws_different_workspace", "C:\\different-workspace");
    } finally {
      database.close();
    }

    let unexpectedServer: LocalServer | undefined;
    let rejection: unknown;
    try {
      unexpectedServer = await startServer({ dataDir, port: 0 });
      servers.add(unexpectedServer);
    } catch (error) {
      rejection = error;
    }

    if (unexpectedServer) {
      await stopWorkspace(unexpectedServer);
    }

    expect(rejection).toMatchObject({
      name: "WorkspaceBindingError",
      code: "WORKSPACE_BINDING_MISMATCH"
    });
  });

  it("rejects a same-path binding with the wrong workspace ID", async () => {
    const dataDir = await createWorkspace();
    const first = await startWorkspace(dataDir);
    await stopWorkspace(first);

    const database = new DatabaseSync(join(dataDir, "interviewall.sqlite"));
    try {
      database
        .prepare("UPDATE workspace_owners SET workspace_id = ?")
        .run("ws_same_path_wrong_id");
    } finally {
      database.close();
    }

    let unexpectedServer: LocalServer | undefined;
    let rejection: unknown;
    try {
      unexpectedServer = await startServer({ dataDir, port: 0 });
      servers.add(unexpectedServer);
    } catch (error) {
      rejection = error;
    }

    if (unexpectedServer) {
      await stopWorkspace(unexpectedServer);
    }

    expect(rejection).toMatchObject({
      name: "WorkspaceBindingError",
      code: "WORKSPACE_BINDING_MISMATCH"
    });
  });

  it("rejects a streamed body as soon as it crosses the request limit", async () => {
    const server = await startWorkspace(await createWorkspace());
    const port = Number(new URL(server.origin).port);
    let socketClosed = false;
    const upload = httpRequest({
      host: "127.0.0.1",
      port,
      method: "POST",
      path: "/api/health",
      headers: {
        Origin: server.origin,
        "Content-Type": "application/json"
      }
    });
    upload.on("error", () => undefined);
    upload.once("close", () => {
      socketClosed = true;
    });

    const responsePromise = new Promise<HttpResponse>((resolve, reject) => {
      upload.once("response", (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString("utf8")
          });
        });
      });
      upload.once("error", reject);
    });

    upload.write(Buffer.alloc(64 * 1024 + 1, "x"));

    let response: HttpResponse | undefined;
    try {
      response = await withTimeout(responsePromise, 1_000, "oversize response");
      await waitFor(() => socketClosed, 1_000, "oversize upload close");
    } finally {
      upload.destroy();
    }

    expect(response.status).toBe(413);
    expect(JSON.parse(response.body)).toMatchObject({
      error: { code: "REQUEST_TOO_LARGE" }
    });
  });

  it("blocks async transaction bodies before invocation and rolls back failures", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec("CREATE TABLE transaction_probe (value TEXT NOT NULL)");

      expect(() =>
        runInTransaction(database, (connection) => {
          connection.prepare("INSERT INTO transaction_probe (value) VALUES (?)").run("first");
          connection.prepare("INSERT INTO transaction_probe (value) VALUES (?)").run("second");
          throw new Error("forced rollback");
        })
      ).toThrow("forced rollback");
      expect(
        database.prepare("SELECT COUNT(*) AS count FROM transaction_probe").get()
      ).toEqual({ count: 0 });

      let asyncBodyInvoked = false;
      const asyncOperation = async (connection: DatabaseSync) => {
        asyncBodyInvoked = true;
        await Promise.resolve();
        connection
          .prepare("INSERT INTO transaction_probe (value) VALUES (?)")
          .run("after-await");
      };

      let operationThrew = false;
      try {
        // @ts-expect-error Async callbacks are outside the transaction contract
        runInTransaction(database, asyncOperation);
      } catch {
        operationThrew = true;
      }

      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(asyncBodyInvoked).toBe(false);
      expect(operationThrew).toBe(true);
      expect(
        database.prepare("SELECT COUNT(*) AS count FROM transaction_probe").get()
      ).toEqual({ count: 0 });
    } finally {
      database.close();
    }
  });

  it("contains rejected thenables without unhandledRejection", async () => {
    const database = new DatabaseSync(":memory:");
    const unhandledRejections: unknown[] = [];
    const handleUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", handleUnhandledRejection);

    try {
      const thenableOperation = () => Promise.reject(new Error("unexpected thenable"));
      let operationThrew = false;

      try {
        // @ts-expect-error Promise results are outside the transaction contract
        runInTransaction(database, thenableOperation);
      } catch (error) {
        operationThrew = error instanceof TypeError;
      }

      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(operationThrew).toBe(true);
      expect(unhandledRejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", handleUnhandledRejection);
      database.close();
    }
  });

  it("enforces foreign keys through the service database helper", async () => {
    const workspaceA = await createWorkspace();
    const workspaceB = await createWorkspace();
    const databaseA = await openLocalDatabase({
      workspace: await resolveWorkspaceIdentity(workspaceA)
    });

    try {
      databaseA.transaction((connection) => {
        connection.exec(`
          CREATE TABLE workspace_probe (
            id TEXT PRIMARY KEY,
            owner_id TEXT NOT NULL REFERENCES owners(id)
          );
        `);
      });
      expect(() =>
        databaseA.transaction((connection) => {
          connection
            .prepare("INSERT INTO workspace_probe (id, owner_id) VALUES (?, ?)")
            .run("invalid", "missing-owner");
        })
      ).toThrow(/FOREIGN KEY constraint failed/i);

      databaseA.transaction((connection) => {
        connection
          .prepare("INSERT INTO workspace_probe (id, owner_id) VALUES (?, ?)")
          .run("synthetic-a", "local-owner");
      });
    } finally {
      databaseA.close();
    }

    const databaseB = await openLocalDatabase({
      workspace: await resolveWorkspaceIdentity(workspaceB)
    });
    try {
      const probeTable = databaseB.connection
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workspace_probe'"
        )
        .get();
      expect(probeTable).toBeUndefined();
    } finally {
      databaseB.close();
    }
  });

  it("creates owner-scoped SQLite migrations with foreign keys enabled", async () => {
    const dataDir = await createWorkspace();
    const server = await startWorkspace(dataDir);
    const port = Number(new URL(server.origin).port);
    const health = JSON.parse(
      (await call(port, { path: "/api/health" })).body
    ) as { workspaceId: string };

    const database = new DatabaseSync(join(dataDir, "interviewall.sqlite"));
    try {
      const tableRows = database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as Array<{ name: string }>;
      expect(tableRows.map((row) => row.name)).toEqual(
        expect.arrayContaining(["owners", "schema_migrations", "workspace_owners"])
      );

      const ownerRows = database
        .prepare("SELECT id, kind FROM owners ORDER BY id")
        .all() as Array<{ id: string; kind: string }>;
      expect(ownerRows).toEqual([{ id: "local-owner", kind: "local" }]);

      const workspaceOwner = database
        .prepare("SELECT workspace_id, owner_id FROM workspace_owners")
        .get() as { workspace_id: string; owner_id: string };
      expect(workspaceOwner).toEqual({
        workspace_id: health.workspaceId,
        owner_id: "local-owner"
      });

      expect(database.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
      expect(database.prepare("SELECT COUNT(*) AS count FROM workspace_owners").get()).toEqual({
        count: 1
      });
    } finally {
      database.close();
    }
  });

  it("limits API request bodies and returns a structured JSON error", async () => {
    const server = await startWorkspace(await createWorkspace());
    const port = Number(new URL(server.origin).port);
    const response = await call(port, {
      method: "POST",
      path: "/api/health",
      headers: {
        Origin: server.origin,
        "Content-Type": "application/json"
      },
      body: Buffer.alloc(64 * 1024 + 1, "x")
    });

    expect(response.status).toBe(413);
    expect(response.headers["content-type"]).toContain("application/json");
    expect(JSON.parse(response.body)).toMatchObject({
      error: { code: "REQUEST_TOO_LARGE" }
    });
  });
});
