import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  utimes,
  writeFile
} from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryCredentialVault } from "../apps/service/src/providers.js";

import type {
  AnswerRequest,
  CreateInterviewRequest,
  CreateResumeRequest,
  Interview,
  ModelCompletionRequest,
  ModelGateway,
  ResumeDetail,
  RoundComparison,
  RoundDetail,
  StartRoundRequest,
  VoiceDraft,
  VoiceSettings
} from "../packages/contracts/src/index.js";
import { startServer, type LocalServer } from "../apps/service/src/server.js";
import {
  AUDIO_DRAFT_TTL_MS,
  MAX_AUDIO_BYTES,
  TranscriptionServiceError,
  createVoiceDraftStore,
  createVoiceSettingsStore,
  transcribeSystemSpeechFile,
  transcribeWithWhisperHttp,
  type AudioFileRemovalCandidate
} from "../apps/service/src/transcription.js";
import {
  LOCAL_OWNER_ID,
  openLocalDatabase
} from "../apps/service/src/db.js";
import { resolveWorkspaceIdentity } from "../apps/service/src/workspace.js";

interface HttpResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

interface WhisperFixture {
  endpoint: string;
  close(): Promise<void>;
  requests: Array<{
    contentType: string;
    body: string;
  }>;
}

interface WhisperFixtureResponse {
  status: number;
  text?: string;
  body?: string;
  headers?: Record<string, string>;
}

const WINDOWS_ASR_SAMPLE =
  process.env.INTERVIEWALL_TEST_ASR_WAV ?? "";

const servers = new Set<LocalServer>();
const fixtures = new Set<WhisperFixture>();
const directories: string[] = [];
const execFileAsync = promisify(execFile);
let requestSequence = 0;

function nextRequestId(prefix: string): string {
  requestSequence += 1;
  return `${prefix}-${requestSequence}`;
}

class SyntheticInterviewModel implements ModelGateway {
  async complete(input: ModelCompletionRequest): Promise<string> {
    if (input.purpose === "intro") {
      return JSON.stringify({
        text: "请用一分钟介绍最相关的项目、职责和结果。",
        version: 1
      });
    }
    if (input.purpose === "plan") {
      return JSON.stringify({
        version: 1,
        topics: [
          {
            id: "topic_voice",
            title: "语音回答",
            objective: "说明合成语音回答的处理过程"
          }
        ]
      });
    }
    if (input.purpose === "question") {
      return JSON.stringify({
        version: 1,
        action: "ask",
        topicId: "topic_voice",
        kind: "question",
        followUpNumber: 0,
        text: "请说明一次合成故障处置。"
      });
    }
    throw new Error(`Unexpected model purpose: ${input.purpose}`);
  }
}

async function createWorkspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "interviewall-voice-"));
  directories.push(directory);
  return directory;
}

async function startWorkspace(
  dataDir: string,
  options: {
    now?: () => number;
    voiceSweepIntervalMs?: number;
  } = {}
): Promise<LocalServer> {
  const server = await startServer({
    dataDir,
    modelGateway: new SyntheticInterviewModel(),
    now: options.now,
    port: 0,
    voiceSweepIntervalMs: options.voiceSweepIntervalMs
  });
  servers.add(server);
  return server;
}

async function stopWorkspace(server: LocalServer): Promise<void> {
  await server.close();
  servers.delete(server);
}

function call(
  port: number,
  options: {
    method?: string;
    path: string;
    body?: Buffer | string;
    headers?: Record<string, string>;
  }
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: options.path,
        headers: options.headers
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks)
          });
        });
      }
    );
    request.once("error", reject);
    request.end(options.body);
  });
}

async function callJson<T>(
  port: number,
  options: {
    method?: string;
    path: string;
    body?: unknown;
    headers?: Record<string, string>;
  }
): Promise<{ status: number; data: T }> {
  const body =
    options.body === undefined
      ? undefined
      : JSON.stringify(options.body);
  const response = await call(port, {
    ...options,
    body,
    headers: {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...options.headers
    }
  });
  return {
    status: response.status,
    data: JSON.parse(response.body.toString("utf8")) as T
  };
}

function syntheticWav(durationMs = 400): Buffer {
  const sampleRate = 16_000;
  const sampleCount = Math.round((sampleRate * durationMs) / 1_000);
  const dataSize = sampleCount * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(dataSize, 40);
  for (let index = 0; index < sampleCount; index += 1) {
    const sample = Math.round(
      Math.sin((2 * Math.PI * 440 * index) / sampleRate) * 2_000
    );
    buffer.writeInt16LE(sample, 44 + index * 2);
  }
  return buffer;
}

async function syntheticWebm(durationMs = 400): Promise<Buffer> {
  const directory = await mkdtemp(join(tmpdir(), "interviewall-webm-"));
  directories.push(directory);
  const inputPath = join(directory, "input.wav");
  const outputPath = join(directory, "output.webm");
  await writeFile(inputPath, syntheticWav(durationMs));
  await execFileAsync(
    "ffmpeg",
    [
      "-nostdin",
      "-y",
      "-v",
      "error",
      "-i",
      inputPath,
      "-c:a",
      "libopus",
      "-f",
      "webm",
      outputPath
    ],
    {
      maxBuffer: 2 * 1024 * 1024,
      timeout: 30_000,
      windowsHide: true
    }
  );
  return readFile(outputPath);
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Timed out waiting for the expected test state");
}

async function startWhisperFixture(
  responseForCall: (
    callIndex: number
  ) => Promise<WhisperFixtureResponse>
): Promise<WhisperFixture> {
  const requests: WhisperFixture["requests"] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({
        contentType: request.headers["content-type"] ?? "",
        body
      });
      void responseForCall(requests.length - 1)
        .then((result) => {
          response.writeHead(result.status, {
            "Content-Type": "application/json",
            ...result.headers
          });
          response.end(
            result.body ??
              JSON.stringify({
                text: result.text ?? ""
              })
          );
        })
        .catch((error: unknown) => {
          response.writeHead(500, {
            "Content-Type": "application/json"
          });
          response.end(
            JSON.stringify({
              error: error instanceof Error ? error.message : "fixture failure"
            })
          );
        });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Whisper fixture did not expose an address");
  }
  const fixture: WhisperFixture = {
    endpoint: `http://127.0.0.1:${address.port}/inference`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        });
        server.closeAllConnections();
      })
  };
  fixtures.add(fixture);
  return fixture;
}

async function createResume(port: number): Promise<ResumeDetail> {
  const input: CreateResumeRequest = {
    name: "语音合成简历",
    markdown: "# 合成候选人\n\n负责合成交易系统的稳定性。",
    requestId: nextRequestId("voice-resume")
  };
  const response = await callJson<ResumeDetail>(port, {
    body: input,
    method: "POST",
    path: "/api/resumes"
  });
  expect(response.status).toBe(201);
  return response.data;
}

async function createInterview(
  port: number,
  resumeId: string,
  role = "高级 SRE"
): Promise<Interview> {
  const input: CreateInterviewRequest = {
    resumeId,
    role,
    requestId: nextRequestId("voice-interview")
  };
  const response = await callJson<Interview>(port, {
    body: input,
    method: "POST",
    path: "/api/interviews"
  });
  expect(response.status).toBe(201);
  return response.data;
}

async function startRound(
  port: number,
  interviewId: string
): Promise<RoundDetail> {
  const input: StartRoundRequest = {
    route: {
      connectionId: "voice-synthetic",
      model: "voice-model"
    },
    ignoreHistory: false,
    requestId: nextRequestId("voice-round")
  };
  const response = await callJson<RoundDetail>(port, {
    body: input,
    method: "POST",
    path: `/api/interviews/${interviewId}/rounds`
  });
  expect(response.status).toBe(201);
  let detail = response.data;
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    if (
      detail.status === "awaiting_intro" &&
      detail.currentPrompt?.kind === "intro"
    ) {
      return detail;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    const current = await callJson<RoundDetail>(port, {
      path: `/api/rounds/${detail.id}`
    });
    expect(current.status).toBe(200);
    detail = current.data;
  }
  throw new Error(`generated intro timed out: ${JSON.stringify(detail)}`);
}

async function showCurrentPrompt(
  port: number,
  round: RoundDetail
): Promise<RoundDetail> {
  if (!round.currentPrompt) {
    throw new Error("Round has no current prompt");
  }
  const response = await callJson<RoundDetail>(port, {
    method: "POST",
    path:
      `/api/rounds/${round.id}/prompts/` +
      `${round.currentPrompt.id}/show`
  });
  expect(response.status).toBe(200);
  return response.data;
}

async function configureWhisper(
  port: number,
  endpoint: string,
  timeoutMs = 1_000
): Promise<VoiceSettings> {
  const response = await callJson<VoiceSettings>(port, {
    body: {
      backend: "whisper_http",
      endpoint,
      language: "zh",
      timeoutMs
    },
    method: "PUT",
    path: "/api/settings/voice"
  });
  expect(response.status).toBe(200);
  return response.data;
}

