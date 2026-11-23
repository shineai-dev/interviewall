export const APP_ID = "interviewall" as const;
export const PROTOCOL_VERSION = 1 as const;

export interface HealthResponse {
  app: typeof APP_ID;
  protocolVersion: typeof PROTOCOL_VERSION;
  workspaceId: string;
}

export interface ApiErrorResponse {
  error: {
    code: string;
    message: string;
    [detail: string]: unknown;
  };
}

export interface ResumeVersion {
  id: string;
  resumeId: string;
  versionNumber: number;
  baseVersionId: string | null;
  markdown: string;
  source: "manual";
  createdAt: number;
}

export interface ResumeSummary {
  id: string;
  name: string;
  latestVersionId: string;
  latestVersionNumber: number;
  createdAt: number;
  updatedAt: number;
  archivedAt: number | null;
}

export interface ResumeDetail extends ResumeSummary {
  versions: ResumeVersion[];
}

export interface ResumeListResponse {
  resumes: ResumeSummary[];
}

export interface CreateResumeRequest {
  name: string;
  markdown: string;
  requestId: string;
}

export interface SaveResumeVersionRequest {
  baseVersionId: string;
  markdown: string;
  requestId: string;
}

export interface SaveResumeVersionInput extends SaveResumeVersionRequest {
  resumeId: string;
}

export interface ArchiveResumeRequest {
  requestId: string;
}

export interface ResumeVersionConflictResponse extends ApiErrorResponse {
  error: {
    code: "RESUME_VERSION_CONFLICT";
    message: string;
    attemptedBaseVersionId: string;
    currentVersion: ResumeVersion;
  };
}
