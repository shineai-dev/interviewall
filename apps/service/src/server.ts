import { createServer } from "node:http";
import { resolve } from "node:path";

import type { AgentCommand, AgentKind } from "@learnall/ai";
import type { ModelGateway } from "../../../packages/contracts/src/index.js";
import {
  LOCAL_OWNER_ID,
  openLocalDatabase,
  type LocalDatabase
} from "./db.js";
import {
  ApiRequestError,
  assertLocalRequest,
  createApiHandler,
  readRequestBody,
  sendApiError,
  serveStaticFile
} from "./http.js";
import { createInterviewStore } from "./interviews.js";
import { createOptimizationStore } from "./optimization.js";
import { createResumeStore } from "./resumes.js";
import { createRoundStore } from "./rounds.js";
import { createReportStore } from "./reports.js";
import {
  createVoiceDraftStore,
  createVoiceSettingsStore,
  MAX_AUDIO_BYTES
} from "./transcription.js";
import {
  openProviderSettings,
  ProviderGateway,
  type CredentialVault
} from "./providers.js";
import type { Clock } from "./timing.js";
import { resolveWorkspaceIdentity } from "./workspace.js";

export const DEFAULT_PORT = 4185;

export interface StartServerOptions {
  dataDir: string;
  port: number;
  modelGateway?: ModelGateway;
  credentialVault?: CredentialVault;
  commandResolver?: (kind: AgentKind) => Promise<AgentCommand>;
  providerTimeoutMs?: number;
  now?: Clock;
  newId?: () => string;
  voiceSweepIntervalMs?: number;
}

export interface LocalServer {
  origin: string;
  address: {
    host: "127.0.0.1";
    port: number;
  };
  close(): Promise<void>;
}

function listenOnLoopback(
  server: ReturnType<typeof createServer>,
  port: number
): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const handleError = (error: Error) => {
      server.off("listening", handleListening);
      rejectPort(error);
    };
    const handleListening = () => {
      server.off("error", handleError);
      const address = server.address();
      if (address === null || typeof address === "string") {
        rejectPort(new Error("Server did not expose a TCP address"));
        return;
      }
      resolvePort(address.port);
    };

    server.once("error", handleError);
    server.once("listening", handleListening);
    server.listen({ host: "127.0.0.1", port, exclusive: true });
  });
}

async function closeServer(
  server: ReturnType<typeof createServer>,
  database: LocalDatabase,
  beforeClose: () => Promise<void>
): Promise<void> {
  try {
    await beforeClose();
  } finally {
    try {
      await new Promise<void>((resolveClose, rejectClose) => {
        server.close((error) => {
          if (error) {
            rejectClose(error);
            return;
          }
          resolveClose();
        });
        server.closeIdleConnections();
      });
    } finally {
      database.close();
    }
  }
}

export async function startServer(options: StartServerOptions): Promise<LocalServer> {
  const workspace = await resolveWorkspaceIdentity(options.dataDir);
  const providerSettings = await openProviderSettings({
    dataDir: options.dataDir,
    now: options.now,
    vault: options.credentialVault
  });
  const database = await openLocalDatabase({
    workspace,
    now: options.now?.()
  });
  const staticDir = resolve(process.cwd(), "dist", "web");
  const resumes = createResumeStore(database, {
    ownerId: LOCAL_OWNER_ID,
    now: options.now,
    newId: options.newId
  });
  const interviews = createInterviewStore(database, {
    ownerId: LOCAL_OWNER_ID,
    now: options.now,
    newId: options.newId
  });
  const voiceSettings = createVoiceSettingsStore(database, {
    ownerId: LOCAL_OWNER_ID,
    now: options.now
  });
  const voiceDrafts = createVoiceDraftStore(database, {
    dataDir: options.dataDir,
    newId: options.newId,
    now: options.now,
    ownerId: LOCAL_OWNER_ID,
    settings: voiceSettings,
    sweepIntervalMs: options.voiceSweepIntervalMs
  });
  await voiceDrafts.start();
  const providerGateway = new ProviderGateway({
    commandResolver: options.commandResolver,
    dataDir: options.dataDir,
    newId: options.newId,
    settings: providerSettings,
    timeoutMs: options.providerTimeoutMs
  });
  const modelGateway = options.modelGateway ?? providerGateway;
  const rounds = createRoundStore(database, {
    ownerId: LOCAL_OWNER_ID,
    modelGateway,
    now: options.now,
    newId: options.newId,
    voiceDrafts
  });
  const reports = createReportStore(database, rounds, modelGateway, {
    ownerId: LOCAL_OWNER_ID,
    now: options.now,
    newId: options.newId
  });
  const optimization = createOptimizationStore(
    database,
    resumes,
    reports,
    modelGateway,
    {
      ownerId: LOCAL_OWNER_ID,
      now: options.now,
      newId: options.newId
    }
  );
  const apiHandler = createApiHandler({
    workspaceId: workspace.id,
    database,
    resumes,
    interviews,
    rounds,
    reports,
    optimization,
    voiceDrafts,
    voiceSettings,
    providerGateway,
    providerSettings
  });
  let localPort = 0;

  const server = createServer(async (request, response) => {
    try {
      assertLocalRequest(request, localPort);
      const requestPath = new URL(
        request.url ?? "/",
        `http://${request.headers.host ?? "127.0.0.1"}`
      ).pathname;
      const maxBodyBytes =
        request.method?.toUpperCase() === "POST" &&
        /^\/api\/rounds\/[^/]+\/prompts\/[^/]+\/recordings$/.test(
          requestPath
        )
          ? MAX_AUDIO_BYTES + 64 * 1024
          : undefined;
      const body = await readRequestBody(request, maxBodyBytes);

      const handledByApi = await apiHandler(request, response, body);
      if (handledByApi) {
        return;
      }

      const served = await serveStaticFile(request, response, staticDir);
      if (!served) {
        throw new ApiRequestError(404, "NOT_FOUND", "File not found");
      }
    } catch (error) {
      if (response.headersSent) {
        response.destroy();
        return;
      }

      if (error instanceof ApiRequestError) {
        if (error.status === 413) {
          request.pause();
          response.shouldKeepAlive = false;
        }
        sendApiError(
          response,
          error.status,
          error.code,
          error.message,
          error.details
        );
        return;
      }

      sendApiError(response, 500, "INTERNAL_ERROR", "The local service failed");
    }
  });

  try {
    localPort = await listenOnLoopback(server, options.port);
  } catch (error) {
    await optimization.close();
    await reports.close();
    await rounds.close();
    await voiceDrafts.close();
    await providerGateway.close();
    database.close();
    throw error;
  }

  const origin = `http://127.0.0.1:${localPort}`;
  let closePromise: Promise<void> | undefined;
  const recovery = rounds.recoverPendingActions().catch(() => undefined);
  const reportRecovery = recovery
    .then(() => reports.recoverPendingReports())
    .catch(() => undefined);

  return {
    origin,
    address: {
      host: "127.0.0.1",
      port: localPort
    },
    close() {
      closePromise ??= closeServer(server, database, async () => {
        await optimization.close();
        await reports.close();
        await rounds.close();
        await voiceDrafts.close();
        await providerGateway.close();
        await recovery;
        await reportRecovery;
      });
      return closePromise;
    }
  };
}
