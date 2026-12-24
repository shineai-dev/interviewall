import { CallLog } from "../apps/service/src/diagnostics.js";
import { DatabaseSync } from "node:sqlite";
import { request as httpRequest } from "node:http";
import { expect, test, vi } from "vitest";
import { MemoryCredentialVault } from "../apps/service/src/providers.js";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ServerSpeechVault } from "../apps/service/src/speech-vault.js";
import { SpeechConnections } from "../apps/service/src/speech-connections.js";
import {
  MAX_SPEECH_AUDIO_BYTES,
  validateSpeechAudio
} from "../apps/service/src/speech-audio.js";
import { CloudSpeechError } from "../apps/service/src/cloud-speech.js";
import { migrateDatabase } from "../apps/service/src/schema.js";
import { runInTransaction } from "../apps/service/src/db.js";
import { startServer } from "../apps/service/src/server.js";
import {
  PolishVoiceButton,
  polishVoiceAudioError,
  requestPolishTranscript
} from "../apps/web/src/reports/PolishVoiceButton.js";
import type {
  SaveVoiceSettingsRequest
} from "../packages/contracts/src/index.js";

interface SpeechHttpResponse {
  status: number;
  body: Buffer;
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

function speechHttpRequest(
  port: number,
  input: {
    method?: string;
    path: string;
    body?: Buffer | string;
    headers?: Record<string, string>;
  }
): Promise<SpeechHttpResponse> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: input.method ?? "GET",
        path: input.path,
        headers: input.headers
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks)
          });
        });
      }
    );
    request.once("error", reject);
    request.end(input.body);
  });
}

async function speechJson(
  port: number,
  input: {
    method?: string;
    path: string;
    body?: unknown;
  }
): Promise<{ status: number; data: any }> {
  const response = await speechHttpRequest(port, {
    ...input,
    body: input.body === undefined ? undefined : JSON.stringify(input.body),
    headers:
      input.body === undefined
        ? undefined
        : { "Content-Type": "application/json" }
  });
  return {
    status: response.status,
    data: JSON.parse(response.body.toString("utf8"))
  };
}

test("cloud speech persists independent order, hides keys and respects explicit fallback", async () => {
  const connection = new DatabaseSync(":memory:");
  migrateDatabase(connection, 1);
  const db = {
    connection,
    close: () => connection.close(),
    transaction: <T>(op: Parameters<typeof runInTransaction<T>>[1]) =>
      runInTransaction(connection, op)
  };
  connection
    .prepare(`
      UPDATE speech_connections
      SET
        local_backend = 'whisper_http',
        local_endpoint = 'http://127.0.0.1:8080/inference',
        local_language = 'zh-CN',
        local_timeout_ms = 45000
      WHERE id = 'local-default'
    `)
    .run();
  const vault = new MemoryCredentialVault();
  const transcribe = vi
    .fn()
    .mockRejectedValueOnce(new Error("private upstream message"))
    .mockRejectedValueOnce(new Error("again"))
    .mockResolvedValue("测试");
  const service = new SpeechConnections(db, vault, {
    transcribe,
    synthesize: vi.fn()
  });
  const initial = service.settings();
  const local = initial.asr.connections.find((item) => item.kind === "local");
  expect(local).toMatchObject({
    enabled: true,
    hasCredentials: false,
    id: "local-default"
  });
  await service.save({
    category: "asr",
    enabled: false,
    id: local!.id,
    kind: "local",
    name: local!.name
  });
  const first = await service.save({
    category: "asr",
    kind: "google",
    name: "我的 Google",
    enabled: true,
    credentials: { apiKey: "test-secret" }
  });
  const google = first.asr.connections.find(
    (connection) => connection.kind === "google"
  )!.id;
  const state = await service.save({
    category: "asr",
    kind: "groq",
    name: "备用",
    enabled: true,
    credentials: { apiKey: "sample" }
  });
  expect(JSON.stringify(state)).not.toContain("test-secret");
  const ids = state.asr.connections.map((item) => item.id);
  const signal = new AbortController().signal;
  await expect(
    service.transcribe(Buffer.from("test"), "audio/wav", signal)
  ).rejects.toThrow("我的 Google");
  expect(transcribe).toHaveBeenCalledTimes(1);
  service.order({ category: "asr", ids, fallback: true });
  expect(
    await service.transcribe(Buffer.from("test"), "audio/wav", signal)
  ).toEqual({ value: "测试", provider: "备用" });
  expect(transcribe).toHaveBeenCalledTimes(3);
  const entries = new CallLog(connection).list();
  expect(entries[0]).toMatchObject({attempt:2, status:"success",provider:"groq"});
  expect(entries[1]).toMatchObject({attempt:1, status:"failed",provider:"google",requestId:entries[0].requestId});
  expect(JSON.stringify(entries)).not.toMatch(/private upstream|test-secret|测试/);
  transcribe.mockRejectedValueOnce(new CloudSpeechError("录音中没有语音。", true));
  await expect(service.transcribe(Buffer.from("silence"), "audio/wav", signal)).rejects.toThrow("没有语音");
  expect(transcribe).toHaveBeenCalledTimes(4);
  const cancelled = new AbortController();
  transcribe.mockImplementationOnce(() => {
    cancelled.abort();
    throw new Error("cancelled");
  });
  await expect(service.transcribe(Buffer.from("test"), "audio/wav", cancelled.signal)).rejects.toThrow();
  expect(transcribe).toHaveBeenCalledTimes(5);
  const withReference = await service.save({
    category: "tts",
    kind: "google",
    name: "朗读",
    enabled: true,
    credentialSourceId: google
  });
  expect(withReference.tts.connections.at(-1)?.hasCredentials).toBe(true);
  await expect(service.remove(google)).rejects.toThrow();
  expect(new SpeechConnections(db, vault).settings()).toEqual(withReference);
  expect(() =>
    service.order({ category: "asr", ids: [google, google], fallback: false })
  ).toThrow();
  db.close();
});

