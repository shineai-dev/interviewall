import { createHash, randomUUID } from "node:crypto";

import type {
  CreateResumeRequest,
  ResumeDetail,
  ResumeListResponse,
  ResumeSummary,
  ResumeVersion,
  SaveResumeVersionInput
} from "../../../packages/contracts/src/index.js";
import type { LocalDatabase } from "./db.js";

export interface ResumeStoreOptions {
  ownerId: string;
  now?: () => number;
  newId?: () => string;
}

interface ResumeRow {
  id: string;
  name: string;
  latest_version_id: string;
  latest_version_number: number;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
}

interface ResumeVersionRow {
  id: string;
  resume_id: string;
  version_number: number;
  base_version_id: string | null;
  markdown: string;
  source: ResumeVersion["source"];
  created_at: number;
}

interface ReceiptRow {
  request_hash: string;
  result_json: string;
}

export type ResumeServiceErrorCode =
  | "INVALID_RESUME_INPUT"
  | "RESUME_NOT_FOUND"
  | "RESUME_VERSION_NOT_FOUND"
  | "RESUME_VERSION_CONFLICT"
  | "RESUME_ARCHIVED"
  | "REQUEST_ID_REUSED";

export class ResumeServiceError extends Error {
  constructor(
    readonly status: number,
    readonly code: ResumeServiceErrorCode,
    message: string,
    readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "ResumeServiceError";
  }
}

export class ResumeNotFoundError extends ResumeServiceError {
  constructor() {
    super(404, "RESUME_NOT_FOUND", "Resume not found in this local workspace");
    this.name = "ResumeNotFoundError";
  }
}

export class ResumeVersionConflictError extends ResumeServiceError {
  readonly attemptedBaseVersionId: string;
  readonly currentVersion: ResumeVersion;

  constructor(
    attemptedBaseVersionId: string,
    currentVersion: ResumeVersion
  ) {
    super(
      409,
      "RESUME_VERSION_CONFLICT",
      "简历已在其他位置更新。草稿已保留，请对照当前版本后合并再保存。",
      {
        attemptedBaseVersionId,
        currentVersion
      }
    );
    this.name = "ResumeVersionConflictError";
    this.attemptedBaseVersionId = attemptedBaseVersionId;
    this.currentVersion = currentVersion;
  }
}

export class ResumeArchivedError extends ResumeServiceError {
  constructor() {
    super(
      409,
      "RESUME_ARCHIVED",
      "归档简历只读，不能再保存新版本"
    );
    this.name = "ResumeArchivedError";
  }
}

function assertNonEmpty(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ResumeServiceError(
      400,
      "INVALID_RESUME_INPUT",
      `${field} must be a non-empty string`
    );
  }
}

function assertRequestId(value: unknown): asserts value is string {
  assertNonEmpty(value, "requestId");
  if (value.length > 200) {
    throw new ResumeServiceError(
      400,
      "INVALID_RESUME_INPUT",
      "requestId must not exceed 200 characters"
    );
  }
}

function requestHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function mapSummary(row: ResumeRow): ResumeSummary {
  return {
    id: row.id,
    name: row.name,
    latestVersionId: row.latest_version_id,
    latestVersionNumber: row.latest_version_number,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at
  };
}

