import { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ChevronLeft,
  ChevronRight,
  Eraser,
  History,
  RefreshCw,
  SearchX,
  Trash2,
  X
} from "lucide-react";

import type { CallDiagnostic } from "../../../../packages/contracts/src/index.js";
import { clearDiagnostics, readDiagnostics } from "./api.js";
import {
  filterDiagnostics,
  newestFirst,
  paginateDiagnostics,
  voiceFallbackChain,
  type DiagnosticCategoryFilter,
  type DiagnosticStatusFilter
} from "./diagnostics-state.js";
import "./DiagnosticsPage.css";
import "./DiagnosticsLinear.css";

const PAGE_SIZE = 20;
const CATEGORY_LABELS: Record<CallDiagnostic["category"], string> = {
  asr: "语音转写",
  model: "模型调用",
  tts: "语音朗读"
};
const STATUS_LABELS: Record<CallDiagnostic["status"], string> = {
  cancelled: "已取消",
  failed: "失败",
  success: "成功"
};
const PURPOSE_LABELS: Record<string, string> = {
  check: "连接检测",
  read_aloud: "题目朗读",
  intro: "自我介绍",
  models: "读取模型列表",
  plan: "面试计划",
  question: "面试提问",
  transcribe: "录音转写",
  synthesize: "题目朗读",
  report: "复盘报告",
  polish: "回答打磨",
  practice: "单题重练",
  resume: "简历优化"
};
const FULL_TIME_FORMATTER = new Intl.DateTimeFormat("zh-CN", {
  day: "2-digit",
  fractionalSecondDigits: 3,
  hour: "2-digit",
  hourCycle: "h23",
  minute: "2-digit",
  month: "2-digit",
  second: "2-digit",
  year: "numeric"
});
const SHORT_TIME_FORMATTER = new Intl.DateTimeFormat("zh-CN", {
  day: "2-digit",
  hour: "2-digit",
  hourCycle: "h23",
  minute: "2-digit",
  month: "2-digit",
  second: "2-digit"
});
const READ_TIME_FORMATTER = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  hourCycle: "h23",
  minute: "2-digit",
  second: "2-digit"
});

type LoadState =
  | { status: "loading" }
  | { status: "ready" }
  | { status: "error"; message: string };

function formatTimestamp(timestamp: number, compact: boolean): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) {
    return "时间无效";
  }
  return (compact ? SHORT_TIME_FORMATTER : FULL_TIME_FORMATTER).format(date);
}

function timestampAttribute(timestamp: number): string | undefined {
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function formatDuration(durationMs: number): string {
  return `${Math.max(0, durationMs).toLocaleString("zh-CN")} ms`;
}

function formatOptionalText(value: string): string {
  return value.trim() === "" ? "无" : value;
}

function formatPurpose(value: string): string {
  const purpose = value.trim();
  return purpose === "" ? "未注明用途" : PURPOSE_LABELS[purpose] ?? purpose;
}

function formatProvider(entry: CallDiagnostic): string {
  const provider = entry.provider.trim();
  const connectionName = entry.connectionName.trim();
  if (provider !== "" && connectionName !== "") {
    return `${provider} · ${connectionName}`;
  }
  return provider || connectionName || "未提供";
}

function formatTokens(value: number | null): string {
  return value === null ? "未提供" : value.toLocaleString("zh-CN");
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim() !== ""
    ? error.message
    : fallback;
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error || error instanceof DOMException) &&
    error.name === "AbortError"
  );
}

function voiceChainKey(entry: CallDiagnostic): string | null {
  if (
    entry.requestId === "" ||
    (entry.category !== "asr" && entry.category !== "tts")
  ) {
    return null;
  }
  return `${entry.category}\u0000${entry.requestId}`;
}

