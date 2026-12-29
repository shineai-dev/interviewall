import { CallLog } from "./diagnostics.js";
import { discoverAgents } from "./agent-discovery.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";
import { readFile, stat } from "node:fs/promises";

import {
  APP_ID,
  PROTOCOL_VERSION,
  WORKSPACE_ID_HEADER,
  type ApiErrorResponse,
  type ArchiveResumeRequest,
  type AnswerRequest,
  type CommitOptimizationDraftRequest,
  type CreateOptimizationDraftRequest,
  type CreateResumeRequest,
  type CreateInterviewRequest,
  type DeleteResourceRequest,
  type HealthResponse,
  type InterviewListResponse,
  type CheckProviderConnectionRequest,
  type OptimizationDraftListResponse,
  type ProbeProviderConnectionRequest,
  type ResumeListResponse,
  type ReportState,
  type RoundComparison,
  type OvertimeRequest,
  type RoundControlRequest,
  type RoundListResponse,
  type SkipRequest,
  type StartRetestRequest,
  type StartRoundRequest,
  type SaveResumeVersionInput,
  type SaveProviderConnectionRequest,
  type SaveTranscriptRequest,
  type SaveVoiceSettingsRequest,
  type SetDefaultRouteRequest,
  type SwitchRoundRouteRequest,
  type UpdateOptimizationDraftRequest,
  type VoiceDraftListResponse
} from "@interviewall/contracts";
import type { LocalDatabase } from "./db.js";
import { SpeechError, type SpeechConnections } from "./speech-connections.js";
import { validateSpeechAudio } from "./speech-audio.js";
import {
  InterviewServiceError,
  type InterviewStore
} from "./interviews.js";
import {
  DeletionServiceError,
  type DeletionStore
} from "./deletions.js";
import {
  ResumeServiceError,
  type ResumeStore
} from "./resumes.js";
import {
  RoundServiceError,
  type RoundStore
} from "./rounds.js";
import {
  ReportServiceError,
  type ReportStore
} from "./reports.js";
import {
  OptimizationServiceError,
  type OptimizationStore
} from "./optimization.js";
import {
  ProviderGateway,
  ProviderSettingsError,
  type ProviderSettingsService
} from "./providers.js";
import {
  TranscriptionServiceError,
  type VoiceDraftStore,
  type VoiceSettingsStore
} from "./transcription.js";

export const MAX_REQUEST_BYTES = 64 * 1024;

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

const CONTENT_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2"
};

export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "ApiRequestError";
  }
}

export interface ApiHandlerContext {
  discoverAgents?: typeof discoverAgents;
  speech: SpeechConnections;
  workspaceId: string;
  database: LocalDatabase;
  resumes: ResumeStore;
  interviews: InterviewStore;
  rounds: RoundStore;
  reports: ReportStore;
  optimization: OptimizationStore;
  deletions: DeletionStore;
  voiceDrafts: VoiceDraftStore;
  voiceSettings: VoiceSettingsStore;
  providerSettings: ProviderSettingsService;
  providerGateway: ProviderGateway;
}

function ensureReportForEndedRound(
  context: ApiHandlerContext,
  detail: { id: string; status: string }
): void {
  if (detail.status !== "ended") {
    return;
  }
  context.reports.ensurePending(detail.id);
  void context.reports.startGeneration(detail.id).catch(() => undefined);
}

export type ApiHandler = (
  request: IncomingMessage,
  response: ServerResponse,
  body: Buffer
) => Promise<boolean>;

function requestHost(request: IncomingMessage): URL {
  const host = request.headers.host;
  if (!host || host.includes("@")) {
    throw new ApiRequestError(403, "HOST_NOT_ALLOWED", "Local Host header required");
  }

  try {
    return new URL(`http://${host}`);
  } catch {
    throw new ApiRequestError(403, "HOST_NOT_ALLOWED", "Local Host header required");
  }
}

function isAllowedLocalHost(host: URL, port: number): boolean {
  return (
    host.protocol === "http:" &&
    host.port === String(port) &&
    LOOPBACK_HOSTS.has(host.hostname)
  );
}

