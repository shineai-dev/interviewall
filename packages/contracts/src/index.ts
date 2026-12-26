export const APP_ID = "interviewall" as const;
export const PROTOCOL_VERSION = 1 as const;
export const WORKSPACE_ID_HEADER = "x-interviewall-workspace-id";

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
  source: "manual" | "optimization";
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

export interface Route {
  connectionId: string;
  model: string;
}

export type ModelPurpose =
  | "intro"
  | "plan"
  | "question"
  | "report"
  | "practice"
  | "polish"
  | "resume";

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
  deleteSession?(id: string): Promise<void>;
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

export interface ProbeProviderConnectionRequest {
  kind: ProviderKind;
  endpoint?: string | null;
  apiKey?: string;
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

export type AnswerInput =
  | {
      mode: "text";
    }
  | {
      mode: "voice";
    };

export interface AnswerRequest {
  text: string;
  input: AnswerInput;
  voiceDraftId?: string;
  requestId: string;
}

export interface SkipRequest {
  requestId: string;
}

export interface RoundControlRequest {
  requestId: string;
}

export type TranscriptionBackendKind = "whisper_http" | "system_speech";

export interface VoiceSettings {
  backend: TranscriptionBackendKind;
  endpoint: string | null;
  language: string;
  timeoutMs: number;
  available: boolean;
  message: string;
}

export interface SaveVoiceSettingsRequest {
  backend: TranscriptionBackendKind;
  endpoint?: string | null;
  language: string;
  timeoutMs: number;
}

export type SpeechCategory = "asr" | "tts";
export type SpeechConnectionKind =
  | "local"
  | "tencent"
  | "groq"
  | "google"
  | "edge";

export interface SpeechCredentials {
  apiKey?: string;
  appId?: string;
  secretId?: string;
  secretKey?: string;
}

export interface SpeechConnection {
  id: string;
  kind: SpeechConnectionKind;
  name: string;
  enabled: boolean;
  voice?: string;
  hasCredentials: boolean;
  credentialSourceId?: string;
  local?: VoiceSettings;
}

export interface SpeechCategorySettings {
  fallback: boolean;
  connections: SpeechConnection[];
}

export interface SpeechSettings {
  asr: SpeechCategorySettings;
  tts: SpeechCategorySettings;
}

export interface SaveSpeechConnectionRequest {
  category: SpeechCategory;
  id?: string;
  kind: SpeechConnectionKind;
  name: string;
  enabled: boolean;
  voice?: string;
  credentials?: SpeechCredentials;
  credentialSourceId?: string;
  local?: SaveVoiceSettingsRequest;
}

export interface OrderSpeechConnectionsRequest {
  category: SpeechCategory;
  ids: string[];
  fallback: boolean;
}

export type VoiceDraftStatus =
  | "uploaded"
  | "transcribing"
  | "ready"
  | "failed"
  | "expired"
  | "submitted"
  | "discarded";

export interface VoiceDraftTimings {
  recordingStartWaitMs: number;
  recordedMs: number;
  uploadMs: number;
  transcriptionMs: number;
  calibrationMs: number;
  confirmationMs: number;
}

export interface VoiceDraft {
  transcriptionProvider?: string | null;
  id: string;
  roundId: string;
  promptId: string;
  requestId: string;
  status: VoiceDraftStatus;
  revision: number;
  contentType: string;
  audioBytes: number;
  recordingDurationMs: number;
  audioAvailable: boolean;
  transcript: string;
  timings: VoiceDraftTimings;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

export interface UploadRecordingInput {
  roundId: string;
  promptId: string;
  contentType: string;
  bytes: Uint8Array;
  recordingDurationMs: number;
  requestId: string;
  recordingStartedAt?: number;
  recordingStoppedAt?: number;
  uploadStartedAt?: number;
}

export interface SaveTranscriptRequest {
  text: string;
  revision: number;
}

export interface VoiceDraftListResponse {
  drafts: VoiceDraft[];
}

export type RoundPromptKind = "intro" | "question" | "follow_up";
export type RoundPromptStatus =
  | "awaiting"
  | "answered"
  | "skipped"
  | "unanswered";

export interface TextAnswerTiming {
  mode: "text";
  totalMs: number;
  pausedMs: number;
}

export interface VoiceAnswerTiming {
  mode: "voice";
  recordingStartWaitMs: number;
  recordedMs: number;
  uploadMs: number;
  transcriptionMs: number;
  calibrationMs: number;
  confirmationMs: number;
  pausedMs: number;
  totalMs: number;
}

export type AnswerTiming = TextAnswerTiming | VoiceAnswerTiming;

export interface RoundAnswer {
  id: string;
  promptId: string;
  topicId: string | null;
  text: string;
  inputMode: "text" | "voice";
  voiceDraftId: string | null;
  shownAt: number;
  submittedAt: number;
  elapsedMs: number;
  timing: AnswerTiming;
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
  roundKind: "formal" | "retest";
  parentRoundId: string | null;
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

export type ReportStatus = "pending" | "generating" | "ready" | "failed";

export const REPORT_RUBRIC_VERSION = 1 as const;

export const REPORT_DIMENSIONS = [
  { id: "technical_accuracy", label: "技术准确性" },
  { id: "depth_tradeoffs", label: "深度与取舍" },
  { id: "communication", label: "表达" },
  { id: "contribution_evidence", label: "贡献与依据" }
] as const;

export const REPORT_RUBRIC_SCALE = [
  { description: "缺少关键内容或存在明显错误", score: 1 },
  { description: "覆盖部分要求，但证据或取舍不足", score: 2 },
  { description: "基本覆盖要求，回答可以理解", score: 3 },
  { description: "完整覆盖要求，有清晰证据和取舍", score: 4 },
  { description: "完整、深入且有可验证结果", score: 5 }
] as const;

export const INTRO_DIMENSIONS = [
  { id: "intro_structure", label: "表达结构" },
  { id: "intro_fit", label: "岗位匹配度" },
  { id: "intro_projects", label: "项目亮点" },
  { id: "intro_results", label: "成果量化" },
  { id: "intro_timing", label: "时间控制" },
  { id: "intro_guidance", label: "面试引导" }
] as const;

export type ReportDimensionId = (typeof REPORT_DIMENSIONS)[number]["id"];

export interface ReportEvidence {
  answerId: string;
  start: number;
  end: number;
  quote: string;
}

export interface ReportDimensionScore {
  id: ReportDimensionId | (typeof INTRO_DIMENSIONS)[number]["id"];
  label: string;
  score: number;
  reason: string;
  evidence: ReportEvidence[];
}

export interface ReportAnswerAnalysis {
  strengths: string[];
  improvements: Array<{ text: string; evidence: ReportEvidence | null }>;
  gaps: string[];
}

export interface PolishVersion {
  version: number;
  text: string;
  source: "initial" | "ai" | "manual";
  baseVersion: number | null;
  createdAt: number;
}

export interface PolishMessage {
  questions?: string[];
  role: "user" | "assistant";
  text: string;
  version: number;
  createdAt: number;
}

export interface AnswerPolish {
  lastRequestHash?: string;
  revision: number;
  versions: PolishVersion[];
  messages: PolishMessage[];
  adoptedVersion: number | null;
  questions: string[];
}

export interface PolishRequest {
  requestId: string;
  action: "start" | "refine" | "edit" | "adopt";
  answerId: string;
  revision: number;
  baseVersion: number;
  text?: string;
}

export interface PolishResult {
  polish: AnswerPolish;
  recommendedAnswer?: string;
}

export interface PracticeRequest {
  requestId: string;
  answerId: string;
  text: string;
  inputMode: "text" | "voice";
  elapsedMs: number;
}

export interface PracticeAttempt extends PracticeRequest {
  createdAt: number;
  score: number;
  dimensions: ReportDimensionScore[];
  strengths: string[];
  improvements: string[];
  gaps: string[];
}

export interface ReportPrompt {
  polish?: AnswerPolish;
  score?: number | null;
  dimensions?: ReportDimensionScore[];
  analysis?: ReportAnswerAnalysis;
  recommendedAnswer?: string;
  recommendationBasedOnAnalysis?: boolean;
  id: string;
  kind: RoundPromptKind;
  text: string;
  status: RoundPromptStatus;
  shownAt: number | null;
  submittedAt: number | null;
  elapsedMs: number | null;
  answerId: string | null;
  answerText: string | null;
}

export interface ReportQuestion {
  topicId: string;
  title: string;
  objective: string;
  status: RoundTopicStatus;
  prompts: ReportPrompt[];
  answerId: string | null;
  answerText: string | null;
  score: number | null;
  dimensions: ReportDimensionScore[];
  strengths: string[];
  improvements: string[];
  referenceAnswer: string | null;
  gaps: string[];
  notes: string[];
  evidence: ReportEvidence[];
}

export interface ReportScore {
  topicId: string;
  score: number;
  dimensions: ReportDimensionScore[];
}

export interface ReportDimensionSummary {
  id: ReportDimensionId;
  label: string;
  averageScore: number;
  scoredQuestions: number;
}

export interface ReportCoverage {
  scoredQuestions: number;
  plannedTopics: number | null;
  ratio: number | null;
}

export interface ReportSummary {
  averageScore: number | null;
  coverage: ReportCoverage;
  dimensions: ReportDimensionSummary[];
}

export interface ReportLearningAction {
  id: string;
  priority: number;
  title: string;
  lookAt: string;
  practice: string;
  verify: string;
  wording: string;
}

export interface ReportIntroduction {
  question?: ReportQuestion;
  answerId: string | null;
  answerText: string | null;
  strengths: string[];
  improvements: string[];
  evidence: ReportEvidence[];
  notes: string[];
}

export interface ReportModelIdentity {
  interviewModels: Route[];
  assessmentModel: Route;
}

export interface InterviewReport {
  id: string;
  roundId: string;
  interviewId: string;
  status: "ready";
  version: 1;
  rubricVersion: typeof REPORT_RUBRIC_VERSION;
  roundKind: RoundDetail["roundKind"];
  parentRoundId: string | null;
  resumeVersion: ResumeVersion;
  versionNotice: RoundVersionNotice;
  model: ReportModelIdentity;
  summary: ReportSummary;
  introduction: ReportIntroduction;
  questions: ReportQuestion[];
  scores: ReportScore[];
  learningPlan: ReportLearningAction[];
  createdAt: number;
  generatedAt: number;
  updatedAt: number;
}

export interface ReportState {
  roundId: string;
  status: ReportStatus;
  attempt: number;
  lastError: string | null;
  report: InterviewReport | null;
}

export type ComparisonInputMode = "text" | "voice";

export interface ComparisonInputTiming {
  textSpeechEstimate?: import("./speech-estimate.js").SpeechEstimateTotal;
  inputMode: ComparisonInputMode;
  answerCount: number;
  elapsedMs: number;
  averageMs: number;
  voiceTiming?: ComparisonVoiceTiming;
}

export interface ComparisonVoiceTiming {
  recordingStartWaitMs: number;
  recordedMs: number;
  uploadMs: number;
  transcriptionMs: number;
  calibrationMs: number;
  confirmationMs: number;
  pausedMs: number;
}

export interface ComparisonResumeVersion {
  id: string;
  versionNumber: number;
}

export interface ComparisonModelIdentity {
  interviewModels: Route[];
  assessmentModel: Route | null;
}

export interface ComparisonTopicSnapshot {
  topicId: string;
  title: string;
  objective: string;
  status: RoundTopicStatus;
  score: number | null;
  gaps: string[];
  evidence: ReportEvidence[];
}

export interface ComparisonChildTopic {
  topicId: string;
  title: string;
  objective: string;
  parentStatus: RoundTopicStatus | null;
  parentScore: number | null;
  childStatus: RoundTopicStatus | null;
  childScore: number | null;
  parentGaps: string[];
  childGaps: string[];
  parentEvidence: ReportEvidence[];
  childEvidence: ReportEvidence[];
}

interface ComparisonRoundBase {
  roundId: string;
  formalNumber: number;
  reportStatus: ReportStatus | null;
  endedAt: number | null;
  resumeVersion: ComparisonResumeVersion;
  models: ComparisonModelIdentity;
  averageScore: number | null;
  coverage: ReportCoverage | null;
  dimensions: ReportDimensionSummary[];
  inputTimings: ComparisonInputTiming[];
}

export interface ComparisonFormalRound extends ComparisonRoundBase {
  roundKind: "formal";
  topics: ComparisonTopicSnapshot[];
  children: ComparisonChildRound[];
}

export interface ComparisonChildRound extends ComparisonRoundBase {
  roundKind: "retest";
  parentRoundId: string;
  topics: ComparisonChildTopic[];
}

export interface ComparisonDimensionIdentity {
  id: ReportDimensionId;
  label: string;
}

export interface ComparisonRecurringGapOccurrence {
  roundId: string;
  formalNumber: number;
  topicId: string;
  topicTitle: string;
  evidence: ReportEvidence[];
}

export interface ComparisonRecurringGap {
  text: string;
  occurrences: ComparisonRecurringGapOccurrence[];
}

export interface RoundComparison {
  interviewId: string;
  formalRounds: ComparisonFormalRound[];
  commonDimensions: ComparisonDimensionIdentity[];
  recurringGaps: ComparisonRecurringGap[];
}

export interface GenerateReportRequest {
  requestId: string;
}

export interface StartRetestRequest {
  parentRoundId: string;
  questionIds: string[];
  route: Route;
  requestId: string;
}

export interface AnswerScoreInput {
  answerId: string;
  dimensions: Array<{
    id: ReportDimensionId;
    score: number;
    reason: string;
    quote: string;
  }>;
}

export interface InterviewReportModelOutput {
  version: 1;
  introduction?: {
    strengths?: string[];
    improvements?: string[];
    evidence?: Array<{
      answerId: string;
      start?: number;
      end?: number;
      quote: string;
    }>;
  };
  questions: Array<{
    topicId: string;
    answerScores?: AnswerScoreInput[];
    score?: number | null;
    dimensions?: Array<{
      id: string;
      score: number;
      reason: string;
      evidence?: Array<{
        answerId: string;
        start?: number;
        end?: number;
        quote: string;
      }>;
    }>;
    evidence?: Array<{
      answerId: string;
      start?: number;
      end?: number;
      quote: string;
    }>;
    strengths?: string[];
    improvements?: string[];
    referenceAnswer?: string | null;
    gaps?: string[];
  }>;
  learningPlan: Array<{
    id: string;
    priority: number;
    title: string;
    lookAt: string;
    practice: string;
    verify: string;
    wording: string;
  }>;
}

export interface CallDiagnostic {
  id: number;
  startedAt: number;
  durationMs: number;
  category: "model" | "asr" | "tts";
  purpose: string;
  provider: string;
  connectionId: string;
  connectionName: string;
  model: string;
  sessionId: string;
  requestId: string;
  attempt: number;
  status: "success" | "failed" | "cancelled";
  httpStatus: number | null;
  errorCode: string;
  message: string;
  inputTokens: number | null;
  outputTokens: number | null;
}
