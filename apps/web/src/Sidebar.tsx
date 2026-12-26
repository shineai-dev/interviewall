import { Activity, ChartNoAxesCombined, FileText, LayoutDashboard, MessagesSquare, Settings2, UserRound } from "lucide-react";
import { Appearance, useTheme } from "./Appearance.js";

const pages = [
  ["home", "工作台", LayoutDashboard],
  ["interviews", "面试记录", MessagesSquare],
  ["reports", "复盘报告", ChartNoAxesCombined],
  ["resumes", "简历管理", FileText],
  ["diagnostics", "调用诊断", Activity],
  ["settings", "偏好设置", Settings2]
] as const;

interface Props {
  active: typeof pages[number][0];
  navigate: (path: string) => void;
  status: "checking" | "connected" | "unavailable";
}

export function Sidebar({active, navigate, status}: Props) {
  const theme = useTheme();
  return <header className="rail">
    <a href="#/home" aria-label="InterviewAll 工作台" className="rail-brand">
      <svg width="30" height="32" viewBox="0 0 32 32" aria-hidden="true" fill="currentColor">
        {theme === "folio" ? <path d="M2 6 14.5 11v18L2 24zM30 6 17.5 11v18L30 24zM6 2l10 4 10-4v3L16 9 6 5z"/> :
          theme === "pulse" ? <path d="M2 14v5m5-9v13m5-17v21m5-25v28m5-22v16m5-12v8m4-6v3" stroke="currentColor" strokeWidth="2.75" strokeLinecap="round"/> :
        <path d="M1 9 8 5v21l-7 4zM12 5 19 1v21l-7 4zM23 9 30 5v21l-7 4z"/>}
      </svg>InterviewAll
    </a>
    <nav aria-label="工作台" role="tablist" aria-orientation={theme === "linear" ? "vertical" : "horizontal"}>
      {pages.map(([id, label, Icon], index) =>
        <button key={id} role="tab" aria-selected={active === id} className="rail-item"
          tabIndex={active === id ? 0 : -1}
          onKeyDown={(event) => {
            const next = {
              ArrowUp: index - 1, ArrowLeft: index - 1, ArrowDown: index + 1,
              ArrowRight: index + 1, Home: 0, End: pages.length - 1
            }[event.key];
            if (next === undefined) return;
            event.preventDefault();
            const tabs = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
            tabs?.[(next + pages.length) % pages.length]?.focus();
          }}
          onClick={() => navigate("/" + id)}>
          <Icon size={18} strokeWidth={1.8} />{label}
        </button>
      )}
    </nav>
    <Appearance />
    <div className="rail-profile">
      <UserRound size={34} />
      <div>个人工作区<small data-status={status}>
        {{ checking: "正在连接", connected: "服务已连接", unavailable: "连接中断" }[status]}
      </small></div>
    </div>
  </header>;
}