export function assertLocalRequest(
  request: IncomingMessage,
  localPort: number
): void {
  const host = requestHost(request);
  if (!isAllowedLocalHost(host, localPort)) {
    throw new ApiRequestError(
      403,
      "HOST_NOT_ALLOWED",
      "Requests must target the InterviewAll loopback service"
    );
  }

  const method = request.method?.toUpperCase() ?? "GET";
  if (!WRITE_METHODS.has(method)) {
    return;
  }

  const origin = request.headers.origin;
  if (origin === undefined) {
    return;
  }

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    throw new ApiRequestError(403, "ORIGIN_NOT_ALLOWED", "Browser origin is not allowed");
  }

  if (
    parsedOrigin.protocol !== "http:" ||
    parsedOrigin.host !== host.host ||
    !LOOPBACK_HOSTS.has(parsedOrigin.hostname)
  ) {
    throw new ApiRequestError(403, "ORIGIN_NOT_ALLOWED", "Browser origin is not allowed");
  }
}

export function verifyWorkspaceRequest(
  request: IncomingMessage,
  response: ServerResponse,
  workspaceId: string
): void {
  response.setHeader(WORKSPACE_ID_HEADER, workspaceId);
  const expectedWorkspaceId = request.headers[WORKSPACE_ID_HEADER];
  if (expectedWorkspaceId !== undefined && expectedWorkspaceId !== workspaceId) {
    throw new ApiRequestError(
      409,
      "WORKSPACE_MISMATCH",
      "本地服务的工作区已变更。请检查本地服务使用的工作区，然后重新启动 InterviewAll。"
    );
  }
}

export async function readRequestBody(
  request: IncomingMessage,
  maxBytes = MAX_REQUEST_BYTES
): Promise<Buffer> {
  const declaredLength = Number(request.headers["content-length"]);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    request.pause();
    throw new ApiRequestError(
      413,
      "REQUEST_TOO_LARGE",
      `Request body must not exceed ${maxBytes} bytes`
    );
  }

  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const rejectTooLarge = () => {
      if (settled) {
        return;
      }
      settled = true;
      request.pause();
      rejectBody(
        new ApiRequestError(
          413,
          "REQUEST_TOO_LARGE",
          `Request body must not exceed ${maxBytes} bytes`
        )
      );
    };

    request.on("data", (chunk: Buffer) => {
      if (settled) {
        return;
      }

      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        chunks.length = 0;
        rejectTooLarge();
        return;
      }

      chunks.push(chunk);
    });
    request.on("end", () => {
      if (settled) {
        return;
      }

      settled = true;
      resolveBody(Buffer.concat(chunks));
    });
    request.on("error", (error) => {
      if (!settled) {
        settled = true;
        rejectBody(error);
      }
    });
  });
}

export function sendJson(
  response: ServerResponse,
  status: number,
  payload: unknown
): void {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Length": String(body.length),
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(body);
}

export function sendApiError(
  response: ServerResponse,
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>
): void {
  const payload: ApiErrorResponse = {
    error: { ...details, code, message }
  };
  sendJson(response, status, payload);
}

function readJsonObject(body: Buffer): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8"));
  } catch {
    throw new ApiRequestError(400, "INVALID_JSON", "Request body must be valid JSON");
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ApiRequestError(
      400,
      "INVALID_JSON",
      "Request body must be a JSON object"
    );
  }
  return parsed as Record<string, unknown>;
}

function assertMethod(
  request: IncomingMessage,
  expected: "GET" | "POST" | "DELETE" | "PUT"
): void {
  if ((request.method ?? "GET").toUpperCase() !== expected) {
    throw new ApiRequestError(
      405,
      "METHOD_NOT_ALLOWED",
      `Only ${expected} is supported for this endpoint`
    );
  }
}

function decodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new ApiRequestError(404, "NOT_FOUND", "API endpoint not found");
  }
}

function headerValue(
  request: IncomingMessage,
  name: string
): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function withServiceErrors<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (error instanceof ResumeServiceError) {
      throw new ApiRequestError(
        error.status,
        error.code,
        error.message,
        error.details
      );
    }
    if (error instanceof InterviewServiceError) {
      throw new ApiRequestError(
        error.status,
        error.code,
        error.message,
        error.details
      );
    }
    if (error instanceof DeletionServiceError) {
      throw new ApiRequestError(
        error.status,
        error.code,
        error.message
      );
    }
    if (error instanceof RoundServiceError) {
      throw new ApiRequestError(
        error.status,
        error.code,
        error.message,
        error.details
      );
    }
    if (error instanceof ReportServiceError) {
      throw new ApiRequestError(
        error.status,
        error.code,
        error.message,
        error.details
      );
    }
    if (error instanceof OptimizationServiceError) {
      throw new ApiRequestError(
        error.status,
        error.code,
        error.message,
        error.details
      );
    }
    if (error instanceof TranscriptionServiceError) {
      throw new ApiRequestError(
        error.status,
        error.code,
        error.message,
        error.details
      );
    }
    if (error instanceof ProviderSettingsError) {
      throw new ApiRequestError(
        error.status,
        error.code,
        error.message
      );
    }
    throw error;
  }
}

