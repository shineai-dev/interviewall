import { homedir } from "node:os";
import { join } from "node:path";

import { DEFAULT_PORT, startServer } from "./server.js";

function defaultDataDirectory(): string {
  const appDataDirectory =
    process.env.LOCALAPPDATA ??
    (process.platform === "win32"
      ? join(homedir(), "AppData", "Local")
      : join(homedir(), ".local", "share"));

  return join(appDataDirectory, "InterviewAll");
}

const portValue = Number(process.env.INTERVIEWALL_PORT ?? DEFAULT_PORT);
if (!Number.isInteger(portValue) || portValue < 0 || portValue > 65_535) {
  throw new Error("INTERVIEWALL_PORT must be an integer between 0 and 65535");
}

const dataDir =
  process.env.INTERVIEWALL_DATA_DIR ?? defaultDataDirectory();
const hasIpcParent = process.send !== undefined;
const server = await startServer({
  dataDir,
  port: portValue
}).catch(async (error: unknown) => {
  if ((error as NodeJS.ErrnoException)?.code === "EADDRINUSE") {
    await sendToParent({
      origin: `http://127.0.0.1:${portValue}`,
      type: "interviewall-service-bind-lost"
    });
  }
  throw error;
});

console.info(`InterviewAll local service listening at ${server.origin}`);

async function sendToParent(message: object): Promise<void> {
  if (process.connected) {
    await new Promise<void>((resolve) => {
      process.send?.(message, () => resolve());
    });
  }
}

let stopPromise: Promise<void> | undefined;
function stop(): Promise<void> {
  stopPromise ??= (async () => {
    await server.close();
    await sendToParent({ type: "interviewall-service-stopped" });
    if (process.connected) {
      process.disconnect?.();
    }
  })();
  return stopPromise;
}

process.once("SIGINT", () => {
  void stop();
});
process.once("SIGTERM", () => {
  void stop();
});

process.on("message", (message: unknown) => {
  if (
    message !== null &&
    typeof message === "object" &&
    "type" in message &&
    message.type === "shutdown"
  ) {
    void stop();
  }
});

if (process.connected) {
  process.once("disconnect", () => {
    void stop();
  });
  await sendToParent({
    origin: server.origin,
    type: "interviewall-service-ready",
    workspaceId: server.workspaceId
  });
} else if (hasIpcParent) {
  await stop();
}
