import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";

import {
  ResumeNotFoundError,
  ResumeVersionConflictError,
  createResumeStore
} from "../apps/service/src/resumes.js";
import { openLocalDatabase, type LocalDatabase } from "../apps/service/src/db.js";
import { startServer, type LocalServer } from "../apps/service/src/server.js";
import { resolveWorkspaceIdentity } from "../apps/service/src/workspace.js";
import { MarkdownView } from "../apps/web/src/resumes/MarkdownView.js";
import {
  buildLineDiff,
  groupDiffSections,
  selectVersionPair
} from "../apps/web/src/resumes/diff.js";
import type {
  ResumeDetail,
  ResumeListResponse,
  ResumeVersion,
  ResumeVersionConflictResponse
} from "../packages/contracts/src/index.js";

interface HttpResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

const servers = new Set<LocalServer>();
const databases = new Set<LocalDatabase>();
const workspaceDirectories: string[] = [];

async function createWorkspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "interviewall-resumes-"));
  workspaceDirectories.push(directory);
  return directory;
}

async function openTestDatabase(directory?: string): Promise<LocalDatabase> {
  const dataDir = directory ?? (await createWorkspace());
  const database = await openLocalDatabase({
    workspace: await resolveWorkspaceIdentity(dataDir),
    now: 1_700_000_000_000
  });
  databases.add(database);
  return database;
}

async function startWorkspace(dataDir: string): Promise<LocalServer> {
  const server = await startServer({ dataDir, port: 0 });
  servers.add(server);
  return server;
}

function call(
  server: LocalServer,
  method: string,
  path: string,
  body?: unknown
): Promise<HttpResponse> {
  const port = Number(new URL(server.origin).port);
  const payload = body === undefined ? undefined : JSON.stringify(body);

  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers: {
          Origin: server.origin,
          ...(payload === undefined
            ? {}
            : {
                "Content-Type": "application/json",
                "Content-Length": String(Buffer.byteLength(payload))
              })
        }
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
    request.end(payload);
  });
}

function parseBody<T>(response: HttpResponse): T {
  return JSON.parse(response.body) as T;
}

afterEach(async () => {
  await Promise.all([...servers].map((server) => server.close()));
  servers.clear();
  for (const database of databases) {
    database.close();
  }
  databases.clear();
  await Promise.all(
    workspaceDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    )
  );
});

describe("resume versions", () => {
  it("starts independent resumes at v1 and keeps changed and unchanged saves correct", async () => {
    const database = await openTestDatabase();
    const store = createResumeStore(database, {
      ownerId: "local-owner",
      now: () => 1_700_000_000_100
    });

    const sre = store.createResume({
      name: "SRE 平台工程",
      markdown: "# 合成简历\n\n- 维护 Linux 服务",
      requestId: "create-sre"
    });
    const java = store.createResume({
      name: "Java 后端",
      markdown: "# 合成简历\n\n- 构建 Spring 服务",
      requestId: "create-java"
    });

    expect(sre.versions).toHaveLength(1);
    expect(java.versions).toHaveLength(1);
    expect(sre.versions[0]?.versionNumber).toBe(1);
    expect(java.versions[0]?.versionNumber).toBe(1);
    expect(sre.id).not.toBe(java.id);
    expect(sre.versions[0]?.id).not.toBe(java.versions[0]?.id);

    const originalText = sre.versions[0]?.markdown;
    const v2 = store.saveResumeVersion({
      resumeId: sre.id,
      baseVersionId: sre.versions[0]!.id,
      markdown: "# 合成简历\n\n- 维护 Linux 服务\n- 改进发布流程",
      requestId: "save-sre-v2"
    });

    expect(v2.versionNumber).toBe(2);
    expect(store.readVersion(sre.id, sre.versions[0]!.id).markdown).toBe(
      originalText
    );
    expect(store.readResume(sre.id).latestVersionNumber).toBe(2);

    const unchanged = store.saveResumeVersion({
      resumeId: sre.id,
      baseVersionId: v2.id,
      markdown: v2.markdown,
      requestId: "save-sre-unchanged"
    });

    expect(unchanged.id).toBe(v2.id);
    expect(store.readResume(sre.id).versions).toHaveLength(2);
  });

  it("hides another owner's resume and rejects a version based on another resume", async () => {
    const database = await openTestDatabase();
    database.transaction((connection) => {
      connection
        .prepare("INSERT INTO owners (id, kind, created_at) VALUES (?, 'local', ?)")
        .run("other-owner", 1_700_000_000_000);
    });

    const local = createResumeStore(database, {
      ownerId: "local-owner",
      now: () => 1_700_000_000_200
    });
    const other = createResumeStore(database, {
      ownerId: "other-owner",
      now: () => 1_700_000_000_200
    });
    const sre = local.createResume({
      name: "SRE",
      markdown: "SRE v1",
      requestId: "owner-create-sre"
    });
    const java = local.createResume({
      name: "Java",
      markdown: "Java v1",
      requestId: "owner-create-java"
    });

    expect(() => other.readResume(sre.id)).toThrow(ResumeNotFoundError);

    let rejection: unknown;
    try {
      local.saveResumeVersion({
        resumeId: java.id,
        baseVersionId: sre.versions[0]!.id,
        markdown: "Java v2",
        requestId: "cross-resume-base"
      });
    } catch (error) {
      rejection = error;
    }

    expect(rejection).toBeInstanceOf(ResumeVersionConflictError);
    expect(rejection).toMatchObject({
      currentVersion: {
        id: java.versions[0]!.id,
        versionNumber: 1
      }
    });
    expect(local.readResume(java.id).versions).toHaveLength(1);
  });

  it("makes version rows immutable and records numbered ownership migrations", async () => {
    const database = await openTestDatabase();
    const store = createResumeStore(database, {
      ownerId: "local-owner",
      now: () => 1_700_000_000_300
    });
    const resume = store.createResume({
      name: "持久化检查",
      markdown: "v1",
      requestId: "migration-create"
    });

    const migrationVersions = database.connection
      .prepare("SELECT version, name FROM schema_migrations ORDER BY version")
      .all() as Array<{ version: number; name: string }>;
    expect(migrationVersions.map((migration) => migration.version)).toEqual([
      1, 2, 3
    ]);
    expect(migrationVersions[2]).toMatchObject({
      version: 3,
      name: "resume_library"
    });

    expect(() =>
      database.transaction((connection) => {
        connection
          .prepare("UPDATE resume_versions SET markdown = ? WHERE id = ?")
          .run("tampered", resume.versions[0]!.id);
      })
    ).toThrow(/append-only/i);
    expect(() =>
      database.transaction((connection) => {
        connection
          .prepare("DELETE FROM resume_versions WHERE id = ?")
          .run(resume.versions[0]!.id);
      })
    ).toThrow(/append-only/i);
  });
});