async function withServiceErrorsAsync<T>(
  operation: () => Promise<T>
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof ResumeServiceError) {
      throw new ApiRequestError(
        error.status,
        error.code,
        error.message,
        error.details
      );
    }
    if (error instanceof InterviewServiceError) {
      throw new ApiRequestError(
        error.status,
        error.code,
        error.message,
        error.details
      );
    }
    if (error instanceof DeletionServiceError) {
      throw new ApiRequestError(
        error.status,
        error.code,
        error.message
      );
    }
    if (error instanceof RoundServiceError) {
      throw new ApiRequestError(
        error.status,
        error.code,
        error.message,
        error.details
      );
    }
    if (error instanceof ReportServiceError) {
      throw new ApiRequestError(
        error.status,
        error.code,
        error.message,
        error.details
      );
    }
    if (error instanceof OptimizationServiceError) {
      throw new ApiRequestError(
        error.status,
        error.code,
        error.message,
        error.details
      );
    }
    if (error instanceof TranscriptionServiceError) {
      throw new ApiRequestError(
        error.status,
        error.code,
        error.message,
        error.details
      );
    }
    if (error instanceof ProviderSettingsError) {
      throw new ApiRequestError(
        error.status,
        error.code,
        error.message
      );
    }
    throw error;
  }
}

