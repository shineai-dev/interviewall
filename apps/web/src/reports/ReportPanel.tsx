import { Fragment, useEffect, useMemo, useRef, useState } from "react";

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
import { generateReport, readReport, startRetest } from "./api.js";

interface ReportPanelProps {
  round: RoundDetail;
  onOpenRound: (roundId: string) => void;
  onOpenSettings: () => void;
}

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

function evidenceKey(evidence: ReportEvidence): string {
  return `${evidence.answerId}:${evidence.start}:${evidence.end}`;
}

function answerElementId(answerId: string): string {
  return `report-answer-${answerId}`;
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

function QuestionReport({ question }: { question: ReportQuestion }) {
  const [activeKey, setActiveKey] = useState("");
  const transcriptEvidence = [
    ...question.evidence,
    ...question.dimensions.flatMap((dimension) => dimension.evidence)
  ];

  function activateEvidence(evidence: ReportEvidence): void {
    setActiveKey(evidenceKey(evidence));
    window.requestAnimationFrame(() => {
      const answer = document.getElementById(
        answerElementId(evidence.answerId)
      );
      answer?.scrollIntoView({ behavior: "smooth", block: "center" });
      answer?.focus({ preventScroll: true });
    });
  }

  return (
    <article
      className="report-question"
      aria-label={question.title}
      data-topic-id={question.topicId}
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
        {question.prompts.map((prompt) => (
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
        ))}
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
  round,
  onOpenRound,
  onOpenSettings
}: ReportPanelProps) {
  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "error"; message: string }
    | { status: "loaded"; value: ReportState }
  >({ status: "loading" });
  const [settings, setSettings] = useState<ProviderSettings | null>(null);
  const [route, setRoute] = useState<Route | null>(null);
  const [selectedTopics, setSelectedTopics] = useState<string[]>(() =>
    readStoredSelection(round.id)
  );
  const [busy, setBusy] = useState("");
  const [actionError, setActionError] = useState("");
  const [introActiveKey, setIntroActiveKey] = useState("");
  const pendingRetest = useRef<
    PendingMutation<{
      parentRoundId: string;
      questionIds: string[];
      route: Route;
    }> | null
  >(null);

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
    if (selectedTopics.length === 0 || route === null) {
      return;
    }
    setBusy("retest");
    setActionError("");
    const payload = {
      parentRoundId: round.id,
      questionIds: [...selectedTopics].sort(),
      route
    };
    const mutation = ensurePendingMutation(
      pendingRetest.current,
      payload,
      () => `retest-${crypto.randomUUID()}`
    );
    pendingRetest.current = mutation;
    try {
      const child = await startRetest(mutation.payload.parentRoundId, {
        questionIds: mutation.payload.questionIds,
        requestId: mutation.requestId,
        route: mutation.payload.route
      });
      pendingRetest.current = null;
      onOpenRound(child.id);
    } catch (error) {
      if (!isAmbiguousMutationFailure(error)) {
        pendingRetest.current = null;
      }
      setActionError(
        error instanceof Error ? error.message : "无法开始重练。"
      );
    } finally {
      setBusy("");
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
    setIntroActiveKey(evidenceKey(evidence));
    window.requestAnimationFrame(() => {
      const answer = document.getElementById(
        answerElementId(evidence.answerId)
      );
      answer?.scrollIntoView({ behavior: "smooth", block: "center" });
      answer?.focus({ preventScroll: true });
    });
  }

  return (
    <section className="report-panel" aria-labelledby="report-title">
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

      {report ? (
        <>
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
            <h4 id="report-model-history-title">本轮模型使用</h4>
            <div>
              <span>面试对话</span>
              <ol>
                {interviewRoutes.map((value, index) => (
                  <li key={`${routeKey(value)}:${index}`}>
                    {routeLabel(value)}
                  </li>
                ))}
              </ol>
            </div>
            <div>
              <span>评估报告</span>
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
            <section className="report-intro">
              <h4>自我介绍</h4>
              <p
                className="report-answer-text"
                id={
                  report.introduction.answerId
                    ? answerElementId(report.introduction.answerId)
                    : undefined
                }
                tabIndex={report.introduction.answerId ? -1 : undefined}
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
            </section>
          ) : null}

          <div className="report-question-list">
            {report.questions.map((question) => (
              <QuestionReport key={question.topicId} question={question} />
            ))}
          </div>

          <section className="report-learning-plan">
            <h4>补习计划</h4>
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
          </section>

          {round.roundKind === "formal" ? (
            <section className="report-retest" aria-labelledby="retest-title">
              <div>
                <p className="section-kicker">选题重练</p>
                <h4 id="retest-title">只重练选中的主题</h4>
                <p>子轮最先使用开轮时最新的简历版本，不增加正式轮编号。</p>
              </div>
              <fieldset>
                <legend>选择要重练的问题</legend>
                {report.questions.map((question) => (
                  <label className="report-retest-choice" key={question.topicId}>
                    <input
                      type="checkbox"
                      aria-label={`选择重练 ${question.title}`}
                      checked={selectedTopics.includes(question.topicId)}
                      onChange={(event) =>
                        setSelectedTopics((currentTopics) =>
                          event.target.checked
                            ? [...new Set([...currentTopics, question.topicId])]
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
              {routeOptions.length > 0 ? (
                <div className="report-retest-actions">
                  <label className="field">
                    <span>重练模型</span>
                    <select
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
                  <button
                    className="button button--primary"
                    type="button"
                    disabled={
                      busy !== "" ||
                      route === null ||
                      selectedTopics.length === 0
                    }
                    onClick={() => void beginRetest()}
                  >
                    {busy === "retest" ? "正在开始重练…" : "开始重练"}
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
        </>
      ) : null}
    </section>
  );
}
