import { FailureHint } from "../FailureHint.js";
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
  ProviderSettings,
  ReportEvidence,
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
import { generateReport, readReport, startRetest } from "./api.js";
import { speechEstimateText } from "./speechEstimate.js";

interface ReportPanelProps {
  focusTopicId?: string;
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
  return score === null ? "暂无分数" : score.toFixed(1);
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
  onActivate,
  text
}: {
  answerId: string;
  activeKey: string;
  evidence: readonly ReportEvidence[];
  onActivate: (evidence: ReportEvidence) => void;
  text: string;
}) {
  const spans = uniqueEvidence(
    evidence.filter((item) => item.answerId === answerId)
  ).sort((left, right) => left.start - right.start || left.end - right.end);
  if (spans.length === 0) {
    return <>{text}</>;
  }

  const boundaries = new Set<number>([0, text.length]);
  for (const span of spans) {
    boundaries.add(span.start);
    boundaries.add(span.end);
  }
  const ordered = [...boundaries].sort((left, right) => left - right);
  const pieces = ordered.slice(0, -1).map((start, index) => {
    const end = ordered[index + 1]!;
    const keys = spans
      .filter((span) => span.start < end && span.end > start)
      .map(evidenceKey);
    return {
      active: keys.includes(activeKey),
      end,
      keys,
      start,
      text: text.slice(start, end)
    };
  });

  return (
    <>
      {pieces.map((piece) =>
        piece.keys.length > 0 ? (
          <mark
            aria-label={`查看证据 ${piece.keys
              .map(
                (key) =>
                  spans.find((span) => evidenceKey(span) === key)?.quote ?? ""
              )
              .join("、")}`}
            className={
              piece.active ? "report-evidence-mark--active" : undefined
            }
            data-evidence-active={piece.active ? "true" : undefined}
            data-evidence-keys={piece.keys.join(" ")}
            key={`${piece.start}:${piece.end}`}
            role="button"
            tabIndex={0}
            onClick={() =>
              onActivate(
                spans.find((span) => evidenceKey(span) === piece.keys[0])!
              )
            }
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onActivate(
                  spans.find((span) => evidenceKey(span) === piece.keys[0])!
                );
              }
            }}
          >
            {piece.text}
          </mark>
        ) : (
          <Fragment key={`${piece.start}:${piece.end}`}>{piece.text}</Fragment>
        )
      )}
    </>
  );
}

