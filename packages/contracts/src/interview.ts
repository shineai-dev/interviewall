import type { REPORT_RUBRIC_VERSION } from "./report.js";

export interface CreateInterviewRequest {
  resumeId: string;
  role: string;
  company?: string | null;
  jd?: string | null;
  compensation?: string | null;
  requestId: string;
}

export interface Interview {
  id: string;
  resumeId: string;
  role: string;
  company: string | null;
  jd: string | null;
  compensation: string | null;
  initialResumeVersionId: string;
  defaultResumeVersionId: string;
  rubricVersion: typeof REPORT_RUBRIC_VERSION;
  createdAt: number;
  updatedAt: number;
}

export interface InterviewListResponse {
  interviews: Interview[];
}

export interface DeleteResourceRequest {
  requestId: string;
}

export interface DeleteRoundResponse {
  roundId: string;
  interviewId: string;
  deletedRoundIds: string[];
}

export interface DeleteInterviewResponse {
  interviewId: string;
  resumeId: string;
  deletedRoundIds: string[];
}
