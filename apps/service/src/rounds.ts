import { effectiveRoundRoute, type ProviderSettings } from "@interviewall/contracts";
import { GENERATION_LEASE_MS } from "./model-deadlines.js";
import { CallLog, generationFailure } from "./diagnostics.js";
import { createHash, randomUUID } from "node:crypto";

import type {
  AnswerTiming,
  AnswerRequest,
  InterviewQuestionModelOutput,
  InterviewPlanModelOutput,
  ModelCompletionRequest,
  ModelGateway,
  ModelMessage,
  ResumeVersion,
  RoundAnswer,
  OvertimeRequest,
  RoundControlRequest,
  RoundDetail,
  RoundGenerationState,
  RoundListResponse,
  RoundPlan,
  RoundPrompt,
  RoundPromptKind,
  RoundPromptStatus,
  RoundRouteChange,
  RoundStatus,
  RoundTiming,
  RoundTopic,
  Route,
  SkipRequest,
  StartRetestRequest,
  StartRoundRequest,
  SwitchRoundRouteRequest
} from "@interviewall/contracts";
import type { LocalDatabase } from "./db.js";
import { startExternalTaskWatch } from "./external-task-watch.js";
import {
  buildInterviewIntroMessages,
  buildInterviewPlanMessages,
  buildInterviewQuestionMessages,
  type InterviewPlanReportSummary
} from "./interviewer.js";
import {
  isRoundReminderDue,
  openPauseOverlapMs,
  promptElapsedMs,
  readClock,
  ROUND_REMINDER_MS,
  roundElapsedMs,
  type Clock
} from "./timing.js";
import type { VoiceDraftStore } from "./transcription.js";

const OPENING_GENERATION_MAX_ATTEMPTS = 2;
const OPENING_GENERATION_RETRY_ERROR = "MODEL_OPENING_RETRY";
const FORMAL_ROUND_MAX_TOPICS = 6;

interface ReceiptRow {
  request_hash: string;
  result_json: string;
}

interface RoundRow {
  id: string;
  interview_id: string;
  round_type: "formal" | "retest";
  formal_number: number;
  parent_round_id: string | null;
  snapshot_version_id: string;
  history_base_version_id: string;
  previous_formal_round_id: string | null;
  route_connection_id: string;
  route_model: string;
  conversation_id: string;
  overtime_choice: NonNullable<RoundDetail["overtimeChoice"]> | null;
  ignore_history: number;
  status: RoundStatus;
  paused_from_status:
    | "awaiting_intro"
    | "awaiting_answer"
    | "generating"
    | "needs_retry"
    | null;
  current_prompt_id: string | null;
  plan_generated_at: number | null;
  started_at: number;
  timing_started_at: number | null;
  ended_at: number | null;
  paused_at: number | null;
  paused_total_ms: number;
  state_version: number;
  created_at: number;
  updated_at: number;
}

interface PromptRow {
  id: string;
  round_id: string;
  topic_id: string | null;
  ordinal: number;
  kind: RoundPromptKind;
  source: "fixed" | "model";
  text: string;
  status: RoundPromptStatus;
  shown_at: number | null;
  submitted_at: number | null;
  prompt_paused_at: number | null;
  prompt_paused_total_ms: number;
  elapsed_ms: number | null;
  created_at: number;
}

interface AnswerRow {
  id: string;
  prompt_id: string;
  topic_id: string | null;
  text: string;
  input_mode: "text" | "voice";
  voice_draft_id: string | null;
  shown_at: number;
  submitted_at: number;
  elapsed_ms: number;
  timing_json: string | null;
}

interface TopicRow {
  id: string;
  ordinal: number;
  title: string;
  objective: string;
}

interface JobRow {
  round_id: string;
  stage: "plan" | "question";
  status: "pending" | "in_flight" | "failed" | "cancelled" | "idle";
  topic_id: string | null;
  after_prompt_id: string | null;
  request_id: string;
  token: string | null;
  owner_instance_id: string | null;
  lease_expires_at: number | null;
  attempt: number;
  last_error: string | null;
  updated_at: number;
}

interface InterviewContextRow {
  id: string;
  resume_id: string;
  role: string;
  company: string | null;
  jd: string | null;
  compensation: string | null;
  initial_version_id: string;
  latest_version_id: string;
}

interface VersionRow {
  id: string;
  resume_id: string;
  version_number: number;
  base_version_id: string | null;
  markdown: string;
  source: "manual";
  created_at: number;
}

interface RouteChangeRow {
  from_connection_id: string;
  from_model: string;
  to_connection_id: string;
  to_model: string;
  changed_at: number;
}

export interface RoundStoreOptions {
  ownerId: string;
  modelGateway?: ModelGateway;
  roundOverride?: () => Promise<ProviderSettings["roundOverride"]>;
  voiceDrafts?: VoiceDraftStore;
  now?: Clock;
  newId?: () => string;
}

export type RoundServiceErrorCode =
  | "INVALID_ROUND_INPUT"
  | "ROUND_NOT_FOUND"
  | "PROMPT_NOT_FOUND"
  | "PROMPT_NOT_CURRENT"
  | "PROMPT_ALREADY_ANSWERED"
  | "ROUND_STATE_CONFLICT"
  | "ROUND_ENDED"
  | "INTERVIEW_NOT_FOUND"
  | "REQUEST_ID_REUSED";

export class RoundServiceError extends Error {
  constructor(
    readonly status: number,
    readonly code: RoundServiceErrorCode,
    message: string,
    readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "RoundServiceError";
  }
}

class ModelOutputError extends Error {
  constructor(message: string, readonly code = "MALFORMED_RESPONSE") {
    super(message);
    this.name = "ModelOutputError";
  }
}

class UnconfiguredModelGateway implements ModelGateway {
  async complete(): Promise<string> {
    throw new Error("MODEL_GATEWAY_NOT_CONFIGURED");
  }
}

function assertNonEmpty(
  value: unknown,
  field: string
): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new RoundServiceError(
      400,
      "INVALID_ROUND_INPUT",
      `${field} must be a non-empty string`
    );
  }
}

function assertRequestId(value: unknown): asserts value is string {
  assertNonEmpty(value, "requestId");
  if (value.length > 200) {
    throw new RoundServiceError(
      400,
      "INVALID_ROUND_INPUT",
      "requestId must not exceed 200 characters"
    );
  }
}

function normalizeRoute(route: Route): Route {
  if (typeof route !== "object" || route === null) {
    throw new RoundServiceError(
      400,
      "INVALID_ROUND_INPUT",
      "route must be an object"
    );
  }
  assertNonEmpty(route.connectionId, "route.connectionId");
  assertNonEmpty(route.model, "route.model");
  return {
    connectionId: route.connectionId.trim(),
    model: route.model.trim()
  };
}

export function normalizeQuestionIds(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new RoundServiceError(
      400,
      "INVALID_ROUND_INPUT",
      "questionIds must be an array"
    );
  }
  const ids = value.map((item) => {
    assertNonEmpty(item, "questionIds[]");
    return item.trim();
  });
  if (ids.length < 1 || ids.length > 6) {
    throw new RoundServiceError(
      400,
      "INVALID_ROUND_INPUT",
      "questionIds must contain between 1 and 6 topics"
    );
  }
  if (new Set(ids).size !== ids.length) {
    throw new RoundServiceError(
      400,
      "INVALID_ROUND_INPUT",
      "questionIds must be unique"
    );
  }
  return ids;
}

function hashRequest(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(value), "utf8")
    .digest("hex");
}

function mapVersion(row: VersionRow): ResumeVersion {
  return {
    id: row.id,
    resumeId: row.resume_id,
    versionNumber: row.version_number,
    baseVersionId: row.base_version_id,
    markdown: row.markdown,
    source: row.source,
    createdAt: row.created_at
  };
}

function parseObjectJson(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ModelOutputError("Model output must be valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ModelOutputError("Model output must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function parsePlan(raw: string): InterviewPlanModelOutput {
  const parsed = parseObjectJson(raw);
  if (parsed.version !== 1 || !Array.isArray(parsed.topics)) {
    throw new ModelOutputError("Plan output does not match version 1");
  }
  if (parsed.topics.length < 1 || parsed.topics.length > 6) {
    throw new ModelOutputError("Plan must contain between 1 and 6 topics");
  }

  const ids = new Set<string>();
  const topics = parsed.topics.map((entry) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new ModelOutputError("Plan topic must be an object");
    }
    const topic = entry as Record<string, unknown>;
    const id = topic.id;
    const title = topic.title;
    const objective = topic.objective;
    if (
      typeof id !== "string" ||
      id.trim().length === 0 ||
      id.length > 80
    ) {
      throw new ModelOutputError("Plan topic id is invalid");
    }
    if (ids.has(id)) {
      throw new ModelOutputError("Plan topic ids must be unique");
    }
    if (
      typeof title !== "string" ||
      title.trim().length === 0 ||
      typeof objective !== "string" ||
      objective.trim().length === 0
    ) {
      throw new ModelOutputError("Plan topic text is invalid");
    }
    ids.add(id);
    return {
      id,
      title: title.trim(),
      objective: objective.trim()
    };
  });

  return { version: 1, topics };
}

function parseIntro(raw: string): string {
  const parsed = parseObjectJson(raw);
  if (Array.isArray(parsed.topics)) {
    throw new ModelOutputError(
      "Legacy plan output cannot be used as an introduction"
    );
  }
  const candidate =
    typeof parsed.text === "string"
      ? parsed.text
      : typeof parsed.intro === "string"
        ? parsed.intro
        : undefined;
  if (parsed.version !== 1 || candidate === undefined) {
    throw new ModelOutputError("Intro output does not match version 1");
  }
  const text = candidate.trim();
  if (text.length === 0 || text.length > 240) {
    throw new ModelOutputError(
      "Intro text must contain between 1 and 240 characters"
    );
  }
  return text;
}

function parseQuestion(raw: string): InterviewQuestionModelOutput {
  const parsed = parseObjectJson(raw);
  if (parsed.version !== 1) {
    throw new ModelOutputError("Question output does not match version 1");
  }
  if (parsed.action === "complete") {
    return { version: 1, action: "complete" };
  }
  if (parsed.action !== "ask") {
    throw new ModelOutputError("Question action must be ask or complete");
  }
  if (
    typeof parsed.topicId !== "string" ||
    parsed.topicId.trim().length === 0
  ) {
    throw new ModelOutputError("Question topicId is required");
  }
  if (parsed.kind !== "question" && parsed.kind !== "follow_up") {
    throw new ModelOutputError("Question kind is invalid");
  }
  if (
    typeof parsed.text !== "string" ||
    parsed.text.trim().length === 0
  ) {
    throw new ModelOutputError("Question text is required");
  }
  if (
    typeof parsed.followUpNumber !== "number" ||
    !Number.isInteger(parsed.followUpNumber) ||
    parsed.followUpNumber < 0 ||
    parsed.followUpNumber > 3
  ) {
    throw new ModelOutputError("followUpNumber must be an integer from 0 to 3");
  }
  if (
    (parsed.kind === "question" && parsed.followUpNumber !== 0) ||
    (parsed.kind === "follow_up" && parsed.followUpNumber === 0)
  ) {
    throw new ModelOutputError("Question kind and followUpNumber disagree");
  }

  return {
    version: 1,
    action: "ask",
    topicId: parsed.topicId,
    kind: parsed.kind,
    followUpNumber: parsed.followUpNumber,
    text: parsed.text.trim()
  };
}

function normalizeQuestionText(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s，。！？；：、,.!?;:'"“”‘’（）()【】\[\]—_-]/gu, "");
}

function mapPrompt(
  row: PromptRow,
  answer: RoundAnswer | null
): RoundPrompt {
  return {
    id: row.id,
    ordinal: row.ordinal,
    kind: row.kind,
    source: row.source,
    topicId: row.topic_id,
    text: row.text,
    status: row.status,
    shownAt: row.shown_at,
    submittedAt: row.submitted_at,
    answer
  };
}

function mapGeneration(job: JobRow | undefined): RoundGenerationState {
  if (!job || job.status === "idle" || job.status === "cancelled") {
    return {
      stage: null,
      status: "idle",
      attempt: job?.attempt ?? 0,
      lastError: job?.last_error ?? null
    };
  }
  return {
    stage: job.stage,
    status: job.status,
    attempt: job.attempt,
    lastError: job.last_error
  };
}

function topicStatus(
  ended: boolean,
  prompts: RoundPrompt[],
  answers: RoundAnswer[]
): RoundTopic["status"] {
  if (prompts.some((prompt) => prompt.status === "skipped")) {
    return "skipped";
  }
  if (ended) {
    if (answers.length > 0) {
      return "answered";
    }
    if (prompts.some((prompt) => prompt.shownAt !== null)) {
      return "unanswered";
    }
    return "unasked";
  }
  return prompts.length > 0 ? "asked" : "planned";
}

