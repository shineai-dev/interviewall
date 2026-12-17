import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import type {
  DeleteInterviewResponse,
  DeleteResourceRequest,
  DeleteRoundResponse
} from "../../../packages/contracts/src/index.js";
import type { LocalDatabase } from "./db.js";
import type { OptimizationStore } from "./optimization.js";
import type { ReportStore } from "./reports.js";
import type { RoundStore } from "./rounds.js";
import { readClock, type Clock } from "./timing.js";
import type {
  AudioFileRemovalCandidate,
  VoiceDraftStore
} from "./transcription.js";

interface ReceiptRow {
  operation: string;
  request_hash: string;
  result_json: string;
}

interface DeletionPlan {
  audioFiles: AudioFileRemovalCandidate[];
  interviewId: string;
  optimizationDraftIds: string[];
  previousFormalRoundId: string | null;
  resumeId: string;
  roundIds: string[];
  voiceDraftIds: string[];
}

const ROUND_RECEIPT_OPERATIONS = new Set([
  "answer_prompt",
  "finish_round",
  "pause_round",
  "resume_round",
  "skip_prompt",
  "start_retest",
  "start_round",
  "switch_round_route"
]);

export interface DeletionStoreOptions {
  deleteSession: (id: string) => Promise<void>;
  ownerId: string;
  rounds: RoundStore;
  reports: ReportStore;
  optimization: OptimizationStore;
  voiceDrafts: VoiceDraftStore;
  now?: Clock;
}

export type DeletionServiceErrorCode =
  | "INVALID_DELETION_INPUT"
  | "INTERVIEW_NOT_FOUND"
  | "ROUND_NOT_FOUND"
  | "REQUEST_ID_REUSED";

export class DeletionServiceError extends Error {
  constructor(
    readonly status: number,
    readonly code: DeletionServiceErrorCode,
    message: string
  ) {
    super(message);
    this.name = "DeletionServiceError";
  }
}

function assertRequestId(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new DeletionServiceError(
      400,
      "INVALID_DELETION_INPUT",
      "requestId must be a non-empty string"
    );
  }
  if (value.length > 200) {
    throw new DeletionServiceError(
      400,
      "INVALID_DELETION_INPUT",
      "requestId must not exceed 200 characters"
    );
  }
}

function placeholders(values: readonly string[]): string {
  return values.map(() => "?").join(", ");
}

function hashRequest(value: { id: string; resource: "interview" | "round" }): string {
  return createHash("sha256")
    .update(JSON.stringify(value), "utf8")
    .digest("hex");
}

export class DeletionStore {
  private readonly now: Clock;
  private retry?: NodeJS.Timeout;
  private pending = Promise.resolve();
  private closed = false;

