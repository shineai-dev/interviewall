import {
  type DragEvent,
  type FormEvent,
  type JSX,
  useEffect,
  useRef,
  useState
} from "react";
import {
  ArrowDown,
  ArrowUp,
  AudioLines,
  Check,
  GripVertical,
  Mic2,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Volume2
} from "lucide-react";

import type {
  OrderSpeechConnectionsRequest,
  SaveSpeechConnectionRequest,
  SpeechCategory as ContractSpeechCategory,
  SpeechCategorySettings as ContractSpeechCategorySettings,
  SpeechConnection as ContractSpeechConnection,
  SpeechConnectionKind as SpeechKind,
  SpeechSettings as ContractSpeechSettings,
  TranscriptionBackendKind
} from "../../../../packages/contracts/src/index.js";
import "./SpeechSettings.css";
import "./SpeechSettingsLinear.css";

export type SpeechCategory = ContractSpeechCategory;
export type { SpeechKind };
export type SpeechConnection = ContractSpeechConnection;
export type SpeechCategorySettings = ContractSpeechCategorySettings;
export type SpeechSettingsData = ContractSpeechSettings;

interface SpeechSettingsProps {
  initialSettings?: SpeechSettingsData;
}

interface ConnectionDraft {
  category: SpeechCategory;
  id?: string;
  kind: SpeechKind;
  name: string;
  enabled: boolean;
  voice: string;
  apiKey: string;
  appId: string;
  secretId: string;
  secretKey: string;
  credentialSourceId: string;
  localBackend: TranscriptionBackendKind;
  localEndpoint: string;
  localLanguage: string;
  localTimeoutMs: number;
}

interface DragState {
  category: SpeechCategory;
  id: string;
}

interface ApiErrorPayload {
  error?: {
    message?: string;
  };
}

const KIND_LABELS: Record<SpeechKind, string> = {
  edge: "Edge TTS",
  google: "Google Gemini",
  groq: "Groq Whisper",
  local: "本地转写",
  tencent: "腾讯云录音文件识别"
};

const CATEGORY_KINDS: Record<SpeechCategory, SpeechKind[]> = {
  asr: ["local", "google", "groq", "tencent"],
  tts: ["edge", "google"]
};

const CATEGORY_LABELS: Record<SpeechCategory, string> = {
  asr: "转写",
  tts: "朗读"
};

const CATEGORY_DESCRIPTIONS: Record<SpeechCategory, string> = {
  asr: "停录后可对当前回答发起本地或云端转写。",
  tts: "对当前显示的问题原文进行试听与在线朗读。"
};

const TRANSFER_NOTES: Record<SpeechCategory, string> = {
  asr: "开启降级后，同一段录音可能依序发送给多家已启用转写服务。本地项只在本机处理。",
  tts: "开启降级后，同一道问题原文可能依序发送给多家已启用朗读服务。"
};

const LOCAL_BACKEND_LABELS: Record<TranscriptionBackendKind, string> = {
  system_speech: "Windows System.Speech",
  whisper_http: "whisper.cpp HTTP"
};

function withConnections(
  settings: SpeechSettingsData,
  category: SpeechCategory,
  connections: SpeechConnection[]
): SpeechSettingsData {
  return {
    ...settings,
    [category]: {
      ...settings[category],
      connections
    }
  };
}

function withFallback(
  settings: SpeechSettingsData,
  category: SpeechCategory,
  fallback: boolean
): SpeechSettingsData {
  return {
    ...settings,
    [category]: {
      ...settings[category],
      fallback
    }
  };
}

export function moveSpeechConnection(
  settings: SpeechSettingsData,
  category: SpeechCategory,
  id: string,
  offset: -1 | 1
): SpeechSettingsData {
  const connections = settings[category].connections;
  const currentIndex = connections.findIndex((connection) => connection.id === id);
  const nextIndex = Math.min(
    Math.max(currentIndex + offset, 0),
    connections.length - 1
  );
  if (currentIndex < 0 || currentIndex === nextIndex) {
    return settings;
  }
  const reordered = [...connections];
  const [connection] = reordered.splice(currentIndex, 1);
  reordered.splice(nextIndex, 0, connection);
  return withConnections(settings, category, reordered);
}

export function reorderSpeechConnection(
  settings: SpeechSettingsData,
  category: SpeechCategory,
  draggedId: string,
  targetId: string
): SpeechSettingsData {
  const connections = settings[category].connections;
  const dragged = connections.find((connection) => connection.id === draggedId);
  if (!dragged || draggedId === targetId) {
    return settings;
  }
  const targetIndex = connections.findIndex(
    (connection) => connection.id === targetId
  );
  if (targetIndex < 0) {
    return settings;
  }
  const remaining = connections.filter(
    (connection) => connection.id !== draggedId
  );
  const reordered = [...remaining];
  reordered.splice(targetIndex, 0, dragged);
  return withConnections(settings, category, reordered);
}

