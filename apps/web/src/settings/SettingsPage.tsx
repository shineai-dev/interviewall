import { type FormEvent, useEffect, useState } from "react";

import type {
  ProviderConnection,
  ProviderKind,
  ProviderSettings,
  SaveVoiceSettingsRequest,
  VoiceSettings
} from "../../../../packages/contracts/src/index.js";
import {
  checkConnection,
  deleteConnection,
  readSettings,
  readVoiceSettings,
  saveConnection,
  saveVoiceSettings,
  setDefaultRoute
} from "./api.js";

const KIND_LABELS: Record<ProviderKind, string> = {
  api: "OpenAI 兼容接口",
  codex: "Codex app-server",
  dsh: "DeepSeek Harness ACP",
  codebuddy: "CodeBuddy ACP"
};

interface SettingsPageProps {
  onOpenInterviews: () => void;
}

interface Draft {
  id: string;
  kind: ProviderKind;
  name: string;
  endpoint: string;
  defaultModel: string;
  apiKey: string;
}

function newDraft(): Draft {
  return {
    apiKey: "",
    defaultModel: "",
    endpoint: "",
    id: `connection-${crypto.randomUUID().slice(0, 8)}`,
    kind: "api",
    name: ""
  };
}

export function SettingsPage({ onOpenInterviews }: SettingsPageProps) {
  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "error"; message: string }
    | { status: "ready"; settings: ProviderSettings }
  >({ status: "loading" });
  const [draft, setDraft] = useState<Draft>(newDraft);
  const [saving, setSaving] = useState(false);
  const [checking, setChecking] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [errorMessage, setErrorMessage] = useState("");
  const [voiceSettings, setVoiceSettings] = useState<VoiceSettings | null>(
    null
  );
  const [voiceDraft, setVoiceDraft] =
    useState<SaveVoiceSettingsRequest | null>(null);
  const [voiceSaving, setVoiceSaving] = useState(false);
  const [voiceMessage, setVoiceMessage] = useState("");
  const [voiceError, setVoiceError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    void readSettings()
      .then((settings) => {
        if (!controller.signal.aborted) {
          setState({ settings, status: "ready" });
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setState({
            message:
              error instanceof Error ? error.message : "无法读取连接设置。",
            status: "error"
          });
        }
      });
    void readVoiceSettings()
      .then((settings) => {
        if (!controller.signal.aborted) {
          setVoiceSettings(settings);
          setVoiceDraft({
            backend: settings.backend,
            endpoint: settings.endpoint,
            language: settings.language,
            timeoutMs: settings.timeoutMs
          });
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setVoiceError(
            error instanceof Error ? error.message : "无法读取语音转写设置。"
          );
        }
      });
    return () => controller.abort();
  }, []);

  function update<K extends keyof Draft>(key: K, value: Draft[K]): void {
    setDraft((current) => ({ ...current, [key]: value }));
  }

  async function refresh(): Promise<ProviderSettings> {
    const settings = await readSettings();
    setState({ settings, status: "ready" });
    return settings;
  }

  async function handleSave(event: FormEvent): Promise<void> {
    event.preventDefault();
    setSaving(true);
    setMessage("");
    setErrorMessage("");
    try {
      const settings = await saveConnection(draft.id, {
        apiKey:
          draft.kind === "api" ? draft.apiKey || undefined : undefined,
        defaultModel: draft.defaultModel,
        endpoint: draft.kind === "api" ? draft.endpoint : undefined,
        kind: draft.kind,
        models: draft.defaultModel ? [draft.defaultModel] : [],
        name: draft.name
      });
      setState({ settings, status: "ready" });
      setDraft((current) => ({ ...current, apiKey: "" }));
      setMessage("连接已保存。");
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : "无法保存连接设置。"
      );
    } finally {
      setSaving(false);
    }
  }

  async function handleCheck(connection: ProviderConnection): Promise<void> {
    setChecking(connection.id);
    setMessage("");
    setErrorMessage("");
    try {
      const result = await checkConnection(
        connection.id,
        connection.defaultModel
      );
      await refresh();
      if (result.valid) {
        setMessage(`${connection.name}：${result.message}`);
      } else {
        setErrorMessage(`${connection.name}：${result.message}`);
      }
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : "无法检测连接。"
      );
    } finally {
      setChecking(null);
    }
  }

  async function handleDefault(
    connectionId: string,
    model: string
  ): Promise<void> {
    setErrorMessage("");
    try {
      const settings = await setDefaultRoute({
        route: { connectionId, model }
      });
      setState({ settings, status: "ready" });
      setMessage("已设为新面试的默认模型。");
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : "无法设置默认模型。"
      );
    }
  }

  async function handleDelete(connection: ProviderConnection): Promise<void> {
    if (!window.confirm(`删除连接“${connection.name}”？`)) {
      return;
    }
    try {
      const settings = await deleteConnection(connection.id);
      setState({ settings, status: "ready" });
      setMessage("连接已删除。");
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : "无法删除连接。"
      );
    }
  }

  async function handleVoiceSave(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!voiceDraft) {
      return;
    }
    setVoiceSaving(true);
    setVoiceMessage("");
    setVoiceError("");
    try {
      const saved = await saveVoiceSettings({
        backend: voiceDraft.backend,
        endpoint:
          voiceDraft.backend === "whisper_http"
            ? voiceDraft.endpoint
            : null,
        language: voiceDraft.language,
        timeoutMs: voiceDraft.timeoutMs
      });
      setVoiceSettings(saved);
      setVoiceDraft({
        backend: saved.backend,
        endpoint: saved.endpoint,
        language: saved.language,
        timeoutMs: saved.timeoutMs
      });
      setVoiceMessage("语音转写设置已保存。");
    } catch (error) {
      setVoiceError(
        error instanceof Error ? error.message : "无法保存语音转写设置。"
      );
    } finally {
      setVoiceSaving(false);
    }
  }

  function edit(connection: ProviderConnection): void {
    setDraft({
      apiKey: "",
      defaultModel: connection.defaultModel,
      endpoint: connection.endpoint ?? "",
      id: connection.id,
      kind: connection.kind,
      name: connection.name
    });
    setMessage("");
    setErrorMessage("");
  }

  const connections =
    state.status === "ready" ? state.settings.connections : [];
  const defaultRoute =
    state.status === "ready" ? state.settings.defaultRoute : null;
  const editingExisting = connections.some(
    (connection) => connection.id === draft.id
  );

  return (
    <section className="settings-workspace" aria-labelledby="settings-title">
      <header className="page-accent">
        <div>
          <p className="section-kicker">模型与连接</p>
          <h2 id="settings-title">连接设置</h2>
        </div>
        <button
          className="button button--quiet"
          type="button"
          onClick={() => setDraft(newDraft())}
        >
          新建连接
        </button>
      </header>

      {message ? (
        <p className="notice notice--success" role="status">
          {message}
        </p>
      ) : null}
      {errorMessage ? (
        <p className="notice notice--error" role="alert">
          {errorMessage}
        </p>
      ) : null}

      {state.status === "loading" ? (
        <p className="loading-note" role="status">正在读取连接设置…</p>
      ) : null}
      {state.status === "error" ? (
        <p className="notice notice--error" role="alert">{state.message}</p>
      ) : null}

      {state.status === "ready" ? (
        <>
          <div className="settings-grid">
            <aside className="connection-list" aria-label="已保存的连接">
              <div className="panel-heading panel-heading--compact">
                <div>
                  <p className="section-kicker">本地工作区</p>
                  <h3>连接</h3>
                </div>
                <span className="base-label">{connections.length} 个</span>
              </div>
              {connections.length === 0 ? (
                <p className="empty-note">
                  添加接口或本机 Agent 后即可开始模拟。
                </p>
              ) : (
                <ul className="connection-list-items">
                  {connections.map((connection) => {
                    const selected =
                      defaultRoute?.connectionId === connection.id &&
                      defaultRoute.model === connection.defaultModel;
                    return (
                      <li
                        className={
                          selected
                            ? "connection-card connection-card--default"
                            : "connection-card"
                        }
                        key={connection.id}
                      >
                        <div className="connection-card-heading">
                          <div>
                            <strong>{connection.name}</strong>
                            <p>{KIND_LABELS[connection.kind]}</p>
                          </div>
                          {selected ? (
                            <span className="badge">面试默认</span>
                          ) : null}
                        </div>
                        <p className="connection-model">
                          {connection.defaultModel}
                        </p>
                        <div className="connection-actions">
                          <button
                            className="text-button"
                            type="button"
                            onClick={() => edit(connection)}
                          >
                            编辑
                          </button>
                          <button
                            className="text-button"
                            type="button"
                            onClick={() => void handleCheck(connection)}
                            disabled={checking !== null}
                          >
                            {checking === connection.id ? "检测中…" : "检测"}
                          </button>
                          <button
                            className="text-button"
                            type="button"
                            onClick={() =>
                              void handleDefault(
                                connection.id,
                                connection.defaultModel
                              )
                            }
                            disabled={selected}
                          >
                            设为默认
                          </button>
                          <button
                            className="text-button text-button--danger"
                            type="button"
                            onClick={() => void handleDelete(connection)}
                          >
                            删除
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </aside>

            <form
              className="connection-form"
              onSubmit={(event) => void handleSave(event)}
            >
              <div className="panel-heading panel-heading--compact">
                <div>
                  <p className="section-kicker">
                    {editingExisting ? "编辑连接" : "添加连接"}
                  </p>
                  <h3>{draft.name || "新连接"}</h3>
                </div>
              </div>
              <label className="field">
                <span>连接类型</span>
                <select
                  value={draft.kind}
                  disabled={editingExisting}
                  onChange={(event) =>
                    update("kind", event.target.value as ProviderKind)
                  }
                >
                  {Object.entries(KIND_LABELS).map(([kind, label]) => (
                    <option value={kind} key={kind}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>连接名称</span>
                <input
                  value={draft.name}
                  onChange={(event) => update("name", event.target.value)}
                  placeholder="例如：本机 Codex"
                  required
                />
              </label>
              <label className="field">
                <span>连接标识</span>
                <input
                  value={draft.id}
                  onChange={(event) => update("id", event.target.value)}
                  pattern="[A-Za-z0-9][A-Za-z0-9._-]{0,63}"
                  required
                  readOnly={editingExisting}
                />
              </label>
              {editingExisting ? (
                <p className="setup-note">
                  连接目标已固定。需要更换连接类型或接口地址时，请新建连接。
                </p>
              ) : null}
              {draft.kind === "api" ? (
                <>
                  <label className="field">
                    <span>接口地址</span>
                    <input
                      type="url"
                      value={draft.endpoint}
                      onChange={(event) =>
                        update("endpoint", event.target.value)
                      }
                      placeholder="https://provider.example/v1"
                      readOnly={editingExisting}
                      required
                    />
                  </label>
                  <label className="field">
                    <span>API 密钥</span>
                    <input
                      type="password"
                      value={draft.apiKey}
                      onChange={(event) =>
                        update("apiKey", event.target.value)
                      }
                      placeholder={
                        editingExisting
                          ? "已保存，留空保持不变"
                          : "仅保存到本机受保护凭据"
                      }
                      autoComplete="new-password"
                    />
                  </label>
                </>
              ) : null}
              <label className="field">
                <span>模型</span>
                <input
                  value={draft.defaultModel}
                  onChange={(event) =>
                    update("defaultModel", event.target.value)
                  }
                  placeholder="保存后可检测并发现模型"
                  required
                />
              </label>
              <div className="form-actions">
                <button
                  className="button button--primary"
                  type="submit"
                  disabled={saving}
                >
                  {saving ? "正在保存…" : "保存连接"}
                </button>
                <button
                  className="button button--quiet"
                  type="button"
                  onClick={onOpenInterviews}
                >
                  查看面试
                </button>
              </div>
            </form>
          </div>

          <section
            className="voice-settings-panel"
            aria-labelledby="voice-settings-title"
          >
            <div className="panel-heading panel-heading--compact">
              <div>
                <p className="section-kicker">独立连接</p>
                <h3 id="voice-settings-title">语音转写</h3>
              </div>
              {voiceSettings ? (
                <span
                  className={
                    voiceSettings.available
                      ? "badge"
                      : "badge badge--warning"
                  }
                >
                  {voiceSettings.available ? "可用" : "待配置"}
                </span>
              ) : null}
            </div>
            {voiceMessage ? (
              <p className="notice notice--success" role="status">
                {voiceMessage}
              </p>
            ) : null}
            {voiceError ? (
              <p className="notice notice--error" role="alert">
                {voiceError}
              </p>
            ) : null}
            {voiceDraft ? (
              <form
                className="voice-settings-form"
                onSubmit={(event) => void handleVoiceSave(event)}
              >
                <label className="field">
                  <span>转写后端</span>
                  <select
                    value={voiceDraft.backend}
                    onChange={(event) =>
                      setVoiceDraft((current) =>
                        current
                          ? {
                              ...current,
                              backend: event.target.value as
                                | "whisper_http"
                                | "system_speech"
                            }
                          : current
                      )
                    }
                  >
                    <option value="whisper_http">
                      本机 whisper.cpp HTTP
                    </option>
                    <option value="system_speech">
                      Windows System.Speech
                    </option>
                  </select>
                </label>
                {voiceDraft.backend === "whisper_http" ? (
                  <label className="field">
                    <span>回环推理地址</span>
                    <input
                      type="url"
                      value={voiceDraft.endpoint ?? ""}
                      onChange={(event) =>
                        setVoiceDraft((current) =>
                          current
                            ? { ...current, endpoint: event.target.value }
                            : current
                        )
                      }
                      placeholder="http://127.0.0.1:8080/inference"
                      required
                    />
                  </label>
                ) : null}
                <label className="field">
                  <span>语言</span>
                  <input
                    value={voiceDraft.language}
                    onChange={(event) =>
                      setVoiceDraft((current) =>
                        current
                          ? { ...current, language: event.target.value }
                          : current
                      )
                    }
                    placeholder="zh-CN"
                    required
                  />
                </label>
                <label className="field">
                  <span>超时毫秒</span>
                  <input
                    type="number"
                    min={50}
                    max={120000}
                    value={voiceDraft.timeoutMs}
                    onChange={(event) =>
                      setVoiceDraft((current) =>
                        current
                          ? {
                              ...current,
                              timeoutMs: Number(event.target.value)
                            }
                          : current
                      )
                    }
                    required
                  />
                </label>
                <div className="form-actions">
                  <button
                    className="button button--primary"
                    type="submit"
                    disabled={voiceSaving}
                  >
                    {voiceSaving ? "正在保存…" : "保存转写设置"}
                  </button>
                  <p className="setup-note">
                    {voiceSettings?.message ??
                      "转写只调用本机回环服务或 Windows 语言包。"}
                  </p>
                </div>
              </form>
            ) : null}
          </section>
        </>
      ) : null}
    </section>
  );
}
