import { useEffect, useId, useMemo, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  CalendarDays,
  ChevronDown,
  ChevronRight,
  Clock3,
  FileText,
  ListChecks,
  ListFilter,
  Plus,
  RotateCcw,
  Search,
  TrendingUp
} from "lucide-react";

import type {
  ComparisonChildRound,
  ComparisonFormalRound,
  Interview,
  ReportStatus,
  ResumeSummary,
  RoundComparison,
  RoundDetail
} from "../../../../packages/contracts/src/index.js";
import { listInterviews, listRounds } from "../interviews/api.js";
import { readComparison } from "../reports/api.js";
import { score100 } from "../reports/score.js";
import "./Dashboard.css";

interface DashboardProps {
  resumes: ResumeSummary[];
  navigate: (path: string) => void;
  reportsOnly: boolean;
}

interface LoadedInterview {
  interview: Interview;
  rounds: RoundDetail[];
  comparison: RoundComparison | null;
}

type LoadState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | {
      status: "ready";
      interviews: LoadedInterview[];
      partialFailure: boolean;
    };

type ComparisonRound = ComparisonFormalRound | ComparisonChildRound;

interface DashboardRecord {
  interview: Interview;
  round: RoundDetail;
  summary: ComparisonRound | null;
}

interface TrendPoint {
  id: string;
  date: string;
  fullDate: string;
  score: number;
}

const ROUND_STATUS_LABELS: Record<RoundDetail["status"], string> = {
  awaiting_intro: "等待自我介绍",
  awaiting_answer: "进行中",
  ended: "已结束",
  generating: "正在生成",
  needs_retry: "需要重试",
  paused: "已暂停"
};

const REPORT_STATUS_LABELS: Record<ReportStatus, string> = {
  pending: "待生成",
  generating: "生成中",
  ready: "已就绪",
  failed: "生成失败"
};

const PERIOD_OPTIONS = [4, 6, 8] as const;
const DETAIL_BATCH_SIZE = 4;

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function companyName(interview: Interview): string {
  const company = interview.company?.trim();
  return company ? company : "个人练习";
}

function roundLabel(round: RoundDetail): string {
  return round.roundKind === "retest"
    ? `第 ${round.formalNumber} 轮重练`
    : `第 ${round.formalNumber} 轮`;
}

function recordTimestamp(record: DashboardRecord): number {
  return record.round.updatedAt ?? record.round.createdAt;
}

function recordEndTimestamp(record: DashboardRecord): number {
  return record.round.endedAt ?? record.round.updatedAt ?? record.round.createdAt;
}

function formatDuration(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1_000));
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value: number): string => String(value).padStart(2, "0");
  return hours > 0
    ? `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`
    : `${pad(minutes)}:${pad(seconds)}`;
}

function formatTableDate(timestamp: number): string {
  const date = new Date(timestamp);
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}

function formatChartDate(timestamp: number): string {
  const date = new Date(timestamp);
  return `${String(date.getMonth() + 1).padStart(2, "0")}/${String(
    date.getDate()
  ).padStart(2, "0")}`;
}

function formatFullDate(timestamp: number): string {
  const date = new Date(timestamp);
  return `${date.getFullYear()}/${String(date.getMonth() + 1).padStart(
    2,
    "0"
  )}/${String(date.getDate()).padStart(2, "0")}`;
}

function resumeLabelForRound(
  round: RoundDetail,
  resumes: readonly ResumeSummary[]
): string {
  const resume = resumes.find(
    (item) => item.id === round.resumeVersion.resumeId
  );
  return resume?.name ?? `${round.resumeVersion.versionNumber} 版简历`;
}

function questionProgress(round: RoundDetail): {
  done: number;
  total: number;
} {
  const topics = round.plan?.topics;
  if (topics && topics.length > 0) {
    return {
      done: topics.filter(
        (topic) => topic.status === "answered" || topic.status === "skipped"
      ).length,
      total: topics.length
    };
  }
  const questions = round.prompts.filter((prompt) => prompt.kind !== "follow_up");
  return {
    done: questions.filter(
      (prompt) => prompt.status === "answered" || prompt.status === "skipped"
    ).length,
    total: questions.length
  };
}

function comparisonSummaryMap(
  comparison: RoundComparison | null
): Map<string, ComparisonRound> {
  const summaries = new Map<string, ComparisonRound>();
  if (!comparison) {
    return summaries;
  }
  for (const formal of comparison.formalRounds) {
    summaries.set(formal.roundId, formal);
    for (const child of formal.children) {
      summaries.set(child.roundId, child);
    }
  }
  return summaries;
}