describe("resume HTTP API", () => {
  it("creates, lists, reads, saves, replays, conflicts, and archives with exact versions", async () => {
    const server = await startWorkspace(await createWorkspace());

    const sreCreateResponse = await call(server, "POST", "/api/resumes", {
      name: "SRE 平台工程",
      markdown: "# 合成 SRE\n\n- 值班自动化",
      requestId: "http-create-sre"
    });
    expect(sreCreateResponse.status).toBe(201);
    const sreCreated = parseBody<ResumeDetail>(sreCreateResponse);
    expect(sreCreated.latestVersionNumber).toBe(1);
    expect(sreCreated.versions[0]?.versionNumber).toBe(1);

    const javaCreateResponse = await call(server, "POST", "/api/resumes", {
      name: "Java 后端",
      markdown: "# 合成 Java\n\n- 订单服务",
      requestId: "http-create-java"
    });
    expect(javaCreateResponse.status).toBe(201);
    const javaCreated = parseBody<ResumeDetail>(javaCreateResponse);
    expect(javaCreated.latestVersionNumber).toBe(1);

    const listResponse = await call(server, "GET", "/api/resumes");
    expect(listResponse.status).toBe(200);
    const resumeList = parseBody<ResumeListResponse>(listResponse);
    expect(resumeList.resumes).toHaveLength(2);
    expect(resumeList.resumes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: sreCreated.id,
          latestVersionNumber: 1,
          archivedAt: null
        }),
        expect.objectContaining({
          id: javaCreated.id,
          latestVersionNumber: 1,
          archivedAt: null
        })
      ])
    );

    const detailResponse = await call(
      server,
      "GET",
      `/api/resumes/${sreCreated.id}`
    );
    expect(detailResponse.status).toBe(200);
    expect(parseBody<ResumeDetail>(detailResponse)).toEqual(sreCreated);

    const savePayload = {
      baseVersionId: sreCreated.versions[0]!.id,
      markdown: "# 合成 SRE\n\n- 值班自动化\n- 可观测性平台",
      requestId: "http-save-v2"
    };
    const concurrentSaveResponses = await Promise.all([
      call(
        server,
        "POST",
        `/api/resumes/${sreCreated.id}/versions`,
        savePayload
      ),
      call(
        server,
        "POST",
        `/api/resumes/${sreCreated.id}/versions`,
        savePayload
      )
    ]);
    expect(concurrentSaveResponses.map((response) => response.status)).toEqual([
      200, 200
    ]);
    const concurrentVersions = concurrentSaveResponses.map((response) =>
      parseBody<ResumeVersion>(response)
    );
    expect(concurrentVersions[0]).toEqual(concurrentVersions[1]);
    expect(concurrentVersions[0]?.versionNumber).toBe(2);

    const storedDetail = parseBody<ResumeDetail>(
      await call(server, "GET", `/api/resumes/${sreCreated.id}`)
    );
    expect(storedDetail.latestVersionNumber).toBe(2);
    expect(storedDetail.versions).toHaveLength(2);

    const v1Read = parseBody<ResumeVersion>(
      await call(
        server,
        "GET",
        `/api/resumes/${sreCreated.id}/versions/${sreCreated.versions[0]!.id}`
      )
    );
    expect(v1Read.markdown).toBe(sreCreated.versions[0]!.markdown);

    const conflictResponse = await call(
      server,
      "POST",
      `/api/resumes/${sreCreated.id}/versions`,
      {
        baseVersionId: sreCreated.versions[0]!.id,
        markdown: "# 另一端修改",
        requestId: "http-stale-writer"
      }
    );
    expect(conflictResponse.status).toBe(409);
    const conflict = parseBody<ResumeVersionConflictResponse>(conflictResponse);
    expect(conflict).toMatchObject({
      error: {
        code: "RESUME_VERSION_CONFLICT",
        attemptedBaseVersionId: sreCreated.versions[0]!.id,
        currentVersion: {
          id: concurrentVersions[0]?.id,
          versionNumber: 2
        }
      }
    });
    expect(conflict.error.message).toContain("草稿");

    const archiveResponse = await call(
      server,
      "POST",
      `/api/resumes/${sreCreated.id}/archive`,
      { requestId: "http-archive-sre" }
    );
    expect(archiveResponse.status).toBe(200);
    const archived = parseBody<ResumeDetail>(archiveResponse);
    expect(archived.archivedAt).toEqual(expect.any(Number));
    expect(archived.versions).toEqual(storedDetail.versions);

    const archivedRead = parseBody<ResumeDetail>(
      await call(server, "GET", `/api/resumes/${sreCreated.id}`)
    );
    expect(archivedRead.archivedAt).toBe(archived.archivedAt);
    expect(
      archivedRead.versions.find(
        (version) => version.id === sreCreated.versions[0]!.id
      )?.markdown
    ).toBe(sreCreated.versions[0]!.markdown);
  });

  it("returns structured validation and ownership errors", async () => {
    const server = await startWorkspace(await createWorkspace());

    const invalid = await call(server, "POST", "/api/resumes", {
      name: " ",
      markdown: "文本",
      requestId: "invalid-create"
    });
    expect(invalid.status).toBe(400);
    expect(parseBody(invalid)).toMatchObject({
      error: { code: "INVALID_RESUME_INPUT" }
    });

    const missing = await call(server, "GET", "/api/resumes/resume_missing");
    expect(missing.status).toBe(404);
    expect(parseBody(missing)).toMatchObject({
      error: { code: "RESUME_NOT_FOUND" }
    });
  });
});

