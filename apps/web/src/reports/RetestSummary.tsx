import type {
  ComparisonChildRound,
  ComparisonInputTiming,
  ReportStatus
} from "../../../../packages/contracts/src/index.js";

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

function formatDuration(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1_000));
  return `${String(Math.floor(totalSeconds / 60)).padStart(2, "0")}:${String(
    totalSeconds % 60
  ).padStart(2, "0")}`;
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
    <span>{score.toFixed(1)}</span>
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
          <span>{timing.inputMode === "text" ? "文字" : "语音"}</span>
          <span>{timing.answerCount} 题</span>
          <time dateTime={`PT${Math.floor(timing.elapsedMs / 1_000)}S`}>
            {formatDuration(timing.elapsedMs)}
          </time>
        </div>
      ))}
    </div>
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
    return <span className="comparison-status">本轮未结束</span>;
  }
  if (status === "ready") {
    return (
      <a className="comparison-report-link" href={roundHref(roundId)}>
        查看重练报告
      </a>
    );
  }
  return (
    <span className={`comparison-status comparison-status--${status}`}>
      {REPORT_STATUS_LABELS[status]}
    </span>
  );
}

export function RetestSummary({
  child
}: {
  child: ComparisonChildRound;
}) {
  const interviewModels = child.models.interviewModels
    .map((model) => model.model)
    .join(" → ");
  const assessmentModel = child.models.assessmentModel?.model ?? null;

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
            {assessmentModel || interviewModels ? (
              <span title={`对话模型：${interviewModels}`}>
                {assessmentModel ?? interviewModels}
              </span>
            ) : (
              <EmptyValue label="暂无模型" />
            )}
          </dd>
        </div>
        <div>
          <dt>输入用时</dt>
          <dd>
            <TimingValues timings={child.inputTimings} />
          </dd>
        </div>
      </dl>

      <div className="comparison-table-wrap">
        <table className="comparison-child-table">
          <caption>源题对比</caption>
          <thead>
            <tr>
              <th scope="col">源题</th>
              <th scope="col">父轮</th>
              <th scope="col">子轮</th>
              <th scope="col">弱项与证据</th>
            </tr>
          </thead>
          <tbody>
            {child.topics.map((topic) => {
              const gaps = [...topic.parentGaps, ...topic.childGaps];
              return (
                <tr key={topic.topicId}>
                  <th scope="row">{topic.title}</th>
                  <td>
                    <a href={roundHref(child.parentRoundId, topic.topicId)}>
                      父轮
                    </a>
                    <ScoreValue score={topic.parentScore} />
                  </td>
                  <td>
                    <a href={roundHref(child.roundId, topic.topicId)}>子轮</a>
                    <ScoreValue score={topic.childScore} />
                  </td>
                  <td>
                    {gaps.length === 0 ? (
                      <EmptyValue label="暂无弱项" />
                    ) : (
                      <span>{gaps.join("；")}</span>
                    )}
                    <div className="comparison-evidence-links">
                      {topic.parentEvidence.length > 0 ? (
                        <a
                          className="comparison-evidence-link"
                          href={roundHref(child.parentRoundId, topic.topicId)}
                        >
                          查看父轮证据
                        </a>
                      ) : null}
                      {topic.childEvidence.length > 0 ? (
                        <a
                          className="comparison-evidence-link"
                          href={roundHref(child.roundId, topic.topicId)}
                        >
                          查看子轮证据
                        </a>
                      ) : null}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </article>
  );
}
