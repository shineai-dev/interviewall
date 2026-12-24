import { FailureHint } from "../FailureHint.js";
import {
  ArrowRight,
  ListChecks,
  RotateCcw,
  Sparkles,
  TrendingUp
} from "lucide-react";
import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent
} from "react";

import type {
  InterviewReport,
  PolishResult,
  ProviderSettings,
  ReportAnswerAnalysis,
  ReportDimensionScore,
  ReportEvidence,
  ReportPrompt,
  ReportQuestion,
  ReportState,
  RoundDetail,
  Route
} from "../../../../packages/contracts/src/index.js";
import { readSettings } from "../settings/api.js";
import {
  ensurePendingMutation,
  isAmbiguousMutationFailure,
  type PendingMutation
} from "../resumes/pending.js";
import { OptimizationEditor } from "../resumes/OptimizationEditor.js";
import {
  AnswerPolishPanel,
  type AnswerPolishWorkspace
} from "./AnswerPolishPanel.js";
import {
  backfillReportScores,
  generateReport,
  generateReportRecommendations,
  readReport,
  startRetest
} from "./api.js";
import { score100 } from "./score.js";
import { speechEstimateText } from "./speechEstimate.js";
import "./reports.css";

interface ReportPanelProps {
  focusTopicId?: string;
  openActions?: boolean;
  round: RoundDetail;
  onOpenRound: (roundId: string) => void;
  onOpenSettings: () => void;
  onStartNextRound: (round: RoundDetail) => void;
}

interface RetestMutationPayload {
  parentRoundId: string;
  questionIds: string[];
  route: Route;
}

type ReportModule = "overview" | "questions" | "learning" | "actions";

type RecommendationRequestState =
  | { status: "loading" }
  | { status: "error"; message: string };

type QuestionView =
  | { kind: "prompt"; promptId: string }
  | { kind: "summary" };

const REPORT_MODULES: ReadonlyArray<{
  id: ReportModule;
  label: string;
}> = [
  { id: "overview", label: "总览" },
  { id: "questions", label: "逐题" },
  { id: "learning", label: "补习计划" },
  { id: "actions", label: "操作" }
];

const QUESTION_STATUS: Record<ReportQuestion["status"], string> = {
  answered: "已答",
  asked: "进行中",
  planned: "未开始",
  skipped: "跳过",
  unanswered: "未作答",
  unasked: "未问"
};

function formatScore(score: number | null): string {
  return score === null ? "暂无分数" : String(score100(score));
}

function formatNavigationScore(score: number | null): string {
  return score === null ? "—" : String(score100(score));
}

function percentWidth(score: number): number {
  return Math.min(100, Math.max(0, score100(score)));
}

function viewKey(view: QuestionView): string {
  return view.kind === "summary" ? "summary" : `prompt:${view.promptId}`;
}

function questionPrompts(question: ReportQuestion): ReportPrompt[] {
  return question.prompts.filter((prompt) => prompt.kind !== "intro");
}

function mainPrompt(question: ReportQuestion): ReportPrompt | null {
  const prompts = questionPrompts(question);
  return (
    prompts.find((prompt) => prompt.kind === "question") ??
    prompts.find((prompt) => prompt.kind !== "follow_up") ??
    prompts[0] ??
    null
  );
}

function defaultQuestionView(question: ReportQuestion): QuestionView {
  if (question.status === "skipped") {
    return { kind: "summary" };
  }
  const prompt = mainPrompt(question);
  return prompt
    ? { kind: "prompt", promptId: prompt.id }
    : { kind: "summary" };
}

function questionViewExists(
  question: ReportQuestion,
  view: QuestionView
): boolean {
  return (
    view.kind === "summary" ||
    questionPrompts(question).some((prompt) => prompt.id === view.promptId)
  );
}

function questionViewOptions(
  question: ReportQuestion
): Array<{
  key: string;
  label: string;
  score: number | null;
  view: QuestionView;
}> {
  const prompts = questionPrompts(question);
  const main = mainPrompt(question);
  const followUps = prompts.filter((prompt) => prompt.kind === "follow_up");
  const options: Array<{
    key: string;
    label: string;
    score: number | null;
    view: QuestionView;
  }> = [];
  if (main) {
    options.push({
      key: viewKey({ kind: "prompt", promptId: main.id }),
      label: "主问题",
      score: main.score ?? null,
      view: { kind: "prompt", promptId: main.id }
    });
  }
  followUps.forEach((prompt, index) => {
    if (prompt.id === main?.id) {
      return;
    }
    options.push({
      key: viewKey({ kind: "prompt", promptId: prompt.id }),
      label: `追问 ${index + 1}`,
      score: prompt.score ?? null,
      view: { kind: "prompt", promptId: prompt.id }
    });
  });
  options.push({
    key: "summary",
    label: "整题总结",
    score: question.score,
    view: { kind: "summary" }
  });
  return options;
}

function promptIsAnswered(prompt: ReportPrompt): boolean {
  return Boolean(prompt.answerId && prompt.answerText);
}

function promptNeedsScore(prompt: ReportPrompt): boolean {
  if (!promptIsAnswered(prompt)) {
    return false;
  }
  return !(typeof prompt.score === "number" && Number.isFinite(prompt.score));
}

function questionNeedsScore(question: ReportQuestion): boolean {
  return (
    question.status === "answered" &&
    questionPrompts(question).some(promptIsAnswered) &&
    questionPrompts(question).some(promptNeedsScore)
  );
}

function mergeReportState(
  incoming: ReportState,
  current: ReportState
): ReportState {
  if (
    incoming.roundId !== current.roundId ||
    incoming.report === null ||
    current.report === null
  ) {
    return incoming;
  }
  const currentQuestions = new Map(
    current.report.questions.map((question) => [question.topicId, question])
  );
  let changed = false;
  const questions = incoming.report.questions.map((question) => {
    const previousQuestion = currentQuestions.get(question.topicId);
    if (!previousQuestion) {
      return question;
    }
    const previousPrompts = new Map(
      previousQuestion.prompts.map((prompt) => [prompt.id, prompt])
    );
    let questionChanged = false;
    const prompts = question.prompts.map((prompt) => {
      const previousPrompt = previousPrompts.get(prompt.id);
      if (!previousPrompt) {
        return prompt;
      }
      const next = { ...prompt };
      let promptChanged = false;
      if (
        previousPrompt.polish !== undefined &&
        (next.polish === undefined ||
          next.polish.revision < previousPrompt.polish.revision)
      ) {
        next.polish = previousPrompt.polish;
        promptChanged = true;
      }
      const adoptedPolish = promptHasPolishAdoption(next);
      const adoptedAnswer = adoptedPolish
        ? promptRecommendedAnswer(next)
        : "";
      if (
        adoptedAnswer !== "" &&
        next.recommendedAnswer !== adoptedAnswer
      ) {
        next.recommendedAnswer = adoptedAnswer;
        promptChanged = true;
      }
      if (
        next.analysis === undefined &&
        previousPrompt.analysis !== undefined
      ) {
        next.analysis = previousPrompt.analysis;
        promptChanged = true;
      }
      if (
        !adoptedPolish &&
        next.recommendedAnswer === undefined &&
        previousPrompt.recommendedAnswer !== undefined
      ) {
        next.recommendedAnswer = previousPrompt.recommendedAnswer;
        promptChanged = true;
      }
      if (
        next.recommendationBasedOnAnalysis === undefined &&
        previousPrompt.recommendationBasedOnAnalysis !== undefined
      ) {
        next.recommendationBasedOnAnalysis =
          previousPrompt.recommendationBasedOnAnalysis;
        promptChanged = true;
      }
      if (promptChanged) {
        questionChanged = true;
      }
      return promptChanged ? next : prompt;
    });
    if (!questionChanged) {
      return question;
    }
    changed = true;
    return {
      ...question,
      prompts
    };
  });
  return changed
    ? {
        ...incoming,
        report: {
          ...incoming.report,
          questions
        }
      }
    : incoming;
}

function formatElapsed(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1_000));
  return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(
    seconds % 60
  ).padStart(2, "0")}`;
}

function routeKey(route: Route): string {
  return `${route.connectionId}\n${route.model}`;
}

function readStoredSelection(roundId: string): string[] {
  try {
    const raw = window.localStorage.getItem(`interviewall:retest:${roundId}`);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function pendingRetestStorageKey(roundId: string): string {
  return `interviewall:retest-pending:${roundId}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function readPendingRetest(
  roundId: string
): PendingMutation<RetestMutationPayload> | null {
  try {
    const raw = window.sessionStorage.getItem(pendingRetestStorageKey(roundId));
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as unknown;
    if (
      !isRecord(parsed) ||
      typeof parsed.requestId !== "string" ||
      parsed.requestId === "" ||
      !isRecord(parsed.payload) ||
      parsed.payload.parentRoundId !== roundId ||
      !Array.isArray(parsed.payload.questionIds) ||
      !parsed.payload.questionIds.every((item) => typeof item === "string") ||
      !isRecord(parsed.payload.route) ||
      typeof parsed.payload.route.connectionId !== "string" ||
      typeof parsed.payload.route.model !== "string"
    ) {
      window.sessionStorage.removeItem(pendingRetestStorageKey(roundId));
      return null;
    }
    const payload: RetestMutationPayload = {
      parentRoundId: roundId,
      questionIds: parsed.payload.questionIds,
      route: {
        connectionId: parsed.payload.route.connectionId,
        model: parsed.payload.route.model
      }
    };
    return ensurePendingMutation(null, payload, () => parsed.requestId as string);
  } catch {
    return null;
  }
}

function writePendingRetest(
  mutation: PendingMutation<RetestMutationPayload>
): void {
  try {
    window.sessionStorage.setItem(
      pendingRetestStorageKey(mutation.payload.parentRoundId),
      JSON.stringify({
        payload: mutation.payload,
        requestId: mutation.requestId
      })
    );
  } catch {
    // Session recovery is best-effort.
  }
}

function clearPendingRetest(roundId: string): void {
  try {
    window.sessionStorage.removeItem(pendingRetestStorageKey(roundId));
  } catch {
    // Session cleanup is best-effort.
  }
}

function evidenceKey(evidence: ReportEvidence): string {
  return `${evidence.answerId}:${evidence.start}:${evidence.end}`;
}