test("checks external task ownership before starting the next enabled ASR candidate", async () => {
  const connection = new DatabaseSync(":memory:");
  migrateDatabase(connection, 1);
  const db = {
    connection,
    close: () => connection.close(),
    transaction: <T>(op: Parameters<typeof runInTransaction<T>>[1]) =>
      runInTransaction(connection, op)
  };
  const transcribe = vi
    .fn()
    .mockRejectedValueOnce(new Error("rate limited"))
    .mockResolvedValue("must not run");
  const service = new SpeechConnections(db, new MemoryCredentialVault(), {
    transcribe,
    synthesize: vi.fn()
  });
  await service.save({
    category: "asr",
    enabled: false,
    id: "local-default",
    kind: "local",
    name: "本机转写"
  });
  for (const name of ["主连接", "备用连接"]) {
    await service.save({
      category: "asr",
      credentials: { apiKey: "synthetic" },
      enabled: true,
      kind: "groq",
      name
    });
  }
  const settings = service.settings();
  service.order({
    category: "asr",
    fallback: true,
    ids: settings.asr.connections.map((item) => item.id)
  });
  const controller = new AbortController();
  const beforeCandidate = vi.fn(() => {
    if (beforeCandidate.mock.calls.length === 2) {
      controller.abort(new Error("synthetic external deletion"));
    }
    controller.signal.throwIfAborted();
  });

  await expect(
    service.transcribe(
      Buffer.from("audio"),
      "audio/wav",
      controller.signal,
      undefined,
      beforeCandidate
    )
  ).rejects.toThrow("synthetic external deletion");
  expect(beforeCandidate).toHaveBeenCalledTimes(2);
  expect(transcribe).toHaveBeenCalledTimes(1);
  db.close();
});

