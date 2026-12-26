import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
import {
  ensurePendingMutation,
  isAmbiguousMutationFailure
} from "../apps/web/src/resumes/pending.js";
import {
  mergeDetailSummary,
  reconcileConflictRecovery,
  reconcileSaveRefresh
} from "../apps/web/src/resumes/sync.js";
import type {
  ResumeDetail,
  ResumeListResponse,
  ResumeSummary,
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

  it("rejects stale or foreign bases even when the submitted text equals current", async () => {
    const database = await openTestDatabase();
    const store = createResumeStore(database, {
      ownerId: "local-owner",
      now: () => 1_700_000_000_250
    });
    const sre = store.createResume({
      name: "SRE",
      markdown: "SRE v1",
      requestId: "same-text-create-sre"
    });
    const java = store.createResume({
      name: "Java",
      markdown: "Java v1",
      requestId: "same-text-create-java"
    });

    expect(() =>
      store.saveResumeVersion({
        resumeId: java.id,
        baseVersionId: sre.versions[0]!.id,
        markdown: java.versions[0]!.markdown,
        requestId: "same-text-foreign-base"
      })
    ).toThrow(ResumeVersionConflictError);

    const javaV2 = store.saveResumeVersion({
      resumeId: java.id,
      baseVersionId: java.versions[0]!.id,
      markdown: "Java v2",
      requestId: "same-text-java-v2"
    });
    expect(() =>
      store.saveResumeVersion({
        resumeId: java.id,
        baseVersionId: java.versions[0]!.id,
        markdown: javaV2.markdown,
        requestId: "same-text-stale-base"
      })
    ).toThrow(ResumeVersionConflictError);
    expect(store.readResume(java.id).versions).toHaveLength(2);
  });

  it("replays committed creates and saves after a lost response without duplicates", async () => {
    const database = await openTestDatabase();
    const store = createResumeStore(database, {
      ownerId: "local-owner",
      now: () => 1_700_000_000_275
    });
    const createInput = {
      name: "网络重试",
      markdown: "v1",
      requestId: "lost-response-create"
    };

    const committedCreate = store.createResume(createInput);
    const replayedCreate = store.createResume(createInput);

    expect(replayedCreate).toEqual(committedCreate);
    expect(store.listResumes().resumes).toHaveLength(1);

    const saveInput = {
      resumeId: committedCreate.id,
      baseVersionId: committedCreate.versions[0]!.id,
      markdown: "v2",
      requestId: "lost-response-save"
    };
    const committedSave = store.saveResumeVersion(saveInput);
    const replayedSave = store.saveResumeVersion(saveInput);

    expect(replayedSave).toEqual(committedSave);
    expect(store.readResume(committedCreate.id)).toMatchObject({
      latestVersionId: committedSave.id,
      latestVersionNumber: 2,
      versions: [{ markdown: "v1" }, { markdown: "v2" }]
    });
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
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18
    ]);
    expect(migrationVersions[2]).toMatchObject({
      version: 3,
      name: "resume_library"
    });
    expect(migrationVersions[3]).toMatchObject({
      version: 4,
      name: "interviews_and_rounds"
    });
    expect(migrationVersions[4]).toMatchObject({
      version: 5,
      name: "round_exposure_and_generation_ownership"
    });
    expect(migrationVersions[5]).toMatchObject({
      version: 6,
      name: "round_route_changes"
    });
    expect(migrationVersions[6]).toMatchObject({
      version: 7,
      name: "round_reports_and_retests"
    });
    expect(migrationVersions[12]).toMatchObject({
      version: 13,
      name: "interview_rubric_version"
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

    database.transaction((connection) => {
      connection
        .prepare(`
          INSERT INTO resume_versions (
            id,
            resume_id,
            owner_id,
            version_number,
            base_version_id,
            markdown,
            source,
            created_at
          )
          VALUES (?, ?, ?, ?, NULL, ?, 'manual', ?)
        `)
        .run(
          "version_replace_probe",
          resume.id,
          "local-owner",
          99,
          "replace probe",
          1_700_000_000_301
        );
    });
    expect(
      database.connection.prepare("PRAGMA recursive_triggers").get()
    ).toEqual({ recursive_triggers: 1 });
    expect(() =>
      database.transaction((connection) => {
        connection
          .prepare(`
            INSERT OR REPLACE INTO resume_versions (
              id,
              resume_id,
              owner_id,
              version_number,
              base_version_id,
              markdown,
              source,
              created_at
            )
            VALUES (?, ?, ?, ?, NULL, ?, 'manual', ?)
          `)
          .run(
            "version_replace_probe",
            resume.id,
            "local-owner",
            99,
            "tampered",
            1_700_000_000_302
          );
      })
    ).toThrow(/append-only/i);
    expect(
      database.connection
        .prepare("SELECT markdown FROM resume_versions WHERE id = ?")
        .get("version_replace_probe")
    ).toEqual({ markdown: "replace probe" });
  });

  it("migrates interviews created before rubric versioning to v1", async () => {
    const dataDir = await createWorkspace();
    const database = await openTestDatabase(dataDir);
    const resumes = createResumeStore(database, {
      ownerId: "local-owner",
      now: () => 1_700_000_000_400
    });
    const resume = resumes.createResume({
      markdown: "# 合成简历\n\n- 旧面试迁移",
      name: "旧面试",
      requestId: "migration-rubric-resume"
    });
    database.connection
      .prepare(`
        INSERT INTO interviews (
          id,
          owner_id,
          resume_id,
          role,
          company,
          jd,
          compensation,
          initial_version_id,
          default_version_id,
          created_at,
          updated_at
        )
        VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?)
      `)
      .run(
        "interview_pre_rubric",
        "local-owner",
        resume.id,
        "旧版岗位",
        resume.latestVersionId,
        resume.latestVersionId,
        1_700_000_000_401,
        1_700_000_000_401
      );
    database.close();
    databases.delete(database);

    const legacy = new DatabaseSync(join(dataDir, "interviewall.sqlite"));
    try {
      legacy.exec(`
        ALTER TABLE interviews DROP COLUMN rubric_version;
        DELETE FROM schema_migrations WHERE version = 13;
      `);
    } finally {
      legacy.close();
    }

    const migrated = await openTestDatabase(dataDir);
    expect(
      migrated.connection
        .prepare(
          "SELECT rubric_version FROM interviews WHERE id = ?"
        )
        .get("interview_pre_rubric")
    ).toEqual({ rubric_version: 1 });
  });

  it("blocks a newly saved version after archive but replays pre-archive receipts", async () => {
    const database = await openTestDatabase();
    const store = createResumeStore(database, {
      ownerId: "local-owner",
      now: () => 1_700_000_000_350
    });
    const resume = store.createResume({
      name: "归档并发",
      markdown: "v1",
      requestId: "archive-concurrency-create"
    });
    const v2 = store.saveResumeVersion({
      resumeId: resume.id,
      baseVersionId: resume.versions[0]!.id,
      markdown: "v2",
      requestId: "archive-concurrency-v2"
    });
    store.archiveResume({
      resumeId: resume.id,
      requestId: "archive-concurrency-archive"
    });

    expect(
      store.saveResumeVersion({
        resumeId: resume.id,
        baseVersionId: resume.versions[0]!.id,
        markdown: v2.markdown,
        requestId: "archive-concurrency-v2"
      })
    ).toEqual(v2);
    let archiveRejection: unknown;
    try {
      store.saveResumeVersion({
        resumeId: resume.id,
        baseVersionId: v2.id,
        markdown: "late edit",
        requestId: "archive-concurrency-late"
      });
    } catch (error) {
      archiveRejection = error;
    }
    expect(archiveRejection).toMatchObject({
      status: 409,
      code: "RESUME_ARCHIVED"
    });
    expect(store.readResume(resume.id).versions).toHaveLength(2);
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

    const archivedSave = await call(
      server,
      "POST",
      `/api/resumes/${sreCreated.id}/versions`,
      {
        baseVersionId: concurrentVersions[0]!.id,
        markdown: "# 归档后迟到的保存",
        requestId: "http-save-archived"
      }
    );
    expect(archivedSave.status).toBe(409);
    expect(parseBody(archivedSave)).toMatchObject({
      error: { code: "RESUME_ARCHIVED" }
    });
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

  it("preserves nested Markdown list structure", () => {
    const markup = renderToStaticMarkup(
      createElement(MarkdownView, {
        markdown: [
          "- 平台可靠性",
          "  - 值班自动化",
          "  - 容量规划",
          "- 交付效率",
          "  - 发布流水线"
        ].join("\n")
      })
    );

    expect(markup).toMatch(
      /平台可靠性[\s\S]*<ul>[\s\S]*值班自动化[\s\S]*容量规划[\s\S]*<\/ul>/i
    );
    expect(markup).toMatch(
      /交付效率[\s\S]*<ul>[\s\S]*发布流水线[\s\S]*<\/ul>/i
    );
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

  it("reuses an ambiguous mutation request and payload until the payload changes", () => {
    const payload = { name: "合成简历", markdown: "v1" };
    const first = ensurePendingMutation(null, payload, () => "request-1");
    const replay = ensurePendingMutation(first, payload, () => "request-2");
    const changed = ensurePendingMutation(
      first,
      { ...payload, markdown: "v2" },
      () => "request-3"
    );

    expect(isAmbiguousMutationFailure(new TypeError("fetch failed"))).toBe(true);
    expect(
      isAmbiguousMutationFailure({
        status: 503,
        code: "INTERNAL_ERROR"
      })
    ).toBe(true);
    expect(
      isAmbiguousMutationFailure({
        status: 409,
        code: "RESUME_VERSION_CONFLICT"
      })
    ).toBe(false);
    expect(replay.requestId).toBe("request-1");
    expect(replay.payload).toEqual(payload);
    expect(changed.requestId).toBe("request-3");
  });

  it("guards save refetches and preserves edits typed while the request was in flight", () => {
    const latest = {
      id: "resume-1",
      name: "合成简历",
      latestVersionId: "version-2",
      latestVersionNumber: 2,
      createdAt: 1,
      updatedAt: 2,
      archivedAt: null,
      versions: [
        {
          id: "version-1",
          resumeId: "resume-1",
          versionNumber: 1,
          baseVersionId: null,
          markdown: "v1",
          source: "manual" as const,
          createdAt: 1
        },
        {
          id: "version-2",
          resumeId: "resume-1",
          versionNumber: 2,
          baseVersionId: "version-1",
          markdown: "v2",
          source: "manual" as const,
          createdAt: 2
        }
      ]
    } satisfies ResumeDetail;

    const preserved = reconcileSaveRefresh({
      requestedResumeId: "resume-1",
      activeResumeId: "resume-1",
      capturedDetailRevision: 4,
      activeDetailRevision: 4,
      submittedMarkdown: "v2",
      currentDraft: "v2\n- 请求期间继续编辑",
      capturedBeforeVersionId: "version-1",
      capturedAfterVersionId: "version-1",
      activeBeforeVersionId: "version-2",
      activeAfterVersionId: "version-1",
      savedVersionId: "version-2",
      latest
    });
    expect(preserved).toEqual({
      acceptDetail: true,
      preserveDraft: true,
      preserveComparison: true,
      baseVersionId: "version-2",
      beforeId: "version-1",
      afterId: "version-2",
      hasNewerVersion: false
    });

    expect(
      reconcileSaveRefresh({
        requestedResumeId: "resume-1",
        activeResumeId: "resume-2",
        capturedDetailRevision: 4,
        activeDetailRevision: 4,
        submittedMarkdown: "v2",
        currentDraft: "v2",
        capturedBeforeVersionId: "version-1",
        capturedAfterVersionId: "version-1",
        activeBeforeVersionId: "version-1",
        activeAfterVersionId: "version-1",
        savedVersionId: "version-2",
        latest
      }).acceptDetail
    ).toBe(false);
    expect(
      reconcileSaveRefresh({
        requestedResumeId: "resume-1",
        activeResumeId: "resume-1",
        capturedDetailRevision: 4,
        activeDetailRevision: 5,
        submittedMarkdown: "v2",
        currentDraft: "v2",
        capturedBeforeVersionId: "version-1",
        capturedAfterVersionId: "version-1",
        activeBeforeVersionId: "version-1",
        activeAfterVersionId: "version-1",
        savedVersionId: "version-2",
        latest
      }).acceptDetail
    ).toBe(false);
  });

  it("uses the freshly fetched latest version when conflict recovery finds another update", () => {
    const latest = {
      id: "resume-1",
      name: "合成简历",
      latestVersionId: "version-4",
      latestVersionNumber: 4,
      createdAt: 1,
      updatedAt: 4,
      archivedAt: null,
      versions: ["version-1", "version-2", "version-3", "version-4"].map(
        (id, index) => ({
          id,
          resumeId: "resume-1",
          versionNumber: index + 1,
          baseVersionId:
            index === 0 ? null : `version-${String(index).padStart(1, "0")}`,
          markdown: `v${index + 1}`,
          source: "manual" as const,
          createdAt: index + 1
        })
      )
    } satisfies ResumeDetail;

    expect(reconcileConflictRecovery(latest)).toEqual({
      baseVersionId: "version-4",
      beforeId: "version-3",
      afterId: "version-4"
    });
  });

  it("merges an offscreen resume mutation without replacing the active editor", () => {
    const aV1 = {
      id: "resume-a",
      name: "简历 A",
      latestVersionId: "a-v1",
      latestVersionNumber: 1,
      createdAt: 1,
      updatedAt: 1,
      archivedAt: null
    } satisfies ResumeSummary;
    const aV2 = {
      ...aV1,
      latestVersionId: "a-v2",
      latestVersionNumber: 2,
      updatedAt: 2,
      versions: [
        {
          id: "a-v1",
          resumeId: "resume-a",
          versionNumber: 1,
          baseVersionId: null,
          markdown: "A v1",
          source: "manual" as const,
          createdAt: 1
        },
        {
          id: "a-v2",
          resumeId: "resume-a",
          versionNumber: 2,
          baseVersionId: "a-v1",
          markdown: "A v2",
          source: "manual" as const,
          createdAt: 2
        }
      ]
    } satisfies ResumeDetail;
    const b = {
      id: "resume-b",
      name: "简历 B",
      latestVersionId: "b-v1",
      latestVersionNumber: 1,
      createdAt: 2,
      updatedAt: 2,
      archivedAt: null
    } satisfies ResumeSummary;
    const bDraft = "B 的未保存草稿";
    let activeResumeId = b.id;
    let activeDraft = bDraft;
    let resumes: ResumeSummary[] = [aV1, b];

    resumes = mergeDetailSummary(resumes, aV2);
    const saveDecision = reconcileSaveRefresh({
      requestedResumeId: aV1.id,
      activeResumeId,
      capturedDetailRevision: 7,
      activeDetailRevision: 7,
      submittedMarkdown: "A v2",
      currentDraft: "unused while offscreen",
      capturedBeforeVersionId: "a-v1",
      capturedAfterVersionId: "a-v1",
      activeBeforeVersionId: "b-v1",
      activeAfterVersionId: "b-v1",
      savedVersionId: "a-v2",
      latest: aV2
    });

    if (saveDecision.acceptDetail) {
      activeResumeId = aV2.id;
      activeDraft = aV2.versions[1]!.markdown;
    }

    expect(activeResumeId).toBe(b.id);
    expect(activeDraft).toBe(bDraft);
    expect(resumes.find((resume) => resume.id === aV1.id)).toMatchObject({
      latestVersionId: "a-v2",
      latestVersionNumber: 2,
      archivedAt: null
    });

    const aArchived = {
      ...aV2,
      updatedAt: 3,
      archivedAt: 3
    } satisfies ResumeDetail;
    resumes = mergeDetailSummary(resumes, aArchived);
    resumes = mergeDetailSummary(resumes, aV2);

    expect(resumes.filter((resume) => resume.archivedAt === null)).toEqual([b]);
    expect(resumes.filter((resume) => resume.archivedAt !== null)).toEqual([
      {
        id: "resume-a",
        name: "简历 A",
        latestVersionId: "a-v2",
        latestVersionNumber: 2,
        createdAt: 1,
        updatedAt: 3,
        archivedAt: 3
      }
    ]);
    expect(activeResumeId).toBe(b.id);
    expect(activeDraft).toBe(bDraft);
  });
});