function newDraft(category: SpeechCategory): ConnectionDraft {
  const kind = CATEGORY_KINDS[category][0];
  return {
    apiKey: "",
    appId: "",
    category,
    credentialSourceId: "",
    enabled: false,
    kind,
    localBackend: "whisper_http",
    localEndpoint: "http://127.0.0.1:8080/inference",
    localLanguage: "zh-CN",
    localTimeoutMs: 45_000,
    name: "",
    secretId: "",
    secretKey: "",
    voice: ""
  };
}

function draftFromConnection(
  category: SpeechCategory,
  connection: SpeechConnection
): ConnectionDraft {
  return {
    apiKey: "",
    appId: "",
    category,
    credentialSourceId: connection.credentialSourceId ?? "",
    enabled: connection.enabled,
    id: connection.id,
    kind: connection.kind,
    localBackend: connection.local?.backend ?? "whisper_http",
    localEndpoint:
      connection.local?.endpoint ?? "http://127.0.0.1:8080/inference",
    localLanguage: connection.local?.language ?? "zh-CN",
    localTimeoutMs: connection.local?.timeoutMs ?? 45_000,
    name: connection.name,
    secretId: "",
    secretKey: "",
    voice: connection.voice ?? ""
  };
}

function credentialsFromDraft(
  draft: ConnectionDraft
): SaveSpeechConnectionRequest["credentials"] {
  const credentials: NonNullable<SaveSpeechConnectionRequest["credentials"]> = {};
  if (draft.kind === "google" || draft.kind === "groq") {
    if (draft.apiKey.trim()) {
      credentials.apiKey = draft.apiKey.trim();
    }
  }
  if (draft.kind === "tencent") {
    if (draft.appId.trim()) {
      credentials.appId = draft.appId.trim();
    }
    if (draft.secretId.trim()) {
      credentials.secretId = draft.secretId.trim();
    }
    if (draft.secretKey.trim()) {
      credentials.secretKey = draft.secretKey.trim();
    }
  }
  return Object.keys(credentials).length > 0 ? credentials : undefined;
}

function canSaveDraft(
  draft: ConnectionDraft,
  existing: SpeechConnection | undefined
): boolean {
  if (!draft.name.trim()) {
    return false;
  }
  if (draft.kind === "local") {
    return Boolean(
      draft.localLanguage.trim() &&
        draft.localTimeoutMs >= 50 &&
        draft.localTimeoutMs <= 120_000 &&
        (draft.localBackend === "system_speech" ||
          draft.localEndpoint.trim())
    );
  }
  if (draft.kind === "edge") {
    return true;
  }
  if (draft.kind === "tencent") {
    return Boolean(
      existing?.hasCredentials ||
        (draft.appId.trim() &&
          draft.secretId.trim() &&
          draft.secretKey.trim())
    );
  }
  if (draft.category === "tts" && draft.kind === "google") {
    return Boolean(
      existing?.hasCredentials ||
        draft.apiKey.trim() ||
        draft.credentialSourceId
    );
  }
  return Boolean(existing?.hasCredentials || draft.apiKey.trim());
}

async function requestJson<T>(
  path: string,
  init?: RequestInit
): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: {
      ...(init?.body === undefined ? {} : { "Content-Type": "application/json" }),
      ...init?.headers
    }
  });
  const payload = (await response.json().catch(() => ({}))) as
    | T
    | ApiErrorPayload;
  if (!response.ok) {
    const errorPayload =
      typeof payload === "object" && payload !== null
        ? (payload as ApiErrorPayload)
        : undefined;
    const message =
      errorPayload?.error?.message
        ? errorPayload.error.message
        : `请求失败（${response.status}）`;
    throw new Error(message);
  }
  return payload as T;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function connectionSourceName(
  connection: SpeechConnection,
  settings: SpeechSettingsData
): string | undefined {
  if (!connection.credentialSourceId) {
    return undefined;
  }
  return settings.asr.connections.find(
    (candidate) => candidate.id === connection.credentialSourceId
  )?.name;
}

interface SpeechConnectionFormProps {
  draft: ConnectionDraft;
  existing?: SpeechConnection;
  availableKinds: SpeechKind[];
  sources: SpeechConnection[];
  saving: boolean;
  onChange: (draft: ConnectionDraft) => void;
  onCancel: () => void;
  onSave: (event: FormEvent) => void;
}