test("local ASR is configurable, ordered, disabled, and dispatched through fallback", async () => {
  const connection = new DatabaseSync(":memory:");
  migrateDatabase(connection, 1);
  const db = {
    connection,
    close: () => connection.close(),
    transaction: <T>(op: Parameters<typeof runInTransaction<T>>[1]) =>
      runInTransaction(connection, op)
  };
  connection
    .prepare(`
      UPDATE speech_connections
      SET
        local_backend = 'whisper_http',
        local_endpoint = 'http://127.0.0.1:8080/inference',
        local_language = 'zh-CN',
        local_timeout_ms = 45000
      WHERE id = 'local-default'
    `)
    .run();
  const normalizeLocal = vi.fn((input: SaveVoiceSettingsRequest) => ({
    backend: input.backend,
    endpoint: input.endpoint ?? null,
    language: input.language,
    timeoutMs: input.timeoutMs
  }));
  const describeLocal = vi.fn(() => ({
    available: true,
    message: "本机转写配置可用。"
  }));
  const localTranscribe = vi.fn(
    async (config: { backend: string }) =>
      config.backend === "system_speech"
        ? "Windows 本机结果"
        : "whisper 本机结果"
  );
  const saveLegacyLocal = vi.fn();
  const cloudTranscribe = vi.fn().mockRejectedValue(new Error("upstream failed"));
  const service = new SpeechConnections(db, new MemoryCredentialVault(), {
    transcribe: cloudTranscribe,
    synthesize: vi.fn(),
    local: {
      describe: describeLocal,
      normalize: normalizeLocal,
      saveLegacy: saveLegacyLocal,
      transcribe: localTranscribe
    }
  });
  const initial = service.settings();
  const local = initial.asr.connections.find((item) => item.kind === "local");
  expect(local).toMatchObject({
    enabled: true,
    hasCredentials: false,
    id: "local-default",
    kind: "local",
    local: {
      available: true,
      backend: "whisper_http",
      endpoint: "http://127.0.0.1:8080/inference",
      language: "zh-CN",
      timeoutMs: 45_000
    }
  });

  const configured = await service.save({
    category: "asr",
    enabled: true,
    id: local!.id,
    kind: "local",
    local: {
      backend: "whisper_http",
      endpoint: "http://127.0.0.1:9090/inference",
      language: "zh",
      timeoutMs: 5_000
    },
    name: "本机 whisper"
  });
  expect(normalizeLocal).toHaveBeenCalledWith({
    backend: "whisper_http",
    endpoint: "http://127.0.0.1:9090/inference",
    language: "zh",
    timeoutMs: 5_000
  });
  expect(saveLegacyLocal).toHaveBeenCalledWith({
    backend: "whisper_http",
    endpoint: "http://127.0.0.1:9090/inference",
    language: "zh",
    timeoutMs: 5_000
  });
  expect(
    configured.asr.connections.find((item) => item.id === local!.id)
  ).toMatchObject({
    local: {
      backend: "whisper_http",
      endpoint: "http://127.0.0.1:9090/inference",
      language: "zh",
      timeoutMs: 5_000
    },
    name: "本机 whisper"
  });

  const withWindows = await service.save({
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
  });
  const windows = withWindows.asr.connections.find(
    (item) => item.name === "Windows 本机"
  )!;
  expect(windows).toMatchObject({
    kind: "local",
    local: {
      available: true,
      backend: "system_speech",
      endpoint: null,
      language: "zh-CN",
      timeoutMs: 8_000
    }
  });
  expect(
    withWindows.asr.connections.find((item) => item.id === local!.id)
  ).toMatchObject({
    local: {
      backend: "whisper_http",
      endpoint: "http://127.0.0.1:9090/inference",
      language: "zh",
      timeoutMs: 5_000
    }
  });
  expect(saveLegacyLocal).toHaveBeenCalledTimes(1);

  const withCloud = await service.save({
    category: "asr",
    credentials: { apiKey: "synthetic" },
    enabled: true,
    kind: "groq",
    name: "云端备用"
  });
  const cloud = withCloud.asr.connections.find((item) => item.kind === "groq")!;
  service.order({
    category: "asr",
    fallback: true,
    ids: [cloud.id, local!.id, windows.id]
  });
  await expect(
    service.transcribe(Buffer.from("audio"), "audio/wav", new AbortController().signal)
  ).resolves.toEqual({
    provider: "本机 whisper",
    value: "whisper 本机结果"
  });
  expect(cloudTranscribe).toHaveBeenCalledTimes(1);
  expect(localTranscribe).toHaveBeenCalledTimes(1);
  expect(localTranscribe).toHaveBeenLastCalledWith(
    {
      backend: "whisper_http",
      endpoint: "http://127.0.0.1:9090/inference",
      language: "zh",
      timeoutMs: 5_000
    },
    expect.any(Buffer),
    "audio/wav",
    expect.any(AbortSignal)
  );

  service.order({
    category: "asr",
    fallback: false,
    ids: [windows.id, local!.id, cloud.id]
  });
  await expect(service.transcribe(
    Buffer.from("audio"),
    "audio/wav",
    new AbortController().signal
  )).resolves.toEqual({
    provider: "Windows 本机",
    value: "Windows 本机结果"
  });
  expect(cloudTranscribe).toHaveBeenCalledTimes(1);
  expect(localTranscribe).toHaveBeenCalledTimes(2);
  expect(localTranscribe).toHaveBeenLastCalledWith(
    {
      backend: "system_speech",
      endpoint: null,
      language: "zh-CN",
      timeoutMs: 8_000
    },
    expect.any(Buffer),
    "audio/wav",
    expect.any(AbortSignal)
  );

  const disabled = await service.save({
    category: "asr",
    enabled: false,
    id: local!.id,
    kind: "local",
    name: "本机 whisper"
  });
  expect(
    disabled.asr.connections.find((item) => item.id === local!.id)?.enabled
  ).toBe(false);
  await service.save({
    category: "asr",
    enabled: false,
    id: windows.id,
    kind: "local",
    name: "Windows 本机"
  });
  await service.save({
    category: "asr",
    enabled: false,
    id: cloud.id,
    kind: "groq",
    name: "云端备用"
  });
  await expect(
    service.transcribe(Buffer.from("audio"), "audio/wav", new AbortController().signal)
  ).rejects.toThrow("请先启用");

  await expect(
    service.save({
      category: "tts",
      enabled: true,
      kind: "local",
      local: {
        backend: "whisper_http",
        endpoint: "http://127.0.0.1:8080/inference",
        language: "zh",
        timeoutMs: 45_000
      },
      name: "错误的本机朗读"
    })
  ).rejects.toThrow("无效的语音连接");
  db.close();
});

