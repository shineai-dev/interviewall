import {
  type FormEvent,
  useEffect,
  useMemo,
  useRef,
  useState
} from "react";
import { Archive, Play, Plus, Save, Sparkles } from "lucide-react";

import type {
  ResumeDetail,
  ResumeSummary,
  ResumeVersion
} from "../../../../packages/contracts/src/index.js";

import {
  ResumeApiError,
  archiveResume,
  createResume,
  listResumes,
  readResume,
  saveResumeVersion
} from "./api.js";
import { DiffView } from "./DiffView.js";
import { MarkdownView } from "./MarkdownView.js";
import { OptimizationEditor } from "./OptimizationEditor.js";
import { selectVersionPair } from "./diff.js";
import {
  ensurePendingMutation,
  isAmbiguousMutationFailure,
  type PendingMutation
} from "./pending.js";
import {
  mergeDetailSummary,
  reconcileConflictRecovery,
  reconcileSaveRefresh
} from "./sync.js";
import "./resume-library.css";

export interface ResumeLibraryProps {
  onStartInterview?: (resume: ResumeSummary) => void;
}

type LoadState =
  | { status: "loading" }
  | { status: "ready" }
  | { status: "error"; message: string };

interface VersionConflict {
  message: string;
  currentVersion: ResumeVersion;
}

interface CreateMutationPayload {
  name: string;
  markdown: string;
}

interface SaveMutationPayload {
  resumeId: string;
  baseVersionId: string;
  markdown: string;
}

interface ApplyDetailOptions {
  preserveDraft?: boolean;
  preserveComparison?: boolean;
  baseVersionId?: string;
  draftVersionId?: string;
  preferredAfterVersionId?: string;
}

function summaryOf(detail: ResumeDetail): ResumeSummary {
  const { versions: _versions, ...summary } = detail;
  return summary;
}

function formatTime(timestamp: number): string {
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  }).format(timestamp);
}

