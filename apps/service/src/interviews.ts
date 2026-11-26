import { createHash, randomUUID } from "node:crypto";

import type {
  CreateInterviewRequest,
  Interview,
  InterviewListResponse
} from "../../../packages/contracts/src/index.js";
import { REPORT_RUBRIC_VERSION } from "../../../packages/contracts/src/index.js";
import type { LocalDatabase } from "./db.js";
import { readClock, type Clock } from "./timing.js";

interface InterviewRow {
  id: string;
  resume_id: string;
  role: string;
  company: string | null;
  jd: string | null;
  compensation: string | null;
  initial_version_id: string;
  default_version_id: string;
  rubric_version: typeof REPORT_RUBRIC_VERSION;
  created_at: number;
  updated_at: number;
}

interface ReceiptRow {
  request_hash: string;
  result_json: string;
}

export interface InterviewStoreOptions {
  ownerId: string;
  now?: Clock;
  newId?: () => string;
}

export type InterviewServiceErrorCode =
  | "INVALID_INTERVIEW_INPUT"
  | "INTERVIEW_NOT_FOUND"
  | "INTERVIEW_RESUME_NOT_FOUND"
  | "INTERVIEW_RESUME_ARCHIVED"
  | "REQUEST_ID_REUSED";

export class InterviewServiceError extends Error {
  constructor(
    readonly status: number,
    readonly code: InterviewServiceErrorCode,
    message: string,
    readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "InterviewServiceError";
  }
}

function assertNonEmpty(
  value: unknown,
  field: string
): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new InterviewServiceError(
      400,
      "INVALID_INTERVIEW_INPUT",
      `${field} must be a non-empty string`
    );
  }
}

function assertRequestId(value: unknown): asserts value is string {
  assertNonEmpty(value, "requestId");
  if (value.length > 200) {
    throw new InterviewServiceError(
      400,
      "INVALID_INTERVIEW_INPUT",
      "requestId must not exceed 200 characters"
    );
  }
}

function optionalText(value: unknown, field: string): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new InterviewServiceError(
      400,
      "INVALID_INTERVIEW_INPUT",
      `${field} must be a string when provided`
    );
  }
  const normalized = value.trim();
  return normalized.length === 0 ? null : normalized;
}

function requestHash(input: {
  resumeId: string;
  role: string;
  company: string | null;
  jd: string | null;
  compensation: string | null;
}): string {
  return createHash("sha256")
    .update(JSON.stringify(input), "utf8")
    .digest("hex");
}

