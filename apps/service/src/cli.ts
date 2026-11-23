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

const server = await startServer({
  dataDir: process.env.INTERVIEWALL_DATA_DIR ?? defaultDataDirectory(),
  port: portValue
});

console.info(`InterviewAll local service listening at ${server.origin}`);

let stopping = false;
async function stop(): Promise<void> {
  if (stopping) {
    return;
  }

  stopping = true;
  await server.close();
}

process.once("SIGINT", () => {
  void stop();
});
process.once("SIGTERM", () => {
  void stop();
});
