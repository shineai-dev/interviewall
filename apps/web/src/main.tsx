import { lazy, Suspense, StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import "./linear.css";
import "./themes.css";

import type {
  HealthResponse,
  Interview,
  ResumeSummary,
  RoundDetail
} from "../../../packages/contracts/src/index.js";
import { InterviewCreate } from "./interviews/InterviewCreate.js";
import { InterviewList } from "./interviews/InterviewList.js";
import { readInterview } from "./interviews/api.js";
import { ResumeLibrary } from "./resumes/ResumeLibrary.js";
import { listResumes } from "./resumes/api.js";
import { WorkspaceApiError } from "./settings/api.js";
import { Sidebar } from "./Sidebar.js";
import { Dashboard } from "./dashboard/Dashboard.js";

const RoundScreen = lazy(async () => ({
  default: (await import("./rounds/RoundScreen.js")).RoundScreen
}));

const SettingsPage = lazy(async () => ({
  default: (await import("./settings/SettingsPage.js")).SettingsPage
}));

const DiagnosticsPage = lazy(async () => ({
  default: (await import("./diagnostics/DiagnosticsPage.js")).DiagnosticsPage
}));

type ConnectionState =
  | { status: "checking" }
  | { status: "connected"; health: HealthResponse }
  | { status: "unavailable" };

type AppRoute =
  | { page: "home" }
  | { page: "reports" }
  | { page: "resumes" }
  | { page: "interviews" }
  | { page: "diagnostics" }
  | { page: "settings" }
  | { page: "create"; resumeId: string; interviewId?: string }
  | { page: "round"; roundId: string; focusTopicId?: string; openActions?: boolean };

function readRoute(): AppRoute {
  const hash = window.location.hash.replace(/^#\/?/, "");
  const [page, id, secondaryId, tertiaryId] = hash.split("/");
  if (!page || page === "home") return { page: "home" };
  if (page === "reports") return { page };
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
      openActions: secondaryId === "actions",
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
  const [reviewing, setReviewing] = useState(false);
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
    const handleRoute = () => {
      setRoute(readRoute());
      window.scrollTo(0, 0);
    };
    window.addEventListener("hashchange", handleRoute);
    if (!window.location.hash) {
      navigate("/home");
    }
    return () => window.removeEventListener("hashchange", handleRoute);
  }, []);

  useEffect(() => {
    if (connection.status !== "connected") {
      return;
    }
    if (
      route.page !== "home" &&
      route.page !== "reports" &&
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

  const activeTab = route.page === "round" && reviewing
    ? "reports"
    : route.page === "create" || route.page === "round" ? "interviews" : route.page;

  return (
    <div className="workspace">
      <Sidebar active={activeTab} navigate={navigate} status={connection.status} />
      <main className="app-shell">
        {connection.status === "connected" && (route.page === "home" || route.page === "reports") ? (
          <Dashboard resumes={resumes} navigate={navigate} reportsOnly={route.page === "reports"} />
        ) : connection.status === "connected" && route.page === "resumes" ? (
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
          <Suspense fallback={<p role="status">正在加载偏好设置…</p>}>
            <SettingsPage onOpenInterviews={() => navigate("/interviews")} />
          </Suspense>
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
          <Suspense fallback={<p role="status">正在加载面试…</p>}>
            <RoundScreen
              roundId={route.roundId}
              onReviewChange={setReviewing}
              focusTopicId={route.focusTopicId}
              openActions={route.openActions}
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
          </Suspense>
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
    </div>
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
