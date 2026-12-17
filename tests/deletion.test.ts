import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SqliteSessionStore } from "agent-passage";
import { afterEach, describe, expect, it } from "vitest";

import type {
  AnswerRequest,
  CreateInterviewRequest,
  CreateResumeRequest,
  DeleteInterviewResponse,
  DeleteResourceRequest,
  DeleteRoundResponse,
  Interview,
  InterviewListResponse,
  ModelCompletionRequest,
  ModelGateway,
  ResumeDetail,
  RoundDetail,
  StartRoundRequest
} from "../packages/contracts/src/index.js";
import { LOCAL_OWNER_ID } from "../apps/service/src/db.js";
import { startServer, type LocalServer } from "../apps/service/src/server.js";

const INTRO = "请介绍与本岗位最相关的项目经历。";

class BlockingQuestionModel implements ModelGateway {
  questionStarted: Promise<void>;
  onAbort: (() => void) | undefined;
  private signalQuestionStarted: (() => void) | undefined;
  private releaseQuestion: (() => void) | undefined;

  constructor() {
    this.questionStarted = new Promise<void>((resolve) => {
      this.signalQuestionStarted = resolve;
    });
  }

  async complete(
    input: ModelCompletionRequest,
    signal: AbortSignal
  ): Promise<string> {
    const context = JSON.parse(
      input.messages[1]?.content ?? "{}"
    ) as { task?: string };
    if (input.purpose === "intro" && context.task === "interview_intro") {
      return JSON.stringify({ text: INTRO, version: 1 });
    }
    if (input.purpose === "plan" && context.task === "interview_plan") {
      return JSON.stringify({
        version: 1,
        topics: [
          {
            id: "topic_blocked",
            title: "阻塞回调",
            objective: "验证删除期间的回调安全"
          }
        ]
      });
    }
    if (input.purpose === "question") {
      this.signalQuestionStarted!();
      await new Promise<void>((resolve, reject) => {
        this.releaseQuestion = resolve;
        signal.addEventListener(
          "abort",
          () => {
            this.onAbort?.();
            reject(new Error("synthetic question aborted"));
          },
          { once: true }
        );
      });
      return JSON.stringify({
        version: 1,
        action: "ask",
        topicId: "topic_blocked",
        kind: "question",
        followUpNumber: 0,
        text: "请说明一个被删除中的合成问题。"
      });
    }
    throw new Error(`Unexpected purpose: ${input.purpose}`);
  }

  unblock(): void {
    this.releaseQuestion?.();
  }
}

interface Fixture {
  dataDir: string;
  databasePath: string;
  interview: Interview;
  resume: ResumeDetail;
  server: LocalServer;
}

interface SyntheticRound {
  id: string;
  interviewId: string;
  parentRoundId: string | null;
  versionId: string;
}

const servers = new Set<LocalServer>();
const directories: string[] = [];

async function callJson<T>(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown
): Promise<{ status: number; data: T }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers:
      body === undefined
        ? undefined
        : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return {
    status: response.status,
    data: (await response.json()) as T
  };
}

async function waitFor<T>(
  operation: () => Promise<T>,
  predicate: (value: T) => boolean,
  label: string
): Promise<T> {
  const deadline = Date.now() + 4_000;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await operation();
    if (predicate(last)) {
      return last;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`${label} timed out: ${JSON.stringify(last)}`);
}

async function startFixture(
  modelGateway: ModelGateway = new BlockingQuestionModel()
): Promise<Fixture> {
  const dataDir = await mkdtemp(join(tmpdir(), "interviewall-deletion-"));
  directories.push(dataDir);
  const server = await startServer({
    dataDir,
    port: 0,
    modelGateway,
    voiceSweepIntervalMs: 0
  });
  servers.add(server);
  const resumeResponse = await callJson<ResumeDetail>(
    server.origin,
    "POST",
    "/api/resumes",
    {
      name: "删除测试简历",
      markdown: "# 合成候选人\n\n只用于删除测试。",
      requestId: "create-deletion-resume"
    } satisfies CreateResumeRequest
  );
  expect(resumeResponse.status).toBe(201);
  const interviewResponse = await callJson<Interview>(
    server.origin,
    "POST",
    "/api/interviews",
    {
      resumeId: resumeResponse.data.id,
      role: "删除测试工程师",
      requestId: "create-deletion-interview"
    } satisfies CreateInterviewRequest
  );
  expect(interviewResponse.status).toBe(201);
  return {
    dataDir,
    databasePath: join(dataDir, "interviewall.sqlite"),
    interview: interviewResponse.data,
    resume: resumeResponse.data,
    server
  };
}