function mapInterview(row: InterviewRow): Interview {
  return {
    id: row.id,
    resumeId: row.resume_id,
    role: row.role,
    company: row.company,
    jd: row.jd,
    compensation: row.compensation,
    initialResumeVersionId: row.initial_version_id,
    defaultResumeVersionId: row.default_version_id,
    rubricVersion: row.rubric_version,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export class InterviewStore {
  private readonly now: Clock;
  private readonly newId: () => string;

  constructor(
    private readonly database: LocalDatabase,
    private readonly ownerId: string,
    options: Omit<InterviewStoreOptions, "ownerId"> = {}
  ) {
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? randomUUID;
  }

  private readReceipt(
    database: LocalDatabase["connection"],
    requestId: string
  ): ReceiptRow | undefined {
    return database
      .prepare(`
        SELECT request_hash, result_json
        FROM request_receipts
        WHERE owner_id = ? AND operation = 'create_interview' AND request_id = ?
      `)
      .get(this.ownerId, requestId) as ReceiptRow | undefined;
  }

  private readRow(
    database: LocalDatabase["connection"],
    interviewId: string
  ): InterviewRow | undefined {
    return database
      .prepare(`
        SELECT
          id,
          resume_id,
          role,
          company,
          jd,
          compensation,
          initial_version_id,
          default_version_id,
          rubric_version,
          created_at,
          updated_at
        FROM interviews
        WHERE id = ? AND owner_id = ?
      `)
      .get(interviewId, this.ownerId) as InterviewRow | undefined;
  }

  createInterview(input: CreateInterviewRequest): Interview {
    assertNonEmpty(input.resumeId, "resumeId");
    assertNonEmpty(input.role, "role");
    assertRequestId(input.requestId);

    const normalized = {
      resumeId: input.resumeId,
      role: input.role.trim(),
      company: optionalText(input.company, "company"),
      jd: optionalText(input.jd, "jd"),
      compensation: optionalText(input.compensation, "compensation")
    };
    const hash = requestHash(normalized);

    return this.database.transaction((database) => {
      const receipt = this.readReceipt(database, input.requestId);
      if (receipt) {
        if (receipt.request_hash !== hash) {
          throw new InterviewServiceError(
            409,
            "REQUEST_ID_REUSED",
            "requestId was already used for a different interview"
          );
        }
        const stored = JSON.parse(receipt.result_json) as Interview;
        return {
          ...stored,
          rubricVersion: stored.rubricVersion ?? REPORT_RUBRIC_VERSION
        };
      }

      const resume = database
        .prepare(`
          SELECT latest_version_id, archived_at
          FROM resumes
          WHERE id = ? AND owner_id = ?
        `)
        .get(normalized.resumeId, this.ownerId) as
        | { latest_version_id: string; archived_at: number | null }
        | undefined;

      if (!resume) {
        throw new InterviewServiceError(
          404,
          "INTERVIEW_RESUME_NOT_FOUND",
          "Resume not found in this local workspace"
        );
      }
      if (resume.archived_at !== null) {
        throw new InterviewServiceError(
          409,
          "INTERVIEW_RESUME_ARCHIVED",
          "Archived resumes cannot start a new interview"
        );
      }

      const now = readClock(this.now);
      const interview: Interview = {
        id: `interview_${this.newId()}`,
        ...normalized,
        initialResumeVersionId: resume.latest_version_id,
        defaultResumeVersionId: resume.latest_version_id,
        rubricVersion: REPORT_RUBRIC_VERSION,
        createdAt: now,
        updatedAt: now
      };

      database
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
            rubric_version,
            created_at,
            updated_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          interview.id,
          this.ownerId,
          interview.resumeId,
          interview.role,
          interview.company,
          interview.jd,
          interview.compensation,
          interview.initialResumeVersionId,
          interview.defaultResumeVersionId,
          interview.rubricVersion,
          interview.createdAt,
          interview.updatedAt
        );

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
          VALUES (?, 'create_interview', ?, ?, ?, ?)
        `)
        .run(
          this.ownerId,
          input.requestId,
          hash,
          JSON.stringify(interview),
          now
        );

      return interview;
    });
  }

  readInterview(interviewId: string): Interview {
    assertNonEmpty(interviewId, "interviewId");
    return this.database.transaction((database) => {
      const row = this.readRow(database, interviewId);
      if (!row) {
        throw new InterviewServiceError(
          404,
          "INTERVIEW_NOT_FOUND",
          "Interview not found in this local workspace"
        );
      }
      return mapInterview(row);
    });
  }

  listInterviews(): InterviewListResponse {
    return this.database.transaction((database) => {
      const rows = database
        .prepare(`
          SELECT
            id,
            resume_id,
            role,
            company,
            jd,
            compensation,
            initial_version_id,
            default_version_id,
            rubric_version,
            created_at,
            updated_at
          FROM interviews
          WHERE owner_id = ?
          ORDER BY created_at DESC, id ASC
        `)
        .all(this.ownerId) as unknown as InterviewRow[];

      return {
        interviews: rows.map(mapInterview)
      };
    });
  }
}

export function createInterviewStore(
  database: LocalDatabase,
  options: InterviewStoreOptions
): InterviewStore {
  return new InterviewStore(database, options.ownerId, {
    now: options.now,
    newId: options.newId
  });
}