function monogram(company: string, role: string): string {
  const source = company.trim() || role.trim() || "面";
  return Array.from(source)[0]?.toUpperCase() ?? "面";
}

function logoTone(value: string): number {
  let hash = 0;
  for (const character of value) {
    hash = (hash * 31 + character.codePointAt(0)!) % 997;
  }
  return Math.abs(hash) % 5;
}

function scoreLabel(record: DashboardRecord): string {
  if (record.round.status !== "ended") {
    return ROUND_STATUS_LABELS[record.round.status];
  }
  const status = record.summary?.reportStatus;
  if (!status) {
    return "—";
  }
  if (status === "ready") {
    const score = record.summary?.averageScore;
    return score === null || score === undefined
      ? "已就绪"
      : String(score100(score));
  }
  return REPORT_STATUS_LABELS[status];
}

function BlueprintArtwork() {
  const rawId = useId();
  const uid = rawId.replace(/[^a-zA-Z0-9_-]/g, "");
  const lines = Array.from({ length: 25 }, (_, index) => index - 12);
  const mesh = Array.from({ length: 11 }, (_, index) => (index + 1) * 8);
  const pins = Array.from({ length: 19 }, (_, index) => index);

  return (
    <svg
      className="ia-blueprint"
      viewBox="0 0 360 240"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id={`glass-${uid}`} x2="1" y2=".8">
          <stop stopColor="#f9fdff" />
          <stop offset="1" stopColor="#b5d3ff" />
        </linearGradient>
        <linearGradient id={`core-${uid}`} x2="1" y2=".4">
          <stop stopColor="#76b4ff" />
          <stop offset=".65" stopColor="#2762ff" />
          <stop offset="1" stopColor="#649dff" />
        </linearGradient>
        <linearGradient id={`edge-${uid}`}>
          <stop stopColor="#88b6ff" />
          <stop offset=".5" stopColor="#aacfff" />
          <stop offset=".51" stopColor="#6c9dff" />
          <stop offset="1" stopColor="#d8ebff" />
        </linearGradient>
        <g
          id={`slab-${uid}`}
          stroke="#427efa"
          strokeLinejoin="round"
          strokeWidth="1"
        >
          <path
            fill={`url(#edge-${uid})`}
            d="M-96 48v14l96 48 96-48V48L0 96Z"
          />
          <g strokeWidth=".65">
            {pins.map((index) => (
              <path
                key={`pin-${index}`}
                d={`M${-93 + index * 5} ${50 + index * 2.5}v10M${
                  93 - index * 5
                } ${50 + index * 2.5}v10`}
              />
            ))}
          </g>
          <path
            fill={`url(#glass-${uid})`}
            d="M0 0 96 48 0 96-96 48Z"
          />
          <g strokeWidth=".5" opacity=".55">
            {mesh.map((x, index) => (
              <path
                key={`mesh-${index}`}
                d={`M${x} ${x / 2}l-96 48M${-x} ${x / 2}l96 48`}
              />
            ))}
          </g>
        </g>
      </defs>
      <g stroke="#709bfc" opacity=".25" strokeWidth=".7" transform="translate(2 4)">
        {lines.map((line) => (
          <path
            key={`line-${line}`}
            d={`M-180 ${line * 24}l540 270M-180 ${line * 24}l540 -270`}
          />
        ))}
      </g>
      <g stroke="#5987f8" strokeWidth="1">
        <path
          d="M108 118 47 148H9M240 67l63-31h37M266 141l42 21h46M121 179l-46 23H36"
          opacity=".72"
        />
        <path d="M80 60v12m-6-6h12M303 195v12m-6-6h12M111 12v10m-5-5h10M335 93v10m-5-5h10" />
        <g fill="#fff">
          <circle cx="47" cy="148" r="3" />
          <circle cx="303" cy="36" r="3" />
          <circle cx="308" cy="162" r="3" />
          <circle cx="75" cy="202" r="3" />
        </g>
      </g>
      <g transform="translate(189 19)">
        <path
          d="M0 90 111 145.5 0 201-111 145.5Z"
          fill="#80a7ff"
          opacity=".18"
        />
        <use href={`#slab-${uid}`} y="84" />
        <path
          d="M0 84 96 132 0 180-96 132Z"
          fill="#6194ff"
          opacity=".24"
        />
        <g transform="translate(0 42)" stroke="#215aff" strokeLinejoin="round">
          <path
            d="M-96 48v14l96 48 96-48V48L0 96Z"
            fill="#174ce2"
          />
          <path d="M-96 48v14l96 48V96Z" fill="#5183ff" />
          <g stroke="#aecfff" strokeWidth=".7">
            {pins.map((index) => (
              <path
                key={`core-pin-${index}`}
                d={`M${-93 + index * 5} ${50 + index * 2.5}v10M${
                  93 - index * 5
                } ${50 + index * 2.5}v10`}
              />
            ))}
          </g>
          <path
            d="M0 0 96 48 0 96-96 48Z"
            fill={`url(#core-${uid})`}
          />
          <g stroke="#cce7ff" opacity=".7" strokeWidth=".55">
            {mesh.map((x, index) => (
              <path
                key={`core-mesh-${index}`}
                d={`M${x} ${x / 2}l-96 48M${-x} ${x / 2}l96 48`}
              />
            ))}
          </g>
        </g>
        <g stroke="#528cfe" strokeDasharray="3 3">
          <path d="M-96 34v111M96 34v111M0 96v99" />
        </g>
        <use href={`#slab-${uid}`} opacity=".94" />
        <path
          d="M0 12 72 48 0 84-72 48Z"
          stroke="#2563ff"
          strokeWidth="1.1"
        />
        <g
          fill="#245eff"
          transform="translate(0 48) scale(1 .5) rotate(-45) translate(-30 -30)"
        >
          <path d="M4 17 16 10v36L4 53zM24 10 36 3v36l-12 7zM44 17l12-7v36l-12 7z" />
        </g>
        <g fill="#2461ff">
          <circle cy="0" r="2.4" />
          <circle cx="-96" cy="48" r="2.4" />
          <circle cx="96" cy="48" r="2.4" />
          <circle cy="96" r="2.4" />
        </g>
      </g>
    </svg>
  );
}