function openAuditDatabase(path: string): DatabaseSync {
  const database = new DatabaseSync(path);
  database.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  return database;
}

function insertRound(
  database: DatabaseSync,
  round: SyntheticRound,
  timestamp: number
): void {
  const resumeId = (
    database
      .prepare("SELECT resume_id FROM interviews WHERE id = ?")
      .get(round.interviewId) as { resume_id: string }
  ).resume_id;
  const formalNumber = round.parentRoundId === null
    ? (
        database
          .prepare(
            `SELECT COALESCE(MAX(formal_number), 0) + 1 AS value
             FROM interview_rounds
             WHERE interview_id = ? AND parent_round_id IS NULL`
          )
          .get(round.interviewId) as { value: number }
      ).value
    : (
        database
          .prepare("SELECT formal_number FROM interview_rounds WHERE id = ?")
          .get(round.parentRoundId) as { formal_number: number }
      ).formal_number;
  database
    .prepare(`
      INSERT INTO interview_rounds (
        id,
        owner_id,
        interview_id,
        round_type,
        formal_number,
        parent_round_id,
        snapshot_version_id,
        history_base_version_id,
        previous_formal_round_id,
        route_connection_id,
        route_model,
        conversation_id,
        ignore_history,
        status,
        paused_from_status,
        current_prompt_id,
        plan_generated_at,
        started_at,
        timing_started_at,
        ended_at,
        paused_at,
        paused_total_ms,
        state_version,
        created_at,
        updated_at
      )
      VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'synthetic', 'synthetic-model',
        ?, 0, 'ended', NULL, NULL, ?, ?, ?, ?, NULL, 0, 1, ?, ?
      )
    `)
    .run(
      round.id,
      LOCAL_OWNER_ID,
      round.interviewId,
      round.parentRoundId === null ? "formal" : "retest",
      formalNumber,
      round.parentRoundId,
      round.versionId,
      round.versionId,
      `conversation_${round.id}`,
      timestamp,
      timestamp,
      timestamp,
      timestamp,
      timestamp,
      timestamp
    );
  const topicId = `topic_${round.id}`;
  const promptId = `prompt_${round.id}`;
  database
    .prepare(`
      INSERT INTO round_topics (
        id, owner_id, round_id, ordinal, title, objective, created_at
      )
      VALUES (?, ?, ?, 1, '合成主题', '验证级联删除', ?)
    `)
    .run(topicId, LOCAL_OWNER_ID, round.id, timestamp);
  database
    .prepare(`
      INSERT INTO round_prompts (
        id, owner_id, round_id, topic_id, ordinal, kind, source, text,
        status, shown_at, submitted_at, prompt_paused_at,
        prompt_paused_total_ms, elapsed_ms, created_at
      )
      VALUES (?, ?, ?, ?, 1, 'question', 'model', '合成问题',
        'answered', ?, ?, NULL, 0, 1000, ?)
    `)
    .run(
      promptId,
      LOCAL_OWNER_ID,
      round.id,
      topicId,
      timestamp,
      timestamp + 1_000,
      timestamp
    );
  database
    .prepare(`
      INSERT INTO round_answers (
        id, owner_id, round_id, prompt_id, topic_id, text, input_mode,
        voice_draft_id, shown_at, submitted_at, elapsed_ms, timing_json,
        created_at
      )
      VALUES (?, ?, ?, ?, ?, '合成回答', 'text', NULL, ?, ?, 1000, ?, ?)
    `)
    .run(
      `answer_${round.id}`,
      LOCAL_OWNER_ID,
      round.id,
      promptId,
      topicId,
      timestamp,
      timestamp + 1_000,
      JSON.stringify({ mode: "text", totalMs: 1000, pausedMs: 0 }),
      timestamp
    );
  database
    .prepare(`
      INSERT INTO round_prompt_pauses (
        id, owner_id, round_id, prompt_id, started_at, ended_at, created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
    .run(
      `pause_${round.id}`,
      LOCAL_OWNER_ID,
      round.id,
      promptId,
      timestamp,
      timestamp + 100,
      timestamp
    );
  database
    .prepare(`
      INSERT INTO round_generation_jobs (
        round_id, owner_id, stage, status, topic_id, after_prompt_id,
        request_id, token, owner_instance_id, lease_expires_at, attempt,
        last_error, updated_at
      )
      VALUES (?, ?, 'question', 'cancelled', ?, NULL, ?, NULL, NULL,
        NULL, 1, NULL, ?)
    `)
    .run(
      round.id,
      LOCAL_OWNER_ID,
      topicId,
      `generation_${round.id}`,
      timestamp
    );
  database
    .prepare(`
      INSERT INTO round_reports (
        round_id, owner_id, status, request_id, conversation_id,
        assessment_connection_id, assessment_model, token,
        owner_instance_id, lease_expires_at, attempt, last_error,
        report_json, created_at, updated_at
      )
      VALUES (?, ?, 'pending', ?, ?, 'synthetic', 'synthetic-model',
        NULL, NULL, NULL, 0, NULL, NULL, ?, ?)
    `)
    .run(
      round.id,
      LOCAL_OWNER_ID,
      `report_request_${round.id}`,
      `report_conversation_${round.id}`,
      timestamp,
      timestamp
    );
  database
    .prepare(`
      INSERT INTO optimization_drafts (
        id, owner_id, resume_id, interview_id, round_id, base_version_id,
        source_version_id, route_connection_id, route_model,
        conversation_id, request_id, status, revision, attempt,
        generated_markdown, markdown, evidence_json, report_json,
        committed_version_id, last_error, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, NULL, 'synthetic', 'synthetic-model',
        ?, ?, 'ready', 1, 1, '# 合成草稿', '# 合成草稿', '[]', NULL,
        NULL, NULL, ?, ?)
    `)
    .run(
      `draft_${round.id}`,
      LOCAL_OWNER_ID,
      resumeId,
      round.interviewId,
      round.id,
      round.versionId,
      `optimization_conversation_${round.id}`,
      `optimization_request_${round.id}`,
      timestamp,
      timestamp
    );
}

async function insertVoiceDraft(
  database: DatabaseSync,
  dataDir: string,
  roundId: string,
  timestamp: number
): Promise<{ draftId: string; fileName: string; filePath: string }> {
  const draftId = `draft_voice_${roundId}`;
  const fileName = `${draftId}.wav`;
  const audioDirectory = join(dataDir, "voice-audio");
  const filePath = join(audioDirectory, fileName);
  await mkdir(audioDirectory, { recursive: true });
  await writeFile(filePath, Buffer.from("synthetic audio"));
  database
    .prepare(`
      INSERT INTO voice_drafts (
        id, owner_id, round_id, prompt_id, request_id, request_hash,
        status, revision, content_type, audio_bytes, recording_duration_ms,
        audio_available, audio_file_name, transcript, uploaded_at,
        expires_at, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, 'hash', 'submitted', 1, 'audio/wav', 15,
        1000, 1, ?, '合成转写', ?, ?, ?, ?)
    `)
    .run(
      draftId,
      LOCAL_OWNER_ID,
      roundId,
      `prompt_${roundId}`,
      `voice_request_${roundId}`,
      fileName,
      timestamp,
      timestamp + 60_000,
      timestamp,
      timestamp
    );
  return { draftId, fileName, filePath };
}

function insertReceipt(
  database: DatabaseSync,
  operation: string,
  requestId: string,
  result: unknown,
  timestamp: number
): void {
  database
    .prepare(`
      INSERT INTO request_receipts (
        owner_id, operation, request_id, request_hash, result_json, created_at
      )
      VALUES (?, ?, ?, 'hash', ?, ?)
    `)
    .run(
      LOCAL_OWNER_ID,
      operation,
      requestId,
      JSON.stringify(result),
      timestamp
    );
}

function countForRounds(
  database: DatabaseSync,
  table: string,
  roundIds: readonly string[]
): number {
  if (roundIds.length === 0) {
    return 0;
  }
  const placeholders = roundIds.map(() => "?").join(", ");
  return (
    database
      .prepare(
        `SELECT COUNT(*) AS value FROM ${table} WHERE round_id IN (${placeholders})`
      )
      .get(...roundIds) as { value: number }
  ).value;
}

afterEach(async () => {
  await Promise.all([...servers].map((server) => server.close()));
  servers.clear();
  await Promise.all(
    directories.splice(0).map((directory) =>
      rm(directory, { force: true, maxRetries: 3, recursive: true })
    )
  );
});

describe("server deletion contract", () => {
  it("retries SDK cleanup after restart and preserves unrelated sessions", async () => {
    const fixture = await startFixture();
    const round = {
      id: "round_sdk_delete",
      interviewId: fixture.interview.id,
      parentRoundId: null,
      versionId: fixture.resume.latestVersionId
    };
    const audit = openAuditDatabase(fixture.databasePath);
    const sdkStore = new SqliteSessionStore(join(fixture.dataDir, "agent-passage.sqlite"));
    const key = (sessionId: string) => ({ projectId: "interviewall", sessionId });
    const busy = key(`report_conversation_${round.id}`);
    const sessions = [
      `conversation_${round.id}`,
      `optimization_conversation_${round.id}`,
      "previous-session"
    ];
    try {
      insertRound(audit, round, 1000);
      audit.prepare(`
        INSERT INTO round_route_changes (
          id, owner_id, round_id, request_id, from_connection_id, from_model,
          to_connection_id, to_model, previous_conversation_id, conversation_id, changed_at
        ) VALUES ('switch', ?, ?, 'route-change', 'a', 'old', 'b', 'new', 'previous-session', ?, 1001)
      `).run(LOCAL_OWNER_ID, round.id, `conversation_${round.id}`);
      for (const id of [...sessions, "unrelated", busy.sessionId]) {
        await sdkStore.create(key(id), {
          historyVersion: "v1", messages: [], nativeBindings: [],
          requests: id === busy.sessionId
            ? [{ id: "running", owner: "another-service", expires: Date.now() + 60_000, status: "sent" }]
            : [],
          toolExecutions: [], compressionRecords: [], catalogSnapshots: []
        });
      }
      const deleted = await callJson<DeleteInterviewResponse>(
        fixture.server.origin, "DELETE", `/api/interviews/${fixture.interview.id}`,
        { requestId: "delete-sdk-interview" }
      );
      expect(deleted.status).toBe(200);
      for (const id of sessions) expect(await sdkStore.get(key(id))).toBeUndefined();
      expect(await sdkStore.get(key("unrelated"))).toBeDefined();
      await fixture.server.close();
      servers.delete(fixture.server);
      expect(audit.prepare("SELECT session_id FROM pending_session_deletions").all())
        .toEqual([{ session_id: busy.sessionId }]);
      const active = await sdkStore.get(busy);
      expect(active).toBeDefined();
      await sdkStore.update(busy, active!.revision, { requests: { deleteIds: ["running"] } });
      const reopened = await startServer({ dataDir: fixture.dataDir, port: 0 });
      servers.add(reopened);
      expect(await sdkStore.get(busy)).toBeUndefined();
      expect(await sdkStore.get(key("unrelated"))).toBeDefined();
      expect(audit.prepare("SELECT * FROM pending_session_deletions").all()).toEqual([]);
    } finally {
      audit.close();
      sdkStore.close();
    }
  });

  it("deletes a round subtree, round-scoped data, audio, and stale receipts", async () => {
    const fixture = await startFixture();
    const database = openAuditDatabase(fixture.databasePath);
    const target: SyntheticRound = {
      id: "round_target_parent",
      interviewId: fixture.interview.id,
      parentRoundId: null,
      versionId: fixture.resume.latestVersionId
    };
    const child: SyntheticRound = {
      id: "round_target_child",
      interviewId: fixture.interview.id,
      parentRoundId: target.id,
      versionId: fixture.resume.latestVersionId
    };
    const grandchild: SyntheticRound = {
      id: "round_target_grandchild",
      interviewId: fixture.interview.id,
      parentRoundId: child.id,
      versionId: fixture.resume.latestVersionId
    };
    const sibling: SyntheticRound = {
      id: "round_target_sibling",
      interviewId: fixture.interview.id,
      parentRoundId: null,
      versionId: fixture.resume.latestVersionId
    };
    try {
      for (const [index, round] of [
        target,
        child,
        grandchild,
        sibling
      ].entries()) {
        insertRound(database, round, 1_000 + index * 100);
        await insertVoiceDraft(
          database,
          fixture.dataDir,
          round.id,
          1_000 + index * 100
        );
        insertReceipt(
          database,
          "answer_prompt",
          `answer_request_${round.id}`,
          {
            id: round.id,
            interviewId: round.interviewId
          },
          1_000 + index * 100
        );
      }
      insertReceipt(
        database,
        "start_retest",
        "start_retest_child",
        { id: child.id, interviewId: target.interviewId },
        1_100
      );
      const sharedRequestId = `generation_${target.id}`;
      insertReceipt(
        database,
        "answer_prompt",
        sharedRequestId,
        { id: target.id, interviewId: target.interviewId },
        1_200
      );
      insertReceipt(
        database,
        "skip_prompt",
        sharedRequestId,
        { id: sibling.id, interviewId: sibling.interviewId },
        1_201
      );
      insertReceipt(
        database,
        "answer_prompt",
        "surviving-answer-with-target-text",
        {
          id: sibling.id,
          interviewId: sibling.interviewId,
          text: target.id
        },
        1_202
      );
      insertReceipt(
        database,
        "save_resume_version",
        "surviving-resume-version",
        {
          id: fixture.resume.latestVersionId,
          resumeId: fixture.resume.id,
          markdown: target.id
        },
        1_203
      );
    } finally {
      database.close();
    }

    const deleted = await callJson<DeleteRoundResponse>(
      fixture.server.origin,
      "DELETE",
      `/api/rounds/${target.id}`,
      {
        requestId: "delete-round-parent"
      } satisfies DeleteResourceRequest
    );
    expect(deleted.status, JSON.stringify(deleted.data)).toBe(200);
    expect(deleted.data).toEqual({
      roundId: target.id,
      interviewId: fixture.interview.id,
      deletedRoundIds: expect.arrayContaining([
        target.id,
        child.id,
        grandchild.id
      ])
    });
    expect(deleted.data.deletedRoundIds).not.toContain(sibling.id);

    const replay = await callJson<DeleteRoundResponse>(
      fixture.server.origin,
      "DELETE",
      `/api/rounds/${target.id}`,
      { requestId: "delete-round-parent" } satisfies DeleteResourceRequest
    );
    expect(replay.status).toBe(200);
    expect(replay.data).toEqual(deleted.data);

    const missing = await callJson<Record<string, unknown>>(
      fixture.server.origin,
      "GET",
      `/api/rounds/${child.id}`
    );
    expect(missing.status).toBe(404);
    const surviving = await callJson<RoundDetail>(
      fixture.server.origin,
      "GET",
      `/api/rounds/${sibling.id}`
    );
    expect(surviving.status).toBe(200);
    const interview = await callJson<Interview>(
      fixture.server.origin,
      "GET",
      `/api/interviews/${fixture.interview.id}`
    );
    expect(interview.status).toBe(200);
    const resume = await callJson<ResumeDetail>(
      fixture.server.origin,
      "GET",
      `/api/resumes/${fixture.resume.id}`
    );
    expect(resume.status).toBe(200);
    expect(resume.data.versions).toHaveLength(1);

    const audit = openAuditDatabase(fixture.databasePath);
    try {
      const deletedIds = [target.id, child.id, grandchild.id];
      for (const table of [
        "round_topics",
        "round_prompts",
        "round_answers",
        "round_prompt_pauses",
        "round_generation_jobs",
        "round_reports",
        "optimization_drafts",
        "voice_drafts"
      ]) {
        expect(countForRounds(audit, table, deletedIds), table).toBe(0);
      }
      expect(
        (
          audit
            .prepare(
              "SELECT COUNT(*) AS value FROM interview_rounds WHERE id = ?"
            )
            .get(sibling.id) as { value: number }
        ).value
      ).toBe(1);
      for (const [operation, requestId] of [
        ["skip_prompt", `generation_${target.id}`],
        ["answer_prompt", "surviving-answer-with-target-text"],
        ["save_resume_version", "surviving-resume-version"]
      ] as const) {
        expect(
          (
            audit
              .prepare(
                `SELECT COUNT(*) AS value
                 FROM request_receipts
                 WHERE operation = ? AND request_id = ?`
              )
              .get(operation, requestId) as { value: number }
          ).value,
          `${operation}:${requestId}`
        ).toBe(1);
      }
      expect(
        (
          audit
            .prepare(
              "SELECT COUNT(*) AS value FROM resumes WHERE id = ?"
            )
            .get(fixture.resume.id) as { value: number }
        ).value
      ).toBe(1);
      expect(() =>
        audit
          .prepare("DELETE FROM round_answers WHERE round_id = ?")
          .run(sibling.id)
      ).toThrow(/round answers are append-only/);
      expect(
        (
          audit
            .prepare(
              `SELECT COUNT(*) AS value
               FROM request_receipts
               WHERE request_id IN (?, ?, ?)`
            )
            .get(
              `answer_request_${target.id}`,
              `answer_request_${child.id}`,
              "start_retest_child"
            ) as { value: number }
        ).value
      ).toBe(0);
      expect(
        (
          audit
            .prepare(
              `SELECT COUNT(*) AS value
               FROM request_receipts
               WHERE operation = 'delete_round'
                 AND request_id = 'delete-round-parent'`
            )
            .get() as { value: number }
        ).value
      ).toBe(1);
    } finally {
      audit.close();
    }

    for (const round of [target, child, grandchild]) {
      await expect(
        access(
          join(
            fixture.dataDir,
            "voice-audio",
            `draft_voice_${round.id}.wav`
          )
        )
      ).rejects.toMatchObject({ code: "ENOENT" });
    }
    await expect(
      access(
        join(
          fixture.dataDir,
          "voice-audio",
          `draft_voice_${sibling.id}.wav`
        )
      )
    ).resolves.toBeUndefined();
  });

  it("deletes an entire interview while preserving its shared resume and other interviews", async () => {
    const fixture = await startFixture();
    const otherResponse = await callJson<Interview>(
      fixture.server.origin,
      "POST",
      "/api/interviews",
      {
        resumeId: fixture.resume.id,
        role: "保留面试",
        requestId: "create-surviving-interview"
      } satisfies CreateInterviewRequest
    );
    expect(otherResponse.status).toBe(201);
    const target: SyntheticRound = {
      id: "round_interview_target",
      interviewId: fixture.interview.id,
      parentRoundId: null,
      versionId: fixture.resume.latestVersionId
    };
    const child: SyntheticRound = {
      id: "round_interview_child",
      interviewId: fixture.interview.id,
      parentRoundId: target.id,
      versionId: fixture.resume.latestVersionId
    };
    const otherRound: SyntheticRound = {
      id: "round_interview_survivor",
      interviewId: otherResponse.data.id,
      parentRoundId: null,
      versionId: fixture.resume.latestVersionId
    };
    const database = openAuditDatabase(fixture.databasePath);
    try {
      for (const round of [target, child, otherRound]) {
        insertRound(database, round, 10_000);
      }
    } finally {
      database.close();
    }

    const deleted = await callJson<DeleteInterviewResponse>(
      fixture.server.origin,
      "DELETE",
      `/api/interviews/${fixture.interview.id}`,
      { requestId: "delete-interview" } satisfies DeleteResourceRequest
    );
    expect(deleted.status, JSON.stringify(deleted.data)).toBe(200);
    expect(deleted.data.interviewId).toBe(fixture.interview.id);
    expect(deleted.data.deletedRoundIds).toEqual(
      expect.arrayContaining([target.id, child.id])
    );
    expect(deleted.data.deletedRoundIds).not.toContain(otherRound.id);

    const targetRead = await callJson<Record<string, unknown>>(
      fixture.server.origin,
      "GET",
      `/api/interviews/${fixture.interview.id}`
    );
    expect(targetRead.status).toBe(404);
    const remaining = await callJson<InterviewListResponse>(
      fixture.server.origin,
      "GET",
      "/api/interviews"
    );
    expect(remaining.status).toBe(200);
    expect(remaining.data.interviews.map((item) => item.id)).toEqual([
      otherResponse.data.id
    ]);
    const resume = await callJson<ResumeDetail>(
      fixture.server.origin,
      "GET",
      `/api/resumes/${fixture.resume.id}`
    );
    expect(resume.status).toBe(200);
    expect(resume.data.versions).toHaveLength(1);

    const audit = openAuditDatabase(fixture.databasePath);
    try {
      expect(
        (
          audit
            .prepare(
              "SELECT COUNT(*) AS value FROM interviews WHERE id = ?"
            )
            .get(fixture.interview.id) as { value: number }
        ).value
      ).toBe(0);
      expect(
        (
          audit
            .prepare(
              "SELECT COUNT(*) AS value FROM interview_rounds WHERE interview_id = ?"
            )
            .get(fixture.interview.id) as { value: number }
        ).value
      ).toBe(0);
      expect(
        (
          audit
            .prepare(
              "SELECT COUNT(*) AS value FROM interview_rounds WHERE id = ?"
            )
            .get(otherRound.id) as { value: number }
        ).value
      ).toBe(1);
      expect(
        (
          audit
            .prepare(
              "SELECT COUNT(*) AS value FROM resumes WHERE id = ?"
            )
            .get(fixture.resume.id) as { value: number }
        ).value
      ).toBe(1);
      expect(
        (
          audit
            .prepare(
              "SELECT COUNT(*) AS value FROM resume_versions WHERE resume_id = ?"
            )
            .get(fixture.resume.id) as { value: number }
        ).value
      ).toBe(1);
    } finally {
      audit.close();
    }
  });

  it("rejects deletion through a request ID already used for another resource", async () => {
    const fixture = await startFixture();
    const database = openAuditDatabase(fixture.databasePath);
    const first: SyntheticRound = {
      id: "round_request_first",
      interviewId: fixture.interview.id,
      parentRoundId: null,
      versionId: fixture.resume.latestVersionId
    };
    const second: SyntheticRound = {
      id: "round_request_second",
      interviewId: fixture.interview.id,
      parentRoundId: null,
      versionId: fixture.resume.latestVersionId
    };
    try {
      insertRound(database, first, 20_000);
      insertRound(database, second, 20_100);
    } finally {
      database.close();
    }
    const deleted = await callJson<DeleteRoundResponse>(
      fixture.server.origin,
      "DELETE",
      `/api/rounds/${first.id}`,
      { requestId: "delete-reused-request" }
    );
    expect(deleted.status).toBe(200);
    const reused = await callJson<{ error: { code: string } }>(
      fixture.server.origin,
      "DELETE",
      `/api/rounds/${second.id}`,
      { requestId: "delete-reused-request" }
    );
    expect(reused.status).toBe(409);
    expect(reused.data.error.code).toBe("REQUEST_ID_REUSED");
  });

  it("aborts a question callback when a second service deletes the shared round", async () => {
    const model = new BlockingQuestionModel();
    const fixture = await startFixture(model);
    const started = await callJson<RoundDetail>(
      fixture.server.origin,
      "POST",
      `/api/interviews/${fixture.interview.id}/rounds`,
      {
        route: {
          connectionId: "synthetic",
          model: "synthetic-model"
        },
        ignoreHistory: false,
        requestId: "start-delete-during-callback"
      } satisfies StartRoundRequest
    );
    expect(started.status).toBe(201);
    const abortedRoundCounts: number[] = [];
    model.onAbort = () => {
      const audit = openAuditDatabase(fixture.databasePath);
      try {
        abortedRoundCounts.push(
          (
            audit
              .prepare(
                "SELECT COUNT(*) AS value FROM interview_rounds WHERE id = ?"
              )
              .get(started.data.id) as { value: number }
          ).value
        );
      } finally {
        audit.close();
      }
    };
    const intro = await waitFor(
      () =>
        callJson<RoundDetail>(
          fixture.server.origin,
          "GET",
          `/api/rounds/${started.data.id}`
        ),
      (response) =>
        response.data.status === "awaiting_intro" &&
        response.data.currentPrompt?.kind === "intro",
      "generated intro"
    );
    const rejections: unknown[] = [];
    const onUnhandled = (error: unknown): void => {
      rejections.push(error);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const answerResponse = fetch(
        `${fixture.server.origin}/api/rounds/${intro.data.id}/prompts/${intro.data.currentPrompt!.id}/answer`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            text: "合成自我介绍",
            input: { mode: "text" },
            requestId: "answer-delete-during-callback"
          } satisfies AnswerRequest)
        }
      );
      await model.questionStarted;
      const second = await startServer({
        dataDir: fixture.dataDir,
        port: 0,
        modelGateway: new BlockingQuestionModel(),
        voiceSweepIntervalMs: 0
      });
      servers.add(second);
      const deleted = await callJson<DeleteRoundResponse>(
        second.origin,
        "DELETE",
        `/api/rounds/${intro.data.id}`,
        { requestId: "delete-during-model-callback" }
      );
      expect(deleted.status, JSON.stringify(deleted.data)).toBe(200);
      await waitFor(
        async () => abortedRoundCounts,
        (counts) => counts.length > 0,
        "cross-service callback cancellation"
      );
      expect(abortedRoundCounts).toEqual([0]);
      const pending = await answerResponse;
      expect([404, 409]).toContain(pending.status);
      await pending.text();
      await second.close();
      servers.delete(second);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(rejections).toEqual([]);
    } finally {
      model.unblock();
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
