import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { startServer, type LocalServer } from "../apps/service/src/server.js";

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
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: options.path ?? "/",
        headers: options.headers
      },
      (response) => {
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

    request.on("error", reject);
    request.end(options.body);
  });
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
      method: "GET",
      path: "/api/health",
      headers: { Host: "example.invalid" }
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
      expect(() =>
        database
          .prepare(
            "INSERT INTO workspace_owners (workspace_id, owner_id, normalized_path, created_at) VALUES (?, ?, ?, ?)"
          )
          .run("ws_foreign_key_probe", "missing-owner", dataDir, Date.now())
      ).toThrow(/FOREIGN KEY constraint failed/i);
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
