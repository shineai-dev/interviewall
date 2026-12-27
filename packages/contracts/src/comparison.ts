import type { Route } from "./provider.js";
import type { RoundTopicStatus } from "./round.js";
import type {
  ReportCoverage,
  ReportDimensionId,
  ReportDimensionSummary,
  ReportEvidence,
  ReportStatus
} from "./report.js";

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