function nextRequestId(): string {
  return crypto.randomUUID();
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

export function ResumeLibrary({ onStartInterview }: ResumeLibraryProps) {
  const [loadState, setLoadState] = useState<LoadState>({ status: "loading" });
  const [resumes, setResumes] = useState<ResumeSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ResumeDetail | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [createName, setCreateName] = useState("");
  const [createMarkdown, setCreateMarkdown] = useState("");
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState("");
  const [baseVersionId, setBaseVersionId] = useState("");
  const [saving, setSaving] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [optimizationOpen, setOptimizationOpen] = useState(false);
  const [previewVersion, setPreviewVersion] = useState("draft");
  const [beforeVersionId, setBeforeVersionId] = useState("");
  const [afterVersionId, setAfterVersionId] = useState("");
  const [message, setMessage] = useState("");
  const [errorMessage, setErrorMessage] = useState("");
  const [conflict, setConflict] = useState<VersionConflict | null>(null);
  const createNameRef = useRef<HTMLInputElement>(null);
  const activeResumeIdRef = useRef<string | null>(null);
  const detailRevisionRef = useRef(0);
  const selectionEpochRef = useRef(0);
  const draftRef = useRef("");
  const baseVersionIdRef = useRef("");
  const beforeVersionIdRef = useRef("");
  const afterVersionIdRef = useRef("");
  const pendingCreateRef =
    useRef<PendingMutation<CreateMutationPayload> | null>(null);
  const pendingSaveRef =
    useRef<PendingMutation<SaveMutationPayload> | null>(null);

  const activeResumes = useMemo(
    () => resumes.filter((resume) => resume.archivedAt === null),
    [resumes]
  );
  const archivedResumes = useMemo(
    () => resumes.filter((resume) => resume.archivedAt !== null),
    [resumes]
  );
  const selectedVersion = detail?.versions.find(
    (version) => version.id === baseVersionId
  );
  const beforeVersion = detail?.versions.find(
    (version) => version.id === beforeVersionId
  );
  const afterVersion = detail?.versions.find(
    (version) => version.id === afterVersionId
  );
  const previewMarkdown =
    previewVersion === "draft"
      ? draft
      : (detail?.versions.find((version) => version.id === previewVersion)?.markdown ??
        draft);

  function replaceSummary(nextDetail: ResumeDetail): void {
    setResumes((current) => mergeDetailSummary(current, nextDetail));
  }

  function updateDraft(value: string): void {
    draftRef.current = value;
    setDraft(value);
  }

  function updateComparison(beforeId: string, afterId: string): void {
    beforeVersionIdRef.current = beforeId;
    afterVersionIdRef.current = afterId;
    setBeforeVersionId(beforeId);
    setAfterVersionId(afterId);
  }

  function applyDetail(
    nextDetail: ResumeDetail,
    options: ApplyDetailOptions = {}
  ): void {
    selectionEpochRef.current += 1;
    detailRevisionRef.current += 1;
    activeResumeIdRef.current = nextDetail.id;
    setDetail(nextDetail);
    setSelectedId(nextDetail.id);
    replaceSummary(nextDetail);
    setConfirmArchive(false);

    const latest = nextDetail.versions.at(-1);
    if (!options.preserveDraft && latest) {
      const draftVersion =
        nextDetail.versions.find(
          (version) => version.id === options.draftVersionId
        ) ?? latest;
      updateDraft(draftVersion.markdown);
      const nextBaseVersionId = options.baseVersionId ?? latest.id;
      baseVersionIdRef.current = nextBaseVersionId;
      setBaseVersionId(nextBaseVersionId);
      setPreviewVersion("draft");
    } else if (options.baseVersionId) {
      baseVersionIdRef.current = options.baseVersionId;
      setBaseVersionId(options.baseVersionId);
    }

    if (options.preferredAfterVersionId && !options.preserveComparison) {
      const pair = selectVersionPair(
        nextDetail.versions,
        options.preferredAfterVersionId
      );
      updateComparison(pair.beforeId, pair.afterId);
    } else if (!options.preferredAfterVersionId) {
      const fallbackPair = selectVersionPair(nextDetail.versions);
      updateComparison(
        nextDetail.versions.some(
          (version) => version.id === beforeVersionIdRef.current
        )
          ? beforeVersionIdRef.current
          : fallbackPair.beforeId,
        nextDetail.versions.some(
          (version) => version.id === afterVersionIdRef.current
        )
          ? afterVersionIdRef.current
          : fallbackPair.afterId
      );
    }
  }

  async function selectResume(resumeId: string): Promise<void> {
    const selectionEpoch = ++selectionEpochRef.current;
    activeResumeIdRef.current = resumeId;
    setSelectedId(resumeId);
    setOptimizationOpen(false);
    setErrorMessage("");
    setConflict(null);
    try {
      const nextDetail = await readResume(resumeId);
      if (selectionEpoch !== selectionEpochRef.current) {
        return;
      }
      applyDetail(nextDetail);
    } catch (error) {
      if (selectionEpoch !== selectionEpochRef.current) {
        return;
      }
      if (detail) {
        activeResumeIdRef.current = detail.id;
        setSelectedId(detail.id);
      }
      setErrorMessage(
        error instanceof Error ? error.message : "无法读取这份简历。"
      );
    }
  }

  useEffect(() => {
    let active = true;

    void listResumes()
      .then(async (response) => {
        if (!active) {
          return;
        }
        setResumes(response.resumes);
        setLoadState({ status: "ready" });

        const first = response.resumes[0];
        if (!first) {
          setCreateOpen(true);
          return;
        }

        const initialSelectionEpoch = selectionEpochRef.current;
        const firstDetail = await readResume(first.id);
        if (
          active &&
          initialSelectionEpoch === selectionEpochRef.current
        ) {
          applyDetail(firstDetail);
        }
      })
      .catch((error: unknown) => {
        if (active) {
          setLoadState({
            status: "error",
            message: error instanceof Error ? error.message : "简历库加载失败。"
          });
        }
      });

    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (createOpen) {
      createNameRef.current?.focus();
    }
  }, [createOpen]);

  async function handleCreate(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setCreating(true);
    setErrorMessage("");
    setMessage("");

    const payload: CreateMutationPayload = {
      name: createName.trim(),
      markdown: createMarkdown
    };
    const pending = ensurePendingMutation(
      pendingCreateRef.current,
      payload,
      nextRequestId
    );
    pendingCreateRef.current = pending;

    try {
      const created = await createResume({
        name: pending.payload.name,
        markdown: pending.payload.markdown,
        requestId: pending.requestId
      });
      pendingCreateRef.current = null;
      applyDetail(created);
      setCreateName("");
      setCreateMarkdown("");
      setCreateOpen(false);
      setMessage(`已创建「${created.name}」v1。`);
    } catch (error) {
      if (isAmbiguousMutationFailure(error)) {
        setErrorMessage(
          "创建结果暂未确认。保持表单内容不变并重试会复用同一请求，不会重复创建。"
        );
      } else {
        pendingCreateRef.current = null;
        setErrorMessage(
          error instanceof Error ? error.message : "创建简历失败。"
        );
      }
    } finally {
      setCreating(false);
    }
  }

  async function handleSave(): Promise<void> {
    if (!detail || detail.archivedAt !== null || !baseVersionId) {
      return;
    }

    setSaving(true);
    setErrorMessage("");
    setMessage("");
    setConflict(null);

    const requestedResumeId = detail.id;
    const capturedDetailRevision = detailRevisionRef.current;
    const submittedMarkdown = draftRef.current;
    const capturedBeforeVersionId = beforeVersionIdRef.current;
    const capturedAfterVersionId = afterVersionIdRef.current;
    const payload: SaveMutationPayload = {
      resumeId: requestedResumeId,
      baseVersionId,
      markdown: submittedMarkdown
    };
    const pending = ensurePendingMutation(
      pendingSaveRef.current,
      payload,
      nextRequestId
    );
    pendingSaveRef.current = pending;
    let committedVersion: ResumeVersion | undefined;

    try {
      const version = await saveResumeVersion(requestedResumeId, {
        baseVersionId: pending.payload.baseVersionId,
        markdown: pending.payload.markdown,
        requestId: pending.requestId
      });
      committedVersion = version;
      pendingSaveRef.current = null;

      const refreshed = await readResume(requestedResumeId);
      replaceSummary(refreshed);
      const decision = reconcileSaveRefresh({
        requestedResumeId,
        activeResumeId: activeResumeIdRef.current,
        capturedDetailRevision,
        activeDetailRevision: detailRevisionRef.current,
        submittedMarkdown,
        currentDraft: draftRef.current,
        capturedBeforeVersionId,
        capturedAfterVersionId,
        activeBeforeVersionId: beforeVersionIdRef.current,
        activeAfterVersionId: afterVersionIdRef.current,
        savedVersionId: version.id,
        latest: refreshed
      });

      if (!decision.acceptDetail) {
        setMessage(
          `已保存为 v${version.versionNumber}；当前页面已切换到其他内容，未覆盖正在查看的简历。`
        );
        return;
      }

      applyDetail(refreshed, {
        preserveDraft: decision.preserveDraft,
        preserveComparison: decision.preserveComparison,
        baseVersionId: decision.baseVersionId,
        draftVersionId: version.id,
        preferredAfterVersionId: decision.afterId
      });
      setPreviewVersion(decision.preserveDraft ? "draft" : version.id);
      if (decision.hasNewerVersion) {
        setMessage(
          `已保存为 v${version.versionNumber}；服务端已有更新版本，继续保存前需重新核对基线。`
        );
      } else if (decision.preserveDraft) {
        setMessage(
          `已保存为 v${version.versionNumber}，请求期间输入的后续编辑已保留。`
        );
      } else {
        setMessage(
          version.versionNumber === detail.latestVersionNumber
            ? `内容未变化，仍使用 v${version.versionNumber}。`
            : `已保存为 v${version.versionNumber}。`
        );
      }
    } catch (error) {
      if (error instanceof ResumeApiError && error.code === "RESUME_VERSION_CONFLICT") {
        pendingSaveRef.current = null;
        const currentVersion = asVersion(error.details.currentVersion);
        if (currentVersion) {
          setConflict({
            message: error.message,
            currentVersion
          });
        } else {
          setErrorMessage(error.message);
        }
      } else if (error instanceof ResumeApiError && error.code === "RESUME_ARCHIVED") {
        pendingSaveRef.current = null;
        setErrorMessage(error.message);
        try {
          const latest = await readResume(requestedResumeId);
          replaceSummary(latest);
          if (
            activeResumeIdRef.current === requestedResumeId &&
            detailRevisionRef.current === capturedDetailRevision
          ) {
            applyDetail(latest, { preserveDraft: true });
          }
        } catch {
          // The archive response already explained the conflict.
        }
      } else if (committedVersion) {
        setErrorMessage(
          `v${committedVersion.versionNumber} 已保存，但界面刷新失败。重新打开简历即可读取已提交版本。`
        );
      } else if (isAmbiguousMutationFailure(error)) {
        setErrorMessage(
          "保存结果暂未确认。保持草稿和基线不变并重试会复用同一请求，不会重复生成版本。"
        );
      } else {
        pendingSaveRef.current = null;
        setErrorMessage(
          error instanceof Error ? error.message : "保存版本失败。"
        );
      }
    } finally {
      setSaving(false);
    }
  }

  async function recoverFromConflict(): Promise<void> {
    if (!detail || !conflict) {
      return;
    }

    setErrorMessage("");
    const requestedResumeId = detail.id;
    const capturedDetailRevision = detailRevisionRef.current;
    try {
      const latest = await readResume(requestedResumeId);
      if (
        activeResumeIdRef.current !== requestedResumeId ||
        detailRevisionRef.current !== capturedDetailRevision
      ) {
        return;
      }
      const recovery = reconcileConflictRecovery(latest);
      applyDetail(latest, {
        preserveDraft: true,
        baseVersionId: recovery.baseVersionId,
        preferredAfterVersionId: recovery.afterId
      });
      setPreviewVersion("draft");
      setConflict(null);
      const currentVersion = latest.versions.find(
        (version) => version.id === recovery.baseVersionId
      );
      setMessage(
        `已采用服务端最新 v${currentVersion?.versionNumber ?? latest.latestVersionNumber} 为基线，草稿内容仍然保留。`
      );
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : "无法读取当前版本。"
      );
    }
  }

  async function handleArchive(): Promise<void> {
    if (!detail || detail.archivedAt !== null) {
      return;
    }
    if (!confirmArchive) {
      setConfirmArchive(true);
      return;
    }

    setArchiving(true);
    setErrorMessage("");
    setMessage("");
    const requestedResumeId = detail.id;
    const capturedDetailRevision = detailRevisionRef.current;
    try {
      const archived = await archiveResume(requestedResumeId, {
        requestId: nextRequestId()
      });
      replaceSummary(archived);
      if (
        activeResumeIdRef.current !== requestedResumeId ||
        detailRevisionRef.current !== capturedDetailRevision
      ) {
        return;
      }
      applyDetail(archived, { preserveDraft: true });
      setMessage("简历已归档，历史版本仍可读取。");
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : "归档简历失败。"
      );
    } finally {
      setArchiving(false);
      setConfirmArchive(false);
    }
  }

  async function handleOptimizationCommitted(
    version: ResumeVersion
  ): Promise<void> {
    if (!detail) {
      return;
    }
    const requestedResumeId = detail.id;
    const capturedSelectionEpoch = selectionEpochRef.current;
    const capturedDetailRevision = detailRevisionRef.current;
    const capturedBaseVersionId = baseVersionIdRef.current;
    const previousBase = detail.versions.find(
      (item) => item.id === capturedBaseVersionId
    );
    const capturedBaselineMarkdown = previousBase?.markdown;
    try {
      const refreshed = await readResume(requestedResumeId);
      replaceSummary(refreshed);
      if (
        activeResumeIdRef.current !== requestedResumeId ||
        selectionEpochRef.current !== capturedSelectionEpoch
      ) {
        setMessage(
          `「${refreshed.name}」已保存为 v${version.versionNumber}，当前选择保持不变。`
        );
        return;
      }
      if (
        detailRevisionRef.current !== capturedDetailRevision ||
        baseVersionIdRef.current !== capturedBaseVersionId
      ) {
        setMessage(
          `「${refreshed.name}」已保存为 v${version.versionNumber}，当前编辑基线已变化，未覆盖现有草稿。`
        );
        return;
      }
      const preserveManualDraft =
        pendingSaveRef.current !== null ||
        capturedBaselineMarkdown === undefined ||
        draftRef.current !== capturedBaselineMarkdown;
      applyDetail(refreshed, {
        baseVersionId: preserveManualDraft
          ? capturedBaseVersionId
          : version.id,
        preferredAfterVersionId: version.id,
        preserveDraft: preserveManualDraft
      });
      setPreviewVersion(preserveManualDraft ? "draft" : version.id);
      if (preserveManualDraft) {
        setConflict({
          message:
            `AI 优化已保存为 v${version.versionNumber}，当前手工草稿仍基于 v${previousBase?.versionNumber ?? "?"}。`,
          currentVersion: version
        });
        setMessage(
          `已保留当前手工草稿；采用 v${version.versionNumber} 为基线后可继续核对和保存。`
        );
      } else {
        setConflict(null);
        setMessage(`AI 优化已保存为 v${version.versionNumber}。`);
      }
    } catch (error) {
      setErrorMessage(
        error instanceof Error
          ? error.message
          : "优化版本已保存，但刷新简历失败。"
      );
    }
  }

  return (
    <section className="resume-library" aria-labelledby="resume-library-title">
      <header className="library-header">
        <div>
          <p className="section-kicker">本地技能档案</p>
          <h2 id="resume-library-title">简历库</h2>
        </div>
        <button
          className="button button--primary"
          type="button"
          onClick={() => {
            setCreateOpen(true);
            setMessage("");
          }}
        >
          <Plus size={16} aria-hidden="true" />
          新建简历
        </button>
      </header>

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

      {createOpen ? (
        <form className="create-panel" onSubmit={handleCreate}>
          <div className="panel-heading">
            <div>
              <p className="section-kicker">独立命名</p>
              <h3>建立一份新简历</h3>
            </div>
            <button
              className="button button--quiet"
              type="button"
              onClick={() => setCreateOpen(false)}
              disabled={creating}
            >
              取消
            </button>
          </div>
          <label className="field">
            <span>简历名称</span>
            <input
              ref={createNameRef}
              value={createName}
              onChange={(event) => setCreateName(event.target.value)}
              placeholder="例如：SRE 平台工程"
              maxLength={120}
              disabled={creating}
              required
            />
          </label>
          <label className="field">
            <span>Markdown 正文</span>
            <textarea
              className="resume-editor resume-editor--create"
              value={createMarkdown}
              onChange={(event) => setCreateMarkdown(event.target.value)}
              placeholder={"# 姓名\n\n## 经历\n\n- 项目与结果"}
              disabled={creating}
              required
            />
          </label>
          <button className="button button--primary" type="submit" disabled={creating}>
            <Save size={16} aria-hidden="true" />
            {creating ? "正在创建…" : "创建并保存 v1"}
          </button>
        </form>
      ) : null}

      {loadState.status === "loading" ? (
        <p className="loading-note" role="status">正在读取本地简历…</p>
      ) : null}
      {loadState.status === "error" ? (
        <p className="notice notice--error" role="alert">
          {loadState.message}
        </p>
      ) : null}

      {loadState.status === "ready" ? (
        <div className="library-grid">
          <aside className="resume-sidebar" aria-label="简历列表">
            {activeResumes.length > 0 ? (
              <div className="resume-group">
                <h3>使用中</h3>
                <ul className="resume-list">
                  {activeResumes.map((resume) => (
                    <li key={resume.id}>
                      <button
                        type="button"
                        className={
                          resume.id === selectedId
                            ? "resume-list-item resume-list-item--active"
                            : "resume-list-item"
                        }
                        aria-current={resume.id === selectedId ? "page" : undefined}
                        onClick={() => void selectResume(resume.id)}
                      >
                        <span>{resume.name}</span>
                        <span className="resume-list-meta">
                          v{resume.latestVersionNumber} · {formatTime(resume.updatedAt)}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <p className="empty-note">还没有使用中的简历。</p>
            )}

            {archivedResumes.length > 0 ? (
              <div className="resume-group">
                <h3>已归档</h3>
                <ul className="resume-list">
                  {archivedResumes.map((resume) => (
                    <li key={resume.id}>
                      <button
                        type="button"
                        className={
                          resume.id === selectedId
                            ? "resume-list-item resume-list-item--active"
                            : "resume-list-item"
                        }
                        aria-current={resume.id === selectedId ? "page" : undefined}
                        onClick={() => void selectResume(resume.id)}
                      >
                        <span>{resume.name}</span>
                        <span className="resume-list-meta">
                          v{resume.latestVersionNumber} · 只读历史
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </aside>

          {detail ? (
            <div className="resume-detail">
              <header className="resume-titlebar">
                <div>
                  <div className="title-with-badge">
                    <h2>{detail.name}</h2>
                    <span
                      className={
                        detail.archivedAt === null
                          ? "badge"
                          : "badge badge--muted"
                      }
                    >
                      {detail.archivedAt === null
                        ? `当前 v${detail.latestVersionNumber}`
                        : "已归档"}
                    </span>
                  </div>
                  <p className="resume-subtitle">
                    {detail.versions.length} 个不可变版本 · 最后更新{" "}
                    {formatTime(detail.updatedAt)}
                  </p>
                </div>
                <div className="titlebar-actions">
                  {onStartInterview && detail.archivedAt === null ? (
                    <button
                      className="button button--primary"
                      type="button"
                      onClick={() => onStartInterview(summaryOf(detail))}
                    >
                      <Play size={16} aria-hidden="true" />
                      开始模拟
                    </button>
                  ) : null}
                  {detail.archivedAt === null ? (
                    <button
                      className="button button--quiet"
                      type="button"
                      onClick={() => {
                        setOptimizationOpen(true);
                        setMessage("");
                        setErrorMessage("");
                      }}
                      disabled={saving || archiving}
                    >
                      <Sparkles size={16} aria-hidden="true" />
                      AI 优化
                    </button>
                  ) : null}
                  {detail.archivedAt === null ? (
                    <>
                      <button
                        className={
                          confirmArchive
                            ? "button button--danger"
                            : "button button--quiet"
                        }
                        type="button"
                        onClick={() => void handleArchive()}
                        disabled={archiving || saving}
                      >
                        <Archive size={16} aria-hidden="true" />
                        {archiving
                          ? "正在归档…"
                          : confirmArchive
                            ? "确认归档"
                            : "归档简历"}
                      </button>
                      {confirmArchive ? (
                        <button
                          className="button button--quiet"
                          type="button"
                          onClick={() => setConfirmArchive(false)}
                          disabled={archiving}
                        >
                          取消
                        </button>
                      ) : null}
                    </>
                  ) : null}
                </div>
              </header>

              {optimizationOpen && detail.archivedAt === null ? (
                <OptimizationEditor
                  resumeId={detail.id}
                  onClose={() => setOptimizationOpen(false)}
                  onCommitted={(version) =>
                    void handleOptimizationCommitted(version)
                  }
                />
              ) : null}

              {conflict ? (
                <div className="conflict-panel" role="alert">
                  <div>
                    <h3>版本基线已过期</h3>
                    <p>{conflict.message}</p>
                    <p>
                      当前最新版为 v{conflict.currentVersion.versionNumber}。
                      草稿没有丢失，可在采用新基线后继续核对并保存。
                    </p>
                  </div>
                  <button
                    className="button button--primary"
                    type="button"
                    onClick={() => void recoverFromConflict()}
                  >
                    采用当前版为基线
                  </button>
                </div>
              ) : null}

              <div className="workspace-grid">
                <section className="editor-panel" aria-labelledby="editor-title">
                  <div className="panel-heading panel-heading--compact">
                    <div>
                      <p className="section-kicker">
                        {detail.archivedAt === null ? "可编辑草稿" : "历史只读"}
                      </p>
                      <h3 id="editor-title">Markdown</h3>
                    </div>
                    {detail.archivedAt === null ? (
                      <span className="base-label">
                        基线 v{selectedVersion?.versionNumber ?? "?"}
                      </span>
                    ) : null}
                  </div>
                  <textarea
                    className="resume-editor"
                    aria-label="简历 Markdown 正文"
                    value={draft}
                    onChange={(event) => updateDraft(event.target.value)}
                    readOnly={detail.archivedAt !== null}
                    spellCheck={false}
                  />
                  {detail.archivedAt === null ? (
                    <div className="editor-actions">
                      <button
                        className="button button--primary"
                        type="button"
                        onClick={() => void handleSave()}
                        disabled={saving || archiving || conflict !== null}
                      >
                        <Save size={16} aria-hidden="true" />
                        {saving ? "正在保存…" : "保存为新版本"}
                      </button>
                      <span className="action-help">
                        内容不变时会保留当前版本。
                      </span>
                    </div>
                  ) : (
                    <p className="handoff-note">归档不删除历史，版本仍可预览和对照。</p>
                  )}
                </section>

                <section className="preview-panel" aria-labelledby="preview-title">
                  <div className="panel-heading panel-heading--compact">
                    <div>
                      <p className="section-kicker">安全渲染</p>
                      <h3 id="preview-title">预览</h3>
                    </div>
                    <label className="inline-select">
                      <span>内容</span>
                      <select
                        value={previewVersion}
                        onChange={(event) => setPreviewVersion(event.target.value)}
                      >
                        <option value="draft">当前草稿</option>
                        {detail.versions.map((version) => (
                          <option value={version.id} key={version.id}>
                            v{version.versionNumber}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  <MarkdownView markdown={previewMarkdown} />
                </section>
              </div>

              <section className="version-panel" aria-labelledby="version-title">
                <div className="panel-heading panel-heading--compact">
                  <div>
                    <p className="section-kicker">不可变历史</p>
                    <h3 id="version-title">版本记录</h3>
                  </div>
                  <span className="base-label">
                    共 {detail.versions.length} 版
                  </span>
                </div>
                <ol className="version-list">
                  {[...detail.versions].reverse().map((version) => (
                    <li key={version.id}>
                      <button
                        type="button"
                        className={
                          previewVersion === version.id
                            ? "version-item version-item--active"
                            : "version-item"
                        }
                        onClick={() => setPreviewVersion(version.id)}
                      >
                        <span>v{version.versionNumber}</span>
                        <span>{formatTime(version.createdAt)}</span>
                        <span>
                          {version.baseVersionId
                            ? version.source === "optimization"
                              ? "AI 优化"
                              : "手工修订"
                            : "初始版本"}
                        </span>
                      </button>
                    </li>
                  ))}
                </ol>

                <div className="compare-controls">
                  <label className="inline-select">
                    <span>左侧版本</span>
                    <select
                      value={beforeVersionId}
                      onChange={(event) =>
                        updateComparison(
                          event.target.value,
                          afterVersionIdRef.current
                        )
                      }
                    >
                      {detail.versions.map((version) => (
                        <option value={version.id} key={version.id}>
                          v{version.versionNumber}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="inline-select">
                    <span>右侧版本</span>
                    <select
                      value={afterVersionId}
                      onChange={(event) =>
                        updateComparison(
                          beforeVersionIdRef.current,
                          event.target.value
                        )
                      }
                    >
                      {detail.versions.map((version) => (
                        <option value={version.id} key={version.id}>
                          v{version.versionNumber}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>

                {beforeVersion && afterVersion ? (
                  <DiffView
                    before={beforeVersion.markdown}
                    after={afterVersion.markdown}
                    beforeLabel={`v${beforeVersion.versionNumber}`}
                    afterLabel={`v${afterVersion.versionNumber}`}
                  />
                ) : (
                  <p className="empty-note">至少需要两个版本才能对照。</p>
                )}
              </section>
            </div>
          ) : !createOpen && resumes.length === 0 ? (
            <div className="empty-library">
              <h3>从一份 Markdown 简历开始</h3>
              <p>不同岗位使用独立名称和版本历史，原文始终可回溯。</p>
              <button
                className="button button--primary"
                type="button"
                onClick={() => setCreateOpen(true)}
              >
                <Plus size={16} aria-hidden="true" />
                新建第一份简历
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
