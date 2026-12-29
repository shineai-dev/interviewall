import { GENERATION_LEASE_MS } from "./model-deadlines.js";
import { generationFailure } from "./diagnostics.js";
import { createHash, randomUUID } from "node:crypto";

import type {
  CreateOptimizationDraftRequest,
  InterviewReport,
  ModelCompletionRequest,
  ModelGateway,
  OptimizationDraft,
  OptimizationDraftListResponse,
  OptimizationDraftStatus,
  OptimizationEvidence,
  ResumeVersion,
  RoundDetail,
  Route
} from "@interviewall/contracts";
import type { LocalDatabase } from "./db.js";
import { startExternalTaskWatch } from "./external-task-watch.js";
import type { ReportStore } from "./reports.js";
import {
  ResumeArchivedError,
  ResumeServiceError,
  ResumeVersionConflictError,
  type ResumeStore
} from "./resumes.js";


interface OptimizationDraftRow {
  id: string;
  owner_id: string;
  resume_id: string;
  interview_id: string | null;
  round_id: string | null;
  base_version_id: string;
  source_version_id: string | null;
  route_connection_id: string;
  route_model: string;
  conversation_id: string;
  request_id: string;
  status: OptimizationDraftStatus;
  revision: number;
  attempt: number;
  token: string | null;
  owner_instance_id: string | null;
  lease_expires_at: number | null;
  generated_markdown: string;
  markdown: string;
  evidence_json: string;
  report_json: string | null;
  committed_version_id: string | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

interface ReceiptRow {
  request_hash: string;
  result_json: string;
}

interface RoundResumeRow {
  interview_id: string;
  resume_id: string;
}

interface DraftContext {
  baseVersion: ResumeVersion;
  evidence: OptimizationEvidence[];
  interviewId: string | null;
  report: InterviewReport | null;
  sourceVersion: ResumeVersion | null;
}

interface GenerationClaim {
  attempt: number;
  draft: OptimizationDraft;
  token: string;
}

export interface OptimizationStoreOptions {
  ownerId: string;
  now?: () => number;
  newId?: () => string;
}

export type OptimizationServiceErrorCode =
  | "INVALID_OPTIMIZATION_INPUT"
  | "OPTIMIZATION_DRAFT_NOT_FOUND"
  | "OPTIMIZATION_REVISION_CONFLICT"
  | "OPTIMIZATION_BASE_CONFLICT"
  | "OPTIMIZATION_REPORT_NOT_READY"
  | "OPTIMIZATION_GENERATION_FAILED"
  | "OPTIMIZATION_STATE_CONFLICT"
  | "REQUEST_ID_REUSED";

export class OptimizationServiceError extends Error {
  constructor(
    readonly status: number,
    readonly code: OptimizationServiceErrorCode,
    message: string,
    readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "OptimizationServiceError";
  }
}

function assertNonEmpty(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new OptimizationServiceError(
      400,
      "INVALID_OPTIMIZATION_INPUT",
      `${field} must be a non-empty string`
    );
  }
}

function assertRequestId(value: unknown): asserts value is string {
  assertNonEmpty(value, "requestId");
  if (value.length > 200) {
    throw new OptimizationServiceError(
      400,
      "INVALID_OPTIMIZATION_INPUT",
      "requestId must not exceed 200 characters"
    );
  }
}

function normalizeRoute(route: Route): Route {
  assertNonEmpty(route?.connectionId, "route.connectionId");
  assertNonEmpty(route?.model, "route.model");
  return {
    connectionId: route.connectionId,
    model: route.model
  };
}

function requestHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function parseJson<T>(value: string): T {
  return JSON.parse(value) as T;
}