export function DiagnosticsPage() {
  const [entries, setEntries] = useState<CallDiagnostic[]>([]);
  const [loadState, setLoadState] = useState<LoadState>({ status: "loading" });
  const [refreshing, setRefreshing] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState("");
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(null);
  const [category, setCategory] =
    useState<DiagnosticCategoryFilter>("all");
  const [status, setStatus] = useState<DiagnosticStatusFilter>("all");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const requestVersion = useRef(0);
  const activeRequest = useRef<AbortController | null>(null);

  useEffect(() => {
    void loadEntries(false);
    return () => {
      requestVersion.current += 1;
      activeRequest.current?.abort();
      activeRequest.current = null;
    };
  }, []);

  async function loadEntries(showLoading: boolean): Promise<void> {
    const version = requestVersion.current + 1;
    requestVersion.current = version;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    setRefreshing(true);
    setStatusMessage("");
    if (showLoading) {
      setLoadState({ status: "loading" });
    }
    try {
      const loaded = newestFirst(await readDiagnostics(controller.signal));
      if (version !== requestVersion.current) {
        return;
      }
      setEntries(loaded);
      setLoadState({ status: "ready" });
      setLastUpdatedAt(Date.now());
      setSelectedId((current) =>
        current !== null && loaded.some((entry) => entry.id === current)
          ? current
          : null
      );
    } catch (error) {
      if (isAbortError(error) || version !== requestVersion.current) {
        return;
      }
      setLoadState({
        message: errorMessage(error, "无法读取调用诊断记录。"),
        status: "error"
      });
    } finally {
      if (version === requestVersion.current) {
        setRefreshing(false);
        if (activeRequest.current === controller) {
          activeRequest.current = null;
        }
      }
    }
  }

  async function confirmClear(): Promise<void> {
    const version = requestVersion.current + 1;
    requestVersion.current = version;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    setClearing(true);
    setClearError("");
    setStatusMessage("");
    try {
      const remaining = newestFirst(await clearDiagnostics(controller.signal));
      if (version !== requestVersion.current) {
        return;
      }
      const clearedCount = entries.length;
      setEntries(remaining);
      setSelectedId(null);
      setConfirmClearOpen(false);
      setPage(1);
      setLastUpdatedAt(Date.now());
      setLoadState({ status: "ready" });
      setStatusMessage(
        remaining.length === 0
          ? `已清空 ${clearedCount} 条调用诊断记录。`
          : `已清空可删除记录，当前仍有 ${remaining.length} 条。`
      );
    } catch (error) {
      if (isAbortError(error) || version !== requestVersion.current) {
        return;
      }
      setClearError(errorMessage(error, "无法清空调用诊断记录。"));
    } finally {
      if (version === requestVersion.current) {
        setClearing(false);
        if (activeRequest.current === controller) {
          activeRequest.current = null;
        }
      }
    }
  }

  const chainCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of entries) {
      const key = voiceChainKey(entry);
      if (key !== null) {
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    return counts;
  }, [entries]);

  const filtered = useMemo(
    () =>
      filterDiagnostics(entries, {
        category,
        query,
        status
      }),
    [category, entries, query, status]
  );
  const paginated = paginateDiagnostics(filtered, page, PAGE_SIZE);
  const selected =
    selectedId === null
      ? null
      : entries.find((entry) => entry.id === selectedId) ?? null;
  const fallbackChain =
    selected === null ? [] : voiceFallbackChain(selected, entries);
  const filtersActive =
    category !== "all" || status !== "all" || query.trim() !== "";

  function resetFilters(): void {
    setCategory("all");
    setStatus("all");
    setQuery("");
    setPage(1);
    setSelectedId(null);
  }

  return (
    <section
      className="diagnostics-workspace linear-diagnostics"
      aria-labelledby="diagnostics-title"
    >
      <header className="diagnostics-header">
        <div>
          <p className="section-kicker">
            <span aria-hidden="true">
              <Activity size={13} strokeWidth={2} />
            </span>
            本机调用记录
          </p>
          <h2 id="diagnostics-title">调用诊断</h2>
          <p className="diagnostics-header__description">
            保留最近 500 次调用。选择记录可查看失败原因、耗时和语音服务切换顺序。
          </p>
        </div>
        <div className="diagnostics-header__actions">
          <button
            className="button button--quiet"
            type="button"
            onClick={() => void loadEntries(false)}
            disabled={refreshing || clearing}
          >
            <RefreshCw size={15} strokeWidth={1.9} aria-hidden="true" />
            {refreshing ? "正在刷新…" : "刷新"}
          </button>
          <button
            className="button button--quiet diagnostics-clear-button"
            type="button"
            aria-expanded={confirmClearOpen}
            onClick={() => {
              setClearError("");
              setConfirmClearOpen(true);
            }}
            disabled={
              entries.length === 0 ||
              refreshing ||
              clearing ||
              loadState.status === "loading"
            }
          >
            <Trash2 size={15} strokeWidth={1.9} aria-hidden="true" />
            清空记录
          </button>
        </div>
      </header>

      {statusMessage !== "" ? (
        <p className="notice notice--success" role="status">
          {statusMessage}
        </p>
      ) : null}

      {loadState.status === "error" ? (
        <div className="notice notice--error diagnostics-alert" role="alert">
          <span>
            {entries.length > 0 ? "刷新失败，仍显示上次读取的记录。" : ""}
            {loadState.message}
          </span>
          <button
            className="button button--quiet"
            type="button"
            onClick={() => void loadEntries(true)}
            disabled={refreshing}
          >
            <RefreshCw size={14} strokeWidth={1.9} aria-hidden="true" />
            重试
          </button>
        </div>
      ) : null}

      {confirmClearOpen ? (
        <section
          className="destructive-confirmation diagnostics-confirm"
          role="group"
          aria-label="清空调用诊断确认"
        >
          <div>
            <strong>清空全部调用诊断？</strong>
            <p>
              将删除当前保存的 {entries.length}{" "}
              条调用诊断记录，此操作不能撤销。
            </p>
            {clearError !== "" ? (
              <p
                className="destructive-confirmation__error"
                role="alert"
              >
                {clearError}
              </p>
            ) : null}
          </div>
          <div className="destructive-confirmation__actions">
            <button
              className="button button--quiet"
              type="button"
              onClick={() => {
                setClearError("");
                setConfirmClearOpen(false);
              }}
              disabled={clearing}
            >
              取消清空
            </button>
            <button
              className="button button--danger"
              type="button"
              onClick={() => void confirmClear()}
              disabled={clearing}
            >
              <Trash2 size={14} strokeWidth={1.9} aria-hidden="true" />
              {clearing ? "正在清空…" : "确认清空"}
            </button>
          </div>
        </section>
      ) : null}

      {loadState.status === "loading" && entries.length === 0 ? (
        <p className="loading-note diagnostics-loading" role="status">
          正在读取调用诊断…
        </p>
      ) : null}

      {loadState.status === "ready" && entries.length === 0 ? (
        <div className="diagnostics-empty">
          <span className="linear-diagnostics__empty-icon" aria-hidden="true">
            <History size={22} strokeWidth={1.8} />
          </span>
          <h3>暂无调用记录</h3>
          <p>
            进行模型、转写或朗读操作后，逐次尝试会显示在这里。
          </p>
        </div>
      ) : null}

      {entries.length > 0 ? (
        <>
          <div className="diagnostics-toolbar">
            <div
              className="diagnostics-filters"
              role="search"
              aria-label="筛选调用诊断"
            >
              <label className="field diagnostics-filter diagnostics-filter--search">
                <span>搜索</span>
                <input
                  type="search"
                  aria-label="搜索记录"
                  placeholder="请求 ID、连接、模型、错误码或消息"
                  value={query}
                  onChange={(event) => {
                    setQuery(event.target.value);
                    setPage(1);
                    setSelectedId(null);
                  }}
                />
              </label>
              <label className="field diagnostics-filter">
                <span>调用类型</span>
                <select
                  aria-label="调用类型"
                  value={category}
                  onChange={(event) => {
                    setCategory(
                      event.target.value as DiagnosticCategoryFilter
                    );
                    setPage(1);
                    setSelectedId(null);
                  }}
                >
                  <option value="all">全部类型</option>
                  <option value="model">模型调用</option>
                  <option value="asr">语音转写</option>
                  <option value="tts">语音朗读</option>
                </select>
              </label>
              <label className="field diagnostics-filter">
                <span>调用状态</span>
                <select
                  aria-label="调用状态"
                  value={status}
                  onChange={(event) => {
                    setStatus(
                      event.target.value as DiagnosticStatusFilter
                    );
                    setPage(1);
                    setSelectedId(null);
                  }}
                >
                  <option value="all">全部状态</option>
                  <option value="success">成功</option>
                  <option value="failed">失败</option>
                  <option value="cancelled">已取消</option>
                </select>
              </label>
              <button
                className="button button--quiet diagnostics-reset"
                type="button"
                onClick={resetFilters}
                disabled={!filtersActive}
              >
                <Eraser size={14} strokeWidth={1.9} aria-hidden="true" />
                重置筛选
              </button>
            </div>
            <p className="diagnostics-summary" aria-live="polite">
              {filtered.length === entries.length
                ? `共 ${entries.length} 条记录`
                : `筛选后 ${filtered.length} / 全部 ${entries.length} 条`}
              {lastUpdatedAt === null
                ? ""
                : ` · 读取于 ${READ_TIME_FORMATTER.format(
                    new Date(lastUpdatedAt)
                  )}`}
            </p>
          </div>

          {filtered.length === 0 ? (
            <div className="diagnostics-empty">
              <span
                className="linear-diagnostics__empty-icon"
                aria-hidden="true"
              >
                <SearchX size={22} strokeWidth={1.8} />
              </span>
              <h3>没有符合筛选条件的记录</h3>
              <p>调整筛选条件，或重置后查看全部调用记录。</p>
              <button
                className="button button--quiet"
                type="button"
                onClick={resetFilters}
              >
                查看全部记录
              </button>
            </div>
          ) : (
            <div
              className={
                selected === null
                  ? "diagnostics-grid"
                  : "diagnostics-grid diagnostics-grid--with-detail"
              }
            >
              <section
                className="diagnostics-list-panel"
                aria-label="调用记录列表"
              >
                <ul className="diagnostics-list">
                  {paginated.items.map((entry) => {
                    const chainKey = voiceChainKey(entry);
                    const chainCount =
                      chainKey === null
                        ? 0
                        : chainCounts.get(chainKey) ?? 0;
                    const categoryLabel =
                      CATEGORY_LABELS[entry.category];
                    const statusLabel = STATUS_LABELS[entry.status];
                    return (
                      <li key={entry.id}>
                        <button
                          type="button"
                          className={
                            selectedId === entry.id
                              ? "diagnostics-entry diagnostics-entry--selected"
                              : "diagnostics-entry"
                          }
                          aria-pressed={selectedId === entry.id}
                          aria-label={`查看调用详情：${categoryLabel}，${formatPurpose(
                            entry.purpose
                          )}，第 ${entry.attempt} 次尝试，${statusLabel}`}
                          onClick={() => setSelectedId(entry.id)}
                        >
                          <span className="diagnostics-entry__top">
                            <span className="diagnostics-entry__identity">
                              <span
                                className={`diagnostics-tag diagnostics-tag--${entry.category}`}
                              >
                                {categoryLabel}
                              </span>
                              <strong>
                                {formatPurpose(entry.purpose)}
                              </strong>
                            </span>
                            <span
                              className={`diagnostics-status diagnostics-status--${entry.status}`}
                            >
                              {statusLabel}
                            </span>
                          </span>
                          <span className="diagnostics-entry__service">
                            <span>{formatProvider(entry)}</span>
                            <span>
                              {entry.purpose === "models" ? "" : (entry.model === "auto" ? "跟随客户端" : entry.model.trim() || "模型未提供") + " · "}第{" "}
                              {entry.attempt} 次尝试
                            </span>
                          </span>
                          {entry.status === "failed" && entry.message && (
                            <span className="diagnostics-entry__issue">{entry.message}</span>
                          )}
                          <span className="diagnostics-entry__footer">
                            <time
                              dateTime={timestampAttribute(entry.startedAt)}
                            >
                              {formatTimestamp(entry.startedAt, true)}
                            </time>
                            <span>
                              耗时 {formatDuration(entry.durationMs)}
                            </span>
                            {chainCount > 1 ? (
                              <span className="diagnostics-chain-hint">
                                同一请求共 {chainCount} 次尝试
                              </span>
                            ) : null}
                            {entry.status === "failed" &&
                            entry.errorCode !== "" ? (
                              <span className="diagnostics-error-code">
                                {entry.errorCode}
                              </span>
                            ) : null}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
                <nav
                  className="diagnostics-pagination"
                  aria-label="诊断记录分页"
                >
                  <button
                    className="button button--quiet"
                    type="button"
                    aria-label="上一页"
                    onClick={() => setPage(paginated.page - 1)}
                    disabled={paginated.page <= 1}
                  >
                    <ChevronLeft
                      size={14}
                      strokeWidth={1.9}
                      aria-hidden="true"
                    />
                    上一页
                  </button>
                  <span aria-live="polite">
                    第 {paginated.page} / {paginated.pageCount} 页
                  </span>
                  <button
                    className="button button--quiet"
                    type="button"
                    aria-label="下一页"
                    onClick={() => setPage(paginated.page + 1)}
                    disabled={paginated.page >= paginated.pageCount}
                  >
                    下一页
                    <ChevronRight
                      size={14}
                      strokeWidth={1.9}
                      aria-hidden="true"
                    />
                  </button>
                </nav>
              </section>

              {selected !== null ? (
                <aside
                  className="diagnostics-detail"
                  aria-label="调用详情"
                >
                  <header className="diagnostics-detail__header">
                    <div>
                      <p className="section-kicker">调用详情</p>
                      <h3>
                        {CATEGORY_LABELS[selected.category]} ·{" "}
                        {STATUS_LABELS[selected.status]}
                      </h3>
                    </div>
                    <button
                      className="button button--quiet"
                      type="button"
                      aria-label="关闭调用详情"
                      onClick={() => setSelectedId(null)}
                    >
                      <X size={14} strokeWidth={1.9} aria-hidden="true" />
                      关闭
                    </button>
                  </header>

                  {selected.status === "failed" ? (
                    <div className="diagnostics-detail__failure">
                      <strong>
                        {formatOptionalText(selected.errorCode)}
                      </strong>
                      <p>{formatOptionalText(selected.message)}</p>
                    </div>
                  ) : null}

                  <dl className="diagnostics-detail__fields">
                    <div>
                      <dt>开始时间</dt>
                      <dd>
                        <time
                          dateTime={timestampAttribute(selected.startedAt)}
                        >
                          {formatTimestamp(selected.startedAt, false)}
                        </time>
                      </dd>
                    </div>
                    <div>
                      <dt>耗时</dt>
                      <dd>{formatDuration(selected.durationMs)}</dd>
                    </div>
                    <div>
                      <dt>调用类型</dt>
                      <dd>{CATEGORY_LABELS[selected.category]}</dd>
                    </div>
                    <div>
                      <dt>状态</dt>
                      <dd>{STATUS_LABELS[selected.status]}</dd>
                    </div>
                    <div>
                      <dt>用途</dt>
                      <dd>{formatPurpose(selected.purpose)}</dd>
                    </div>
                    <div>
                      <dt>HTTP 状态</dt>
                      <dd>
                        {selected.httpStatus === null
                          ? "未提供"
                          : selected.httpStatus}
                      </dd>
                    </div>
                    <div>
                      <dt>服务</dt>
                      <dd>{formatOptionalText(selected.provider)}</dd>
                    </div>
                    <div>
                      <dt>连接标识</dt>
                      <dd>{formatOptionalText(selected.connectionId)}</dd>
                    </div>
                    <div>
                      <dt>连接名称</dt>
                      <dd>{formatOptionalText(selected.connectionName)}</dd>
                    </div>
                    <div>
                      <dt>模型</dt>
                      <dd>{formatOptionalText(selected.model)}</dd>
                    </div>
                    <div>
                      <dt>尝试</dt>
                      <dd>第 {selected.attempt} 次</dd>
                    </div>
                    <div>
                      <dt>错误码</dt>
                      <dd>{formatOptionalText(selected.errorCode)}</dd>
                    </div>
                    <div>
                      <dt>输入 Token</dt>
                      <dd>{formatTokens(selected.inputTokens)}</dd>
                    </div>
                    <div>
                      <dt>输出 Token</dt>
                      <dd>{formatTokens(selected.outputTokens)}</dd>
                    </div>
                    <div className="diagnostics-detail__wide">
                      <dt>会话 ID</dt>
                      <dd>{formatOptionalText(selected.sessionId)}</dd>
                    </div>
                    <div className="diagnostics-detail__wide">
                      <dt>请求 ID</dt>
                      <dd>{formatOptionalText(selected.requestId)}</dd>
                    </div>
                    <div className="diagnostics-detail__wide">
                      <dt>消息</dt>
                      <dd>{formatOptionalText(selected.message)}</dd>
                    </div>
                  </dl>

                  {fallbackChain.length > 1 ? (
                    <section className="diagnostics-chain">
                      <h4>降级链路</h4>
                      <p>同一请求按尝试顺序排列。</p>
                      <ol
                        className="diagnostics-chain__list"
                        aria-label="降级尝试"
                      >
                        {fallbackChain.map((attempt) => (
                          <li key={attempt.id}>
                            <button
                              type="button"
                              className={
                                attempt.id === selected.id
                                  ? "diagnostics-chain__attempt diagnostics-chain__attempt--selected"
                                  : "diagnostics-chain__attempt"
                              }
                              aria-pressed={attempt.id === selected.id}
                              onClick={() => setSelectedId(attempt.id)}
                            >
                              <span className="diagnostics-chain__summary">
                                <strong>
                                  第 {attempt.attempt} 次尝试
                                </strong>
                                <span>{formatProvider(attempt)}</span>
                              </span>
                              <span className="diagnostics-chain__result">
                                {STATUS_LABELS[attempt.status]} ·{" "}
                                {formatDuration(attempt.durationMs)}
                              </span>
                              {attempt.errorCode !== "" ||
                              attempt.message !== "" ? (
                                <small>
                                  {[
                                    attempt.errorCode,
                                    attempt.message
                                  ]
                                    .filter((value) => value !== "")
                                    .join(" · ")}
                                </small>
                              ) : null}
                            </button>
                          </li>
                        ))}
                      </ol>
                    </section>
                  ) : null}
                </aside>
              ) : null}
            </div>
          )}
        </>
      ) : null}
    </section>
  );
}
