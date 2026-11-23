import { useEffect, useState } from "react";

import type {
  Interview,
  ResumeSummary,
  RoundDetail
} from "../../../../packages/contracts/src/index.js";
import { listInterviews, listRounds } from "./api.js";

interface InterviewWithRound {
  interview: Interview;
  latestRound: RoundDetail | null;
}

interface InterviewListProps {
  resumes: ResumeSummary[];
  onOpenRound: (roundId: string) => void;
  onStartNextRound: (interview: Interview, resume: ResumeSummary) => void;
  onOpenResumes: () => void;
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

export function InterviewList({
  resumes,
  onOpenRound,
  onStartNextRound,
  onOpenResumes
}: InterviewListProps) {
  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "error"; message: string }
    | { status: "ready"; interviews: InterviewWithRound[] }
  >({ status: "loading" });

  useEffect(() => {
    const controller = new AbortController();
    void listInterviews()
      .then(async ({ interviews }) => {
        const rows = await Promise.all(
          interviews.map(async (interview) => {
            try {
              const { rounds } = await listRounds(interview.id);
              return { interview, latestRound: rounds[0] ?? null };
            } catch {
              return { interview, latestRound: null };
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
            选择简历
          </button>
        </div>
      ) : null}
      {state.status === "ready" && state.interviews.length > 0 ? (
        <ol className="interview-list">
          {state.interviews.map(({ interview, latestRound }) => {
            const resume = resumeById.get(interview.resumeId);
            const canContinue =
              latestRound !== null && latestRound.status !== "ended";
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
                    {latestRound
                      ? STATUS_LABELS[latestRound.status]
                      : "未开始"}
                  </span>
                </div>
                {interview.jd ? (
                  <p className="interview-jd">{interview.jd}</p>
                ) : null}
                <div className="interview-card-actions">
                  {canContinue ? (
                    <button
                      className="button button--primary"
                      type="button"
                      onClick={() => onOpenRound(latestRound.id)}
                    >
                      继续第 {latestRound.formalNumber} 轮
                    </button>
                  ) : null}
                  {!canContinue && resume ? (
                    <button
                      className="button button--primary"
                      type="button"
                      onClick={() => onStartNextRound(interview, resume)}
                    >
                      开新一轮
                    </button>
                  ) : null}
                  {latestRound ? (
                    <button
                      className="button button--quiet"
                      type="button"
                      onClick={() => onOpenRound(latestRound.id)}
                    >
                      查看最近一轮
                    </button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ol>
      ) : null}
    </section>
  );
}