function parseAnswerTiming(
  raw: string | null,
  elapsedMs: number,
  inputMode: "text" | "voice"
): AnswerTiming {
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<AnswerTiming>;
      if (
        parsed.mode === "text" &&
        typeof parsed.totalMs === "number" &&
        typeof parsed.pausedMs === "number"
      ) {
        return {
          mode: "text",
          totalMs: parsed.totalMs,
          pausedMs: parsed.pausedMs
        };
      }
      if (
        parsed.mode === "voice" &&
        typeof parsed.recordingStartWaitMs === "number" &&
        typeof parsed.recordedMs === "number" &&
        typeof parsed.uploadMs === "number" &&
        typeof parsed.transcriptionMs === "number" &&
        typeof parsed.calibrationMs === "number" &&
        typeof parsed.confirmationMs === "number" &&
        typeof parsed.pausedMs === "number" &&
        typeof parsed.totalMs === "number"
      ) {
        return {
          mode: "voice",
          recordingStartWaitMs: parsed.recordingStartWaitMs,
          recordedMs: parsed.recordedMs,
          uploadMs: parsed.uploadMs,
          transcriptionMs: parsed.transcriptionMs,
          calibrationMs: parsed.calibrationMs,
          confirmationMs: parsed.confirmationMs,
          pausedMs: parsed.pausedMs,
          totalMs: parsed.totalMs
        };
      }
    } catch {
      // Older or incomplete timing data falls back to the saved total.
    }
  }
  return inputMode === "voice"
    ? {
        mode: "voice",
        recordingStartWaitMs: 0,
        recordedMs: 0,
        uploadMs: 0,
        transcriptionMs: 0,
        calibrationMs: 0,
        confirmationMs: 0,
        pausedMs: 0,
        totalMs: elapsedMs
      }
    : {
        mode: "text",
        totalMs: elapsedMs,
        pausedMs: 0
      };
}

export function candidateAnswerElapsedMs(
  timing: AnswerTiming,
  storedElapsedMs: number
): number {
  return timing.mode === "voice"
    ? timing.recordingStartWaitMs + timing.recordedMs
    : storedElapsedMs;
}

function pausedBetween(
  database: LocalDatabase["connection"],
  promptId: string,
  ownerId: string,
  start: number,
  end: number
): number {
  if (end <= start) {
    return 0;
  }
  const pauses = database
    .prepare(`
      SELECT started_at, ended_at
      FROM round_prompt_pauses
      WHERE prompt_id = ? AND owner_id = ?
        AND started_at < ?
        AND (ended_at IS NULL OR ended_at > ?)
    `)
    .all(promptId, ownerId, end, start) as Array<{
    started_at: number;
    ended_at: number | null;
  }>;
  return pauses.reduce(
    (total, pause) =>
      total +
      Math.max(
        0,
        Math.min(end, pause.ended_at ?? end) -
          Math.max(start, pause.started_at)
      ),
    0
  );
}

export class RoundStore {
  private readonly roundOverride: RoundStoreOptions["roundOverride"];
  private readonly now: Clock;
  private readonly newId: () => string;
  private readonly activeGenerations = new Map<string, Promise<void>>();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly voiceDrafts: VoiceDraftStore | undefined;
  private readonly instanceId: string;
  private closed = false;
  private closePromise: Promise<void> | undefined;

  constructor(
    private readonly database: LocalDatabase,
    private readonly ownerId: string,
    private readonly modelGateway: ModelGateway,
    options: Omit<RoundStoreOptions, "ownerId" | "modelGateway"> = {}
  ) {
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? randomUUID;
    this.voiceDrafts = options.voiceDrafts;
    this.roundOverride = options.roundOverride;
    this.instanceId = `service_${this.newId()}`;
    const now = readClock(this.now);
    this.database.transaction((database) => {
      database
        .prepare(`
          INSERT INTO service_instances (
            id,
            owner_id,
            started_at,
            heartbeat_at,
            closed_at
          )
          VALUES (?, ?, ?, ?, NULL)
        `)
        .run(this.instanceId, this.ownerId, now, now);
    });
  }

  private readReceipt(
    database: LocalDatabase["connection"],
    operation: string,
    requestId: string
  ): ReceiptRow | undefined {
    return database
      .prepare(`
        SELECT request_hash, result_json
        FROM request_receipts
        WHERE owner_id = ? AND operation = ? AND request_id = ?
      `)
      .get(this.ownerId, operation, requestId) as ReceiptRow | undefined;
  }

  private assertReceiptMatches(
    receipt: ReceiptRow,
    hash: string
  ): void {
    if (receipt.request_hash !== hash) {
      throw new RoundServiceError(
        409,
        "REQUEST_ID_REUSED",
        "requestId was already used for a different round action"
      );
    }
  }

  private parseReceiptDetail(receipt: ReceiptRow): RoundDetail {
    const detail = JSON.parse(receipt.result_json) as RoundDetail & {
      routeHistory?: RoundRouteChange[];
      roundKind?: RoundDetail["roundKind"];
      parentRoundId?: string | null;
    };
    return {
      ...detail,
      roundKind: detail.roundKind === "retest" ? "retest" : "formal",
      parentRoundId: detail.parentRoundId ?? null,
      answers: (detail.answers ?? []).map((answer) => ({
        ...answer,
        inputMode:
          answer.inputMode === "voice" ? ("voice" as const) : ("text" as const),
        voiceDraftId: answer.voiceDraftId ?? null,
        timing:
          answer.timing ??
          parseAnswerTiming(null, answer.elapsedMs, answer.inputMode)
      })),
      routeHistory: Array.isArray(detail.routeHistory)
        ? detail.routeHistory
        : []
    };
  }