async function uploadRecording(
  port: number,
  round: RoundDetail,
  options: {
    requestId?: string;
    contentType?: string;
    bytes?: Buffer;
    recordingDurationMs?: number;
    recordingStartedAt?: number;
    recordingStoppedAt?: number;
    uploadStartedAt?: number;
  } = {}
): Promise<HttpResponse> {
  if (!round.currentPrompt) {
    throw new Error("Round has no current prompt");
  }
  const bytes = options.bytes ?? syntheticWav();
  return call(port, {
    body: bytes,
    headers: {
      "Content-Type": options.contentType ?? "audio/wav",
      "X-InterviewAll-Recording-Duration-Ms": String(
        options.recordingDurationMs ?? 400
      ),
      "X-InterviewAll-Recording-Started-At": String(
        options.recordingStartedAt ?? Date.now()
      ),
      "X-InterviewAll-Recording-Stopped-At": String(
        options.recordingStoppedAt ?? Date.now()
      ),
      "X-InterviewAll-Request-Id":
        options.requestId ?? nextRequestId("voice-upload"),
      "X-InterviewAll-Upload-Started-At": String(
        options.uploadStartedAt ?? Date.now()
      )
    },
    method: "POST",
    path:
      `/api/rounds/${round.id}/prompts/` +
      `${round.currentPrompt.id}/recordings`
  });
}

async function uploadDraft(
  port: number,
  round: RoundDetail,
  options: Parameters<typeof uploadRecording>[2] = {}
): Promise<VoiceDraft> {
  const response = await uploadRecording(port, round, options);
  expect([200, 201]).toContain(response.status);
  return JSON.parse(response.body.toString("utf8")) as VoiceDraft;
}

async function transcribeDraft(
  port: number,
  draftId: string
): Promise<HttpResponse> {
  return call(port, {
    method: "POST",
    path: `/api/voice-drafts/${draftId}/transcribe`
  });
}

async function readDraft(port: number, draftId: string): Promise<VoiceDraft> {
  const response = await callJson<VoiceDraft>(port, {
    path: `/api/voice-drafts/${draftId}`
  });
  expect(response.status).toBe(200);
  return response.data;
}

async function saveTranscript(
  port: number,
  draft: VoiceDraft,
  text: string,
  revision = draft.revision
): Promise<HttpResponse> {
  return call(port, {
    body: JSON.stringify({ revision, text }),
    headers: {
      "Content-Type": "application/json"
    },
    method: "PUT",
    path: `/api/voice-drafts/${draft.id}/transcript`
  });
}

async function answerVoice(
  port: number,
  round: RoundDetail,
  draft: VoiceDraft,
  options: {
    text?: string;
    requestId?: string;
  } = {}
): Promise<HttpResponse> {
  if (!round.currentPrompt) {
    throw new Error("Round has no current prompt");
  }
  const input: AnswerRequest & { voiceDraftId: string } = {
    input: { mode: "voice" },
    requestId: options.requestId ?? nextRequestId("voice-answer"),
    text: options.text ?? draft.transcript,
    voiceDraftId: draft.id
  };
  return call(port, {
    body: JSON.stringify(input),
    headers: {
      "Content-Type": "application/json"
    },
    method: "POST",
    path:
      `/api/rounds/${round.id}/prompts/` +
      `${round.currentPrompt.id}/answer`
  });
}

afterEach(async () => {
  await Promise.allSettled(
    [...fixtures].map(async (fixture) => {
      await fixture.close();
      fixtures.delete(fixture);
    })
  );
  await Promise.allSettled(
    [...servers].map(async (server) => {
      await stopWorkspace(server);
    })
  );
  await Promise.all(
    directories.splice(0).map((directory) =>
      rm(directory, {
        force: true,
        maxRetries: 3,
        recursive: true,
        retryDelay: 50
      })
    )
  );
});