function mapVersion(row: ResumeVersionRow): ResumeVersion {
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

function isUniqueConstraintError(error: unknown): boolean {
  return (
    error instanceof Error &&
    /UNIQUE constraint failed/i.test(error.message)
  );
}

export class ResumeStore {
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(
    private readonly database: LocalDatabase,
    private readonly ownerId: string,
    options: Omit<ResumeStoreOptions, "ownerId"> = {}
  ) {
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? randomUUID;
  }

  private resumeId(): string {
    return `resume_${this.newId()}`;
  }

  private versionId(): string {
    return `version_${this.newId()}`;
  }

  private readSummary(
    database: LocalDatabase["connection"],
    resumeId: string
  ): ResumeSummary {
    const row = database
      .prepare(`
        SELECT
          resume.id,
          resume.name,
          resume.latest_version_id,
          version.version_number AS latest_version_number,
          resume.created_at,
          resume.updated_at,
          resume.archived_at
        FROM resumes AS resume
        JOIN resume_versions AS version
          ON version.id = resume.latest_version_id
         AND version.resume_id = resume.id
         AND version.owner_id = resume.owner_id
        WHERE resume.id = ? AND resume.owner_id = ?
      `)
      .get(resumeId, this.ownerId) as ResumeRow | undefined;

    if (!row) {
      throw new ResumeNotFoundError();
    }
    return mapSummary(row);
  }

  private readVersionRecord(
    database: LocalDatabase["connection"],
    resumeId: string,
    versionId: string
  ): ResumeVersion | undefined {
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
        WHERE id = ? AND resume_id = ? AND owner_id = ?
      `)
      .get(versionId, resumeId, this.ownerId) as ResumeVersionRow | undefined;
    return row ? mapVersion(row) : undefined;
  }

  private readDetail(
    database: LocalDatabase["connection"],
    resumeId: string
  ): ResumeDetail {
    const summary = this.readSummary(database, resumeId);
    const rows = database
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
        WHERE resume_id = ? AND owner_id = ?
        ORDER BY version_number ASC
      `)
      .all(resumeId, this.ownerId) as unknown as ResumeVersionRow[];

    return {
      ...summary,
      versions: rows.map(mapVersion)
    };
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
      throw new ResumeServiceError(
        409,
        "REQUEST_ID_REUSED",
        "requestId was already used for a different resume change"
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

  createResume(input: CreateResumeRequest): ResumeDetail {
    assertNonEmpty(input.name, "name");
    assertNonEmpty(input.markdown, "markdown");
    assertRequestId(input.requestId);

    const normalizedInput = {
      name: input.name.trim(),
      markdown: input.markdown
    };
    const hash = requestHash(normalizedInput);

    return this.database.transaction((database) => {
      const receipt = this.readReceipt(database, "create_resume", input.requestId);
      if (receipt) {
        this.assertReceiptMatches(receipt, hash);
        return JSON.parse(receipt.result_json) as ResumeDetail;
      }

      const now = this.now();
      const resumeId = this.resumeId();
      const versionId = this.versionId();

      database
        .prepare(`
          INSERT INTO resumes (
            id,
            owner_id,
            name,
            latest_version_id,
            created_at,
            updated_at,
            archived_at
          )
          VALUES (?, ?, ?, NULL, ?, ?, NULL)
        `)
        .run(resumeId, this.ownerId, normalizedInput.name, now, now);

      database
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
          VALUES (?, ?, ?, 1, NULL, ?, 'manual', ?)
        `)
        .run(
          versionId,
          resumeId,
          this.ownerId,
          normalizedInput.markdown,
          now
        );

      database
        .prepare(`
          UPDATE resumes
          SET latest_version_id = ?, updated_at = ?
          WHERE id = ? AND owner_id = ?
        `)
        .run(versionId, now, resumeId, this.ownerId);

      const detail = this.readDetail(database, resumeId);
      this.writeReceipt(
        database,
        "create_resume",
        input.requestId,
        hash,
        detail
      );
      return detail;
    });
  }

  readResume(resumeId: string): ResumeDetail {
    return this.database.transaction((database) =>
      this.readDetail(database, resumeId)
    );
  }

  readVersion(resumeId: string, versionId: string): ResumeVersion {
    return this.database.transaction((database) => {
      this.readSummary(database, resumeId);
      const version = this.readVersionRecord(database, resumeId, versionId);
      if (!version) {
        throw new ResumeServiceError(
          404,
          "RESUME_VERSION_NOT_FOUND",
          "Resume version not found"
        );
      }
      return version;
    });
  }

  appendOptimizationVersion(
    database: LocalDatabase["connection"],
    input: {
      resumeId: string;
      baseVersionId: string;
      markdown: string;
    }
  ): { changed: boolean; version: ResumeVersion } {
    const summary = this.readSummary(database, input.resumeId);
    if (summary.archivedAt !== null) {
      throw new ResumeArchivedError();
    }
    const currentVersion = this.readVersionRecord(
      database,
      input.resumeId,
      summary.latestVersionId
    );
    if (!currentVersion) {
      throw new ResumeNotFoundError();
    }
    if (input.baseVersionId !== currentVersion.id) {
      throw new ResumeVersionConflictError(
        input.baseVersionId,
        currentVersion
      );
    }
    if (input.markdown === currentVersion.markdown) {
      return { changed: false, version: currentVersion };
    }

    const now = this.now();
    const versionId = this.versionId();
    try {
      database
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
          VALUES (?, ?, ?, ?, ?, ?, 'optimization', ?)
        `)
        .run(
          versionId,
          input.resumeId,
          this.ownerId,
          currentVersion.versionNumber + 1,
          currentVersion.id,
          input.markdown,
          now
        );
    } catch (error) {
      if (!isUniqueConstraintError(error)) {
        throw error;
      }
      const winner = this.readVersionRecord(
        database,
        input.resumeId,
        this.readSummary(database, input.resumeId).latestVersionId
      );
      if (winner) {
        throw new ResumeVersionConflictError(input.baseVersionId, winner);
      }
      throw error;
    }

    database
      .prepare(`
        UPDATE resumes
        SET latest_version_id = ?, updated_at = ?
        WHERE id = ? AND owner_id = ?
      `)
      .run(versionId, now, input.resumeId, this.ownerId);

    const version = this.readVersionRecord(database, input.resumeId, versionId);
    if (!version) {
      throw new ResumeNotFoundError();
    }
    return { changed: true, version };
  }

  listResumes(): ResumeListResponse {
    return this.database.transaction((database) => {
      const rows = database
        .prepare(`
          SELECT
            resume.id,
            resume.name,
            resume.latest_version_id,
            version.version_number AS latest_version_number,
            resume.created_at,
            resume.updated_at,
            resume.archived_at
          FROM resumes AS resume
          JOIN resume_versions AS version
            ON version.id = resume.latest_version_id
           AND version.resume_id = resume.id
           AND version.owner_id = resume.owner_id
          WHERE resume.owner_id = ?
          ORDER BY
            CASE WHEN resume.archived_at IS NULL THEN 0 ELSE 1 END,
            resume.updated_at DESC,
            resume.created_at DESC,
            resume.id ASC
        `)
        .all(this.ownerId) as unknown as ResumeRow[];

      return {
        resumes: rows.map(mapSummary)
      };
    });
  }

  saveResumeVersion(input: SaveResumeVersionInput): ResumeVersion {
    assertNonEmpty(input.resumeId, "resumeId");
    assertNonEmpty(input.baseVersionId, "baseVersionId");
    assertNonEmpty(input.markdown, "markdown");
    assertRequestId(input.requestId);

    const normalizedInput = {
      resumeId: input.resumeId,
      baseVersionId: input.baseVersionId,
      markdown: input.markdown
    };
    const hash = requestHash(normalizedInput);

    return this.database.transaction((database) => {
      const receipt = this.readReceipt(
        database,
        "save_resume_version",
        input.requestId
      );
      if (receipt) {
        this.assertReceiptMatches(receipt, hash);
        return JSON.parse(receipt.result_json) as ResumeVersion;
      }

      const summary = this.readSummary(database, input.resumeId);
      if (summary.archivedAt !== null) {
        throw new ResumeArchivedError();
      }

      const currentVersion = this.readVersionRecord(
        database,
        input.resumeId,
        summary.latestVersionId
      );
      if (!currentVersion) {
        throw new ResumeNotFoundError();
      }

      if (input.baseVersionId !== currentVersion.id) {
        throw new ResumeVersionConflictError(
          input.baseVersionId,
          currentVersion
        );
      }

      if (input.markdown === currentVersion.markdown) {
        this.writeReceipt(
          database,
          "save_resume_version",
          input.requestId,
          hash,
          currentVersion
        );
        return currentVersion;
      }

      const now = this.now();
      const versionId = this.versionId();
      try {
        database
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
            VALUES (?, ?, ?, ?, ?, ?, 'manual', ?)
          `)
          .run(
            versionId,
            input.resumeId,
            this.ownerId,
            currentVersion.versionNumber + 1,
            currentVersion.id,
            input.markdown,
            now
          );
      } catch (error) {
        if (!isUniqueConstraintError(error)) {
          throw error;
        }
        const winner = this.readVersionRecord(
          database,
          input.resumeId,
          this.readSummary(database, input.resumeId).latestVersionId
        );
        if (winner) {
          throw new ResumeVersionConflictError(input.baseVersionId, winner);
        }
        throw error;
      }

      database
        .prepare(`
          UPDATE resumes
          SET latest_version_id = ?, updated_at = ?
          WHERE id = ? AND owner_id = ?
        `)
        .run(versionId, now, input.resumeId, this.ownerId);

      const version = this.readVersionRecord(database, input.resumeId, versionId);
      if (!version) {
        throw new ResumeNotFoundError();
      }
      this.writeReceipt(
        database,
        "save_resume_version",
        input.requestId,
        hash,
        version
      );
      return version;
    });
  }

  archiveResume(input: {
    resumeId: string;
    requestId: string;
  }): ResumeDetail {
    assertNonEmpty(input.resumeId, "resumeId");
    assertRequestId(input.requestId);

    const hash = requestHash({ resumeId: input.resumeId });
    return this.database.transaction((database) => {
      const receipt = this.readReceipt(database, "archive_resume", input.requestId);
      if (receipt) {
        this.assertReceiptMatches(receipt, hash);
        return JSON.parse(receipt.result_json) as ResumeDetail;
      }

      const detail = this.readDetail(database, input.resumeId);
      if (detail.archivedAt === null) {
        const now = this.now();
        database
          .prepare(`
            UPDATE resumes
            SET archived_at = ?, updated_at = ?
            WHERE id = ? AND owner_id = ?
          `)
          .run(now, now, input.resumeId, this.ownerId);
      }

      const archived = this.readDetail(database, input.resumeId);
      this.writeReceipt(
        database,
        "archive_resume",
        input.requestId,
        hash,
        archived
      );
      return archived;
    });
  }
}

export function createResumeStore(
  database: LocalDatabase,
  options: ResumeStoreOptions
): ResumeStore {
  return new ResumeStore(database, options.ownerId, {
    now: options.now,
    newId: options.newId
  });
}