test.each([
  ["system_speech", null],
  ["whisper_http", "http://127.0.0.1:8181/inference"]
] as const)(
  "migration adds one local ASR connection and preserves legacy %s configuration",
  (backend, endpoint) => {
    const connection = new DatabaseSync(":memory:");
    migrateDatabase(connection, 1);
    connection
      .prepare("DELETE FROM speech_connections WHERE id = 'local-default'")
      .run();
    connection
      .prepare("DELETE FROM schema_migrations WHERE version = 15")
      .run();
    connection
      .prepare(`
        INSERT INTO owners(id, kind, created_at)
        VALUES ('local-owner', 'local', 1)
      `)
      .run();
    connection
      .prepare(`
        INSERT INTO speech_connections(
          id, category, kind, name, enabled, position
        )
        VALUES ('cloud-first', 'asr', 'google', 'Google 首选', 1, 0)
      `)
      .run();
    connection
      .prepare(`
        INSERT INTO voice_settings(
          owner_id, backend, endpoint, language, timeout_ms, updated_at
        )
        VALUES ('local-owner', ?, ?, 'zh-CN', 12345, 1)
      `)
      .run(backend, endpoint);

    migrateDatabase(connection, 2);

    const rows = connection
      .prepare(`
        SELECT id, kind, enabled, position
        FROM speech_connections
        WHERE category = 'asr'
        ORDER BY position, id
      `)
      .all();
    expect(rows).toEqual([
      {
        enabled: 1,
        id: "cloud-first",
        kind: "google",
        position: 0
      },
      {
        enabled: 1,
        id: "local-default",
        kind: "local",
        position: 1
      }
    ]);
    expect(
      connection
        .prepare(`
          SELECT backend, endpoint, language, timeout_ms
          FROM voice_settings
          WHERE owner_id = 'local-owner'
        `)
        .get()
    ).toEqual({
      backend,
      endpoint,
      language: "zh-CN",
      timeout_ms: 12345
    });
    expect(
      connection
        .prepare(
          "SELECT COUNT(*) AS count FROM speech_connections WHERE category = 'asr' AND kind = 'local'"
        )
        .get()
    ).toEqual({ count: 1 });
    expect(
      connection
        .prepare(`
          SELECT
            local_backend,
            local_endpoint,
            local_language,
            local_timeout_ms
          FROM speech_connections
          WHERE id = 'local-default'
        `)
        .get()
    ).toEqual({
      local_backend: backend,
      local_endpoint: endpoint,
      local_language: "zh-CN",
      local_timeout_ms: 12345
    });
    connection.close();
  }
);