describe("voice drafts and local transcription", () => {
  it("uses the configured cloud sequence for one uploaded answer and records the successful connection", async () => {
    const server = await startServer({
      dataDir: await createWorkspace(),
      port: 0,
      modelGateway: new SyntheticInterviewModel(),
      credentialVault: new MemoryCredentialVault()
    });
    servers.add(server);
    const port = server.address.port;
    for (const name of ["主连接", "备用连接"]) {
      expect(
        (
          await callJson(port, {
            path: "/api/speech/connections",
            method: "POST",
            body: {
              category: "asr",
              kind: "groq",
              name,
              enabled: true,
              credentials: { apiKey: "synthetic" }
            }
          })
        ).status
      ).toBe(200);
    }
    const settings = await callJson<{
      asr: { connections: Array<{ id: string }> };
    }>(port, { path: "/api/speech/settings" });
    const local = settings.data.asr.connections.find(
      (item) => item.id === "local-default"
    );
    expect(local).toBeDefined();
    expect(
      (
        await callJson(port, {
          body: {
            category: "asr",
            enabled: false,
            id: local!.id,
            kind: "local",
            name: "本机转写"
          },
          method: "POST",
          path: "/api/speech/connections"
        })
      ).status
    ).toBe(200);
    const ids = settings.data.asr.connections.map((item) => item.id);
    expect(
      (
        await callJson(port, {
          method: "PUT",
          path: "/api/speech/order",
          body: { category: "asr", ids, fallback: true }
        })
      ).status
    ).toBe(200);
    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    const round = await showCurrentPrompt(
      port,
      await startRound(port, interview.id)
    );
    const draft = await uploadDraft(port, round);
    const upstream = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("rate limited", { status: 429 }))
      .mockResolvedValueOnce(Response.json({ text: "本次回答。" }));
    try {
      const transcribed = await transcribeDraft(port, draft.id);
      expect(
        transcribed.status,
        transcribed.body.toString("utf8")
      ).toBe(200);
      expect(await readDraft(port, draft.id)).toMatchObject({
        id: draft.id,
        recordingDurationMs: draft.recordingDurationMs,
        status: "ready",
        transcript: "本次回答。",
        transcriptionProvider: "备用连接"
      });
      expect(upstream).toHaveBeenCalledTimes(2);
    } finally {
      upstream.mockRestore();
    }
  });

  it("aborts a held transcription when a second connection deletes its draft", async () => {
    let releaseFirst: (() => void) | undefined;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const fixture = await startWhisperFixture(async (callIndex) => {
      if (callIndex === 0) {
        await firstBlocked;
      }
      return {
        status: 200,
        text: "late synthetic transcript"
      };
    });
    const dataDir = await createWorkspace();
    const server = await startWorkspace(dataDir);
    const port = Number(new URL(server.origin).port);
    await configureWhisper(port, fixture.endpoint, 5_000);
    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    const round = await showCurrentPrompt(
      port,
      await startRound(port, interview.id)
    );
    const draft = await uploadDraft(port, round);
    const pending = transcribeDraft(port, draft.id);
    await waitFor(() => fixture.requests.length === 1);

    const secondConnection = new DatabaseSync(
      join(dataDir, "interviewall.sqlite")
    );
    try {
      secondConnection.exec("PRAGMA busy_timeout = 5000;");
      secondConnection
        .prepare("DELETE FROM voice_drafts WHERE id = ?")
        .run(draft.id);
    } finally {
      secondConnection.close();
    }

    const response = await pending;
    expect([404, 409]).toContain(response.status);

    const audit = new DatabaseSync(join(dataDir, "interviewall.sqlite"));
    try {
      const remaining = audit
        .prepare("SELECT COUNT(*) AS count FROM voice_drafts WHERE id = ?")
        .get(draft.id) as { count: number };
      expect(remaining.count).toBe(0);
    } finally {
      audit.close();
      releaseFirst?.();
    }
  });

  it("uses the configured local ASR connection and records its provider name", async () => {
    const fixture = await startWhisperFixture(async () => ({
      status: 200,
      text: "这是本机连接返回的合成回答。"
    }));
    const server = await startServer({
      dataDir: await createWorkspace(),
      port: 0,
      modelGateway: new SyntheticInterviewModel(),
      credentialVault: new MemoryCredentialVault()
    });
    servers.add(server);
    const port = server.address.port;
    const speech = await callJson<{
      asr: {
        connections: Array<{
          id: string;
          kind: string;
          name: string;
        }>;
      };
    }>(port, { path: "/api/speech/settings" });
    const local = speech.data.asr.connections.find(
      (connection) => connection.kind === "local"
    );
    expect(local).toBeDefined();
    const configured = await callJson(port, {
      body: {
        category: "asr",
        enabled: true,
        id: local!.id,
        kind: "local",
        local: {
          backend: "whisper_http",
          endpoint: fixture.endpoint,
          language: "zh",
          timeoutMs: 5_000
        },
        name: "本机 whisper"
      },
      method: "POST",
      path: "/api/speech/connections"
    });
    expect(configured.status).toBe(200);
    const additional = await callJson<{
      asr: { connections: Array<{ id: string; kind: string; name: string; local?: unknown }> };
    }>(port, {
      body: {
        category: "asr",
        enabled: true,
        kind: "local",
        local: {
          backend: "system_speech",
          endpoint: null,
          language: "zh-CN",
          timeoutMs: 8_000
        },
        name: "Windows 本机"
      },
      method: "POST",
      path: "/api/speech/connections"
    });
    expect(additional.status).toBe(200);
    const localConnections = additional.data.asr.connections.filter(
      (connection) => connection.kind === "local"
    );
    expect(localConnections).toHaveLength(2);
    expect(
      localConnections.find((connection) => connection.id === local!.id)
    ).toMatchObject({
      local: {
        backend: "whisper_http",
        endpoint: fixture.endpoint,
        language: "zh",
        timeoutMs: 5_000
      }
    });
    expect(
      localConnections.find((connection) => connection.name === "Windows 本机")
    ).toMatchObject({
      local: {
        backend: "system_speech",
        endpoint: null,
        language: "zh-CN",
        timeoutMs: 8_000
      }
    });

    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    const round = await showCurrentPrompt(
      port,
      await startRound(port, interview.id)
    );
    const draft = await uploadDraft(port, round);
    const transcribed = await transcribeDraft(port, draft.id);
    expect(
      transcribed.status,
      transcribed.body.toString("utf8")
    ).toBe(200);
    expect(
      JSON.parse(transcribed.body.toString("utf8")) as VoiceDraft
    ).toMatchObject({
      status: "ready",
      transcript: "这是本机连接返回的合成回答。",
      transcriptionProvider: "本机 whisper"
    });
    expect(fixture.requests).toHaveLength(1);
    expect(fixture.requests[0]!.body).toContain('name="language"');
    expect(fixture.requests[0]!.body).toContain("zh");
  });
  it("persists an uploaded draft and replays the same upload request", async () => {
    const dataDir = await createWorkspace();
    const first = await startWorkspace(dataDir);
    const firstPort = Number(new URL(first.origin).port);
    const resume = await createResume(firstPort);
    const interview = await createInterview(firstPort, resume.id);
    const round = await showCurrentPrompt(
      firstPort,
      await startRound(firstPort, interview.id)
    );
    const requestId = nextRequestId("voice-upload-replay");
    const bytes = syntheticWav();
    const firstUpload = await uploadRecording(firstPort, round, {
      bytes,
      requestId
    });
    expect(firstUpload.status).toBe(201);
    const firstDraft = JSON.parse(
      firstUpload.body.toString("utf8")
    ) as VoiceDraft;
    expect(firstDraft).toMatchObject({
      audioAvailable: true,
      contentType: "audio/wav",
      promptId: round.currentPrompt!.id,
      revision: 1,
      roundId: round.id,
      status: "uploaded",
      transcript: ""
    });
    expect(firstDraft.audioBytes).toBe(bytes.length);
    expect(firstDraft.expiresAt - firstDraft.createdAt).toBe(
      24 * 60 * 60 * 1_000
    );

    const replay = await uploadRecording(firstPort, round, {
      bytes,
      requestId
    });
    expect(replay.status).toBe(200);
    expect(
      (JSON.parse(replay.body.toString("utf8")) as VoiceDraft).id
    ).toBe(firstDraft.id);

    const conflict = await uploadRecording(firstPort, round, {
      bytes: syntheticWav(500),
      requestId
    });
    expect(conflict.status).toBe(409);

    await stopWorkspace(first);
    const second = await startWorkspace(dataDir);
    const secondPort = Number(new URL(second.origin).port);
    const recovered = await readDraft(secondPort, firstDraft.id);
    expect(recovered.id).toBe(firstDraft.id);
    expect(recovered.transcript).toBe("");
    expect(recovered.audioAvailable).toBe(true);
  });

  it("keeps the same audio after a timeout and retries transcription", async () => {
    const fixture = await startWhisperFixture(async (callIndex) => {
      if (callIndex === 0) {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      return {
        status: 200,
        text: callIndex === 0 ? "不会送达" : "重试后的合成回答。"
      };
    });
    const server = await startWorkspace(await createWorkspace());
    const port = Number(new URL(server.origin).port);
    await configureWhisper(port, fixture.endpoint, 80);
    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    const round = await showCurrentPrompt(
      port,
      await startRound(port, interview.id)
    );
    const draft = await uploadDraft(port, round);

    const timedOut = await transcribeDraft(port, draft.id);
    expect(timedOut.status).toBe(504);
    const failed = await readDraft(port, draft.id);
    expect(failed).toMatchObject({
      audioAvailable: true,
      lastError: expect.stringContaining("timeout"),
      status: "failed"
    });

    const retried = await transcribeDraft(port, draft.id);
    expect(retried.status).toBe(200);
    const ready = JSON.parse(retried.body.toString("utf8")) as VoiceDraft;
    expect(ready).toMatchObject({
      audioAvailable: true,
      status: "ready",
      transcript: "重试后的合成回答。"
    });
    expect(fixture.requests).toHaveLength(2);
    expect(fixture.requests[1]!.contentType).toContain("multipart/form-data");
    expect(fixture.requests[1]!.body).toContain('name="response_format"');
    expect(fixture.requests[1]!.body).toContain("json");
    expect(fixture.requests[1]!.body).toContain('name="temperature"');
    expect(fixture.requests[1]!.body).toContain("0");
    expect(fixture.requests[1]!.body).toContain('name="language"');
    expect(fixture.requests[1]!.body).toContain("zh");
    expect(fixture.requests[1]!.body).toContain('filename="recording.wav"');
    expect(fixture.requests[1]!.body).toContain("RIFF");
  });

  it("rejects an already-aborted loopback transcription without sending it", async () => {
    const fixture = await startWhisperFixture(async () => ({
      status: 200,
      text: "不应发送的合成回答。"
    }));
    const controller = new AbortController();
    controller.abort();
    await expect(
      transcribeWithWhisperHttp({
        bytes: syntheticWav(),
        contentType: "audio/wav",
        endpoint: fixture.endpoint,
        language: "zh",
        signal: controller.signal,
        timeoutMs: 1_000
      })
    ).rejects.toThrow();
    expect(fixture.requests).toHaveLength(0);
  });

  it("converts a real WebM recording to WAV before calling whisper.cpp", async () => {
    const fixture = await startWhisperFixture(async () => ({
      status: 200,
      text: "真实容器转换后的合成回答。"
    }));
    const server = await startWorkspace(await createWorkspace());
    const port = Number(new URL(server.origin).port);
    await configureWhisper(port, fixture.endpoint);
    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    const round = await showCurrentPrompt(
      port,
      await startRound(port, interview.id)
    );
    const uploaded = await uploadDraft(port, round, {
      bytes: await syntheticWebm(),
      contentType: "audio/webm"
    });

    const response = await transcribeDraft(port, uploaded.id);
    expect(response.status).toBe(200);
    expect(fixture.requests).toHaveLength(1);
    expect(fixture.requests[0]!.body).toContain('filename="recording.wav"');
    expect(fixture.requests[0]!.body).toContain("RIFF");
    expect(fixture.requests[0]!.body).toContain("WAVE");
  });

  it("prevents stale ASR results from overwriting manual edits and deduplicates one draft", async () => {
    let releaseResults: (() => void) | undefined;
    const resultGate = new Promise<void>((resolve) => {
      releaseResults = resolve;
    });
    const fixture = await startWhisperFixture(async (callIndex) => {
      await resultGate;
      if (callIndex === 0) {
        return { status: 200, text: "迟到的成功结果不应覆盖。" };
      }
      return { status: 500, text: "迟到的失败结果也不应覆盖。" };
    });
    const server = await startWorkspace(await createWorkspace());
    const port = Number(new URL(server.origin).port);
    await configureWhisper(port, fixture.endpoint, 5_000);
    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    const round = await showCurrentPrompt(
      port,
      await startRound(port, interview.id)
    );
    const first = await uploadDraft(port, round);
    const second = await uploadDraft(port, round);

    const firstPrimary = transcribeDraft(port, first.id);
    const firstDuplicate = transcribeDraft(port, first.id);
    const secondRequest = transcribeDraft(port, second.id);
    await waitFor(() => fixture.requests.length === 2);

    const activeFirst = await readDraft(port, first.id);
    const activeSecond = await readDraft(port, second.id);
    expect(activeFirst.status).toBe("transcribing");
    expect(activeSecond.status).toBe("transcribing");
    const editedFirst = await saveTranscript(
      port,
      activeFirst,
      "第一段人工校对后的最终文字。"
    );
    const editedSecond = await saveTranscript(
      port,
      activeSecond,
      "第二段人工校对后的最终文字。"
    );
    expect(editedFirst.status).toBe(200);
    expect(editedSecond.status).toBe(200);

    releaseResults?.();
    const [primaryResponse, duplicateResponse, secondResponse] =
      await Promise.all([
        firstPrimary,
        firstDuplicate,
        secondRequest
      ]);
    expect(primaryResponse.status).toBe(409);
    expect(duplicateResponse.status).toBe(409);
    expect(secondResponse.status).toBe(409);

    expect(await readDraft(port, first.id)).toMatchObject({
      audioAvailable: true,
      lastError: null,
      status: "ready",
      transcript: "第一段人工校对后的最终文字。"
    });
    expect(await readDraft(port, second.id)).toMatchObject({
      audioAvailable: true,
      lastError: null,
      status: "ready",
      transcript: "第二段人工校对后的最终文字。"
    });
    expect(fixture.requests).toHaveLength(2);
  });

  it("rejects redirects and streamed ASR responses above the response cap", async () => {
    const fixture = await startWhisperFixture(async (callIndex) => {
      if (callIndex === 0) {
        return {
          status: 302,
          headers: { Location: "/redirected" }
        };
      }
      return {
        status: 200,
        body: "x".repeat(1024 * 1024 + 1)
      };
    });
    const server = await startWorkspace(await createWorkspace());
    const port = Number(new URL(server.origin).port);
    await configureWhisper(port, fixture.endpoint, 5_000);
    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    const round = await showCurrentPrompt(
      port,
      await startRound(port, interview.id)
    );
    const draft = await uploadDraft(port, round);

    const redirected = await transcribeDraft(port, draft.id);
    expect(redirected.status).toBe(502);
    expect(fixture.requests).toHaveLength(1);
    const afterRedirect = await readDraft(port, draft.id);
    expect(afterRedirect).toMatchObject({
      audioAvailable: true,
      status: "failed"
    });

    const oversized = await transcribeDraft(port, draft.id);
    expect(oversized.status).toBe(502);
    expect(fixture.requests).toHaveLength(2);
    expect(await readDraft(port, draft.id)).toMatchObject({
      audioAvailable: true,
      status: "failed"
    });
  });

  it("recovers an interrupted transcription after restart and retries the same audio", async () => {
    const fixture = await startWhisperFixture(async () => ({
      status: 200,
      text: "重启后重试成功的合成回答。"
    }));
    const dataDir = await createWorkspace();
    const first = await startWorkspace(dataDir);
    const firstPort = Number(new URL(first.origin).port);
    await configureWhisper(firstPort, fixture.endpoint);
    const resume = await createResume(firstPort);
    const interview = await createInterview(firstPort, resume.id);
    const round = await showCurrentPrompt(
      firstPort,
      await startRound(firstPort, interview.id)
    );
    const draft = await uploadDraft(firstPort, round);
    await stopWorkspace(first);

    const database = new DatabaseSync(join(dataDir, "interviewall.sqlite"));
    database
      .prepare(`
        UPDATE voice_drafts
        SET
          status = 'transcribing',
          revision = revision + 1,
          transcription_token = 'interrupted-job',
          transcription_claimed_at = ?
        WHERE id = ?
      `)
      .run(Date.now(), draft.id);
    database.close();

    const second = await startWorkspace(dataDir);
    const secondPort = Number(new URL(second.origin).port);
    const recovered = await readDraft(secondPort, draft.id);
    expect(recovered).toMatchObject({
      audioAvailable: true,
      status: "failed"
    });
    expect(recovered.lastError).toContain("interrupted");

    const retried = await transcribeDraft(secondPort, draft.id);
    expect(retried.status).toBe(200);
    expect(
      (JSON.parse(retried.body.toString("utf8")) as VoiceDraft).transcript
    ).toBe("重启后重试成功的合成回答。");
  });

  it("allows an empty transcript to be edited, recovered, and submitted once", async () => {
    const fixture = await startWhisperFixture(async () => ({
      status: 200,
      text: ""
    }));
    const dataDir = await createWorkspace();
    const first = await startWorkspace(dataDir);
    const firstPort = Number(new URL(first.origin).port);
    await configureWhisper(firstPort, fixture.endpoint);
    const resume = await createResume(firstPort);
    const interview = await createInterview(firstPort, resume.id);
    const round = await showCurrentPrompt(
      firstPort,
      await startRound(firstPort, interview.id)
    );
    const uploaded = await uploadDraft(firstPort, round);
    const transcribed = await transcribeDraft(firstPort, uploaded.id);
    expect(transcribed.status).toBe(200);
    const empty = JSON.parse(
      transcribed.body.toString("utf8")
    ) as VoiceDraft;
    expect(empty.transcript).toBe("");

    const editedResponse = await saveTranscript(
      firstPort,
      empty,
      "手工修订后的合成语音回答。"
    );
    expect(editedResponse.status).toBe(200);
    const edited = JSON.parse(
      editedResponse.body.toString("utf8")
    ) as VoiceDraft;
    expect(edited).toMatchObject({
      revision: empty.revision + 1,
      status: "ready",
      transcript: "手工修订后的合成语音回答。"
    });

    const stale = await saveTranscript(
      firstPort,
      empty,
      "过期修订不应覆盖。"
    );
    expect(stale.status).toBe(409);

    await stopWorkspace(first);
    const second = await startWorkspace(dataDir);
    const secondPort = Number(new URL(second.origin).port);
    const recovered = await readDraft(secondPort, edited.id);
    expect(recovered.transcript).toBe("手工修订后的合成语音回答。");

    const answerRequestId = nextRequestId("voice-answer-replay");
    const answered = await answerVoice(secondPort, round, recovered, {
      requestId: answerRequestId
    });
    expect(answered.status).toBe(200);
    const detail = JSON.parse(answered.body.toString("utf8")) as RoundDetail;
    expect(detail.answers[0]).toMatchObject({
      inputMode: "voice",
      text: "手工修订后的合成语音回答。"
    });
    expect(detail.answers[0]!.timing).toMatchObject({
      mode: "voice",
      recordedMs: recovered.recordingDurationMs
    });

    const submittedDraft = await readDraft(secondPort, recovered.id);
    expect(submittedDraft.audioAvailable).toBe(false);
    expect(submittedDraft.status).toBe("submitted");

    const replay = await answerVoice(secondPort, round, recovered, {
      requestId: answerRequestId
    });
    expect(replay.status).toBe(200);
    expect(
      (JSON.parse(replay.body.toString("utf8")) as RoundDetail).answers
    ).toHaveLength(1);
    const duplicate = await answerVoice(secondPort, round, recovered);
    expect(duplicate.status).toBe(409);
  });

  it("stores and submits the canonical transcript without normalizing it", async () => {
    const fixture = await startWhisperFixture(async () => ({
      status: 200,
      text: "转写草稿。"
    }));
    const server = await startWorkspace(await createWorkspace());
    const port = Number(new URL(server.origin).port);
    await configureWhisper(port, fixture.endpoint);
    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    const round = await showCurrentPrompt(
      port,
      await startRound(port, interview.id)
    );
    const uploaded = await uploadDraft(port, round);
    const transcribedResponse = await transcribeDraft(port, uploaded.id);
    expect(transcribedResponse.status).toBe(200);
    const transcribed = JSON.parse(
      transcribedResponse.body.toString("utf8")
    ) as VoiceDraft;
    const canonical = "  精确保留首尾空白\n";

    const savedResponse = await saveTranscript(
      port,
      transcribed,
      canonical
    );
    expect(savedResponse.status).toBe(200);
    const saved = JSON.parse(
      savedResponse.body.toString("utf8")
    ) as VoiceDraft;
    expect(saved.transcript).toBe(canonical);

    const answered = await answerVoice(port, round, saved);
    expect(answered.status).toBe(200);
    expect(
      (JSON.parse(answered.body.toString("utf8")) as RoundDetail).answers[0]
        ?.text
    ).toBe(canonical);
  });

  it("extends expiry from meaningful activity and preserves editable text", async () => {
    const clock = { value: 1_000_000 };
    const fixture = await startWhisperFixture(async () => ({
      status: 200,
      text: "24 小时后仍保留的合成文字。"
    }));
    const server = await startWorkspace(await createWorkspace(), {
      now: () => clock.value
    });
    const port = Number(new URL(server.origin).port);
    await configureWhisper(port, fixture.endpoint);
    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    const round = await showCurrentPrompt(
      port,
      await startRound(port, interview.id)
    );
    const uploaded = await uploadDraft(port, round);
    const transcribedResponse = await transcribeDraft(port, uploaded.id);
    expect(transcribedResponse.status).toBe(200);
    const transcribed = JSON.parse(
      transcribedResponse.body.toString("utf8")
    ) as VoiceDraft;

    clock.value = transcribed.expiresAt - 1_000;
    const editedResponse = await saveTranscript(
      port,
      transcribed,
      "最近活动后仍保留的合成文字。"
    );
    expect(editedResponse.status).toBe(200);
    const edited = JSON.parse(
      editedResponse.body.toString("utf8")
    ) as VoiceDraft;
    expect(edited.expiresAt).toBe(clock.value + AUDIO_DRAFT_TTL_MS);

    clock.value = edited.expiresAt - 1_000;
    expect(await readDraft(port, uploaded.id)).toMatchObject({
      audioAvailable: true,
      status: "ready",
      transcript: "最近活动后仍保留的合成文字。"
    });

    clock.value = edited.expiresAt;
    const expired = await readDraft(port, uploaded.id);
    expect(expired).toMatchObject({
      audioAvailable: false,
      status: "expired",
      transcript: "最近活动后仍保留的合成文字。"
    });
    const retry = await transcribeDraft(port, uploaded.id);
    expect(retry.status).toBe(410);

    const expiredEdit = await saveTranscript(
      port,
      expired,
      "音频过期后仍可修改的合成文字。"
    );
    expect(expiredEdit.status).toBe(200);
    expect(
      (JSON.parse(expiredEdit.body.toString("utf8")) as VoiceDraft)
        .transcript
    ).toBe("音频过期后仍可修改的合成文字。");
  });

  it("runs an unref-safe idle sweep that removes expired audio", async () => {
    const clock = { value: 2_000_000 };
    const dataDir = await createWorkspace();
    const server = await startWorkspace(dataDir, {
      now: () => clock.value,
      voiceSweepIntervalMs: 10
    });
    const port = Number(new URL(server.origin).port);
    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    const round = await showCurrentPrompt(
      port,
      await startRound(port, interview.id)
    );
    const uploaded = await uploadDraft(port, round);
    const database = new DatabaseSync(join(dataDir, "interviewall.sqlite"));
    const row = database
      .prepare("SELECT audio_file_name FROM voice_drafts WHERE id = ?")
      .get(uploaded.id) as { audio_file_name: string };
    database.close();
    const audioPath = join(dataDir, "voice-audio", row.audio_file_name);
    expect(existsSync(audioPath)).toBe(true);

    clock.value = uploaded.expiresAt;
    await waitFor(() => !existsSync(audioPath));
    expect(await readDraft(port, uploaded.id)).toMatchObject({
      audioAvailable: false,
      status: "expired"
    });
  });

  it("sweeps only aged unreferenced service audio while preserving active files", async () => {
    const clock = { value: Date.now() };
    const dataDir = await createWorkspace();
    const server = await startWorkspace(dataDir, {
      now: () => clock.value,
      voiceSweepIntervalMs: 10
    });
    const port = Number(new URL(server.origin).port);
    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    const round = await showCurrentPrompt(
      port,
      await startRound(port, interview.id)
    );
    const referenced = await uploadDraft(port, round);
    const database = new DatabaseSync(join(dataDir, "interviewall.sqlite"));
    const referencedRow = database
      .prepare("SELECT audio_file_name FROM voice_drafts WHERE id = ?")
      .get(referenced.id) as { audio_file_name: string };
    database
      .prepare(`
        UPDATE voice_drafts
        SET status = 'failed', last_error = 'retry the same recording'
        WHERE id = ?
      `)
      .run(referenced.id);
    database.close();

    const audioDirectory = join(dataDir, "voice-audio");
    const agedOrphan = join(
      audioDirectory,
      "voice_00000000-0000-4000-8000-000000000001.wav"
    );
    const recentOrphan = join(
      audioDirectory,
      "voice_00000000-0000-4000-8000-000000000002.wav"
    );
    const nonServiceFile = join(audioDirectory, "manual-note.wav");
    await writeFile(agedOrphan, syntheticWav());
    await writeFile(recentOrphan, syntheticWav());
    await writeFile(nonServiceFile, syntheticWav());
    const agedAt = new Date(
      clock.value - AUDIO_DRAFT_TTL_MS - 20 * 60 * 1_000
    );
    await utimes(agedOrphan, agedAt, agedAt);
    await utimes(nonServiceFile, agedAt, agedAt);

    await waitFor(() => !existsSync(agedOrphan));
    expect(existsSync(recentOrphan)).toBe(true);
    expect(existsSync(nonServiceFile)).toBe(true);
    expect(
      existsSync(join(audioDirectory, referencedRow.audio_file_name))
    ).toBe(true);
    expect((await readDraft(port, referenced.id)).status).toBe("failed");
  });

  it("keeps idle audio cleanup bound to the startup workspace after junction retargeting", async () => {
    const clock = { value: Date.now() };
    const original = await createWorkspace();
    const outside = await createWorkspace();
    const alias = join(await createWorkspace(), "workspace");
    await symlink(original, alias, "junction");
    const fileName = "voice_00000000-0000-4000-8000-000000000003.wav";
    const ownedAudio = join(original, "voice-audio", fileName);
    const outsideAudio = join(outside, "voice-audio", fileName);
    const recordedAt = new Date(clock.value);
    for (const directory of [original, outside]) {
      const audioDirectory = join(directory, "voice-audio");
      const audioPath = join(audioDirectory, fileName);
      await mkdir(audioDirectory);
      await writeFile(audioPath, syntheticWav());
      await utimes(audioPath, recordedAt, recordedAt);
    }
    await startWorkspace(alias, {
      now: () => clock.value,
      voiceSweepIntervalMs: 10
    });
    expect(existsSync(ownedAudio)).toBe(true);
    await rmdir(alias);
    await symlink(outside, alias, "junction");
    clock.value += AUDIO_DRAFT_TTL_MS + 20 * 60 * 1_000;

    await waitFor(() => !existsSync(ownedAudio) || !existsSync(outsideAudio));
    expect(existsSync(outsideAudio)).toBe(true);
    expect(existsSync(ownedAudio)).toBe(false);
  });

  it("does not sweep a voice-audio directory redirected outside the workspace", async () => {
    const dataDir = await createWorkspace();
    const outside = await createWorkspace();
    await symlink(outside, join(dataDir, "voice-audio"), "junction");
    const redirectedOrphan = join(
      outside,
      "voice_00000000-0000-4000-8000-000000000003.wav"
    );
    await writeFile(redirectedOrphan, syntheticWav());
    const agedAt = new Date(Date.now() - AUDIO_DRAFT_TTL_MS - 20 * 60 * 1_000);
    await utimes(redirectedOrphan, agedAt, agedAt);
    await startWorkspace(dataDir, {
      now: () => Date.now(),
      voiceSweepIntervalMs: 10
    });

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(existsSync(redirectedOrphan)).toBe(true);
  });

  it("preserves outside audio during expiry and retries deletion after restoring the audio directory", async () => {
    const clock = { value: Date.now() };
    const dataDir = await createWorkspace();
    const server = await startWorkspace(dataDir, { now: () => clock.value });
    const port = Number(new URL(server.origin).port);
    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    const round = await showCurrentPrompt(port, await startRound(port, interview.id));
    const uploaded = await uploadDraft(port, round);
    const audioDirectory = join(dataDir, "voice-audio");
    const savedDirectory = join(dataDir, "saved-voice-audio");
    const outside = await createWorkspace();
    const [fileName] = await readdir(audioDirectory);
    const outsideAudio = join(outside, fileName!);
    await writeFile(outsideAudio, syntheticWav());
    await rename(audioDirectory, savedDirectory);
    await symlink(outside, audioDirectory, "junction");

    clock.value = uploaded.expiresAt;
    expect((await readDraft(port, uploaded.id)).status).toBe("expired");
    expect(existsSync(outsideAudio)).toBe(true);
    await rmdir(audioDirectory);
    await rename(savedDirectory, audioDirectory);

    await readDraft(port, uploaded.id);
    expect(existsSync(join(audioDirectory, fileName!))).toBe(false);
    expect(existsSync(outsideAudio)).toBe(true);
  });

  it("stops orphan deletion when the audio directory becomes a junction mid-sweep", async () => {
    const workspace = await resolveWorkspaceIdentity(await createWorkspace());
    const outside = await createWorkspace();
    const audioDirectory = join(workspace.physicalPath, "voice-audio");
    const savedDirectory = join(workspace.physicalPath, "saved-voice-audio");
    const now = Date.now();
    const agedAt = new Date(now - AUDIO_DRAFT_TTL_MS - 20 * 60 * 1_000);
    const fileNames = ["voice_orphan-one.wav", "voice_orphan-two.wav"];
    await mkdir(audioDirectory);
    for (const directory of [audioDirectory, outside]) {
      for (const fileName of fileNames) {
        const path = join(directory, fileName);
        await writeFile(path, syntheticWav());
        await utimes(path, agedAt, agedAt);
      }
    }
    const database = await openLocalDatabase({ workspace });
    const settings = createVoiceSettingsStore(database, { ownerId: "local-owner" });
    let retargeted = false;
    const drafts = createVoiceDraftStore(database, {
      dataDir: workspace.physicalPath,
      now: () => now,
      ownerId: "local-owner",
      removeOrphanAudioFile: async (path) => {
        await rm(path);
        if (!retargeted) {
          await rename(audioDirectory, savedDirectory);
          await symlink(outside, audioDirectory, "junction");
          retargeted = true;
        }
      },
      settings,
      sweepIntervalMs: 0
    });
    try {
      await drafts.start();
    } finally {
      await drafts.close();
      database.close();
    }
    expect(retargeted).toBe(true);
    expect((await readdir(savedDirectory)).length).toBe(1);
    expect((await readdir(outside)).sort()).toEqual(fileNames);
  });

  it("continues orphan cleanup after one file cannot be removed", async () => {
    const dataDir = await createWorkspace();
    const workspace = await resolveWorkspaceIdentity(dataDir);
    const database = await openLocalDatabase({ workspace });
    const settings = createVoiceSettingsStore(database, {
      ownerId: "local-owner"
    });
    const audioDirectory = join(workspace.physicalPath, "voice-audio");
    await mkdir(audioDirectory, { recursive: true });
    const locked = join(
      audioDirectory,
      "voice_00000000-0000-4000-8000-000000000004.wav"
    );
    const removable = join(
      audioDirectory,
      "voice_00000000-0000-4000-8000-000000000005.wav"
    );
    await writeFile(locked, syntheticWav());
    await writeFile(removable, syntheticWav());
    const agedAt = new Date(Date.now() - AUDIO_DRAFT_TTL_MS - 20 * 60 * 1_000);
    await utimes(locked, agedAt, agedAt);
    await utimes(removable, agedAt, agedAt);
    const drafts = createVoiceDraftStore(database, {
      dataDir: workspace.physicalPath,
      ownerId: "local-owner",
      removeOrphanAudioFile: async (path) => {
        if (path === locked) {
          throw Object.assign(new Error("synthetic lock"), {
            code: "EBUSY"
          });
        }
        await rm(path);
      },
      settings,
      sweepIntervalMs: 0
    });
    try {
      await drafts.start();
    } finally {
      await drafts.close();
      database.close();
    }
    expect(existsSync(locked)).toBe(true);
    expect(existsSync(removable)).toBe(false);
  });

  it("stores pause, wait, recording, upload, ASR, calibration, and confirmation separately", async () => {
    const clock = { value: 1_000 };
    const fixture = await startWhisperFixture(async () => {
      clock.value += 2_000;
      return {
        status: 200,
        text: "带独立计时的合成回答。"
      };
    });
    const server = await startWorkspace(await createWorkspace(), {
      now: () => clock.value
    });
    const port = Number(new URL(server.origin).port);
    await configureWhisper(port, fixture.endpoint);
    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    let round = await startRound(port, interview.id);

    clock.value = 1_100;
    round = await showCurrentPrompt(port, round);
    expect(round.currentPrompt?.shownAt).toBe(1_100);

    clock.value = 1_300;
    const paused = await callJson<RoundDetail>(port, {
      body: { requestId: nextRequestId("voice-pause") },
      method: "POST",
      path: `/api/rounds/${round.id}/pause`
    });
    expect(paused.status).toBe(200);
    clock.value = 1_800;
    const resumed = await callJson<RoundDetail>(port, {
      body: { requestId: nextRequestId("voice-resume") },
      method: "POST",
      path: `/api/rounds/${round.id}/resume`
    });
    expect(resumed.status).toBe(200);
    round = resumed.data;

    clock.value = 3_000;
    const firstDraft = await uploadDraft(port, round, {
      recordingDurationMs: 1_200,
      recordingStartedAt: 3_000,
      recordingStoppedAt: 4_200,
      uploadStartedAt: 4_200
    });
    clock.value = 6_000;
    const secondDraft = await uploadDraft(port, round, {
      recordingDurationMs: 3_000,
      recordingStartedAt: 3_000,
      recordingStoppedAt: 6_000,
      uploadStartedAt: 6_000
    });
    const transcribedResponse = await transcribeDraft(port, secondDraft.id);
    expect(transcribedResponse.status).toBe(200);
    const transcribed = JSON.parse(
      transcribedResponse.body.toString("utf8")
    ) as VoiceDraft;

    clock.value = 10_000;
    const calibratedResponse = await saveTranscript(
      port,
      transcribed,
      "选中第二段录音后的合成回答。"
    );
    expect(calibratedResponse.status).toBe(200);
    const calibrated = JSON.parse(
      calibratedResponse.body.toString("utf8")
    ) as VoiceDraft;

    clock.value = 11_000;
    const whitespaceMismatch = await answerVoice(port, round, calibrated, {
      text: ` ${calibrated.transcript} `
    });
    expect(whitespaceMismatch.status).toBe(409);
    const answered = await answerVoice(port, round, calibrated);
    expect(answered.status).toBe(200);
    const detail = JSON.parse(answered.body.toString("utf8")) as RoundDetail;
    expect(detail.answers[0]).toMatchObject({
      elapsedMs: 4_400,
      text: "选中第二段录音后的合成回答。"
    });
    expect(detail.answers[0]!.timing).toEqual({
      calibrationMs: 2_000,
      confirmationMs: 1_000,
      mode: "voice",
      pausedMs: 500,
      recordedMs: 3_000,
      recordingStartWaitMs: 1_400,
      totalMs: 9_400,
      transcriptionMs: 2_000,
      uploadMs: 0
    });
    expect(detail.answers[0]!.voiceDraftId).toBe(secondDraft.id);
    const comparison = await callJson<RoundComparison>(port, {
      path: `/api/interviews/${interview.id}/comparison`
    });
    expect(comparison.status).toBe(200);
    expect(
      comparison.data.formalRounds[0]!.inputTimings.find(
        (timing) => timing.inputMode === "voice"
      )
    ).toMatchObject({
      answerCount: 1,
      averageMs: 4_400,
      elapsedMs: 4_400,
      voiceTiming: {
        calibrationMs: 2_000,
        confirmationMs: 1_000,
        recordedMs: 3_000,
        recordingStartWaitMs: 1_400,
        transcriptionMs: 2_000,
        uploadMs: 0
      }
    });
    const submitted = await readDraft(port, secondDraft.id);
    expect(submitted).toMatchObject({
      status: "submitted",
      transcript: "选中第二段录音后的合成回答。",
      timings: {
        confirmationMs: 1_000
      }
    });
    const unselected = await readDraft(port, firstDraft.id);
    expect(unselected.audioAvailable).toBe(false);
  });

  it("derives historical voice answer read time from stored speech phases", async () => {
    const dataDir = await createWorkspace();
    const first = await startWorkspace(dataDir);
    const firstPort = Number(new URL(first.origin).port);
    const resume = await createResume(firstPort);
    const interview = await createInterview(firstPort, resume.id);
    const round = await showCurrentPrompt(
      firstPort,
      await startRound(firstPort, interview.id)
    );
    const prompt = round.currentPrompt!;
    const submittedAt = (prompt.shownAt ?? Date.now()) + 15_000;
    await stopWorkspace(first);

    const database = new DatabaseSync(join(dataDir, "interviewall.sqlite"));
    database
      .prepare(`
        INSERT INTO round_answers (
          id,
          owner_id,
          round_id,
          prompt_id,
          topic_id,
          text,
          input_mode,
          voice_draft_id,
          shown_at,
          submitted_at,
          elapsed_ms,
          timing_json,
          created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, 'voice', NULL, ?, ?, ?, ?, ?)
      `)
      .run(
        "answer_historical_voice_time",
        "local-owner",
        round.id,
        prompt.id,
        prompt.topicId,
        "历史语音计时仍应保留原文。",
        prompt.shownAt,
        submittedAt,
        15_000,
        JSON.stringify({
          mode: "voice",
          recordingStartWaitMs: 4_000,
          recordedMs: 6_000,
          uploadMs: 1_000,
          transcriptionMs: 2_000,
          calibrationMs: 3_000,
          confirmationMs: 1_000,
          pausedMs: 0,
          totalMs: 15_000
        }),
        submittedAt
      );
    database
      .prepare(`
        UPDATE round_prompts
        SET
          status = 'answered',
          submitted_at = ?,
          elapsed_ms = ?
        WHERE id = ?
      `)
      .run(submittedAt, 15_000, prompt.id);
    database
      .prepare(`
        UPDATE interview_rounds
        SET
          status = 'ended',
          current_prompt_id = NULL,
          ended_at = ?,
          updated_at = ?
        WHERE id = ?
      `)
      .run(submittedAt, submittedAt, round.id);
    const storedReport = {
      questions: [
        {
          evidence: [
            {
              answerId: "answer_historical_voice_time",
              end: 8,
              quote: "历史语音计时仍应保留",
              start: 0
            }
          ],
          prompts: [
            {
              answerId: "answer_historical_voice_time",
              answerText: "历史语音计时仍应保留原文。",
              elapsedMs: 15_000,
              id: prompt.id,
              kind: prompt.kind,
              shownAt: prompt.shownAt,
              status: "answered",
              submittedAt,
              text: prompt.text
            }
          ],
          score: 4
        }
      ],
      rubricVersion: 1,
      summary: {
        averageScore: 4
      }
    };
    database
      .prepare(`
        INSERT INTO round_reports (
          round_id,
          owner_id,
          status,
          request_id,
          conversation_id,
          assessment_connection_id,
          assessment_model,
          token,
          owner_instance_id,
          lease_expires_at,
          attempt,
          last_error,
          report_json,
          created_at,
          updated_at
        )
        VALUES (
          ?, ?, 'ready', 'historical-report-request',
          'historical-report-conversation', 'voice-synthetic',
          'voice-model', NULL, NULL, NULL, 1, NULL, ?, ?, ?
        )
      `)
      .run(round.id, "local-owner", JSON.stringify(storedReport), submittedAt, submittedAt);
    database.close();

    const restarted = await startWorkspace(dataDir);
    const restartedPort = Number(new URL(restarted.origin).port);
    const restored = await callJson<RoundDetail>(restartedPort, {
      path: `/api/rounds/${round.id}`
    });
    expect(restored.status).toBe(200);
    expect(restored.data.answers[0]).toMatchObject({
      elapsedMs: 10_000,
      text: "历史语音计时仍应保留原文。",
      timing: {
        mode: "voice",
        recordingStartWaitMs: 4_000,
        recordedMs: 6_000,
        uploadMs: 1_000,
        transcriptionMs: 2_000,
        calibrationMs: 3_000,
        confirmationMs: 1_000
      }
    });
    const savedReport = await callJson<{
      report: {
        questions: Array<{
          evidence: unknown[];
          prompts: Array<{ elapsedMs: number | null }>;
          score: number | null;
        }>;
      };
    }>(restartedPort, {
      path: `/api/rounds/${round.id}/report`
    });
    expect(savedReport.status).toBe(200);
    expect(savedReport.data.report.questions[0]).toMatchObject({
      evidence: storedReport.questions[0]!.evidence,
      prompts: [{ elapsedMs: 10_000 }],
      score: 4
    });
  });

  it("lets the same prompt fall back to text and cleans the unsubmitted audio", async () => {
    const server = await startWorkspace(await createWorkspace());
    const port = Number(new URL(server.origin).port);
    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    const round = await showCurrentPrompt(
      port,
      await startRound(port, interview.id)
    );
    const draft = await uploadDraft(port, round);
    const answer: AnswerRequest = {
      input: { mode: "text" },
      requestId: nextRequestId("voice-text-fallback"),
      text: "切回文字后提交的合成回答。"
    };
    const response = await call(port, {
      body: JSON.stringify(answer),
      headers: {
        "Content-Type": "application/json"
      },
      method: "POST",
      path:
        `/api/rounds/${round.id}/prompts/` +
        `${round.currentPrompt!.id}/answer`
    });
    expect(response.status).toBe(200);
    const detail = JSON.parse(response.body.toString("utf8")) as RoundDetail;
    expect(detail.answers[0]).toMatchObject({
      inputMode: "text",
      text: "切回文字后提交的合成回答。"
    });
    expect((await readDraft(port, draft.id)).audioAvailable).toBe(false);
  });

  it("retains a pending deletion flag after unlink failure and retries on restart", async () => {
    const dataDir = await createWorkspace();
    const server = await startWorkspace(dataDir);
    const port = Number(new URL(server.origin).port);
    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    const round = await showCurrentPrompt(
      port,
      await startRound(port, interview.id)
    );
    const uploaded = await uploadDraft(port, round);
    const editedResponse = await saveTranscript(
      port,
      uploaded,
      "删除失败时仍保留的合成文字。"
    );
    expect(editedResponse.status).toBe(200);
    const edited = JSON.parse(
      editedResponse.body.toString("utf8")
    ) as VoiceDraft;

    const database = new DatabaseSync(join(dataDir, "interviewall.sqlite"));
    const row = database
      .prepare("SELECT audio_file_name FROM voice_drafts WHERE id = ?")
      .get(uploaded.id) as { audio_file_name: string };
    database.close();
    const audioPath = join(dataDir, "voice-audio", row.audio_file_name);
    await rm(audioPath, { force: true });
    await mkdir(audioPath);

    const answered = await answerVoice(port, round, edited);
    expect(answered.status).toBe(200);
    const afterSubmit = new DatabaseSync(
      join(dataDir, "interviewall.sqlite")
    );
    expect(
      afterSubmit
        .prepare(`
          SELECT audio_delete_pending, audio_file_name
          FROM voice_drafts
          WHERE id = ?
        `)
        .get(uploaded.id)
    ).toMatchObject({
      audio_delete_pending: 1,
      audio_file_name: row.audio_file_name
    });
    afterSubmit.close();

    await stopWorkspace(server);
    await rmdir(audioPath);
    const restarted = await startWorkspace(dataDir);
    const retriedDatabase = new DatabaseSync(
      join(dataDir, "interviewall.sqlite")
    );
    expect(
      retriedDatabase
        .prepare(`
          SELECT audio_delete_pending, audio_file_name
          FROM voice_drafts
          WHERE id = ?
        `)
        .get(uploaded.id)
    ).toMatchObject({
      audio_delete_pending: 0,
      audio_file_name: null
    });
    retriedDatabase.close();
    const retriedPort = Number(new URL(restarted.origin).port);
    expect(await readDraft(retriedPort, uploaded.id)).toMatchObject({
      status: "submitted",
      transcript: "删除失败时仍保留的合成文字。"
    });
  });

  it("migrates unavailable v10 retained audio into pending cleanup at v11", async () => {
    const dataDir = await createWorkspace();
    const server = await startWorkspace(dataDir);
    const port = Number(new URL(server.origin).port);
    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    const round = await showCurrentPrompt(
      port,
      await startRound(port, interview.id)
    );
    const uploaded = await uploadDraft(port, round);
    const editedResponse = await saveTranscript(
      port,
      uploaded,
      "迁移后必须保留的合成转写。"
    );
    expect(editedResponse.status).toBe(200);
    const edited = JSON.parse(
      editedResponse.body.toString("utf8")
    ) as VoiceDraft;
    await stopWorkspace(server);

    const database = new DatabaseSync(join(dataDir, "interviewall.sqlite"));
    const row = database
      .prepare("SELECT audio_file_name FROM voice_drafts WHERE id = ?")
      .get(uploaded.id) as { audio_file_name: string };
    database
      .prepare("DELETE FROM schema_migrations WHERE version = 12")
      .run();
    database
      .prepare(`
        UPDATE voice_drafts
        SET
          audio_available = 0,
          audio_delete_pending = 0,
          status = 'ready',
          transcript = ?
        WHERE id = ?
      `)
      .run(edited.transcript, uploaded.id);
    const appliedVersions = database
      .prepare("SELECT version FROM schema_migrations ORDER BY version")
      .all() as Array<{ version: number }>;
    expect(appliedVersions.map((item) => item.version)).toContain(11);
    database.close();

    const audioPath = join(dataDir, "voice-audio", row.audio_file_name);
    expect(existsSync(audioPath)).toBe(true);
    const restarted = await startWorkspace(dataDir);
    const restartedPort = Number(new URL(restarted.origin).port);
    expect(await readDraft(restartedPort, uploaded.id)).toMatchObject({
      audioAvailable: false,
      status: "ready",
      transcript: "迁移后必须保留的合成转写。"
    });
    expect(existsSync(audioPath)).toBe(false);

    const migrated = new DatabaseSync(join(dataDir, "interviewall.sqlite"));
    expect(
      migrated
        .prepare(`
          SELECT audio_delete_pending, audio_file_name, transcript
          FROM voice_drafts
          WHERE id = ?
        `)
        .get(uploaded.id)
    ).toMatchObject({
      audio_delete_pending: 0,
      audio_file_name: null,
      transcript: "迁移后必须保留的合成转写。"
    });
    expect(
      migrated
        .prepare("SELECT 1 AS found FROM schema_migrations WHERE version = 12")
        .get()
    ).toMatchObject({ found: 1 });
    migrated.close();
  });

  it("rechecks prompt eligibility after writing audio and removes the losing file", async () => {
    const dataDir = await createWorkspace();
    const server = await startWorkspace(dataDir);
    const port = Number(new URL(server.origin).port);
    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    const round = await showCurrentPrompt(
      port,
      await startRound(port, interview.id)
    );
    const workspace = await resolveWorkspaceIdentity(dataDir);
    const database = await openLocalDatabase({ workspace });
    const settings = createVoiceSettingsStore(database, {
      ownerId: "local-owner"
    });
    const drafts = createVoiceDraftStore(database, {
      dataDir: workspace.physicalPath,
      ownerId: "local-owner",
      settings,
      beforeUploadCommit: async () => {
        const paused = await callJson<RoundDetail>(port, {
          body: { requestId: nextRequestId("voice-race-pause") },
          method: "POST",
          path: `/api/rounds/${round.id}/pause`
        });
        expect(paused.status).toBe(200);
      }
    });
    const now = Date.now();
    try {
      await expect(
        drafts.uploadRecording({
          bytes: syntheticWav(),
          contentType: "audio/wav",
          promptId: round.currentPrompt!.id,
          recordingDurationMs: 400,
          recordingStartedAt: now - 400,
          recordingStoppedAt: now,
          requestId: nextRequestId("voice-race-upload"),
          roundId: round.id,
          uploadStartedAt: now
        })
      ).rejects.toMatchObject({
        code: "VOICE_DRAFT_NOT_CURRENT"
      });
    } finally {
      database.close();
    }
    expect(await readdir(join(dataDir, "voice-audio"))).toEqual([]);
  });

  it("rejects mismatched draft ownership and unsupported audio formats", async () => {
    const server = await startWorkspace(await createWorkspace());
    const port = Number(new URL(server.origin).port);
    const resume = await createResume(port);
    const firstInterview = await createInterview(port, resume.id, "第一轮岗位");
    const secondInterview = await createInterview(port, resume.id, "第二轮岗位");
    const firstRound = await showCurrentPrompt(
      port,
      await startRound(port, firstInterview.id)
    );
    const secondRound = await showCurrentPrompt(
      port,
      await startRound(port, secondInterview.id)
    );
    const uploaded = await uploadDraft(port, firstRound);
    const editedResponse = await saveTranscript(
      port,
      uploaded,
      "用于校验归属的合成回答。"
    );
    expect(editedResponse.status).toBe(200);
    const draft = JSON.parse(
      editedResponse.body.toString("utf8")
    ) as VoiceDraft;

    const wrongRound = await answerVoice(port, secondRound, draft);
    expect(wrongRound.status).toBe(409);

    const invalidMime = await uploadRecording(port, firstRound, {
      contentType: "text/plain"
    });
    expect(invalidMime.status).toBe(415);

    const mismatchedContainer = await uploadRecording(port, firstRound, {
      bytes: syntheticWav(),
      contentType: "audio/webm"
    });
    expect(mismatchedContainer.status).toBe(415);

    const invalidContainer = await uploadRecording(port, firstRound, {
      bytes: Buffer.alloc(128),
      contentType: "audio/wav"
    });
    expect(invalidContainer.status).toBe(415);

    const forgedWavHeader = Buffer.alloc(64);
    forgedWavHeader.write("RIFF", 0, "ascii");
    forgedWavHeader.writeUInt32LE(56, 4);
    forgedWavHeader.write("WAVE", 8, "ascii");
    const invalidWavStructure = await uploadRecording(port, firstRound, {
      bytes: forgedWavHeader,
      contentType: "audio/wav"
    });
    expect(invalidWavStructure.status).toBe(415);

    const forgedWebmHeader = Buffer.concat([
      Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
      Buffer.alloc(124)
    ]);
    const invalidWebmStructure = await uploadRecording(port, firstRound, {
      bytes: forgedWebmHeader,
      contentType: "audio/webm"
    });
    expect(invalidWebmStructure.status).toBe(415);

    const invalidDuration = await uploadRecording(port, firstRound, {
      recordingDurationMs: 0
    });
    expect(invalidDuration.status).toBe(400);

    const tooLong = await uploadRecording(port, firstRound, {
      recordingDurationMs: 10 * 60 * 1_000 + 1
    });
    expect(tooLong.status).toBe(400);

    const oversized = await uploadRecording(port, firstRound, {
      bytes: Buffer.alloc(MAX_AUDIO_BYTES + 1)
    });
    expect(oversized.status).toBe(413);
  });

  it.runIf(
    process.platform === "win32" && existsSync(WINDOWS_ASR_SAMPLE)
  )(
    "uses the permitted local Windows zh-CN recognizer on synthetic audio",
    async () => {
      const transcript = await transcribeSystemSpeechFile({
        inputPath: WINDOWS_ASR_SAMPLE,
        language: "zh-CN",
        timeoutMs: 60_000
      });
      expect(transcript.trim().length).toBeGreaterThan(0);
      expect(transcript).not.toContain("\uFFFD");
      expect(transcript).toMatch(/\p{Script=Han}/u);
    },
    70_000
  );
});