function TrendChart({ points }: { points: readonly TrendPoint[] }) {
  const rawId = useId();
  const uid = rawId.replace(/[^a-zA-Z0-9_-]/g, "");
  const width = 300;
  const height = 176;
  const left = 28;
  const right = 10;
  const top = 14;
  const bottom = 29;
  const plotWidth = width - left - right;
  const plotHeight = height - top - bottom;
  const y = (score: number): number =>
    top +
    ((100 - clamp(score100(score), 20, 100)) / 80) * plotHeight;
  const coordinates = points.map((point, index) => ({
    ...point,
    x:
      points.length === 1
        ? left + plotWidth / 2
        : left + (index / (points.length - 1)) * plotWidth,
    y: y(point.score)
  }));
  let linePath = "";
  if (coordinates.length > 0) {
    linePath = `M${coordinates[0]!.x} ${coordinates[0]!.y}`;
    for (let index = 1; index < coordinates.length; index += 1) {
      const previous = coordinates[index - 1]!;
      const current = coordinates[index]!;
      const dx = (current.x - previous.x) * 0.4;
      linePath += ` C${previous.x + dx} ${previous.y} ${
        current.x - dx
      } ${current.y} ${current.x} ${current.y}`;
    }
  }
  const last = coordinates[coordinates.length - 1];
  const first = coordinates[0];
  const areaPath =
    coordinates.length > 1 && last && first
      ? `${linePath} L${last.x} ${top + plotHeight} L${
          first.x
        } ${top + plotHeight} Z`
      : "";
  const accessibleLabel = `最近 ${points.length} 轮评分 ${points
    .map((point) => score100(point.score))
    .join("、")}`;

  return (
    <svg
      className="ia-trend"
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={accessibleLabel}
    >
      <defs>
        <linearGradient id={`shade-${uid}`} x1="0" y1="0" x2="0" y2="1">
          <stop stopColor="#3775ff" stopOpacity=".22" />
          <stop offset="1" stopColor="#3775ff" stopOpacity=".01" />
        </linearGradient>
      </defs>
      {[5, 4, 3, 2, 1].map((value) => {
        const tickY = y(value);
        return (
          <g key={value}>
            <text x="2" y={tickY + 4}>
              {score100(value)}
            </text>
            <path
              d={`M${left - 4} ${tickY}H${width - right}`}
              stroke="#e2e7ef"
              strokeDasharray="3 3"
            />
          </g>
        );
      })}
      {areaPath ? <path d={areaPath} fill={`url(#shade-${uid})`} /> : null}
      {linePath ? (
        <path
          d={linePath}
          fill="none"
          stroke="#316aff"
          strokeWidth="2.4"
        />
      ) : null}
      {coordinates.map((point, index) => {
        const isLatest = index === coordinates.length - 1;
        return (
          <g key={point.id}>
            <text
              x={point.x}
              y={height - 7}
              textAnchor="middle"
            >
              {point.date}
            </text>
            {isLatest ? (
              <circle
                cx={point.x}
                cy={point.y}
                r="9"
                fill="#316aff"
                opacity=".14"
              />
            ) : null}
            <circle
              cx={point.x}
              cy={point.y}
              r="3.7"
              stroke="#316aff"
              strokeWidth="2"
              fill={isLatest ? "#316aff" : "#ffffff"}
            >
              <title>{`${point.fullDate} · ${score100(point.score)} 分`}</title>
            </circle>
            <circle
              cx={point.x}
              cy={point.y}
              r="11"
              fill="transparent"
              pointerEvents="all"
            >
              <title>{`${point.fullDate} · ${score100(point.score)} 分`}</title>
            </circle>
          </g>
        );
      })}
    </svg>
  );
}

