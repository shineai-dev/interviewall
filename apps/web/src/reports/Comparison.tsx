import { useEffect, useState, type ReactNode } from "react";

import type {
  ComparisonFormalRound,
  ComparisonInputTiming,
  ReportStatus,
  RoundComparison
} from "../../../../packages/contracts/src/index.js";
import { readComparison } from "./api.js";
import { RetestSummary } from "./RetestSummary.js";

interface ComparisonProps {
  interviewId: string;
  onClose: () => void;
}

const REPORT_STATUS_LABELS: Record<ReportStatus, string> = {
  failed: "报告失败",
  generating: "生成中",
  pending: "待生成",
  ready: "报告已就绪"
};

const INPUT_MODE_LABELS = {
  text: "文字",
  voice: "语音"
} as const;

function roundHref(roundId: string, topicId?: string): string {
  const base = `#/rounds/${encodeURIComponent(roundId)}`;
  return topicId
    ? `${base}/topic/${encodeURIComponent(topicId)}`
    : base;
}

function formatDuration(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1_000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(
    2,
    "0"
  )}`;
}

function EmptyValue({ label = "无数据" }: { label?: string }) {
  return (
    <span className="comparison-empty" aria-label={label}>
      —
    </span>
  );
}

function ScoreValue({ score }: { score: number | null }) {
  return score === null ? (
    <EmptyValue label="暂无分数" />
  ) : (
    <span>{score.toFixed(1)}</span>
  );
}

function reportStatus(
  status: ReportStatus | null,
  roundId: string,
  label: string
): ReactNode {
  if (status === null) {
    return <span className="comparison-status">本轮未结束</span>;
  }
  if (status === "ready") {
    return (
      <a className="comparison-report-link" href={roundHref(roundId)}>
        {label}
      </a>
    );
  }
  return (
    <span className={`comparison-status comparison-status--${status}`}>
      {REPORT_STATUS_LABELS[status]}
    </span>
  );
}

function TimingValues({
  timings
}: {
  timings: readonly ComparisonInputTiming[];
}) {
  if (timings.length === 0) {
    return <EmptyValue label="暂无计时" />;
  }
  return (
    <div className="comparison-input-timings">
      {timings.map((timing) => (
        <div key={timing.inputMode}>
          <span>{INPUT_MODE_LABELS[timing.inputMode]}</span>
          <span>{timing.answerCount} 题</span>
          <time dateTime={`PT${Math.floor(timing.elapsedMs / 1_000)}S`}>
            {formatDuration(timing.elapsedMs)}
          </time>
        </div>
      ))}
    </div>
  );
}

function CoverageValue({
  coverage
}: {
  coverage: ComparisonFormalRound["coverage"];
}) {
  if (coverage === null || coverage.plannedTopics === null) {
    return <EmptyValue label="覆盖率待定" />;
  }
  return (
    <span>
      {coverage.scoredQuestions} / {coverage.plannedTopics}
      {coverage.ratio === null
        ? null
        : ` · ${Math.round(coverage.ratio * 100)}%`}
    </span>
  );
}

function ModelValue({ round }: { round: ComparisonFormalRound }) {
  const assessment = round.models.assessmentModel;
  const interviewModels = round.models.interviewModels
    .map((model) => model.model)
    .join(" → ");
  if (assessment === null) {
    return interviewModels ? (
      <span title={`对话模型：${interviewModels}`}>{interviewModels}</span>
    ) : (
      <EmptyValue label="暂无模型" />
    );
  }
  return (
    <span title={`对话模型：${interviewModels}`}>
      {assessment.model}
      {interviewModels && interviewModels !== assessment.model ? (
        <small>评估</small>
      ) : null}
    </span>
  );
}

function TrendGraph({
  rounds
}: {
  rounds: readonly ComparisonFormalRound[];
}) {
  const width = Math.max(360, rounds.length * 132 + 72);
  const height = 176;
  const left = 34;
  const right = 22;
  const top = 24;
  const bottom = 38;
  const chartWidth = width - left - right;
  const chartHeight = height - top - bottom;
  const x = (index: number): number =>
    rounds.length === 1
      ? left + chartWidth / 2
      : left + (index / (rounds.length - 1)) * chartWidth;
  const y = (score: number): number =>
    top + ((5 - score) / 4) * chartHeight;
  const points = rounds.flatMap((round, index) =>
    round.averageScore === null
      ? []
      : [{ index, round, x: x(index), y: y(round.averageScore) }]
  );
  const lines = rounds.flatMap((round, index) => {
    const next = rounds[index + 1];
    if (round.averageScore === null || next?.averageScore == null) {
      return [];
    }
    return [
      {
        key: `${round.roundId}:${next.roundId}`,
        x1: x(index),
        x2: x(index + 1),
        y1: y(round.averageScore),
        y2: y(next.averageScore)
      }
    ];
  });

  return (
    <figure className="comparison-trend">
      <figcaption>
        正式轮均分趋势（1–5 分）。未评分轮次留空，不绘制为零。
      </figcaption>
      <svg
        aria-hidden="true"
        className="comparison-chart"
        viewBox={`0 0 ${width} ${height}`}
      >
        {[1, 2, 3, 4, 5].map((score) => (
          <g key={score}>
            <line
              className="comparison-chart-grid"
              x1={left}
              x2={width - right}
              y1={y(score)}
              y2={y(score)}
            />
            <text
              className="comparison-chart-axis"
              x={left - 10}
              y={y(score) + 4}
              textAnchor="end"
            >
              {score}
            </text>
          </g>
        ))}
        {lines.map((line) => (
          <line
            className="comparison-chart-line"
            key={line.key}
            x1={line.x1}
            x2={line.x2}
            y1={line.y1}
            y2={line.y2}
          />
        ))}
        {points.map((point) => (
          <g key={point.round.roundId}>
            <circle
              className="comparison-chart-point"
              cx={point.x}
              cy={point.y}
              data-testid="formal-score-point"
              r={5}
            />
            <text
              className="comparison-chart-value"
              x={point.x}
              y={point.y - 11}
              textAnchor="middle"
            >
              {point.round.averageScore!.toFixed(1)}
            </text>
          </g>
        ))}
        {rounds.map((round, index) => (
          <text
            className="comparison-chart-axis"
            key={round.roundId}
            x={x(index)}
            y={height - 12}
            textAnchor="middle"
          >
            第 {round.formalNumber} 轮
          </text>
        ))}
      </svg>
      {points.length === 0 ? (
        <p className="empty-note">暂无可绘制的正式轮分数。</p>
      ) : null}
    </figure>
  );
}

function FormalTable({
  comparison
}: {
  comparison: RoundComparison;
}) {
  const rounds = comparison.formalRounds;
  return (
    <div className="comparison-table-wrap">
      <table className="comparison-table">
        <caption>正式轮并行对比</caption>
        <thead>
          <tr>
            <th scope="col">指标</th>
            {rounds.map((round) => (
              <th key={round.roundId} scope="col">
                第 {round.formalNumber} 轮
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr>
            <th scope="row">报告状态</th>
            {rounds.map((round) => (
              <td key={round.roundId}>
                {reportStatus(
                  round.reportStatus,
                  round.roundId,
                  `查看第 ${round.formalNumber} 轮报告`
                )}
              </td>
            ))}
          </tr>
          <tr>
            <th scope="row">已答均分</th>
            {rounds.map((round) => (
              <td key={round.roundId}>
                <ScoreValue score={round.averageScore} />
              </td>
            ))}
          </tr>
          <tr>
            <th scope="row">覆盖率</th>
            {rounds.map((round) => (
              <td key={round.roundId}>
                <CoverageValue coverage={round.coverage} />
              </td>
            ))}
          </tr>
          <tr>
            <th scope="row">简历版本</th>
            {rounds.map((round) => (
              <td key={round.roundId}>
                v{round.resumeVersion.versionNumber}
              </td>
            ))}
          </tr>
          <tr>
            <th scope="row">模型</th>
            {rounds.map((round) => (
              <td key={round.roundId}>
                <ModelValue round={round} />
              </td>
            ))}
          </tr>
          <tr>
            <th scope="row">输入用时</th>
            {rounds.map((round) => (
              <td key={round.roundId}>
                <TimingValues timings={round.inputTimings} />
              </td>
            ))}
          </tr>
          {comparison.commonDimensions.map((dimension) => (
            <tr key={dimension.id}>
              <th scope="row">{dimension.label}</th>
              {rounds.map((round) => {
                const value = round.dimensions.find(
                  (item) => item.id === dimension.id
                );
                return (
                  <td key={round.roundId}>
                    <ScoreValue score={value?.averageScore ?? null} />
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function TopicLinks({
  round
}: {
  round: ComparisonFormalRound;
}) {
  return (
    <section
      className="comparison-topics"
      aria-labelledby={`comparison-topics-${round.roundId}`}
    >
      <h4 id={`comparison-topics-${round.roundId}`}>
        第 {round.formalNumber} 轮题目与弱项
      </h4>
      {round.topics.length === 0 ? (
        <p className="empty-note">
          报告未就绪，暂不展示题目、分数或证据。
        </p>
      ) : (
        <ul>
          {round.topics.map((topic) => (
            <li key={topic.topicId}>
              <div>
                <a href={roundHref(round.roundId, topic.topicId)}>
                  第 {round.formalNumber} 轮 · {topic.title}
                </a>
                <ScoreValue score={topic.score} />
              </div>
              {topic.gaps.length > 0 ? (
                <p>弱项：{topic.gaps.join("；")}</p>
              ) : null}
              {topic.evidence.length > 0 ? (
                <a
                  className="comparison-evidence-link"
                  href={roundHref(round.roundId, topic.topicId)}
                >
                  查看 {topic.evidence.length} 条证据
                </a>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function RecurringGaps({
  comparison
}: {
  comparison: RoundComparison;
}) {
  if (comparison.recurringGaps.length === 0) {
    return null;
  }
  return (
    <section
      className="comparison-recurring-gaps"
      aria-labelledby="comparison-recurring-gaps-title"
    >
      <h4 id="comparison-recurring-gaps-title">重复出现的弱项</h4>
      <ul>
        {comparison.recurringGaps.map((gap) => (
          <li key={gap.text}>
            <strong>{gap.text}</strong>
            <div>
              {gap.occurrences.map((occurrence, index) => (
                <a
                  href={roundHref(occurrence.roundId, occurrence.topicId)}
                  key={`${occurrence.roundId}:${occurrence.topicId}:${index}`}
                >
                  第 {occurrence.formalNumber} 轮 · {occurrence.topicTitle}
                </a>
              ))}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function Comparison({
  interviewId,
  onClose
}: ComparisonProps) {
  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "error"; message: string }
    | { status: "ready"; comparison: RoundComparison }
  >({ status: "loading" });

  useEffect(() => {
    const controller = new AbortController();
    setState({ status: "loading" });
    void readComparison(interviewId, controller.signal)
      .then((comparison) => {
        if (!controller.signal.aborted) {
          setState({ comparison, status: "ready" });
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setState({
            message:
              error instanceof Error ? error.message : "无法读取多轮对比。",
            status: "error"
          });
        }
      });
    return () => controller.abort();
  }, [interviewId]);

  return (
    <section className="comparison-panel" aria-label="多轮对比">
      <header className="comparison-heading">
        <div>
          <p className="section-kicker">正式轮趋势与子轮复盘</p>
          <h3>多轮对比</h3>
        </div>
        <button className="text-button" type="button" onClick={onClose}>
          收起对比
        </button>
      </header>

      {state.status === "loading" ? (
        <p className="loading-note" role="status">
          正在汇总已保存的报告与轮次…
        </p>
      ) : null}
      {state.status === "error" ? (
        <p className="notice notice--error" role="alert">
          {state.message}
        </p>
      ) : null}
      {state.status === "ready" &&
      state.comparison.formalRounds.length === 0 ? (
        <p className="empty-note">还没有正式轮，暂无可对比的数据。</p>
      ) : null}
      {state.status === "ready" &&
      state.comparison.formalRounds.length > 0 ? (
        <>
          <TrendGraph rounds={state.comparison.formalRounds} />
          <FormalTable comparison={state.comparison} />
          <RecurringGaps comparison={state.comparison} />

          <div className="comparison-rounds">
            {state.comparison.formalRounds.map((round) => (
              <section
                className="comparison-formal-round"
                key={round.roundId}
                aria-labelledby={`comparison-formal-${round.roundId}`}
              >
                <header>
                  <div>
                    <p className="section-kicker">正式轮</p>
                    <h4 id={`comparison-formal-${round.roundId}`}>
                      第 {round.formalNumber} 轮
                    </h4>
                  </div>
                  {round.reportStatus === "ready" ? (
                    <a href={roundHref(round.roundId)}>查看完整报告</a>
                  ) : null}
                </header>
                <TopicLinks round={round} />
                {round.children.length > 0 ? (
                  <section
                    className="comparison-children"
                    aria-label={`第 ${round.formalNumber} 轮子轮次`}
                  >
                    <h4>按源题重练</h4>
                    {round.children.map((child) => (
                      <RetestSummary child={child} key={child.roundId} />
                    ))}
                  </section>
                ) : null}
              </section>
            ))}
          </div>
        </>
      ) : null}
    </section>
  );
}
