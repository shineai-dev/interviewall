import { useEffect, useRef, useState } from "react";
import { FileText, Plus } from "lucide-react";

import type {
  Interview,
  ResumeSummary,
  RoundDetail
} from "../../../../packages/contracts/src/index.js";
import { Comparison } from "../reports/Comparison.js";
import { deleteInterview, listInterviews, listRounds } from "./api.js";
import "./interview-list.css";

interface InterviewWithRounds {
  interview: Interview;
  rounds: RoundDetail[];
}

interface InterviewListProps {
  resumes: ResumeSummary[];
  onOpenRound: (roundId: string) => void;
  onStartNextRound: (interview: Interview, resume: ResumeSummary) => void;
  onOpenResumes: () => void;
}

interface PendingInterviewDeletion {
  error: string;
  interviewId: string;
  requestId: string;
  role: string;
  status: "confirming" | "deleting";
}

const STATUS_LABELS: Record<RoundDetail["status"], string> = {
  awaiting_answer: "等待回答",
  awaiting_intro: "等待自我介绍",
  ended: "已结束",
  generating: "正在生成",
  needs_retry: "需要重试",
  paused: "已暂停"
};

function formatTime(timestamp: number): string {
  return new Intl.DateTimeFormat("zh-CN", {
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    month: "2-digit"
  }).format(timestamp);
}

interface FormalRoundGroup {
  formal: RoundDetail;
  retests: RoundDetail[];
}

function groupRounds(rounds: readonly RoundDetail[]): FormalRoundGroup[] {
  const formalRounds = rounds.filter(
    (round) => round.roundKind === "formal" && round.parentRoundId === null
  );
  return formalRounds.map((formal) => ({
    formal,
    retests: rounds.filter((round) => round.parentRoundId === formal.id)
  }));
}

function roundActionLabel(round: RoundDetail): string {
  if (round.roundKind === "retest") {
    return round.status === "ended" ? "查看重练" : "继续重练";
  }
  return round.status === "ended"
    ? `查看第 ${round.formalNumber} 轮`
    : `继续第 ${round.formalNumber} 轮`;
}