export function Dashboard({
  resumes,
  navigate,
  reportsOnly
}: DashboardProps) {
  const [loadState, setLoadState] = useState<LoadState>({ status: "loading" });
  const [reloadToken, setReloadToken] = useState(0);
  const [period, setPeriod] = useState<(typeof PERIOD_OPTIONS)[number]>(6);
  const [query, setQuery] = useState("");
  const [companyFilter, setCompanyFilter] = useState("");

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    setLoadState({ status: "loading" });

    void listInterviews()
      .then(async ({ interviews }) => {
        if (cancelled) {
          return;
        }
        let partialFailure = false;
        const loaded: LoadedInterview[] = [];

        for (
          let start = 0;
          start < interviews.length;
          start += DETAIL_BATCH_SIZE
        ) {
          if (cancelled) {
            return;
          }
          const batch = interviews.slice(start, start + DETAIL_BATCH_SIZE);
          const batchResults = await Promise.all(
            batch.map(async (interview) => {
              if (cancelled) {
                return null;
              }

              let rounds: RoundDetail[] = [];
              let comparison: RoundComparison | null = null;
              let batchPartialFailure = false;

              try {
                rounds = (await listRounds(interview.id)).rounds;
              } catch {
                batchPartialFailure = true;
              }

              if (cancelled) {
                return null;
              }

              try {
                comparison = await readComparison(
                  interview.id,
                  controller.signal
                );
              } catch (error: unknown) {
                if (
                  !(
                    error instanceof DOMException &&
                    error.name === "AbortError"
                  )
                ) {
                  batchPartialFailure = true;
                }
              }

              if (cancelled) {
                return null;
              }
              return {
                interview,
                rounds,
                comparison,
                partialFailure: batchPartialFailure
              };
            })
          );
          if (cancelled) {
            return;
          }
          for (const result of batchResults) {
            if (!result) {
              continue;
            }
            loaded.push({
              interview: result.interview,
              rounds: result.rounds,
              comparison: result.comparison
            });
            if (result.partialFailure) {
              partialFailure = true;
            }
          }
        }

        if (!cancelled) {
          setLoadState({
            status: "ready",
            interviews: loaded,
            partialFailure
          });
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setLoadState({
            status: "error",
            message: errorMessage(error, "无法读取面试记录。")
          });
        }
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [reloadToken]);

  const records = useMemo<DashboardRecord[]>(() => {
    if (loadState.status !== "ready") {
      return [];
    }
    return loadState.interviews
      .flatMap(({ interview, rounds, comparison }) => {
        const summaries = comparisonSummaryMap(comparison);
        return rounds.map((round) => ({
          interview,
          round,
          summary: summaries.get(round.id) ?? null
        }));
      })
      .sort((left, right) => recordTimestamp(right) - recordTimestamp(left));
  }, [loadState]);

  const activeRecord =
    records.find((record) => record.round.status !== "ended") ?? null;
  const featuredRecord = activeRecord ?? records[0] ?? null;
  const availableResumes = resumes.filter(
    (resume) => resume.archivedAt === null
  );
  const soleAvailableResume =
    availableResumes.length === 1 ? availableResumes[0]! : null;
  const newInterviewPath = soleAvailableResume
    ? `/new/${encodeURIComponent(soleAvailableResume.id)}`
    : "/resumes";
  const newInterviewLabel =
    availableResumes.length > 1
      ? "选择简历"
      : soleAvailableResume
        ? "新建面试"
        : "管理简历";
  const emptyResumeMeta =
    availableResumes.length > 1
      ? `共 ${availableResumes.length} 份可用简历`
      : soleAvailableResume?.name ?? "暂无可用简历";

  const formalReadyRecords = records
    .filter(
      (record) =>
        record.round.status === "ended" &&
        record.round.roundKind === "formal" &&
        record.round.parentRoundId === null &&
        record.summary?.reportStatus === "ready"
    )
    .sort((left, right) => recordEndTimestamp(left) - recordEndTimestamp(right));
  const latestReadyRecord = formalReadyRecords.findLast(
    record => record.interview.id === featuredRecord?.interview.id
  ) ?? null;
  const scoredRecords = formalReadyRecords.flatMap((record) => {
    const score = record.summary?.averageScore;
    return typeof score === "number" ? [{ record, score }] : [];
  });
  const latestScored = scoredRecords[scoredRecords.length - 1] ?? null;
  const previousScored = scoredRecords[scoredRecords.length - 2] ?? null;
  const latestAnalyticsRecord = latestScored?.record ?? null;
  const latestScore = latestScored?.score ?? null;
  const previousScore = previousScored?.score ?? null;
  const delta =
    latestScore !== null && previousScore !== null
      ? score100(latestScore) - score100(previousScore)
      : null;
  const deltaText =
    delta === null
      ? null
      : delta === 0
        ? "持平"
        : delta > 0
          ? `+${delta}`
          : String(delta);
  const chartPoints: TrendPoint[] = scoredRecords
    .slice(-period)
    .map(({ record, score }) => {
      const timestamp = recordEndTimestamp(record);
      return {
        id: record.round.id,
        date: formatChartDate(timestamp),
        fullDate: formatFullDate(timestamp),
        score
      };
    });

  const dimensions = latestAnalyticsRecord?.summary?.dimensions ?? [];
  const coverage = latestAnalyticsRecord?.summary?.coverage ?? null;
  const coverageText = coverage
    ? coverage.plannedTopics === null
      ? `有效覆盖 ${coverage.scoredQuestions} 题`
      : `有效覆盖 ${coverage.scoredQuestions}/${coverage.plannedTopics}`
    : "本轮覆盖";
  const weakDimensions = [...dimensions]
    .filter((dimension) => dimension.averageScore < 4)
    .sort((left, right) => left.averageScore - right.averageScore)
    .slice(0, 2);

  const baseRecords = reportsOnly
    ? records.filter((record) => record.round.status === "ended")
    : records;
  const companies = Array.from(
    new Set(baseRecords.map((record) => companyName(record.interview)))
  );
  const normalizedQuery = query.trim().toLowerCase();
  const filteredRecords = baseRecords.filter((record) => {
    const company = companyName(record.interview);
    if (companyFilter && company !== companyFilter) {
      return false;
    }
    if (!normalizedQuery) {
      return true;
    }
    const haystack = [
      company,
      record.interview.role,
      resumeLabelForRound(record.round, resumes)
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(normalizedQuery);
  });
  const tableRecords = reportsOnly
    ? filteredRecords
    : filteredRecords.slice(0, 6);
  const noRecords = baseRecords.length === 0;
  const noMatches = !noRecords && filteredRecords.length === 0;

  const headerDate = new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "long",
    day: "numeric",
    weekday: "long"
  }).format(new Date());

  const roundProgress = featuredRecord
    ? questionProgress(featuredRecord.round)
    : { done: 0, total: 0 };
  const progressText =
    roundProgress.total > 0
      ? activeRecord
        ? `第 ${Math.min(
            roundProgress.total,
            roundProgress.done + 1
          )}/${roundProgress.total} 题`
        : `已完成 ${roundProgress.done}/${roundProgress.total} 题`
      : null;
  const featuredCompany = featuredRecord
    ? companyName(featuredRecord.interview)
    : "";
  const heroStatusClass = !featuredRecord
    ? "ia-live ia-live--muted"
    : activeRecord
      ? featuredRecord.round.status === "paused" ||
        featuredRecord.round.status === "needs_retry"
        ? "ia-live ia-live--warn"
        : "ia-live"
      : "ia-live ia-live--done";
  const heroStatusText = !featuredRecord
    ? "开始练习"
    : activeRecord
      ? ROUND_STATUS_LABELS[featuredRecord.round.status]
      : "已结束";
  const heroSecondaryText = !featuredRecord
    ? "还没有面试记录"
    : activeRecord
      ? roundLabel(featuredRecord.round)
      : "最近面试";

  const tablePanel = (
    <section
      className={`ia-panel ${reportsOnly ? "ia-reports-panel" : "ia-recent"}`}
      aria-labelledby="ia-records-title"
    >
      <div className="ia-section-head">
        <h2 id="ia-records-title">
          {reportsOnly ? "复盘列表" : "最近面试"}
        </h2>
        {!noRecords ? (
          <div className="ia-tools">
            {reportsOnly ? (
              <label className="ia-search">
                <Search size={15} aria-hidden="true" />
                <input
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="搜索公司、岗位"
                  aria-label="搜索公司、岗位"
                />
              </label>
            ) : null}
            <label
              className={`ia-filter${companyFilter ? " is-filtered" : ""}`}
              title="筛选公司"
            >
              <ListFilter size={16} aria-hidden="true" />
              <span>{companyFilter || "筛选"}</span>
              <select
                aria-label="筛选公司"
                value={companyFilter}
                onChange={(event) => setCompanyFilter(event.target.value)}
              >
                <option value="">全部公司</option>
                {companies.map((company) => (
                  <option value={company} key={company}>
                    {company}
                  </option>
                ))}
              </select>
            </label>
            {!reportsOnly ? (
              <>
                <i aria-hidden="true" />
                <button
                  className="ia-btn ia-btn--quiet"
                  type="button"
                  onClick={() => navigate("/interviews")}
                >
                  查看全部
                  <ArrowUpRight size={15} aria-hidden="true" />
                </button>
              </>
            ) : null}
          </div>
        ) : null}
      </div>
      <table className="ia-table">
        <caption className="ia-sr-only">
          {reportsOnly ? "面试复盘记录" : "最近面试记录"}
        </caption>
        <thead>
          <tr>
            <th scope="col">公司 / 岗位</th>
            <th scope="col" className="ia-col-round">
              轮次
            </th>
            <th scope="col" className="ia-col-date">
              面试日期
            </th>
            <th scope="col" className="ia-col-duration">
              用时
            </th>
            <th scope="col">评分</th>
            <th scope="col">
              <span className="ia-sr-only">操作</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {tableRecords.map((record) => {
            const company = companyName(record.interview);
            const tone = logoTone(company);
            const timestamp =
              record.round.endedAt ??
              record.round.updatedAt ??
              record.round.createdAt;
            const isReady = record.summary?.reportStatus === "ready";
            const actionText = reportsOnly
              ? isReady
                ? "查看复盘"
                : "查看记录"
              : null;
            return (
              <tr key={record.round.id}>
                <td>
                  <div className="ia-job">
                    <span
                      className={`ia-logo ia-logo--${tone}`}
                      aria-hidden="true"
                    >
                      {monogram(company, record.interview.role)}
                    </span>
                    <span>
                      <b>{company}</b>
                      <small>{record.interview.role}</small>
                    </span>
                  </div>
                </td>
                <td className="ia-col-round">{roundLabel(record.round)}</td>
                <td className="ia-col-date">{formatTableDate(timestamp)}</td>
                <td className="ia-col-duration">
                  {formatDuration(record.round.timing.roundElapsedMs)}
                </td>
                <td className="ia-score">{scoreLabel(record)}</td>
                <td className="ia-row-action">
                  <button
                    className={
                      reportsOnly
                        ? "ia-row-link"
                        : "ia-icon-button ia-row-link"
                    }
                    type="button"
                    onClick={() =>
                      navigate(
                        `/rounds/${encodeURIComponent(record.round.id)}`
                      )
                    }
                    aria-label={
                      actionText
                        ? `${actionText}：${company} ${record.interview.role} ${roundLabel(
                            record.round
                          )}`
                        : `打开 ${company} ${record.interview.role} ${roundLabel(
                            record.round
                          )}`
                    }
                  >
                    {actionText ? <span>{actionText}</span> : null}
                    <ChevronRight size={16} aria-hidden="true" />
                  </button>
                </td>
              </tr>
            );
          })}
          {tableRecords.length === 0 ? (
            <tr>
              <td colSpan={6}>
                <div className="ia-empty">
                  <h3>
                    {noMatches
                      ? "没有符合条件的面试记录"
                      : reportsOnly
                        ? "还没有复盘报告"
                        : "还没有面试记录"}
                  </h3>
                  <p>
                    {noMatches
                      ? "调整搜索或公司筛选后再查看。"
                      : reportsOnly
                        ? "完成一轮面试并生成复盘后，可在这里查看。"
                        : "从简历库选择一份简历，开始第一轮模拟面试。"}
                  </p>
                  {!noMatches ? (
                    <button
                      className="ia-btn ia-btn--primary"
                      type="button"
                      onClick={() => navigate(newInterviewPath)}
                    >
                      <Plus size={16} aria-hidden="true" />
                      {newInterviewLabel}
                    </button>
                  ) : null}
                </div>
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </section>
  );

  const loadingLabel = reportsOnly
    ? "正在读取复盘记录…"
    : "正在读取面试记录…";

  return (
    <div className="ia-dashboard">
      <header className="ia-dashboard-head">
        <div className="ia-title-group">
          {reportsOnly ? (
            <button
              className="ia-icon-button ia-back"
              type="button"
              aria-label="返回工作台"
              title="返回工作台"
              onClick={() => navigate("/home")}
            >
              <ArrowLeft size={18} aria-hidden="true" />
            </button>
          ) : null}
          <h1>{reportsOnly ? "复盘报告" : "工作台"}</h1>
          {!reportsOnly ? (
            <span className="ia-head-date">
              <CalendarDays size={15} aria-hidden="true" />
              {headerDate}
            </span>
          ) : null}
        </div>
        <button
          className="ia-btn ia-btn--primary"
          type="button"
          onClick={() => navigate(newInterviewPath)}
        >
          <Plus size={17} aria-hidden="true" />
          新建面试
        </button>
      </header>

      {loadState.status === "loading" ? (
        <section className="ia-panel ia-state-panel" aria-busy="true">
          <p role="status">{loadingLabel}</p>
        </section>
      ) : null}

      {loadState.status === "error" ? (
        <section className="ia-panel ia-state-panel" role="alert">
          <h2>
            {reportsOnly ? "无法读取复盘记录" : "无法读取面试记录"}
          </h2>
          <p>{loadState.message}</p>
          <button
            className="ia-btn ia-btn--outline"
            type="button"
            onClick={() => setReloadToken((value) => value + 1)}
          >
            重新读取
          </button>
        </section>
      ) : null}

      {loadState.status === "ready" && loadState.partialFailure ? (
        <p className="ia-notice" role="status">
          部分面试记录或复盘数据暂时无法读取。
        </p>
      ) : null}

      {loadState.status === "ready" && reportsOnly ? (
        <div className="ia-reports">{tablePanel}</div>
      ) : null}

      {loadState.status === "ready" && !reportsOnly ? (
        <div className="ia-grid">
          <div className="ia-left">
            <section className="ia-panel ia-hero" aria-labelledby="ia-hero-title">
              <BlueprintArtwork />
              <div className="ia-hero-copy">
                <div className="ia-hero-info">
                  <span className={heroStatusClass}>
                    <i aria-hidden="true" />
                    {heroStatusText}
                  </span>
                  <span>{heroSecondaryText}</span>
                </div>
                <h2 id="ia-hero-title">
                  {featuredRecord ? (
                    <>
                      {featuredCompany}
                      <span className="ia-mid" aria-hidden="true">
                        ·
                      </span>
                      {featuredRecord.interview.role}
                    </>
                  ) : (
                    "还没有面试记录"
                  )}
                </h2>
                <div className="ia-meta">
                  {featuredRecord && progressText ? (
                    <span>
                      <ListChecks size={16} aria-hidden="true" />
                      {progressText}
                    </span>
                  ) : null}
                  {featuredRecord ? (
                    <span>
                      <Clock3 size={16} aria-hidden="true" />
                      已用{" "}
                      {formatDuration(
                        featuredRecord.round.timing.roundElapsedMs
                      )}
                    </span>
                  ) : null}
                  <span>
                    <FileText size={16} aria-hidden="true" />
                    {featuredRecord
                      ? resumeLabelForRound(featuredRecord.round, resumes)
                      : emptyResumeMeta}
                  </span>
                </div>
                <div className="ia-hero-actions">
                  {activeRecord ? (
                    <>
                      <button
                        className="ia-btn ia-btn--primary"
                        type="button"
                        onClick={() =>
                          navigate(
                            `/rounds/${encodeURIComponent(activeRecord.round.id)}`
                          )
                        }
                      >
                        继续面试
                        <ArrowRight size={17} aria-hidden="true" />
                      </button>
                      <button
                        className="ia-btn ia-btn--outline"
                        type="button"
                        onClick={() =>
                          latestReadyRecord
                            ? navigate(`/rounds/${encodeURIComponent(latestReadyRecord.round.id)}`)
                            : navigate("/interviews")
                        }
                      >
                        {latestReadyRecord ? "上轮复盘" : "面试记录"}
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        className="ia-btn ia-btn--primary"
                        type="button"
                        onClick={() => navigate(newInterviewPath)}
                      >
                        <Plus size={17} aria-hidden="true" />
                        {newInterviewLabel}
                      </button>
                      {featuredRecord ? (
                        <button
                          className="ia-btn ia-btn--outline"
                          type="button"
                          onClick={() =>
                            latestReadyRecord
                              ? navigate(`/rounds/${encodeURIComponent(latestReadyRecord.round.id)}`)
                              : navigate(
                                  `/rounds/${encodeURIComponent(
                                    featuredRecord.round.id
                                  )}`
                                )
                          }
                        >
                          {latestReadyRecord ? "查看复盘" : "查看记录"}
                        </button>
                      ) : null}
                    </>
                  )}
                </div>
              </div>
            </section>
            {tablePanel}
          </div>

          <aside className="ia-panel ia-insight" aria-label="评分与能力分析">
            <section className="ia-insight-section">
              <div className="ia-row">
                <h2>评分趋势</h2>
                <label className="ia-select">
                  <select
                    aria-label="统计范围"
                    value={period}
                    onChange={(event) =>
                      setPeriod(
                        Number(
                          event.target.value
                        ) as (typeof PERIOD_OPTIONS)[number]
                      )
                    }
                  >
                    {PERIOD_OPTIONS.map((option) => (
                      <option value={option} key={option}>
                        近 {option} 轮
                      </option>
                    ))}
                  </select>
                  <ChevronDown size={14} aria-hidden="true" />
                </label>
              </div>
              {latestScored ? (
                <>
                  <div className="ia-big-score">
                    <strong>
                      {latestScore === null ? "—" : score100(latestScore)}
                    </strong>
                    <span>/ 100</span>
                    {deltaText ? (
                      <b
                        className={
                          delta !== null && delta < 0
                            ? "is-down"
                            : delta !== null && delta > 0
                              ? "is-up"
                              : "is-flat"
                        }
                      >
                        <TrendingUp size={16} aria-hidden="true" />
                        {deltaText}
                      </b>
                    ) : null}
                    {deltaText ? <small>较上轮</small> : null}
                  </div>
                  {chartPoints.length > 0 ? (
                    <TrendChart points={chartPoints} />
                  ) : (
                    <p className="ia-inline-empty">暂无可绘制的评分</p>
                  )}
                </>
              ) : (
                <div className="ia-insight-empty">
                  <h3>还没有评分趋势</h3>
                  <p>完成面试并生成复盘后，这里会显示真实评分变化。</p>
                </div>
              )}
            </section>

            <section className="ia-insight-section ia-skills">
              <div className="ia-row">
                <h2>能力分析</h2>
                <small>{coverageText}</small>
              </div>
              {dimensions.length > 0 ? (
                <>
                  <div className="ia-bars">
                    {dimensions.map((dimension) => {
                      const width = clamp(
                        score100(dimension.averageScore),
                        0,
                        100
                      );
                      return (
                        <div
                          className={
                            dimension.averageScore < 4
                              ? "ia-bar is-warn"
                              : "ia-bar"
                          }
                          key={dimension.id}
                          title={`${dimension.label} ${score100(
                            dimension.averageScore
                          )}`}
                        >
                          <span>{dimension.label}</span>
                          <span className="ia-track" aria-hidden="true">
                            <i style={{ width: `${width}%` }} />
                          </span>
                          <strong>{score100(dimension.averageScore)}</strong>
                        </div>
                      );
                    })}
                  </div>
                  <div className="ia-tip">
                    <span>待提升</span>
                    {weakDimensions.length > 0
                      ? weakDimensions
                          .map((dimension) => dimension.label)
                          .join("、")
                      : `暂无低于 ${score100(4)} 分的维度`}
                  </div>
                </>
              ) : (
                <div className="ia-insight-empty">
                  <h3>还没有能力分析</h3>
                  <p>报告生成后会按有效评分维度展示。</p>
                </div>
              )}
              <button
                className="ia-btn ia-btn--outline ia-btn--full"
                type="button"
                disabled={!latestAnalyticsRecord}
                onClick={() => {
                  if (latestAnalyticsRecord) {
                    navigate(
                      `/rounds/${encodeURIComponent(
                        latestAnalyticsRecord.round.id
                      )}/actions`
                    );
                  }
                }}
              >
                <RotateCcw size={16} aria-hidden="true" />
                薄弱项重练
              </button>
            </section>
          </aside>
        </div>
      ) : null}
    </div>
  );
}
