import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

import type { HealthResponse } from "../../../packages/contracts/src/index.js";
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
    <main className="shell">
      <section className="intro" aria-labelledby="page-title">
        <p className="eyebrow">Local interview practice</p>
        <h1 id="page-title">InterviewAll</h1>
        <p className="summary">
          本地面试练习工作台，数据留在自己的 Windows 工作区。
        </p>
      </section>

      <section className="status-card" aria-live="polite">
        <div
          className={`status-dot status-dot--${connection.status}`}
          aria-hidden="true"
        />
        <div>
          <h2>本地服务</h2>
          <p>
            {connection.status === "checking" && "正在连接同源服务…"}
            {connection.status === "connected" &&
              `已连接 · 协议 v${connection.health.protocolVersion}`}
            {connection.status === "unavailable" &&
              "暂未连接。请启动本地服务后刷新。"}
          </p>
        </div>
      </section>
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
