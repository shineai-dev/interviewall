import type {
  ComparisonChildRound,
  ReportEvidence,
  ReportStatus
} from "../../../../packages/contracts/src/index.js";
import {
  ComparisonInputTimings,
  ComparisonModelDetails
} from "./ComparisonDetails.js";
import { score100 } from "./score.js";

const REPORT_STATUS_LABELS: Record<ReportStatus, string> = {
  failed: "报告失败",
  generating: "生成中",
  pending: "待生成",
  ready: "报告已就绪"
};

function roundHref(roundId: string, topicId?: string): string {
  const base = `#/rounds/${encodeURIComponent(roundId)}`;
  return topicId
    ? `${base}/topic/${encodeURIComponent(topicId)}`
    : base;
}

function EmptyValue({ label }: { label: string }) {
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
    <span>{score100(score)}</span>
  );
}

function CoverageValue({
  coverage
}: {
  coverage: ComparisonChildRound["coverage"];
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

function Status({
  roundId,
  status
}: {
  roundId: string;
  status: ReportStatus | null;
}) {
  if (status === null) {
    return (
      <div className="comparison-status-actions">
        <span className="comparison-status">本轮未结束</span>
        <a href={roundHref(roundId)}>继续重练</a>
      </div>
    );
  }
  if (status === "ready") {
    return (
      <a className="comparison-report-link" href={roundHref(roundId)}>
        查看重练报告
      </a>
    );
  }
  return (
    <div className="comparison-status-actions">
      <span className={`comparison-status comparison-status--${status}`}>
        {REPORT_STATUS_LABELS[status]}
      </span>
      <a href={roundHref(roundId)}>查看重练详情</a>
    </div>
  );
}

function FeedbackCell({
  emptyLabel,
  evidence,
  evidenceLabel,
  gaps,
  roundId,
  topicId
}: {
  emptyLabel: string;
  evidence: readonly ReportEvidence[];
  evidenceLabel: string;
  gaps: readonly string[];
  roundId: string;
  topicId: string;
}) {
  return (
    <>
      {gaps.length === 0 ? (
        <EmptyValue label={emptyLabel} />
      ) : (
        <span>{gaps.join("；")}</span>
      )}
      {evidence.length > 0 ? (
        <a
          className="comparison-evidence-link"
          href={roundHref(roundId, topicId)}
        >
          {evidenceLabel}
        </a>
      ) : null}
    </>
  );
}

export function RetestSummary({
  child
}: {
  child: ComparisonChildRound;
}) {
  return (
    <article
      className="comparison-child"
      aria-labelledby={`comparison-child-${child.roundId}`}
    >
      <header>
        <div>
          <p className="section-kicker">子轮次</p>
          <h5 id={`comparison-child-${child.roundId}`}>
            {child.reportStatus === "ready" ? (
              <a href={roundHref(child.roundId)}>
                第 {child.formalNumber} 轮重练 ·{" "}
                {child.resumeVersion.versionNumber} 版简历
              </a>
            ) : (
              <>
                第 {child.formalNumber} 轮重练 ·{" "}
                {child.resumeVersion.versionNumber} 版简历
              </>
            )}
          </h5>
        </div>
        <Status roundId={child.roundId} status={child.reportStatus} />
      </header>

      <dl className="comparison-child-stats">
        <div>
          <dt>均分</dt>
          <dd>
            <ScoreValue score={child.averageScore} />
          </dd>
        </div>
        <div>
          <dt>覆盖</dt>
          <dd>
            <CoverageValue coverage={child.coverage} />
          </dd>
        </div>
        <div>
          <dt>模型</dt>
          <dd>
            <ComparisonModelDetails models={child.models} />
          </dd>
        </div>
        <div>
          <dt>输入用时</dt>
          <dd>
            <ComparisonInputTimings timings={child.inputTimings} />
          </dd>
        </div>
      </dl>

      <div className="comparison-table-wrap">
        <table className="comparison-child-table">
          <caption>源题对比</caption>
          <thead>
            <tr>
              <th scope="col">源题</th>
              <th scope="col">父轮评分</th>
              <th scope="col">重练评分</th>
              <th scope="col">父轮反馈</th>
              <th scope="col">重练反馈</th>
            </tr>
          </thead>
          <tbody>
            {child.topics.map((topic) => (
              <tr key={topic.topicId}>
                <th scope="row">{topic.title}</th>
                <td>
                  <a href={roundHref(child.parentRoundId, topic.topicId)}>
                    父轮来源
                  </a>
                  <ScoreValue score={topic.parentScore} />
                </td>
                <td>
                  <a href={roundHref(child.roundId, topic.topicId)}>
                    重练来源
                  </a>
                  <ScoreValue score={topic.childScore} />
                </td>
                <td className="comparison-feedback-cell">
                  <FeedbackCell
                    emptyLabel="父轮暂无反馈"
                    evidence={topic.parentEvidence}
                    evidenceLabel="查看父轮证据"
                    gaps={topic.parentGaps}
                    roundId={child.parentRoundId}
                    topicId={topic.topicId}
                  />
                </td>
                <td className="comparison-feedback-cell">
                  <FeedbackCell
                    emptyLabel="重练暂无反馈"
                    evidence={topic.childEvidence}
                    evidenceLabel="查看重练证据"
                    gaps={topic.childGaps}
                    roundId={child.roundId}
                    topicId={topic.topicId}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </article>
  );
}