function answerElementId(answerId: string): string {
  return `report-answer-${answerId}`;
}

function promptRecommendedAnswer(
  prompt: ReportPrompt
): string {
  const adoptedVersion = prompt.polish?.adoptedVersion;
  if (typeof adoptedVersion === "number") {
    const adopted = prompt.polish?.versions.find(
      (version) => version.version === adoptedVersion
    );
    if (adopted?.text.trim()) {
      return adopted.text.trim();
    }
  }
  const value = prompt.recommendedAnswer;
  return typeof value === "string" ? value.trim() : "";
}

function promptHasPolishAdoption(prompt: ReportPrompt): boolean {
  return typeof prompt.polish?.adoptedVersion === "number";
}

function promptRecommendationReady(prompt: ReportPrompt): boolean {
  return (
    prompt.recommendationBasedOnAnalysis === true ||
    promptHasPolishAdoption(prompt)
  );
}

function questionReadyForPolish(question: ReportQuestion): boolean {
  const prompts = questionPrompts(question);
  return prompts.length > 0 && prompts.every(promptIsAnswered);
}

function isReportEvidence(value: unknown): value is ReportEvidence {
  return (
    isRecord(value) &&
    typeof value.answerId === "string" &&
    typeof value.start === "number" &&
    typeof value.end === "number" &&
    typeof value.quote === "string"
  );
}

function isReportAnswerAnalysis(
  value: unknown
): value is ReportAnswerAnalysis {
  return (
    isRecord(value) &&
    Array.isArray(value.strengths) &&
    value.strengths.every((item) => typeof item === "string") &&
    Array.isArray(value.gaps) &&
    value.gaps.every((item) => typeof item === "string") &&
    Array.isArray(value.improvements) &&
    value.improvements.every(
      (item) =>
        isRecord(item) &&
        typeof item.text === "string" &&
        (item.evidence === null || isReportEvidence(item.evidence))
    )
  );
}

function uniqueTextItems(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    const text = item.trim();
    if (text === "" || seen.has(text)) {
      continue;
    }
    seen.add(text);
    result.push(text);
  }
  return result;
}

function recommendationRequestKey(roundId: string, topicId: string): string {
  return `${roundId}\n${topicId}`;
}

function polishModeKey(roundId: string, topicId: string): string {
  return `${roundId}\n${topicId}`;
}

function polishWorkspaceKey(
  roundId: string,
  topicId: string,
  promptId: string,
  answerId: string
): string {
  return `${roundId}\n${topicId}\n${promptId}\n${answerId}`;
}

function withPromptBackfill(
  report: InterviewReport,
  topicId: string,
  recommendations: Readonly<Record<string, string>>,
  analyses: Readonly<Record<string, ReportAnswerAnalysis>>
): InterviewReport {
  let changed = false;
  const questions = report.questions.map((question) => {
    if (question.topicId !== topicId) {
      return question;
    }
    let questionChanged = false;
    const prompts = question.prompts.map((prompt) => {
      if (prompt.answerId === null || !prompt.answerText) {
        return prompt;
      }
      const recommendation = recommendations[prompt.answerId]?.trim() ?? "";
      const analysis = analyses[prompt.answerId];
      const needsRecommendation =
        !promptHasPolishAdoption(prompt) &&
        recommendation !== "" &&
        (promptRecommendedAnswer(prompt) !== recommendation ||
          !promptRecommendationReady(prompt));
      const needsAnalysis =
        analysis !== undefined && prompt.analysis === undefined;
      if (!needsRecommendation && !needsAnalysis) {
        return prompt;
      }
      questionChanged = true;
      return {
        ...prompt,
        ...(needsRecommendation
          ? { recommendedAnswer: recommendation, recommendationBasedOnAnalysis: true }
          : {}),
        ...(needsAnalysis ? { analysis } : {})
      };
    });
    if (!questionChanged) {
      return question;
    }
    changed = true;
    return {
      ...question,
      prompts
    };
  });
  return changed ? { ...report, questions } : report;
}

function focusActiveEvidence(answerId: string): void {
  const answer = document.getElementById(answerElementId(answerId));
  const target =
    answer?.querySelector<HTMLElement>(".report-evidence-mark--active") ??
    answer;
  target?.scrollIntoView({
    behavior: "smooth",
    block: "center",
    inline: "nearest"
  });
  target?.focus({ preventScroll: true });
}

function uniqueEvidence(evidence: readonly ReportEvidence[]): ReportEvidence[] {
  const seen = new Set<string>();
  return evidence.filter((item) => {
    const key = evidenceKey(item);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function smoothChartPath(points: ReadonlyArray<{ x: number; y: number }>): string {
  const [first] = points;
  if (!first) {
    return "";
  }
  let path = `M ${first.x.toFixed(1)} ${first.y.toFixed(1)}`;
  for (let index = 1; index < points.length; index += 1) {
    const previous = points[index - 1]!;
    const current = points[index]!;
    const controlX = (previous.x + current.x) / 2;
    path += ` C ${controlX.toFixed(1)} ${previous.y.toFixed(1)}, ${controlX.toFixed(
      1
    )} ${current.y.toFixed(1)}, ${current.x.toFixed(1)} ${current.y.toFixed(1)}`;
  }
  return path;
}

function ReportScoreChart({
  questions
}: {
  questions: readonly ReportQuestion[];
}) {
  const width = 620;
  const height = 190;
  const left = 30;
  const right = 16;
  const top = 16;
  const bottom = 36;
  const chartWidth = width - left - right;
  const chartHeight = height - top - bottom;
  const baseline = top + chartHeight;
  const xFor = (index: number): number =>
    questions.length <= 1
      ? left + chartWidth / 2
      : left + (index / (questions.length - 1)) * chartWidth;
  const yFor = (score: number): number =>
    top +
    ((100 - Math.min(100, Math.max(0, score))) / 100) *
      chartHeight;
  const plotted = questions.map((question, index) => ({
    index,
    question,
    x: xFor(index),
    y: question.score === null ? null : yFor(score100(question.score))
  }));
  const scored = plotted.filter(
    (point): point is typeof point & { y: number } => point.y !== null
  );
  const segments: Array<Array<{ x: number; y: number; index: number }>> = [];
  let currentSegment: Array<{ x: number; y: number; index: number }> = [];
  for (const point of plotted) {
    if (point.y === null) {
      if (currentSegment.length > 0) {
        segments.push(currentSegment);
        currentSegment = [];
      }
      continue;
    }
    currentSegment.push({ index: point.index, x: point.x, y: point.y });
  }
  if (currentSegment.length > 0) {
    segments.push(currentSegment);
  }
  const lastScored = scored[scored.length - 1] ?? null;
  const accessibilityLabel =
    scored.length > 0
      ? `逐题评分：${scored
          .map(
            (point) =>
              `第 ${point.index + 1} 题 ${point.question.title} ${score100(point.question.score!)} / 100`
          )
          .join("，")}`
      : "逐题评分：暂无可绘制的分数";

  return (
    <figure className="report-score-chart">
      <figcaption>
        <span>逐题评分走势</span>
        <small>百分制（0–100），未评分题目留空</small>
      </figcaption>
      {scored.length > 0 ? (
        <svg
          aria-label={accessibilityLabel}
          className="report-score-chart__canvas"
          role="img"
          viewBox={`0 0 ${width} ${height}`}
        >
          <defs>
            <linearGradient
              id="report-score-area-gradient"
              x1="0"
              x2="0"
              y1="0"
              y2="1"
            >
              <stop offset="0" stopColor="#3775ff" stopOpacity="0.2" />
              <stop offset="1" stopColor="#3775ff" stopOpacity="0.015" />
            </linearGradient>
          </defs>
          {[100, 80, 60, 40, 20, 0].map((value) => {
            const y = yFor(value);
            return (
              <g key={value}>
                <line
                  className="report-score-chart__grid"
                  x1={left}
                  x2={width - right}
                  y1={y}
                  y2={y}
                />
                <text
                  className="report-score-chart__axis"
                  textAnchor="end"
                  x={left - 9}
                  y={y + 4}
                >
                  {value}
                </text>
              </g>
            );
          })}
          {segments.map((segment) => {
            const path = smoothChartPath(segment);
            const first = segment[0]!;
            const last = segment[segment.length - 1]!;
            return segment.length >= 2 ? (
              <g key={`segment-${first.index}`}>
                <path
                  className="report-score-chart__area"
                  d={`${path} L ${last.x.toFixed(1)} ${baseline} L ${first.x.toFixed(
                    1
                  )} ${baseline} Z`}
                />
                <path className="report-score-chart__line" d={path} />
              </g>
            ) : null;
          })}
          {scored.map((point) => {
            const isLast = point.index === lastScored?.index;
            return (
              <g key={point.question.topicId}>
                <title>
                  第 {point.index + 1} 题 · {point.question.title} ·{" "}
                  {score100(point.question.score!)} / 100
                </title>
                {isLast ? (
                  <circle
                    className="report-score-chart__halo"
                    cx={point.x}
                    cy={point.y}
                    r="10"
                  />
                ) : null}
                <circle
                  className={
                    isLast
                      ? "report-score-chart__point report-score-chart__point--last"
                      : "report-score-chart__point"
                  }
                  cx={point.x}
                  cy={point.y}
                  r="4.2"
                />
              </g>
            );
          })}
          {plotted.map((point) => (
            <text
              className="report-score-chart__axis"
              key={`label-${point.question.topicId}`}
              textAnchor="middle"
              x={point.x}
              y={height - 12}
            >
              第{point.index + 1}题
            </text>
          ))}
        </svg>
      ) : (
        <div className="report-score-chart__empty">
          暂无可绘制的逐题评分。
        </div>
      )}
    </figure>
  );
}

function reportSummaryText(report: InterviewReport): string {
  const { averageScore, coverage, dimensions } = report.summary;
  const coverageText =
    coverage.plannedTopics === null
      ? `已记录 ${coverage.scoredQuestions} 道有效题`
      : `覆盖 ${coverage.scoredQuestions} / ${coverage.plannedTopics} 道计划题`;
  if (averageScore === null) {
    return `本轮暂无已评分主问题，${coverageText}。可先查看逐题记录，并把待补内容加入后续练习。`;
  }
  const ranked = [...dimensions].sort(
    (left, right) => right.averageScore - left.averageScore
  );
  if (ranked.length < 2 || ranked[0]?.averageScore === ranked.at(-1)?.averageScore) {
    return `本轮${coverageText}。可继续查看逐题证据与提升计划，安排下一轮练习。`;
  }
  const strongest = ranked[0]!;
  const focus = ranked[ranked.length - 1]!;
  return `本轮${coverageText}。${strongest.label}表现相对突出，${focus.label}可优先结合逐题证据与提升计划继续加强。`;
}

function EvidenceLinks({
  activeKey,
  evidence,
  label,
  onActivate
}: {
  activeKey: string;
  evidence: readonly ReportEvidence[];
  label: string;
  onActivate: (evidence: ReportEvidence) => void;
}) {
  const items = uniqueEvidence(evidence);
  if (items.length === 0) {
    return null;
  }
  return (
    <div
      className="report-evidence-links"
      aria-label={label}
      role="group"
    >
      <span>证据</span>
      <div>
        {items.map((item) => {
          const key = evidenceKey(item);
          return (
            <button
              aria-label={`查看证据 ${item.quote}`}
              aria-pressed={activeKey === key}
              className="report-evidence-link"
              key={key}
              type="button"
              onClick={() => onActivate(item)}
            >
              “{item.quote}”
            </button>
          );
        })}
      </div>
    </div>
  );
}

function EvidenceText({
  answerId,
  activeKey,
  evidence,
  highlightEvidence = null,
  onActivate,
  text
}: {
  answerId: string;
  activeKey: string;
  evidence: readonly ReportEvidence[];
  highlightEvidence?: ReportEvidence | null;
  onActivate: (evidence: ReportEvidence) => void;
  text: string;
}) {
  const spans = uniqueEvidence(
    evidence.filter((item) => item.answerId === answerId)
  ).sort((left, right) => left.start - right.start || left.end - right.end);
  const highlightedSpans = uniqueEvidence(
    highlightEvidence?.answerId === answerId ? [highlightEvidence] : []
  );
  const allSpans = uniqueEvidence([...spans, ...highlightedSpans]);
  if (allSpans.length === 0) {
    return <>{text}</>;
  }

  const boundaries = new Set<number>([0, text.length]);
  for (const span of allSpans) {
    boundaries.add(span.start);
    boundaries.add(span.end);
  }
  const ordered = [...boundaries].sort((left, right) => left - right);
  const pieces = ordered.slice(0, -1).map((start, index) => {
    const end = ordered[index + 1]!;
    const keys = spans
      .filter((span) => span.start < end && span.end > start)
      .map(evidenceKey);
    const highlighted = highlightedSpans.some(
      (span) => span.start < end && span.end > start
    );
    return {
      active: keys.includes(activeKey) || highlighted,
      end,
      highlighted,
      keys,
      start,
      text: text.slice(start, end)
    };
  });

  return (
    <>
      {pieces.map((piece) => {
        if (piece.keys.length === 0 && !piece.highlighted) {
          return (
            <Fragment key={`${piece.start}:${piece.end}`}>
              {piece.text}
            </Fragment>
          );
        }
        if (piece.keys.length === 0) {
          return (
            <mark
              className="report-evidence-mark--active report-answer-highlight"
              data-evidence-active="true"
              key={`${piece.start}:${piece.end}`}
            >
              {piece.text}
            </mark>
          );
        }
        const activate = (): void =>
          onActivate(
            spans.find((span) => evidenceKey(span) === piece.keys[0])!
          );
        return (
          <mark
            aria-label={`查看证据 ${piece.keys
              .map(
                (key) =>
                  spans.find((span) => evidenceKey(span) === key)?.quote ?? ""
              )
              .join("、")}`}
            className={
              [
                piece.active ? "report-evidence-mark--active" : "",
                piece.highlighted ? "report-answer-highlight" : ""
              ]
                .filter(Boolean)
                .join(" ") || undefined
            }
            data-evidence-active={piece.active ? "true" : undefined}
            data-answer-highlight={piece.highlighted ? "true" : undefined}
            data-evidence-keys={piece.keys.join(" ")}
            key={`${piece.start}:${piece.end}`}
            role="button"
            tabIndex={0}
            onClick={activate}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                activate();
              }
            }}
          >
            {piece.text}
          </mark>
        );
      })}
    </>
  );
}

