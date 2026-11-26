import { useEffect, useMemo, useRef, useState } from "react";

import type {
  ProviderSettings,
  RoundDetail,
  RoundTiming,
  Route
} from "../../../../packages/contracts/src/index.js";
import { readSettings, WorkspaceApiError } from "../settings/api.js";
import { ReportPanel } from "../reports/ReportPanel.js";
import {
  advanceRound,
  answerPrompt,
  controlRound,
  readRound,
  showPrompt,
  skipPrompt,
  switchRoundRoute
} from "../interviews/api.js";
import { Recorder } from "./Recorder.js";

interface RoundScreenProps {
  roundId: string;
  focusTopicId?: string;
  onOpenRound: (roundId: string) => void;
  onBack: () => void;
  onOpenSettings: () => void;
}

function formatElapsed(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1_000));
  return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(
    seconds % 60
  ).padStart(2, "0")}`;
}

function nextId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

function isPollingGeneration(round: RoundDetail): boolean {
  return (
    round.status === "generating" && round.generation.status === "in_flight"
  );
}

export function isRoundReminderDue(
  timing: RoundTiming,
  displayedElapsedMs: number
): boolean {
  if (timing.startedAt === null || timing.reminderAt === null) {
    return false;
  }
  const targetElapsedMs =
    timing.reminderAt - timing.startedAt - timing.pausedMs;
  return displayedElapsedMs >= targetElapsedMs;
}

export function RoundScreen(props: RoundScreenProps) {
  return <RoundSession key={props.roundId} {...props} />;
}

function RoundSession({
  roundId,
  focusTopicId,
  onOpenRound,
  onBack,
  onOpenSettings
}: RoundScreenProps) {
  const [round, setRound] = useState<RoundDetail | null>(null);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [busyAction, setBusyAction] = useState("");
  const [answer, setAnswer] = useState("");
  const [answerMode, setAnswerMode] = useState<"text" | "voice">("text");
  const [settings, setSettings] = useState<ProviderSettings | null>(null);
  const [switchRoute, setSwitchRoute] = useState<Route | null>(null);
  const [clock, setClock] = useState(Date.now());
  const [showError, setShowError] = useState("");
  const [showRetryKey, setShowRetryKey] = useState(0);
  const roundTransition = useRef(0);
  const requestIds = useRef(new Map<string, string>());
  const anchor = useRef({ elapsedMs: 0, at: Date.now() });

  function stableRequestId(key: string, prefix: string): string {
    const existing = requestIds.current.get(key);
    if (existing) {
      return existing;
    }
    const created = nextId(prefix);
    requestIds.current.set(key, created);
    return created;
  }

  function applyRound(detail: RoundDetail): void {
    setRound(detail);
    anchor.current = {
      at: Date.now(),
      elapsedMs: detail.timing.roundElapsedMs
    };
    setClock(Date.now());
  }

  useEffect(() => {
    const controller = new AbortController();
    void readRound(roundId)
      .then((detail) => {
        if (!controller.signal.aborted) {
          applyRound(detail);
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setLoadError(
            error instanceof Error ? error.message : "无法读取本轮面试。"
          );
        }
      });
    void readSettings()
      .then((value) => {
        if (!controller.signal.aborted) {
          setSettings(value);
          setSwitchRoute(value.defaultRoute);
        }
      })
      .catch(() => undefined);
    return () => {
      controller.abort();
      roundTransition.current += 1;
    };
  }, [roundId]);

  useEffect(() => {
    if (round === null || round.status === "ended") {
      return;
    }
    const timer = window.setInterval(() => setClock(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [round?.status]);

  const promptToShow =
    round?.currentPrompt?.status === "awaiting" &&
    round.currentPrompt.shownAt === null &&
    (round.status === "awaiting_intro" ||
      round.status === "awaiting_answer" || round.status === "paused")
      ? round.currentPrompt.id
      : null;

  useEffect(() => {
    if (promptToShow === null || busyAction !== "") {
      return;
    }
    const requestTransition = roundTransition.current;
    let active = true;
    setShowError("");
    void showPrompt(roundId, promptToShow)
      .then((detail) => {
        if (active && requestTransition === roundTransition.current) {
          applyRound(detail);
        }
      })
      .catch((error: unknown) => {
        if (active && requestTransition === roundTransition.current) {
          setShowError(
            error instanceof Error ? error.message : "无法记录题目展示时间。"
          );
        }
      });
    return () => {
      active = false;
    };
  }, [roundId, promptToShow, busyAction, showRetryKey]);

  useEffect(() => {
    setAnswer("");
    setAnswerMode("text");
    setShowError("");
  }, [round?.currentPrompt?.id]);

  const pollingGeneration = round !== null && isPollingGeneration(round);
  useEffect(() => {
    if (!pollingGeneration || busyAction !== "") {
      return;
    }
    const requestTransition = roundTransition.current;
    let active = true;
    let nextRead = 0;
    let lastApplied = 0;
    const timer = window.setInterval(() => {
      const read = ++nextRead;
      void readRound(roundId)
        .then((detail) => {
          if (
            !active ||
            requestTransition !== roundTransition.current ||
            read <= lastApplied
          ) {
            return;
          }
          lastApplied = read;
          if (!isPollingGeneration(detail)) {
            // A poll that leaves generation supersedes all outstanding reads.
            active = false;
            window.clearInterval(timer);
          }
          applyRound(detail);
        })
        .catch(() => undefined);
    }, 1_500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [roundId, pollingGeneration, busyAction]);

  const routeChoices = useMemo(
    () =>
      settings?.connections.flatMap((connection) =>
        connection.models.map((model) => ({
          connection,
          model
        }))
      ) ?? [],
    [settings]
  );

  async function runAction(
    key: string,
    label: string,
    operation: () => Promise<RoundDetail>
  ): Promise<boolean> {
    if (round === null || busyAction !== "") {
      return false;
    }
    const transition = ++roundTransition.current;
    setBusyAction(key);
    setActionError("");
    let mutationError: string | undefined;
    let uncertainAnswerDelivery = false;
    try {
      try {
        await operation();
      } catch (error) {
        mutationError = error instanceof Error ? error.message : `${label}失败。`;
        uncertainAnswerDelivery =
          key.startsWith("answer:") && !(error instanceof WorkspaceApiError);
      }
      if (transition !== roundTransition.current) {
        return false;
      }
      if (mutationError !== undefined) {
        setActionError(mutationError);
      }
      if (uncertainAnswerDelivery) {
        return false;
      }
      const detail = await readRound(round.id);
      if (transition !== roundTransition.current) {
        return false;
      }
      applyRound(detail);
      if (mutationError !== undefined) {
        return false;
      }
      requestIds.current.delete(key);
      return true;
    } catch (error) {
      if (transition === roundTransition.current && mutationError === undefined) {
        setActionError(
          error instanceof Error ? error.message : `${label}失败。`
        );
      }
      return false;
    } finally {
      if (transition === roundTransition.current) {
        setBusyAction("");
      }
    }
  }

  async function submitAnswer(): Promise<void> {
    if (!round?.currentPrompt || !answer.trim()) {
      return;
    }
    const promptId = round.currentPrompt.id;
    const text = answer.trim();
    const submitted = await runAction(
      `answer:${promptId}:${text}`,
      "提交回答",
      () =>
        answerPrompt(round.id, promptId, {
          input: { mode: "text" },
          requestId: stableRequestId(
            `answer:${promptId}:${text}`,
            "answer"
          ),
          text
        })
    );
    if (submitted) {
      setAnswer("");
    }
  }

  if (round === null) {
    return (
      <section className="round-page">
        {loadError ? (
          <p className="notice notice--error" role="alert">{loadError}</p>
        ) : (
          <p className="loading-note" role="status">正在读取本轮面试…</p>
        )}
        <button className="button button--quiet" type="button" onClick={onBack}>
          返回面试列表
        </button>
      </section>
    );
  }

  const paused = round.status === "paused" || round.timing.pausedAt !== null;
  const elapsed = paused
    ? round.timing.roundElapsedMs
    : round.status === "ended"
      ? round.timing.roundElapsedMs
      : round.timing.roundElapsedMs + (clock - anchor.current.at);
  const reminderDue = isRoundReminderDue(round.timing, elapsed);
  const currentPrompt = round.currentPrompt;
  const isIntro = currentPrompt?.kind === "intro";
  const canRespond =
    currentPrompt !== null &&
    currentPrompt.status === "awaiting" &&
    !paused &&
    round.status !== "generating" &&
    round.status !== "needs_retry" &&
    round.status !== "ended";
  const canRecord = canRespond && currentPrompt.shownAt !== null;
  const recorderTransition = roundTransition.current;

  return (
    <section className="round-page" aria-labelledby="round-title">
      <header className="round-header">
        <div>
          <p className="section-kicker">
            {round.roundKind === "retest"
              ? `第 ${round.formalNumber} 轮重练`
              : `第 ${round.formalNumber} 轮`} ·{" "}
            {round.resumeVersion.versionNumber} 版简历
          </p>
          <h2 id="round-title">
            {currentPrompt?.topicId
              ? round.plan?.topics.find(
                  (topic) => topic.id === currentPrompt.topicId
                )?.title ?? "面试进行中"
              : "面试进行中"}
          </h2>
        </div>
        <div className="round-controls">
          <time className="round-clock" dateTime={`PT${Math.floor(elapsed / 1_000)}S`}>
            {formatElapsed(elapsed)}
          </time>
          <button
            className="button button--quiet"
            type="button"
            aria-label={paused ? "继续计时" : "暂停计时"}
            onClick={() =>
              void runAction(
                paused ? "resume" : "pause",
                paused ? "继续计时" : "暂停计时",
                () =>
                  controlRound(
                    round.id,
                    paused ? "resume" : "pause",
                    {
                      requestId: stableRequestId(
                        paused ? "resume" : "pause",
                        paused ? "resume-round" : "pause-round"
                      )
                    }
                  )
              )
            }
            disabled={busyAction !== "" || round.status === "ended"}
          >
            {busyAction === "pause" || busyAction === "resume"
              ? "处理中…"
              : paused
                ? "继续计时"
                : "暂停计时"}
          </button>
          <button className="text-button" type="button" onClick={onBack}>
            返回
          </button>
        </div>
      </header>

      {round.versionNotice.updated ? (
        <p className="round-version-note" role="status">
          {round.roundKind === "retest"
            ? `本轮使用简历 v${round.versionNotice.currentVersionNumber}，父轮为 v${round.versionNotice.previousVersionNumber}。`
            : `本轮使用简历 v${round.versionNotice.currentVersionNumber}，上一轮为 v${round.versionNotice.previousVersionNumber}。`}
        </p>
      ) : null}
      {reminderDue ? (
        <p className="round-reminder" role="status">
          本轮已进行约 60 分钟。可以收尾，也可以继续作答。
        </p>
      ) : null}
      {actionError ? (
        <p className="notice notice--error" role="alert">{actionError}</p>
      ) : null}
      {showError && currentPrompt?.shownAt === null ? (
        <section className="notice notice--error" role="alert">
          <p>{showError} 可以继续用文字回答，或重试记录展示时间。</p>
          <button
            className="button button--quiet"
            type="button"
            onClick={() => setShowRetryKey((current) => current + 1)}
            disabled={paused || busyAction !== ""}
          >
            重试记录题目展示
          </button>
        </section>
      ) : null}

      {round.status === "ended" ? (
        <ReportPanel
          focusTopicId={focusTopicId}
          round={round}
          onOpenRound={onOpenRound}
          onOpenSettings={onOpenSettings}
        />
      ) : round.status === "needs_retry" ? (
        <section className="retry-panel" aria-labelledby="retry-title">
          <div>
            <p className="section-kicker">生成未完成</p>
            <h3 id="retry-title">已提交的回答仍然保留</h3>
            <p>可以重试当前连接，或明确切换到其他模型后继续。</p>
          </div>
          <div className="retry-actions">
            <button
              className="button button--primary"
              type="button"
              onClick={() =>
                void runAction("advance", "重试生成", () =>
                  advanceRound(round.id)
                )
              }
              disabled={busyAction !== ""}
            >
              {busyAction === "advance" ? "正在重试…" : "重试生成"}
            </button>
            {routeChoices.length > 0 ? (
              <>
                <select
                  aria-label="切换模型"
                  value={
                    switchRoute
                      ? `${switchRoute.connectionId}\n${switchRoute.model}`
                      : ""
                  }
                  onChange={(event) => {
                    const [connectionId, model] =
                      event.target.value.split("\n");
                    if (connectionId && model) {
                      setSwitchRoute({ connectionId, model });
                    }
                  }}
                >
                  {routeChoices.map((choice) => (
                    <option
                      value={`${choice.connection.id}\n${choice.model}`}
                      key={`${choice.connection.id}:${choice.model}`}
                    >
                      {choice.connection.name} · {choice.model}
                    </option>
                  ))}
                </select>
                <button
                  className="button button--quiet"
                  type="button"
                  disabled={switchRoute === null || busyAction !== ""}
                  onClick={() => {
                    if (switchRoute === null) {
                      return;
                    }
                    void runAction(
                      "switch-route",
                      "切换模型",
                      async () => {
                        const routeKey =
                          `switch-round-route:${switchRoute.connectionId}:` +
                          switchRoute.model;
                        await switchRoundRoute(round.id, {
                          requestId: stableRequestId(
                            routeKey,
                            "switch-route"
                          ),
                          route: switchRoute
                        });
                        const refreshed = await readRound(round.id);
                        return advanceRound(refreshed.id);
                      }
                    );
                  }}
                >
                  {busyAction === "switch-route"
                    ? "正在切换…"
                    : "切换并继续"}
                </button>
              </>
            ) : null}
            <button
              className="text-button"
              type="button"
              onClick={onOpenSettings}
            >
              连接设置
            </button>
          </div>
        </section>
      ) : (
        <>
          <article className="prompt-panel">
            <div className="prompt-meta">
              <span>
                {isIntro
                  ? "自我介绍"
                  : currentPrompt?.kind === "follow_up"
                    ? `追问 ${currentPrompt.ordinal - 1}`
                    : "主问题"}
              </span>
              <span>{round.route.model}</span>
            </div>
            {round.status === "generating" ? (
              <p className="generation-note" role="status">正在准备下一问…</p>
            ) : (
              <h3 data-testid={isIntro ? undefined : "interview-question"}>
                {currentPrompt?.text}
              </h3>
            )}
            {currentPrompt?.answer ? (
              <p className="submitted-answer">{currentPrompt.answer.text}</p>
            ) : null}
          </article>

          <div className="answer-panel">
            <div
              className="answer-mode-switch"
              role="group"
              aria-label="输入方式"
            >
              <button
                className={
                  answerMode === "text"
                    ? "answer-mode answer-mode--active"
                    : "answer-mode"
                }
                type="button"
                aria-pressed={answerMode === "text"}
                onClick={() => setAnswerMode("text")}
              >
                文字回答
              </button>
              <button
                className={
                  answerMode === "voice"
                    ? "answer-mode answer-mode--active"
                    : "answer-mode"
                }
                type="button"
                aria-pressed={answerMode === "voice"}
                onClick={() => setAnswerMode("voice")}
                disabled={!canRecord}
              >
                语音回答
              </button>
            </div>
            {answerMode === "text" ? (
              <>
                <label className="field">
                  <span>回答</span>
                  <textarea
                    value={answer}
                    onChange={(event) => setAnswer(event.target.value)}
                    placeholder="按真实经历作答，提交后原文会保留。"
                    disabled={!canRespond}
                    rows={8}
                  />
                </label>
                <div className="answer-actions">
                  <button
                    className="button button--primary"
                    type="button"
                    onClick={() => void submitAnswer()}
                    disabled={
                      !canRespond || !answer.trim() || busyAction !== ""
                    }
                  >
                    {busyAction.startsWith("answer:")
                      ? "正在提交…"
                      : "提交回答"}
                  </button>
                </div>
              </>
            ) : currentPrompt ? (
              <Recorder
                key={currentPrompt.id}
                roundId={round.id}
                promptId={currentPrompt.id}
                disabled={!canRecord || busyAction !== ""}
                onAnswered={(detail) => {
                  if (recorderTransition !== roundTransition.current) {
                    return false;
                  }
                  roundTransition.current += 1;
                  applyRound(detail);
                  return true;
                }}
                onSwitchToText={() => {
                  if (recorderTransition === roundTransition.current) {
                    setAnswerMode("text");
                  }
                }}
                onOpenSettings={onOpenSettings}
              />
            ) : null}
            <div className="answer-secondary-actions">
              {currentPrompt && !isIntro ? (
                <button
                  className="button button--quiet"
                  type="button"
                  onClick={() =>
                    void runAction("skip", "跳过本题", () =>
                      skipPrompt(round.id, currentPrompt.id, {
                        requestId: stableRequestId("skip", "skip-prompt")
                      })
                    )
                  }
                  disabled={busyAction !== ""}
                >
                  {busyAction === "skip" ? "正在跳过…" : "跳过本题"}
                </button>
              ) : null}
              <button
                className="text-button text-button--danger"
                type="button"
                onClick={() => {
                  if (window.confirm("结束本轮并保留当前回答？")) {
                    void runAction("finish", "结束本轮", () =>
                      controlRound(round.id, "finish", {
                        requestId: stableRequestId("finish", "finish-round")
                      })
                    );
                  }
                }}
                disabled={busyAction !== ""}
              >
                结束本轮
              </button>
            </div>
          </div>
        </>
      )}

      <details className="round-history">
        <summary>已提交内容</summary>
        {round.answers.length === 0 ? (
          <p className="empty-note">还没有已提交回答。</p>
        ) : (
          <ol>
            {round.answers.map((item) => (
              <li key={item.id}>
                <p>{item.text}</p>
                <span>{formatElapsed(item.elapsedMs)}</span>
              </li>
            ))}
          </ol>
        )}
      </details>
    </section>
  );
}
