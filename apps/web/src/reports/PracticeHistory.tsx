import { useId, useState, type ReactNode } from "react";

import type {
  PracticeAttempt,
  ReportDimensionScore,
  ReportPrompt
} from "../../../../packages/contracts/src/index.js";
import { score100 } from "./score.js";
import "./practice-history.css";

const SCORE_LEVELS = [5, 4, 3, 2, 1] as const;

const INPUT_MODE_LABELS: Record<PracticeAttempt["inputMode"], string> = {
  voice: "语音输入",
  text: "文字输入"
};

const DATE_TIME_FORMATTER = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false
});

interface HighlightRange {
  start: number;
  end: number;
}

function formatDateTime(timestamp: number): string {
  if (!Number.isFinite(timestamp)) {
    return "时间未知";
  }
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime())
    ? "时间未知"
    : DATE_TIME_FORMATTER.format(date);
}

function formatElapsed(elapsedMs: number): string {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) {
    return "—";
  }
  const totalSeconds = Math.round(elapsedMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0
    ? `${minutes} 分 ${String(seconds).padStart(2, "0")} 秒`
    : `${seconds} 秒`;
}

function clampScore(score: number): number {
  if (!Number.isFinite(score)) {
    return 1;
  }
  return Math.min(5, Math.max(1, score));
}

function scoreTopPercent(score: number): number {
  return ((5 - clampScore(score)) / 4) * 100;
}

function scoreLeftPercent(index: number, count: number): number {
  return count <= 1 ? 50 : (index / (count - 1)) * 100;
}

function scoreBarWidth(score: number): number {
  return (clampScore(score) / 5) * 100;
}

function deltaTone(delta: number): "up" | "down" | "flat" {
  if (delta > 0) {
    return "up";
  }
  if (delta < 0) {
    return "down";
  }
  return "flat";
}

function DeltaValue({ delta }: { delta: number }) {
  const tone = deltaTone(delta);
  if (delta === 0) {
    return (
      <strong className="practice-history__delta practice-history__delta--flat">
        持平
      </strong>
    );
  }
  return (
    <strong
      className={`practice-history__delta practice-history__delta--${tone}`}
    >
      {delta > 0 ? `+${delta}` : `-${Math.abs(delta)}`}
      <span className="practice-history__delta-unit"> 分</span>
    </strong>
  );
}