function SpeechConnectionForm({
  draft,
  existing,
  availableKinds,
  sources,
  saving,
  onChange,
  onCancel,
  onSave
}: SpeechConnectionFormProps): JSX.Element {
  const categoryLabel = CATEGORY_LABELS[draft.category];
  const credentialPlaceholder = existing?.hasCredentials
    ? "已保存在后端，留空保持不变"
    : "";

  function update<K extends keyof ConnectionDraft>(
    key: K,
    value: ConnectionDraft[K]
  ): void {
    onChange({ ...draft, [key]: value });
  }

  return (
    <form className="speech-form" onSubmit={onSave}>
      <div className="speech-form__heading">
        <div>
          <p className="section-kicker">
            {existing ? "编辑连接" : `添加${categoryLabel}连接`}
          </p>
          <h4>{draft.name.trim() || `${categoryLabel}连接`}</h4>
        </div>
        <button className="text-button" type="button" onClick={onCancel}>
          取消
        </button>
      </div>

      <div className="speech-form__grid">
        <label className="field">
          <span>服务类型</span>
          <select
            value={draft.kind}
            disabled={Boolean(existing)}
            onChange={(event) => {
              const kind = event.target.value as SpeechKind;
              onChange({
                ...draft,
                kind,
                ...(kind === "local" && !draft.name.trim()
                  ? { name: "本地转写" }
                  : {})
              });
            }}
          >
            {availableKinds.map((kind) => (
              <option value={kind} key={kind}>
                {KIND_LABELS[kind]}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>连接名称</span>
          <input
            value={draft.name}
            onChange={(event) => update("name", event.target.value)}
            placeholder="例如：Google 主账号"
            required
          />
        </label>
      </div>

      {draft.kind === "local" ? (
        <div className="speech-form__local">
          <div className="speech-form__grid">
            <label className="field">
              <span>本地后端</span>
              <select
                value={draft.localBackend}
                onChange={(event) =>
                  update(
                    "localBackend",
                    event.target.value as TranscriptionBackendKind
                  )
                }
              >
                {Object.entries(LOCAL_BACKEND_LABELS).map(([backend, label]) => (
                  <option value={backend} key={backend}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>识别语言</span>
              <input
                value={draft.localLanguage}
                onChange={(event) =>
                  update("localLanguage", event.target.value)
                }
                placeholder="zh-CN"
                required
              />
            </label>
          </div>
          {draft.localBackend === "whisper_http" ? (
            <label className="field">
              <span>回环推理地址</span>
              <input
                type="url"
                value={draft.localEndpoint}
                onChange={(event) =>
                  update("localEndpoint", event.target.value)
                }
                placeholder="http://127.0.0.1:8080/inference"
                required
              />
            </label>
          ) : null}
          <div className="speech-form__grid">
            <label className="field">
              <span>转写超时毫秒</span>
              <input
                type="number"
                min={50}
                max={120000}
                value={draft.localTimeoutMs}
                onChange={(event) =>
                  update("localTimeoutMs", Number(event.target.value))
                }
                required
              />
            </label>
            <p className="speech-form__hint">
              {draft.localBackend === "system_speech"
                ? "使用 Windows 语言包，录音不会发送到云端。"
                : "仅允许本机回环 HTTP 地址，录音不会发送到云端。"}
            </p>
          </div>
        </div>
      ) : null}

      {draft.category === "tts" ? (
        <label className="field">
          <span>音色标识（可选）</span>
          <input
            value={draft.voice}
            onChange={(event) => update("voice", event.target.value)}
            placeholder="使用服务默认音色"
          />
        </label>
      ) : null}

      {draft.kind === "google" || draft.kind === "groq" ? (
        <>
          {draft.category === "tts" && draft.kind === "google" ? (
            <label className="field">
              <span>复用 Google ASR 凭据（可选）</span>
              <select
                value={draft.credentialSourceId}
                onChange={(event) => {
                  const credentialSourceId = event.target.value;
                  onChange({
                    ...draft,
                    apiKey: credentialSourceId ? "" : draft.apiKey,
                    credentialSourceId
                  });
                }}
              >
                <option value="">使用独立 API Key</option>
                {sources.map((source) => (
                  <option value={source.id} key={source.id}>
                    {source.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {draft.credentialSourceId ? null : (
            <label className="field">
              <span>API Key</span>
              <input
                type="password"
                value={draft.apiKey}
                onChange={(event) => update("apiKey", event.target.value)}
                placeholder={credentialPlaceholder || "仅保存到本地后端"}
                autoComplete="new-password"
              />
            </label>
          )}
        </>
      ) : null}

      {draft.kind === "tencent" ? (
        <div className="speech-form__grid">
          <label className="field">
            <span>App ID</span>
            <input
              value={draft.appId}
              onChange={(event) => update("appId", event.target.value)}
              placeholder={credentialPlaceholder || "腾讯云 App ID"}
            />
          </label>
          <label className="field">
            <span>Secret ID</span>
            <input
              value={draft.secretId}
              onChange={(event) => update("secretId", event.target.value)}
              placeholder={credentialPlaceholder || "腾讯云 Secret ID"}
            />
          </label>
          <label className="field">
            <span>Secret Key</span>
            <input
              type="password"
              value={draft.secretKey}
              onChange={(event) => update("secretKey", event.target.value)}
              placeholder={credentialPlaceholder || "腾讯云 Secret Key"}
              autoComplete="new-password"
            />
          </label>
        </div>
      ) : null}

      {draft.kind === "edge" ? (
        <p className="speech-form__hint">
          Edge 通过在线服务合成语音，无需填写密钥。
        </p>
      ) : null}

      <label className="speech-form__enable">
        <input
          type="checkbox"
          checked={draft.enabled}
          onChange={(event) => update("enabled", event.target.checked)}
        />
        <span>保存后启用此连接</span>
      </label>

      <div className="speech-form__actions">
        <button
          className="button button--primary"
          type="submit"
          disabled={saving || !canSaveDraft(draft, existing)}
        >
          <Check size={15} strokeWidth={2} aria-hidden="true" />
          {saving ? "正在保存…" : "保存连接"}
        </button>
      </div>
    </form>
  );
}

interface ConnectionRowProps {
  connection: SpeechConnection;
  index: number;
  total: number;
  isDefault: boolean;
  settings: SpeechSettingsData;
  busy: boolean;
  dragging: boolean;
  onDelete: (connection: SpeechConnection) => void;
  onDragEnd: () => void;
  onDragStart: (event: DragEvent<HTMLLIElement>, connection: SpeechConnection) => void;
  onDrop: (event: DragEvent<HTMLLIElement>, connection: SpeechConnection) => void;
  onEdit: (connection: SpeechConnection) => void;
  onMove: (connection: SpeechConnection, offset: -1 | 1) => void;
  onTest: (connection: SpeechConnection) => void;
  onToggle: (connection: SpeechConnection, enabled: boolean) => void;
}

function ConnectionRow({
  connection,
  index,
  total,
  isDefault,
  settings,
  busy,
  dragging,
  onDelete,
  onDragEnd,
  onDragStart,
  onDrop,
  onEdit,
  onMove,
  onTest,
  onToggle
}: ConnectionRowProps): JSX.Element {
  const sourceName = connectionSourceName(connection, settings);
  return (
    <li
      className={
        dragging
          ? "speech-connection speech-connection--dragging"
          : "speech-connection"
      }
      draggable
      onDragEnd={onDragEnd}
      onDragOver={(event) => event.preventDefault()}
      onDragStart={(event) => onDragStart(event, connection)}
      onDrop={(event) => onDrop(event, connection)}
    >
      <div className="speech-connection__order" aria-hidden="true">
        <span className="speech-connection__grip">
          <GripVertical size={14} strokeWidth={1.9} />
        </span>
        <span>{index + 1}</span>
      </div>

      <div className="speech-connection__identity">
        <div className="speech-connection__title">
          <strong>{connection.name}</strong>
          {isDefault ? (
            <span className="badge">首选</span>
          ) : null}
          {!connection.enabled ? (
            <span className="badge badge--muted">已停用</span>
          ) : null}
        </div>
        <p>{KIND_LABELS[connection.kind]}</p>
        <div className="speech-connection__meta">
          {connection.voice ? <span>音色 {connection.voice}</span> : null}
          {connection.kind === "local" ? (
            <>
              <span>本机处理</span>
              <span>
                {connection.local
                  ? LOCAL_BACKEND_LABELS[connection.local.backend]
                  : "本地转写"}
              </span>
              {connection.local?.language ? (
                <span>{connection.local.language}</span>
              ) : null}
            </>
          ) : connection.kind === "edge" ? (
            <span>无需凭据</span>
          ) : sourceName ? (
            <span>复用 ASR 凭据（{sourceName}）</span>
          ) : connection.hasCredentials ? (
            <span>后端已保存凭据</span>
          ) : (
            <span className="speech-connection__credential-warning">
              尚未配置凭据
            </span>
          )}
        </div>
      </div>

      <div className="speech-connection__actions">
        <label className="speech-connection__enabled">
          <input
            type="checkbox"
            aria-label={`启用 ${connection.name}`}
            checked={connection.enabled}
            disabled={busy}
            onChange={(event) => onToggle(connection, event.target.checked)}
          />
          <span>启用</span>
        </label>
        <button
          className="text-button"
          type="button"
          aria-label={`测试 ${connection.name}`}
          disabled={busy || !connection.enabled}
          onClick={() => onTest(connection)}
        >
          <RefreshCw size={13} strokeWidth={1.9} aria-hidden="true" />
          {busy ? "测试中…" : "测试"}
        </button>
        <button
          className="text-button"
          type="button"
          aria-label={`编辑 ${connection.name}`}
          disabled={busy}
          onClick={() => onEdit(connection)}
        >
          <Pencil size={13} strokeWidth={1.9} aria-hidden="true" />
          编辑
        </button>
        <div className="speech-connection__move">
          <button
            className="speech-icon-button"
            type="button"
            aria-label={`上移 ${connection.name}`}
            disabled={busy || index === 0}
            onClick={() => onMove(connection, -1)}
          >
            <ArrowUp size={14} strokeWidth={1.9} aria-hidden="true" />
          </button>
          <button
            className="speech-icon-button"
            type="button"
            aria-label={`下移 ${connection.name}`}
            disabled={busy || index === total - 1}
            onClick={() => onMove(connection, 1)}
          >
            <ArrowDown size={14} strokeWidth={1.9} aria-hidden="true" />
          </button>
        </div>
        <button
          className="text-button text-button--danger"
          type="button"
          aria-label={`删除 ${connection.name}`}
          disabled={busy}
          onClick={() => onDelete(connection)}
        >
          <Trash2 size={13} strokeWidth={1.9} aria-hidden="true" />
          删除
        </button>
      </div>
    </li>
  );
}

interface SpeechCategoryPanelProps {
  category: SpeechCategory;
  categorySettings: SpeechCategorySettings;
  draft: ConnectionDraft | null;
  settings: SpeechSettingsData;
  busyId: string | null;
  saving: boolean;
  dragging: DragState | null;
  onChangeDraft: (draft: ConnectionDraft) => void;
  onCancelDraft: () => void;
  onDelete: (connection: SpeechConnection) => void;
  onDrop: (event: DragEvent<HTMLLIElement>, connection: SpeechConnection) => void;
  onDragEnd: () => void;
  onDragStart: (event: DragEvent<HTMLLIElement>, connection: SpeechConnection) => void;
  onEdit: (connection: SpeechConnection) => void;
  onFallback: (fallback: boolean) => void;
  onMove: (connection: SpeechConnection, offset: -1 | 1) => void;
  onOpenAdd: () => void;
  onSave: (event: FormEvent) => void;
  onTest: (connection: SpeechConnection) => void;
  onToggle: (connection: SpeechConnection, enabled: boolean) => void;
}

function SpeechCategoryPanel({
  category,
  categorySettings,
  draft,
  settings,
  busyId,
  saving,
  dragging,
  onChangeDraft,
  onCancelDraft,
  onDelete,
  onDrop,
  onDragEnd,
  onDragStart,
  onEdit,
  onFallback,
  onMove,
  onOpenAdd,
  onSave,
  onTest,
  onToggle
}: SpeechCategoryPanelProps): JSX.Element {
  const categoryLabel = CATEGORY_LABELS[category];
  const panelTitleId = `speech-${category}-title`;
  const enabledRecording = categorySettings.connections.some(
    (connection) => connection.enabled
  );
  const defaultConnectionId = categorySettings.connections.find(
    (connection) => connection.enabled
  )?.id;
  const editingExisting = draft?.id
    ? categorySettings.connections.find((connection) => connection.id === draft.id)
    : undefined;
  const availableKinds = CATEGORY_KINDS[category];
  const sources =
    category === "tts"
      ? settings.asr.connections.filter(
          (connection) =>
            connection.kind === "google" &&
            (connection.hasCredentials || Boolean(connection.credentialSourceId))
        )
      : [];

  return (
    <section
      className={`speech-panel speech-panel--${category}`}
      aria-labelledby={panelTitleId}
    >
      <div className="speech-panel__heading">
        <div className="linear-speech-panel__title">
          <span className="linear-speech-panel__icon" aria-hidden="true">
            {category === "asr" ? (
              <Mic2 size={18} strokeWidth={1.8} />
            ) : (
              <Volume2 size={18} strokeWidth={1.8} />
            )}
          </span>
          <div>
            <p className="section-kicker">
              {category === "asr" ? "ASR" : "TTS"}
            </p>
            <h3 id={panelTitleId}>
              {category === "asr" ? "录音转写" : "问题朗读"}
            </h3>
            <p>{CATEGORY_DESCRIPTIONS[category]}</p>
          </div>
        </div>
        <button className="button button--quiet" type="button" onClick={onOpenAdd}>
          <Plus size={15} strokeWidth={2} aria-hidden="true" />
          添加{categoryLabel}连接
        </button>
      </div>

      <div className="speech-fallback">
        <label className="speech-fallback__switch">
          <input
            type="checkbox"
            aria-label={
              category === "tts" ? "朗读自动降级" : "转写自动降级"
            }
            checked={categorySettings.fallback}
            disabled={busyId !== null}
            onChange={(event) => onFallback(event.target.checked)}
          />
          <span>自动降级</span>
        </label>
        <p>{TRANSFER_NOTES[category]}</p>
      </div>

      {category === "asr" && !enabledRecording ? (
        <p className="speech-panel__local-note">
          当前没有启用的录音转写。录音后仍可转为文字输入后继续作答。
        </p>
      ) : null}

      {category === "tts" ? (
        <p className="speech-panel__auto-read">自动朗读默认关闭。</p>
      ) : null}

      {draft ? (
        <SpeechConnectionForm
          draft={draft}
          existing={editingExisting}
          availableKinds={availableKinds}
          sources={sources}
          saving={saving}
          onChange={onChangeDraft}
          onCancel={onCancelDraft}
          onSave={onSave}
        />
      ) : null}

      <p className="speech-panel__sort-help">
        <GripVertical size={14} strokeWidth={1.9} aria-hidden="true" />
        拖动连接，或使用上移、下移按钮调整顺序。第一条已启用连接为默认。
      </p>

      {categorySettings.connections.length === 0 ? (
        <p className="empty-note">尚未添加{categoryLabel}连接。</p>
      ) : (
        <ol className="speech-connections" aria-label={`${categoryLabel}连接顺序`}>
          {categorySettings.connections.map((connection, index) => (
            <ConnectionRow
              connection={connection}
              index={index}
              total={categorySettings.connections.length}
              isDefault={connection.id === defaultConnectionId}
              settings={settings}
              busy={busyId === connection.id}
              dragging={
                dragging?.category === category && dragging.id === connection.id
              }
              key={connection.id}
              onDelete={onDelete}
              onDragEnd={onDragEnd}
              onDragStart={onDragStart}
              onDrop={onDrop}
              onEdit={onEdit}
              onMove={onMove}
              onTest={onTest}
              onToggle={onToggle}
            />
          ))}
        </ol>
      )}
    </section>
  );
}

export function SpeechSettings({
  initialSettings
}: SpeechSettingsProps): JSX.Element {
  const [settings, setSettings] = useState<SpeechSettingsData | null>(
    initialSettings ?? null
  );
  const [loadError, setLoadError] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [draft, setDraft] = useState<ConnectionDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [dragging, setDragging] = useState<DragState | null>(null);
  const [audioUrl, setAudioUrl] = useState("");
  const audioRef = useRef<HTMLAudioElement>(null);
  const orderQueueRef = useRef<Promise<void>>(Promise.resolve());
  const orderRevisionRef = useRef<Record<SpeechCategory, number>>({
    asr: 0,
    tts: 0
  });

  function applySettings(next: SpeechSettingsData): void {
    setSettings(next);
    setLoadError("");
  }

  async function refreshSettings(): Promise<void> {
    setLoadError("");
    try {
      const loaded = await requestJson<SpeechSettingsData>("/api/speech/settings");
      applySettings(loaded);
    } catch (requestError) {
      setLoadError(errorMessage(requestError, "无法读取语音设置。"));
    }
  }

  useEffect(() => {
    if (initialSettings) {
      return;
    }
    const controller = new AbortController();
    void requestJson<SpeechSettingsData>("/api/speech/settings", {
      signal: controller.signal
    })
      .then((loaded) => {
        if (!controller.signal.aborted) {
          applySettings(loaded);
        }
      })
      .catch((requestError: unknown) => {
        if (!controller.signal.aborted) {
          setLoadError(errorMessage(requestError, "无法读取语音设置。"));
        }
      });
    return () => controller.abort();
  }, [initialSettings]);

  useEffect(() => {
    return () => {
      if (audioUrl) {
        URL.revokeObjectURL(audioUrl);
      }
    };
  }, [audioUrl]);

  function persistOrder(next: SpeechSettingsData, category: SpeechCategory): void {
    const revision = ++orderRevisionRef.current[category];
    setSettings(next);
    setError("");
    const body: OrderSpeechConnectionsRequest = {
      category,
      fallback: next[category].fallback,
      ids: next[category].connections.map((connection) => connection.id)
    };
    orderQueueRef.current = orderQueueRef.current
      .catch(() => undefined)
      .then(async () => {
        const saved = await requestJson<SpeechSettingsData>("/api/speech/order", {
          body: JSON.stringify(body),
          method: "PUT"
        });
        if (orderRevisionRef.current[category] === revision) {
          applySettings(saved);
        }
      })
      .catch(async (requestError: unknown) => {
        if (orderRevisionRef.current[category] === revision) {
          setError(errorMessage(requestError, "无法保存连接顺序。"));
          await refreshSettings();
        }
      });
  }

  function openAdd(category: SpeechCategory): void {
    setDraft(newDraft(category));
    setMessage("");
    setError("");
  }

  function openEdit(category: SpeechCategory, connection: SpeechConnection): void {
    setDraft(draftFromConnection(category, connection));
    setMessage("");
    setError("");
  }

  async function saveDraft(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!settings || !draft) {
      return;
    }
    const existing = draft.id
      ? settings[draft.category].connections.find(
          (connection) => connection.id === draft.id
        )
      : undefined;
    if (!canSaveDraft(draft, existing)) {
      setError("请填写连接名称和所需凭据。");
      return;
    }
    const credentials = credentialsFromDraft(draft);
    const body: SaveSpeechConnectionRequest = {
      category: draft.category,
      enabled: draft.enabled,
      kind: draft.kind,
      name: draft.name.trim(),
      ...(draft.id ? { id: draft.id } : {}),
      ...(draft.category === "tts" && draft.voice.trim()
        ? { voice: draft.voice.trim() }
        : {}),
      ...(draft.category === "tts" &&
      draft.kind === "google" &&
      draft.credentialSourceId
        ? { credentialSourceId: draft.credentialSourceId }
        : {}),
      ...(draft.kind === "local"
        ? {
            local: {
              backend: draft.localBackend,
              endpoint:
                draft.localBackend === "whisper_http"
                  ? draft.localEndpoint.trim()
                  : null,
              language: draft.localLanguage.trim(),
              timeoutMs: draft.localTimeoutMs
            }
          }
        : {}),
      ...(credentials ? { credentials } : {})
    };

    setSaving(true);
    setMessage("");
    setError("");
    try {
      const saved = await requestJson<SpeechSettingsData>(
        "/api/speech/connections",
        {
          body: JSON.stringify(body),
          method: "POST"
        }
      );
      applySettings(saved);
      setDraft(null);
      setMessage(`${body.name} 已保存。`);
    } catch (requestError) {
      setError(errorMessage(requestError, "无法保存连接。"));
    } finally {
      setSaving(false);
    }
  }

  async function toggleConnection(
    category: SpeechCategory,
    connection: SpeechConnection,
    enabled: boolean
  ): Promise<void> {
    setBusyId(connection.id);
    setMessage("");
    setError("");
    const body: SaveSpeechConnectionRequest = {
      category,
      enabled,
      id: connection.id,
      kind: connection.kind,
      name: connection.name,
      ...(connection.voice ? { voice: connection.voice } : {}),
      ...(connection.credentialSourceId
        ? { credentialSourceId: connection.credentialSourceId }
        : {}),
      ...(connection.kind === "local" && connection.local
        ? {
            local: {
              backend: connection.local.backend,
              endpoint: connection.local.endpoint,
              language: connection.local.language,
              timeoutMs: connection.local.timeoutMs
            }
          }
        : {})
    };
    try {
      const saved = await requestJson<SpeechSettingsData>(
        "/api/speech/connections",
        {
          body: JSON.stringify(body),
          method: "POST"
        }
      );
      applySettings(saved);
      setMessage(`${connection.name} 已${enabled ? "启用" : "停用"}。`);
    } catch (requestError) {
      setError(errorMessage(requestError, "无法更新连接状态。"));
    } finally {
      setBusyId(null);
    }
  }

  async function deleteConnection(
    category: SpeechCategory,
    connection: SpeechConnection
  ): Promise<void> {
    if (
      !window.confirm(
        `删除${CATEGORY_LABELS[category]}连接“${connection.name}”？`
      )
    ) {
      return;
    }
    setBusyId(connection.id);
    setMessage("");
    setError("");
    try {
      const saved = await requestJson<SpeechSettingsData>(
        `/api/speech/connections/${encodeURIComponent(connection.id)}`,
        { method: "DELETE" }
      );
      applySettings(saved);
      if (draft?.id === connection.id) {
        setDraft(null);
      }
      setMessage(`${connection.name} 已删除。`);
    } catch (requestError) {
      setError(errorMessage(requestError, "无法删除连接。"));
    } finally {
      setBusyId(null);
    }
  }

  async function testConnection(
    category: SpeechCategory,
    connection: SpeechConnection
  ): Promise<void> {
    setBusyId(connection.id);
    setMessage("");
    setError("");
    try {
      const response = await fetch("/api/speech/test", {
        body: JSON.stringify({ id: connection.id }),
        headers: { "Content-Type": "application/json" },
        method: "POST"
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as ApiErrorPayload;
        throw new Error(
          payload.error?.message ?? `连接测试失败（${response.status}）`
        );
      }
      if (category === "asr") {
        const result = (await response.json()) as {
          ok?: boolean;
          message?: string;
        };
        if (!result.ok) {
          throw new Error(result.message ?? "连接测试未通过。");
        }
        setMessage(`${connection.name} 连接测试成功。`);
      } else {
        const audio = await response.blob();
        if (audio.size === 0) {
          throw new Error("试听没有返回音频。");
        }
        if (audioUrl) {
          URL.revokeObjectURL(audioUrl);
        }
        const nextAudioUrl = URL.createObjectURL(audio);
        setAudioUrl(nextAudioUrl);
        window.setTimeout(() => {
          void audioRef.current?.play().catch(() => undefined);
        }, 0);
        setMessage(`${connection.name} 已生成试听音频。`);
      }
    } catch (requestError) {
      setError(errorMessage(requestError, "无法测试连接。"));
    } finally {
      setBusyId(null);
    }
  }

  function moveConnection(
    category: SpeechCategory,
    connection: SpeechConnection,
    offset: -1 | 1
  ): void {
    if (!settings) {
      return;
    }
    const next = moveSpeechConnection(settings, category, connection.id, offset);
    if (next !== settings) {
      persistOrder(next, category);
    }
  }

  function setFallback(category: SpeechCategory, fallback: boolean): void {
    if (!settings) {
      return;
    }
    persistOrder(withFallback(settings, category, fallback), category);
  }

  function startDrag(
    category: SpeechCategory,
    event: DragEvent<HTMLLIElement>,
    connection: SpeechConnection
  ): void {
    const target = event.target as HTMLElement;
    if (target.closest("button, input, select")) {
      event.preventDefault();
      return;
    }
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(
      "application/x-interviewall-speech",
      JSON.stringify({ category, id: connection.id })
    );
    setDragging({ category, id: connection.id });
  }

  function dropConnection(
    category: SpeechCategory,
    event: DragEvent<HTMLLIElement>,
    target: SpeechConnection
  ): void {
    event.preventDefault();
    if (!settings) {
      return;
    }
    let dragged = dragging;
    const serialized = event.dataTransfer.getData(
      "application/x-interviewall-speech"
    );
    if (serialized) {
      try {
        dragged = JSON.parse(serialized) as DragState;
      } catch {
        dragged = null;
      }
    }
    setDragging(null);
    if (!dragged || dragged.category !== category) {
      return;
    }
    const next = reorderSpeechConnection(
      settings,
      category,
      dragged.id,
      target.id
    );
    if (next !== settings) {
      persistOrder(next, category);
    }
  }

  return (
    <section
      className="speech-settings linear-speech"
      aria-labelledby="speech-settings-title"
    >
      <header className="speech-settings__header">
        <div className="linear-speech__title">
          <span className="linear-speech__icon" aria-hidden="true">
            <AudioLines size={20} strokeWidth={1.8} />
          </span>
          <div>
            <p className="section-kicker">录音与朗读</p>
            <h2 id="speech-settings-title">转写与朗读</h2>
          </div>
        </div>
        <p className="speech-settings__privacy">
          <ShieldCheck size={15} strokeWidth={1.9} aria-hidden="true" />
          <span>云端服务会接收测试、转写或朗读所需的录音及问题原文。本地转写只调用本机回环服务或 Windows 语音功能。凭据只由本地后端保存和使用。</span>
        </p>
      </header>

      {message ? (
        <p className="notice notice--success" role="status">
          {message}
        </p>
      ) : null}
      {error ? (
        <p className="notice notice--error" role="alert">
          {error}
        </p>
      ) : null}

      {settings === null && !loadError ? (
        <p className="loading-note" role="status">正在读取语音设置…</p>
      ) : null}
      {settings === null && loadError ? (
        <div className="speech-settings__load-error">
          <p className="notice notice--error" role="alert">{loadError}</p>
          <button
            className="button button--quiet"
            type="button"
            onClick={() => void refreshSettings()}
          >
            重试
          </button>
        </div>
      ) : null}

      {settings ? (
        <div className="speech-settings__panels">
          {(["asr", "tts"] as const).map((category) => (
            <SpeechCategoryPanel
              category={category}
              categorySettings={settings[category]}
              draft={draft?.category === category ? draft : null}
              settings={settings}
              busyId={busyId}
              saving={saving}
              dragging={dragging}
              key={category}
              onChangeDraft={setDraft}
              onCancelDraft={() => setDraft(null)}
              onDelete={(connection) =>
                void deleteConnection(category, connection)
              }
              onDragEnd={() => setDragging(null)}
              onDragStart={(event, connection) =>
                startDrag(category, event, connection)
              }
              onDrop={(event, connection) =>
                dropConnection(category, event, connection)
              }
              onEdit={(connection) => openEdit(category, connection)}
              onFallback={(fallback) => setFallback(category, fallback)}
              onMove={(connection, offset) =>
                moveConnection(category, connection, offset)
              }
              onOpenAdd={() => openAdd(category)}
              onSave={(event) => void saveDraft(event)}
              onTest={(connection) => void testConnection(category, connection)}
              onToggle={(connection, enabled) =>
                void toggleConnection(category, connection, enabled)
              }
            />
          ))}
        </div>
      ) : null}

      {audioUrl ? (
        <audio
          ref={audioRef}
          className="speech-settings__audio"
          aria-label="朗读试听音频"
          controls
          src={audioUrl}
        />
      ) : null}
    </section>
  );
}

export default SpeechSettings;
