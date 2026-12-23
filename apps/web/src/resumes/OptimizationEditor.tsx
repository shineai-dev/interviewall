import { FailureHint } from "../FailureHint.js";
import { useEffect, useMemo, useRef, useState } from "react";
import { Save, Sparkles } from "lucide-react";

import type {
  InterviewReport,
  OptimizationDraft,
  ProviderSettings,
  ResumeVersion,
  Route
} from "../../../../packages/contracts/src/index.js";
import { readSettings } from "../settings/api.js";
import { DiffView } from "./DiffView.js";
import {
  OptimizationApiError,
  commitOptimizationDraft,
  createOptimizationDraft,
  discardOptimizationDraft,
  listOptimizationDrafts,
  readOptimizationDraft,
  rebaseOptimizationDraft,
  updateOptimizationDraft
} from "./optimization-api.js";
import "./optimization-editor.css";

interface OptimizationEditorProps {
  resumeId: string;
  roundId?: string;
  report?: InterviewReport | null;
  onClose: () => void;
  onCommitted: (version: ResumeVersion) => void;
  onOpenSettings?: () => void;
}

interface BaseConflict {
  currentVersion: ResumeVersion;
}

interface RevisionConflict {
  localMarkdown: string;
  remoteDraft: OptimizationDraft;
}

function routeValue(route: Route | null): string {
  return route ? `${route.connectionId}\n${route.model}` : "";
}

function asVersion(value: unknown): ResumeVersion | undefined {
  if (
    typeof value === "object" &&
    value !== null &&
    typeof (value as ResumeVersion).id === "string" &&
    typeof (value as ResumeVersion).versionNumber === "number" &&
    typeof (value as ResumeVersion).markdown === "string"
  ) {
    return value as ResumeVersion;
  }
  return undefined;
}

function asDraft(value: unknown): OptimizationDraft | undefined {
  if (
    typeof value === "object" &&
    value !== null &&
    typeof (value as OptimizationDraft).id === "string" &&
    typeof (value as OptimizationDraft).revision === "number"
  ) {
    return value as OptimizationDraft;
  }
  return undefined;
}

function newRequestId(): string {
  return `optimization-${crypto.randomUUID()}`;
}

