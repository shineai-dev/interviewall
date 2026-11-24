import { homedir } from "node:os";
import { join } from "node:path";

import { DEFAULT_PORT, startServer } from "./server.js";
import { resolveWorkspaceIdentity } from "./workspace.js";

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
const workspace = await resolveWorkspaceIdentity(dataDir);
const server = await startServer({
  dataDir,
  port: portValue
});

console.info(`InterviewAll local service listening at ${server.origin}`);

let stopping = false;
let stopPromise: Promise<void> | undefined;
async function stop(): Promise<void> {
  stopPromise ??= (async () => {
    if (stopping) {
      return;
    }

    stopping = true;
    await server.close();

    if (process.connected) {
      await new Promise<void>((resolve) => {
        process.send?.(
          {
            type: "interviewall-service-stopped"
          },
          () => {
            process.disconnect?.();
            resolve();
          }
        );
      });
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
  process.send?.({
    origin: server.origin,
    type: "interviewall-service-ready",
    workspaceId: workspace.id
  });
  process.once("disconnect", () => {
    void stop();
  });
}