describe("resume presentation", () => {
  it("renders Markdown without raw HTML, executable URLs, or automatic images", () => {
    const markup = renderToStaticMarkup(
      createElement(MarkdownView, {
        markdown: [
          "# 合成简历",
          "",
          "<script>alert('raw')</script>",
          "",
          "![远程图](https://example.invalid/private.png)",
          "",
          "[危险链接](javascript:alert(1))"
        ].join("\n")
      })
    );

    expect(markup).toContain("合成简历");
    expect(markup).not.toContain("<script>");
    expect(markup).not.toContain("<img");
    expect(markup).not.toContain("javascript:alert");
    const visibleText = markup.replace(/<[^>]+>/g, "");
    expect(visibleText).not.toContain("危险链接)");
    expect(markup).toContain("远程图未自动加载");
  });

  it("builds line-aware diffs and folds a large replacement into a readable section", () => {
    const before = [
      "# 合成简历",
      "",
      "共同行",
      ...Array.from({ length: 12 }, (_, index) => `旧内容 ${index + 1}`),
      "尾部"
    ].join("\n");
    const after = [
      "# 合成简历",
      "",
      "共同行",
      ...Array.from({ length: 10 }, (_, index) => `新内容 ${index + 1}`),
      "尾部"
    ].join("\n");

    const rows = buildLineDiff(before, after);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "equal",
          beforeLine: 3,
          afterLine: 3,
          text: "共同行"
        }),
        expect.objectContaining({
          kind: "delete",
          beforeLine: 4,
          text: "旧内容 1"
        }),
        expect.objectContaining({
          kind: "insert",
          afterLine: 4,
          text: "新内容 1"
        })
      ])
    );

    const sections = groupDiffSections(rows, 4);
    expect(sections).toContainEqual(
      expect.objectContaining({
        kind: "change",
        defaultExpanded: false,
        hiddenRowCount: expect.any(Number)
      })
    );
    expect(
      sections
        .filter((section) => section.kind === "change")
        .every((section) => section.hiddenRowCount > 0)
    ).toBe(true);
  });

  it("selects the saved version against the preceding version for comparison", () => {
    expect(
      selectVersionPair(
        [
          { id: "version-1", versionNumber: 1 },
          { id: "version-2", versionNumber: 2 }
        ],
        "version-2"
      )
    ).toEqual({
      beforeId: "version-1",
      afterId: "version-2"
    });
  });
});
