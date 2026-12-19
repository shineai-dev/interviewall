import { lazy, Suspense, StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

import type {
  HealthResponse,
  Interview,
  ResumeSummary,
  RoundDetail
} from "../../../packages/contracts/src/index.js";
import { InterviewCreate } from "./interviews/InterviewCreate.js";
import { InterviewList } from "./interviews/InterviewList.js";
import { readInterview } from "./interviews/api.js";
import { RoundScreen } from "./rounds/RoundScreen.js";
import { ResumeLibrary } from "./resumes/ResumeLibrary.js";
import { listResumes } from "./resumes/api.js";
import { SettingsPage } from "./settings/SettingsPage.js";
import { WorkspaceApiError } from "./settings/api.js";
import "./styles.css";

const DiagnosticsPage = lazy(async () => ({
  default: (await import("./diagnostics/DiagnosticsPage.js")).DiagnosticsPage
}));

type ConnectionState =
  | { status: "checking" }
  | { status: "connected"; health: HealthResponse }
  | { status: "unavailable" };

type AppRoute =
  | { page: "resumes" }
  | { page: "interviews" }
  | { page: "diagnostics" }
  | { page: "settings" }
  | { page: "create"; resumeId: string; interviewId?: string }
  | { page: "round"; roundId: string; focusTopicId?: string };

function readRoute(): AppRoute {
  const hash = window.location.hash.replace(/^#\/?/, "");
  const [page, id, secondaryId, tertiaryId] = hash.split("/");
  if (page === "interviews" && id) {
    return { page: "interviews" };
  }
  if (page === "new" && id) {
    return {
      page: "create",
      resumeId: decodeURIComponent(id),
      ...(secondaryId
        ? { interviewId: decodeURIComponent(secondaryId) }
        : {})
    };
  }
  if (page === "rounds" && id) {
    return {
      page: "round",
      roundId: decodeURIComponent(id),
      ...(secondaryId === "topic" && tertiaryId
        ? { focusTopicId: decodeURIComponent(tertiaryId) }
        : {})
    };
  }
  if (page === "interviews") {
    return { page: "interviews" };
  }
  if (page === "settings") {
    return { page: "settings" };
  }
  if (page === "diagnostics") {
    return { page: "diagnostics" };
  }
  return { page: "resumes" };
}

function navigate(path: string): void {
  window.location.hash = path;
}

function App() {
  const [connection, setConnection] = useState<ConnectionState>({
    status: "checking"
  });
  const [route, setRoute] = useState<AppRoute>(readRoute);
  const [resumes, setResumes] = useState<ResumeSummary[]>([]);
  const [selectedResume, setSelectedResume] = useState<ResumeSummary | null>(
    null
  );
  const [selectedInterview, setSelectedInterview] = useState<Interview | null>(
    null
  );

  useEffect(() => {
    const controller = new AbortController();

    fetch("/api/health", { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error(`Health check failed with ${response.status}`);
        }
        return (await response.json()) as HealthResponse;
      })
      .then((health) => setConnection({ status: "connected", health }))
      .catch((error: unknown) => {
        if (!(error instanceof DOMException && error.name === "AbortError")) {
          setConnection({ status: "unavailable" });
        }
      });

    return () => controller.abort();
  }, []);

  useEffect(() => {
    const handleRoute = () => setRoute(readRoute());
    window.addEventListener("hashchange", handleRoute);
    if (!window.location.hash) {
      navigate("/resumes");
    }
    return () => window.removeEventListener("hashchange", handleRoute);
  }, []);

  useEffect(() => {
    if (connection.status !== "connected") {
      return;
    }
    if (
      route.page !== "resumes" &&
      route.page !== "interviews" &&
      route.page !== "create"
    ) {
      return;
    }
    const controller = new AbortController();
    void listResumes()
      .then(({ resumes: loaded }) => {
        if (!controller.signal.aborted) {
          setResumes(loaded);
        }
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [connection.status, route.page]);

  useEffect(() => {
    if (route.page !== "create" || !route.interviewId) {
      setSelectedInterview(null);
      return;
    }
    if (selectedInterview?.id === route.interviewId) {
      return;
    }
    const controller = new AbortController();
    void readInterview(route.interviewId)
      .then((interview) => {
        if (!controller.signal.aborted) {
          setSelectedInterview(interview);
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted && error instanceof WorkspaceApiError && error.status === 404) {
          navigate("/interviews");
        }
      });
    return () => controller.abort();
  }, [route, selectedInterview]);

  useEffect(() => {
    if (route.page !== "create") {
      return;
    }
    const summary =
      resumes.find((resume) => resume.id === route.resumeId) ??
      selectedResume;
    if (summary?.id === route.resumeId) {
      setSelectedResume(summary);
    }
  }, [resumes, route, selectedResume]);

  const activeTab =
    route.page === "diagnostics"
      ? "diagnostics"
      : route.page === "settings"
      ? "settings"
      : route.page === "interviews" ||
          route.page === "create" ||
          route.page === "round"
        ? "interviews"
        : "resumes";

  return (
    <main className="app-shell">
      <header className="app-header">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">IA</span>
          <div>
            <p className="eyebrow">个人面试练习</p>
            <h1 id="page-title">InterviewAll 工作台</h1>
          </div>
        </div>
        <nav
          className="app-tabs"
          aria-label="工作台"
          role="tablist"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "resumes"}
            className={activeTab === "resumes" ? "app-tab app-tab--active" : "app-tab"}
            onClick={() => navigate("/resumes")}
          >
            简历
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "interviews"}
            className={
              activeTab === "interviews" ? "app-tab app-tab--active" : "app-tab"
            }
            onClick={() => navigate("/interviews")}
          >
            面试
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "diagnostics"}
            className={
              activeTab === "diagnostics"
                ? "app-tab app-tab--active"
                : "app-tab"
            }
            onClick={() => navigate("/diagnostics")}
          >
            调用诊断
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "settings"}
            className={
              activeTab === "settings" ? "app-tab app-tab--active" : "app-tab"
            }
            onClick={() => navigate("/settings")}
          >
            设置
          </button>
        </nav>
      </header>

      {connection.status === "connected" && route.page === "resumes" ? (
        <ResumeLibrary
          onStartInterview={(resume) => {
            setSelectedResume(resume);
            setResumes((current) => {
              const rest = current.filter((item) => item.id !== resume.id);
              return [resume, ...rest];
            });
            navigate(`/new/${encodeURIComponent(resume.id)}`);
          }}
        />
      ) : connection.status === "connected" && route.page === "interviews" ? (
        <InterviewList
          resumes={resumes}
          onOpenRound={(roundId) =>
            navigate(`/rounds/${encodeURIComponent(roundId)}`)
          }
          onStartNextRound={(interview, resume) => {
            setSelectedInterview(interview);
            setSelectedResume(resume);
            navigate(
              `/new/${encodeURIComponent(resume.id)}/` +
                encodeURIComponent(interview.id)
            );
          }}
          onOpenResumes={() => navigate("/resumes")}
        />
      ) : connection.status === "connected" && route.page === "settings" ? (
        <SettingsPage onOpenInterviews={() => navigate("/interviews")} />
      ) : connection.status === "connected" && route.page === "diagnostics" ? (
        <Suspense fallback={<p role="status">正在加载调用诊断…</p>}>
          <DiagnosticsPage />
        </Suspense>
      ) : connection.status === "connected" && route.page === "create" ? (
        selectedResume?.id === route.resumeId ? (
          route.interviewId &&
          selectedInterview?.id !== route.interviewId ? (
            <section className="service-gate">
              <h2>正在读取面试</h2>
            </section>
          ) : (
            <InterviewCreate
              key={`${selectedResume.id}:${route.interviewId ?? "new"}`}
              resume={selectedResume}
              interview={
                route.interviewId ? selectedInterview ?? undefined : undefined
              }
              onCancel={() =>
                navigate(route.interviewId ? "/interviews" : "/resumes")
              }
              onOpenSettings={() => navigate("/settings")}
              onStarted={(roundId) =>
                navigate(`/rounds/${encodeURIComponent(roundId)}`)
              }
            />
          )
        ) : (
          <section className="service-gate">
            <h2>找不到这份简历</h2>
            <button
              className="button button--primary"
              type="button"
              onClick={() => navigate("/resumes")}
            >
              返回简历库
            </button>
          </section>
        )
      ) : connection.status === "connected" && route.page === "round" ? (
        <RoundScreen
          roundId={route.roundId}
          focusTopicId={route.focusTopicId}
          onDeleted={(parentRoundId) =>
            navigate(
              parentRoundId
                ? `/rounds/${encodeURIComponent(parentRoundId)}`
                : "/interviews"
            )
          }
          onOpenRound={(roundId) =>
            navigate(`/rounds/${encodeURIComponent(roundId)}`)
          }
          onStartNextRound={(round: RoundDetail) =>
            navigate(
              `/new/${encodeURIComponent(round.resumeVersion.resumeId)}/` +
                encodeURIComponent(round.interviewId)
            )
          }
          onBack={() => navigate("/interviews")}
          onOpenSettings={() => navigate("/settings")}
        />
      ) : (
        <section className="service-gate" aria-live="polite">
          <h2>
            {connection.status === "checking"
              ? "正在读取本地工作区"
              : connection.status === "connected"
                ? "页面不存在"
                : "本地服务尚未连接"}
          </h2>
          <p>
            {connection.status === "checking"
              ? "工作台将在连接完成后显示。"
              : connection.status === "connected"
                ? "返回简历库继续。"
                : "运行 npm run serve 后刷新此页。"}
          </p>
        </section>
      )}
    </main>
  );
}

const rootElement = document.getElementById("root");
if (rootElement === null) {
  throw new Error("Application root is missing");
}

createRoot(rootElement).render(
  <StrictMode>
    <App />
  </StrictMode>
);
