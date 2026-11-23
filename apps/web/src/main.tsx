import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

import type { HealthResponse } from "../../../packages/contracts/src/index.js";
import { ResumeLibrary } from "./resumes/ResumeLibrary.js";
import "./styles.css";

type ConnectionState =
  | { status: "checking" }
  | { status: "connected"; health: HealthResponse }
  | { status: "unavailable" };

function App() {
  const [connection, setConnection] = useState<ConnectionState>({
    status: "checking"
  });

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

  return (
    <main className="app-shell">
      <header className="app-header">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">IA</span>
          <div>
            <p className="eyebrow">InterviewAll · 本地工作台</p>
            <h1 id="page-title">简历先清楚，模拟才有依据。</h1>
          </div>
        </div>
        <section className="status-card" aria-live="polite">
          <div
            className={`status-dot status-dot--${connection.status}`}
            aria-hidden="true"
          />
          <div>
            <strong>本地服务</strong>
            <p>
              {connection.status === "checking" && "正在连接…"}
              {connection.status === "connected" &&
                `已连接 · 协议 v${connection.health.protocolVersion}`}
              {connection.status === "unavailable" &&
                "暂未连接，请启动本地服务后刷新。"}
            </p>
          </div>
        </section>
      </header>

      {connection.status === "connected" ? (
        <ResumeLibrary />
      ) : (
        <section className="service-gate" aria-live="polite">
          <h2>
            {connection.status === "checking"
              ? "正在读取本地工作区"
              : "本地服务尚未连接"}
          </h2>
          <p>
            {connection.status === "checking"
              ? "简历库将在连接完成后显示。"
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