describe("safe audio removal", () => {
  async function createRemovalStore(dataDir: string) {
    const workspace = await resolveWorkspaceIdentity(dataDir);
    const database = await openLocalDatabase({ workspace });
    const settings = createVoiceSettingsStore(database, {
      ownerId: LOCAL_OWNER_ID
    });
    const store = createVoiceDraftStore(database, {
      dataDir: workspace.physicalPath,
      ownerId: LOCAL_OWNER_ID,
      settings,
      sweepIntervalMs: 0
    });
    return { database, store };
  }

  async function uploadSyntheticDraft(
    options: Parameters<typeof uploadRecording>[2] = {}
  ): Promise<{
    dataDir: string;
    draft: VoiceDraft;
    fileName: string;
    port: number;
    round: RoundDetail;
    server: LocalServer;
  }> {
    const dataDir = await createWorkspace();
    const server = await startWorkspace(dataDir);
    const port = Number(new URL(server.origin).port);
    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    const round = await showCurrentPrompt(
      port,
      await startRound(port, interview.id)
    );
    const draft = await uploadDraft(port, round, options);
    const database = new DatabaseSync(join(dataDir, "interviewall.sqlite"));
    const row = database
      .prepare("SELECT audio_file_name FROM voice_drafts WHERE id = ?")
      .get(draft.id) as { audio_file_name: string };
    database.close();
    return {
      dataDir,
      draft,
      fileName: row.audio_file_name,
      port,
      round,
      server
    };
  }

  it("returns an empty result without touching the audio directory", async () => {
    const dataDir = await createWorkspace();
    const { database, store } = await createRemovalStore(dataDir);
    try {
      await expect(store.removeAudioFiles([])).resolves.toEqual({
        removed: [],
        skipped: []
      });
    } finally {
      await store.close();
      database.close();
    }
  });

  it("removes one bound candidate and reports invalid peer candidates", async () => {
    const fixture = await uploadSyntheticDraft();
    const { database, store } = await createRemovalStore(fixture.dataDir);
    const audioDirectory = join(fixture.dataDir, "voice-audio");
    const audioPath = join(audioDirectory, fixture.fileName);
    const siblingPath = join(audioDirectory, "voice_sibling.wav");
    await writeFile(siblingPath, syntheticWav());
    const valid: AudioFileRemovalCandidate = {
      draftId: fixture.draft.id,
      fileName: fixture.fileName
    };
    try {
      const result = await store.removeAudioFiles([
        { draftId: "", fileName: "voice_missing.wav" },
        { draftId: `${fixture.draft.id}-wrong`, fileName: fixture.fileName },
        { draftId: fixture.draft.id, fileName: `${fixture.draft.id}.exe` },
        { draftId: fixture.draft.id, fileName: `${fixture.draft.id}.WAV` },
        { draftId: fixture.draft.id, fileName: "../outside.wav" },
        {
          draftId: fixture.draft.id,
          fileName: `nested/${fixture.fileName}`
        },
        {
          draftId: fixture.draft.id,
          fileName: join(audioDirectory, fixture.fileName)
        },
        valid
      ]);

      expect(result.removed).toEqual([valid]);
      expect(result.skipped).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ reason: "draft_not_found" }),
          expect.objectContaining({ reason: "binding_mismatch" }),
          expect.objectContaining({ reason: "extension_not_allowed" }),
          expect.objectContaining({ reason: "path_not_owned" })
        ])
      );
      expect(existsSync(audioPath)).toBe(false);
      expect(existsSync(siblingPath)).toBe(true);
    } finally {
      await store.close();
      database.close();
      await stopWorkspace(fixture.server);
    }
  });

  it("preserves audio referenced by a surviving draft", async () => {
    const fixture = await uploadSyntheticDraft();
    const survivor = await uploadDraft(fixture.port, fixture.round, {
      requestId: nextRequestId("voice-survivor")
    });
    const { database, store } = await createRemovalStore(fixture.dataDir);
    database.connection
      .prepare("UPDATE voice_drafts SET audio_file_name = ? WHERE id = ?")
      .run(fixture.fileName, survivor.id);
    const audioPath = join(
      fixture.dataDir,
      "voice-audio",
      fixture.fileName
    );
    const candidate = {
      draftId: fixture.draft.id,
      fileName: fixture.fileName
    };
    try {
      await expect(
        store.removeAudioFiles([candidate])
      ).resolves.toEqual({
        removed: [],
        skipped: [{ ...candidate, reason: "still_referenced" }]
      });
      expect(existsSync(audioPath)).toBe(true);
    } finally {
      await store.close();
      database.close();
      await stopWorkspace(fixture.server);
    }
  });

  it("reports missing files and unlink failures without throwing", async () => {
    const fixture = await uploadSyntheticDraft();
    const { database, store } = await createRemovalStore(fixture.dataDir);
    const audioPath = join(
      fixture.dataDir,
      "voice-audio",
      fixture.fileName
    );
    const missing = {
      draftId: "voice_missing_file",
      fileName: "voice_missing_file.wav"
    };
    const failed = {
      draftId: fixture.draft.id,
      fileName: fixture.fileName
    };
    try {
      await rm(audioPath);
      await mkdir(audioPath);
      await expect(
        store.removeAudioFiles([missing, failed])
      ).resolves.toEqual({
        removed: [],
        skipped: [
          { ...missing, reason: "file_missing" },
          { ...failed, reason: "unlink_failed" }
        ]
      });
    } finally {
      await store.close();
      database.close();
      await stopWorkspace(fixture.server);
    }
  });

  it("does not follow a replaced voice-audio junction", async () => {
    const fixture = await uploadSyntheticDraft();
    await stopWorkspace(fixture.server);
    const audioDirectory = join(fixture.dataDir, "voice-audio");
    const savedDirectory = join(fixture.dataDir, "saved-voice-audio");
    const outside = await createWorkspace();
    const outsideAudio = join(outside, fixture.fileName);
    await writeFile(outsideAudio, syntheticWav());
    await rename(audioDirectory, savedDirectory);
    await symlink(outside, audioDirectory, "junction");
    const { database, store } = await createRemovalStore(fixture.dataDir);
    const candidate = {
      draftId: fixture.draft.id,
      fileName: fixture.fileName
    };
    try {
      await expect(
        store.removeAudioFiles([candidate])
      ).resolves.toEqual({
        removed: [],
        skipped: [{ ...candidate, reason: "path_not_owned" }]
      });
      expect(existsSync(outsideAudio)).toBe(true);
    } finally {
      await store.close();
      database.close();
    }
  });

  it("returns file_missing when the bound audio directory is gone", async () => {
    const fixture = await uploadSyntheticDraft();
    const { database, store } = await createRemovalStore(fixture.dataDir);
    const audioDirectory = join(fixture.dataDir, "voice-audio");
    const candidate = {
      draftId: fixture.draft.id,
      fileName: fixture.fileName
    };
    try {
      await rm(audioDirectory, { force: true, recursive: true });
      await expect(
        store.removeAudioFiles([candidate])
      ).resolves.toEqual({
        removed: [],
        skipped: [{ ...candidate, reason: "file_missing" }]
      });
    } finally {
      await store.close();
      database.close();
      await stopWorkspace(fixture.server);
    }
  });
});