export function createApiHandler(context: ApiHandlerContext): ApiHandler {
  return async (request, response, body) => {
    const requestUrl = new URL(
      request.url ?? "/",
      `http://${request.headers.host ?? "127.0.0.1"}`
    );

    if (!requestUrl.pathname.startsWith("/api/")) {
      return false;
    }

    if (requestUrl.pathname === "/api/health") {
      if ((request.method ?? "GET").toUpperCase() !== "GET") {
        throw new ApiRequestError(
          405,
          "METHOD_NOT_ALLOWED",
          "Only GET is supported for this endpoint"
        );
      }

      const payload: HealthResponse = {
        app: APP_ID,
        protocolVersion: PROTOCOL_VERSION,
        workspaceId: context.workspaceId
      };
      sendJson(response, 200, payload);
      return true;
    }

    if (requestUrl.pathname === "/api/diagnostics") {
      const log = new CallLog(context.database.connection);
      if (request.method === "DELETE") log.clear();
      else assertMethod(request, "GET");
      sendJson(response, 200, { entries: log.list() });
      return true;
    }

    if (requestUrl.pathname === "/api/settings/agents") {
      assertMethod(request, "GET");
      sendJson(response, 200, await (context.discoverAgents ?? discoverAgents)());
      return true;
    }

    if (requestUrl.pathname.startsWith("/api/speech/")) {
      const path = requestUrl.pathname.slice("/api/speech/".length);
      const controller = new AbortController();
      const abort = () => controller.abort();
      response.once("close", abort);
      try {
        let payload: unknown;
        if (path === "settings") {
          assertMethod(request, "GET");
          payload = context.speech.settings();
        } else if (path === "connections") {
          assertMethod(request, "POST");
          payload = await context.speech.save(readJsonObject(body));
        } else if (/^connections\/[^/]+$/.test(path)) {
          assertMethod(request, "DELETE");
          payload = await context.speech.remove(
            decodePathSegment(path.split("/")[1]!)
          );
        } else if (path === "order") {
          assertMethod(request, "PUT");
          payload = context.speech.order(readJsonObject(body));
        } else if (path === "transcribe") {
          assertMethod(request, "POST");
          const validated = validateSpeechAudio(
            body,
            headerValue(request, "content-type")
          );
          if (!validated.ok) {
            throw new ApiRequestError(
              validated.status,
              validated.code,
              validated.message
            );
          }
          const result = await context.speech.transcribe(
            body,
            validated.mime,
            controller.signal
          );
          payload = { text: result.value };
        } else if (path === "synthesize" || path === "test") {
          assertMethod(request, "POST");
          const input = readJsonObject(body);
          const result =
            path === "test"
              ? await context.speech.test(input.id, controller.signal)
              : (await context.speech.synthesize(input.text, controller.signal))
                  .value;
          if ("audio" in result) {
            response.writeHead(200, {
              "Content-Type": result.mime,
              "Cache-Control": "no-store"
            });
            response.end(result.audio);
            return true;
          }
          payload = result;
        } else {
          throw new ApiRequestError(404, "NOT_FOUND", "语音接口不存在。");
        }
        sendJson(response, 200, payload);
        return true;
      } catch (error) {
        if (error instanceof SpeechError)
          throw new ApiRequestError(
            error.status,
            "SPEECH_ERROR",
            error.message
          );
        throw error;
      } finally {
        response.off("close", abort);
      }
    }

    if (requestUrl.pathname === "/api/settings") {
      assertMethod(request, "GET");
      const settings = await withServiceErrorsAsync(() =>
        context.providerSettings.getPublicSettings()
      );
      sendJson(response, 200, settings);
      return true;
    }

    if (requestUrl.pathname === "/api/settings/provider-probe") {
      assertMethod(request, "POST");
      const controller = new AbortController();
      const abort = () => controller.abort();
      response.once("close", abort);
      try {
        const requestBody = readJsonObject(
          body
        ) as unknown as ProbeProviderConnectionRequest;
        const result = await withServiceErrorsAsync(() =>
          context.providerGateway.probeConnection(requestBody, controller.signal)
        );
        sendJson(response, 200, result);
      } finally {
        response.off("close", abort);
      }
      return true;
    }

    if (requestUrl.pathname === "/api/settings/default") {
      if ((request.method ?? "GET").toUpperCase() !== "PUT") {
        throw new ApiRequestError(
          405,
          "METHOD_NOT_ALLOWED",
          "Only PUT is supported for this endpoint"
        );
      }
      const requestBody = readJsonObject(
        body
      ) as unknown as SetDefaultRouteRequest;
      const settings = await withServiceErrorsAsync(() =>
        context.providerSettings.setDefaultRoute(requestBody.route)
      );
      sendJson(response, 200, settings);
      return true;
    }

    if (requestUrl.pathname === "/api/settings/voice") {
      const method = (request.method ?? "GET").toUpperCase();
      if (method === "GET") {
        sendJson(response, 200, context.voiceSettings.read());
        return true;
      }
      if (method !== "PUT") {
        throw new ApiRequestError(
          405,
          "METHOD_NOT_ALLOWED",
          "Only GET and PUT are supported for this endpoint"
        );
      }
      const requestBody = readJsonObject(
        body
      ) as unknown as SaveVoiceSettingsRequest;
      const settings = withServiceErrors(() =>
        context.voiceSettings.save(requestBody)
      );
      sendJson(response, 200, settings);
      return true;
    }

    const providerMatch = requestUrl.pathname.match(
      /^\/api\/settings\/connections\/([^/]+)(?:\/(check))?$/
    );
    if (providerMatch) {
      const connectionId = decodePathSegment(providerMatch[1]!);
      const check = providerMatch[2] === "check";
      if (check) {
        assertMethod(request, "POST");
        const requestBody = readJsonObject(
          body
        ) as unknown as CheckProviderConnectionRequest;
        const result = await withServiceErrorsAsync(() =>
          context.providerGateway.checkConnection(
            connectionId,
            requestBody.model
          )
        );
        sendJson(response, 200, result);
        return true;
      }

      const method = (request.method ?? "GET").toUpperCase();
      if (method === "PUT") {
        const requestBody = readJsonObject(
          body
        ) as unknown as SaveProviderConnectionRequest;
        const settings = await withServiceErrorsAsync(() =>
          context.providerSettings.saveConnection(connectionId, requestBody)
        );
        if (requestBody.kind === "api") {
          await context.providerGateway.invalidate(connectionId);
        }
        sendJson(response, 200, settings);
        return true;
      }
      if (method === "DELETE") {
        const settings = await withServiceErrorsAsync(() =>
          context.providerSettings.deleteConnection(connectionId)
        );
        await context.providerGateway.invalidate(connectionId);
        sendJson(response, 200, settings);
        return true;
      }
      throw new ApiRequestError(
        405,
        "METHOD_NOT_ALLOWED",
        "Only PUT and DELETE are supported for this endpoint"
      );
    }

    if (requestUrl.pathname === "/api/optimization/drafts") {
      const method = (request.method ?? "GET").toUpperCase();
      if (method === "GET") {
        const resumeId = requestUrl.searchParams.get("resumeId");
        if (!resumeId) {
          throw new ApiRequestError(
            400,
            "INVALID_OPTIMIZATION_INPUT",
            "resumeId is required"
          );
        }
        const roundId = requestUrl.searchParams.get("roundId") ?? undefined;
        const payload: OptimizationDraftListResponse = withServiceErrors(() =>
          context.optimization.listDrafts(resumeId, roundId)
        );
        sendJson(response, 200, payload);
        return true;
      }
      if (method !== "POST") {
        throw new ApiRequestError(
          405,
          "METHOD_NOT_ALLOWED",
          "Only GET and POST are supported for this endpoint"
        );
      }
      const requestBody = readJsonObject(
        body
      ) as unknown as CreateOptimizationDraftRequest;
      const draft = await withServiceErrorsAsync(() =>
        context.optimization.createDraft(requestBody)
      );
      sendJson(response, 201, draft);
      return true;
    }

    const optimizationMatch = requestUrl.pathname.match(
      /^\/api\/optimization\/drafts\/([^/]+)(?:\/(rebase|commit|discard))?$/
    );
    if (optimizationMatch) {
      const draftId = decodePathSegment(optimizationMatch[1]!);
      const action = optimizationMatch[2];
      const method = (request.method ?? "GET").toUpperCase();

      if (!action && method === "GET") {
        const draft = withServiceErrors(() =>
          context.optimization.readDraftById(draftId)
        );
        sendJson(response, 200, draft);
        return true;
      }

      if (!action && method === "PATCH") {
        const requestBody = readJsonObject(
          body
        ) as unknown as UpdateOptimizationDraftRequest;
        const draft = withServiceErrors(() =>
          context.optimization.updateDraft({
            draftId,
            markdown: requestBody.markdown,
            revision: requestBody.revision
          })
        );
        sendJson(response, 200, draft);
        return true;
      }

      if (action === "rebase" && method === "PATCH") {
        const requestBody = readJsonObject(body);
        const draft = withServiceErrors(() =>
          context.optimization.rebaseDraft({
            baseVersionId: requestBody.baseVersionId as string,
            draftId,
            markdown: requestBody.markdown as string,
            revision: requestBody.revision as number
          })
        );
        sendJson(response, 200, draft);
        return true;
      }

      if (action === "commit" && method === "POST") {
        const requestBody = readJsonObject(
          body
        ) as unknown as CommitOptimizationDraftRequest;
        const version = withServiceErrors(() =>
          context.optimization.commitDraft({
            draftId,
            requestId: requestBody.requestId,
            revision: requestBody.revision
          })
        );
        sendJson(response, 200, version);
        return true;
      }

      if (action === "discard" && method === "POST") {
        const requestBody = readJsonObject(body);
        const draft = withServiceErrors(() =>
          context.optimization.discardDraft({
            draftId,
            revision: requestBody.revision as number
          })
        );
        sendJson(response, 200, draft);
        return true;
      }

      throw new ApiRequestError(
        405,
        "METHOD_NOT_ALLOWED",
        "Unsupported optimization draft method"
      );
    }

    if (requestUrl.pathname === "/api/resumes") {
      if ((request.method ?? "GET").toUpperCase() === "GET") {
        const payload: ResumeListResponse = withServiceErrors(() =>
          context.resumes.listResumes()
        );
        sendJson(response, 200, payload);
        return true;
      }

      assertMethod(request, "POST");
      const requestBody = readJsonObject(body) as unknown as CreateResumeRequest;
      const resume = withServiceErrors(() =>
        context.resumes.createResume(requestBody)
      );
      sendJson(response, 201, resume);
      return true;
    }

    const match = requestUrl.pathname.match(
      /^\/api\/resumes\/([^/]+)(?:\/(versions)(?:\/([^/]+))?|(\/archive))?$/
    );
    if (match) {
      const resumeId = decodePathSegment(match[1]!);
      const versionCollection = match[2] === "versions";
      const versionId = match[3] ? decodePathSegment(match[3]) : undefined;
      const archive = match[4] === "/archive";

      if (versionCollection && versionId === undefined) {
        assertMethod(request, "POST");
        const requestBody = readJsonObject(body);
        const version = withServiceErrors(() =>
          context.resumes.saveResumeVersion({
            resumeId,
            baseVersionId: requestBody.baseVersionId as string,
            markdown: requestBody.markdown as string,
            requestId: requestBody.requestId as string
          } satisfies SaveResumeVersionInput)
        );
        sendJson(response, 200, version);
        return true;
      }

      if (versionCollection && versionId !== undefined) {
        assertMethod(request, "GET");
        const version = withServiceErrors(() =>
          context.resumes.readVersion(resumeId, versionId)
        );
        sendJson(response, 200, version);
        return true;
      }

      if (archive) {
        assertMethod(request, "POST");
        const requestBody = readJsonObject(body) as unknown as ArchiveResumeRequest;
        const resume = withServiceErrors(() =>
          context.resumes.archiveResume({
            resumeId,
            requestId: requestBody.requestId
          })
        );
        sendJson(response, 200, resume);
        return true;
      }

      assertMethod(request, "GET");
      const resume = withServiceErrors(() =>
        context.resumes.readResume(resumeId)
      );
      sendJson(response, 200, resume);
      return true;
    }

    if (requestUrl.pathname === "/api/interviews") {
      if ((request.method ?? "GET").toUpperCase() === "GET") {
        const payload: InterviewListResponse = withServiceErrors(() =>
          context.interviews.listInterviews()
        );
        sendJson(response, 200, payload);
        return true;
      }

      assertMethod(request, "POST");
      const requestBody = readJsonObject(
        body
      ) as unknown as CreateInterviewRequest;
      const interview = withServiceErrors(() =>
        context.interviews.createInterview(requestBody)
      );
      sendJson(response, 201, interview);
      return true;
    }

    const interviewMatch = requestUrl.pathname.match(
      /^\/api\/interviews\/([^/]+)(?:\/(rounds|comparison))?$/
    );
    if (interviewMatch) {
      const interviewId = decodePathSegment(interviewMatch[1]!);
      const startRound = interviewMatch[2] === "rounds";
      const comparison = interviewMatch[2] === "comparison";

      if (comparison) {
        assertMethod(request, "GET");
        const payload: RoundComparison = withServiceErrors(() =>
          context.reports.getComparison(interviewId)
        );
        sendJson(response, 200, payload);
        return true;
      }

      if (startRound) {
        const method = (request.method ?? "GET").toUpperCase();
        if (method === "GET") {
          const payload: RoundListResponse = withServiceErrors(() =>
            context.rounds.listRounds(interviewId)
          );
          sendJson(response, 200, payload);
          return true;
        }
        if (method !== "POST") {
          throw new ApiRequestError(
            405,
            "METHOD_NOT_ALLOWED",
            "Only GET and POST are supported for this endpoint"
          );
        }
        const requestBody = readJsonObject(
          body
        ) as unknown as StartRoundRequest;
        const round = withServiceErrors(() =>
          context.rounds.startRound(interviewId, requestBody)
        );
        sendJson(response, 201, round);
        return true;
      }

      if ((request.method ?? "GET").toUpperCase() === "DELETE") {
        const requestBody = readJsonObject(
          body
        ) as unknown as DeleteResourceRequest;
        const deleted = await withServiceErrorsAsync(() =>
          context.deletions.deleteInterview(interviewId, requestBody)
        );
        sendJson(response, 200, deleted);
        return true;
      }
      assertMethod(request, "GET");
      const interview = withServiceErrors(() =>
        context.interviews.readInterview(interviewId)
      );
      sendJson(response, 200, interview);
      return true;
    }

    const recordingMatch = requestUrl.pathname.match(
      /^\/api\/rounds\/([^/]+)\/prompts\/([^/]+)\/recordings$/
    );
    if (recordingMatch) {
      const roundId = decodePathSegment(recordingMatch[1]!);
      const promptId = decodePathSegment(recordingMatch[2]!);
      const method = (request.method ?? "GET").toUpperCase();
      if (method === "GET") {
        const payload: VoiceDraftListResponse = {
          drafts: await withServiceErrorsAsync(() =>
            context.voiceDrafts.listForPrompt(roundId, promptId)
          )
        };
        sendJson(response, 200, payload);
        return true;
      }
      if (method !== "POST") {
        throw new ApiRequestError(
          405,
          "METHOD_NOT_ALLOWED",
          "Only GET and POST are supported for this endpoint"
        );
      }
      const result = await withServiceErrorsAsync(() =>
        context.voiceDrafts.uploadRecording({
          bytes: body,
          contentType: headerValue(request, "content-type") ?? "",
          promptId,
          recordingDurationMs: Number(
            headerValue(
              request,
              "x-interviewall-recording-duration-ms"
            )
          ),
          recordingStartedAt: Number(
            headerValue(request, "x-interviewall-recording-started-at")
          ),
          recordingStoppedAt: Number(
            headerValue(request, "x-interviewall-recording-stopped-at")
          ),
          requestId:
            headerValue(request, "x-interviewall-request-id") ?? "",
          roundId,
          uploadStartedAt: Number(
            headerValue(request, "x-interviewall-upload-started-at")
          )
        })
      );
      sendJson(response, result.replayed ? 200 : 201, result.draft);
      return true;
    }

    const voiceDraftMatch = requestUrl.pathname.match(
      /^\/api\/voice-drafts\/([^/]+)(?:\/(transcribe|transcript|discard))?$/
    );
    if (voiceDraftMatch) {
      const draftId = decodePathSegment(voiceDraftMatch[1]!);
      const action = voiceDraftMatch[2];
      const method = (request.method ?? "GET").toUpperCase();
      if (!action) {
        assertMethod(request, "GET");
        const draft = await withServiceErrorsAsync(() =>
          context.voiceDrafts.readDraft(draftId)
        );
        sendJson(response, 200, draft);
        return true;
      }
      if (action === "transcribe") {
        assertMethod(request, "POST");
        const draft = await withServiceErrorsAsync(() =>
          context.voiceDrafts.transcribe(draftId)
        );
        sendJson(response, 200, draft);
        return true;
      }
      if (action === "transcript") {
        if (method !== "PUT") {
          throw new ApiRequestError(
            405,
            "METHOD_NOT_ALLOWED",
            "Only PUT is supported for this endpoint"
          );
        }
        const requestBody = readJsonObject(
          body
        ) as unknown as SaveTranscriptRequest;
        const draft = await withServiceErrorsAsync(() =>
          context.voiceDrafts.saveTranscript(draftId, requestBody)
        );
        sendJson(response, 200, draft);
        return true;
      }
      assertMethod(request, "POST");
      const draft = await withServiceErrorsAsync(() =>
        context.voiceDrafts.discard(draftId)
      );
      sendJson(response, 200, draft);
      return true;
    }

    const roundMatch = requestUrl.pathname.match(
      /^\/api\/rounds\/([^/]+)(?:\/(prompts)\/([^/]+)\/(show|answer|skip)|(\/advance|\/pause|\/resume|\/overtime|\/finish|\/route|\/report|\/report\/practice|\/report\/polish|\/report\/scores|\/report\/recommendations|\/retest))?$/
    );
    if (roundMatch) {
      const roundId = decodePathSegment(roundMatch[1]!);
      const promptCollection = roundMatch[2] === "prompts";
      const promptId = roundMatch[3]
        ? decodePathSegment(roundMatch[3])
        : undefined;
      const promptAction = roundMatch[4];
      const controlAction = roundMatch[5];

      if (promptCollection && promptId !== undefined && promptAction) {
        assertMethod(request, "POST");
        if (promptAction === "show") {
          const detail = withServiceErrors(() =>
            context.rounds.showPrompt({ roundId, promptId })
          );
          sendJson(response, 200, detail);
          return true;
        }
        if (promptAction === "answer") {
          const requestBody = readJsonObject(body);
          const detail = await withServiceErrorsAsync(() =>
            context.rounds.answer(
              roundId,
              promptId,
              requestBody as unknown as AnswerRequest
            )
          );
          ensureReportForEndedRound(context, detail);
          sendJson(response, 200, detail);
          return true;
        }
        if (promptAction === "skip") {
          const requestBody = readJsonObject(body);
          const detail = await withServiceErrorsAsync(() =>
            context.rounds.skip(
              roundId,
              promptId,
              requestBody as unknown as SkipRequest
            )
          );
          ensureReportForEndedRound(context, detail);
          sendJson(response, 200, detail);
          return true;
        }
      }

      if (controlAction) {
        if (controlAction === "/report") {
          const method = (request.method ?? "GET").toUpperCase();
          if (method === "GET") {
            const state: ReportState = withServiceErrors(() =>
              context.reports.readReport(roundId)
            );
            if (
              state.status === "pending" ||
              state.status === "generating"
            ) {
              void context.reports
                .startGeneration(roundId)
                .catch(() => undefined);
            }
            sendJson(response, 200, state);
            return true;
          }
          assertMethod(request, "POST");
          readJsonObject(body);
          const state = await withServiceErrorsAsync(() =>
            context.reports.startGeneration(roundId)
          );
          sendJson(response, 200, state);
          return true;
        }
        if (controlAction === "/report/practice" && request.method === "GET") {
          const history = withServiceErrors(() =>
            context.reports.practiceHistory(roundId, requestUrl.searchParams.get("answerId")));
          sendJson(response, 200, history);
          return true;
        }
        assertMethod(request, "POST");
        if (controlAction === "/report/practice") {
          const input = readJsonObject(body);
          const result = await withServiceErrorsAsync(() => context.reports.practice(roundId, input));
          sendJson(response, 200, result);
          return true;
        }
        if (controlAction === "/report/polish") {
          const input = readJsonObject(body);
          const result = await withServiceErrorsAsync(() => context.reports.polish(roundId, input));
          sendJson(response, 200, result);
          return true;
        }
        if (controlAction === "/report/scores") {
          const { topicId } = readJsonObject(body);
          const state = await withServiceErrorsAsync(() => context.reports.scoreTopic(roundId, topicId));
          sendJson(response, 200, state);
          return true;
        }
        if (controlAction === "/report/recommendations") {
          const { topicId } = readJsonObject(body);
          const feedback = await withServiceErrorsAsync(() =>
            context.reports.recommend(roundId, topicId)
          );
          sendJson(response, 200, feedback);
          return true;
        }
        if (controlAction === "/retest") {
          const requestBody = readJsonObject(
            body
          ) as unknown as StartRetestRequest;
          const detail = await withServiceErrorsAsync(() =>
            context.reports.startRetest({
              ...requestBody,
              parentRoundId: roundId
            })
          );
          sendJson(response, 200, detail);
          return true;
        }
        if (controlAction === "/route") {
          const requestBody = readJsonObject(
            body
          ) as unknown as SwitchRoundRouteRequest;
          const detail = withServiceErrors(() =>
            context.rounds.switchRoute(roundId, requestBody)
          );
          sendJson(response, 200, detail);
          return true;
        }
        if (controlAction === "/advance") {
          const detail = await withServiceErrorsAsync(() =>
            context.rounds.advance(roundId)
          );
          ensureReportForEndedRound(context, detail);
          sendJson(response, 200, detail);
          return true;
        }
        const requestBody = readJsonObject(
          body
        ) as unknown as RoundControlRequest;
        if (controlAction === "/pause") {
          const detail = withServiceErrors(() =>
            context.rounds.pause(roundId, requestBody)
          );
          sendJson(response, 200, detail);
          return true;
        }
        if (controlAction === "/resume") {
          const detail = await withServiceErrorsAsync(() =>
            context.rounds.resume(roundId, requestBody)
          );
          ensureReportForEndedRound(context, detail);
          sendJson(response, 200, detail);
          return true;
        }
        if (controlAction === "/overtime") {
          const detail = withServiceErrors(() =>
            context.rounds.chooseOvertime(roundId, requestBody as OvertimeRequest)
          );
          sendJson(response, 200, detail);
          return true;
        }
        if (controlAction === "/finish") {
          const detail = withServiceErrors(() =>
            context.rounds.finish(roundId, requestBody)
          );
          ensureReportForEndedRound(context, detail);
          sendJson(response, 200, detail);
          return true;
        }
      }

      if ((request.method ?? "GET").toUpperCase() === "DELETE") {
        const requestBody = readJsonObject(
          body
        ) as unknown as DeleteResourceRequest;
        const deleted = await withServiceErrorsAsync(() =>
          context.deletions.deleteRound(roundId, requestBody)
        );
        sendJson(response, 200, deleted);
        return true;
      }
      assertMethod(request, "GET");
      const detail = withServiceErrors(() =>
        context.rounds.readRound(roundId)
      );
      sendJson(response, 200, detail);
      return true;
    }

    throw new ApiRequestError(404, "NOT_FOUND", "API endpoint not found");
  };
}

