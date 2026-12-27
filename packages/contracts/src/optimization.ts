import type { ResumeVersion } from "./resume.js";
import type { Route } from "./provider.js";
import type { InterviewReport } from "./report.js";

export type OptimizationDraftStatus =
  | "generating"
  | "ready"
  | "failed"
  | "committed"
  | "discarded";

export interface OptimizationEvidence {
  answerId: string;
  promptId: string;
  topicId: string | null;
  questionTitle: string;
  text: string;
  quote: string;
  start: number;
  end: number;
  kind: "introduction" | "question";
}

export interface OptimizationDraft {
  id: string;
  requestId: string;
  resumeId: string;
  roundId: string | null;
  interviewId: string | null;
  status: OptimizationDraftStatus;
  revision: number;
  baseVersion: ResumeVersion;
  sourceVersion: ResumeVersion | null;
  route: Route;
  generatedMarkdown: string;
  markdown: string;
  evidence: OptimizationEvidence[];
  report: InterviewReport | null;
  committedVersionId: string | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CreateOptimizationDraftRequest {
  resumeId: string;
  roundId?: string;
  route: Route;
  requestId: string;
}

export interface UpdateOptimizationDraftRequest {
  markdown: string;
  revision: number;
}

export interface RebaseOptimizationDraftRequest {
  baseVersionId: string;
  markdown: string;
  revision: number;
}

export interface CommitOptimizationDraftRequest {
  revision: number;
  requestId: string;
}

export interface DiscardOptimizationDraftRequest {
  revision: number;
}

export interface OptimizationDraftListResponse {
  drafts: OptimizationDraft[];
}