export function QuestionReport({
  actionsDisabled = false,
  activeView,
  answers = [],
  onBackfillScores,
  onGenerateRecommendations,
  onSelectView,
  question,
  recommendationRequest,
  scoreError,
  scoring = false,
  scoringDisabled = false
}: {
  actionsDisabled?: boolean;
  activeView?: QuestionView;
  answers?: readonly RoundDetail["answers"][number][];
  onBackfillScores?: () => void;
  onGenerateRecommendations?: () => void;
  onSelectView?: (view: QuestionView) => void;
  question: ReportQuestion;
  recommendationRequest?: RecommendationRequestState;
  scoreError?: string;
  scoring?: boolean;
  scoringDisabled?: boolean;
}) {
  const [activeKey, setActiveKey] = useState("");
  const [evidenceActivation, setEvidenceActivation] = useState<{
    answerId: string;
    sequence: number;
  } | null>(null);
  const [improvementHighlight, setImprovementHighlight] =
    useState<ReportEvidence | null>(null);
  const activationSequence = useRef(0);
  const prompts = questionPrompts(question);
  const resolvedView =
    activeView !== undefined && questionViewExists(question, activeView)
      ? activeView
      : defaultQuestionView(question);
  const selectedPrompt =
    resolvedView.kind === "prompt"
      ? prompts.find((prompt) => prompt.id === resolvedView.promptId) ?? null
      : null;
  const rawAnsweredPrompts = prompts.filter(promptIsAnswered);
  const hasPromptRecommendation = rawAnsweredPrompts.some(
    (prompt) => promptRecommendedAnswer(prompt) !== ""
  );
  const missingPromptDetails = rawAnsweredPrompts.some(
    (prompt) =>
      !promptRecommendationReady(prompt) ||
      promptRecommendedAnswer(prompt) === "" ||
      prompt.analysis === undefined
  );
  const legacyReferenceAnswer = !hasPromptRecommendation
    ? question.referenceAnswer?.trim() ?? ""
    : "";
  const needsScore = questionNeedsScore(question);
  const summaryMode = resolvedView.kind === "summary";
  const headerScore = summaryMode
    ? question.score
    : selectedPrompt?.score ?? null;
  const selectedDimensions = selectedPrompt?.dimensions ?? [];
  // Legacy reports may only have evidence on the topic's scoring dimensions.
  const transcriptEvidence = (selectedDimensions.length ? selectedDimensions : question.dimensions)
    .flatMap(dimension => dimension.evidence)
    .filter(evidence => evidence.answerId === selectedPrompt?.answerId);

  useEffect(() => {
    if (evidenceActivation) {
      focusActiveEvidence(evidenceActivation.answerId);
    }
  }, [evidenceActivation]);

  function activateEvidence(evidence: ReportEvidence): void {
    setActiveKey(evidenceKey(evidence));
    setImprovementHighlight(null);
    setEvidenceActivation({
      answerId: evidence.answerId,
      sequence: ++activationSequence.current
    });
  }

  function activateDimensionEvidence(evidence: ReportEvidence): void {
    if (summaryMode && onSelectView) {
      const targetPrompt = prompts.find(
        (prompt) => prompt.answerId === evidence.answerId
      );
      if (targetPrompt) {
        setActiveKey(evidenceKey(evidence));
        setImprovementHighlight(null);
        setEvidenceActivation({
          answerId: evidence.answerId,
          sequence: ++activationSequence.current
        });
        onSelectView({ kind: "prompt", promptId: targetPrompt.id });
        return;
      }
    }
    activateEvidence(evidence);
  }

  function activateImprovement(evidence: ReportEvidence): void {
    setActiveKey("");
    setImprovementHighlight(evidence);
    setEvidenceActivation({
      answerId: evidence.answerId,
      sequence: ++activationSequence.current
    });
  }

  function renderDimensions(
    dimensions: readonly ReportDimensionScore[]
  ) {
    if (dimensions.length === 0) {
      return null;
    }
    return (
      <dl className="report-question-dimensions">
        {dimensions.map((dimension) => (
          <div
            className={
              dimension.score < 4
                ? "report-question-dimension report-question-dimension--warn"
                : "report-question-dimension"
            }
            key={dimension.id}
          >
            <dt>{dimension.label}</dt>
            <dd>
              <strong>{score100(dimension.score)}</strong>
              <small>/ 100</small>
            </dd>
            <span
              aria-hidden="true"
              className="report-question-dimension__track"
            >
              <i style={{ width: `${percentWidth(dimension.score)}%` }} />
            </span>
            <p>{dimension.reason}</p>
            <EvidenceLinks
              activeKey={activeKey}
              evidence={dimension.evidence}
              label={`${dimension.label}证据`}
              onActivate={activateDimensionEvidence}
            />
          </div>
        ))}
      </dl>
    );
  }

  return (
    <article
      className="report-question"
      aria-label={question.title}
      data-topic-id={question.topicId}
      tabIndex={-1}
    >
      <header className="report-question-heading">
        <div className="report-question-heading__main">
          <span
            className={`report-question-status report-question-status--${question.status}`}
          >
            {QUESTION_STATUS[question.status]}
          </span>
          <h4>{question.title}</h4>
          <p>{question.objective}</p>
        </div>
        <div className="report-question-score">
          <span>{summaryMode ? "整题得分" : "本次回答得分"}</span>
          <strong>{formatScore(headerScore)}</strong>
          {headerScore === null ? null : <small>/ 100</small>}
          {needsScore && onBackfillScores ? (
            <button
              className="report-score-backfill"
              disabled={scoring || scoringDisabled}
              type="button"
              onClick={onBackfillScores}
            >
              {scoring ? "正在补评分…" : "补评分"}
            </button>
          ) : null}
        </div>
      </header>

      {scoreError ? (
        <p className="report-score-error" role="alert">
          {scoreError}
        </p>
      ) : null}

      {summaryMode ? (
        <div className="report-question-summary">
          {renderDimensions(question.dimensions)}
          <section className="report-question-feedback report-question-feedback--summary">
            <h5>整题建议</h5>
            <div className="report-question-feedback__body">
              {question.strengths.length > 0 ? (
                <section className="report-question-feedback__block report-question-feedback__block--strengths">
                  <h6>整题亮点</h6>
                  <ul>
                    {question.strengths.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </section>
              ) : null}
              {question.improvements.length > 0 ? (
                <section className="report-question-feedback__block report-question-feedback__block--improvements">
                  <h6>整题改进点</h6>
                  <ul>
                    {question.improvements.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </section>
              ) : null}
              {question.gaps.length > 0 ? (
                <section className="report-question-feedback__block report-question-feedback__block--gaps">
                  <h6>整题待补内容</h6>
                  <ul>
                    {question.gaps.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </section>
              ) : question.status === "skipped" ? (
                <section className="report-question-feedback__block report-question-feedback__block--gaps">
                  <h6>整题待补内容</h6>
                  <p>本题已跳过，暂无补充项。</p>
                </section>
              ) : null}
              {question.notes.length > 0 ? (
                <section className="report-question-feedback__block">
                  <h6>整题补充建议</h6>
                  <p>{question.notes.join(" ")}</p>
                </section>
              ) : null}
              {question.strengths.length === 0 &&
              question.improvements.length === 0 &&
              question.gaps.length === 0 &&
              question.notes.length === 0 &&
              question.status !== "skipped" ? (
                <p className="report-side-empty">本题暂无整题建议。</p>
              ) : null}
            </div>
          </section>
          {legacyReferenceAnswer ? (
            <section className="report-reference">
              <h5>参考答法</h5>
              <p>{legacyReferenceAnswer}</p>
            </section>
          ) : null}
        </div>
      ) : selectedPrompt ? (
        <div className="report-selected-answer">
          <div className="report-transcript">
            <div className="report-transcript-item">
              <div className="report-prompt-line">
                <span>
                  {selectedPrompt.kind === "follow_up" ? "追问" : "主问题"}
                </span>
                <div>
                  <p>{selectedPrompt.text}</p>
                  {selectedPrompt.elapsedMs !== null ? (
                    <time
                      className="report-prompt-time"
                      dateTime={`PT${Math.floor(
                        selectedPrompt.elapsedMs / 1_000
                      )}S`}
                    >
                      作答用时 {formatElapsed(selectedPrompt.elapsedMs)}
                    </time>
                  ) : null}
                  {(() => {
                    const answer =
                      answers.find(
                        (item) => item.id === selectedPrompt.answerId
                      ) ??
                      answers.find(
                        (item) => item.promptId === selectedPrompt.id
                      );
                    if (answer?.inputMode !== "text") {
                      return null;
                    }
                    const estimateText = speechEstimateText(
                      selectedPrompt.answerText ?? answer.text
                    );
                    return estimateText ? (
                      <span className="report-prompt-time">{estimateText}</span>
                    ) : null;
                  })()}
                </div>
              </div>
              {selectedPrompt.answerText && selectedPrompt.answerId ? (
                <div className="report-answer-line">
                  <span>原始回答</span>
                  <p
                    className="report-answer-text"
                    id={answerElementId(selectedPrompt.answerId)}
                    tabIndex={-1}
                  >
                    <EvidenceText
                      answerId={selectedPrompt.answerId}
                      activeKey={activeKey}
                      evidence={transcriptEvidence}
                      highlightEvidence={
                        improvementHighlight?.answerId ===
                        selectedPrompt.answerId
                          ? improvementHighlight
                          : null
                      }
                      onActivate={activateEvidence}
                      text={selectedPrompt.answerText}
                    />
                  </p>
                </div>
              ) : (
                <p className="report-side-empty">本次未作答。</p>
              )}
            </div>
          </div>

          {renderDimensions(selectedDimensions)}

          {selectedPrompt.analysis ? (
            <div className="report-answer-analysis">
              <span>回答分析</span>
              <div className="report-answer-analysis__body">
                {selectedPrompt.analysis.strengths.length > 0 ? (
                  <section>
                    <h6>亮点</h6>
                    <ul>
                      {selectedPrompt.analysis.strengths.map((item, index) => (
                        <li key={`${index}:${item}`}>{item}</li>
                      ))}
                    </ul>
                  </section>
                ) : null}
                {selectedPrompt.analysis.improvements.length > 0 ? (
                  <section>
                    <h6>改进点</h6>
                    <ul className="report-analysis-improvements">
                      {selectedPrompt.analysis.improvements.map(
                        (item, index) => {
                          const evidence =
                            item.evidence?.answerId ===
                            selectedPrompt.answerId
                              ? item.evidence
                              : null;
                          if (evidence === null) {
                            return (
                              <li key={`${index}:${item.text}`}>
                                <span>{item.text}</span>
                              </li>
                            );
                          }
                          const active =
                            improvementHighlight !== null &&
                            evidenceKey(improvementHighlight) ===
                              evidenceKey(evidence);
                          return (
                            <li key={`${index}:${item.text}`}>
                              <button
                                aria-pressed={active}
                                className="report-analysis-improvement"
                                type="button"
                                onClick={() => activateImprovement(evidence)}
                              >
                                {item.text}
                              </button>
                            </li>
                          );
                        }
                      )}
                    </ul>
                  </section>
                ) : null}
                {selectedPrompt.analysis.gaps.length > 0 ? (
                  <section>
                    <h6>待补内容</h6>
                    <ul>
                      {selectedPrompt.analysis.gaps.map((item, index) => (
                        <li key={`${index}:${item}`}>{item}</li>
                      ))}
                    </ul>
                  </section>
                ) : null}
              </div>
            </div>
          ) : null}

          {promptRecommendedAnswer(selectedPrompt) ? (
            <div className="report-recommendation-line">
              <span>推荐回答</span>
              <p>{promptRecommendedAnswer(selectedPrompt)}</p>
            </div>
          ) : null}
        </div>
      ) : (
        <p className="report-empty-module">本题暂无可展示的作答。</p>
      )}

      {onGenerateRecommendations && missingPromptDetails ? (
        <div className="report-recommendation-action">
          {recommendationRequest?.status === "error" ? (
            <p className="report-recommendation-error" role="alert">
              {recommendationRequest.message}
            </p>
          ) : null}
          <button
            aria-busy={recommendationRequest?.status === "loading"}
            className="report-recommendation-button"
            disabled={
              actionsDisabled || recommendationRequest?.status === "loading"
            }
            type="button"
            onClick={onGenerateRecommendations}
          >
            <Sparkles aria-hidden="true" size={15} />
            {recommendationRequest?.status === "loading"
              ? "正在生成分析与推荐回答…"
              : recommendationRequest?.status === "error"
                ? "重试生成逐条分析"
                : rawAnsweredPrompts.every((prompt) => prompt.analysis)
                  ? "根据分析更新推荐回答"
                  : "生成逐条分析"}
          </button>
        </div>
      ) : null}
    </article>
  );
}

export function ReportPanel({
  focusTopicId,
  openActions,
  round,
  onOpenRound,
  onOpenSettings,
  onStartNextRound
}: ReportPanelProps) {
  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "error"; message: string }
    | { status: "loaded"; value: ReportState }
  >({ status: "loading" });
  const [settings, setSettings] = useState<ProviderSettings | null>(null);
  const [route, setRoute] = useState<Route | null>(null);
  const [initialPendingRetest] = useState<
    PendingMutation<RetestMutationPayload> | null
  >(() => readPendingRetest(round.id));
  const [selectedTopics, setSelectedTopics] = useState<string[]>(() =>
    initialPendingRetest
      ? initialPendingRetest.payload.questionIds
      : readStoredSelection(round.id)
  );
  const [busy, setBusy] = useState("");
  const [actionError, setActionError] = useState("");
  const [recommendationRequests, setRecommendationRequests] = useState<
    Record<string, RecommendationRequestState>
  >({});
  const recommendationInFlight = useRef(new Set<string>());
  const [polishModes, setPolishModes] = useState<Record<string, boolean>>({});
  const [polishWorkspaces, setPolishWorkspaces] = useState<
    Record<string, AnswerPolishWorkspace>
  >({});
  const [introActiveKey, setIntroActiveKey] = useState("");
  const [introActivation, setIntroActivation] = useState<{
    answerId: string;
    sequence: number;
  } | null>(null);
  const introActivationSequence = useRef(0);
  const [pendingRetest, setPendingRetest] = useState<
    PendingMutation<RetestMutationPayload> | null
  >(initialPendingRetest);
  const [optimizationOpen, setOptimizationOpen] = useState(false);
  const [introExpanded, setIntroExpanded] = useState(false);
  const [activeModule, setActiveModule] = useState<ReportModule>(() =>
    openActions ? "actions" : focusTopicId === undefined ? "overview" : "questions"
  );
  const [activeTopicId, setActiveTopicId] = useState(focusTopicId ?? "");
  const [activeView, setActiveView] = useState<QuestionView | null>(null);
  const [scoringTopicId, setScoringTopicId] = useState<string | null>(null);
  const [scoreErrors, setScoreErrors] = useState<Record<string, string>>({});
  const scoringRequest = useRef<{
    controller: AbortController;
    roundId: string;
    topicId: string;
  } | null>(null);
  const handledFocus = useRef("");
  const [pendingQuestionFocus, setPendingQuestionFocus] = useState(
    focusTopicId ?? ""
  );
  const moduleTabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const questionTabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const panelRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    handledFocus.current = "";
    setActiveView(null);
    setScoringTopicId(null);
    setScoreErrors({});
    return () => {
      const request = scoringRequest.current;
      if (request?.roundId === round.id) {
        scoringRequest.current = null;
        request.controller.abort();
      }
    };
  }, [round.id]);

  useEffect(() => {
    const controller = new AbortController();
    void readReport(round.id, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) {
          setState({ status: "loaded", value });
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setState({
            status: "error",
            message:
              error instanceof Error ? error.message : "无法读取本轮报告。"
          });
        }
      });
    void readSettings()
      .then((value) => {
        if (controller.signal.aborted) {
          return;
        }
        setSettings(value);
        const pending = readPendingRetest(round.id);
        if (pending) {
          setPendingRetest(pending);
          setSelectedTopics(pending.payload.questionIds);
          setRoute(pending.payload.route);
          return;
        }
        const initial =
          value.defaultRoute ??
          value.connections.flatMap((connection) =>
            connection.models.map((model) => ({
              connectionId: connection.id,
              model
            }))
          )[0] ??
          null;
        setRoute(initial);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [round.id]);

  const pollingStatus =
    state.status === "loaded" ? state.value.status : null;
  const loadedReport =
    state.status === "loaded" ? state.value.report : null;

  useEffect(() => {
    if (
      pollingStatus !== "pending" &&
      pollingStatus !== "generating"
    ) {
      return;
    }
    const controller = new AbortController();
    let disposed = false;
    let timer: number | null = null;

    const schedule = (): void => {
      timer = window.setTimeout(() => {
        void poll();
      }, 900);
    };

    const poll = async (): Promise<void> => {
      let keepPolling = true;
      try {
        const value = await readReport(round.id, controller.signal);
        if (disposed) {
          return;
        }
        setState({ status: "loaded", value });
        keepPolling =
          value.status === "pending" || value.status === "generating";
      } catch {
        if (disposed || controller.signal.aborted) {
          return;
        }
      }
      if (keepPolling && !disposed) {
        schedule();
      }
    };

    schedule();
    return () => {
      disposed = true;
      controller.abort();
      if (timer !== null) {
        window.clearTimeout(timer);
      }
    };
  }, [pollingStatus, round.id]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        `interviewall:retest:${round.id}`,
        JSON.stringify(selectedTopics)
      );
    } catch {
      // Selection persistence is best-effort.
    }
  }, [round.id, selectedTopics]);

  useEffect(() => {
    const pending = readPendingRetest(round.id);
    setPendingRetest(pending);
    setSelectedTopics(
      pending?.payload.questionIds ?? readStoredSelection(round.id)
    );
    if (pending) {
      setRoute(pending.payload.route);
    }
  }, [round.id]);

  useEffect(() => {
    if (introActivation) {
      focusActiveEvidence(introActivation.answerId);
    }
  }, [introActivation]);

  useEffect(() => {
    if (loadedReport === null) {
      return;
    }
    const focusKey = `${round.id}\n${focusTopicId ?? ""}`;
    if (
      focusTopicId !== undefined &&
      focusTopicId !== "" &&
      handledFocus.current !== focusKey
    ) {
      const focusedQuestion = loadedReport.questions.find(
        (question) => question.topicId === focusTopicId
      );
      if (focusedQuestion) {
        handledFocus.current = focusKey;
        setActiveModule("questions");
        setActiveTopicId(focusedQuestion.topicId);
        setActiveView(defaultQuestionView(focusedQuestion));
        setPendingQuestionFocus(focusedQuestion.topicId);
        return;
      }
    }
    const fallbackTopicId = loadedReport.questions[0]?.topicId ?? "";
    setActiveTopicId((current) =>
      loadedReport.questions.some((question) => question.topicId === current)
        ? current
        : fallbackTopicId
    );
  }, [focusTopicId, loadedReport, round.id]);

  useEffect(() => {
    const question = loadedReport?.questions.find(
      (item) => item.topicId === activeTopicId
    );
    if (!question) {
      return;
    }
    setActiveView((current) =>
      current !== null && questionViewExists(question, current)
        ? current
        : defaultQuestionView(question)
    );
  }, [activeTopicId, loadedReport]);

  useEffect(() => {
    if (
      pendingQuestionFocus === "" ||
      activeModule !== "questions" ||
      activeTopicId !== pendingQuestionFocus ||
      panelRef.current === null
    ) {
      return;
    }
    const target = Array.from(
      panelRef.current.querySelectorAll<HTMLElement>("[data-topic-id]")
    ).find((element) => element.dataset.topicId === pendingQuestionFocus);
    if (target) {
      target.scrollIntoView({
        behavior: "smooth",
        block: "start",
        inline: "nearest"
      });
      target.focus({ preventScroll: true });
      setPendingQuestionFocus("");
    }
  }, [
    activeModule,
    activeTopicId,
    loadedReport,
    pendingQuestionFocus
  ]);

  const routeOptions = useMemo(
    () =>
      settings?.connections.flatMap((connection) =>
        connection.models.map((model) => ({
          connection,
          model
        }))
      ) ?? [],
    [settings]
  );

  async function retry(): Promise<void> {
    setBusy("retry");
    setActionError("");
    try {
      const value = await generateReport(round.id, {
        requestId: `retry-report-${crypto.randomUUID()}`
      });
      setState({ status: "loaded", value });
    } catch (error) {
      setActionError(
        error instanceof Error ? error.message : "报告重试失败。"
      );
    } finally {
      setBusy("");
    }
  }

  async function beginRetest(): Promise<void> {
    if (
      pendingRetest === null &&
      (selectedTopics.length === 0 || route === null)
    ) {
      return;
    }
    setBusy("retest");
    setActionError("");
    const mutation =
      pendingRetest ??
      ensurePendingMutation(
        null,
        {
          parentRoundId: round.id,
          questionIds: [...selectedTopics].sort(),
          route: route!
        },
        () => `retest-${crypto.randomUUID()}`
      );
    setPendingRetest(mutation);
    writePendingRetest(mutation);
    try {
      const child = await startRetest(mutation.payload.parentRoundId, {
        questionIds: mutation.payload.questionIds,
        requestId: mutation.requestId,
        route: mutation.payload.route
      });
      clearPendingRetest(round.id);
      setPendingRetest(null);
      onOpenRound(child.id);
    } catch (error) {
      if (!isAmbiguousMutationFailure(error)) {
        clearPendingRetest(round.id);
        setPendingRetest(null);
      }
      setActionError(
        error instanceof Error ? error.message : "无法开始重练。"
      );
    } finally {
      setBusy("");
    }
  }

  function abandonPendingRetest(): void {
    clearPendingRetest(round.id);
    setPendingRetest(null);
    setActionError("");
  }

  async function fillReportScores(topicId: string): Promise<void> {
    if (
      scoringRequest.current !== null ||
      recommendationInFlight.current.size > 0
    ) {
      return;
    }
    const roundId = round.id;
    const controller = new AbortController();
    const request = { controller, roundId, topicId };
    scoringRequest.current = request;
    setScoringTopicId(topicId);
    setScoreErrors((current) => {
      if (!(topicId in current)) {
        return current;
      }
      const next = { ...current };
      delete next[topicId];
      return next;
    });
    try {
      const value = await backfillReportScores(
        roundId,
        { topicId },
        controller.signal
      );
      if (scoringRequest.current !== request) {
        return;
      }
      setState((current) => {
        if (
          current.status !== "loaded" ||
          current.value.roundId !== roundId
        ) {
          return current;
        }
        return {
          status: "loaded",
          value: mergeReportState(value, current.value)
        };
      });
      setScoreErrors((current) => {
        if (!(topicId in current)) {
          return current;
        }
        const next = { ...current };
        delete next[topicId];
        return next;
      });
    } catch (error) {
      if (scoringRequest.current !== request) {
        return;
      }
      if (error instanceof DOMException && error.name === "AbortError") {
        return;
      }
      setScoreErrors((current) => ({
        ...current,
        [topicId]:
          error instanceof Error && error.message !== ""
            ? error.message
            : "补评分失败，请重试。"
      }));
    } finally {
      if (scoringRequest.current === request) {
        scoringRequest.current = null;
        setScoringTopicId(null);
      }
    }
  }

  async function generateQuestionRecommendations(
    topicId: string
  ): Promise<void> {
    const roundId = round.id;
    const requestKey = recommendationRequestKey(roundId, topicId);
    if (
      recommendationInFlight.current.has(requestKey) ||
      scoringRequest.current !== null
    ) {
      return;
    }
    const question = loadedReport?.questions.find(
      (item) => item.topicId === topicId
    );
    const answerIds = new Set(
      question?.prompts.flatMap((prompt) =>
        prompt.answerId === null || !prompt.answerText
          ? []
          : [prompt.answerId]
      ) ?? []
    );
    if (answerIds.size === 0) {
      return;
    }

    recommendationInFlight.current.add(requestKey);
    setRecommendationRequests((current) => ({
      ...current,
      [requestKey]: { status: "loading" }
    }));
    try {
      const response = await generateReportRecommendations(roundId, {
        topicId
      });
      const rawRecommendations = response?.recommendations;
      const rawAnalyses = response?.analyses;
      if (
        !isRecord(rawRecommendations) ||
        Array.isArray(rawRecommendations) ||
        !isRecord(rawAnalyses) ||
        Array.isArray(rawAnalyses)
      ) {
        throw new Error("逐条分析响应格式无效，请重试。");
      }
      const matchedRecommendations: Record<string, string> = {};
      for (const [answerId, value] of Object.entries(rawRecommendations)) {
        if (
          answerIds.has(answerId) &&
          typeof value === "string" &&
          value.trim() !== ""
        ) {
          matchedRecommendations[answerId] = value.trim();
        }
      }
      const matchedAnalyses: Record<string, ReportAnswerAnalysis> = {};
      for (const [answerId, value] of Object.entries(rawAnalyses)) {
        if (answerIds.has(answerId) && isReportAnswerAnalysis(value)) {
          matchedAnalyses[answerId] = value;
        }
      }
      const incomplete = question?.prompts.some((prompt) => {
        if (!prompt.answerId || !prompt.answerText) {
          return false;
        }
        const recommendation =
          matchedRecommendations[prompt.answerId]?.trim() ||
          "";
        const analysis = prompt.analysis ?? matchedAnalyses[prompt.answerId];
        return recommendation === "" || analysis === undefined;
      });
      if (incomplete !== false) {
        throw new Error("逐条分析结果不完整，请重试。");
      }

      setState((current) => {
        if (
          current.status !== "loaded" ||
          current.value.roundId !== roundId ||
          current.value.report === null
        ) {
          return current;
        }
        const nextReport = withPromptBackfill(
          current.value.report,
          topicId,
          matchedRecommendations,
          matchedAnalyses
        );
        return nextReport === current.value.report
          ? current
          : {
              ...current,
              value: {
                ...current.value,
                report: nextReport
              }
            };
      });
      setRecommendationRequests((current) => {
        if (!(requestKey in current)) {
          return current;
        }
        const next = { ...current };
        delete next[requestKey];
        return next;
      });
    } catch (error) {
      setRecommendationRequests((current) => ({
        ...current,
        [requestKey]: {
          status: "error",
          message:
            error instanceof Error && error.message !== ""
              ? error.message
              : "逐条分析生成失败，请重试。"
        }
      }));
    } finally {
      recommendationInFlight.current.delete(requestKey);
    }
  }

  if (state.status === "loading") {
    return (
      <section className="report-panel">
        <p className="loading-note" role="status">正在读取本轮复盘…</p>
      </section>
    );
  }
  if (state.status === "error") {
    return (
      <section className="report-panel">
        <h3>本轮复盘</h3>
        <p className="notice notice--error" role="alert">{state.message}</p>
      </section>
    );
  }

  const current = state.value;
  const report: InterviewReport | null = current.report;
  const heading =
    round.roundKind === "retest"
      ? `第 ${round.formalNumber} 轮重练 · ${round.resumeVersion.versionNumber} 版简历`
      : `第 ${round.formalNumber} 轮 · ${round.resumeVersion.versionNumber} 版简历`;
  const interviewRoutes = [
    round.routeHistory[0]?.fromRoute ?? round.route,
    ...round.routeHistory.map((change) => change.toRoute)
  ];

  function routeLabel(value: Route): string {
    const connection = settings?.connections.find(
      (item) => item.id === value.connectionId
    );
    return connection ? `${connection.name} · ${value.model}` : value.model;
  }

  function activateIntroEvidence(evidence: ReportEvidence): void {
    const key = evidenceKey(evidence);
    setIntroActiveKey(key);
    setIntroActivation({
      answerId: evidence.answerId,
      sequence: ++introActivationSequence.current
    });
  }

  const introAnswer = round.answers.find(answer => answer.id === report?.introduction.answerId);
  const introEstimate = introAnswer?.inputMode === "text" ? speechEstimateText(introAnswer.text) : null;
  const activeQuestion =
    report?.questions.find(
      (question) => question.topicId === activeTopicId
    ) ??
    report?.questions[0] ??
    null;
  const effectiveActiveView =
    activeQuestion === null
      ? ({ kind: "summary" } satisfies QuestionView)
      : activeView !== null && questionViewExists(activeQuestion, activeView)
        ? activeView
        : defaultQuestionView(activeQuestion);
  const activePolishPrompt =
    activeQuestion !== null && questionReadyForPolish(activeQuestion)
      ? effectiveActiveView.kind === "prompt"
        ? questionPrompts(activeQuestion).find(
            (prompt) => prompt.id === effectiveActiveView.promptId
          ) ?? mainPrompt(activeQuestion)
        : mainPrompt(activeQuestion)
      : null;
  const activePolishModeKey = activeQuestion
    ? polishModeKey(round.id, activeQuestion.topicId)
    : "";
  const activePolishAnswerId = activePolishPrompt?.answerId ?? "";
  const activePolishWorkspaceKey =
    activeQuestion !== null &&
    activePolishPrompt !== null &&
    activePolishAnswerId !== ""
      ? polishWorkspaceKey(
          round.id,
          activeQuestion.topicId,
          activePolishPrompt.id,
          activePolishAnswerId
        )
      : "";
  const activePolishDraft = activePolishWorkspaceKey
    ? polishWorkspaces[activePolishWorkspaceKey]
    : undefined;
  const showPolishMode =
    activeQuestion !== null &&
    activePolishPrompt !== null &&
    activePolishAnswerId !== "" &&
    polishModes[activePolishModeKey] === true;
  const recommendationLoading = Object.values(recommendationRequests).some(
    (request) => request.status === "loading"
  );
  const weakDimensions =
    report === null
      ? []
      : [...report.summary.dimensions]
          .filter((dimension) => dimension.averageScore < 4)
          .sort((left, right) => left.averageScore - right.averageScore);
  const analysisGaps =
    report === null
      ? []
      : uniqueTextItems(
          report.questions.flatMap((question) =>
            question.prompts.flatMap((prompt) => prompt.analysis?.gaps ?? [])
          )
        );

  function selectModule(index: number): void {
    const module = REPORT_MODULES[index];
    if (!module) {
      return;
    }
    setActiveModule(module.id);
    moduleTabRefs.current[index]?.focus();
  }

  function handleModuleTabKeyDown(
    event: ReactKeyboardEvent<HTMLButtonElement>,
    index: number
  ): void {
    let nextIndex: number | null = null;
    if (event.key === "ArrowLeft") {
      nextIndex =
        (index - 1 + REPORT_MODULES.length) % REPORT_MODULES.length;
    } else if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % REPORT_MODULES.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = REPORT_MODULES.length - 1;
    }
    if (nextIndex === null) {
      return;
    }
    event.preventDefault();
    selectModule(nextIndex);
  }

  function selectQuestion(index: number): void {
    const question = report?.questions[index];
    if (!question) {
      return;
    }
    setActiveTopicId(question.topicId);
    setActiveView(defaultQuestionView(question));
    setPendingQuestionFocus("");
    questionTabRefs.current[index]?.focus();
  }

  function handleQuestionTabKeyDown(
    event: ReactKeyboardEvent<HTMLButtonElement>,
    index: number
  ): void {
    if (!report || report.questions.length === 0) {
      return;
    }
    let nextIndex: number | null = null;
    if (event.key === "ArrowLeft") {
      nextIndex =
        (index - 1 + report.questions.length) % report.questions.length;
    } else if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % report.questions.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = report.questions.length - 1;
    }
    if (nextIndex === null) {
      return;
    }
    event.preventDefault();
    selectQuestion(nextIndex);
  }

  function setQuestionPolishMode(
    roundId: string,
    topicId: string,
    enabled: boolean
  ): void {
    const key = polishModeKey(roundId, topicId);
    setPolishModes((current) =>
      current[key] === enabled
        ? current
        : {
            ...current,
            [key]: enabled
          }
    );
  }

  function updateQuestionPolishWorkspace(
    key: string,
    draft: AnswerPolishWorkspace
  ): void {
    setPolishWorkspaces((current) => ({
      ...current,
      [key]: draft
    }));
  }

  function applyPolishResult(
    roundId: string,
    topicId: string,
    promptId: string,
    answerId: string,
    result: PolishResult
  ): void {
    setState((current) => {
      if (
        current.status !== "loaded" ||
        current.value.roundId !== roundId ||
        current.value.report === null
      ) {
        return current;
      }
      let matched = false;
      const questions = current.value.report.questions.map((question) => {
        if (question.topicId !== topicId) {
          return question;
        }
        let questionChanged = false;
        const prompts = question.prompts.map((prompt) => {
          if (prompt.id !== promptId || prompt.answerId !== answerId) {
            return prompt;
          }
          matched = true;
          questionChanged = true;
          const next = {
            ...prompt,
            polish: result.polish
          };
          if (typeof result.recommendedAnswer === "string") {
            next.recommendedAnswer = result.recommendedAnswer;
          } else if (typeof result.polish.adoptedVersion === "number") {
            const adopted = result.polish.versions.find(
              (version) =>
                version.version === result.polish.adoptedVersion
            );
            if (adopted?.text) {
              next.recommendedAnswer = adopted.text;
            }
          }
          return next;
        });
        return questionChanged
          ? {
              ...question,
              prompts
            }
          : question;
      });
      if (!matched) {
        return current;
      }
      return {
        status: "loaded",
        value: {
          ...current.value,
          report: {
            ...current.value.report,
            questions
          }
        }
      };
    });
  }

  return (
    <section
      className="report-panel"
      aria-labelledby="report-title"
      ref={panelRef}
    >
      <header className="report-heading">
        <div className="report-heading__identity">
          <span className="report-heading__mark" aria-hidden="true">
            <Sparkles size={21} strokeWidth={2} />
          </span>
          <div>
            <p className="report-heading__kicker">{heading}</p>
            <h3 id="report-title">本轮复盘</h3>
          </div>
        </div>
        <span
          className={`report-ready-status report-ready-status--${current.status}`}
          role="status"
        >
          {current.status === "pending"
            ? "报告待生成"
            : current.status === "generating"
              ? "正在生成报告"
              : current.status === "failed"
                ? "报告生成失败"
                : "报告已就绪"}
        </span>
      </header>

      {current.status === "pending" || current.status === "generating" ? (
        <div className="report-progress">
          <p>已提交的回答已经保存。报告完成后会在此页自动更新。</p>
        </div>
      ) : null}
      {current.status === "failed" ? (
        <div className="report-failed">
          <div>
            <h4>已提交的回答仍然保留</h4>
            <FailureHint error={current.lastError} />
            <p>可沿用本轮实际评估模型重新生成报告。</p>
          </div>
          <button
            className="button button--primary"
            type="button"
            onClick={() => void retry()}
            disabled={busy !== ""}
          >
            {busy === "retry" ? "正在重试…" : "重试报告"}
          </button>
        </div>
      ) : null}
      {actionError ? (
        <p className="notice notice--error" role="alert">{actionError}</p>
      ) : null}
      {pendingRetest ? (
        <div className="report-pending-retest" role="status">
          <p>上次重练请求可能已提交，再次开始会复用同一请求。</p>
          <button
            className="button button--quiet"
            type="button"
            onClick={abandonPendingRetest}
          >
            放弃待确认重练
          </button>
        </div>
      ) : null}

      {report ? (
        <>
          <div
            className="report-module-tabs"
            role="tablist"
            aria-label="复盘模块"
          >
            {REPORT_MODULES.map((module, index) => (
              <button
                aria-controls="report-module-panel"
                aria-selected={activeModule === module.id}
                className={
                  activeModule === module.id
                    ? "report-module-tab report-module-tab--active"
                    : "report-module-tab"
                }
                id={`report-module-tab-${module.id}`}
                key={module.id}
                ref={(element) => {
                  moduleTabRefs.current[index] = element;
                }}
                role="tab"
                tabIndex={activeModule === module.id ? 0 : -1}
                type="button"
                onClick={() => setActiveModule(module.id)}
                onKeyDown={(event) =>
                  handleModuleTabKeyDown(event, index)
                }
              >
                {module.label}
              </button>
            ))}
          </div>

          <div
            className={`report-module-panel report-module-panel--${activeModule}`}
            id="report-module-panel"
            role="tabpanel"
            aria-labelledby={`report-module-tab-${activeModule}`}
            tabIndex={0}
          >
            {activeModule === "overview" ? (
              <div className="report-module-content report-overview">
                <div className="report-overview__main">
                  <section
                    className="report-summary-card"
                    aria-labelledby="report-summary-title"
                  >
                    <div className="report-summary-card__head">
                      <div className="report-summary-card__title">
                        <span
                          className="report-summary-card__mark"
                          aria-hidden="true"
                        >
                          <TrendingUp size={17} strokeWidth={2} />
                        </span>
                        <div>
                          <p className="report-eyebrow">本轮表现</p>
                          <h4 id="report-summary-title">
                            {report.summary.averageScore === null
                              ? "本轮作答"
                              : "本轮均分"}
                          </h4>
                        </div>
                      </div>
                      <span className="report-coverage-badge">
                        {report.summary.coverage.plannedTopics === null
                          ? `已记录 ${report.summary.coverage.scoredQuestions} 题`
                          : `覆盖 ${report.summary.coverage.scoredQuestions} / ${report.summary.coverage.plannedTopics}`}
                      </span>
                    </div>

                    <dl className="report-stats">
                      <div className="report-stat report-stat--score">
                        <dt>已答大题均分</dt>
                        <dd>
                          <strong>
                            {formatScore(report.summary.averageScore)}
                          </strong>
                          {report.summary.averageScore === null ? null : (
                            <span>/ 100</span>
                          )}
                        </dd>
                      </div>
                      <div className="report-stat report-stat--coverage">
                        <dt>
                          {report.summary.coverage.plannedTopics === null
                            ? "覆盖率待定"
                            : `覆盖率 ${report.summary.coverage.scoredQuestions} / ${report.summary.coverage.plannedTopics}`}
                        </dt>
                        <dd>
                          {report.summary.coverage.ratio === null
                            ? "待定"
                            : `${Math.round(
                                report.summary.coverage.ratio * 100
                              )}%`}
                        </dd>
                      </div>
                      <div className="report-stat report-stat--model">
                        <dt>实际评估模型</dt>
                        <dd className="report-model-name">
                          {report.model.assessmentModel.model}
                        </dd>
                      </div>
                    </dl>

                    <ReportScoreChart questions={report.questions} />

                    <div className="report-summary-copy">
                      <h4>表现总结</h4>
                      <p>{reportSummaryText(report)}</p>
                      <button
                        className="report-link-button"
                        type="button"
                        onClick={() => setActiveModule("questions")}
                      >
                        查看逐题复盘
                        <ArrowRight aria-hidden="true" size={16} />
                      </button>
                    </div>
                  </section>

                  <section
                    className="report-model-history"
                    aria-labelledby="report-model-history-title"
                  >
                    <h4 id="report-model-history-title">本轮模型配置</h4>
                    <p>
                      对话项记录本轮配置和切换历史，评估项记录实际生成报告时使用的模型。
                    </p>
                    <div>
                      <span>对话路由配置</span>
                      <ol>
                        {interviewRoutes.map((value, index) => (
                          <li key={`${routeKey(value)}:${index}`}>
                            {routeLabel(value)}
                          </li>
                        ))}
                      </ol>
                    </div>
                    <div>
                      <span>评估实际模型</span>
                      <strong>{routeLabel(report.model.assessmentModel)}</strong>
                    </div>
                  </section>

                  {report.introduction.answerText ? (
                    <details
                      className="report-intro"
                      open={introExpanded}
                      onToggle={(event) =>
                        setIntroExpanded(event.currentTarget.open)
                      }
                    >
                      <summary>查看自我介绍与反馈</summary>
                      {introExpanded ? (
                        <div className="report-intro__body">
                          {introAnswer ? (
                            <p className="report-prompt-time">
                              作答用时 {formatElapsed(introAnswer.elapsedMs)}
                              {introEstimate && " · " + introEstimate}
                            </p>
                          ) : null}
                          <p
                            className="report-answer-text"
                            id={
                              report.introduction.answerId
                                ? answerElementId(report.introduction.answerId)
                                : undefined
                            }
                            tabIndex={
                              report.introduction.answerId ? -1 : undefined
                            }
                          >
                            {report.introduction.answerId ? (
                              <EvidenceText
                                answerId={report.introduction.answerId}
                                activeKey={introActiveKey}
                                evidence={report.introduction.evidence}
                                onActivate={activateIntroEvidence}
                                text={report.introduction.answerText}
                              />
                            ) : (
                              report.introduction.answerText
                            )}
                          </p>
                          {report.introduction.answerId ? (
                            <EvidenceLinks
                              activeKey={introActiveKey}
                              evidence={report.introduction.evidence}
                              label="自我介绍证据"
                              onActivate={activateIntroEvidence}
                            />
                          ) : null}
                          {report.introduction.strengths.length > 0 ? (
                            <ul>
                              {report.introduction.strengths.map((item) => (
                                <li key={item}>{item}</li>
                              ))}
                            </ul>
                          ) : null}
                          {report.introduction.improvements.length > 0 ? (
                            <ul>
                              {report.introduction.improvements.map((item) => (
                                <li key={item}>{item}</li>
                              ))}
                            </ul>
                          ) : null}
                        </div>
                      ) : null}
                    </details>
                  ) : null}
                </div>

                <aside className="report-overview__side">
                  <section
                    className="report-capabilities"
                    aria-labelledby="report-capabilities-title"
                  >
                    <div className="report-capabilities__head">
                      <h4 id="report-capabilities-title">能力分析</h4>
                      {report.summary.dimensions.length > 0 ? (
                        <span>
                          {report.summary.dimensions.length} 个有效维度
                        </span>
                      ) : null}
                    </div>
                    {report.summary.dimensions.length > 0 ? (
                      <dl className="report-dimensions">
                        {report.summary.dimensions.map((dimension) => (
                          <div
                            className={
                              dimension.averageScore < 4
                                ? "report-dimension report-dimension--warn"
                                : "report-dimension"
                            }
                            key={dimension.id}
                          >
                            <dt>{dimension.label}</dt>
                            <dd>{score100(dimension.averageScore)}</dd>
                            <span
                              aria-hidden="true"
                              className="report-dimension__track"
                            >
                              <i
                                style={{
                                  width: `${percentWidth(
                                    dimension.averageScore
                                  )}%`
                                }}
                              />
                            </span>
                            <small>
                              {dimension.scoredQuestions} 道有效题
                            </small>
                          </div>
                        ))}
                      </dl>
                    ) : (
                      <p className="report-side-empty">
                        本轮暂无可汇总的维度均分。
                      </p>
                    )}
                    {weakDimensions.length > 0 ? (
                      <p className="report-focus-note">
                        <span aria-hidden="true">!</span>
                        待提升：
                        {weakDimensions
                          .map((dimension) => dimension.label)
                          .join("、")}
                      </p>
                    ) : null}
                    <button
                      className="report-outline-button"
                      type="button"
                      onClick={() => setActiveModule("learning")}
                    >
                      <ListChecks aria-hidden="true" size={17} />
                      查看提升计划
                    </button>
                  </section>
                </aside>
              </div>
            ) : null}

            {activeModule === "questions" ? (
              <div
                className={
                  activeQuestion
                    ? "report-module-content report-questions-module"
                    : "report-module-content report-questions-module report-questions-module--empty"
                }
              >
                {activeQuestion ? (
                  <>
                    <div
                      className="report-question-tabs"
                      role="tablist"
                      aria-label="复盘题目"
                    >
                      {report.questions.map((question, index) => {
                        const isActive =
                          question.topicId === activeQuestion.topicId;
                        const viewOptions = questionViewOptions(question);
                        return (
                          <div
                            className={
                              isActive
                                ? "report-question-nav report-question-nav--active"
                                : "report-question-nav"
                            }
                            key={question.topicId}
                          >
                            <button
                              aria-controls="report-question-panel"
                              aria-label={question.title}
                              aria-selected={isActive}
                              className={
                                isActive
                                  ? "report-question-tab report-question-tab--active"
                                  : "report-question-tab"
                              }
                              id={`report-question-tab-${question.topicId}`}
                              ref={(element) => {
                                questionTabRefs.current[index] = element;
                              }}
                              role="tab"
                              tabIndex={isActive ? 0 : -1}
                              type="button"
                              onClick={() => {
                                setActiveTopicId(question.topicId);
                                setActiveView(defaultQuestionView(question));
                                setPendingQuestionFocus("");
                              }}
                              onKeyDown={(event) =>
                                handleQuestionTabKeyDown(event, index)
                              }
                            >
                              <span
                                aria-hidden="true"
                                className="report-question-tab__index"
                              >
                                {String(index + 1).padStart(2, "0")}
                              </span>
                              <span className="report-question-tab__title">
                                {question.title}
                              </span>
                              <span
                                aria-hidden="true"
                                className="report-question-tab__score"
                              >
                                {formatNavigationScore(question.score)}
                              </span>
                            </button>
                            {isActive ? (
                              <div
                                aria-label={`${question.title}子视图`}
                                className="report-question-subnav"
                                role="group"
                              >
                                {viewOptions.map((option) => {
                                  const selected =
                                    viewKey(effectiveActiveView) === option.key;
                                  return (
                                    <button
                                      aria-pressed={selected}
                                      className={
                                        selected
                                          ? "report-question-subtab report-question-subtab--active"
                                          : "report-question-subtab"
                                      }
                                      key={option.key}
                                      type="button"
                                      onClick={() => setActiveView(option.view)}
                                    >
                                      <span>{option.label}</span>
                                      <span
                                        aria-hidden="true"
                                        className="report-question-subtab__score"
                                      >
                                        {formatNavigationScore(option.score)}
                                      </span>
                                    </button>
                                  );
                                })}
                              </div>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                    <div
                      aria-labelledby={`report-question-tab-${activeQuestion.topicId}`}
                      className="report-question-panel"
                      id="report-question-panel"
                      role="tabpanel"
                    >
                      {activePolishPrompt && activePolishAnswerId ? (
                        <div className="report-answer-viewbar">
                          <div
                            aria-label="回答视图"
                            className="report-answer-viewtabs"
                            role="tablist"
                          >
                            <button
                              aria-controls={`report-answer-workspace-${activeQuestion.topicId}`}
                              aria-selected={!showPolishMode}
                              className={
                                showPolishMode
                                  ? "report-answer-viewtab"
                                  : "report-answer-viewtab report-answer-viewtab--active"
                              }
                              id={`report-answer-review-${activeQuestion.topicId}`}
                              role="tab"
                              type="button"
                              onClick={() =>
                                setQuestionPolishMode(
                                  round.id,
                                  activeQuestion.topicId,
                                  false
                                )
                              }
                            >
                              回答复盘
                            </button>
                            <button
                              aria-controls={`report-answer-workspace-${activeQuestion.topicId}`}
                              aria-selected={showPolishMode}
                              className={
                                showPolishMode
                                  ? "report-answer-viewtab report-answer-viewtab--active"
                                  : "report-answer-viewtab"
                              }
                              id={`report-answer-polish-${activeQuestion.topicId}`}
                              role="tab"
                              type="button"
                              onClick={() =>
                                setQuestionPolishMode(
                                  round.id,
                                  activeQuestion.topicId,
                                  true
                                )
                              }
                            >
                              回答打磨
                            </button>
                          </div>
                          {!showPolishMode ? (
                            <button
                              aria-label="继续打磨"
                              className="report-continue-polish"
                              type="button"
                              onClick={() =>
                                setQuestionPolishMode(
                                  round.id,
                                  activeQuestion.topicId,
                                  true
                                )
                              }
                            >
                              <Sparkles aria-hidden="true" size={14} />
                              继续打磨
                            </button>
                          ) : null}
                        </div>
                      ) : null}
                      <div
                        aria-labelledby={
                          activePolishPrompt && activePolishAnswerId
                            ? showPolishMode
                              ? `report-answer-polish-${activeQuestion.topicId}`
                              : `report-answer-review-${activeQuestion.topicId}`
                            : undefined
                        }
                        className="report-answer-workspace"
                        id={`report-answer-workspace-${activeQuestion.topicId}`}
                        role={
                          activePolishPrompt && activePolishAnswerId
                            ? "tabpanel"
                            : undefined
                        }
                      >
                        {showPolishMode &&
                        activePolishPrompt &&
                        activePolishAnswerId ? (
                          <AnswerPolishPanel
                            answerId={activePolishAnswerId}
                            disabled={
                              scoringTopicId === activeQuestion.topicId
                            }
                            draft={activePolishDraft}
                            key={activePolishWorkspaceKey}
                            polish={activePolishPrompt.polish}
                            prompt={activePolishPrompt}
                            questionTitle={activeQuestion.title}
                            roundId={round.id}
                            topicId={activeQuestion.topicId}
                            onDraftChange={(draft) =>
                              updateQuestionPolishWorkspace(
                                activePolishWorkspaceKey,
                                draft
                              )
                            }
                            onPolishResult={(result) =>
                              applyPolishResult(
                                round.id,
                                activeQuestion.topicId,
                                activePolishPrompt.id,
                                activePolishAnswerId,
                                result
                              )
                            }
                          />
                        ) : (
                          <QuestionReport
                            actionsDisabled={scoringTopicId !== null}
                            activeView={effectiveActiveView}
                            answers={round.answers}
                            key={activeQuestion.topicId}
                            onBackfillScores={() =>
                              void fillReportScores(activeQuestion.topicId)
                            }
                            onSelectView={setActiveView}
                            recommendationRequest={
                              recommendationRequests[
                                recommendationRequestKey(
                                  round.id,
                                  activeQuestion.topicId
                                )
                              ]
                            }
                            question={activeQuestion}
                            scoreError={scoreErrors[activeQuestion.topicId]}
                            scoring={
                              scoringTopicId === activeQuestion.topicId
                            }
                            scoringDisabled={
                              scoringTopicId !== null || recommendationLoading
                            }
                            onGenerateRecommendations={() =>
                              void generateQuestionRecommendations(
                                activeQuestion.topicId
                              )
                            }
                          />
                        )}
                      </div>
                    </div>
                  </>
                ) : (
                  <p className="report-empty-module">
                    本轮没有可逐题复盘的题目。
                  </p>
                )}
              </div>
            ) : null}

            {activeModule === "learning" ? (
              <section className="report-module-content report-learning-plan">
                <div className="report-section-heading">
                  <div>
                    <p className="report-eyebrow">按优先级推进</p>
                    <h4>补习计划</h4>
                  </div>
                  {report.learningPlan.length > 0 ? (
                    <span>{report.learningPlan.length} 项练习</span>
                  ) : null}
                </div>
                {analysisGaps.length > 0 ? (
                  <section
                    className="report-analysis-gaps"
                    aria-labelledby="report-analysis-gaps-title"
                  >
                    <h5 id="report-analysis-gaps-title">逐条待补内容</h5>
                    <ul>
                      {analysisGaps.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  </section>
                ) : null}
                {report.learningPlan.length > 0 ? (
                  <ol className="report-plan-list">
                    {report.learningPlan.map((action) => (
                      <li className="report-plan-item" key={action.id}>
                        <div className="report-plan-item__title">
                          <span className="report-plan-priority">
                            优先级 {action.priority}
                          </span>
                          <h5>{action.title}</h5>
                        </div>
                        <dl className="report-plan-grid">
                          <div className="report-plan-detail">
                            <dt>看什么</dt>
                            <dd>{action.lookAt}</dd>
                          </div>
                          <div className="report-plan-detail">
                            <dt>练什么</dt>
                            <dd>{action.practice}</dd>
                          </div>
                          <div className="report-plan-detail">
                            <dt>如何验证</dt>
                            <dd>{action.verify}</dd>
                          </div>
                        </dl>
                        <p className="report-wording">
                          <span>表达参考</span>
                          {action.wording}
                        </p>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="report-empty-module">
                    本轮没有生成额外的补习计划。
                  </p>
                )}
              </section>
            ) : null}

            {activeModule === "actions" ? (
              <div className="report-module-content report-actions">
                <section className="report-optimization">
                  <div>
                    <p className="section-kicker">简历联动</p>
                    <h4>根据本轮优化简历</h4>
                    <p>
                      以简历库当前最新版为编辑基线，绑定本轮
                      v{report.resumeVersion.versionNumber}
                      快照、原始回答和实际报告。
                    </p>
                  </div>
                  <button
                    className="button button--primary"
                    type="button"
                    onClick={() => setOptimizationOpen(true)}
                  >
                    {optimizationOpen
                      ? "继续编辑优化草稿"
                      : "根据本轮优化简历"}
                  </button>
                </section>

                {round.roundKind === "formal" ? (
                  <section
                    className="report-retest"
                    aria-labelledby="retest-title"
                  >
                    <div>
                      <p className="section-kicker">选题重练</p>
                      <h4 id="retest-title">只重练选中的主题</h4>
                      <p>
                        子轮最先使用开轮时最新的简历版本，不增加正式轮编号。
                      </p>
                    </div>
                    <fieldset disabled={pendingRetest !== null}>
                      <legend>选择要重练的问题</legend>
                      {report.questions.map((question) => (
                        <label
                          className="report-retest-choice"
                          key={question.topicId}
                        >
                          <input
                            type="checkbox"
                            aria-label={`选择重练 ${question.title}`}
                            checked={selectedTopics.includes(question.topicId)}
                            onChange={(event) =>
                              setSelectedTopics((currentTopics) =>
                                event.target.checked
                                  ? [
                                      ...new Set([
                                        ...currentTopics,
                                        question.topicId
                                      ])
                                    ]
                                  : currentTopics.filter(
                                      (item) => item !== question.topicId
                                    )
                              )
                            }
                          />
                          <span>
                            <strong>{question.title}</strong>
                            <small>{QUESTION_STATUS[question.status]}</small>
                          </span>
                        </label>
                      ))}
                    </fieldset>
                    {pendingRetest !== null || routeOptions.length > 0 ? (
                      <div className="report-retest-actions">
                        {routeOptions.length > 0 ? (
                          <label className="field">
                            <span>重练模型</span>
                            <select
                              disabled={pendingRetest !== null}
                              value={route ? routeKey(route) : ""}
                              onChange={(event) => {
                                const [connectionId, model] =
                                  event.target.value.split("\n");
                                if (connectionId && model) {
                                  setRoute({ connectionId, model });
                                }
                              }}
                            >
                              {routeOptions.map((option) => (
                                <option
                                  key={`${option.connection.id}:${option.model}`}
                                  value={routeKey({
                                    connectionId: option.connection.id,
                                    model: option.model
                                  })}
                                >
                                  {option.connection.name} · {option.model}
                                </option>
                              ))}
                            </select>
                          </label>
                        ) : (
                          <p className="report-pending-route">
                            待确认路由：
                            {routeLabel(pendingRetest!.payload.route)}
                          </p>
                        )}
                        <button
                          className="button button--primary"
                          type="button"
                          disabled={
                            busy !== "" ||
                            (pendingRetest === null &&
                              (route === null || selectedTopics.length === 0))
                          }
                          onClick={() => void beginRetest()}
                        >
                          <RotateCcw aria-hidden="true" size={16} />
                          {busy === "retest"
                            ? "正在开始重练…"
                            : "开始重练"}
                        </button>
                      </div>
                    ) : (
                      <div className="setup-missing">
                        <p>还没有用于重练的模型。</p>
                        <button
                          className="button button--primary"
                          type="button"
                          onClick={onOpenSettings}
                        >
                          配置连接
                        </button>
                      </div>
                    )}
                  </section>
                ) : null}

                <section
                  className="report-new-round"
                  aria-labelledby="report-new-round-title"
                >
                  <div>
                    <p className="section-kicker">继续练习</p>
                    <h4 id="report-new-round-title">开始新一轮</h4>
                    <p>
                      下一轮会使用简历的最新版本，并可在开轮前选择模型以及是否参考此前回答。
                    </p>
                  </div>
                  <button
                    className="button button--primary"
                    type="button"
                    onClick={() => onStartNextRound(round)}
                  >
                    <RotateCcw aria-hidden="true" size={16} />
                    开始新一轮
                  </button>
                </section>
              </div>
            ) : null}
          </div>

          {optimizationOpen ? (
            <div hidden={activeModule !== "actions"}>
              <OptimizationEditor
                resumeId={report.resumeVersion.resumeId}
                roundId={round.id}
                report={report}
                onClose={() => setOptimizationOpen(false)}
                onCommitted={() => undefined}
                onOpenSettings={onOpenSettings}
              />
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
