import type { ResumeVersion } from "./resume.js";
import type { Route } from "./provider.js";
import type {
  RoundDetail,
  RoundPromptKind,
  RoundPromptStatus,
  RoundTopicStatus,
  RoundVersionNotice
} from "./round.js";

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
  analysis?: ReportAnswerAnalysis;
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

// Older reports tagged candidate messages with the source version. Each
// successful refinement atomically stored the reply immediately afterwards.
export function polishConversation(state: AnswerPolish): PolishMessage[] {
  return state.messages.map((message, index) => {
    const next = state.messages[index + 1];
    return message.role === "user" && next?.role === "assistant" && next.version !== message.version
      ? { ...message, version: next.version }
      : message;
  });
}

export interface PolishRequest {
  requestId: string;
  action: "start" | "refine" | "edit" | "adopt" | "analyze";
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