function collectEvidenceRanges(
  text: string,
  dimensions: readonly ReportDimensionScore[]
): HighlightRange[] {
  const ranges: HighlightRange[] = [];

  for (const dimension of dimensions) {
    for (const evidence of dimension.evidence) {
      const quote = evidence.quote;
      if (!quote) {
        continue;
      }

      let start = evidence.start;
      let end = evidence.end;
      const offsetMatches =
        Number.isInteger(start) &&
        Number.isInteger(end) &&
        start >= 0 &&
        end > start &&
        end <= text.length &&
        text.slice(start, end) === quote;

      if (!offsetMatches) {
        const foundAt = text.indexOf(quote);
        if (foundAt < 0) {
          continue;
        }
        start = foundAt;
        end = foundAt + quote.length;
      }

      ranges.push({ start, end });
    }
  }

  ranges.sort((a, b) => a.start - b.start || a.end - b.end);

  const merged: HighlightRange[] = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end) {
      last.end = Math.max(last.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

function renderAnswer(
  text: string,
  ranges: readonly HighlightRange[]
): ReactNode {
  if (ranges.length === 0) {
    return text;
  }

  const parts: ReactNode[] = [];
  let cursor = 0;

  ranges.forEach((range, index) => {
    if (range.start > cursor) {
      parts.push(text.slice(cursor, range.start));
    }
    parts.push(
      <mark
        className="practice-history__mark"
        key={`${range.start}-${range.end}-${index}`}
      >
        {text.slice(range.start, range.end)}
      </mark>
    );
    cursor = range.end;
  });

  if (cursor < text.length) {
    parts.push(text.slice(cursor));
  }
  return parts;
}

export function PracticeHistory({
  prompt,
  attempts
}: {
  prompt: ReportPrompt;
  attempts: PracticeAttempt[];
}) {
  const [selectedRequestId, setSelectedRequestId] = useState<string | null>(
    null
  );
  const [showOriginal, setShowOriginal] = useState(false);
  const baseId = useId();

  if (attempts.length === 0) {
    return null;
  }

  const matchedIndex =
    selectedRequestId === null
      ? -1
      : attempts.findIndex(
          (attempt) => attempt.requestId === selectedRequestId
        );
  const selectedIndex =
    matchedIndex >= 0 ? matchedIndex : attempts.length - 1;
  const selectedAttempt = attempts[selectedIndex];
  const selectedDisplayScore = score100(selectedAttempt.score);
  const isLatest = selectedIndex === attempts.length - 1;

  const originalScore =
    typeof prompt.score === "number" && Number.isFinite(prompt.score)
      ? prompt.score
      : null;
  const originalDisplayScore =
    originalScore === null ? null : score100(originalScore);
  const originalDelta =
    originalDisplayScore === null
      ? null
      : selectedDisplayScore - originalDisplayScore;

  const previousAttempt =
    selectedIndex > 0 ? attempts[selectedIndex - 1] : null;
  const previousDelta =
    previousAttempt === null
      ? null
      : selectedDisplayScore - score100(previousAttempt.score);

  const selectedDimensions = selectedAttempt.dimensions;
  const originalDimensions = prompt.dimensions ?? [];
  const originalText = prompt.answerText ?? "";
  const evidenceRanges = collectEvidenceRanges(
    selectedAttempt.text,
    selectedDimensions
  );

  const points = attempts.map((attempt, index) => ({
    requestId: attempt.requestId,
    score: attempt.score,
    x: scoreLeftPercent(index, attempts.length),
    y: scoreTopPercent(attempt.score)
  }));
  const linePoints = points.map((point) => `${point.x},${point.y}`).join(" ");
  const areaPoints =
    points.length > 1 ? `${linePoints} 100,100 0,100` : "";
  const trendSummary = attempts
    .map((attempt, index) => `第 ${index + 1} 次 ${score100(attempt.score)} 分`)
    .join("，");

  const titleId = `${baseId}-title`;
  const detailHeadingId = `${baseId}-selected`;
  const dimensionsHeadingId = `${baseId}-dimensions`;
  const answerHeadingId = `${baseId}-answer`;
  const originalPanelId = `${baseId}-original`;

  return (
    <section className="practice-history" aria-labelledby={titleId}>
      <header className="practice-history__head">
        <div>
          <p className="practice-history__eyebrow">独立重练</p>
          <h4 id={titleId}>历史对比</h4>
        </div>
        <span className="practice-history__count">
          {attempts.length} 次重练
        </span>
      </header>

      <figure className="practice-history__trend">
        <figcaption>
          <span>得分走势</span>
          <small>百分制</small>
        </figcaption>
        <div
          className="practice-history__plot"
          role="img"
          aria-label={`得分走势：${trendSummary}`}
        >
          <div className="practice-history__y-axis" aria-hidden="true">
            {SCORE_LEVELS.map((level) => (
              <span
                key={level}
                style={{ top: `${scoreTopPercent(level)}%` }}
              >
                {score100(level)}
              </span>
            ))}
          </div>
          <div className="practice-history__canvas" aria-hidden="true">
            <div className="practice-history__grid">
              {SCORE_LEVELS.map((level) => (
                <span
                  key={level}
                  style={{ top: `${scoreTopPercent(level)}%` }}
                />
              ))}
            </div>
            <svg
              className="practice-history__chart"
              viewBox="0 0 100 100"
              preserveAspectRatio="none"
              focusable="false"
            >
              {points.length > 1 ? (
                <polygon
                  className="practice-history__chart-area"
                  points={areaPoints}
                />
              ) : null}
              {points.length > 1 ? (
                <polyline
                  className="practice-history__chart-line"
                  points={linePoints}
                  vectorEffect="non-scaling-stroke"
                />
              ) : null}
            </svg>
            {points.map((point, index) => (
              <span
                key={`${point.requestId}-${index}`}
                className={`practice-history__point${
                  index === selectedIndex
                    ? " practice-history__point--active"
                    : ""
                }`}
                style={{ left: `${point.x}%`, top: `${point.y}%` }}
                title={`第 ${index + 1} 次重练：${score100(point.score)} 分`}
              />
            ))}
          </div>
        </div>
      </figure>

      <div
        className="practice-history__history"
        role="group"
        aria-label="切换重练记录"
      >
        {attempts.map((attempt, index) => {
          const active = index === selectedIndex;
          return (
            <button
              key={`${attempt.requestId}-${index}`}
              type="button"
              className={`practice-history__tab${
                active ? " practice-history__tab--active" : ""
              }`}
              aria-pressed={active}
              onClick={() => setSelectedRequestId(attempt.requestId)}
            >
              <span className="practice-history__tab-index">
                第 {index + 1} 次
              </span>
              <strong className="practice-history__tab-score">
                {score100(attempt.score)}
              </strong>
            </button>
          );
        })}
      </div>

      <article
        className="practice-history__detail"
        aria-labelledby={detailHeadingId}
      >
        <header className="practice-history__detail-head">
          <div className="practice-history__detail-heading">
            <div className="practice-history__detail-tags">
              <span
                className="practice-history__attempt-index"
                id={detailHeadingId}
              >
                第 {selectedIndex + 1} 次重练
              </span>
              {isLatest ? (
                <span className="practice-history__latest">最近一次</span>
              ) : null}
            </div>
            <p className="practice-history__meta">
              <span>{formatDateTime(selectedAttempt.createdAt)}</span>
              <span aria-hidden="true">·</span>
              <span>
                {INPUT_MODE_LABELS[selectedAttempt.inputMode] ??
                  selectedAttempt.inputMode}
              </span>
              <span aria-hidden="true">·</span>
              <span>用时 {formatElapsed(selectedAttempt.elapsedMs)}</span>
            </p>
          </div>
          <div
            className="practice-history__score"
            aria-label={`本次得分 ${selectedDisplayScore} 分`}
          >
            <strong>{selectedDisplayScore}</strong>
            <span>分</span>
          </div>
        </header>

        <dl className="practice-history__deltas">
          <div>
            <dt>较原答</dt>
            <dd>
              {originalDelta === null ? (
                <span className="practice-history__delta practice-history__delta--none">
                  原答暂无评分
                </span>
              ) : (
                <DeltaValue delta={originalDelta} />
              )}
              {originalDisplayScore !== null ? (
                <small>原答 {originalDisplayScore} 分</small>
              ) : null}
            </dd>
          </div>
          <div>
            <dt>较上次</dt>
            <dd>
              {previousDelta === null ? (
                <span className="practice-history__delta practice-history__delta--none">
                  首次重练
                </span>
              ) : (
                <DeltaValue delta={previousDelta} />
              )}
              {previousAttempt !== null ? (
                <small>上次 {score100(previousAttempt.score)} 分</small>
              ) : null}
            </dd>
          </div>
        </dl>

        <section
          className="practice-history__section"
          aria-labelledby={dimensionsHeadingId}
        >
          <div className="practice-history__section-head">
            <h5 id={dimensionsHeadingId}>维度评分</h5>
            <span className="practice-history__section-note">满分 100</span>
          </div>
          {selectedDimensions.length === 0 ? (
            <p className="practice-history__empty">本次暂无维度评分。</p>
          ) : (
            <ul className="practice-history__dimensions">
              {selectedDimensions.map((dimension, index) => {
                const quotes = dimension.evidence.filter(
                  (evidence) => evidence.quote.trim().length > 0
                );
                return (
                  <li
                    className="practice-history__dimension"
                    key={`${dimension.id}-${index}`}
                  >
                    <div className="practice-history__dimension-head">
                      <span className="practice-history__dimension-label">
                        {dimension.label}
                      </span>
                      <span
                        className="practice-history__track"
                        aria-hidden="true"
                      >
                        <i
                          style={{
                            width: `${scoreBarWidth(dimension.score)}%`
                          }}
                        />
                      </span>
                      <strong className="practice-history__dimension-score">
                        {score100(dimension.score)}
                      </strong>
                    </div>
                    {dimension.reason ? (
                      <p className="practice-history__reason">
                        {dimension.reason}
                      </p>
                    ) : null}
                    {quotes.length > 0 ? (
                      <div className="practice-history__evidence">
                        <span className="practice-history__evidence-label">
                          本次证据
                        </span>
                        {quotes.map((evidence, quoteIndex) => (
                          <blockquote
                            className="practice-history__quote"
                            key={`${evidence.start}-${evidence.end}-${quoteIndex}`}
                          >
                            {evidence.quote}
                          </blockquote>
                        ))}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <div className="practice-history__notes">
          <section className="practice-history__note practice-history__note--gaps">
            <h5>本次薄弱点</h5>
            {selectedAttempt.gaps.length === 0 ? (
              <p className="practice-history__empty">
                本次未指出明显薄弱点。
              </p>
            ) : (
              <ul>
                {selectedAttempt.gaps.map((gap, index) => (
                  <li key={index}>{gap}</li>
                ))}
              </ul>
            )}
          </section>
          {selectedAttempt.improvements.length > 0 ? (
            <section className="practice-history__note practice-history__note--improvements">
              <h5>改进建议</h5>
              <ul>
                {selectedAttempt.improvements.map((item, index) => (
                  <li key={index}>{item}</li>
                ))}
              </ul>
            </section>
          ) : null}
          {selectedAttempt.strengths.length > 0 ? (
            <section className="practice-history__note practice-history__note--strengths">
              <h5>本次亮点</h5>
              <ul>
                {selectedAttempt.strengths.map((item, index) => (
                  <li key={index}>{item}</li>
                ))}
              </ul>
            </section>
          ) : null}
        </div>

        <section
          className="practice-history__section"
          aria-labelledby={answerHeadingId}
        >
          <div className="practice-history__section-head">
            <div className="practice-history__answer-title">
              <h5 id={answerHeadingId}>本次原文</h5>
              {evidenceRanges.length > 0 ? (
                <span className="practice-history__section-note">
                  高亮为评分证据
                </span>
              ) : null}
            </div>
            <button
              type="button"
              className="practice-history__original-toggle"
              aria-expanded={showOriginal}
              aria-controls={showOriginal ? originalPanelId : undefined}
              onClick={() => setShowOriginal((open) => !open)}
            >
              {showOriginal ? "收起原答" : "对照原答"}
              {originalDisplayScore !== null ? (
                <span className="practice-history__toggle-score">
                  原答 {originalDisplayScore} 分
                </span>
              ) : null}
            </button>
          </div>
          <div className="practice-history__answers">
            <div className="practice-history__answer-card">
              <div className="practice-history__answer-card-head">
                <span className="practice-history__answer-label">
                  本次作答
                </span>
              </div>
              {selectedAttempt.text ? (
                <div className="practice-history__answer">
                  {renderAnswer(selectedAttempt.text, evidenceRanges)}
                </div>
              ) : (
                <p className="practice-history__empty">本次暂无作答原文。</p>
              )}
            </div>
            {showOriginal ? (
              <div
                className="practice-history__answer-card practice-history__answer-card--original"
                id={originalPanelId}
              >
                <div className="practice-history__answer-card-head">
                  <span className="practice-history__answer-label">原答</span>
                  <strong className="practice-history__original-score">
                    {originalDisplayScore !== null
                      ? `${originalDisplayScore} 分`
                      : "暂无评分"}
                  </strong>
                </div>
                {originalDimensions.length > 0 ? (
                  <ul
                    className="practice-history__original-dims"
                    aria-label="原答维度评分"
                  >
                    {originalDimensions.map((dimension, index) => (
                      <li key={`${dimension.id}-${index}`}>
                        <span>{dimension.label}</span>
                        <strong>{score100(dimension.score)}</strong>
                      </li>
                    ))}
                  </ul>
                ) : null}
                {originalText ? (
                  <div className="practice-history__answer practice-history__answer--original">
                    {originalText}
                  </div>
                ) : (
                  <p className="practice-history__empty">暂无原答原文。</p>
                )}
              </div>
            ) : null}
          </div>
        </section>
      </article>
    </section>
  );
}
