import { type FormEvent, useEffect, useMemo, useState } from "react";
import { ArrowLeft, Play } from "lucide-react";

import type {
  Interview,
  ProviderSettings,
  ResumeSummary,
  Route
} from "../../../../packages/contracts/src/index.js";
import { readSettings } from "../settings/api.js";
import { createInterview, startRound } from "./api.js";
import "./interview-create.css";

const AUTO_MODEL = "auto";
const ACP_KINDS = new Set<ProviderSettings["connections"][number]["kind"]>([
  "codex",
  "dsh",
  "codebuddy"
]);

interface RouteOption {
  connection: ProviderSettings["connections"][number];
  label: string;
  model: string;
}

interface InterviewCreateProps {
  resume: ResumeSummary;
  interview?: Interview;
  onStarted: (roundId: string) => void;
  onOpenSettings: () => void;
  onCancel: () => void;
}

export function InterviewCreate({
  resume,
  interview,
  onStarted,
  onOpenSettings,
  onCancel
}: InterviewCreateProps) {
  const nextFormalRound = interview !== undefined;
  const [settings, setSettings] = useState<
    | { status: "loading" }
    | { status: "ready"; value: ProviderSettings }
    | { status: "error"; message: string }
  >({ status: "loading" });
  const [role, setRole] = useState(interview?.role ?? "");
  const [company, setCompany] = useState(interview?.company ?? "");
  const [jd, setJd] = useState(interview?.jd ?? "");
  const [compensation, setCompensation] = useState(
    interview?.compensation ?? ""
  );
  const [route, setRoute] = useState<Route | null>(null);
  const [ignoreHistory, setIgnoreHistory] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [createRequestId] = useState(() => `create-interview-${crypto.randomUUID()}`);
  const [startRequestId] = useState(() => `start-round-${crypto.randomUUID()}`);

  useEffect(() => {
    const controller = new AbortController();
    void readSettings()
      .then((value) => {
        if (controller.signal.aborted) {
          return;
        }
        setSettings({ status: "ready", value });
        const initial =
          value.defaultRoute ??
          (value.connections[0]
            ? {
                connectionId: value.connections[0].id,
                model: value.connections[0].defaultModel
              }
            : null);
        setRoute(initial);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setSettings({
            message:
              error instanceof Error ? error.message : "无法读取模型连接。",
            status: "error"
          });
        }
      });
    return () => controller.abort();
  }, []);

  const routeOptions = useMemo(() => {
    if (settings.status !== "ready") {
      return [];
    }
    return settings.value.connections.flatMap((connection) =>
      [
        ...(ACP_KINDS.has(connection.kind) &&
        (connection.defaultModel === AUTO_MODEL ||
          connection.models.includes(AUTO_MODEL))
          ? [
              {
                connection,
                label:
                  connection.kind === "codex"
                    ? "跟随本机当前默认"
                    : "跟随 ACP 当前默认",
                model: AUTO_MODEL
              } satisfies RouteOption
            ]
          : []),
        ...connection.models
          .filter((model) => model !== AUTO_MODEL)
          .map((model) => ({
            connection,
            label: model,
            model
          }))
      ]
    );
  }, [settings]);

  async function handleSubmit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!route || !role.trim()) {
      return;
    }
    setSubmitting(true);
    setErrorMessage("");
    try {
      const activeInterview =
        interview ??
        (await createInterview({
          company: company.trim() || null,
          compensation: compensation.trim() || null,
          jd: jd.trim() || null,
          requestId: createRequestId,
          resumeId: resume.id,
          role: role.trim()
        }));
      const round = await startRound(activeInterview.id, {
        ignoreHistory,
        requestId: startRequestId,
        route
      });
      onStarted(round.id);
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : "无法开始面试。"
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className="interview-setup" aria-labelledby="interview-setup-title">
      <header className="page-accent">
        <div>
          <p className="section-kicker">
            {nextFormalRound ? "已有面试" : "新模拟"}
          </p>
          <h2 id="interview-setup-title">
            {nextFormalRound ? "开始新一轮" : "创建模拟面试"}
          </h2>
        </div>
        <button className="button button--quiet" type="button" onClick={onCancel}>
          <ArrowLeft size={16} aria-hidden="true" />
          返回
        </button>
      </header>

      <form className="setup-form" onSubmit={(event) => void handleSubmit(event)}>
        <section className="setup-context">
          <p className="section-kicker">简历快照</p>
          <strong>{resume.name}</strong>
          <span>保存版本 v{resume.latestVersionNumber}</span>
        </section>

        <label className="field">
          <span>目标岗位</span>
          <input
            value={role}
            onChange={(event) => setRole(event.target.value)}
            placeholder="例如：高级 SRE"
            readOnly={nextFormalRound}
            required
          />
        </label>
        <div className="form-row">
          <label className="field">
            <span>公司</span>
            <input
              value={company}
              onChange={(event) => setCompany(event.target.value)}
              placeholder="可选"
              readOnly={nextFormalRound}
            />
          </label>
          <label className="field">
            <span>期望年包</span>
            <input
              value={compensation}
              onChange={(event) => setCompensation(event.target.value)}
              placeholder="可选"
                readOnly={nextFormalRound}
            />
          </label>
        </div>
        <label className="field">
          <span>职位描述</span>
          <textarea
            className="setup-jd"
            value={jd}
            onChange={(event) => setJd(event.target.value)}
            placeholder="粘贴岗位职责、技术范围和能力要求"
            readOnly={nextFormalRound}
          />
        </label>

        {settings.status === "loading" ? (
          <p className="loading-note" role="status">正在读取模型连接…</p>
        ) : null}
        {settings.status === "error" ? (
          <p className="notice notice--error" role="alert">{settings.message}</p>
        ) : null}
        {settings.status === "ready" && routeOptions.length === 0 ? (
          <div className="setup-missing">
            <p>还没有可用模型。</p>
            <button
              className="button button--primary"
              type="button"
              onClick={onOpenSettings}
            >
              配置连接
            </button>
          </div>
        ) : null}

        {routeOptions.length > 0 ? (
          <label className="field">
            <span>面试模型</span>
            <select
              value={route ? `${route.connectionId}\n${route.model}` : ""}
              onChange={(event) => {
                const [connectionId, model] = event.target.value.split("\n");
                if (connectionId && model) {
                  setRoute({ connectionId, model });
                }
              }}
            >
              {routeOptions.map((option) => (
                <option
                  value={`${option.connection.id}\n${option.model}`}
                  key={`${option.connection.id}:${option.model}`}
                >
                  {option.connection.name} · {option.label}
                </option>
              ))}
            </select>
          </label>
        ) : null}

        {nextFormalRound ? (
          <label className="check-row">
            <input
              type="checkbox"
              checked={!ignoreHistory}
              onChange={(event) => setIgnoreHistory(!event.target.checked)}
            />
            <span>出题时参考以往回答和薄弱项</span>
          </label>
        ) : null}

        <p className="setup-note">
          先做自我介绍，再逐题作答。正式轮至少进行 60 分钟并完成 5 道主问题后才会自动收尾。你也可以手动提前结束。
        </p>
        {errorMessage ? (
          <p className="notice notice--error" role="alert">{errorMessage}</p>
        ) : null}
        <button
          className="button button--primary setup-start"
          type="submit"
          disabled={submitting || route === null || !role.trim()}
        >
          {!submitting ? <Play size={16} aria-hidden="true" /> : null}
          {submitting
            ? "正在开始…"
            : nextFormalRound
              ? "开始新一轮"
              : "开始面试"}
        </button>
      </form>
    </section>
  );
}