export function InterviewList({
  resumes,
  onOpenRound,
  onStartNextRound,
  onOpenResumes
}: InterviewListProps) {
  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "error"; message: string }
    | { status: "ready"; interviews: InterviewWithRounds[] }
  >({ status: "loading" });
  const [comparisonInterviewId, setComparisonInterviewId] = useState<
    string | null
  >(null);
  const [pendingDeletion, setPendingDeletion] =
    useState<PendingInterviewDeletion | null>(null);
  const deleteConfirmButton = useRef<HTMLButtonElement | null>(null);
  const deleteTrigger = useRef<HTMLButtonElement | null>(null);
  const deleteInFlight = useRef(false);

  useEffect(() => {
    if (pendingDeletion === null) {
      return;
    }
    deleteConfirmButton.current?.focus();
  }, [pendingDeletion?.interviewId, pendingDeletion?.status]);

  function openDeletion(
    interview: Interview,
    trigger: HTMLButtonElement
  ): void {
    deleteTrigger.current = trigger;
    deleteInFlight.current = false;
    setPendingDeletion({
      error: "",
      interviewId: interview.id,
      requestId: `delete-interview-${crypto.randomUUID()}`,
      role: interview.role,
      status: "confirming"
    });
  }

  function cancelDeletion(): void {
    const trigger = deleteTrigger.current;
    setPendingDeletion(null);
    window.requestAnimationFrame(() => {
      if (trigger?.isConnected) {
        trigger.focus();
      }
    });
  }

  async function confirmDeletion(): Promise<void> {
    if (
      pendingDeletion === null ||
      pendingDeletion.status === "deleting" ||
      deleteInFlight.current
    ) {
      return;
    }
    deleteInFlight.current = true;
    setPendingDeletion((current) =>
      current === null
        ? null
        : { ...current, error: "", status: "deleting" }
    );
    try {
      await deleteInterview(
        pendingDeletion.interviewId,
        { requestId: pendingDeletion.requestId }
      );
      setState((current) =>
        current.status === "ready"
          ? {
              interviews: current.interviews.filter(
                ({ interview }) =>
                  interview.id !== pendingDeletion.interviewId
              ),
              status: "ready"
            }
          : current
      );
      setComparisonInterviewId((current) =>
        current === pendingDeletion.interviewId ? null : current
      );
      setPendingDeletion(null);
    } catch (error) {
      setPendingDeletion((current) =>
        current === null
          ? null
          : {
              ...current,
              error:
                `删除面试失败：` +
                (error instanceof Error
                  ? error.message
                  : "未知错误") +
                "。当前面试和记录未改变，请稍后重试。",
              status: "confirming"
            }
      );
    } finally {
      deleteInFlight.current = false;
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    void listInterviews()
      .then(async ({ interviews }) => {
        const rows = await Promise.all(
          interviews.map(async (interview) => {
            try {
              const { rounds } = await listRounds(interview.id);
              return { interview, rounds };
            } catch {
              return { interview, rounds: [] };
            }
          })
        );
        if (!controller.signal.aborted) {
          setState({ interviews: rows, status: "ready" });
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setState({
            message:
              error instanceof Error ? error.message : "无法读取面试列表。",
            status: "error"
          });
        }
      });
    return () => controller.abort();
  }, []);

  const resumeById = new Map(resumes.map((resume) => [resume.id, resume]));

  return (
    <section className="interviews-page" aria-labelledby="interviews-title">
      <header className="page-accent">
        <div>
          <p className="section-kicker">模拟记录</p>
          <h2 id="interviews-title">面试</h2>
        </div>
        <button
          className="button button--quiet"
          type="button"
          onClick={onOpenResumes}
        >
          <FileText size={16} aria-hidden="true" />
          从简历开始
        </button>
      </header>

      {state.status === "loading" ? (
        <p className="loading-note" role="status">正在读取面试…</p>
      ) : null}
      {state.status === "error" ? (
        <p className="notice notice--error" role="alert">{state.message}</p>
      ) : null}
      {state.status === "ready" && state.interviews.length === 0 ? (
        <div className="empty-workspace">
          <h3>还没有面试记录</h3>
          <p>从简历库选择一份简历开始，首轮会先用自我介绍。</p>
          <button
            className="button button--primary"
            type="button"
            onClick={onOpenResumes}
          >
            <FileText size={16} aria-hidden="true" />
            选择简历
          </button>
        </div>
      ) : null}
      {state.status === "ready" && state.interviews.length > 0 ? (
        <ol className="interview-list">
          {state.interviews.map(({ interview, rounds }) => {
            const resume = resumeById.get(interview.resumeId);
            const groups = groupRounds(rounds);
            const latestFormal = groups[0]?.formal ?? null;
            const hasActiveFormal = rounds.some(
              (round) =>
                round.roundKind === "formal" && round.status !== "ended"
            );
            const activeRound =
              rounds.find((round) => round.status !== "ended") ?? null;
            const canStartNextRound =
              resume !== undefined &&
              !hasActiveFormal &&
              (latestFormal === null || latestFormal.status === "ended");
            const statusRound = activeRound ?? rounds[0] ?? null;
            return (
              <li className="interview-card" key={interview.id}>
                <div className="interview-card-main">
                  <div>
                    <span className="section-kicker">
                      {interview.company || "个人练习"}
                    </span>
                    <h3>{interview.role}</h3>
                    <p>
                      {resume?.name ?? "已绑定简历"} · 创建于{" "}
                      {formatTime(interview.createdAt)}
                    </p>
                  </div>
                  <span className="interview-status">
                    {statusRound
                      ? STATUS_LABELS[statusRound.status]
                      : "未开始"}
                  </span>
                </div>
                {interview.jd ? (
                  <p className="interview-jd">{interview.jd}</p>
                ) : null}
                {groups.length > 0 ? (
                  <ol className="interview-round-list">
                    {groups.map(({ formal, retests }) => (
                      <li className="interview-round-group" key={formal.id}>
                        <div className="interview-round-row">
                          <div>
                            <strong>第 {formal.formalNumber} 轮</strong>
                            <span>{formal.resumeVersion.versionNumber} 版简历</span>
                          </div>
                          <span className="interview-round-status">
                            {STATUS_LABELS[formal.status]}
                          </span>
                          <button
                            className={
                              formal.status === "ended"
                                ? "button button--quiet"
                                : "button button--primary"
                            }
                            type="button"
                            onClick={() => onOpenRound(formal.id)}
                          >
                            {roundActionLabel(formal)}
                          </button>
                        </div>
                        {retests.length > 0 ? (
                          <ol className="interview-retest-list">
                            {retests.map((retest) => (
                              <li className="interview-round-row" key={retest.id}>
                                <div>
                                  <strong>第 {retest.formalNumber} 轮重练</strong>
                                  <span>
                                    {retest.resumeVersion.versionNumber} 版简历
                                  </span>
                                </div>
                                <span className="interview-round-status">
                                  {STATUS_LABELS[retest.status]}
                                </span>
                                <button
                                  className={
                                    retest.status === "ended"
                                      ? "button button--quiet"
                                      : "button button--primary"
                                  }
                                  type="button"
                                  onClick={() => onOpenRound(retest.id)}
                                >
                                  {roundActionLabel(retest)}
                                </button>
                              </li>
                            ))}
                          </ol>
                        ) : null}
                      </li>
                    ))}
                  </ol>
                ) : null}
                <div className="interview-card-actions">
                  {groups.length > 0 ? (
                    <button
                      className="button button--quiet"
                      type="button"
                      aria-expanded={
                        comparisonInterviewId === interview.id
                      }
                      onClick={() =>
                        setComparisonInterviewId((current) =>
                          current === interview.id ? null : interview.id
                        )
                      }
                    >
                      {comparisonInterviewId === interview.id
                        ? "收起多轮对比"
                        : "多轮对比"}
                    </button>
                  ) : null}
                  {canStartNextRound ? (
                    <button
                      className="button button--primary"
                      type="button"
                      onClick={() => onStartNextRound(interview, resume)}
                    >
                      <Plus size={16} aria-hidden="true" />
                      开新一轮
                    </button>
                  ) : null}
                  <button
                    className="text-button text-button--danger"
                    type="button"
                    aria-expanded={
                      pendingDeletion?.interviewId === interview.id
                    }
                    onClick={(event) =>
                      openDeletion(interview, event.currentTarget)
                    }
                  >
                    删除面试
                  </button>
                </div>
                {pendingDeletion?.interviewId === interview.id ? (
                  <section
                    className="destructive-confirmation"
                    role="group"
                    aria-label="删除面试确认"
                  >
                    <div>
                      <strong>删除“{pendingDeletion.role}”？</strong>
                      <p>
                        将删除整场面试的所有轮次和重练。已经保存的简历版本会保留，此操作不能撤销。
                      </p>
                      {pendingDeletion.error ? (
                        <p className="destructive-confirmation__error" role="alert">
                          {pendingDeletion.error}
                        </p>
                      ) : null}
                    </div>
                    <div className="destructive-confirmation__actions">
                      <button
                        className="button button--quiet"
                        type="button"
                        onClick={cancelDeletion}
                        disabled={pendingDeletion.status === "deleting"}
                      >
                        取消删除面试
                      </button>
                      <button
                        className="button button--danger"
                        type="button"
                        ref={deleteConfirmButton}
                        onClick={() => void confirmDeletion()}
                        disabled={pendingDeletion.status === "deleting"}
                      >
                        {pendingDeletion.status === "deleting"
                          ? "正在删除…"
                          : "确认删除面试"}
                      </button>
                    </div>
                  </section>
                ) : null}
                {comparisonInterviewId === interview.id ? (
                  <Comparison
                    interviewId={interview.id}
                    onClose={() => setComparisonInterviewId(null)}
                  />
                ) : null}
              </li>
            );
          })}
        </ol>
      ) : null}
    </section>
  );
}
