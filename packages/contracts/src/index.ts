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

export interface Route {
  connectionId: string;
  model: string;
}

export type ModelPurpose = "plan" | "question" | "report" | "resume";

export interface ModelMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ModelCompletionRequest {
  route: Route;
  conversationId: string;
  requestId: string;
  purpose: ModelPurpose;
  messages: readonly ModelMessage[];
}

export interface ModelGateway {
  complete(
    input: ModelCompletionRequest,
    signal: AbortSignal
  ): Promise<string>;
}

export type ProviderKind = "api" | "codex" | "dsh" | "codebuddy";

export interface ProviderConnection {
  id: string;
  kind: ProviderKind;
  name: string;
  endpoint: string | null;
  defaultModel: string;
  models: string[];
  credentialStored: boolean;
  updatedAt: number;
}

export interface ProviderSettings {
  connections: ProviderConnection[];
  defaultRoute: Route | null;
}

export interface SaveProviderConnectionRequest {
  kind: ProviderKind;
  name: string;
  endpoint?: string | null;
  apiKey?: string;
  defaultModel: string;
  models?: string[];
}

export interface SetDefaultRouteRequest {
  route: Route;
}

export interface CheckProviderConnectionRequest {
  model: string;
}

export interface ProviderModel {
  id: string;
  label?: string;
}

export interface ProviderConnectionCheck {
  valid: boolean;
  message: string;
  models: ProviderModel[];
}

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
  createdAt: number;
  updatedAt: number;
}

export interface InterviewListResponse {
  interviews: Interview[];
}

export type RoundStatus =
  | "awaiting_intro"
  | "awaiting_answer"
  | "paused"
  | "generating"
  | "needs_retry"
  | "ended";

export interface StartRoundRequest {
  route: Route;
  ignoreHistory: boolean;
  requestId: string;
}

export interface SwitchRoundRouteRequest {
  route: Route;
  requestId: string;
}

export interface AnswerInput {
  mode: "text";
}

export interface AnswerRequest {
  text: string;
  input: AnswerInput;
  requestId: string;
}

export interface SkipRequest {
  requestId: string;
}

export interface RoundControlRequest {
  requestId: string;
}

export type RoundPromptKind = "intro" | "question" | "follow_up";
export type RoundPromptStatus =
  | "awaiting"
  | "answered"
  | "skipped"
  | "unanswered";

export interface RoundAnswer {
  id: string;
  promptId: string;
  topicId: string | null;
  text: string;
  inputMode: "text";
  shownAt: number;
  submittedAt: number;
  elapsedMs: number;
}

export interface RoundPrompt {
  id: string;
  ordinal: number;
  kind: RoundPromptKind;
  source: "fixed" | "model";
  topicId: string | null;
  text: string;
  status: RoundPromptStatus;
  shownAt: number | null;
  submittedAt: number | null;
  answer: RoundAnswer | null;
}

export type RoundTopicStatus =
  | "planned"
  | "asked"
  | "answered"
  | "skipped"
  | "unanswered"
  | "unasked";

export interface RoundTopic {
  id: string;
  ordinal: number;
  title: string;
  objective: string;
  status: RoundTopicStatus;
}

export interface RoundPlan {
  version: 1;
  topics: RoundTopic[];
  generatedAt: number;
}

export interface RoundVersionNotice {
  previousVersionId: string;
  previousVersionNumber: number;
  currentVersionId: string;
  currentVersionNumber: number;
  updated: boolean;
}

export interface RoundTiming {
  startedAt: number | null;
  endedAt: number | null;
  pausedAt: number | null;
  pausedMs: number;
  roundElapsedMs: number;
  promptElapsedMs: number | null;
  reminderAt: number | null;
  reminderDue: boolean;
}

export interface RoundGenerationState {
  stage: "plan" | "question" | null;
  status: "pending" | "in_flight" | "failed" | "idle";
  attempt: number;
  lastError: string | null;
}

export interface RoundRouteChange {
  fromRoute: Route;
  toRoute: Route;
  changedAt: number;
}

export interface RoundDetail {
  id: string;
  interviewId: string;
  status: RoundStatus;
  formalNumber: number;
  route: Route;
  conversationId: string;
  ignoreHistory: boolean;
  resumeVersion: ResumeVersion;
  versionNotice: RoundVersionNotice;
  plan: RoundPlan | null;
  currentPrompt: RoundPrompt | null;
  prompts: RoundPrompt[];
  answers: RoundAnswer[];
  timing: RoundTiming;
  generation: RoundGenerationState;
  routeHistory: RoundRouteChange[];
  createdAt: number;
  updatedAt: number;
  endedAt: number | null;
}

export interface RoundListResponse {
  rounds: RoundDetail[];
}

export interface InterviewPlanModelOutput {
  version: 1;
  topics: Array<{
    id: string;
    title: string;
    objective: string;
  }>;
}

export type InterviewQuestionModelOutput =
  | {
      version: 1;
      action: "ask";
      topicId: string;
      kind: "question" | "follow_up";
      followUpNumber: number;
      text: string;
    }
  | {
      version: 1;
      action: "complete";
    };