export function OptimizationEditor({
  resumeId,
  roundId,
  report,
  onClose,
  onCommitted,
  onOpenSettings
}: OptimizationEditorProps) {
  const [loading, setLoading] = useState(true);
  const [settings, setSettings] = useState<ProviderSettings | null>(null);
  const [route, setRoute] = useState<Route | null>(null);
  const [draft, setDraft] = useState<OptimizationDraft | null>(null);
  const [markdown, setMarkdown] = useState("");
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");
  const [errorMessage, setErrorMessage] = useState("");
  const [conflict, setConflict] = useState<BaseConflict | null>(null);
  const [revisionConflict, setRevisionConflict] =
    useState<RevisionConflict | null>(null);
  const revisionConflictRef = useRef<RevisionConflict | null>(null);
  const draftRef = useRef<OptimizationDraft | null>(null);
  const revisionRef = useRef(0);
  const markdownRef = useRef("");
  const saveTimerRef = useRef<number | null>(null);
  const saveChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const createRequestIdRef = useRef("");
  const commitRequestIdRef = useRef("");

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

  function applyDraft(
    next: OptimizationDraft,
    options: { preserveMarkdown?: boolean } = {}
  ): void {
    draftRef.current = next;
    revisionRef.current = next.revision;
    createRequestIdRef.current = next.requestId;
    setDraft(next);
    setRoute(next.route);
    if (!options.preserveMarkdown) {
      markdownRef.current = next.markdown;
      setMarkdown(next.markdown);
    }
    setConflict(null);
    revisionConflictRef.current = null;
    setRevisionConflict(null);
  }

  function applyRemoteRevision(next: OptimizationDraft): void {
    draftRef.current = next;
    revisionRef.current = next.revision;
    createRequestIdRef.current = next.requestId;
    setDraft(next);
    setRoute(next.route);
    setConflict(null);
    const nextConflict = {
      localMarkdown: markdownRef.current,
      remoteDraft: next
    };
    revisionConflictRef.current = nextConflict;
    setRevisionConflict(nextConflict);
  }

  useEffect(() => {
    let active = true;
    void Promise.allSettled([
      listOptimizationDrafts(resumeId, roundId),
      readSettings()
    ]).then(([draftResult, settingsResult]) => {
      if (!active) {
        return;
      }
      if (settingsResult.status === "fulfilled") {
        setSettings(settingsResult.value);
        const initial =
          settingsResult.value.defaultRoute ??
          settingsResult.value.connections
            .flatMap((connection) =>
              connection.models.map((model) => ({
                connectionId: connection.id,
                model
              }))
            )[0] ??
          null;
        setRoute(initial);
      }
      if (
        draftResult.status === "fulfilled" &&
        draftResult.value.drafts[0]
      ) {
        applyDraft(draftResult.value.drafts[0]);
      }
      setLoading(false);
    });
    return () => {
      active = false;
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
      }
    };
  }, [resumeId, roundId]);

  useEffect(() => {
    if (draft?.status !== "generating") {
      return;
    }
    const timer = window.setInterval(() => {
      void readOptimizationDraft(draft.id)
        .then((next) => {
          applyDraft(next);
          if (next.status !== "generating") {
            setMessage(
              next.status === "ready"
                ? "优化草稿已生成。"
                : "优化生成失败，原始简历未改变。"
            );
          }
        })
        .catch(() => undefined);
    }, 900);
    return () => window.clearInterval(timer);
  }, [draft?.id, draft?.status]);

  function enqueueSave(): Promise<OptimizationDraft | null> {
    const operation = saveChainRef.current.then(async () => {
      const current = draftRef.current;
      const submitted = markdownRef.current;
      if (!current) {
        return null;
      }
      if (revisionConflictRef.current !== null) {
        return null;
      }
      if (
        (current.status !== "ready" && current.status !== "failed") ||
        submitted === current.markdown
      ) {
        return current;
      }
      try {
        const next = await updateOptimizationDraft(current.id, {
          markdown: submitted,
          revision: revisionRef.current
        });
        draftRef.current = next;
        revisionRef.current = next.revision;
        setDraft(next);
        setErrorMessage("");
        if (markdownRef.current === submitted) {
          setMessage("草稿已自动保存。");
        } else {
          setMessage("上一段编辑已保存，正在保存最新内容。");
        }
        return next;
      } catch (error) {
        if (
          error instanceof OptimizationApiError &&
          error.code === "OPTIMIZATION_REVISION_CONFLICT"
        ) {
          const latest = asDraft(error.details.draft);
          if (saveTimerRef.current !== null) {
            window.clearTimeout(saveTimerRef.current);
            saveTimerRef.current = null;
          }
          if (latest) {
            applyRemoteRevision(latest);
          }
          setErrorMessage(
            "草稿已在其他位置更新。自动保存已暂停，请核对远端与本地内容后再继续。"
          );
        } else {
          setErrorMessage(
            error instanceof Error ? error.message : "自动保存失败。"
          );
        }
        return null;
      }
    });
    saveChainRef.current = operation;
    return operation;
  }

  function scheduleSave(): void {
    if (revisionConflictRef.current !== null) {
      return;
    }
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
    }
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      void enqueueSave();
    }, 600);
  }

  function changeMarkdown(value: string): void {
    markdownRef.current = value;
    setMarkdown(value);
    setMessage("");
    scheduleSave();
  }

  async function reconcileRevisionConflict(): Promise<void> {
    const conflictState = revisionConflict;
    if (!conflictState) {
      return;
    }
    setBusy("reconcile");
    setErrorMessage("");
    try {
      const next = await updateOptimizationDraft(conflictState.remoteDraft.id, {
        markdown: markdownRef.current,
        revision: conflictState.remoteDraft.revision
      });
      applyDraft(next);
      setMessage("已将本地内容同步到最新远端修订。");
    } catch (error) {
      if (
        error instanceof OptimizationApiError &&
        error.code === "OPTIMIZATION_REVISION_CONFLICT"
      ) {
        const latest = asDraft(error.details.draft);
        if (latest) {
          applyRemoteRevision(latest);
        }
      }
      setErrorMessage(
        error instanceof Error ? error.message : "无法同步当前修订。"
      );
    } finally {
      setBusy("");
    }
  }

  function reloadRevisionConflict(): void {
    const conflictState = revisionConflict;
    if (!conflictState) {
      return;
    }
    applyDraft(conflictState.remoteDraft);
    setMessage("已重新加载最新远端草稿。");
  }

  function applyGeneratedSuggestion(): void {
    const current = draftRef.current;
    if (!current || current.generatedMarkdown.trim() === "") {
      return;
    }
    markdownRef.current = current.generatedMarkdown;
    setMarkdown(current.generatedMarkdown);
    setMessage("已采用最新 AI 建议，正在保存草稿。");
    scheduleSave();
  }

  async function beginGeneration(): Promise<void> {
    if (!route || revisionConflictRef.current !== null) {
      return;
    }
    setBusy("generate");
    setErrorMessage("");
    setMessage("");
    const requestId =
      createRequestIdRef.current ||
      draftRef.current?.requestId ||
      newRequestId();
    createRequestIdRef.current = requestId;
    try {
      if (draftRef.current?.status === "failed") {
        const saved = await enqueueSave();
        if (!saved) {
          throw new Error("当前用户编辑尚未保存，暂不能重试生成。");
        }
      }
      const next = await createOptimizationDraft({
        requestId,
        resumeId,
        ...(roundId ? { roundId } : {}),
        route
      });
      applyDraft(next);
      setMessage(
        next.status === "ready"
          ? next.generatedMarkdown !== next.markdown
            ? "新建议已生成，当前用户正文保持不变。"
            : "优化草稿已生成。"
          : next.status === "failed"
            ? "优化生成失败，可沿用同一请求重试。"
            : "正在生成优化草稿…"
      );
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : "无法生成优化草稿。"
      );
    } finally {
      setBusy("");
    }
  }

  async function saveVersion(): Promise<void> {
    const current = draftRef.current;
    if (
      !current ||
      current.status !== "ready" ||
      revisionConflictRef.current !== null
    ) {
      return;
    }
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    setBusy("commit");
    setErrorMessage("");
    setMessage("");
    setConflict(null);
    let commitRevision: number | null = null;
    try {
      const saved = await enqueueSave();
      if (!saved || saved.status !== "ready") {
        throw new Error("草稿尚未保存完成。");
      }
      commitRevision = revisionRef.current;
      const requestId =
        commitRequestIdRef.current || `optimization-commit-${crypto.randomUUID()}`;
      commitRequestIdRef.current = requestId;
      const version = await commitOptimizationDraft(saved.id, {
        requestId,
        revision: commitRevision
      });
      commitRequestIdRef.current = "";
      const committedDraft = await readOptimizationDraft(saved.id);
      applyDraft(committedDraft);
      setMessage(`已保存为 v${version.versionNumber}。`);
      onCommitted(version);
    } catch (error) {
      if (
        error instanceof OptimizationApiError &&
        error.code === "OPTIMIZATION_BASE_CONFLICT"
      ) {
        const currentVersion = asVersion(error.details.currentVersion);
        const latestDraft = asDraft(error.details.draft);
        if (
          latestDraft &&
          commitRevision !== null &&
          latestDraft.revision !== commitRevision
        ) {
          applyRemoteRevision(latestDraft);
          setErrorMessage(
            "提交期间草稿已在其他位置更新。自动保存和提交已暂停，请先核对远端与本地正文。"
          );
          return;
        }
        if (latestDraft) {
          applyDraft(latestDraft, { preserveMarkdown: true });
        }
        if (currentVersion) {
          setConflict({ currentVersion });
        }
        setErrorMessage(error.message);
      } else if (
        error instanceof OptimizationApiError &&
        error.code === "OPTIMIZATION_REVISION_CONFLICT"
      ) {
        const latestDraft = asDraft(error.details.draft);
        if (latestDraft) {
          applyRemoteRevision(latestDraft);
        }
        setErrorMessage(error.message);
      } else {
        setErrorMessage(
          error instanceof Error ? error.message : "保存优化版本失败。"
        );
      }
    } finally {
      setBusy("");
    }
  }

  async function rebase(): Promise<void> {
    const current = draftRef.current;
    if (!current || !conflict) {
      return;
    }
    setBusy("rebase");
    setErrorMessage("");
    try {
      const next = await rebaseOptimizationDraft(current.id, {
        baseVersionId: conflict.currentVersion.id,
        markdown: markdownRef.current,
        revision: revisionRef.current
      });
      applyDraft(next);
      setMessage(
        `已采用 v${conflict.currentVersion.versionNumber} 为基线，草稿内容仍然保留。`
      );
    } catch (error) {
      if (
        error instanceof OptimizationApiError &&
        error.code === "OPTIMIZATION_BASE_CONFLICT"
      ) {
        const currentVersion = asVersion(error.details.currentVersion);
        const latestDraft = asDraft(error.details.draft);
        if (latestDraft) {
          applyDraft(latestDraft, { preserveMarkdown: true });
        }
        if (currentVersion) {
          setConflict({ currentVersion });
        }
      } else if (
        error instanceof OptimizationApiError &&
        error.code === "OPTIMIZATION_REVISION_CONFLICT"
      ) {
        const latestDraft = asDraft(error.details.draft);
        if (latestDraft) {
          applyRemoteRevision(latestDraft);
        }
      }
      setErrorMessage(
        error instanceof Error ? error.message : "无法合并到当前版本。"
      );
    } finally {
      setBusy("");
    }
  }

  async function cancel(): Promise<void> {
    const current = draftRef.current;
    if (!current) {
      onClose();
      return;
    }
    setBusy("cancel");
    setErrorMessage("");
    try {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      await enqueueSave();
      const latest = draftRef.current;
      if (
        latest &&
        latest.status !== "committed"
      ) {
        await discardOptimizationDraft(latest.id, {
          revision: revisionRef.current
        });
      }
      onClose();
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : "放弃草稿失败。"
      );
    } finally {
      setBusy("");
    }
  }

  if (loading) {
    return (
      <section className="optimization-editor" aria-live="polite">
        <p className="loading-note">正在恢复简历优化草稿…</p>
      </section>
    );
  }

  return (
    <section className="optimization-editor" aria-labelledby="optimization-title">
      <header className="panel-heading optimization-heading">
        <div>
          <p className="section-kicker">
            {roundId ? "基于本轮复盘" : "简历库独立优化"}
          </p>
          <h3 id="optimization-title">
            <Sparkles size={18} aria-hidden="true" />
            AI 简历优化
          </h3>
        </div>
        <button
          className="button button--quiet"
          type="button"
          onClick={() => void cancel()}
          disabled={busy !== ""}
        >
          {!draft || draft.status === "committed" ? "关闭" : "取消"}
        </button>
      </header>

      {!draft ? (
        <div className="optimization-start">
          <p>
            以当前最新简历为编辑基线。生成后的修订会先进入可恢复草稿，只有明确保存才会新增版本。
          </p>
          {routeOptions.length > 0 ? (
            <label className="field">
              <span>优化模型</span>
              <select
                aria-label="优化模型"
                value={routeValue(route)}
                onChange={(event) => {
                  const [connectionId, model] =
                    event.target.value.split("\n");
                  if (connectionId && model) {
                    setRoute({ connectionId, model });
                  }
                }}
              >
                {routeOptions.map((choice) => (
                  <option
                    key={`${choice.connection.id}:${choice.model}`}
                    value={`${choice.connection.id}\n${choice.model}`}
                  >
                    {choice.connection.name} · {choice.model}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <p className="handoff-note">
              还没有可用模型连接。
              {onOpenSettings ? (
                <button
                  className="text-button"
                  type="button"
                  onClick={onOpenSettings}
                >
                  前往设置
                </button>
              ) : null}
            </p>
          )}
          <button
            className="button button--primary"
            type="button"
            onClick={() => void beginGeneration()}
            disabled={busy !== "" || route === null}
          >
            {busy === "generate" ? "正在生成…" : "开始生成优化草稿"}
          </button>
        </div>
      ) : (
        <>
          <div className="optimization-meta">
            <span className="badge">
              基线 v{draft.baseVersion.versionNumber}
            </span>
            {draft.sourceVersion ? (
              <span className="badge badge--muted">
                证据版本 v{draft.sourceVersion.versionNumber}
              </span>
            ) : null}
            {draft.report ? (
              <span className="badge badge--muted">
                本轮报告 {draft.report.roundId}
              </span>
            ) : null}
          </div>

          {draft.status === "failed" ? (
            <div className="optimization-failed" role="alert">
              <div>
                <strong>优化生成失败</strong>
                <FailureHint error={draft.lastError} />
                <p>原始简历和面试默认版本均未改变。可以沿用同一请求重试。</p>
              </div>
              <button
                className="button button--primary"
                type="button"
                onClick={() => void beginGeneration()}
                disabled={busy !== "" || revisionConflict !== null}
              >
                重试生成
              </button>
            </div>
          ) : null}

          {draft.status === "generating" ? (
            <p className="loading-note" role="status">
              正在生成优化草稿，已提交的简历和报告保持稳定。
            </p>
          ) : null}

          {conflict ? (
            <div className="conflict-panel" role="alert">
              <div>
                <h3>简历基线已过期</h3>
                <p>
                  当前最新版为 v{conflict.currentVersion.versionNumber}。你的草稿仍保留，
                  可显式采用新基线后核对 diff 再保存。
                </p>
              </div>
              <button
                className="button button--primary"
                type="button"
                onClick={() => void rebase()}
                disabled={busy !== ""}
              >
                采用当前版并保留草稿
              </button>
            </div>
          ) : null}

          {revisionConflict ? (
            <div className="optimization-revision-conflict" role="alert">
              <div>
                <h3>检测到并发修订</h3>
                <p>
                  自动保存和提交已暂停。请先核对远端与本地正文，再显式选择同步方向。
                </p>
              </div>
              <div className="optimization-conflict-texts">
                <div>
                  <strong>最新远端草稿</strong>
                  <pre aria-label="最新远端优化草稿">
                    {revisionConflict.remoteDraft.markdown}
                  </pre>
                </div>
                <div>
                  <strong>本地未同步正文</strong>
                  <pre aria-label="本地未同步优化草稿">
                    {markdown}
                  </pre>
                </div>
              </div>
              <div className="optimization-actions">
                <button
                  className="button button--primary"
                  type="button"
                  onClick={() => void reconcileRevisionConflict()}
                  disabled={busy !== ""}
                >
                  保留本地并同步到远端草稿
                </button>
                <button
                  className="button button--quiet"
                  type="button"
                  onClick={reloadRevisionConflict}
                  disabled={busy !== ""}
                >
                  放弃本地并重新加载远端
                </button>
              </div>
            </div>
          ) : null}

          {draft.status === "ready" &&
          draft.generatedMarkdown !== "" &&
          draft.generatedMarkdown !== draft.markdown ? (
            <div className="optimization-suggestion" role="status">
              <div>
                <h3>AI 建议已单独保留</h3>
                <p>
                  当前用户正文和修订没有改变。核对建议后，可显式采用并继续编辑。
                </p>
                <pre aria-label="待采用的 AI 优化建议">
                  {draft.generatedMarkdown}
                </pre>
              </div>
              <button
                className="button button--quiet"
                type="button"
                onClick={applyGeneratedSuggestion}
                disabled={busy !== "" || revisionConflict !== null}
              >
                采用 AI 建议
              </button>
            </div>
          ) : null}

          <div className="optimization-grid">
            <section className="editor-panel" aria-labelledby="optimization-editor-title">
              <div className="panel-heading panel-heading--compact">
                <div>
                  <p className="section-kicker">可编辑正文</p>
                  <h4 id="optimization-editor-title">优化后的 Markdown</h4>
                </div>
                <span className="action-help">自动保存修订</span>
              </div>
              <textarea
                className="resume-editor optimization-textarea"
                aria-label="优化后的简历 Markdown"
                value={markdown}
                onChange={(event) => changeMarkdown(event.target.value)}
                onBlur={() => void enqueueSave()}
                disabled={
                  busy !== "" ||
                  draft.status === "generating" ||
                  draft.status === "committed"
                }
                spellCheck={false}
              />
            </section>

            <section className="evidence-panel" aria-labelledby="optimization-evidence-title">
              <div className="panel-heading panel-heading--compact">
                <div>
                  <p className="section-kicker">可核验依据</p>
                  <h4 id="optimization-evidence-title">来源证据</h4>
                </div>
                {draft.report ? (
                  <span className="base-label">
                    v{draft.report.resumeVersion.versionNumber}
                  </span>
                ) : null}
              </div>
              {draft.evidence.length > 0 ? (
                <ol className="optimization-evidence">
                  {draft.evidence.map((item) => (
                    <li key={`${item.answerId}:${item.start}:${item.end}`}>
                      <strong>{item.questionTitle}</strong>
                      <blockquote>{item.quote}</blockquote>
                    </li>
                  ))}
                </ol>
              ) : (
                <p className="empty-note">
                  简历库独立优化没有面试回答证据，只能改写已有事实。
                </p>
              )}
              <p className="optimization-safety-note">
                自动检查依据来源片段和相邻上下文。参考答法、假设场景和学习建议只作提示，仍需人工核对表述与事实。
              </p>
            </section>
          </div>

          <DiffView
            before={draft.baseVersion.markdown}
            after={markdown}
            beforeLabel={`基线 v${draft.baseVersion.versionNumber}`}
            afterLabel="当前优化草稿"
          />

          {message ? (
            <p className="notice notice--success" role="status" aria-live="polite">
              {message}
            </p>
          ) : null}
          {errorMessage ? (
            <p className="notice notice--error" role="alert">
              {errorMessage}
            </p>
          ) : null}

          <div className="optimization-actions">
            {draft.status === "committed" ? (
              <button
                className="button button--primary"
                type="button"
                onClick={onClose}
              >
                关闭
              </button>
            ) : (
              <button
                className="button button--primary"
                type="button"
                onClick={() => void saveVersion()}
                disabled={
                  busy !== "" ||
                  draft.status !== "ready" ||
                  conflict !== null ||
                  revisionConflict !== null ||
                  markdown.trim() === ""
                }
              >
                <Save size={16} aria-hidden="true" />
                {busy === "commit" ? "正在保存…" : "保存为新版本"}
              </button>
            )}
            {draft.status !== "committed" ? (
              <button
                className="button button--quiet"
                type="button"
                onClick={() => void cancel()}
                disabled={busy !== ""}
              >
                放弃草稿
              </button>
            ) : null}
          </div>
        </>
      )}

      {!draft && errorMessage ? (
        <p className="notice notice--error" role="alert">
          {errorMessage}
        </p>
      ) : null}
      {report && !draft ? (
        <p className="handoff-note">
          将绑定第 {report.roundId} 轮报告、v
          {report.resumeVersion.versionNumber} 快照和原始回答。
        </p>
      ) : null}
    </section>
  );
}
