import type { ResumeVersion } from "./resume.js";
import type { Route } from "./provider.js";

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

export interface OvertimeRequest {
  requestId: string;
  promptId: string;
  choice: "current" | "all";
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

export interface ExtraQuestion {
  ordinal: number;
  title: string;
  kind: "question" | "follow_up" | "planned";
  text: string;
}

export interface RoundDetail {
  extraQuestions?: ExtraQuestion[];
  overtimeChoice?: OvertimeRequest["choice"] | "stop" | null;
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