function evidenceFromReport(
  report: InterviewReport
): OptimizationEvidence[] {
  const evidence: OptimizationEvidence[] = [];
  if (report.introduction.answerId && report.introduction.answerText) {
    const spans = report.introduction.evidence.filter(
      (item) => item.answerId === report.introduction.answerId
    );
    if (spans.length === 0) {
      evidence.push({
        answerId: report.introduction.answerId,
        end: report.introduction.answerText.length,
        kind: "introduction",
        promptId: "introduction",
        questionTitle: "自我介绍",
        quote: report.introduction.answerText,
        start: 0,
        text: report.introduction.answerText,
        topicId: null
      });
    } else {
      for (const span of spans) {
        evidence.push({
          answerId: span.answerId,
          end: span.end,
          kind: "introduction",
          promptId: "introduction",
          questionTitle: "自我介绍",
          quote: span.quote,
          start: span.start,
          text: report.introduction.answerText,
          topicId: null
        });
      }
    }
  }

  for (const question of report.questions) {
    for (const prompt of question.prompts) {
      if (!prompt.answerId || !prompt.answerText) {
        continue;
      }
      const spans = question.evidence.filter(
        (item) => item.answerId === prompt.answerId
      );
      if (spans.length === 0) {
        evidence.push({
          answerId: prompt.answerId,
          end: prompt.answerText.length,
          kind: "question",
          promptId: prompt.id,
          questionTitle: question.title,
          quote: prompt.answerText,
          start: 0,
          text: prompt.answerText,
          topicId: question.topicId
        });
      } else {
        for (const span of spans) {
          evidence.push({
            answerId: span.answerId,
            end: span.end,
            kind: "question",
            promptId: prompt.id,
            questionTitle: question.title,
            quote: span.quote,
            start: span.start,
            text: prompt.answerText,
            topicId: question.topicId
          });
        }
      }
    }
  }

  const seen = new Set<string>();
  return evidence.filter((item) => {
    const key = `${item.answerId}:${item.start}:${item.end}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function reportContext(report: InterviewReport): Record<string, unknown> {
  return {
    id: report.id,
    roundId: report.roundId,
    resumeVersion: report.resumeVersion,
    summary: report.summary,
    introduction: {
      strengths: report.introduction.strengths,
      improvements: report.introduction.improvements,
      notes: report.introduction.notes
    },
    questions: report.questions.map((question) => ({
      topicId: question.topicId,
      title: question.title,
      objective: question.objective,
      status: question.status,
      score: question.score,
      strengths: question.strengths,
      improvements: question.improvements,
      gaps: question.gaps,
      notes: question.notes,
      evidence: question.evidence
    })),
    learningPlan: report.learningPlan
  };
}

function buildOptimizationMessages(
  draft: OptimizationDraft
): ModelCompletionRequest["messages"] {
  return [
    {
      role: "system",
      content:
        "You are a Chinese resume editor. Return one JSON object with " +
        '{"markdown": string, "citedAnswerIds": string[]}. ' +
        "Start from baseResume and make only useful Markdown revisions. " +
        "Every factual claim, metric, project, responsibility, and result must " +
        "already be supported by baseResume, sourceSnapshot, or an evidence item " +
        "from the candidate's original answer. Never turn a reference answer, " +
        "hypothetical example, suggestion, gap, or learning-plan wording into a " +
        "fact. Keep unsupported items out of the resume. Preserve useful facts " +
        "and formatting. Cite only evidence answer IDs supplied in the input."
    },
    {
      role: "user",
      content: JSON.stringify({
        task:
          "Improve wording, emphasize verified personal contribution, and keep " +
          "the resume suitable for the target interview.",
        baseResume: {
          versionId: draft.baseVersion.id,
          versionNumber: draft.baseVersion.versionNumber,
          markdown: draft.baseVersion.markdown
        },
        sourceSnapshot: draft.sourceVersion
          ? {
              versionId: draft.sourceVersion.id,
              versionNumber: draft.sourceVersion.versionNumber,
              markdown: draft.sourceVersion.markdown
            }
          : null,
        evidence: draft.evidence,
        report: draft.report ? reportContext(draft.report) : null
      })
    }
  ];
}

function parseGeneratedMarkdown(raw: string): {
  citedAnswerIds: string[];
  markdown: string;
} {
  const normalized = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(normalized);
  } catch {
    throw new Error("Optimization output must be valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("Optimization output must be an object");
  }
  const value = parsed as {
    citedAnswerIds?: unknown;
    markdown?: unknown;
  };
  if (typeof value.markdown !== "string" || value.markdown.trim() === "") {
    throw new Error("Optimization output is missing markdown");
  }
  if (value.markdown.length > 200_000) {
    throw new Error("Optimization output is too large");
  }
  const citedAnswerIds = Array.isArray(value.citedAnswerIds)
    ? value.citedAnswerIds.filter(
        (item): item is string => typeof item === "string"
      )
    : [];
  return {
    citedAnswerIds,
    markdown: value.markdown
  };
}

const ENGLISH_STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "as",
  "at",
  "by",
  "for",
  "from",
  "in",
  "of",
  "on",
  "the",
  "to",
  "with"
]);

function factSegments(markdown: string): string[] {
  return markdown
    .split(/\r?\n/)
    .flatMap((line) => {
      const normalized = line
        .replace(/^\s{0,3}(?:#{1,6}|[-*+]|\d+[.)])\s+/, "")
        .replace(/[*_`>|]/g, "")
        .trim();
      if (
        normalized === "" ||
        /^```/.test(normalized) ||
        /^[-:| ]+$/.test(normalized)
      ) {
        return [];
      }
      return normalized
        // Keep decimal points inside quantities when splitting sentences.
        .split(/[!?。！？；;]+|(?<!\p{Nd})[.．]|[.．](?!\p{Nd})/u)
        .map((item) => item.trim())
        .filter((item) => item.length >= 3);
    });
}

function lexicalTokens(value: string): Set<string> {
  const normalized = value.normalize("NFKC").toLowerCase();
  const tokens = new Set<string>();
  for (const match of normalized.matchAll(
    /[a-z][a-z0-9+#.-]*|\d+(?:\.\d+)?%?/g
  )) {
    if (!ENGLISH_STOP_WORDS.has(match[0])) {
      tokens.add(match[0]);
    }
  }
  for (const segment of normalized.match(/[\p{Script=Han}]+/gu) ?? []) {
    if (segment.length === 1) {
      tokens.add(segment);
      continue;
    }
    for (let index = 0; index < segment.length - 1; index += 1) {
      tokens.add(segment.slice(index, index + 2));
    }
  }
  return tokens;
}

function numbersIn(value: string): string[] {
  return value.normalize("NFKC").match(/\d+(?:,\d{3})*(?:\.\d+)?%?/g) ?? [];
}

interface QuantifiedContext {
  anchor: string;
  number: string;
}

function metricAnchorBefore(value: string): string {
  const normalized = value.normalize("NFKC").toLowerCase();
  const englishWords = [
    ...normalized.matchAll(/[a-z][a-z0-9+#.-]*/g)
  ].map((match) => match[0]);
  for (let index = englishWords.length - 1; index >= 0; index -= 1) {
    const word = englishWords[index]!;
    if (!ENGLISH_STOP_WORDS.has(word)) {
      return word;
    }
  }
  const hanContext = normalized.match(/([\p{Script=Han}]{2,3})\s*$/u);
  return hanContext?.[1] ?? "";
}

function quantifiedContexts(value: string): QuantifiedContext[] {
  const normalized = value.normalize("NFKC").toLowerCase();
  return [...normalized.matchAll(/\d+(?:,\d{3})*(?:\.\d+)?%?/g)].map((match) => ({
    anchor: metricAnchorBefore(
      normalized.slice(0, match.index ?? 0)
    ),
    number: match[0]
  }));
}

function supportsQuantifiedContexts(fact: string, source: string): boolean {
  const factContexts = quantifiedContexts(fact);
  if (factContexts.length === 0) {
    return true;
  }
  const sourceContexts = quantifiedContexts(source);
  return factContexts.every((factContext) =>
    sourceContexts.some(
      (sourceContext) =>
        sourceContext.number === factContext.number &&
        sourceContext.anchor !== "" &&
        sourceContext.anchor === factContext.anchor
    )
  );
}

const ATTRIBUTION_SUFFIX =
  /^ *, *(?:as )?(?:confirmed|reported|validated|verified) by (?:the )?[a-z][a-z&'/-]*(?: [a-z][a-z&'/-]*){0,2}(?: (?:team|department|group|organization|org))?\.?$/;
const ATTRIBUTION_QUALIFIER =
  /\b(?:at|during|for|from|in|on|only|over|per|under|using|with)\b/;
const CONDITIONAL_PATTERN =
  /\b(?:if|would|could|might|may|should|suppose|imagine|hypothetical(?:ly)?)\b|如果|假如|假设|要是|若|本来会|可能会|或许|也许|打算|计划会|应该会/;
const NEGATION_PATTERN =
  /\b(?:not|never|no|none|without|cannot|can't|didn't|doesn't|don't|isn't|aren't|wasn't|weren't|won't)\b|没有|没|未|未曾|从未|无法|不能|不会|不|并非/;

function hasConditional(value: string): boolean {
  return CONDITIONAL_PATTERN.test(value);
}

function hasNegation(value: string): boolean {
  return NEGATION_PATTERN.test(value);
}

function sourceSupportsFact(fact: string, source: string): boolean {
  const normalizedFact = fact
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  const normalizedSource = source
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  if (normalizedFact === "" || normalizedSource === "") {
    return false;
  }
  if (hasConditional(normalizedFact)) {
    return false;
  }
  if (hasConditional(normalizedSource) || hasNegation(normalizedSource) !== hasNegation(normalizedFact)) {
    return false;
  }
  const factNumbers = numbersIn(normalizedFact);
  // A metric qualifier after the verifier is still part of the claim.
  const suffix = normalizedSource.slice(normalizedFact.length);
  const endsAtAttribution =
    factNumbers.length > 0 &&
    normalizedSource.startsWith(normalizedFact) &&
    ATTRIBUTION_SUFFIX.test(suffix) &&
    !ATTRIBUTION_QUALIFIER.test(suffix);
  if (
    factNumbers.length > 0 &&
    normalizedSource.startsWith(normalizedFact) &&
    normalizedSource !== normalizedFact &&
    !endsAtAttribution
  ) {
    return false;
  }
  if (
    factNumbers.length > 0
      ? normalizedSource === normalizedFact || endsAtAttribution
      : normalizedSource.includes(normalizedFact)
  ) {
    return true;
  }
  if (
    factNumbers.length > 0 &&
    !supportsQuantifiedContexts(normalizedFact, normalizedSource)
  ) {
    return false;
  }
  const sourceNumbers = new Set(numbersIn(normalizedSource));
  if (factNumbers.some((number) => !sourceNumbers.has(number))) {
    return false;
  }
  const factTokens = [...lexicalTokens(normalizedFact)].filter(
    (token) => !/^\d/.test(token)
  );
  if (factTokens.length === 0) {
    return factNumbers.length > 0;
  }
  const sourceTokens = lexicalTokens(normalizedSource);
  const overlap = factTokens.filter((token) => sourceTokens.has(token)).length;
  return overlap / factTokens.length >= (factNumbers.length > 0 ? 0.6 : 0.5);
}

function assertGroundedOutput(
  draft: OptimizationDraft,
  markdown: string,
  citedAnswerIds: string[]
): void {
  const availableAnswerIds = new Set(
    draft.evidence.map((item) => item.answerId)
  );
  if (
    citedAnswerIds.some((answerId) => !availableAnswerIds.has(answerId))
  ) {
    throw new Error("Optimization output cited unknown evidence");
  }

  const hypotheticals =
    draft.report?.questions
      .map((question) => question.referenceAnswer)
      .filter((item): item is string => Boolean(item)) ?? [];
  if (hypotheticals.some((item) => markdown.includes(item))) {
    throw new Error("Optimization output copied a hypothetical reference answer");
  }

  const baseContexts = factSegments(draft.baseVersion.markdown);
  const sourceContexts = [
    draft.baseVersion.markdown,
    draft.sourceVersion?.markdown ?? ""
  ].flatMap(factSegments);
  const citedIds = new Set(citedAnswerIds);
  const citedEvidence = draft.evidence.filter((item) =>
    citedIds.has(item.answerId)
  );
  // A clipped quote can omit a condition, negation, or part of a metric.
  const citedContexts = citedEvidence.flatMap((item) => factSegments(item.text));

  for (const fact of factSegments(markdown)) {
    if (baseContexts.includes(fact)) {
      continue;
    }
    if (sourceContexts.some((source) => sourceSupportsFact(fact, source))) {
      continue;
    }
    if (citedContexts.some((source) => sourceSupportsFact(fact, source))) {
      continue;
    }
    throw new Error(
      `Optimization output contains a claim unsupported by its source context: ${fact}`
    );
  }
}

export class OptimizationStore {
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly activeGenerations = new Map<
    string,
    Promise<OptimizationDraft>
  >();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly instanceId: string;
  private closed = false;
  private closePromise: Promise<void> | undefined;

  constructor(
    private readonly database: LocalDatabase,
    private readonly resumes: ResumeStore,
    private readonly reports: ReportStore,
    private readonly modelGateway: ModelGateway,
    private readonly ownerId: string,
    options: Omit<OptimizationStoreOptions, "ownerId"> = {}
  ) {
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? randomUUID;
    this.instanceId = `optimization_service_${this.newId()}`;
    this.database.transaction((database) => {
      const now = this.now();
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
      this.expireStaleGeneratingDrafts(database);
    });
  }

  private draftId(): string {
    return `optimization_${this.newId()}`;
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

  private assertReceiptMatches(receipt: ReceiptRow, hash: string): void {
    if (receipt.request_hash !== hash) {
      throw new OptimizationServiceError(
        409,
        "REQUEST_ID_REUSED",
        "requestId was already used for a different optimization request"
      );
    }
  }

  private writeReceipt(
    database: LocalDatabase["connection"],
    operation: string,
    requestId: string,
    hash: string,
    result: unknown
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
        this.now()
      );
  }

  private readDraftRow(
    database: LocalDatabase["connection"],
    draftId: string
  ): OptimizationDraftRow | undefined {
    return database
      .prepare(`
        SELECT
          id,
          owner_id,
          resume_id,
          interview_id,
          round_id,
          base_version_id,
          source_version_id,
          route_connection_id,
          route_model,
          conversation_id,
          request_id,
          status,
          revision,
          attempt,
          token,
          owner_instance_id,
          lease_expires_at,
          generated_markdown,
          markdown,
          evidence_json,
          report_json,
          committed_version_id,
          last_error,
          created_at,
          updated_at
        FROM optimization_drafts
        WHERE id = ? AND owner_id = ?
      `)
      .get(draftId, this.ownerId) as OptimizationDraftRow | undefined;
  }

  private readDraftRowByRequest(
    database: LocalDatabase["connection"],
    requestId: string
  ): OptimizationDraftRow | undefined {
    return database
      .prepare(`
        SELECT
          id,
          owner_id,
          resume_id,
          interview_id,
          round_id,
          base_version_id,
          source_version_id,
          route_connection_id,
          route_model,
          conversation_id,
          request_id,
          status,
          revision,
          attempt,
          token,
          owner_instance_id,
          lease_expires_at,
          generated_markdown,
          markdown,
          evidence_json,
          report_json,
          committed_version_id,
          last_error,
          created_at,
          updated_at
        FROM optimization_drafts
        WHERE owner_id = ? AND request_id = ?
      `)
      .get(this.ownerId, requestId) as OptimizationDraftRow | undefined;
  }

  private mapDraft(
    database: LocalDatabase["connection"],
    row: OptimizationDraftRow
  ): OptimizationDraft {
    const baseVersion = this.resumes.readVersion(
      row.resume_id,
      row.base_version_id
    );
    const sourceVersion = row.source_version_id
      ? this.resumes.readVersion(row.resume_id, row.source_version_id)
      : null;
    return {
      id: row.id,
      requestId: row.request_id,
      resumeId: row.resume_id,
      roundId: row.round_id,
      interviewId: row.interview_id,
      status: row.status,
      revision: row.revision,
      baseVersion,
      sourceVersion,
      route: {
        connectionId: row.route_connection_id,
        model: row.route_model
      },
      generatedMarkdown: row.generated_markdown,
      markdown: row.markdown,
      evidence: parseJson<OptimizationEvidence[]>(row.evidence_json),
      report: row.report_json
        ? parseJson<InterviewReport>(row.report_json)
        : null,
      committedVersionId: row.committed_version_id,
      lastError: row.last_error,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  private readDraft(
    database: LocalDatabase["connection"],
    draftId: string
  ): OptimizationDraft {
    const row = this.readDraftRow(database, draftId);
    if (!row) {
      throw new OptimizationServiceError(
        404,
        "OPTIMIZATION_DRAFT_NOT_FOUND",
        "Optimization draft not found"
      );
    }
    return this.mapDraft(database, row);
  }

  private expireStaleGeneratingDrafts(
    database: LocalDatabase["connection"],
    draftId?: string
  ): void {
    const now = this.now();
    const draftFilter = draftId ? "AND id = ?" : "";
    const parameters: Array<string | number> = [
      now,
      this.ownerId,
      now,
      ...(draftId ? [draftId] : [])
    ];
    database
      .prepare(`
        UPDATE optimization_drafts
        SET
          status = 'failed',
          last_error = 'OPTIMIZATION_GENERATION_INTERRUPTED',
          token = NULL,
          owner_instance_id = NULL,
          lease_expires_at = NULL,
          revision = revision + 1,
          updated_at = ?
        WHERE owner_id = ? AND status = 'generating'
          AND (
            owner_instance_id IS NULL
            OR lease_expires_at IS NULL
            OR lease_expires_at <= ?
            OR NOT EXISTS (
              SELECT 1
              FROM service_instances AS instance
              WHERE instance.id = optimization_drafts.owner_instance_id
                AND instance.owner_id = optimization_drafts.owner_id
                AND instance.closed_at IS NULL
            )
          )
          ${draftFilter}
      `)
      .run(...parameters);
  }

  private readContext(
    resumeId: string,
    roundId: string | undefined
  ): DraftContext {
    const resume = this.resumes.readResume(resumeId);
    if (resume.archivedAt !== null) {
      throw new OptimizationServiceError(
        409,
        "OPTIMIZATION_STATE_CONFLICT",
        "归档简历不能继续生成优化版本"
      );
    }
    const baseVersion = resume.versions.at(-1);
    if (!baseVersion) {
      throw new OptimizationServiceError(
        404,
        "OPTIMIZATION_DRAFT_NOT_FOUND",
        "Resume has no current version"
      );
    }
    if (!roundId) {
      return {
        baseVersion,
        evidence: [],
        interviewId: null,
        report: null,
        sourceVersion: null
      };
    }

    const relation = this.database.transaction((database) =>
      database
        .prepare(`
          SELECT round.interview_id, interview.resume_id
          FROM interview_rounds AS round
          JOIN interviews AS interview
            ON interview.id = round.interview_id
           AND interview.owner_id = round.owner_id
          WHERE round.id = ? AND round.owner_id = ?
        `)
        .get(roundId, this.ownerId) as RoundResumeRow | undefined
    );
    if (!relation) {
      throw new OptimizationServiceError(
        404,
        "OPTIMIZATION_DRAFT_NOT_FOUND",
        "Optimization round not found"
      );
    }
    if (relation.resume_id !== resumeId) {
      throw new OptimizationServiceError(
        400,
        "INVALID_OPTIMIZATION_INPUT",
        "The round and resume do not belong to the same interview"
      );
    }

    const state = this.reports.readReport(roundId);
    if (state.status !== "ready" || !state.report) {
      throw new OptimizationServiceError(
        409,
        "OPTIMIZATION_REPORT_NOT_READY",
        "本轮报告尚未就绪，暂时不能根据本轮优化简历。"
      );
    }
    return {
      baseVersion,
      evidence: evidenceFromReport(state.report),
      interviewId: relation.interview_id,
      report: state.report,
      sourceVersion: state.report.resumeVersion
    };
  }

  async createDraft(
    input: CreateOptimizationDraftRequest
  ): Promise<OptimizationDraft> {
    assertNonEmpty(input.resumeId, "resumeId");
    assertRequestId(input.requestId);
    const route = normalizeRoute(input.route);
    const roundId =
      input.roundId === undefined || input.roundId === null
        ? undefined
        : input.roundId;
    if (roundId !== undefined) {
      assertNonEmpty(roundId, "roundId");
    }
    const hash = requestHash({
      resumeId: input.resumeId,
      roundId: roundId ?? null,
      route
    });

    const existing = this.database.transaction((database) => {
      const receipt = this.readReceipt(
        database,
        "create_optimization_draft",
        input.requestId
      );
      if (receipt) {
        this.assertReceiptMatches(receipt, hash);
        return this.readDraftRowByRequest(database, input.requestId);
      }
      return undefined;
    });
    if (existing) {
      if (existing.status === "failed") {
        return this.generate(existing.id);
      }
      if (existing.status === "generating") {
        const active = this.activeGenerations.get(existing.id);
        if (active) {
          return active;
        }
        return this.generate(existing.id);
      }
      return this.database.transaction((database) =>
        this.mapDraft(database, existing)
      );
    }

    const context = this.readContext(input.resumeId, roundId);
    const now = this.now();
    const draftId = this.draftId();
    const initial = this.database.transaction((database) => {
      const receipt = this.readReceipt(
        database,
        "create_optimization_draft",
        input.requestId
      );
      if (receipt) {
        this.assertReceiptMatches(receipt, hash);
        return this.readDraftRowByRequest(database, input.requestId)!;
      }

      const latestResume = this.resumes.readResume(input.resumeId);
      if (latestResume.archivedAt !== null) {
        throw new OptimizationServiceError(
          409,
          "OPTIMIZATION_STATE_CONFLICT",
          "归档简历不能继续生成优化版本"
        );
      }
      const latestBaseVersion = latestResume.versions.at(-1);
      if (!latestBaseVersion) {
        throw new OptimizationServiceError(
          404,
          "OPTIMIZATION_DRAFT_NOT_FOUND",
          "Resume has no current version"
        );
      }
      database
        .prepare(`
          INSERT INTO optimization_drafts (
            id,
            owner_id,
            resume_id,
            interview_id,
            round_id,
            base_version_id,
            source_version_id,
            route_connection_id,
            route_model,
            conversation_id,
            request_id,
            status,
            revision,
            attempt,
            generated_markdown,
            markdown,
            evidence_json,
            report_json,
            committed_version_id,
            last_error,
            created_at,
            updated_at
          )
          VALUES (
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'generating', 1, 0, '', ?, ?, ?,
            NULL, NULL, ?, ?
          )
        `)
        .run(
          draftId,
          this.ownerId,
          input.resumeId,
          context.interviewId,
          roundId ?? null,
          latestBaseVersion.id,
          context.sourceVersion?.id ?? null,
          route.connectionId,
          route.model,
          `optimization_conversation_${this.newId()}`,
          input.requestId,
          latestBaseVersion.markdown,
          JSON.stringify(context.evidence),
          context.report ? JSON.stringify(context.report) : null,
          now,
          now
        );
      const row = this.readDraftRow(database, draftId)!;
      const draft = this.mapDraft(database, row);
      this.writeReceipt(
        database,
        "create_optimization_draft",
        input.requestId,
        hash,
        draft
      );
      return row;
    });

    if (initial.status === "generating") {
      return this.generate(initial.id);
    }
    return this.database.transaction((database) =>
      this.mapDraft(database, initial)
    );
  }

  private generate(draftId: string): Promise<OptimizationDraft> {
    const active = this.activeGenerations.get(draftId);
    if (active) {
      return active;
    }
    const operation = this.generateInternal(draftId).finally(() => {
      this.activeGenerations.delete(draftId);
    });
    this.activeGenerations.set(draftId, operation);
    return operation;
  }

  private async generateInternal(draftId: string): Promise<OptimizationDraft> {
    const claim = this.database.transaction((database): GenerationClaim | undefined => {
      const row = this.readDraftRow(database, draftId);
      if (!row) {
        throw new OptimizationServiceError(
          404,
          "OPTIMIZATION_DRAFT_NOT_FOUND",
          "Optimization draft not found"
        );
      }
      if (row.status === "committed" || row.status === "discarded") {
        return undefined;
      }
      const now = this.now();
      const live =
        row.status === "generating" &&
        row.lease_expires_at !== null &&
        row.lease_expires_at > now &&
        row.owner_instance_id !== null &&
        Boolean(
          database
            .prepare(`
              SELECT 1 AS live
              FROM service_instances
              WHERE id = ? AND owner_id = ? AND closed_at IS NULL
            `)
            .get(row.owner_instance_id, this.ownerId)
        );
      if (live) {
        return undefined;
      }
      const token = `optimization_attempt_${this.newId()}`;
      const result = database
        .prepare(`
          UPDATE optimization_drafts
          SET
            status = 'generating',
            token = ?,
            owner_instance_id = ?,
            lease_expires_at = ?,
            attempt = attempt + 1,
            last_error = NULL,
            updated_at = ?
          WHERE id = ? AND owner_id = ?
            AND status IN ('generating', 'failed', 'ready')
        `)
        .run(
          token,
          this.instanceId,
          now + GENERATION_LEASE_MS,
          now,
          draftId,
          this.ownerId
        );
      if (Number(result.changes) !== 1) {
        return undefined;
      }
      return {
        attempt: row.attempt + 1,
        draft: this.readDraft(database, draftId),
        token
      };
    });
    if (!claim) {
      return this.database.transaction((database) =>
        this.readDraft(database, draftId)
      );
    }
    if (this.closed) {
      return claim.draft;
    }

    const request: ModelCompletionRequest = {
      conversationId: this.database.transaction((database) => {
        const row = this.readDraftRow(database, draftId);
        if (!row) {
          throw new OptimizationServiceError(
            404,
            "OPTIMIZATION_DRAFT_NOT_FOUND",
            "Optimization draft not found"
          );
        }
        return row.conversation_id;
      }),
      messages: buildOptimizationMessages(claim.draft),
      purpose: "resume",
      requestId: `optimization_${draftId}_${claim.token}`,
      route: claim.draft.route
    };
    const controller = new AbortController();
    this.activeControllers.set(draftId, controller);
    const watch = startExternalTaskWatch({
      controller,
      database: this.database.connection,
      ownerId: this.ownerId,
      resource: "optimization",
      resourceId: draftId,
      token: claim.token
    });
    try {
      let raw: string;
      try {
        raw = await this.modelGateway.complete(request, controller.signal);
      } finally {
        watch.stop();
      }
      const generated = parseGeneratedMarkdown(raw);
      assertGroundedOutput(
        claim.draft,
        generated.markdown,
        generated.citedAnswerIds
      );
      return this.database.transaction((database) => {
        const row = this.readDraftRow(database, draftId);
        if (
          !row ||
          row.status !== "generating" ||
          row.token !== claim.token
        ) {
          return this.readDraft(database, draftId);
        }
        const now = this.now();
        const workingMarkdown =
          claim.attempt === 1 ? generated.markdown : row.markdown;
        database
          .prepare(`
            UPDATE optimization_drafts
            SET
              status = 'ready',
              token = NULL,
              owner_instance_id = NULL,
              lease_expires_at = NULL,
              generated_markdown = ?,
              markdown = ?,
              revision = revision + 1,
              last_error = NULL,
              updated_at = ?
            WHERE id = ? AND owner_id = ?
          `)
          .run(
            generated.markdown,
            workingMarkdown,
            now,
            draftId,
            this.ownerId
          );
        return this.readDraft(database, draftId);
      });
    } catch (error) {
      const row = this.database.transaction((database) =>
        this.readDraftRow(database, draftId)
      );
      if (!row) {
        return claim.draft;
      }
      return this.database.transaction((database) => {
        const current = this.readDraftRow(database, draftId);
        if (!current) {
          return claim.draft;
        }
        if (
          current.status === "generating" &&
          current.token === claim.token
        ) {
          database
            .prepare(`
              UPDATE optimization_drafts
              SET
                status = 'failed',
                token = NULL,
                owner_instance_id = NULL,
                lease_expires_at = NULL,
                last_error = ?,
                revision = revision + 1,
                updated_at = ?
              WHERE id = ? AND owner_id = ?
            `)
            .run(generationFailure(error, "OPTIMIZATION_GENERATION_FAILED"), this.now(), draftId, this.ownerId);
        }
        return this.readDraft(database, draftId);
      });
    } finally {
      this.activeControllers.delete(draftId);
    }
  }

  readDraftById(draftId: string): OptimizationDraft {
    assertNonEmpty(draftId, "draftId");
    return this.database.transaction((database) => {
      this.expireStaleGeneratingDrafts(database, draftId);
      return this.readDraft(database, draftId);
    });
  }

  listDrafts(
    resumeId: string,
    roundId?: string
  ): OptimizationDraftListResponse {
    assertNonEmpty(resumeId, "resumeId");
    return this.database.transaction((database) => {
      this.expireStaleGeneratingDrafts(database);
      const rows = roundId
        ? (database
            .prepare(`
              SELECT id
              FROM optimization_drafts
              WHERE owner_id = ? AND resume_id = ? AND round_id = ?
                AND status IN ('generating', 'ready', 'failed')
              ORDER BY updated_at DESC, id DESC
            `)
            .all(this.ownerId, resumeId, roundId) as Array<{ id: string }>)
        : (database
            .prepare(`
              SELECT id
              FROM optimization_drafts
              WHERE owner_id = ? AND resume_id = ? AND round_id IS NULL
                AND status IN ('generating', 'ready', 'failed')
              ORDER BY updated_at DESC, id DESC
            `)
            .all(this.ownerId, resumeId) as Array<{ id: string }>);
      return {
        drafts: rows.map((row) => this.readDraft(database, row.id))
      };
    });
  }

  updateDraft(input: {
    draftId: string;
    markdown: string;
    revision: number;
  }): OptimizationDraft {
    assertNonEmpty(input.draftId, "draftId");
    assertNonEmpty(input.markdown, "markdown");
    return this.database.transaction((database) => {
      const row = this.readDraftRow(database, input.draftId);
      if (!row) {
        throw new OptimizationServiceError(
          404,
          "OPTIMIZATION_DRAFT_NOT_FOUND",
          "Optimization draft not found"
        );
      }
      if (row.revision !== input.revision) {
        throw new OptimizationServiceError(
          409,
          "OPTIMIZATION_REVISION_CONFLICT",
          "草稿已在其他位置更新，请先读取最新修订。",
          { draft: this.mapDraft(database, row) }
        );
      }
      if (
        row.status === "committed" ||
        row.status === "discarded" ||
        row.status === "generating"
      ) {
        throw new OptimizationServiceError(
          409,
          "OPTIMIZATION_STATE_CONFLICT",
          "当前优化草稿不能编辑"
        );
      }
      database
        .prepare(`
          UPDATE optimization_drafts
          SET markdown = ?, revision = revision + 1, updated_at = ?
          WHERE id = ? AND owner_id = ?
        `)
        .run(input.markdown, this.now(), input.draftId, this.ownerId);
      return this.readDraft(database, input.draftId);
    });
  }

  rebaseDraft(input: {
    draftId: string;
    baseVersionId: string;
    markdown: string;
    revision: number;
  }): OptimizationDraft {
    assertNonEmpty(input.draftId, "draftId");
    assertNonEmpty(input.baseVersionId, "baseVersionId");
    assertNonEmpty(input.markdown, "markdown");
    return this.database.transaction((database) => {
      const row = this.readDraftRow(database, input.draftId);
      if (!row) {
        throw new OptimizationServiceError(
          404,
          "OPTIMIZATION_DRAFT_NOT_FOUND",
          "Optimization draft not found"
        );
      }
      if (row.revision !== input.revision) {
        throw new OptimizationServiceError(
          409,
          "OPTIMIZATION_REVISION_CONFLICT",
          "草稿已在其他位置更新，请先读取最新修订。",
          { draft: this.mapDraft(database, row) }
        );
      }
      if (
        row.status === "committed" ||
        row.status === "discarded" ||
        row.status === "generating"
      ) {
        throw new OptimizationServiceError(
          409,
          "OPTIMIZATION_STATE_CONFLICT",
          "当前优化草稿不能重设基线"
        );
      }
      const resume = this.resumes.readResume(row.resume_id);
      if (resume.latestVersionId !== input.baseVersionId) {
        const currentVersion = this.resumes.readVersion(
          row.resume_id,
          resume.latestVersionId
        );
        throw new OptimizationServiceError(
          409,
          "OPTIMIZATION_BASE_CONFLICT",
          "只能把草稿显式合并到当前最新简历版本。",
          {
            currentVersion,
            draft: this.mapDraft(database, row)
          }
        );
      }
      database
        .prepare(`
          UPDATE optimization_drafts
          SET
            base_version_id = ?,
            markdown = ?,
            revision = revision + 1,
            updated_at = ?
          WHERE id = ? AND owner_id = ?
        `)
        .run(
          input.baseVersionId,
          input.markdown,
          this.now(),
          input.draftId,
          this.ownerId
        );
      return this.readDraft(database, input.draftId);
    });
  }

  discardDraft(input: {
    draftId: string;
    revision: number;
  }): OptimizationDraft {
    assertNonEmpty(input.draftId, "draftId");
    return this.database.transaction((database) => {
      const row = this.readDraftRow(database, input.draftId);
      if (!row) {
        throw new OptimizationServiceError(
          404,
          "OPTIMIZATION_DRAFT_NOT_FOUND",
          "Optimization draft not found"
        );
      }
      if (row.revision !== input.revision) {
        throw new OptimizationServiceError(
          409,
          "OPTIMIZATION_REVISION_CONFLICT",
          "草稿已在其他位置更新，请先读取最新修订。",
          { draft: this.mapDraft(database, row) }
        );
      }
      if (row.status === "committed") {
        throw new OptimizationServiceError(
          409,
          "OPTIMIZATION_STATE_CONFLICT",
          "已保存的优化草稿不能放弃"
        );
      }
      database
        .prepare(`
          UPDATE optimization_drafts
          SET
            status = 'discarded',
            revision = revision + 1,
            updated_at = ?
          WHERE id = ? AND owner_id = ?
        `)
        .run(this.now(), input.draftId, this.ownerId);
      return this.readDraft(database, input.draftId);
    });
  }

  commitDraft(input: {
    draftId: string;
    revision: number;
    requestId: string;
  }): ResumeVersion {
    assertNonEmpty(input.draftId, "draftId");
    assertRequestId(input.requestId);
    const hash = requestHash({
      draftId: input.draftId,
      revision: input.revision
    });

    try {
      return this.database.transaction((database) => {
        const receipt = this.readReceipt(
          database,
          "commit_optimization_draft",
          input.requestId
        );
        if (receipt) {
          this.assertReceiptMatches(receipt, hash);
          return parseJson<ResumeVersion>(receipt.result_json);
        }

        const row = this.readDraftRow(database, input.draftId);
        if (!row) {
          throw new OptimizationServiceError(
            404,
            "OPTIMIZATION_DRAFT_NOT_FOUND",
            "Optimization draft not found"
          );
        }
        if (row.revision !== input.revision) {
          throw new OptimizationServiceError(
            409,
            "OPTIMIZATION_REVISION_CONFLICT",
            "草稿已在其他位置更新，请先读取最新修订。",
            { draft: this.mapDraft(database, row) }
          );
        }
        if (row.status === "committed" && row.committed_version_id) {
          const version = this.resumes.readVersion(
            row.resume_id,
            row.committed_version_id
          );
          this.writeReceipt(
            database,
            "commit_optimization_draft",
            input.requestId,
            hash,
            version
          );
          return version;
        }
        if (row.status !== "ready") {
          throw new OptimizationServiceError(
            409,
            "OPTIMIZATION_STATE_CONFLICT",
            "当前优化草稿尚未就绪，不能保存。"
          );
        }

        const result = this.resumes.appendOptimizationVersion(database, {
          baseVersionId: row.base_version_id,
          markdown: row.markdown,
          resumeId: row.resume_id
        });
        const now = this.now();
        if (result.changed && row.interview_id) {
          database
            .prepare(`
              UPDATE interviews
              SET default_version_id = ?, updated_at = ?
              WHERE id = ? AND owner_id = ? AND resume_id = ?
            `)
            .run(
              result.version.id,
              now,
              row.interview_id,
              this.ownerId,
              row.resume_id
            );
        }
        database
          .prepare(`
            UPDATE optimization_drafts
            SET
              status = 'committed',
              committed_version_id = ?,
              token = NULL,
              owner_instance_id = NULL,
              lease_expires_at = NULL,
              revision = revision + 1,
              updated_at = ?
            WHERE id = ? AND owner_id = ?
          `)
          .run(result.version.id, now, input.draftId, this.ownerId);
        this.writeReceipt(
          database,
          "commit_optimization_draft",
          input.requestId,
          hash,
          result.version
        );
        return result.version;
      });
    } catch (error) {
      if (error instanceof ResumeVersionConflictError) {
        throw new OptimizationServiceError(
          409,
          "OPTIMIZATION_BASE_CONFLICT",
          "简历基线已过期。草稿已保留，请显式合并到当前版本后再保存。",
          {
            attemptedBaseVersionId: error.attemptedBaseVersionId,
            currentVersion: error.currentVersion,
            draft: this.readDraftById(input.draftId)
          }
        );
      }
      if (error instanceof ResumeArchivedError) {
        throw new OptimizationServiceError(
          409,
          "OPTIMIZATION_STATE_CONFLICT",
          error.message
        );
      }
      if (error instanceof ResumeServiceError) {
        throw new OptimizationServiceError(
          error.status,
          "OPTIMIZATION_STATE_CONFLICT",
          error.message,
          error.details
        );
      }
      throw error;
    }
  }

  async waitForIdle(): Promise<void> {
    while (this.activeGenerations.size > 0) {
      await Promise.allSettled([...this.activeGenerations.values()]);
    }
  }

  cancelGeneration(draftIds: readonly string[]): void {
    for (const draftId of draftIds) {
      this.activeControllers.get(draftId)?.abort();
    }
  }

  async close(): Promise<void> {
    this.closePromise ??= (async () => {
      this.closed = true;
      for (const controller of this.activeControllers.values()) {
        controller.abort();
      }
      await this.waitForIdle();
      if (!this.database.connection.isOpen) {
        return;
      }
      this.database.transaction((database) => {
        const now = this.now();
        database
          .prepare(`
            UPDATE service_instances
            SET closed_at = ?, heartbeat_at = ?
            WHERE id = ? AND owner_id = ?
          `)
          .run(now, now, this.instanceId, this.ownerId);
        database
          .prepare(`
            UPDATE optimization_drafts
            SET
              status = 'failed',
              token = NULL,
              owner_instance_id = NULL,
              lease_expires_at = NULL,
              last_error = 'OPTIMIZATION_GENERATION_INTERRUPTED',
              revision = revision + 1,
              updated_at = ?
            WHERE owner_id = ? AND owner_instance_id = ?
              AND status = 'generating'
          `)
          .run(now, this.ownerId, this.instanceId);
      });
    })();
    return this.closePromise;
  }
}

export function createOptimizationStore(
  database: LocalDatabase,
  resumes: ResumeStore,
  reports: ReportStore,
  modelGateway: ModelGateway,
  options: OptimizationStoreOptions
): OptimizationStore {
  return new OptimizationStore(
    database,
    resumes,
    reports,
    modelGateway,
    options.ownerId,
    {
      now: options.now,
      newId: options.newId
    }
  );
}