test("server credential survives restart and detects a wrong host key", async () => {
  const directory = await mkdtemp(join(tmpdir(), "interviewall-speech-vault-"));
  const reference = "speech-" + randomUUID();
  const key = randomBytes(32).toString("base64");
  try {
    const vault = new ServerSpeechVault(directory, key);
    await vault.write(reference, "synthetic-test-key");
    expect(
      (await readFile(join(directory, reference + ".aes"))).includes(
        "synthetic-test-key"
      )
    ).toBe(false);
    expect(await new ServerSpeechVault(directory, key).read(reference)).toBe(
      "synthetic-test-key"
    );
    await expect(
      new ServerSpeechVault(directory, randomBytes(32).toString("base64")).read(
        reference
      )
    ).rejects.toThrow();
    await vault.delete(reference);
    expect(await vault.read(reference)).toBeUndefined();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("direct speech transcription follows fallback rules without creating voice drafts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "interviewall-direct-speech-"));
  const server = await startServer({
    credentialVault: new MemoryCredentialVault(),
    dataDir: directory,
    port: 0
  });
  const port = server.address.port;
  let upstream: ReturnType<typeof vi.spyOn> | undefined;
  try {
    const initial = await speechJson(port, {
      path: "/api/speech/settings"
    });
    const local = initial.data.asr.connections.find(
      (item: { kind: string }) => item.kind === "local"
    );
    expect(
      (
        await speechJson(port, {
          body: {
            category: "asr",
            enabled: false,
            id: local.id,
            kind: "local",
            name: local.name
          },
          method: "POST",
          path: "/api/speech/connections"
        })
      ).status
    ).toBe(200);
    for (const name of ["主转写", "备用转写"]) {
      expect(
        (
          await speechJson(port, {
            body: {
              category: "asr",
              credentials: { apiKey: "synthetic" },
              enabled: true,
              kind: "groq",
              name
            },
            method: "POST",
            path: "/api/speech/connections"
          })
        ).status
      ).toBe(200);
    }
    const configured = await speechJson(port, {
      path: "/api/speech/settings"
    });
    expect(
      (
        await speechJson(port, {
          body: {
            category: "asr",
            fallback: true,
            ids: configured.data.asr.connections.map(
              (item: { id: string }) => item.id
            )
          },
          method: "PUT",
          path: "/api/speech/order"
        })
      ).status
    ).toBe(200);

    upstream = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("rate limited", { status: 429 }))
      .mockResolvedValueOnce(Response.json({ text: "合成转写，可直接编辑。" }));

    const audio = syntheticWav(2_100);
    expect(audio.length).toBeGreaterThan(64 * 1024);
    const response = await speechHttpRequest(port, {
      body: audio,
      headers: { "Content-Type": "audio/wav" },
      method: "POST",
      path: "/api/speech/transcribe"
    });
    expect(response.status, response.body.toString("utf8")).toBe(200);
    expect(JSON.parse(response.body.toString("utf8"))).toMatchObject({
      text: "合成转写，可直接编辑。"
    });
    expect(upstream).toHaveBeenCalledTimes(2);

    const unsupported = await speechHttpRequest(port, {
      body: Buffer.from("synthetic"),
      headers: { "Content-Type": "text/plain" },
      method: "POST",
      path: "/api/speech/transcribe"
    });
    expect(unsupported.status).toBe(415);
    expect(JSON.parse(unsupported.body.toString("utf8")).error.message).toBe(
      "不支持的录音格式，请重新录制。"
    );

    const corrupt = await speechHttpRequest(port, {
      body: Buffer.from("not a wav fixture"),
      headers: { "Content-Type": "audio/wav" },
      method: "POST",
      path: "/api/speech/transcribe"
    });
    expect(corrupt.status).toBe(415);
    expect(JSON.parse(corrupt.body.toString("utf8")).error.message).toBe(
      "录音内容与声明的格式不匹配，请重新录制。"
    );

    const empty = await speechHttpRequest(port, {
      body: Buffer.alloc(0),
      headers: { "Content-Type": "audio/wav" },
      method: "POST",
      path: "/api/speech/transcribe"
    });
    expect(empty.status).toBe(413);
    expect(JSON.parse(empty.body.toString("utf8")).error.message).toBe(
      "录音内容为空，请重新录制。"
    );
    expect(upstream).toHaveBeenCalledTimes(2);
  } finally {
    upstream?.mockRestore();
    await server.close();
  }

  try {
    const database = new DatabaseSync(join(directory, "interviewall.sqlite"));
    try {
      expect(
        database.prepare("SELECT COUNT(*) AS count FROM voice_drafts").get()
      ).toEqual({ count: 0 });
    } finally {
      database.close();
    }
    const audioFiles = await readdir(join(directory, "voice-audio")).catch(
      () => []
    );
    expect(audioFiles).toEqual([]);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test("speech audio validation enforces the original limits with Chinese errors", () => {
  expect(validateSpeechAudio(Buffer.alloc(0), "audio/wav")).toEqual({
    code: "INVALID_VOICE_INPUT",
    message: "录音内容为空，请重新录制。",
    ok: false,
    status: 413
  });
  expect(
    validateSpeechAudio(
      Buffer.alloc(MAX_SPEECH_AUDIO_BYTES + 1),
      "audio/wav"
    )
  ).toEqual({
    code: "INVALID_VOICE_INPUT",
    message: "录音文件超过 25 MB，请缩短后重试。",
    ok: false,
    status: 413
  });
  expect(validateSpeechAudio(Buffer.from("text"), "text/plain")).toEqual({
    code: "VOICE_FORMAT_UNSUPPORTED",
    message: "不支持的录音格式，请重新录制。",
    ok: false,
    status: 415
  });
  expect(validateSpeechAudio(Buffer.from("bad wav"), "audio/wav")).toEqual({
    code: "VOICE_FORMAT_UNSUPPORTED",
    message: "录音内容与声明的格式不匹配，请重新录制。",
    ok: false,
    status: 415
  });
  expect(validateSpeechAudio(syntheticWav(), "audio/wav;codecs=pcm")).toEqual({
    mime: "audio/wav",
    ok: true
  });
});

test("PolishVoiceButton exposes an accessible recording control and honors disabled", () => {
  const markup = renderToStaticMarkup(
    createElement(PolishVoiceButton, {
      disabled: false,
      onTranscript: () => undefined
    })
  );
  expect(markup).toContain('aria-label="开始语音输入"');
  expect(markup).toContain("语音输入");
  expect(markup).not.toMatch(/<button[^>]*disabled=""/);

  const disabledMarkup = renderToStaticMarkup(
    createElement(PolishVoiceButton, {
      disabled: true,
      onTranscript: () => undefined
    })
  );
  expect(disabledMarkup).toMatch(
    /<button[^>]*disabled=""[^>]*aria-label="开始语音输入"|<button[^>]*aria-label="开始语音输入"[^>]*disabled=""/
  );
});

test("PolishVoiceButton rejects empty, oversized and unsupported audio before upload", () => {
  expect(
    polishVoiceAudioError(new Blob([], { type: "audio/wav" }))
  ).toContain("未捕获到有效音频");
  expect(
    polishVoiceAudioError(
      new Blob([new Uint8Array(25 * 1024 * 1024 + 1)], {
        type: "audio/webm"
      })
    )
  ).toContain("25 MB");
  expect(
    polishVoiceAudioError(new Blob(["synthetic"], { type: "text/plain" }))
  ).toContain("格式不受支持");
  expect(
    polishVoiceAudioError(
      new Blob(["synthetic"], { type: "audio/webm;codecs=opus" })
    )
  ).toBeNull();
});

test("PolishVoiceButton uploads the in-memory recording and returns editable text", async () => {
  const audio = new Blob(["synthetic audio"], {
    type: "audio/webm;codecs=opus"
  });
  const controller = new AbortController();
  const upstream = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
    Response.json({ text: "合成转写文字。" })
  );
  try {
    await expect(
      requestPolishTranscript(audio, controller.signal)
    ).resolves.toBe("合成转写文字。");
    expect(upstream).toHaveBeenCalledWith("/api/speech/transcribe", {
      body: audio,
      headers: { "Content-Type": "audio/webm" },
      method: "POST",
      signal: controller.signal
    });
  } finally {
    upstream.mockRestore();
  }

  const failed = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
    Response.json(
      { error: { code: "SPEECH_ERROR", message: "请先启用语音连接。" } },
      { status: 409 }
    )
  );
  try {
    await expect(
      requestPolishTranscript(audio, controller.signal)
    ).rejects.toThrow("请先启用语音连接。");
  } finally {
    failed.mockRestore();
  }
});