function resolveStaticPath(staticDir: string, pathname: string): string {
  const relativePath =
    pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const filePath = resolve(staticDir, relativePath);
  const staticRoot = `${resolve(staticDir)}${sep}`;

  if (filePath !== resolve(staticDir, "index.html") && !filePath.startsWith(staticRoot)) {
    throw new ApiRequestError(404, "NOT_FOUND", "File not found");
  }

  return filePath;
}

export async function serveStaticFile(
  request: IncomingMessage,
  response: ServerResponse,
  staticDir: string
): Promise<boolean> {
  const method = (request.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    throw new ApiRequestError(405, "METHOD_NOT_ALLOWED", "Method not allowed");
  }

  const requestUrl = new URL(
    request.url ?? "/",
    `http://${request.headers.host ?? "127.0.0.1"}`
  );
  const filePath = resolveStaticPath(staticDir, decodeURIComponent(requestUrl.pathname));

  try {
    const fileStats = await stat(filePath);
    if (!fileStats.isFile()) {
      return false;
    }

    const body = await readFile(filePath);
    response.writeHead(200, {
      "Cache-Control": filePath.endsWith("index.html")
        ? "no-cache"
        : "public, max-age=3600",
      "Content-Length": String(body.length),
      "Content-Type":
        CONTENT_TYPES[extname(filePath).toLowerCase()] ??
        "application/octet-stream",
      "X-Content-Type-Options": "nosniff"
    });
    response.end(method === "HEAD" ? undefined : body);
    return true;
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    ) {
      return false;
    }
    throw error;
  }
}
