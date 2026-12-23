import {
  type JSX,
  useCallback,
  useEffect,
  useRef,
  useState
} from "react";
import { Bot, Plus, Radar, RefreshCw } from "lucide-react";
import "./AgentDiscoveryLinear.css";

export type DiscoveredAgentKind = "dsh" | "codex" | "codebuddy";

export interface DiscoveredAgent {
  kind: DiscoveredAgentKind;
  displayName: string;
  available: boolean;
}

export interface AgentDraft {
  apiKey: string;
  defaultModel: string;
  endpoint: string;
  id: string;
  kind: DiscoveredAgentKind;
  name: string;
}

const AGENT_KINDS = new Set<DiscoveredAgentKind>([
  "dsh",
  "codex",
  "codebuddy"
]);

const AGENT_LABELS: Record<DiscoveredAgentKind, string> = {
  codebuddy: "CodeBuddy",
  codex: "Codex",
  dsh: "DeepSeek Harness"
};

function cleanText(value: unknown): string {
  return typeof value === "string"
    ? value
        .replace(/[\u0000-\u001f\u007f]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
    : "";
}

function parseAgents(payload: unknown): DiscoveredAgent[] {
  if (
    !payload ||
    typeof payload !== "object" ||
    !Array.isArray((payload as { agents?: unknown }).agents)
  ) {
    throw new Error("无法读取本机 Agent 列表。");
  }
  const seen = new Set<DiscoveredAgentKind>();
  const agents: DiscoveredAgent[] = [];
  for (const value of (payload as { agents: unknown[] }).agents) {
    if (!value || typeof value !== "object") {
      continue;
    }
    const item = value as {
      available?: unknown;
      displayName?: unknown;
      kind?: unknown;
    };
    if (
      typeof item.kind !== "string" ||
      !AGENT_KINDS.has(item.kind as DiscoveredAgentKind) ||
      typeof item.available !== "boolean"
    ) {
      continue;
    }
    const kind = item.kind as DiscoveredAgentKind;
    if (seen.has(kind)) {
      continue;
    }
    seen.add(kind);
    agents.push({
      kind,
      displayName: cleanText(item.displayName) || AGENT_LABELS[kind],
      available: item.available
    });
  }
  return agents;
}

export async function fetchDiscoveredAgents(
  signal?: AbortSignal
): Promise<DiscoveredAgent[]> {
  let response: Response;
  try {
    response = await fetch("/api/settings/agents", {
      headers: { Accept: "application/json" },
      ...(signal ? { signal } : {})
    });
  } catch (error) {
    if (signal?.aborted) {
      throw error;
    }
    throw new Error("无法读取本机 Agent 列表。");
  }
  if (!response.ok) {
    throw new Error("无法读取本机 Agent 列表。");
  }
  try {
    return parseAgents(await response.json());
  } catch {
    throw new Error("无法读取本机 Agent 列表。");
  }
}

export function createAgentDraft(
  agent: Pick<DiscoveredAgent, "available" | "displayName" | "kind">,
  existingConnections: readonly { id: string }[]
): AgentDraft {
  const usedIds = new Set(
    existingConnections.map((connection) => connection.id)
  );
  let id: string = agent.kind;
  if (usedIds.has(id)) {
    let suffix = 2;
    while (usedIds.has(`${agent.kind}-${suffix}`)) {
      suffix += 1;
    }
    id = `${agent.kind}-${suffix}`;
  }
  return {
    apiKey: "",
    defaultModel: "auto",
    endpoint: "",
    id,
    kind: agent.kind,
    name: cleanText(agent.displayName) || AGENT_LABELS[agent.kind]
  };
}

interface AgentDiscoveryProps {
  onSelect: (agent: DiscoveredAgent) => void;
}

export function AgentDiscovery({
  onSelect
}: AgentDiscoveryProps): JSX.Element {
  const [agents, setAgents] = useState<DiscoveredAgent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const controllerRef = useRef<AbortController | null>(null);

  const scan = useCallback(async (): Promise<void> => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setLoading(true);
    setError("");
    try {
      const discovered = await fetchDiscoveredAgents(controller.signal);
      if (!controller.signal.aborted) {
        setAgents(discovered);
      }
    } catch {
      if (!controller.signal.aborted) {
        setAgents([]);
        setError("无法扫描本机 Agent，请稍后重试。");
      }
    } finally {
      if (controllerRef.current === controller) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void scan();
    return () => {
      controllerRef.current?.abort();
      controllerRef.current = null;
    };
  }, [scan]);

  return (
    <section
      className="create-panel agent-scan linear-agent"
      aria-labelledby="agent-discovery-title"
      aria-busy={loading}
    >
      <div className="panel-heading panel-heading--compact linear-agent__heading">
        <div className="linear-agent__title">
          <span className="linear-agent__icon" aria-hidden="true">
            <Radar size={18} strokeWidth={1.8} />
          </span>
          <div>
            <p className="section-kicker">本机运行环境</p>
            <h3 id="agent-discovery-title">本机 Agent 自动发现</h3>
          </div>
        </div>
        <button
          className="button button--quiet"
          type="button"
          onClick={() => void scan()}
          disabled={loading}
        >
          <RefreshCw size={15} strokeWidth={1.9} aria-hidden="true" />
          重新扫描
        </button>
      </div>
      {loading ? (
        <p className="loading-note" role="status">
          正在扫描本机 Agent…
        </p>
      ) : null}
      {error ? (
        <p className="notice notice--error" role="alert">
          {error}
        </p>
      ) : null}
      {!loading && !error && agents.length === 0 ? (
        <p className="empty-note">未发现本机 Agent 客户端。</p>
      ) : null}
      {agents.length > 0 ? (
        <ul className="connection-list-items agent-scan-list" aria-label="发现的本机 Agent">
          {agents.map((agent) => (
            <li className="connection-card" key={agent.kind}>
              <div className="connection-card-heading">
                <div className="linear-agent__identity">
                  <span className="linear-agent__logo" aria-hidden="true">
                    <Bot size={16} strokeWidth={1.8} />
                  </span>
                  <div>
                    <strong>{agent.displayName}</strong>
                  </div>
                </div>
                <span
                  className={agent.available ? "badge" : "badge badge--muted"}
                >
                  {agent.available ? "可用" : "不可用"}
                </span>
              </div>
              <div className="connection-actions">
                <button
                  className="text-button"
                  type="button"
                  disabled={loading || !agent.available}
                  aria-label={`使用 ${agent.displayName} 新增连接`}
                  onClick={() => onSelect(agent)}
                >
                  {agent.available ? (
                    <Plus size={14} strokeWidth={2} aria-hidden="true" />
                  ) : null}
                  {agent.available ? "添加连接" : "暂不可用"}
                </button>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