  constructor(
    private readonly database: LocalDatabase,
    private readonly options: DeletionStoreOptions
  ) {
    this.now = options.now ?? Date.now;
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.retry);
    await this.pending;
  }

  flushSessions(): Promise<void> {
    this.pending = this.pending.then(async () => {
      if (this.closed) return;
      const db = this.database.connection;
      const rows = db.prepare(
        "SELECT session_id FROM pending_session_deletions WHERE owner_id = ?"
      ).all(this.options.ownerId);
      for (const row of rows) {
        const id = String(row.session_id);
        try {
          await this.options.deleteSession(id);
          db.prepare("DELETE FROM pending_session_deletions WHERE owner_id = ? AND session_id = ?")
            .run(this.options.ownerId, id);
        } catch {
          // An in-flight turn in another process may still own the session.
          this.scheduleRetry();
        }
      }
    }).catch(() => this.scheduleRetry());
    return this.pending;
  }

  private scheduleRetry(): void {
    if (this.closed || this.retry) return;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      void this.flushSessions();
    }, 15_000);
    this.retry.unref();
  }

  async deleteRound(
    roundId: string,
    input: DeleteResourceRequest
  ): Promise<DeleteRoundResponse> {
    this.assertResourceId(roundId, "roundId");
    assertRequestId(input.requestId);
    const operation = "delete_round";
    const requestHash = hashRequest({ resource: "round", id: roundId });

    const result = this.database.transaction((database) => {
      const replay = this.readReplay(
        database,
        operation,
        input.requestId,
        requestHash
      );
      if (replay) {
        return {
          replay: JSON.parse(replay.result_json) as DeleteRoundResponse,
          plan: undefined
        };
      }
      const plan = this.readRoundPlan(database, roundId);
      const response: DeleteRoundResponse = {
        roundId,
        interviewId: plan.interviewId,
        deletedRoundIds: [...plan.roundIds]
      };
      this.deleteRounds(database, plan, false);
      this.cleanupReceipts(database, plan, false);
      this.writeReceipt(
        database,
        operation,
        input.requestId,
        requestHash,
        response
      );
      return { replay: undefined, plan, response };
    });

    if (result.replay) {
      return result.replay;
    }
    this.cancelCallbacks(result.plan);
    await this.flushSessions();
    await this.options.voiceDrafts.removeAudioFiles(result.plan.audioFiles);
    return result.response;
  }

  async deleteInterview(
    interviewId: string,
    input: DeleteResourceRequest
  ): Promise<DeleteInterviewResponse> {
    this.assertResourceId(interviewId, "interviewId");
    assertRequestId(input.requestId);
    const operation = "delete_interview";
    const requestHash = hashRequest({ resource: "interview", id: interviewId });

    const result = this.database.transaction((database) => {
      const replay = this.readReplay(
        database,
        operation,
        input.requestId,
        requestHash
      );
      if (replay) {
        return {
          replay: JSON.parse(replay.result_json) as DeleteInterviewResponse,
          plan: undefined
        };
      }
      const plan = this.readInterviewPlan(database, interviewId);
      const response: DeleteInterviewResponse = {
        interviewId,
        resumeId: plan.resumeId,
        deletedRoundIds: [...plan.roundIds]
      };
      this.deleteRounds(database, plan, true);
      database
        .prepare("DELETE FROM interviews WHERE id = ? AND owner_id = ?")
        .run(interviewId, this.options.ownerId);
      this.cleanupReceipts(database, plan, true);
      this.writeReceipt(
        database,
        operation,
        input.requestId,
        requestHash,
        response
      );
      return { replay: undefined, plan, response };
    });

    if (result.replay) {
      return result.replay;
    }
    this.cancelCallbacks(result.plan);
    await this.flushSessions();
    await this.options.voiceDrafts.removeAudioFiles(result.plan.audioFiles);
    return result.response;
  }

  private assertResourceId(value: unknown, field: string): asserts value is string {
    if (typeof value !== "string" || value.trim().length === 0) {
      throw new DeletionServiceError(
        400,
        "INVALID_DELETION_INPUT",
        `${field} must be a non-empty string`
      );
    }
  }

  private readReplay(
    database: DatabaseSync,
    operation: string,
    requestId: string,
    requestHash: string
  ): ReceiptRow | undefined {
    const receipts = database
      .prepare(`
        SELECT operation, request_hash, result_json
        FROM request_receipts
        WHERE owner_id = ? AND request_id = ?
      `)
      .all(this.options.ownerId, requestId) as unknown as ReceiptRow[];
    const exact = receipts.find(
      (receipt) =>
        receipt.operation === operation &&
        receipt.request_hash === requestHash
    );
    if (exact) {
      return exact;
    }
    if (receipts.length > 0) {
      throw new DeletionServiceError(
        409,
        "REQUEST_ID_REUSED",
        "requestId was already used for a different resource"
      );
    }
    return undefined;
  }

  private readRoundPlan(database: DatabaseSync, roundId: string): DeletionPlan {
    const target = database
      .prepare(`
        SELECT id, interview_id, previous_formal_round_id
        FROM interview_rounds
        WHERE id = ? AND owner_id = ?
      `)
      .get(roundId, this.options.ownerId) as
      | {
          id: string;
          interview_id: string;
          previous_formal_round_id: string | null;
        }
      | undefined;
    if (!target) {
      throw new DeletionServiceError(
        404,
        "ROUND_NOT_FOUND",
        "Round not found in this local workspace"
      );
    }
    const roundRows = database
      .prepare(`
        WITH RECURSIVE subtree(id) AS (
          SELECT id
          FROM interview_rounds
          WHERE id = ? AND owner_id = ?
          UNION ALL
          SELECT round.id
          FROM interview_rounds AS round
          JOIN subtree AS parent ON round.parent_round_id = parent.id
          WHERE round.owner_id = ?
        )
        SELECT id FROM subtree
      `)
      .all(
        roundId,
        this.options.ownerId,
        this.options.ownerId
      ) as Array<{ id: string }>;
    return this.readPlanForRounds(
      database,
      target.interview_id,
      roundRows.map((row) => row.id),
      target.previous_formal_round_id
    );
  }

  private readInterviewPlan(
    database: DatabaseSync,
    interviewId: string
  ): DeletionPlan {
    const interview = database
      .prepare(`
        SELECT id, resume_id
        FROM interviews
        WHERE id = ? AND owner_id = ?
      `)
      .get(interviewId, this.options.ownerId) as
      | { id: string; resume_id: string }
      | undefined;
    if (!interview) {
      throw new DeletionServiceError(
        404,
        "INTERVIEW_NOT_FOUND",
        "Interview not found in this local workspace"
      );
    }
    const roundRows = database
      .prepare(`
        SELECT id
        FROM interview_rounds
        WHERE interview_id = ? AND owner_id = ?
      `)
      .all(interviewId, this.options.ownerId) as Array<{ id: string }>;
    return this.readPlanForRounds(
      database,
      interviewId,
      roundRows.map((row) => row.id),
      null,
      interview.resume_id
    );
  }

  private readPlanForRounds(
    database: DatabaseSync,
    interviewId: string,
    roundIds: string[],
    previousFormalRoundId: string | null,
    resumeId?: string
  ): DeletionPlan {
    const roundSet = placeholders(roundIds);
    const optimizationRows = roundIds.length === 0
      ? []
      : (database
          .prepare(`
            SELECT id
            FROM optimization_drafts
            WHERE owner_id = ? AND round_id IN (${roundSet})
          `)
          .all(
            this.options.ownerId,
            ...roundIds
          ) as Array<{ id: string }>);
    if (resumeId !== undefined) {
      const interviewDrafts = database
        .prepare(`
          SELECT id
          FROM optimization_drafts
          WHERE owner_id = ? AND interview_id = ?
        `)
        .all(this.options.ownerId, interviewId) as Array<{ id: string }>;
      const known = new Set(optimizationRows.map((row) => row.id));
      for (const draft of interviewDrafts) {
        if (!known.has(draft.id)) {
          optimizationRows.push(draft);
          known.add(draft.id);
        }
      }
    }
    const voiceRows = roundIds.length === 0
      ? []
      : (database
          .prepare(`
            SELECT id, audio_file_name
            FROM voice_drafts
            WHERE owner_id = ? AND round_id IN (${roundSet})
          `)
          .all(
            this.options.ownerId,
            ...roundIds
          ) as Array<{
            id: string;
            audio_file_name: string | null;
          }>);
    return {
      audioFiles: voiceRows.flatMap((row) =>
        row.audio_file_name
          ? [{ draftId: row.id, fileName: row.audio_file_name }]
          : []
      ),
      interviewId,
      optimizationDraftIds: optimizationRows.map((row) => row.id),
      previousFormalRoundId,
      resumeId: resumeId ?? (
        database
          .prepare("SELECT resume_id FROM interviews WHERE id = ? AND owner_id = ?")
          .get(interviewId, this.options.ownerId) as { resume_id: string }
      ).resume_id,
      roundIds,
      voiceDraftIds: voiceRows.map((row) => row.id)
    };
  }

  private cancelCallbacks(plan: DeletionPlan): void {
    this.options.rounds.cancelGeneration(plan.roundIds);
    this.options.reports.cancelGeneration(plan.roundIds);
    this.options.optimization.cancelGeneration(plan.optimizationDraftIds);
    this.options.voiceDrafts.cancelTranscriptions(plan.voiceDraftIds);
  }

  private deleteRounds(
    database: DatabaseSync,
    plan: DeletionPlan,
    deleteInterview: boolean
  ): void {
    const roundIds = plan.roundIds;
    if (roundIds.length === 0) {
      if (deleteInterview) {
        database
          .prepare(`
            DELETE FROM optimization_drafts
            WHERE owner_id = ? AND interview_id = ?
          `)
          .run(this.options.ownerId, plan.interviewId);
      }
      return;
    }
    const roundSet = placeholders(roundIds);

    if (deleteInterview) {
      database
        .prepare(`
          DELETE FROM optimization_drafts
          WHERE owner_id = ? AND interview_id = ?
        `)
        .run(this.options.ownerId, plan.interviewId);
    } else {
      database
        .prepare(`
          DELETE FROM optimization_drafts
          WHERE owner_id = ? AND round_id IN (${roundSet})
        `)
        .run(this.options.ownerId, ...roundIds);
      database
        .prepare(`
          UPDATE interview_rounds
          SET previous_formal_round_id = ?
          WHERE owner_id = ?
            AND previous_formal_round_id IN (${roundSet})
            AND id NOT IN (${roundSet})
        `)
        .run(
          plan.previousFormalRoundId,
          this.options.ownerId,
          ...roundIds,
          ...roundIds
        );
    }

    for (const table of [
      "round_reports",
      "round_prompt_pauses",
      "round_route_changes",
      "round_generation_jobs"
    ]) {
      database
        .prepare(`
          DELETE FROM ${table}
          WHERE owner_id = ? AND round_id IN (${roundSet})
        `)
        .run(this.options.ownerId, ...roundIds);
    }

    database.exec("DROP TRIGGER IF EXISTS round_answers_append_only_delete");
    try {
      database
        .prepare(`
          DELETE FROM round_answers
          WHERE owner_id = ? AND round_id IN (${roundSet})
        `)
        .run(this.options.ownerId, ...roundIds);
    } finally {
      database.exec(`
        CREATE TRIGGER round_answers_append_only_delete
        BEFORE DELETE ON round_answers
        BEGIN
          SELECT RAISE(ABORT, 'round answers are append-only');
        END;
      `);
    }
    database
      .prepare(`
        DELETE FROM voice_drafts
        WHERE owner_id = ? AND round_id IN (${roundSet})
      `)
      .run(this.options.ownerId, ...roundIds);
    database
      .prepare(`
        DELETE FROM round_prompts
        WHERE owner_id = ? AND round_id IN (${roundSet})
      `)
      .run(this.options.ownerId, ...roundIds);
    database
      .prepare(`
        DELETE FROM round_topics
        WHERE owner_id = ? AND round_id IN (${roundSet})
      `)
      .run(this.options.ownerId, ...roundIds);
    database
      .prepare(`
        UPDATE interview_rounds
        SET previous_formal_round_id = NULL
        WHERE owner_id = ? AND id IN (${roundSet})
      `)
      .run(this.options.ownerId, ...roundIds);
    const deleteOrder = database
      .prepare(`
        WITH RECURSIVE target_tree(id, depth) AS (
          SELECT id, 0
          FROM interview_rounds
          WHERE owner_id = ?
            AND id IN (${roundSet})
            AND (
              parent_round_id IS NULL
              OR parent_round_id NOT IN (${roundSet})
            )
          UNION ALL
          SELECT child.id, parent.depth + 1
          FROM interview_rounds AS child
          JOIN target_tree AS parent ON child.parent_round_id = parent.id
          WHERE child.owner_id = ?
        )
        SELECT id
        FROM target_tree
        ORDER BY depth DESC
      `)
      .all(
        this.options.ownerId,
        ...roundIds,
        ...roundIds,
        this.options.ownerId
      ) as Array<{ id: string }>;
    for (const row of deleteOrder) {
      database
        .prepare(`
          DELETE FROM interview_rounds
          WHERE owner_id = ? AND id = ?
        `)
        .run(this.options.ownerId, row.id);
    }
  }

  private cleanupReceipts(
    database: DatabaseSync,
    plan: DeletionPlan,
    deleteInterview: boolean
  ): void {
    const roundOperations = [...ROUND_RECEIPT_OPERATIONS];
    if (plan.roundIds.length > 0) {
      database
        .prepare(`
          DELETE FROM request_receipts
          WHERE owner_id = ?
            AND operation IN (${placeholders(roundOperations)})
            AND json_extract(result_json, '$.id') IN (${placeholders(plan.roundIds)})
        `)
        .run(this.options.ownerId, ...roundOperations, ...plan.roundIds);
    }
    if (plan.optimizationDraftIds.length > 0) {
      database
        .prepare(`
          DELETE FROM request_receipts
          WHERE owner_id = ?
            AND operation = 'create_optimization_draft'
            AND json_extract(result_json, '$.id') IN (${placeholders(plan.optimizationDraftIds)})
        `)
        .run(this.options.ownerId, ...plan.optimizationDraftIds);
    }
    if (deleteInterview) {
      database
        .prepare(`
          DELETE FROM request_receipts
          WHERE owner_id = ?
            AND operation = 'create_interview'
            AND json_extract(result_json, '$.id') = ?
        `)
        .run(this.options.ownerId, plan.interviewId);
    }
  }

  private writeReceipt(
    database: DatabaseSync,
    operation: string,
    requestId: string,
    requestHash: string,
    result: DeleteInterviewResponse | DeleteRoundResponse
  ): void {
    database
      .prepare(`
        INSERT INTO request_receipts (
          owner_id,
          operation,
          request_id,
          request_hash,
          result_json,
          created_at
        )
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(
        this.options.ownerId,
        operation,
        requestId,
        requestHash,
        JSON.stringify(result),
        readClock(this.now)
      );
  }
}

export function createDeletionStore(
  database: LocalDatabase,
  options: DeletionStoreOptions
): DeletionStore {
  return new DeletionStore(database, options);
}