  private writeReceipt(
    database: LocalDatabase["connection"],
    operation: string,
    requestId: string,
    hash: string,
    result: RoundDetail,
    now: number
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
        this.ownerId,
        operation,
        requestId,
        hash,
        JSON.stringify(result),
        now
      );
  }

  private readRoundRow(
    database: LocalDatabase["connection"],
    roundId: string
  ): RoundRow | undefined {
    return database
      .prepare(`
        SELECT
          id,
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
          overtime_choice,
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
        FROM interview_rounds
        WHERE id = ? AND owner_id = ?
      `)
      .get(roundId, this.ownerId) as RoundRow | undefined;
  }

  private requireRound(
    database: LocalDatabase["connection"],
    roundId: string
  ): RoundRow {
    const round = this.readRoundRow(database, roundId);
    if (!round) {
      throw new RoundServiceError(
        404,
        "ROUND_NOT_FOUND",
        "Round not found in this local workspace"
      );
    }
    return round;
  }

  private readVersion(
    database: LocalDatabase["connection"],
    versionId: string
  ): ResumeVersion {
    const row = database
      .prepare(`
        SELECT
          id,
          resume_id,
          version_number,
          base_version_id,
          markdown,
          source,
          created_at
        FROM resume_versions
        WHERE id = ? AND owner_id = ?
      `)
      .get(versionId, this.ownerId) as VersionRow | undefined;
    if (!row) {
      throw new RoundServiceError(
        404,
        "ROUND_NOT_FOUND",
        "Round resume snapshot is unavailable"
      );
    }
    return mapVersion(row);
  }

  private readTopics(
    database: LocalDatabase["connection"],
    roundId: string
  ): TopicRow[] {
    return database
      .prepare(`
        SELECT id, ordinal, title, objective
        FROM round_topics
        WHERE round_id = ? AND owner_id = ?
        ORDER BY ordinal ASC
      `)
      .all(roundId, this.ownerId) as unknown as TopicRow[];
  }

  private readPrompts(
    database: LocalDatabase["connection"],
    roundId: string
  ): PromptRow[] {
    return database
      .prepare(`
        SELECT
          id,
          round_id,
          topic_id,
          ordinal,
          kind,
          source,
          text,
          status,
          shown_at,
          submitted_at,
          prompt_paused_at,
          prompt_paused_total_ms,
          elapsed_ms,
          created_at
        FROM round_prompts
        WHERE round_id = ? AND owner_id = ?
        ORDER BY ordinal ASC
      `)
      .all(roundId, this.ownerId) as unknown as PromptRow[];
  }

  private readAnswers(
    database: LocalDatabase["connection"],
    roundId: string
  ): AnswerRow[] {
    return database
      .prepare(`
        SELECT
          id,
          prompt_id,
          topic_id,
          text,
          input_mode,
          voice_draft_id,
          shown_at,
          submitted_at,
          elapsed_ms,
          timing_json
        FROM round_answers
        WHERE round_id = ? AND owner_id = ?
        ORDER BY submitted_at ASC, id ASC
      `)
      .all(roundId, this.ownerId) as unknown as AnswerRow[];
  }

  private readJob(
    database: LocalDatabase["connection"],
    roundId: string
  ): JobRow | undefined {
    return database
      .prepare(`
        SELECT
          round_id,
          stage,
          status,
          topic_id,
          after_prompt_id,
          request_id,
          token,
          owner_instance_id,
          lease_expires_at,
          attempt,
          last_error,
          updated_at
        FROM round_generation_jobs
        WHERE round_id = ? AND owner_id = ?
      `)
      .get(roundId, this.ownerId) as JobRow | undefined;
  }

  private mapDetail(
    database: LocalDatabase["connection"],
    round: RoundRow,
    now: number
  ): RoundDetail {
    const snapshot = this.readVersion(database, round.snapshot_version_id);
    const previous = this.readVersion(
      database,
      round.history_base_version_id
    );
    const topicRows = this.readTopics(database, round.id);
    const promptRows = this.readPrompts(database, round.id);
    const answerRows = this.readAnswers(database, round.id);

    const answers: RoundAnswer[] = answerRows.map((answer) => {
      const timing = parseAnswerTiming(
        answer.timing_json,
        answer.elapsed_ms,
        answer.input_mode
      );
      return {
        id: answer.id,
        promptId: answer.prompt_id,
        topicId: answer.topic_id,
        text: answer.text,
        inputMode: answer.input_mode,
        voiceDraftId: answer.voice_draft_id,
        shownAt: answer.shown_at,
        submittedAt: answer.submitted_at,
        elapsedMs: candidateAnswerElapsedMs(timing, answer.elapsed_ms),
        timing
      };
    });
    const answerByPrompt = new Map(
      answers.map((answer) => [answer.promptId, answer])
    );
    const currentPromptRow = promptRows.find(
      (prompt) => prompt.id === round.current_prompt_id
    );
    const openingPromptPending =
      currentPromptRow?.kind === "intro" &&
      currentPromptRow.source === "fixed" &&
      currentPromptRow.status === "awaiting" &&
      !answerByPrompt.has(currentPromptRow.id);
    const trimUnanswered = round.status === "ended" && round.overtime_choice !== null;
    const prompts = promptRows
      .filter(prompt => !trimUnanswered || prompt.status !== "unanswered")
      .filter(
        (prompt) =>
          !openingPromptPending || prompt.id !== currentPromptRow?.id
      )
      .map((prompt) =>
        mapPrompt(prompt, answerByPrompt.get(prompt.id) ?? null)
      );
    const promptsByTopic = new Map<string, RoundPrompt[]>();
    const answersByTopic = new Map<string, RoundAnswer[]>();
    for (const prompt of prompts) {
      if (prompt.topicId !== null) {
        const existing = promptsByTopic.get(prompt.topicId) ?? [];
        existing.push(prompt);
        promptsByTopic.set(prompt.topicId, existing);
      }
    }
    for (const answer of answers) {
      if (answer.topicId !== null) {
        const existing = answersByTopic.get(answer.topicId) ?? [];
        existing.push(answer);
        answersByTopic.set(answer.topicId, existing);
      }
    }

    // Keep this review-only list separate from the scoring plan and model prompts.
    const extraQuestions: NonNullable<RoundDetail["extraQuestions"]> = [];
    if (trimUnanswered) {
      for (const topic of topicRows) {
        const pending = promptRows.find(prompt =>
          prompt.topic_id === topic.id && prompt.status === "unanswered"
        );
        const { ordinal, title } = topic;
        if (pending && pending.kind !== "intro") {
          extraQuestions.push({ ordinal, title, kind: pending.kind, text: pending.text });
        } else if (!promptsByTopic.has(topic.id)) {
          extraQuestions.push({ ordinal, title, kind: "planned", text: topic.objective });
        }
      }
    }

    const topics: RoundTopic[] = topicRows.filter(topic => !trimUnanswered || promptsByTopic.has(topic.id)).map((topic) => ({
      id: topic.id,
      ordinal: topic.ordinal,
      title: topic.title,
      objective: topic.objective,
      status: topicStatus(
        round.ended_at !== null,
        promptsByTopic.get(topic.id) ?? [],
        answersByTopic.get(topic.id) ?? []
      )
    }));
    const planGeneratedAt = round.plan_generated_at;
    const plan: RoundPlan | null =
      planGeneratedAt === null
        ? null
        : {
            version: 1,
            topics,
            generatedAt: planGeneratedAt
          };

    const job = this.readJob(database, round.id);
    const status: RoundStatus =
      round.status === "generating" &&
      (job?.status === "failed" ||
        (job?.status === "in_flight" &&
          (job.lease_expires_at === null || job.lease_expires_at <= now)))
        ? "needs_retry"
        : round.status;
    const timingStartedAt = round.timing_started_at;
    const timing: RoundTiming = {
      startedAt: timingStartedAt,
      endedAt: round.ended_at,
      pausedAt: round.paused_at,
      pausedMs:
        timingStartedAt === null
          ? 0
          : round.paused_total_ms +
            openPauseOverlapMs(
              timingStartedAt,
              round.paused_at,
              now
            ),
      roundElapsedMs:
        timingStartedAt === null
          ? 0
          : roundElapsedMs(
              timingStartedAt,
              round.ended_at,
              round.paused_total_ms,
              round.paused_at,
              now
            ),
      promptElapsedMs: currentPromptRow && !openingPromptPending
        ? promptElapsedMs(
            currentPromptRow.shown_at,
            currentPromptRow.submitted_at,
            currentPromptRow.prompt_paused_total_ms,
            currentPromptRow.prompt_paused_at,
            now
          )
        : null,
      reminderAt:
        timingStartedAt === null
          ? null
          : timingStartedAt +
            round.paused_total_ms +
            openPauseOverlapMs(
              timingStartedAt,
              round.paused_at,
              now
            ) +
            ROUND_REMINDER_MS,
      reminderDue:
        timingStartedAt !== null &&
        isRoundReminderDue(
          timingStartedAt,
          round.ended_at,
          round.paused_total_ms,
          round.paused_at,
          now
        )
    };

    return {
      id: round.id,
      interviewId: round.interview_id,
      roundKind: round.round_type,
      overtimeChoice: round.overtime_choice,
      ...(extraQuestions.length ? { extraQuestions } : {}),
      parentRoundId: round.parent_round_id,
      status,
      formalNumber: round.formal_number,
      route: {
        connectionId: round.route_connection_id,
        model: round.route_model
      },
      conversationId: round.conversation_id,
      ignoreHistory: round.ignore_history === 1,
      resumeVersion: snapshot,
      versionNotice: {
        previousVersionId: previous.id,
        previousVersionNumber: previous.versionNumber,
        currentVersionId: snapshot.id,
        currentVersionNumber: snapshot.versionNumber,
        updated: previous.id !== snapshot.id
      },
      plan,
      currentPrompt:
        currentPromptRow && !openingPromptPending
          ? mapPrompt(
              currentPromptRow,
              answerByPrompt.get(currentPromptRow.id) ?? null
            )
          : null,
      prompts,
      answers,
      timing,
      generation: mapGeneration(job),
      routeHistory: (
        database
          .prepare(`
            SELECT
              from_connection_id,
              from_model,
              to_connection_id,
              to_model,
              changed_at
            FROM round_route_changes
            WHERE round_id = ? AND owner_id = ?
            ORDER BY changed_at ASC, id ASC
          `)
          .all(round.id, this.ownerId) as unknown as RouteChangeRow[]
      ).map(
        (change): RoundRouteChange => ({
          changedAt: change.changed_at,
          fromRoute: {
            connectionId: change.from_connection_id,
            model: change.from_model
          },
          toRoute: {
            connectionId: change.to_connection_id,
            model: change.to_model
          }
        })
      ),
      createdAt: round.created_at,
      updatedAt: round.updated_at,
      endedAt: round.ended_at
    };
  }

  private readDetail(
    database: LocalDatabase["connection"],
    roundId: string
  ): RoundDetail {
    return this.mapDetail(
      database,
      this.requireRound(database, roundId),
      readClock(this.now)
    );
  }

  startRound(
    interviewId: string,
    input: StartRoundRequest
  ): RoundDetail {
    assertNonEmpty(interviewId, "interviewId");
    const route = normalizeRoute(input.route);
    if (typeof input.ignoreHistory !== "boolean") {
      throw new RoundServiceError(
        400,
        "INVALID_ROUND_INPUT",
        "ignoreHistory must be a boolean"
      );
    }
    assertRequestId(input.requestId);
    const normalized = {
      interviewId,
      route,
      ignoreHistory: input.ignoreHistory
    };
    const hash = hashRequest(normalized);

    const started = this.database.transaction((database) => {
      const receipt = this.readReceipt(
        database,
        "start_round",
        input.requestId
      );
      if (receipt) {
        this.assertReceiptMatches(receipt, hash);
        return this.parseReceiptDetail(receipt);
      }

      const interview = database
        .prepare(`
          SELECT
            interview.id,
            interview.resume_id,
            interview.role,
            interview.company,
            interview.jd,
            interview.compensation,
            interview.initial_version_id,
            resume.latest_version_id
          FROM interviews AS interview
          JOIN resumes AS resume
            ON resume.id = interview.resume_id
           AND resume.owner_id = interview.owner_id
          WHERE interview.id = ? AND interview.owner_id = ?
        `)
        .get(interviewId, this.ownerId) as
        | InterviewContextRow
        | undefined;
      if (!interview) {
        throw new RoundServiceError(
          404,
          "INTERVIEW_NOT_FOUND",
          "Interview not found in this local workspace"
        );
      }

      const previous = database
        .prepare(`
          SELECT id, snapshot_version_id, formal_number
          FROM interview_rounds
          WHERE interview_id = ? AND owner_id = ?
            AND round_type = 'formal'
            AND parent_round_id IS NULL
          ORDER BY formal_number DESC
          LIMIT 1
        `)
        .get(interviewId, this.ownerId) as
        | {
            id: string;
            snapshot_version_id: string;
            formal_number: number;
          }
        | undefined;
      const formalNumber = (previous?.formal_number ?? 0) + 1;
      const historyBaseVersionId =
        previous?.snapshot_version_id ?? interview.initial_version_id;
      const now = readClock(this.now);
      const roundId = `round_${this.newId()}`;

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
            ended_at,
            paused_at,
            paused_total_ms,
            state_version,
            created_at,
            updated_at
          )
          VALUES (
            ?, ?, ?, 'formal', ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'generating',
            NULL, NULL, NULL, ?, NULL, NULL, 0, 1, ?, ?
          )
        `)
        .run(
          roundId,
          this.ownerId,
          interviewId,
          formalNumber,
          interview.latest_version_id,
          historyBaseVersionId,
          previous?.id ?? null,
          route.connectionId,
          route.model,
          `conversation_${this.newId()}`,
          input.ignoreHistory ? 1 : 0,
          now,
          now,
          now
        );

      database
        .prepare(`
          INSERT INTO round_generation_jobs (
            round_id,
            owner_id,
            stage,
            status,
            topic_id,
            after_prompt_id,
            request_id,
            token,
            owner_instance_id,
            lease_expires_at,
            attempt,
            last_error,
            updated_at
          )
          VALUES (?, ?, 'plan', 'pending', NULL, NULL, ?, NULL, NULL, NULL, 0, NULL, ?)
        `)
        .run(
          roundId,
          this.ownerId,
          `generation_${this.newId()}`,
          now
        );

      database
        .prepare(`
          UPDATE interviews
          SET default_version_id = ?, updated_at = ?
          WHERE id = ? AND owner_id = ?
        `)
        .run(
          interview.latest_version_id,
          now,
          interviewId,
          this.ownerId
        );

      const detail = this.readDetail(database, roundId);
      this.writeReceipt(
        database,
        "start_round",
        input.requestId,
        hash,
        detail,
        now
      );
      return detail;
    });
    if (started.generation.status === "pending") {
      void this.driveRound(started.id).catch(() => undefined);
    }
    return started;
  }

  createRetest(input: StartRetestRequest): RoundDetail {
    assertNonEmpty(input.parentRoundId, "parentRoundId");
    const route = normalizeRoute(input.route);
    const questionIds = normalizeQuestionIds(input.questionIds);
    assertRequestId(input.requestId);
    const normalized = {
      parentRoundId: input.parentRoundId,
      questionIds,
      route
    };
    const hash = hashRequest(normalized);

    return this.database.transaction((database) => {
      const receipt = this.readReceipt(
        database,
        "start_retest",
        input.requestId
      );
      if (receipt) {
        this.assertReceiptMatches(receipt, hash);
        return this.parseReceiptDetail(receipt);
      }

      const parent = this.requireRound(database, input.parentRoundId);
      if (parent.ended_at === null || parent.status !== "ended") {
        throw new RoundServiceError(
          409,
          "ROUND_STATE_CONFLICT",
          "Only an ended formal round can start a retest"
        );
      }
      if (parent.round_type !== "formal" || parent.parent_round_id !== null) {
        throw new RoundServiceError(
          409,
          "ROUND_STATE_CONFLICT",
          "A retest must start from a formal round"
        );
      }

      const context = database
        .prepare(`
          SELECT
            interview.id,
            interview.resume_id,
            interview.role,
            interview.company,
            interview.jd,
            interview.compensation,
            interview.initial_version_id,
            resume.latest_version_id
          FROM interviews AS interview
          JOIN resumes AS resume
            ON resume.id = interview.resume_id
           AND resume.owner_id = interview.owner_id
          WHERE interview.id = ? AND interview.owner_id = ?
        `)
        .get(parent.interview_id, this.ownerId) as
        | InterviewContextRow
        | undefined;
      if (!context) {
        throw new RoundServiceError(
          404,
          "INTERVIEW_NOT_FOUND",
          "Interview not found in this local workspace"
        );
      }

      const parentTopics = this.readDetail(database, parent.id).plan?.topics ?? [];
      const topicById = new Map(parentTopics.map((topic) => [topic.id, topic]));
      const selectedTopics = questionIds.map((topicId) => {
        const topic = topicById.get(topicId);
        if (!topic) {
          throw new RoundServiceError(
            400,
            "INVALID_ROUND_INPUT",
            "questionIds must reference topics from the parent round"
          );
        }
        return topic;
      });
      if (selectedTopics.length === 0) {
        throw new RoundServiceError(
          400,
          "INVALID_ROUND_INPUT",
          "At least one parent topic is required"
        );
      }

      const now = readClock(this.now);
      const roundId = `round_${this.newId()}`;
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
            ended_at,
            paused_at,
            paused_total_ms,
            state_version,
            created_at,
            updated_at
          )
          VALUES (
            ?, ?, ?, 'retest', ?, ?, ?, ?, ?, ?, ?, ?, 1, 'generating',
            NULL, NULL, ?, ?, NULL, NULL, 0, 1, ?, ?
          )
        `)
        .run(
          roundId,
          this.ownerId,
          parent.interview_id,
          parent.formal_number,
          parent.id,
          context.latest_version_id,
          parent.snapshot_version_id,
          parent.id,
          route.connectionId,
          route.model,
          `conversation_${this.newId()}`,
          now,
          now,
          now,
          now
        );

      const insertTopic = database.prepare(`
        INSERT INTO round_topics (
          id,
          owner_id,
          round_id,
          ordinal,
          title,
          objective,
          created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      selectedTopics.forEach((topic, index) => {
        insertTopic.run(
          topic.id,
          this.ownerId,
          roundId,
          index + 1,
          topic.title,
          topic.objective,
          now
        );
      });

      database
        .prepare(`
          UPDATE interviews
          SET default_version_id = ?, updated_at = ?
          WHERE id = ? AND owner_id = ?
        `)
        .run(context.latest_version_id, now, parent.interview_id, this.ownerId);

      database
        .prepare(`
          INSERT INTO round_generation_jobs (
            round_id,
            owner_id,
            stage,
            status,
            topic_id,
            after_prompt_id,
            request_id,
            token,
            owner_instance_id,
            lease_expires_at,
            attempt,
            last_error,
            updated_at
          )
          VALUES (?, ?, 'question', 'pending', ?, NULL, ?, NULL, NULL, NULL, 0, NULL, ?)
        `)
        .run(
          roundId,
          this.ownerId,
          selectedTopics[0]!.id,
          `generation_${this.newId()}`,
          now
        );

      const detail = this.readDetail(database, roundId);
      this.writeReceipt(
        database,
        "start_retest",
        input.requestId,
        hash,
        detail,
        now
      );
      return detail;
    });
  }

  switchRoute(
    roundId: string,
    input: SwitchRoundRouteRequest
  ): RoundDetail {
    assertNonEmpty(roundId, "roundId");
    const route = normalizeRoute(input.route);
    assertRequestId(input.requestId);
    const normalized = { roundId, route };
    const hash = hashRequest(normalized);

    return this.database.transaction((database) => {
      const receipt = this.readReceipt(
        database,
        "switch_round_route",
        input.requestId
      );
      if (receipt) {
        this.assertReceiptMatches(receipt, hash);
        return this.parseReceiptDetail(receipt);
      }

      const round = this.requireRound(database, roundId);
      if (round.ended_at !== null || round.status === "ended") {
        throw new RoundServiceError(
          409,
          "ROUND_ENDED",
          "The round has ended"
        );
      }
      const now = readClock(this.now);
      const liveClaim = database
        .prepare(`
          SELECT 1 AS live
          FROM round_generation_jobs AS job
          JOIN service_instances AS instance
            ON instance.id = job.owner_instance_id
           AND instance.owner_id = job.owner_id
          WHERE job.round_id = ? AND job.owner_id = ?
            AND job.status = 'in_flight'
            AND job.token IS NOT NULL
            AND job.lease_expires_at IS NOT NULL
            AND job.lease_expires_at > ?
            AND instance.closed_at IS NULL
        `)
        .get(roundId, this.ownerId, now);
      if (liveClaim) {
        throw new RoundServiceError(
          409,
          "ROUND_STATE_CONFLICT",
          "Wait for the current model request before switching routes"
        );
      }
      const conversationId = `conversation_${this.newId()}`;
      database
        .prepare(`
          INSERT INTO round_route_changes (
            id,
            owner_id,
            round_id,
            request_id,
            from_connection_id,
            from_model,
            to_connection_id,
            to_model,
            previous_conversation_id,
            conversation_id,
            changed_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          `route_change_${this.newId()}`,
          this.ownerId,
          roundId,
          input.requestId,
          round.route_connection_id,
          round.route_model,
          route.connectionId,
          route.model,
          round.conversation_id,
          conversationId,
          now
        );
      database
        .prepare(`
          UPDATE interview_rounds
          SET
            route_connection_id = ?,
            route_model = ?,
            conversation_id = ?,
            state_version = state_version + 1,
            updated_at = ?
          WHERE id = ? AND owner_id = ?
        `)
        .run(
          route.connectionId,
          route.model,
          conversationId,
          now,
          roundId,
          this.ownerId
        );
      database
        .prepare(`
          UPDATE round_generation_jobs
          SET
            status = CASE
              WHEN status = 'in_flight' THEN 'failed'
              WHEN status = 'failed' THEN 'pending'
              ELSE status
            END,
            token = NULL,
            owner_instance_id = NULL,
            lease_expires_at = NULL,
            last_error = CASE
              WHEN status = 'failed' THEN NULL
              WHEN status = 'in_flight' THEN
                'The previous model request expired before it completed'
              ELSE last_error
            END,
            updated_at = ?
          WHERE round_id = ? AND owner_id = ?
        `)
        .run(now, roundId, this.ownerId);

      const detail = this.readDetail(database, roundId);
      this.writeReceipt(
        database,
        "switch_round_route",
        input.requestId,
        hash,
        detail,
        now
      );
      return detail;
    });
  }

  readRound(roundId: string): RoundDetail {
    assertNonEmpty(roundId, "roundId");
    return this.database.transaction((database) =>
      this.readDetail(database, roundId)
    );
  }

  listRounds(interviewId: string): RoundListResponse {
    assertNonEmpty(interviewId, "interviewId");
    return this.database.transaction((database) => {
      const interview = database
        .prepare(`
          SELECT 1 AS found
          FROM interviews
          WHERE id = ? AND owner_id = ?
        `)
        .get(interviewId, this.ownerId);
      if (!interview) {
        throw new RoundServiceError(
          404,
          "INTERVIEW_NOT_FOUND",
          "Interview not found in this local workspace"
        );
      }

      const rows = database
        .prepare(`
          SELECT id
          FROM interview_rounds
          WHERE interview_id = ? AND owner_id = ?
          ORDER BY
            formal_number DESC,
            CASE WHEN parent_round_id IS NULL THEN 0 ELSE 1 END,
            created_at DESC,
            id ASC
        `)
        .all(interviewId, this.ownerId) as Array<{ id: string }>;
      const now = readClock(this.now);
      return {
        rounds: rows.map((row) =>
          this.mapDetail(
            database,
            this.requireRound(database, row.id),
            now
          )
        )
      };
    });
  }

  showPrompt(input: {
    roundId: string;
    promptId: string;
  }): RoundDetail {
    assertNonEmpty(input.roundId, "roundId");
    assertNonEmpty(input.promptId, "promptId");

    return this.database.transaction((database) => {
      const round = this.requireRound(database, input.roundId);
      if (
        round.status === "ended" ||
        round.status === "needs_retry" || round.status === "generating" ||
        round.current_prompt_id !== input.promptId
      ) {
        throw new RoundServiceError(
          409,
          "PROMPT_NOT_CURRENT",
          "Only the current prompt can be shown"
        );
      }
      const prompt = database
        .prepare(`
          SELECT shown_at
          FROM round_prompts
          WHERE id = ? AND round_id = ? AND owner_id = ?
        `)
        .get(input.promptId, input.roundId, this.ownerId) as
        | { shown_at: number | null }
        | undefined;
      if (!prompt) {
        throw new RoundServiceError(
          404,
          "PROMPT_NOT_FOUND",
          "Prompt not found in this round"
        );
      }
      if (prompt.shown_at === null) {
        const now = readClock(this.now);
        database
          .prepare(`
            UPDATE round_prompts
            SET
              shown_at = ?,
              prompt_paused_at = CASE WHEN ? = 1 THEN ? ELSE NULL END
            WHERE id = ? AND round_id = ? AND owner_id = ?
          `)
          .run(
            now,
            round.status === "paused" ? 1 : 0,
            now,
            input.promptId,
            input.roundId,
            this.ownerId
          );
        database
          .prepare(`
            UPDATE interview_rounds
            SET
              timing_started_at = COALESCE(timing_started_at, ?),
              state_version = state_version + 1,
              updated_at = ?
            WHERE id = ? AND owner_id = ?
          `)
          .run(now, now, input.roundId, this.ownerId);
      }
      return this.readDetail(database, input.roundId);
    });
  }

  async answer(
    roundId: string,
    promptId: string,
    input: AnswerRequest
  ): Promise<RoundDetail> {
    assertNonEmpty(roundId, "roundId");
    assertNonEmpty(promptId, "promptId");
    assertNonEmpty(input.text, "text");
    assertRequestId(input.requestId);
    if (
      typeof input.input !== "object" ||
      input.input === null ||
      (input.input.mode !== "text" && input.input.mode !== "voice")
    ) {
      throw new RoundServiceError(
        400,
        "INVALID_ROUND_INPUT",
        "input.mode must be text or voice"
      );
    }
    if (input.input.mode === "voice") {
      assertNonEmpty(input.voiceDraftId, "voiceDraftId");
    }
    const normalized = {
      roundId,
      promptId,
      text: input.text,
      input: { mode: input.input.mode },
      voiceDraftId:
        input.input.mode === "voice" ? input.voiceDraftId : null
    };
    const hash = hashRequest(normalized);

    const initial = this.database.transaction((database) => {
      const receipt = this.readReceipt(
        database,
        "answer_prompt",
        input.requestId
      );
      if (receipt) {
        this.assertReceiptMatches(receipt, hash);
        return {
          detail: this.parseReceiptDetail(receipt),
          replay: true,
          audioDrafts: []
        };
      }

      const round = this.requireRound(database, roundId);
      if (round.status === "ended") {
        throw new RoundServiceError(
          409,
          "ROUND_ENDED",
          "The round has already ended"
        );
      }
      if (round.status === "paused") {
        throw new RoundServiceError(
          409,
          "ROUND_STATE_CONFLICT",
          "Resume the round before answering"
        );
      }
      const prompt = database
        .prepare(`
          SELECT
            id,
            round_id,
            topic_id,
            ordinal,
            kind,
            source,
            text,
            status,
            shown_at,
            submitted_at,
            prompt_paused_at,
            prompt_paused_total_ms,
            elapsed_ms,
            created_at
          FROM round_prompts
          WHERE id = ? AND round_id = ? AND owner_id = ?
        `)
        .get(promptId, roundId, this.ownerId) as PromptRow | undefined;
      if (!prompt) {
        throw new RoundServiceError(
          404,
          "PROMPT_NOT_FOUND",
          "Prompt not found in this round"
        );
      }
      const existingAnswer = database
        .prepare(`
          SELECT 1 AS found
          FROM round_answers
          WHERE prompt_id = ? AND owner_id = ?
        `)
        .get(promptId, this.ownerId);
      if (prompt.status === "answered" || existingAnswer) {
        throw new RoundServiceError(
          409,
          "PROMPT_ALREADY_ANSWERED",
          "This prompt already has a committed answer",
          { round: this.readDetail(database, roundId) }
        );
      }
      if (round.current_prompt_id !== promptId || (prompt.kind === "intro" && prompt.source === "fixed")) {
        throw new RoundServiceError(
          409,
          "PROMPT_NOT_CURRENT",
          "The prompt is no longer the current prompt"
        );
      }
      if (prompt.status !== "awaiting") {
        throw new RoundServiceError(
          409,
          "ROUND_STATE_CONFLICT",
          "Only an awaiting prompt can be answered"
        );
      }

      const now = readClock(this.now);
      const shownAt = prompt.shown_at ?? now;
      if (prompt.shown_at === null) {
        database
          .prepare(`
            UPDATE interview_rounds
            SET
              timing_started_at = COALESCE(timing_started_at, ?),
              updated_at = ?
            WHERE id = ? AND owner_id = ?
          `)
          .run(now, now, roundId, this.ownerId);
      }
      const elapsed = promptElapsedMs(
        shownAt,
        now,
        prompt.prompt_paused_total_ms,
        prompt.prompt_paused_at,
        now
      );
      if (elapsed === null) {
        throw new RoundServiceError(
          409,
          "ROUND_STATE_CONFLICT",
          "Prompt timing could not be established"
        );
      }
      let timing: AnswerTiming;
      let answerText = input.text;
      let voiceDraftId: string | null = null;
      let audioDrafts: Array<{
        id: string;
        fileName: string | null;
      }> = [];
      if (input.input.mode === "voice") {
        if (!this.voiceDrafts) {
          throw new RoundServiceError(
            409,
            "ROUND_STATE_CONFLICT",
            "Voice input is not configured"
          );
        }
        const prepared = this.voiceDrafts.prepareVoiceAnswer(database, {
          draftId: input.voiceDraftId!,
          roundId,
          promptId,
          text: input.text,
          now
        });
        timing = prepared.timing;
        answerText = prepared.text;
        voiceDraftId = input.voiceDraftId!;
        audioDrafts = prepared.audioDrafts;
      } else {
        const pausedMs =
          prompt.shown_at === null
            ? 0
            : pausedBetween(
                database,
                promptId,
                this.ownerId,
                shownAt,
                now
              );
        timing = {
          mode: "text",
          totalMs: elapsed,
          pausedMs
        };
        if (this.voiceDrafts) {
          audioDrafts = this.voiceDrafts.discardPromptDrafts(
            database,
            roundId,
            promptId,
            now
          );
        }
      }
      const answerElapsedMs =
        timing.mode === "voice"
          ? timing.recordingStartWaitMs + timing.recordedMs
          : timing.totalMs;

      database
        .prepare(`
          INSERT INTO round_answers (
            id,
            owner_id,
            round_id,
            prompt_id,
            topic_id,
            text,
            input_mode,
            voice_draft_id,
            shown_at,
            submitted_at,
            elapsed_ms,
            timing_json,
            created_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          `answer_${this.newId()}`,
          this.ownerId,
          roundId,
          promptId,
          prompt.topic_id,
          answerText,
          input.input.mode,
          voiceDraftId,
          shownAt,
          now,
          answerElapsedMs,
          JSON.stringify(timing),
          now
        );

      database
        .prepare(`
          UPDATE round_prompts
          SET
            status = 'answered',
            shown_at = ?,
            submitted_at = ?,
            prompt_paused_at = NULL,
            elapsed_ms = ?
          WHERE id = ? AND round_id = ? AND owner_id = ?
        `)
        .run(
          shownAt,
          now,
          answerElapsedMs,
          promptId,
          roundId,
          this.ownerId
        );

      if (prompt.kind !== "intro" || !this.endFormalRoundIfReady(database, roundId, now)) {
        const stage = prompt.kind === "intro" ? "plan" : "question";
        const topicId = prompt.kind === "intro" ? null : prompt.topic_id;
        database
          .prepare(`
            INSERT INTO round_generation_jobs (
              round_id,
              owner_id,
              stage,
              status,
              topic_id,
              after_prompt_id,
              request_id,
              token,
              attempt,
              last_error,
              updated_at
            )
            VALUES (?, ?, ?, 'pending', ?, ?, ?, NULL, 0, NULL, ?)
            ON CONFLICT(round_id) DO UPDATE SET
              stage = excluded.stage,
              status = 'pending',
              topic_id = excluded.topic_id,
              after_prompt_id = excluded.after_prompt_id,
              request_id = excluded.request_id,
              token = NULL,
              attempt = 0,
              last_error = NULL,
              updated_at = excluded.updated_at
          `)
          .run(
            roundId,
            this.ownerId,
            stage,
            topicId,
            promptId,
            `generation_${this.newId()}`,
            now
          );

        database
          .prepare(`
            UPDATE interview_rounds
            SET
              status = 'generating',
              paused_from_status = NULL,
              current_prompt_id = NULL,
              state_version = state_version + 1,
              updated_at = ?
            WHERE id = ? AND owner_id = ?
          `)
          .run(now, roundId, this.ownerId);
      }

      const detail = this.readDetail(database, roundId);
      this.writeReceipt(
        database,
        "answer_prompt",
        input.requestId,
        hash,
        detail,
        now
      );
      return { detail, replay: false, audioDrafts };
    });

    if (initial.replay) {
      return initial.detail;
    }
    if (this.voiceDrafts && initial.audioDrafts.length > 0) {
      await this.voiceDrafts.finalizeAudioDeletion(initial.audioDrafts);
    }
    await this.driveRound(roundId);
    return this.readRound(roundId);
  }

  async skip(roundId: string, promptId: string, input: SkipRequest) {
    assertNonEmpty(roundId, "roundId");
    assertNonEmpty(promptId, "promptId");
    assertRequestId(input.requestId);
    const hash = hashRequest({ roundId, promptId });

    const initial = this.database.transaction((database) => {
      const receipt = this.readReceipt(
        database,
        "skip_prompt",
        input.requestId
      );
      if (receipt) {
        this.assertReceiptMatches(receipt, hash);
        return {
          detail: this.parseReceiptDetail(receipt),
          replay: true
        };
      }

      const round = this.requireRound(database, roundId);
      if (round.status === "ended") {
        throw new RoundServiceError(
          409,
          "ROUND_ENDED",
          "The round has already ended"
        );
      }
      if (round.status === "paused") {
        throw new RoundServiceError(
          409,
          "ROUND_STATE_CONFLICT",
          "Resume the round before skipping"
        );
      }
      const prompt = database
        .prepare(`
          SELECT
            id,
            round_id,
            topic_id,
            ordinal,
            kind,
            source,
            text,
            status,
            shown_at,
            submitted_at,
            prompt_paused_at,
            prompt_paused_total_ms,
            elapsed_ms,
            created_at
          FROM round_prompts
          WHERE id = ? AND round_id = ? AND owner_id = ?
        `)
        .get(promptId, roundId, this.ownerId) as PromptRow | undefined;
      if (!prompt) {
        throw new RoundServiceError(
          404,
          "PROMPT_NOT_FOUND",
          "Prompt not found in this round"
        );
      }
      if (prompt.kind === "intro") {
        throw new RoundServiceError(
          409,
          "ROUND_STATE_CONFLICT",
          "The introduction is required before the topic plan"
        );
      }
      const generationJob = this.readJob(database, roundId);
      const latestPrompt = this.readPrompts(database, roundId).at(-1);
      const isCurrent = round.current_prompt_id === promptId;
      const canSkipDuringGeneration =
        prompt.status === "answered" &&
        prompt.topic_id !== null &&
        (round.status === "generating" ||
          round.status === "needs_retry") &&
        generationJob?.stage === "question" &&
        generationJob.topic_id === prompt.topic_id &&
        latestPrompt?.topic_id === prompt.topic_id;
      if (!isCurrent && !canSkipDuringGeneration) {
        throw new RoundServiceError(
          409,
          "PROMPT_NOT_CURRENT",
          "Only the current topic prompt can be skipped"
        );
      }
      const promptToSkip =
        canSkipDuringGeneration && latestPrompt
          ? latestPrompt
          : prompt;
      if (promptToSkip.status === "skipped") {
        throw new RoundServiceError(
          409,
          "ROUND_STATE_CONFLICT",
          "The topic has already been skipped"
        );
      }

      const now = readClock(this.now);
      database
        .prepare(`
          UPDATE round_prompts
          SET
            status = 'skipped',
            prompt_paused_at = NULL
          WHERE id = ? AND round_id = ? AND owner_id = ?
        `)
        .run(promptToSkip.id, roundId, this.ownerId);

      const nextTopic = database
        .prepare(`
          SELECT next.id, next.ordinal
          FROM round_topics AS current
          JOIN round_topics AS next
            ON next.round_id = current.round_id
           AND next.ordinal > current.ordinal
          WHERE current.id = ? AND current.round_id = ? AND current.owner_id = ?
          ORDER BY next.ordinal ASC
          LIMIT 1
        `)
        .get(promptToSkip.topic_id, roundId, this.ownerId) as
        | { id: string; ordinal: number }
        | undefined;

      if (this.endFormalRoundIfReady(database, roundId, now)) {
        // Automatic completion takes precedence over the next planned topic.
      } else if (nextTopic) {
        database
          .prepare(`
            INSERT INTO round_generation_jobs (
              round_id,
              owner_id,
              stage,
              status,
              topic_id,
              after_prompt_id,
              request_id,
              token,
              owner_instance_id,
              lease_expires_at,
              attempt,
              last_error,
              updated_at
            )
            VALUES (?, ?, 'question', 'pending', ?, NULL, ?, NULL, NULL, NULL, 0, NULL, ?)
            ON CONFLICT(round_id) DO UPDATE SET
              stage = 'question',
              status = 'pending',
              topic_id = excluded.topic_id,
              after_prompt_id = NULL,
              request_id = excluded.request_id,
              token = NULL,
              owner_instance_id = NULL,
              lease_expires_at = NULL,
              attempt = 0,
              last_error = NULL,
              updated_at = excluded.updated_at
          `)
          .run(
            roundId,
            this.ownerId,
            nextTopic.id,
            `generation_${this.newId()}`,
            now
          );

        database
          .prepare(`
            UPDATE interview_rounds
            SET
              status = 'generating',
              paused_from_status = NULL,
              current_prompt_id = NULL,
              state_version = state_version + 1,
              updated_at = ?
            WHERE id = ? AND owner_id = ?
          `)
          .run(now, roundId, this.ownerId);
      } else if (round.round_type === "formal") {
        this.scheduleSupplementalQuestion(database, roundId, now);
      } else {
        database
          .prepare(`
            UPDATE round_generation_jobs
            SET
              status = 'idle',
              token = NULL,
              owner_instance_id = NULL,
              lease_expires_at = NULL,
              last_error = NULL,
              updated_at = ?
            WHERE round_id = ? AND owner_id = ?
          `)
          .run(now, roundId, this.ownerId);
        database
          .prepare(`
            UPDATE interview_rounds
            SET
              status = 'ended',
              paused_from_status = NULL,
              current_prompt_id = NULL,
              ended_at = ?,
              paused_at = NULL,
              state_version = state_version + 1,
              updated_at = ?
            WHERE id = ? AND owner_id = ?
          `)
          .run(now, now, roundId, this.ownerId);
      }

      const detail = this.readDetail(database, roundId);
      this.writeReceipt(
        database,
        "skip_prompt",
        input.requestId,
        hash,
        detail,
        now
      );
      return { detail, replay: false };
    });

    if (initial.replay) {
      return initial.detail;
    }
    this.activeControllers.get(roundId)?.abort();
    await this.driveRound(roundId);
    return this.readRound(roundId);
  }

  pause(roundId: string, input: RoundControlRequest): RoundDetail {
    assertNonEmpty(roundId, "roundId");
    assertRequestId(input.requestId);
    const hash = hashRequest({ roundId });

    return this.database.transaction((database) => {
      const receipt = this.readReceipt(
        database,
        "pause_round",
        input.requestId
      );
      if (receipt) {
        this.assertReceiptMatches(receipt, hash);
        return this.parseReceiptDetail(receipt);
      }
      const round = this.requireRound(database, roundId);
      if (round.status === "ended") {
        throw new RoundServiceError(
          409,
          "ROUND_ENDED",
          "The round has already ended"
        );
      }

      const now = readClock(this.now);
      if (round.status !== "paused") {
        database
          .prepare(`
            UPDATE interview_rounds
            SET
              paused_from_status = status,
              status = 'paused',
              paused_at = ?,
              state_version = state_version + 1,
              updated_at = ?
            WHERE id = ? AND owner_id = ?
          `)
          .run(now, now, roundId, this.ownerId);
        database
          .prepare(`
            UPDATE round_prompts
            SET prompt_paused_at = ?
            WHERE id = ? AND round_id = ? AND owner_id = ?
              AND status = 'awaiting' AND shown_at IS NOT NULL
              AND prompt_paused_at IS NULL
          `)
          .run(
            now,
            round.current_prompt_id,
            roundId,
            this.ownerId
          );
        if (round.current_prompt_id) {
          database
            .prepare(`
              INSERT INTO round_prompt_pauses (
                id,
                owner_id,
                round_id,
                prompt_id,
                started_at,
                ended_at,
                created_at
              )
              SELECT ?, ?, ?, ?, ?, NULL, ?
              WHERE NOT EXISTS (
                SELECT 1
                FROM round_prompt_pauses
                WHERE prompt_id = ? AND owner_id = ? AND ended_at IS NULL
              )
            `)
            .run(
              `pause_${this.newId()}`,
              this.ownerId,
              roundId,
              round.current_prompt_id,
              now,
              now,
              round.current_prompt_id,
              this.ownerId
            );
        }
      }

      const detail = this.readDetail(database, roundId);
      this.writeReceipt(
        database,
        "pause_round",
        input.requestId,
        hash,
        detail,
        now
      );
      return detail;
    });
  }

  async resume(
    roundId: string,
    input: RoundControlRequest
  ): Promise<RoundDetail> {
    assertNonEmpty(roundId, "roundId");
    assertRequestId(input.requestId);
    const hash = hashRequest({ roundId });

    const initial = this.database.transaction((database) => {
      const receipt = this.readReceipt(
        database,
        "resume_round",
        input.requestId
      );
      if (receipt) {
        this.assertReceiptMatches(receipt, hash);
        return {
          detail: this.parseReceiptDetail(receipt),
          replay: true
        };
      }
      const round = this.requireRound(database, roundId);
      if (round.status !== "paused" || round.paused_at === null) {
        throw new RoundServiceError(
          409,
          "ROUND_STATE_CONFLICT",
          "The round is not paused"
        );
      }

      const now = readClock(this.now);
      const pausedFor = openPauseOverlapMs(
        round.timing_started_at,
        round.paused_at,
        now
      );
      database
        .prepare(`
          UPDATE interview_rounds
          SET
            status = paused_from_status,
            paused_from_status = NULL,
            paused_at = NULL,
            paused_total_ms = paused_total_ms + ?,
            state_version = state_version + 1,
            updated_at = ?
          WHERE id = ? AND owner_id = ?
        `)
        .run(pausedFor, now, roundId, this.ownerId);
      database
        .prepare(`
          UPDATE round_prompts
          SET
            prompt_paused_total_ms = prompt_paused_total_ms +
              CASE
                WHEN prompt_paused_at IS NULL THEN 0
                ELSE MAX(0, ? - prompt_paused_at)
              END,
            prompt_paused_at = NULL
          WHERE id = ? AND round_id = ? AND owner_id = ?
        `)
        .run(
          now,
          round.current_prompt_id,
          roundId,
          this.ownerId
        );
      if (round.current_prompt_id) {
        database
          .prepare(`
            UPDATE round_prompt_pauses
            SET ended_at = ?
            WHERE prompt_id = ? AND owner_id = ? AND ended_at IS NULL
          `)
          .run(now, round.current_prompt_id, this.ownerId);
      }

      const detail = this.readDetail(database, roundId);
      this.writeReceipt(
        database,
        "resume_round",
        input.requestId,
        hash,
        detail,
        now
      );
      return { detail, replay: false };
    });

    if (initial.replay) {
      return initial.detail;
    }
    if (
      initial.detail.generation.status === "pending" ||
      (initial.detail.generation.status === "failed" &&
        !(initial.detail.roundKind === "formal" && !initial.detail.plan && !initial.detail.answers.length))
    ) {
      await this.driveRound(roundId);
    }
    return this.readRound(roundId);
  }

  chooseOvertime(roundId: string, input: OvertimeRequest): RoundDetail {
    assertRequestId(input.requestId);
    const { choice, promptId, requestId } = input;
    if (choice !== "all" && choice !== "current") {
      throw new RoundServiceError(400, "INVALID_ROUND_INPUT", "Invalid overtime choice");
    }
    const hash = hashRequest({ roundId, choice, promptId });
    return this.database.transaction((database) => {
      const receipt = this.readReceipt(database, "round_overtime", requestId);
      if (receipt) {
        this.assertReceiptMatches(receipt, hash);
        return this.parseReceiptDetail(receipt);
      }
      const round = this.requireRound(database, roundId);
      const now = readClock(this.now);
      if (round.round_type !== "formal" || round.overtime_choice !== null ||
          !round.current_prompt_id || round.current_prompt_id !== promptId ||
          (round.status !== "awaiting_answer" && round.status !== "awaiting_intro") ||
          round.timing_started_at === null ||
          !isRoundReminderDue(round.timing_started_at, null, round.paused_total_ms, round.paused_at, now)) {
        throw new RoundServiceError(409, "ROUND_STATE_CONFLICT", "当前轮次或题目状态已变化，请刷新后重试。");
      }
      database.prepare(`
        UPDATE interview_rounds SET overtime_choice = ?, state_version = state_version + 1, updated_at = ?
        WHERE id = ? AND owner_id = ?
      `).run(choice, now, roundId, this.ownerId);
      const detail = this.readDetail(database, roundId);
      this.writeReceipt(database, "round_overtime", requestId, hash, detail, now);
      return detail;
    });
  }

  finish(roundId: string, input: RoundControlRequest): RoundDetail {
    assertNonEmpty(roundId, "roundId");
    assertRequestId(input.requestId);
    const hash = hashRequest({ roundId });

    return this.database.transaction((database) => {
      const receipt = this.readReceipt(
        database,
        "finish_round",
        input.requestId
      );
      if (receipt) {
        this.assertReceiptMatches(receipt, hash);
        return this.parseReceiptDetail(receipt);
      }

      const round = this.requireRound(database, roundId);
      const now = readClock(this.now);
      if (round.status !== "ended") {
        if (round.round_type === "formal" && round.timing_started_at !== null &&
            isRoundReminderDue(round.timing_started_at, null, round.paused_total_ms, round.paused_at, now)) {
          database.prepare("UPDATE interview_rounds SET overtime_choice = 'stop' WHERE id = ? AND owner_id = ?")
            .run(roundId, this.ownerId);
        }
        const pausedFor = openPauseOverlapMs(
          round.timing_started_at,
          round.paused_at,
          now
        );
        database
          .prepare(`
            UPDATE round_prompts
            SET
              status = CASE WHEN status = 'awaiting' THEN 'unanswered' ELSE status END,
              prompt_paused_at = NULL
            WHERE id = ? AND round_id = ? AND owner_id = ?
          `)
          .run(
            round.current_prompt_id,
            roundId,
            this.ownerId
          );
        database
          .prepare(`
            UPDATE round_generation_jobs
            SET status = 'cancelled', token = NULL, updated_at = ?
            WHERE round_id = ? AND owner_id = ?
              AND status IN ('pending', 'in_flight', 'failed')
          `)
          .run(now, roundId, this.ownerId);
        if (round.current_prompt_id) {
          database
            .prepare(`
              UPDATE round_prompt_pauses
              SET ended_at = ?
              WHERE prompt_id = ? AND owner_id = ? AND ended_at IS NULL
            `)
            .run(now, round.current_prompt_id, this.ownerId);
        }
        database
          .prepare(`
            UPDATE interview_rounds
            SET
              status = 'ended',
              paused_from_status = NULL,
              current_prompt_id = NULL,
              ended_at = ?,
              paused_at = NULL,
              paused_total_ms = paused_total_ms + ?,
              state_version = state_version + 1,
              updated_at = ?
            WHERE id = ? AND owner_id = ?
          `)
          .run(pausedFor, now, now, roundId, this.ownerId);
      }

      const detail = this.readDetail(database, roundId);
      this.writeReceipt(
        database,
        "finish_round",
        input.requestId,
        hash,
        detail,
        now
      );
      return detail;
    });
  }

  async advance(roundId: string): Promise<RoundDetail> {
    assertNonEmpty(roundId, "roundId");
    const initial = this.readRound(roundId);
    if (initial.status !== "paused" && initial.status !== "ended") {
      await this.driveRound(roundId);
    }
    return this.readRound(roundId);
  }

  async recoverPendingActions(): Promise<void> {
    const roundIds = this.database.transaction((database) => {
      const now = readClock(this.now);
      // Retire only unanswered fallback openings. Never send them automatically.
      const legacy = database.prepare(`
        SELECT r.id FROM interview_rounds r
        JOIN round_generation_jobs j ON j.round_id = r.id AND j.owner_id = r.owner_id
        JOIN round_prompts p ON p.id = r.current_prompt_id AND p.round_id = r.id
        WHERE r.owner_id = ? AND r.ended_at IS NULL
          AND (r.status = 'awaiting_intro' OR (r.status = 'paused' AND r.paused_from_status = 'awaiting_intro'))
          AND p.kind = 'intro' AND p.source = 'fixed' AND p.status = 'awaiting'
          AND j.status = 'idle' AND j.last_error = 'MODEL_OPENING_FALLBACK'
          AND NOT EXISTS (SELECT 1 FROM round_answers a WHERE a.prompt_id = p.id)
      `).all(this.ownerId);
      for (const { id } of legacy) {
        database.prepare(`
          UPDATE interview_rounds SET
            status = CASE WHEN status = 'paused' THEN 'paused' ELSE 'needs_retry' END,
            paused_from_status = CASE WHEN status = 'paused' THEN 'needs_retry' END,
            timing_started_at = NULL, paused_total_ms = 0, state_version = state_version + 1, updated_at = ?
          WHERE id = ? AND owner_id = ?
        `).run(now, id, this.ownerId);
        database.prepare(`
          UPDATE round_generation_jobs SET status = 'failed', last_error = '开场生成失败，请重试或切换模型。', updated_at = ?
          WHERE round_id = ? AND owner_id = ?
        `).run(now, id, this.ownerId);
      }
      database
        .prepare(`
          UPDATE round_generation_jobs
          SET
            status = 'pending',
            token = NULL,
            owner_instance_id = NULL,
            lease_expires_at = NULL,
            updated_at = ?
          WHERE owner_id = ?
            AND (
              (status = 'failed' AND NOT (stage = 'plan' AND after_prompt_id IS NULL))
              OR (
                status = 'in_flight'
                AND (
                  owner_instance_id IS NULL
                  OR lease_expires_at IS NULL
                  OR lease_expires_at <= ?
                  OR NOT EXISTS (
                    SELECT 1
                    FROM service_instances AS instance
                    WHERE instance.id = round_generation_jobs.owner_instance_id
                      AND instance.owner_id = round_generation_jobs.owner_id
                      AND instance.closed_at IS NULL
                  )
                )
              )
            )
        `)
        .run(now, this.ownerId, now);
      database
        .prepare(`
          UPDATE interview_rounds
          SET status = 'needs_retry', updated_at = ?
          WHERE owner_id = ? AND status = 'generating'
            AND id IN (
              SELECT round_id
              FROM round_generation_jobs
              WHERE owner_id = ? AND status = 'pending'
            )
        `)
        .run(now, this.ownerId, this.ownerId);

      const rows = database
        .prepare(`
          SELECT round_id
          FROM round_generation_jobs
          WHERE owner_id = ? AND status = 'pending'
          ORDER BY updated_at ASC, round_id ASC
        `)
        .all(this.ownerId) as Array<{ round_id: string }>;
      return rows.map((row) => row.round_id);
    });

    for (const roundId of roundIds) {
      await this.driveRound(roundId);
    }
  }

  async close(): Promise<void> {
    this.closePromise ??= this.closeInternal();
    return this.closePromise;
  }

  async waitForIdle(): Promise<void> {
    while (this.activeGenerations.size > 0) {
      await Promise.allSettled([...this.activeGenerations.values()]);
    }
  }

  cancelGeneration(roundIds: readonly string[]): void {
    for (const roundId of roundIds) {
      this.activeControllers.get(roundId)?.abort();
    }
  }

  private async closeInternal(): Promise<void> {
    this.closed = true;
    for (const controller of this.activeControllers.values()) {
      controller.abort();
    }
    await this.waitForIdle();

    if (!this.database.connection.isOpen) {
      return;
    }
    this.database.transaction((database) => {
      const now = readClock(this.now);
      database
        .prepare(`
          UPDATE service_instances
          SET closed_at = ?, heartbeat_at = ?
          WHERE id = ? AND owner_id = ?
        `)
        .run(now, now, this.instanceId, this.ownerId);
      database
        .prepare(`
          UPDATE round_generation_jobs
          SET
            status = 'pending',
            token = NULL,
            owner_instance_id = NULL,
            lease_expires_at = NULL,
            updated_at = ?
          WHERE owner_id = ? AND owner_instance_id = ?
            AND status = 'in_flight'
        `)
        .run(now, this.ownerId, this.instanceId);
    });
  }

  private hasPendingJob(roundId: string): boolean {
    if (this.closed) {
      return false;
    }
    return this.database.transaction((database) => {
      const round = this.readRoundRow(database, roundId);
      const job = this.readJob(database, roundId);
      return (
        round !== undefined &&
        round.status !== "ended" &&
        round.status !== "paused" &&
        job?.status === "pending"
      );
    });
  }

  private driveRound(roundId: string): Promise<void> {
    if (this.closed) {
      return Promise.resolve();
    }
    const existing = this.activeGenerations.get(roundId);
    if (existing) {
      return existing;
    }

    const operation = this.drainPending(roundId).finally(() => {
      this.activeGenerations.delete(roundId);
    });
    this.activeGenerations.set(roundId, operation);
    return operation;
  }

  private async drainPending(roundId: string): Promise<void> {
    while (true) {
      const claim = this.claimPendingJob(roundId);
      if (!claim) {
        return;
      }

      let raw: string;
      try {
        // Check the persisted prompts at claim time so retries from older
        // versions also advance without asking the agent to end the topic.
        if (claim.job.stage === "question" && claim.job.topic_id !== null &&
            this.readPrompts(this.database.connection, roundId).filter(prompt =>
              prompt.topic_id === claim.job.topic_id && prompt.kind === "follow_up" &&
              prompt.status === "answered"
            ).length >= 3) {
          if (this.commitQuestion(roundId, claim.token, { version: 1, action: "complete" })) continue;
          return;
        }
        raw = await this.callModel(claim.job, claim.round);
      } catch (error) {
        this.activeControllers.delete(roundId);
        if (this.closed) {
          return;
        }
        const round = this.database.transaction((database) =>
          this.readRoundRow(database, roundId)
        );
        if (!round) {
          return;
        }
        this.recordGenerationFailure(roundId, claim.token, error);
        if (this.hasPendingJob(roundId)) {
          continue;
        }
        return;
      }
      this.activeControllers.delete(roundId);

      if (!this.isClaimCurrent(roundId, claim.token)) {
        if (this.hasPendingJob(roundId)) {
          continue;
        }
        return;
      }

      let shouldContinue: boolean;
      try {
        shouldContinue =
          claim.job.stage === "plan" &&
          this.isOpeningGeneration(claim.job)
            ? this.commitOpening(roundId, claim.token, raw)
            : claim.job.stage === "plan"
            ? this.commitPlan(roundId, claim.token, raw)
            : this.commitQuestion(roundId, claim.token, parseQuestion(raw));
      } catch (error) {
        if (error instanceof ModelOutputError) {
          new CallLog(this.database.connection).rejectOutput(
            `${claim.job.request_id}:${claim.job.attempt}`, error
          );
        }
        this.recordGenerationFailure(roundId, claim.token, error);
        if (this.hasPendingJob(roundId)) {
          continue;
        }
        return;
      }
      if (!shouldContinue) {
        if (this.hasPendingJob(roundId)) {
          continue;
        }
        return;
      }
    }
  }

  private isClaimCurrent(roundId: string, token: string): boolean {
    return this.database.transaction((database) => {
      const job = this.readJob(database, roundId);
      return job?.status === "in_flight" && job.token === token;
    });
  }

  private claimPendingJob(
    roundId: string
  ): { job: JobRow; round: RoundRow; token: string } | undefined {
    if (this.closed) {
      return undefined;
    }
    return this.database.transaction((database) => {
      const round = this.readRoundRow(database, roundId);
      const job = this.readJob(database, roundId);
      if (
        !round ||
        !job ||
        round.status === "ended" ||
        round.status === "paused"
      ) {
        return undefined;
      }

      const now = readClock(this.now);
      const expiredInFlight =
        job.status === "in_flight" &&
        (job.lease_expires_at === null || job.lease_expires_at <= now);
      if (
        job.status !== "pending" &&
        job.status !== "failed" &&
        !expiredInFlight
      ) {
        return undefined;
      }

      const token = `attempt_${this.newId()}`;
      const result = database
        .prepare(`
          UPDATE round_generation_jobs
          SET
            status = 'in_flight',
            token = ?,
            owner_instance_id = ?,
            lease_expires_at = ?,
            attempt = attempt + 1,
            last_error = NULL,
            updated_at = ?
          WHERE round_id = ? AND owner_id = ?
            AND (
              status IN ('pending', 'failed')
              OR (
                status = 'in_flight'
                AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
              )
            )
        `)
        .run(
          token,
          this.instanceId,
          now + GENERATION_LEASE_MS,
          now,
          roundId,
          this.ownerId,
          now
        );
      if (Number(result.changes) !== 1) {
        return undefined;
      }
      database
        .prepare(`
          UPDATE interview_rounds
          SET
            status = 'generating',
            paused_from_status = NULL,
            updated_at = ?
          WHERE id = ? AND owner_id = ?
        `)
        .run(now, roundId, this.ownerId);

      return {
        round: {
          ...round,
          status: "generating"
        },
        job: {
          ...job,
          status: "in_flight",
          token,
          owner_instance_id: this.instanceId,
          lease_expires_at: now + GENERATION_LEASE_MS,
          attempt: job.attempt + 1
        },
        token
      };
    });
  }

  sessionId(roundId: string, fallback: string): string {
    // Route changes have their own audit IDs. Keep a single SDK history even
    // when resuming a pre-migration round which has already changed routes.
    const originalRoute = this.database.connection.prepare(`
      SELECT previous_conversation_id FROM round_route_changes
      WHERE owner_id = ? AND round_id = ?
      ORDER BY rowid LIMIT 1
    `).get(this.ownerId, roundId);
    return originalRoute ? String(originalRoute.previous_conversation_id) : fallback;
  }

  async nextRoute(round: RoundDetail): Promise<Route> {
    return effectiveRoundRoute(round, await this.roundOverride?.());
  }

  private async callModel(job: JobRow, round: RoundRow): Promise<string> {
    if (job.token === null) {
      throw new ModelOutputError("Generation job token is missing");
    }
    const override = await this.roundOverride?.();
    if (override) {
      this.database.transaction(db => {
        const current = this.requireRound(db, round.id);
        const latest = db.prepare("SELECT MAX(changed_at) AS changed FROM round_route_changes WHERE round_id = ? AND owner_id = ?")
          .get(round.id, this.ownerId);
        if (override.changedAt <= Number(latest?.changed ?? current.created_at)) return;
        const route = override.route;
        if (current.route_connection_id === route.connectionId && current.route_model === route.model) return;
        const claimed = db.prepare("SELECT 1 FROM round_generation_jobs WHERE round_id = ? AND owner_id = ? AND token = ? AND status = 'in_flight'")
          .get(round.id, this.ownerId, job.token);
        if (!claimed) throw new ModelOutputError("Generation job expired");
        db.prepare(`INSERT INTO round_route_changes (
          id, owner_id, round_id, request_id, from_connection_id, from_model, to_connection_id, to_model,
          previous_conversation_id, conversation_id, changed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          "route_change_" + this.newId(), this.ownerId, round.id, "default_" + this.newId(),
          current.route_connection_id, current.route_model, route.connectionId, route.model,
          current.conversation_id, current.conversation_id, override.changedAt
        );
        db.prepare("UPDATE interview_rounds SET route_connection_id = ?, route_model = ? WHERE id = ? AND owner_id = ?")
          .run(route.connectionId, route.model, round.id, this.ownerId);
        round.route_connection_id = route.connectionId;
        round.route_model = route.model;
      });
    }
    const messages = this.buildModelMessages(job, round);
    const request: ModelCompletionRequest = {
      route: {
        connectionId: round.route_connection_id,
        model: round.route_model
      },
      conversationId: this.sessionId(round.id, round.conversation_id),
      // A rejected model response is already a completed turn to the SDK.
      requestId: `${job.request_id}:${job.attempt}`,
      purpose: this.isOpeningGeneration(job) ? "intro" : job.stage,
      messages
    };
    const controller = new AbortController();
    this.activeControllers.set(round.id, controller);
    const watch = startExternalTaskWatch({
      controller,
      database: this.database.connection,
      ownerId: this.ownerId,
      resource: "round",
      resourceId: round.id,
      token: job.token
    });
    try {
      return await this.modelGateway.complete(request, controller.signal);
    } finally {
      watch.stop();
      this.activeControllers.delete(round.id);
    }
  }

  private isOpeningGeneration(job: JobRow): boolean {
    // Planning after an introduction always references the submitted prompt.
    return job.stage === "plan" && job.after_prompt_id === null;
  }

  private buildModelMessages(
    job: JobRow,
    round: RoundRow
  ): ModelMessage[] {
    const detail = this.database.transaction((database) =>
      this.mapDetail(
        database,
        this.requireRound(database, round.id),
        readClock(this.now)
      )
    );

    if (this.isOpeningGeneration(job)) {
      const interview = this.database.transaction((database) =>
        database
          .prepare(`
            SELECT role, company, jd, compensation
            FROM interviews
            WHERE id = ? AND owner_id = ?
          `)
          .get(round.interview_id, this.ownerId)
      ) as {
        role: string;
        company: string | null;
        jd: string | null;
        compensation: string | null;
      };
      return buildInterviewIntroMessages({
        company: interview.company,
        compensation: interview.compensation,
        jd: interview.jd,
        resume: detail.resumeVersion.markdown,
        resumeVersion: detail.resumeVersion.versionNumber,
        role: interview.role
      });
    }

    if (job.stage === "plan") {
      const interview = this.database.transaction((database) =>
        database
          .prepare(`
            SELECT role, company, jd, compensation
            FROM interviews
            WHERE id = ? AND owner_id = ?
          `)
          .get(round.interview_id, this.ownerId)
      ) as {
        role: string;
        company: string | null;
        jd: string | null;
        compensation: string | null;
      };
      const history =
        round.ignore_history === 1
          ? []
          : this.database.transaction((database) =>
              database
                .prepare(`
                  SELECT
                    substr(prompt.text, 1, 240) AS prompt_text,
                    substr(answer.text, 1, 480) AS answer_text
                  FROM round_prompts AS prompt
                  JOIN round_answers AS answer
                    ON answer.prompt_id = prompt.id
                   AND answer.owner_id = prompt.owner_id
                  JOIN interview_rounds AS previous
                    ON previous.id = prompt.round_id
                   AND previous.owner_id = prompt.owner_id
                  WHERE previous.interview_id = ?
                    AND previous.id <> ?
                    AND previous.formal_number < ?
                    AND previous.round_type = 'formal'
                    AND previous.parent_round_id IS NULL
                    AND previous.owner_id = ?
                  ORDER BY previous.formal_number DESC, prompt.ordinal ASC
                  LIMIT 40
                `)
                .all(
                  round.interview_id,
                  round.id,
                  round.formal_number,
                  this.ownerId
                )
            );
      const reportSummaries: InterviewPlanReportSummary[] =
        round.ignore_history === 1
          ? []
          : this.database.transaction((database) =>
              (
                database
                  .prepare(`
                    SELECT report.round_id, report.report_json
                    FROM round_reports AS report
                    JOIN interview_rounds AS previous
                      ON previous.id = report.round_id
                     AND previous.owner_id = report.owner_id
                    WHERE previous.interview_id = ?
                      AND previous.id <> ?
                      AND previous.formal_number < ?
                      AND previous.parent_round_id IS NULL
                      AND previous.owner_id = ?
                      AND report.status = 'ready'
                      AND report.report_json IS NOT NULL
                    ORDER BY previous.formal_number DESC
                    LIMIT 6
                  `)
                  .all(
                    round.interview_id,
                    round.id,
                    round.formal_number,
                    this.ownerId
                  ) as Array<{ round_id: string; report_json: string }>
              ).map((row) => {
                const parsed = JSON.parse(row.report_json) as {
                  questions?: Array<{
                    topicId: string;
                    title: string;
                    objective: string;
                    status: string;
                    score: number | null;
                    gaps: string[];
                    improvements: string[];
                  }>;
                };
                return {
                  roundId: row.round_id,
                  weakTopics: (parsed.questions ?? [])
                    .filter(
                      (question) =>
                        question.status !== "answered" ||
                        (question.score !== null && question.score <= 3) ||
                        question.gaps.length > 0 ||
                        question.improvements.length > 0
                    )
                    .map((question) => ({
                      id: question.topicId,
                      title: question.title,
                      objective: question.objective,
                      status: question.status,
                      gaps: question.gaps
                    }))
                };
              })
            );

      return buildInterviewPlanMessages({
        company: interview.company,
        compensation: interview.compensation,
        history: history as Array<{
          prompt_text: string;
          answer_text: string;
        }>,
        introAnswer: detail.answers.find(
          (answer) => answer.topicId === null
        )?.text,
        jd: interview.jd,
        reportSummaries,
        resume: detail.resumeVersion.markdown,
        resumeVersion: detail.resumeVersion.versionNumber,
        role: interview.role
      });
    }

    if (job.topic_id === null) {
      throw new ModelOutputError("Question generation has no current topic");
    }
    return buildInterviewQuestionMessages(detail, job.topic_id);
  }

  private commitOpening(
    roundId: string,
    token: string,
    raw: string
  ): boolean {
    const text = parseIntro(raw);
    return this.database.transaction((database) => {
      const now = readClock(this.now);
      const round = this.requireRound(database, roundId);
      const job = this.readJob(database, roundId);
      if (
        !job ||
        job.status !== "in_flight" ||
        job.token !== token ||
        !this.isOpeningGeneration(job)
      ) {
        return false;
      }
      if (round.status === "ended") {
        database
          .prepare(`
            UPDATE round_generation_jobs
            SET status = 'cancelled', token = NULL, updated_at = ?
            WHERE round_id = ? AND owner_id = ?
          `)
          .run(now, roundId, this.ownerId);
        return false;
      }
      if (round.status === "paused") {
        database
          .prepare(`
            UPDATE round_generation_jobs
            SET status = 'pending', token = NULL, updated_at = ?
            WHERE round_id = ? AND owner_id = ?
          `)
          .run(now, roundId, this.ownerId);
        return false;
      }

      const promptId = round.current_prompt_id ?? `prompt_${this.newId()}`;
      if (round.current_prompt_id === null) {
        database.prepare(`
          INSERT INTO round_prompts (
            id, owner_id, round_id, ordinal, kind, source, text, status, created_at
          ) VALUES (?, ?, ?, 1, 'intro', 'model', ?, 'awaiting', ?)
        `).run(promptId, this.ownerId, roundId, text, now);
      } else {
        // Older builds reserved the first prompt before the model responded.
        database.prepare(`
          UPDATE round_prompts SET source = 'model', text = ?, shown_at = NULL,
            prompt_paused_at = NULL, prompt_paused_total_ms = 0
          WHERE id = ? AND round_id = ? AND owner_id = ? AND kind = 'intro' AND source = 'fixed'
        `).run(text, promptId, roundId, this.ownerId);
      }
      database
        .prepare(`
          UPDATE interview_rounds
          SET
            status = 'awaiting_intro',
            current_prompt_id = ?,
            paused_from_status = NULL,
            state_version = state_version + 1,
            updated_at = ?
          WHERE id = ? AND owner_id = ?
        `)
        .run(promptId, now, roundId, this.ownerId);
      database
        .prepare(`
          UPDATE round_generation_jobs
          SET
            status = 'idle',
            token = NULL,
            owner_instance_id = NULL,
            lease_expires_at = NULL,
            last_error = NULL,
            updated_at = ?
          WHERE round_id = ? AND owner_id = ?
        `)
        .run(now, roundId, this.ownerId);
      return false;
    });
  }

  private commitPlan(
    roundId: string,
    token: string,
    raw: string
  ): boolean {
    const plan = parsePlan(raw);
    return this.database.transaction((database) => {
      const now = readClock(this.now);
      const round = this.requireRound(database, roundId);
      const job = this.readJob(database, roundId);
      if (
        !job ||
        job.status !== "in_flight" ||
        job.token !== token
      ) {
        return false;
      }
      if (round.status === "ended") {
        database
          .prepare(`
            UPDATE round_generation_jobs
            SET status = 'cancelled', token = NULL, updated_at = ?
            WHERE round_id = ? AND owner_id = ?
          `)
          .run(now, roundId, this.ownerId);
        return false;
      }
      if (round.status === "paused") {
        database
          .prepare(`
            UPDATE round_generation_jobs
            SET status = 'pending', token = NULL, updated_at = ?
            WHERE round_id = ? AND owner_id = ?
          `)
          .run(now, roundId, this.ownerId);
        return false;
      }
      if (this.readTopics(database, roundId).length > 0) {
        throw new ModelOutputError("Round already has a plan");
      }

      const insertTopic = database.prepare(`
        INSERT INTO round_topics (
          id,
          owner_id,
          round_id,
          ordinal,
          title,
          objective,
          created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      plan.topics.forEach((topic, index) => {
        insertTopic.run(
          topic.id,
          this.ownerId,
          roundId,
          index + 1,
          topic.title,
          topic.objective,
          now
        );
      });

      database
        .prepare(`
          UPDATE interview_rounds
          SET
            plan_generated_at = ?,
            status = 'generating',
            paused_from_status = NULL,
            state_version = state_version + 1,
            updated_at = ?
          WHERE id = ? AND owner_id = ?
        `)
        .run(now, now, roundId, this.ownerId);
      database
        .prepare(`
          UPDATE round_generation_jobs
          SET
            stage = 'question',
            status = 'pending',
            topic_id = ?,
            after_prompt_id = NULL,
            request_id = ?,
            token = NULL,
            attempt = 0,
            last_error = NULL,
            updated_at = ?
          WHERE round_id = ? AND owner_id = ?
        `)
        .run(
          plan.topics[0]!.id,
          `generation_${this.newId()}`,
          now,
          roundId,
          this.ownerId
        );
      return true;
    });
  }

  private endFormalRoundIfReady(
    database: LocalDatabase["connection"],
    roundId: string,
    now: number
  ): boolean {
    const round = this.requireRound(database, roundId);
    if (round.round_type !== "formal" || round.timing_started_at === null) {
      return false;
    }
    // Called only at topic boundaries, after all follow-ups or an explicit skip.
    const completed = database.prepare(`
      SELECT COUNT(*) AS value FROM round_prompts
      WHERE round_id = ? AND owner_id = ? AND kind = 'question'
        AND status IN ('answered', 'skipped')
    `).get(roundId, this.ownerId) as { value: number };
    if (round.overtime_choice !== "current" && completed.value < FORMAL_ROUND_MAX_TOPICS) {
      return false;
    }

    database
      .prepare(`
        UPDATE round_generation_jobs
        SET
          status = 'cancelled',
          token = NULL,
          owner_instance_id = NULL,
          lease_expires_at = NULL,
          last_error = NULL,
          updated_at = ?
        WHERE round_id = ? AND owner_id = ?
          AND status IN ('pending', 'in_flight', 'failed')
      `)
      .run(now, roundId, this.ownerId);
    database
      .prepare(`
        UPDATE interview_rounds
        SET
          status = 'ended',
          paused_from_status = NULL,
          current_prompt_id = NULL,
          ended_at = ?,
          paused_at = NULL,
          state_version = state_version + 1,
          updated_at = ?
        WHERE id = ? AND owner_id = ?
      `)
      .run(now, now, roundId, this.ownerId);
    return true;
  }

  private scheduleSupplementalQuestion(
    database: LocalDatabase["connection"],
    roundId: string,
    now: number
  ): void {
    const topics = this.readTopics(database, roundId);
    const supplementalNumber =
      topics.filter((topic) => topic.title.startsWith("补充考察 ")).length + 1;
    const topicId = `topic_supplemental_${this.newId()}`;
    database
      .prepare(`
        INSERT INTO round_topics (
          id,
          owner_id,
          round_id,
          ordinal,
          title,
          objective,
          created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        topicId,
        this.ownerId,
        roundId,
        (topics.at(-1)?.ordinal ?? 0) + 1,
        `补充考察 ${supplementalNumber}`,
        "从简历、自我介绍和已有问答中选择一个尚未覆盖的新场景，提出不重复的新问题。",
        now
      );
    database
      .prepare(`
        INSERT INTO round_generation_jobs (
          round_id,
          owner_id,
          stage,
          status,
          topic_id,
          after_prompt_id,
          request_id,
          token,
          owner_instance_id,
          lease_expires_at,
          attempt,
          last_error,
          updated_at
        )
        VALUES (?, ?, 'question', 'pending', ?, NULL, ?, NULL, NULL, NULL, 0, NULL, ?)
        ON CONFLICT(round_id) DO UPDATE SET
          stage = 'question',
          status = 'pending',
          topic_id = excluded.topic_id,
          after_prompt_id = NULL,
          request_id = excluded.request_id,
          token = NULL,
          owner_instance_id = NULL,
          lease_expires_at = NULL,
          attempt = 0,
          last_error = NULL,
          updated_at = excluded.updated_at
      `)
      .run(
        roundId,
        this.ownerId,
        topicId,
        `generation_${this.newId()}`,
        now
      );
    database
      .prepare(`
        UPDATE interview_rounds
        SET
          status = 'generating',
          paused_from_status = NULL,
          current_prompt_id = NULL,
          state_version = state_version + 1,
          updated_at = ?
        WHERE id = ? AND owner_id = ?
      `)
      .run(now, roundId, this.ownerId);
  }

  private commitQuestion(
    roundId: string,
    token: string,
    output: InterviewQuestionModelOutput
  ): boolean {
    return this.database.transaction((database) => {
      const now = readClock(this.now);
      const round = this.requireRound(database, roundId);
      const job = this.readJob(database, roundId);
      if (
        !job ||
        job.status !== "in_flight" ||
        job.token !== token ||
        job.topic_id === null
      ) {
        return false;
      }
      if (round.status === "ended") {
        database
          .prepare(`
            UPDATE round_generation_jobs
            SET status = 'cancelled', token = NULL, updated_at = ?
            WHERE round_id = ? AND owner_id = ?
          `)
          .run(now, roundId, this.ownerId);
        return false;
      }
      if (round.status === "paused") {
        database
          .prepare(`
            UPDATE round_generation_jobs
            SET status = 'pending', token = NULL, updated_at = ?
            WHERE round_id = ? AND owner_id = ?
          `)
          .run(now, roundId, this.ownerId);
        return false;
      }

      if (output.action === "complete") {
        const topicPrompts = this.readPrompts(database, roundId).filter(
          (prompt) => prompt.topic_id === job.topic_id
        );
        if (topicPrompts.length === 0) {
          throw new ModelOutputError(
            "Cannot complete a topic before its main prompt exists"
          );
        }
        if (this.endFormalRoundIfReady(database, roundId, now)) {
          return false;
        }
        const topics = this.readTopics(database, roundId);
        const currentIndex = topics.findIndex(
          (topic) => topic.id === job.topic_id
        );
        const nextTopic =
          currentIndex >= 0 ? topics[currentIndex + 1] : undefined;
        if (nextTopic) {
          database
            .prepare(`
              UPDATE round_generation_jobs
              SET
                status = 'pending',
                topic_id = ?,
                after_prompt_id = NULL,
                request_id = ?,
                token = NULL,
                attempt = 0,
                last_error = NULL,
                updated_at = ?
              WHERE round_id = ? AND owner_id = ?
            `)
            .run(
              nextTopic.id,
              `generation_${this.newId()}`,
              now,
              roundId,
              this.ownerId
            );
          return true;
        }

        if (round.round_type === "formal") {
          this.scheduleSupplementalQuestion(database, roundId, now);
          return true;
        }

        database
          .prepare(`
            UPDATE round_generation_jobs
            SET status = 'idle', token = NULL, last_error = NULL, updated_at = ?
            WHERE round_id = ? AND owner_id = ?
          `)
          .run(now, roundId, this.ownerId);
        database
          .prepare(`
            UPDATE interview_rounds
            SET
              status = 'ended',
              paused_from_status = NULL,
              current_prompt_id = NULL,
              ended_at = ?,
              paused_at = NULL,
              state_version = state_version + 1,
              updated_at = ?
            WHERE id = ? AND owner_id = ?
          `)
          .run(now, now, roundId, this.ownerId);
        return false;
      }

      if (output.topicId !== job.topic_id) {
        throw new ModelOutputError("Question referenced another topic", "TOPIC_MISMATCH");
      }
      const topicPrompts = this.readPrompts(database, roundId).filter(
        (prompt) => prompt.topic_id === job.topic_id
      );
      const nonSkipped = topicPrompts.filter(
        (prompt) => prompt.status !== "skipped"
      );
      const expectedKind = nonSkipped.length === 0 ? "question" : "follow_up";
      if (output.kind !== expectedKind) {
        throw new ModelOutputError("Question kind does not match topic state", "QUESTION_SEQUENCE");
      }
      const normalizedOutput = normalizeQuestionText(output.text);
      const repeatedQuestion = this.readPrompts(database, roundId).some(
        (prompt) =>
          prompt.kind !== "intro" &&
          normalizeQuestionText(prompt.text) === normalizedOutput
      );
      if (repeatedQuestion) {
        throw new ModelOutputError(
          "Question must not repeat an existing prompt", "REPEATED_QUESTION"
        );
      }
      const previousFollowUps = topicPrompts.filter(
        (prompt) => prompt.kind === "follow_up"
      ).length;
      if (
        output.kind === "follow_up" &&
        output.followUpNumber !== previousFollowUps + 1
      ) {
        throw new ModelOutputError("Follow-up number is out of sequence", "QUESTION_SEQUENCE");
      }

      const ordinalRow = database
        .prepare(`
          SELECT COALESCE(MAX(ordinal), 0) AS value
          FROM round_prompts
          WHERE round_id = ? AND owner_id = ?
        `)
        .get(roundId, this.ownerId) as { value: number };
      const promptId = `prompt_${this.newId()}`;
      database
        .prepare(`
          INSERT INTO round_prompts (
            id,
            owner_id,
            round_id,
            topic_id,
            ordinal,
            kind,
            source,
            text,
            status,
            shown_at,
            submitted_at,
            prompt_paused_at,
            prompt_paused_total_ms,
            elapsed_ms,
            created_at
          )
          VALUES (?, ?, ?, ?, ?, ?, 'model', ?, 'awaiting', NULL, NULL, NULL, 0, NULL, ?)
        `)
        .run(
          promptId,
          this.ownerId,
          roundId,
          job.topic_id,
          ordinalRow.value + 1,
          output.kind,
          output.text,
          now
        );
      database
        .prepare(`
          UPDATE interview_rounds
          SET
            status = 'awaiting_answer',
            paused_from_status = NULL,
            current_prompt_id = ?,
            state_version = state_version + 1,
            updated_at = ?
          WHERE id = ? AND owner_id = ?
        `)
        .run(promptId, now, roundId, this.ownerId);
      database
        .prepare(`
          UPDATE round_generation_jobs
          SET status = 'idle', token = NULL, last_error = NULL, updated_at = ?
          WHERE round_id = ? AND owner_id = ?
        `)
        .run(now, roundId, this.ownerId);
      return false;
    });
  }

  private recordGenerationFailure(roundId: string, token: string, error: unknown): void {
    this.database.transaction((database) => {
      const now = readClock(this.now);
      const job = this.readJob(database, roundId);
      if (
        !job ||
        job.status !== "in_flight" ||
        job.token !== token
      ) {
        return;
      }
      const retry = this.isOpeningGeneration(job) && job.attempt < OPENING_GENERATION_MAX_ATTEMPTS;
      database
        .prepare(`
          UPDATE round_generation_jobs
          SET status = ?, token = NULL, owner_instance_id = NULL,
              lease_expires_at = NULL, last_error = ?, updated_at = ?
          WHERE round_id = ? AND owner_id = ?
        `)
        .run(
          retry ? "pending" : "failed",
          retry ? OPENING_GENERATION_RETRY_ERROR : generationFailure(error, "MODEL_GENERATION_FAILED"),
          now, roundId, this.ownerId
        );
      if (retry) return;
      database
        .prepare(`
          UPDATE interview_rounds
          SET
            status = CASE
              WHEN status = 'paused' THEN 'paused'
              WHEN status = 'ended' THEN 'ended'
              ELSE 'needs_retry'
            END,
            state_version = state_version + 1,
            updated_at = ?
          WHERE id = ? AND owner_id = ?
        `)
        .run(now, roundId, this.ownerId);
    });
  }
}

export function createRoundStore(
  database: LocalDatabase,
  options: RoundStoreOptions
): RoundStore {
  return new RoundStore(
    database,
    options.ownerId,
    options.modelGateway ?? new UnconfiguredModelGateway(),
    {
      now: options.now,
      newId: options.newId,
      roundOverride: options.roundOverride,
      voiceDrafts: options.voiceDrafts
    }
  );
}