export function QuestionReport({
  answers = [],
  question
}: {
  answers?: readonly RoundDetail["answers"][number][];
  question: ReportQuestion;
}) {
  const [activeKey, setActiveKey] = useState("");
  const [evidenceActivation, setEvidenceActivation] = useState<{
    answerId: string;
    sequence: number;
  } | null>(null);
  const activationSequence = useRef(0);
  const transcriptEvidence = [
    ...question.evidence,
    ...question.dimensions.flatMap((dimension) => dimension.evidence)
  ];

  useEffect(() => {
    if (evidenceActivation) {
      focusActiveEvidence(evidenceActivation.answerId);
    }
  }, [evidenceActivation]);

  function activateEvidence(evidence: ReportEvidence): void {
    const key = evidenceKey(evidence);
    setActiveKey(key);
    setEvidenceActivation({
      answerId: evidence.answerId,
      sequence: ++activationSequence.current
    });
  }

  return (
    <article
      className="report-question"
      aria-label={question.title}
      data-topic-id={question.topicId}
      tabIndex={-1}
    >
      <header className="report-question-heading">
        <div>
          <span className={`report-question-status report-question-status--${question.status}`}>
            {QUESTION_STATUS[question.status]}
          </span>
          <h4>{question.title}</h4>
          <p>{question.objective}</p>
        </div>
        <div className="report-question-score">
          <span>主问题得分</span>
          <strong>{formatScore(question.score)}</strong>
        </div>
      </header>

      <div className="report-transcript">
        {question.prompts.map((prompt) => {
          const answer =
            answers.find((item) => item.id === prompt.answerId) ??
            answers.find((item) => item.promptId === prompt.id);
          const estimateText =
            answer?.inputMode === "text"
              ? speechEstimateText(prompt.answerText ?? answer.text)
              : null;
          return (
            <div className="report-transcript-item" key={prompt.id}>
              <div className="report-prompt-line">
                <span>{prompt.kind === "follow_up" ? "追问" : "原题"}</span>
                <div>
                  <p>{prompt.text}</p>
                  {prompt.elapsedMs !== null ? (
                    <time
                      className="report-prompt-time"
                      dateTime={`PT${Math.floor(prompt.elapsedMs / 1_000)}S`}
                    >
                      作答用时 {formatElapsed(prompt.elapsedMs)}
                    </time>
                  ) : null}
                  {estimateText ? (
                    <span className="report-prompt-time">
                      {estimateText}
                    </span>
                  ) : null}
                </div>
              </div>
              {prompt.answerText && prompt.answerId ? (
                <div className="report-answer-line">
                  <span>原始回答</span>
                  <p
                    className="report-answer-text"
                    id={answerElementId(prompt.answerId)}
                    tabIndex={-1}
                  >
                    <EvidenceText
                      answerId={prompt.answerId}
                      activeKey={activeKey}
                      evidence={transcriptEvidence}
                      onActivate={activateEvidence}
                      text={prompt.answerText}
                    />
                  </p>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>

      <EvidenceLinks
        activeKey={activeKey}
        evidence={question.evidence}
        label={`${question.title}主问题证据`}
        onActivate={activateEvidence}
      />

      {question.dimensions.length > 0 ? (
        <dl className="report-question-dimensions">
          {question.dimensions.map((dimension) => (
            <div key={dimension.id}>
              <dt>{dimension.label}</dt>
              <dd>{dimension.score.toFixed(1)}</dd>
              <p>{dimension.reason}</p>
              <EvidenceLinks
                activeKey={activeKey}
                evidence={dimension.evidence}
                label={`${dimension.label}证据`}
                onActivate={activateEvidence}
              />
            </div>
          ))}
        </dl>
      ) : null}

      {question.strengths.length > 0 ? (
        <section className="report-detail-block">
          <h5>有效做法</h5>
          <ul>
            {question.strengths.map((item) => <li key={item}>{item}</li>)}
          </ul>
        </section>
      ) : null}
      {question.improvements.length > 0 ? (
        <section className="report-detail-block">
          <h5>改进点</h5>
          <ul>
            {question.improvements.map((item) => <li key={item}>{item}</li>)}
          </ul>
        </section>
      ) : null}
      {question.status === "skipped" || question.gaps.length > 0 ? (
        <section className="report-gap">
          <h5>待补内容</h5>
          {question.gaps.length > 0 ? (
            <ul>
              {question.gaps.map((item) => <li key={item}>{item}</li>)}
            </ul>
          ) : (
            <p>本题已跳过，暂无补充项。</p>
          )}
        </section>
      ) : null}
      {question.referenceAnswer ? (
        <section className="report-reference">
          <h5>参考答法</h5>
          <p>{question.referenceAnswer}</p>
        </section>
      ) : null}
      {question.notes.length > 0 ? (
        <div className="report-evidence-note">
          <strong>题级建议</strong>
          <p>{question.notes.join(" ")}</p>
        </div>
      ) : null}
    </article>
  );
}

export function ReportPanel({
  focusTopicId,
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
    focusTopicId === undefined ? "overview" : "questions"
  );
  const [activeTopicId, setActiveTopicId] = useState(focusTopicId ?? "");
  const [pendingQuestionFocus, setPendingQuestionFocus] = useState(
    focusTopicId ?? ""
  );
  const moduleTabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const questionTabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const panelRef = useRef<HTMLElement | null>(null);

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
    const focusedQuestion =
      focusTopicId === undefined
        ? undefined
        : loadedReport.questions.find(
            (question) => question.topicId === focusTopicId
          );
    if (focusedQuestion) {
      setActiveModule("questions");
      setActiveTopicId(focusedQuestion.topicId);
      setPendingQuestionFocus(focusedQuestion.topicId);
      return;
    }
    const fallbackTopicId = loadedReport.questions[0]?.topicId ?? "";
    setActiveTopicId((current) =>
      loadedReport.questions.some((question) => question.topicId === current)
        ? current
        : fallbackTopicId
    );
  }, [focusTopicId, loadedReport]);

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
  const activeModuleIndex = REPORT_MODULES.findIndex(
    (item) => item.id === activeModule
  );
  const activeQuestionIndex =
    activeQuestion === null
      ? -1
      : (report?.questions.findIndex(
          (question) => question.topicId === activeQuestion.topicId
        ) ?? -1);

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

  return (
    <section
      className="report-panel"
      aria-labelledby="report-title"
      ref={panelRef}
    >
      <header className="report-heading">
        <div>
          <p className="section-kicker">{heading}</p>
          <h3 id="report-title">本轮复盘</h3>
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
                <dl className="report-stats">
                  <div>
                    <dt>已答主问题均分</dt>
                    <dd>{formatScore(report.summary.averageScore)}</dd>
                  </div>
                  <div>
                    <dt>
                      {report.summary.coverage.plannedTopics === null
                        ? "覆盖率待定"
                        : `覆盖率 ${report.summary.coverage.scoredQuestions} / ${report.summary.coverage.plannedTopics}`}
                    </dt>
                    <dd>
                      {report.summary.coverage.ratio === null
                        ? "待定"
                        : `${Math.round(report.summary.coverage.ratio * 100)}%`}
                    </dd>
                  </div>
                  <div>
                    <dt>实际评估模型</dt>
                    <dd className="report-model-name">
                      {report.model.assessmentModel.model}
                    </dd>
                  </div>
                </dl>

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

                {report.summary.dimensions.length > 0 ? (
                  <section className="report-dimensions">
                    <h4>有效维度均分</h4>
                    <dl>
                      {report.summary.dimensions.map((dimension) => (
                        <div key={dimension.id}>
                          <dt>{dimension.label}</dt>
                          <dd>{dimension.averageScore.toFixed(1)}</dd>
                          <span>{dimension.scoredQuestions} 道有效题</span>
                        </div>
                      ))}
                    </dl>
                  </section>
                ) : null}

                {report.introduction.answerText ? (
                  <details
                    className="report-intro"
                    open={introExpanded}
                    onToggle={(event) => setIntroExpanded(event.currentTarget.open)}
                  >
                    <summary>查看自我介绍与反馈</summary>
                    {introExpanded ? (
                      <>
                        {introAnswer && <p className="report-prompt-time">
                          作答用时 {formatElapsed(introAnswer.elapsedMs)}
                          {introEstimate && " · " + introEstimate}
                        </p>}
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
                      </>
                    ) : null}
                  </details>
                ) : null}
              </div>
            ) : null}

            {activeModule === "questions" ? (
              <div className="report-module-content">
                {activeQuestion ? (
                  <>
                    <div
                      className="report-question-tabs"
                      role="tablist"
                      aria-label="复盘题目"
                    >
                      {report.questions.map((question, index) => (
                        <button
                          aria-controls="report-question-panel"
                          aria-selected={
                            question.topicId === activeQuestion.topicId
                          }
                          className={
                            question.topicId === activeQuestion.topicId
                              ? "report-question-tab report-question-tab--active"
                              : "report-question-tab"
                          }
                          id={`report-question-tab-${question.topicId}`}
                          key={question.topicId}
                          ref={(element) => {
                            questionTabRefs.current[index] = element;
                          }}
                          role="tab"
                          tabIndex={
                            question.topicId === activeQuestion.topicId ? 0 : -1
                          }
                          type="button"
                          onClick={() => {
                            setActiveTopicId(question.topicId);
                            setPendingQuestionFocus("");
                          }}
                          onKeyDown={(event) =>
                            handleQuestionTabKeyDown(event, index)
                          }
                        >
                          {question.title}
                        </button>
                      ))}
                    </div>
                    <div
                      aria-labelledby={`report-question-tab-${activeQuestion.topicId}`}
                      id="report-question-panel"
                      role="tabpanel"
                    >
                      <QuestionReport
                        answers={round.answers}
                        key={activeQuestion.topicId}
                        question={activeQuestion}
                      />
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
                <h4>补习计划</h4>
                {report.learningPlan.length > 0 ? (
                  <ol>
                    {report.learningPlan.map((action) => (
                      <li key={action.id}>
                        <div>
                          <span>优先级 {action.priority}</span>
                          <h5>{action.title}</h5>
                        </div>
                        <dl>
                          <div>
                            <dt>看什么</dt>
                            <dd>{action.lookAt}</dd>
                          </div>
                          <div>
                            <dt>练什么</dt>
                            <dd>{action.practice}</dd>
                          </div>
                          <div>
                            <dt>如何验证</dt>
                            <dd>{action.verify}</dd>
                          </div>
                        </dl>
                        <p className="report-wording">{action.wording}</p>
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
