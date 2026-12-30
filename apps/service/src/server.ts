import type { AgentDiscoveryResult } from "./agent-discovery.js";
import { CallLog } from "./diagnostics.js";
import { createServer } from "node:http";
import { resolve } from "node:path";

import type { AgentCommand, AgentKind } from "./providers.js";
import {
  APP_ID,
  PROTOCOL_VERSION,
  type ModelGateway
} from "@interviewall/contracts";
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
  serveStaticFile,
  verifyWorkspaceRequest,
  type ApiHandler
} from "./http.js";
import { createInterviewStore } from "./interviews.js";
import { createDeletionStore } from "./deletions.js";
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
  DpapiCredentialVault,
  openProviderSettings,
  ProviderGateway,
  type CredentialVault
} from "./providers.js";
import type { Clock } from "./timing.js";
import { SpeechConnections } from "./speech-connections.js";
import { ServerSpeechVault } from "./speech-vault.js";
import { resolveWorkspaceIdentity } from "./workspace.js";

export const DEFAULT_PORT = 4185;

export interface StartServerOptions {
  dataDir: string;
  port: number;
  modelGateway?: ModelGateway;
  discoverAgents?: () => Promise<AgentDiscoveryResult>;
  credentialVault?: CredentialVault;
  commandResolver?: (kind: AgentKind) => Promise<AgentCommand>;
  providerTimeoutMs?: number;
  now?: Clock;
  newId?: () => string;
  voiceSweepIntervalMs?: number;
}

export interface LocalServer {
  origin: string;
  workspaceId: string;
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

function closeListener(server: ReturnType<typeof createServer>): Promise<void> {
  return new Promise((resolveClose, rejectClose) => {
    server.close((error) => {
      if (error) {
        rejectClose(error);
        return;
      }
      resolveClose();
    });
    server.closeIdleConnections();
  });
}

export async function startServer(options: StartServerOptions): Promise<LocalServer> {
  let localPort = 0;
  let service: { apiHandler: ApiHandler; workspaceId: string } | undefined;
  const staticDir = resolve(process.cwd(), "dist", "web");

  const server = createServer(async (request, response) => {
    try {
      assertLocalRequest(request, localPort);
      if (service === undefined) {
        throw new ApiRequestError(503, "SERVICE_STARTING", "InterviewAll is starting", {
          app: APP_ID,
          protocolVersion: PROTOCOL_VERSION
        });
      }
      const { apiHandler, workspaceId } = service;
      verifyWorkspaceRequest(request, response, workspaceId);
      const requestPath = new URL(
        request.url ?? "/",
        `http://${request.headers.host ?? "127.0.0.1"}`
      ).pathname;
      const maxBodyBytes =
        request.method?.toUpperCase() === "POST" &&
        (requestPath === "/api/speech/transcribe" ||
          /^\/api\/rounds\/[^/]+\/prompts\/[^/]+\/recordings$/.test(
            requestPath
          ))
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
        if (
          error.status === 413 ||
          error.code === "SERVICE_STARTING" ||
          error.code === "WORKSPACE_MISMATCH"
        ) {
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

  // A launch that loses the port must leave the workspace and its active jobs alone.
  localPort = await listenOnLoopback(server, options.port);
  let database: LocalDatabase | undefined;
  const stopStores: Array<() => Promise<void>> = [];
  let closePromise: Promise<void> | undefined;
  function close(): Promise<void> {
    closePromise ??= (async () => {
      try {
        const errors: unknown[] = [];
        for (const stop of stopStores) {
          try {
            await stop();
          } catch (error) {
            errors.push(error);
          }
        }
        if (errors.length > 0) {
          throw new AggregateError(errors, "Failed to close InterviewAll stores");
        }
      } finally {
        try {
          await closeListener(server);
        } finally {
          database?.close();
        }
      }
    })();
    return closePromise;
  }

  try {
    const workspace = await resolveWorkspaceIdentity(options.dataDir);
    const providerSettings = await openProviderSettings({
      dataDir: workspace.physicalPath,
      now: options.now,
      vault: options.credentialVault
    });
    database = await openLocalDatabase({
      workspace,
      now: options.now?.()
    });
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
    const providerGateway = new ProviderGateway({
      log: new CallLog(database.connection),
      commandResolver: options.commandResolver,
      dataDir: workspace.physicalPath,
      newId: options.newId,
      settings: providerSettings,
      timeoutMs: options.providerTimeoutMs
    });
    stopStores.unshift(() => providerGateway.close());
    const credentialDirectory = resolve(workspace.physicalPath, "credentials");
    const speechVault = options.credentialVault ?? (process.platform === "win32"
      ? new DpapiCredentialVault(credentialDirectory)
      : new ServerSpeechVault(credentialDirectory, process.env.INTERVIEWALL_SPEECH_VAULT_KEY));
    const speech = new SpeechConnections(database, speechVault, {
      local: {
        describe: (config) => voiceSettings.describe(config),
        normalize: (input) => voiceSettings.normalize(input),
        saveLegacy: (config) =>
          voiceSettings.save({
            ...config
          }),
        transcribe: (config, audio, mime, signal) =>
          voiceSettings.transcribeConfigured(config, audio, mime, signal)
      }
    });
    stopStores.unshift(async () => speech.close());
    const voiceDrafts = createVoiceDraftStore(database, {
      speech,
      dataDir: workspace.physicalPath,
      newId: options.newId,
      now: options.now,
      ownerId: LOCAL_OWNER_ID,
      settings: voiceSettings,
      sweepIntervalMs: options.voiceSweepIntervalMs
    });
    stopStores.unshift(() => voiceDrafts.close());
    const modelGateway = options.modelGateway ?? providerGateway;
    const rounds = createRoundStore(database, {
      ownerId: LOCAL_OWNER_ID,
      modelGateway,
      roundOverride: () => providerSettings.roundOverride(),
      now: options.now,
      newId: options.newId,
      voiceDrafts
    });
    stopStores.unshift(() => rounds.close());
    const reports = createReportStore(database, rounds, modelGateway, {
      ownerId: LOCAL_OWNER_ID,
      now: options.now,
      newId: options.newId
    });
    stopStores.unshift(() => reports.close());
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
    stopStores.unshift(() => optimization.close());
    const deletions = createDeletionStore(database, {
      deleteSession: (id) => providerGateway.deleteSession(id),
      ownerId: LOCAL_OWNER_ID,
      rounds,
      reports,
      optimization,
      voiceDrafts,
      now: options.now
    });
    stopStores.unshift(() => deletions.close());
    await deletions.flushSessions();
    const apiHandler = createApiHandler({
      discoverAgents: options.discoverAgents,
      workspaceId: workspace.id,
      database,
      resumes,
      interviews,
      rounds,
      reports,
      optimization,
      deletions,
      voiceDrafts,
      voiceSettings,
      speech,
      providerGateway,
      providerSettings
    });

    await voiceDrafts.start();
    const reportRecovery = rounds.recoverPendingActions()
      .catch(() => undefined)
      .then(() => reports.recoverPendingReports())
      .catch(() => undefined);
    stopStores.push(() => reportRecovery);
    service = { apiHandler, workspaceId: workspace.id };

    return {
      origin: `http://127.0.0.1:${localPort}`,
      address: { host: "127.0.0.1", port: localPort },
      workspaceId: workspace.id,
      close
    };
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}
