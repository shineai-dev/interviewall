import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CloudSpeechError,
  synthesizeCloud,
  transcribeCloud
} from "../apps/service/src/cloud-speech.js";

const execFileAsync = promisify(execFile);
const testDirectory = dirname(fileURLToPath(import.meta.url));
const temporaryDirectories: string[] = [];
const edgeSockets = vi.hoisted(() => ({
  closeBeforeTurnEnd: false,
  instances: [] as Array<{
    closed: boolean;
    options: unknown;
    sent: string[];
    terminated: boolean;
    url: string;
  }>
}));

vi.mock("ws", () => {
  class FakeWebSocket {
    binaryType = "blob";
    closed = false;
    onclose: ((event: unknown) => void) | undefined;
    onerror: ((event: unknown) => void) | undefined;
    onmessage: ((event: { data: unknown }) => void) | undefined;
    onopen: (() => void) | undefined;
    options: unknown;
    sent: string[] = [];
    terminated = false;
    url: string;

    constructor(url: string, options?: unknown) {
      this.url = url;
      this.options = options;
      edgeSockets.instances.push(this);
      queueMicrotask(() => this.onopen?.());
    }

    send(data: string): void {
      this.sent.push(data);
      if (!data.includes("Path:ssml")) {
        return;
      }
      const audio = Buffer.from("fake edge mp3");
      const header = Buffer.from(
        "X-RequestId:test\r\nContent-Type:audio/mpeg\r\nPath:audio\r\n",
        "utf8"
      );
      const frame = Buffer.alloc(header.length + 2 + audio.length);
      frame.writeUInt16BE(header.length, 0);
      header.copy(frame, 2);
      audio.copy(frame, 2 + header.length);
      queueMicrotask(() => {
        this.onmessage?.({
          data: frame.buffer.slice(
            frame.byteOffset,
            frame.byteOffset + frame.byteLength
          )
        });
        if (edgeSockets.closeBeforeTurnEnd) {
          this.close();
          return;
        }
        this.onmessage?.({
          data:
            "X-RequestId:test\r\n" +
            "Content-Type:application/json; charset=utf-8\r\n" +
            "Path:turn.end\r\n\r\n{}"
        });
      });
    }

    close(): void {
      if (this.closed) {
        return;
      }
      this.closed = true;
      queueMicrotask(() =>
        this.onclose?.({ code: 1000, reason: "", wasClean: true })
      );
    }

    terminate(): void {
      this.terminated = true;
      this.close();
    }
  }

  return { default: FakeWebSocket };
});

interface FetchCall {
  init: RequestInit | undefined;
  url: string;
}

type FetchHandler = (
  call: FetchCall,
  index: number
) => Response | Promise<Response>;

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    headers: { "Content-Type": "application/json" },
    status
  });
}

function stubFetch(handler: FetchHandler): FetchCall[] {
  const calls: FetchCall[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const call = { init, url };
      calls.push(call);
      return handler(call, calls.length - 1);
    })
  );
  return calls;
}

function headersOf(init: RequestInit | undefined): Headers {
  return new Headers(init?.headers);
}

function syntheticWav(durationMs = 600): Buffer {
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
      Math.sin((2 * Math.PI * 320 * index) / sampleRate) * 1_500
    );
    buffer.writeInt16LE(sample, 44 + index * 2);
  }
  return buffer;
}

async function syntheticWebm(durationMs = 600): Promise<Buffer> {
  const directory = await mkdtemp(join(tmpdir(), "interviewall-cloud-webm-"));
  temporaryDirectories.push(directory);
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

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  edgeSockets.instances.length = 0;
  edgeSockets.closeBeforeTurnEnd = false;
  await Promise.all(
    temporaryDirectories.splice(0).map((path) =>
      rm(path, { force: true, recursive: true })
    )
  );
});

describe("transcribeCloud", () => {
  it("defaults Groq to whisper-large-v3-turbo", async () => {
    const audio = syntheticWav();
    const calls = stubFetch(() => jsonResponse({ text: "  合成面试回答。 " }));
    const controller = new AbortController();

    await expect(
      transcribeCloud(
        "groq",
        {
          apiKey: "test-groq-key",
          language: "zh"
        },
        audio,
        "audio/wav",
        controller.signal
      )
    ).resolves.toBe("合成面试回答。");

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(
      "https://api.groq.com/openai/v1/audio/transcriptions"
    );
    expect(calls[0]!.init?.method).toBe("POST");
    expect(calls[0]!.init?.signal).toBe(controller.signal);
    expect(headersOf(calls[0]!.init).get("authorization")).toBe(
      "Bearer test-groq-key"
    );
    const form = calls[0]!.init?.body as FormData;
    expect(form.get("model")).toBe("whisper-large-v3-turbo");
    expect(form.get("language")).toBe("zh");
    expect(form.get("response_format")).toBe("json");
    expect(form.get("temperature")).toBe("0");
    const uploaded = form.get("file") as File;
    expect(uploaded.name).toBe("recording.wav");
    expect(uploaded.type).toBe("audio/wav");
    expect(Buffer.from(await uploaded.arrayBuffer())).toEqual(audio);
  });

  it("signs and sends Tencent flash audio without changing a WAV", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-26T00:00:00.000Z"));
    const audio = syntheticWav();
    const calls = stubFetch(() =>
      jsonResponse({
        audio_duration: 600,
        code: 0,
        flash_result: [
          {
            channel_id: 0,
            sentence_list: [],
            text: " 第一段回答。 "
          },
          {
            channel_id: 0,
            sentence_list: [],
            text: " 第二段回答。 "
          }
        ],
        message: "",
        request_id: "test-request"
      })
    );

    await expect(
      transcribeCloud(
        "tencent",
        {
          appId: "1250000000",
          engineType: "16k_zh",
          secretId: "test-secret-id",
          secretKey: "test-secret-key"
        },
        audio,
        "audio/wav",
        new AbortController().signal
      )
    ).resolves.toBe("第一段回答。\n第二段回答。");

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(
      "https://asr.cloud.tencent.com/asr/flash/v1/1250000000?" +
        "convert_num_mode=1&engine_type=16k_zh&filter_dirty=0&" +
        "filter_modal=0&filter_punc=0&first_channel_only=1&" +
        "secretid=test-secret-id&speaker_diarization=0&" +
        "timestamp=1795651200&voice_format=wav&word_info=0"
    );
    expect(headersOf(calls[0]!.init).get("authorization")).toBe(
      "ldnwjmOtospf9y/gc9/FdX7OwTg="
    );
    expect(headersOf(calls[0]!.init).get("content-type")).toBe(
      "application/octet-stream"
    );
    expect(headersOf(calls[0]!.init).get("content-length")).toBe(
      String(audio.length)
    );
    expect(Buffer.from(calls[0]!.init?.body as Uint8Array)).toEqual(audio);
  });

  it("converts Tencent WebM input to supported WAV before signing", async () => {
    const webm = await syntheticWebm();
    const calls = stubFetch(() =>
      jsonResponse({
        audio_duration: 600,
        code: 0,
        flash_result: [{ channel_id: 0, sentence_list: [], text: "转写完成。" }],
        message: "",
        request_id: "test-request"
      })
    );

    await transcribeCloud(
      "tencent",
      {
        appId: "1250000000",
        secretId: "test-secret-id",
        secretKey: "test-secret-key"
      },
      webm,
      "audio/webm",
      new AbortController().signal
    );

    const requestUrl = new URL(calls[0]!.url);
    expect(requestUrl.searchParams.get("voice_format")).toBe("wav");
    const converted = Buffer.from(calls[0]!.init?.body as Uint8Array);
    expect(converted.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(converted.subarray(8, 12).toString("ascii")).toBe("WAVE");
    expect(converted).not.toEqual(webm);
  });

  it("uses the dedicated Gemini transcription file contract and deletes the file", async () => {
    const audio = syntheticWav();
    const calls = stubFetch((call) => {
      if (calls.length === 1) {
        return new Response(null, {
          headers: {
            "x-goog-upload-url":
              "https://upload.example.test/files/upload-session"
          },
          status: 200
        });
      }
      if (calls.length === 2) {
        return jsonResponse({
          file: {
            mimeType: "audio/wav",
            name: "files/test-file",
            state: "ACTIVE",
            uri: "https://generativelanguage.googleapis.com/v1beta/files/test-file"
          }
        });
      }
      if (calls.length === 3) {
        return jsonResponse({
          outputs: [
            {
              text: " Gemini 文件转写结果。 ",
              type: "text"
            }
          ]
        });
      }
      return new Response(null, { status: 200 });
    });

    await expect(
      transcribeCloud(
        "google",
        {
          apiKey: "test-google-key"
        },
        audio,
        "audio/wav",
        new AbortController().signal
      )
    ).resolves.toBe("Gemini 文件转写结果。");

    expect(calls).toHaveLength(4);
    expect(calls[0]!.url).toBe(
      "https://generativelanguage.googleapis.com/upload/v1beta/files"
    );
    expect(headersOf(calls[0]!.init).get("x-goog-api-key")).toBe(
      "test-google-key"
    );
    expect(headersOf(calls[0]!.init).get("x-goog-upload-protocol")).toBe(
      "resumable"
    );
    expect(headersOf(calls[0]!.init).get("x-goog-upload-command")).toBe(
      "start"
    );
    expect(headersOf(calls[0]!.init).get("x-goog-upload-header-content-type")).toBe(
      "audio/wav"
    );
    expect(calls[1]!.url).toBe(
      "https://upload.example.test/files/upload-session"
    );
    expect(headersOf(calls[1]!.init).get("content-length")).toBe(
      String(audio.length)
    );
    expect(headersOf(calls[1]!.init).get("x-goog-upload-offset")).toBe("0");
    expect(headersOf(calls[1]!.init).get("x-goog-upload-command")).toBe(
      "upload, finalize"
    );
    expect(Buffer.from(calls[1]!.init?.body as Uint8Array)).toEqual(audio);
    expect(calls[2]!.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/interactions"
    );
    expect(calls[2]!.init?.method).toBe("POST");
    expect(headersOf(calls[2]!.init).get("api-revision")).toBe("2026-05-20");
    expect(headersOf(calls[2]!.init).get("x-goog-api-key")).toBe(
      "test-google-key"
    );
    const interaction = JSON.parse(
      String(calls[2]!.init?.body)
    ) as Record<string, unknown>;
    expect(interaction).toEqual({
      generation_config: {
        transcription_config: {
          language_codes: []
        }
      },
      input: [
        {
          uri:
            "https://generativelanguage.googleapis.com/v1beta/files/test-file",
          type: "audio",
          mime_type: "audio/wav"
        }
      ],
      model: "models/gemini-3.5-transcribe",
      store: false
    });
    expect(calls[3]!.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/files/test-file"
    );
    expect(calls[3]!.init?.method).toBe("DELETE");
  });

  it("allows fallback when Google's list of valid input types mentions audio", async () => {
    stubFetch(() => jsonResponse({ error: {
      status: "INVALID_ARGUMENT",
      message: "The value 'file' is not supported for 'type' at 'input[0]'. Supported values: 'audio', 'text'"
    } }, 400));
    await expect(transcribeCloud("google", { apiKey: "test-google-key" },
      syntheticWav(), "audio/wav", new AbortController().signal
    )).rejects.toMatchObject({ code: "INVALID_CONFIG", terminal: false });
  });

  it("marks empty speech as terminal and hides provider text", async () => {
    stubFetch(() =>
      jsonResponse({
        error: { message: "test-groq-key should never reach the user" },
        text: "   "
      })
    );

    await expect(
      transcribeCloud(
        "groq",
        { apiKey: "test-groq-key" },
        syntheticWav(),
        "audio/wav",
        new AbortController().signal
      )
    ).rejects.toMatchObject({
      code: "NO_SPEECH",
      provider: "groq",
      terminal: true,
      userMessage: "没有检测到可转写的语音。"
    });
  });

  it("marks a corrupt Tencent recording as terminal", async () => {
    stubFetch(() =>
      jsonResponse({
        code: 4007,
        flash_result: [],
        message: "private upstream diagnostic",
        request_id: "test-request"
      })
    );

    let thrown: unknown;
    try {
      await transcribeCloud(
        "tencent",
        {
          appId: "1250000000",
          secretId: "test-secret-id",
          secretKey: "test-secret-key"
        },
        syntheticWav(),
        "audio/wav",
        new AbortController().signal
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(CloudSpeechError);
    expect(thrown).toMatchObject({
      code: "INVALID_AUDIO",
      provider: "tencent",
      terminal: true,
      userMessage: "录音文件无法识别，请重新录制。"
    });
    expect(String((thrown as Error).message)).not.toContain(
      "private upstream diagnostic"
    );
  });

  it("marks a Groq recording-processing rejection as terminal", async () => {
    stubFetch(() =>
      jsonResponse(
        {
          error: {
            message: "Could not process audio file: invalid media"
          }
        },
        400
      )
    );

    await expect(
      transcribeCloud(
        "groq",
        { apiKey: "test-groq-key" },
        syntheticWav(),
        "audio/wav",
        new AbortController().signal
      )
    ).rejects.toMatchObject({
      code: "INVALID_AUDIO",
      provider: "groq",
      terminal: true,
      userMessage: "录音文件无法识别，请重新录制。"
    });
  });

  it("keeps upstream failures retryable with a sanitized message", async () => {
    stubFetch(() =>
      jsonResponse(
        {
          error: {
            message: "private upstream diagnostic with test-groq-key"
          }
        },
        503
      )
    );

    await expect(
      transcribeCloud(
        "groq",
        { apiKey: "test-groq-key" },
        syntheticWav(),
        "audio/wav",
        new AbortController().signal
      )
    ).rejects.toMatchObject({
      code: "UPSTREAM",
      provider: "groq",
      statusCode: 503,
      terminal: false,
      userMessage: "云服务暂时不可用，请稍后重试。"
    });
  });

  it("classifies upstream 413 as nonterminal so another provider can run", async () => {
    stubFetch(() =>
      jsonResponse(
        {
          error: {
            message: "private upstream payload diagnostic"
          }
        },
        413
      )
    );

    await expect(
      transcribeCloud(
        "groq",
        { apiKey: "test-groq-key" },
        syntheticWav(),
        "audio/wav",
        new AbortController().signal
      )
    ).rejects.toMatchObject({
      code: "INVALID_AUDIO",
      provider: "groq",
      statusCode: 413,
      terminal: false,
      userMessage: "录音文件无法识别，请重新录制。"
    });
  });

  it("deletes an uploaded Gemini file when polling fails", async () => {
    const calls = stubFetch((call) => {
      if (calls.length === 1) {
        return new Response(null, {
          headers: {
            "x-goog-upload-url":
              "https://upload.example.test/files/poll-failure"
          },
          status: 200
        });
      }
      if (calls.length === 2) {
        return jsonResponse({
          file: {
            mimeType: "audio/wav",
            name: "files/poll-failure",
            state: "PROCESSING",
            uri: "https://generativelanguage.googleapis.com/v1beta/files/poll-failure"
          }
        });
      }
      if (calls.length === 3) {
        return jsonResponse(
          { error: { message: "private polling failure" } },
          503
        );
      }
      return new Response(null, { status: 200 });
    });

    await expect(
      transcribeCloud(
        "google",
        { apiKey: "test-google-key" },
        syntheticWav(),
        "audio/wav",
        new AbortController().signal
      )
    ).rejects.toMatchObject({
      code: "UPSTREAM",
      provider: "google",
      terminal: false
    });

    expect(calls.at(-1)?.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/files/poll-failure"
    );
    expect(calls.at(-1)?.init?.method).toBe("DELETE");
  });

  it("deletes an uploaded Gemini file with a bounded signal after cancellation", async () => {
    const controller = new AbortController();
    const calls = stubFetch((call) => {
      if (calls.length === 1) {
        return new Response(null, {
          headers: {
            "x-goog-upload-url":
              "https://upload.example.test/files/cancelled"
          },
          status: 200
        });
      }
      if (calls.length === 2) {
        return jsonResponse({
          file: {
            mimeType: "audio/wav",
            name: "files/cancelled",
            state: "ACTIVE",
            uri: "https://generativelanguage.googleapis.com/v1beta/files/cancelled"
          }
        });
      }
      if (call.url.endsWith("/interactions")) {
        return new Promise<Response>((_resolve, reject) => {
          const signal = call.init?.signal;
          if (!signal) {
            reject(new Error("missing request signal"));
            return;
          }
          const abort = () => reject(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
        });
      }
      return new Response(null, { status: 200 });
    });
    const pending = transcribeCloud(
      "google",
      { apiKey: "test-google-key" },
      syntheticWav(),
      "audio/wav",
      controller.signal
    );

    await vi.waitFor(() => expect(calls).toHaveLength(3));
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      code: "CANCELLED",
      provider: "google",
      terminal: true,
      userMessage: "请求已取消。"
    });
    await vi.waitFor(() => expect(calls).toHaveLength(4));

    const deletion = calls[3]!;
    expect(deletion.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/files/cancelled"
    );
    expect(deletion.init?.method).toBe("DELETE");
    expect(deletion.init?.signal).toBeInstanceOf(AbortSignal);
    expect(deletion.init?.signal).not.toBe(controller.signal);
    expect(deletion.init?.signal?.aborted).toBe(false);
  });

  it("bounds cleanup when the Gemini file DELETE itself does not finish", async () => {
    vi.useFakeTimers();
    let deletionStarted!: () => void;
    const deleteStarted = new Promise<void>((resolve) => {
      deletionStarted = resolve;
    });
    const calls = stubFetch((call) => {
      if (calls.length === 1) {
        return new Response(null, {
          headers: {
            "x-goog-upload-url":
              "https://upload.example.test/files/slow-delete"
          },
          status: 200
        });
      }
      if (calls.length === 2) {
        return jsonResponse({
          file: {
            mimeType: "audio/wav",
            name: "files/slow-delete",
            state: "ACTIVE",
            uri: "https://generativelanguage.googleapis.com/v1beta/files/slow-delete"
          }
        });
      }
      if (call.url.endsWith("/interactions")) {
        return jsonResponse({
          output_text: "清理超时测试转写。"
        });
      }
      deletionStarted();
      return new Promise<Response>((_resolve, reject) => {
        const signal = call.init?.signal;
        if (!signal) {
          reject(new Error("missing delete signal"));
          return;
        }
        signal.addEventListener(
          "abort",
          () => reject(signal.reason),
          { once: true }
        );
      });
    });
    const pending = transcribeCloud(
      "google",
      { apiKey: "test-google-key" },
      syntheticWav(),
      "audio/wav",
      new AbortController().signal
    );
    let outcome = "pending";
    void pending.then(
      () => {
        outcome = "resolved";
      },
      () => {
        outcome = "rejected";
      }
    );

    await deleteStarted;
    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.resolve();

    expect(outcome).toBe("resolved");
    expect(calls[3]!.init?.method).toBe("DELETE");
    expect(calls[3]!.init?.signal?.aborted).toBe(true);
  });

  it("transcribes the repository speech asset through each ASR protocol", async () => {
      const uploadedAudioSizes: number[] = [];
      stubFetch((call) => {
        const body = call.init?.body;
        if (body instanceof FormData) {
          const file = body.get("file");
          if (file instanceof Blob) {
            uploadedAudioSizes.push(file.size);
          }
        } else if (
          body instanceof Uint8Array &&
          (call.url.includes("asr.cloud.tencent.com") ||
            call.url.includes("upload.example.test"))
        ) {
          uploadedAudioSizes.push(body.byteLength);
        }
        if (call.url.includes("asr.cloud.tencent.com")) {
          return jsonResponse({
            code: 0,
            flash_result: [
              { channel_id: 0, sentence_list: [], text: "合成语音转写。" }
            ]
          });
        }
        if (call.url.includes("api.groq.com")) {
          return jsonResponse({ text: "合成语音转写。" });
        }
        if (call.url.includes("/upload/v1beta/files")) {
          return new Response(null, {
            headers: {
              "x-goog-upload-url":
                "https://upload.example.test/synthetic-spoken"
            }
          });
        }
        if (call.url.includes("upload.example.test")) {
          return jsonResponse({
            file: {
              mimeType: "audio/wav",
              name: "files/synthetic-spoken",
              state: "ACTIVE",
              uri: "https://generativelanguage.googleapis.com/v1beta/files/synthetic-spoken"
            }
          });
        }
        if (call.url.endsWith("/interactions")) {
          return jsonResponse({
            outputs: [{ text: "合成语音转写。", type: "text" }]
          });
        }
        return new Response(null, { status: 200 });
      });

      const fixture = await readFile(
        join(testDirectory, "..", "apps", "service", "assets", "speech-check.wav")
      );
      const signal = new AbortController().signal;
      await expect(
        transcribeCloud(
          "tencent",
          {
            appId: "1250000000",
            secretId: "test-secret-id",
            secretKey: "test-secret-key"
          },
          fixture,
          "audio/wav",
          signal
        )
      ).resolves.toBe("合成语音转写。");
      await expect(
        transcribeCloud(
          "groq",
          { apiKey: "test-groq-key" },
          fixture,
          "audio/wav",
          signal
        )
      ).resolves.toBe("合成语音转写。");
      await expect(
        transcribeCloud(
          "google",
          { apiKey: "test-google-key" },
          fixture,
          "audio/wav",
          signal
        )
      ).resolves.toBe("合成语音转写。");
      expect(uploadedAudioSizes).toEqual([
        fixture.length,
        fixture.length,
        fixture.length
      ]);
  });
});

describe("synthesizeCloud", () => {
  it("speaks text over the current Edge WebSocket protocol", async () => {
    const result = await synthesizeCloud(
      "edge",
      {},
      "请介绍 <边界> & AI",
      "",
      new AbortController().signal
    );

    expect(result.audio.toString()).toBe("fake edge mp3");
    expect(result.mime).toBe("audio/mpeg");
    expect(edgeSockets.instances).toHaveLength(1);
    const socket = edgeSockets.instances[0]!;
    expect(socket.url).toMatch(
      /^wss:\/\/api\.msedgeservices\.com\/tts\/cognitiveservices\/websocket\/v1\?/
    );
    expect(socket.url).toContain("Ocp-Apim-Subscription-Key=");
    expect(socket.url).not.toContain("TrustedClientToken=");
    const edgeOptions = socket.options as {
      headers?: Record<string, string>;
    };
    expect(edgeOptions.headers?.Cookie).toMatch(/^muid=[A-F0-9]{32};$/);
    expect(socket.url).toContain("Sec-MS-GEC-Version=2-");
    expect(socket.sent[0]).toContain("Path:speech.config");
    expect(socket.sent[0]).toContain(
      "audio-24khz-48kbitrate-mono-mp3"
    );
    expect(socket.sent[1]).toContain("Path:ssml");
    expect(socket.sent[1]).toContain("zh-CN-XiaoxiaoNeural");
    expect(socket.sent[1]).toContain(
      "请介绍 &lt;边界&gt; &amp; AI"
    );
    expect(socket.closed).toBe(true);
  });

  it("uses the Gemini Interactions audio generation contract", async () => {
    const calls = stubFetch(() =>
      jsonResponse({
        outputs: [
          {
            data: Buffer.from("fake google wav").toString("base64"),
            mime_type: "audio/wav",
            type: "audio"
          }
        ]
      })
    );

    const result = await synthesizeCloud(
      "google",
      {
        apiKey: "test-google-key",
        model: "gemini-3.8-flash-tts"
      },
      "请介绍你的故障处置经验。",
      "Kore",
      new AbortController().signal
    );

    expect(result.audio.toString()).toBe("fake google wav");
    expect(result.mime).toBe("audio/wav");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/interactions"
    );
    expect(headersOf(calls[0]!.init).get("api-revision")).toBe("2026-05-20");
    expect(headersOf(calls[0]!.init).get("x-goog-api-key")).toBe(
      "test-google-key"
    );
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({
      generation_config: {
        speech_config: [{ voice: "Kore" }]
      },
      input: [
        {
          content: [
            {
              text: "请介绍你的故障处置经验。",
              type: "text"
            }
          ],
          type: "user_input"
        }
      ],
      model: "gemini-3.8-flash-tts",
      response_format: {
        mime_type: "audio/wav",
        type: "audio"
      },
      store: false
    });
  });

  it("defaults a blank Gemini voice to Kore", async () => {
    const calls = stubFetch(() =>
      jsonResponse({
        outputs: [
          {
            data: Buffer.from("fake google wav").toString("base64"),
            mime_type: "audio/wav",
            type: "audio"
          }
        ]
      })
    );

    await synthesizeCloud(
      "google",
      { apiKey: "test-google-key" },
      "默认音色测试。",
      "",
      new AbortController().signal
    );

    const body = JSON.parse(String(calls[0]!.init?.body)) as {
      generation_config: { speech_config: Array<{ voice: string }> };
    };
    expect(body.generation_config.speech_config).toEqual([{ voice: "Kore" }]);
    expect(body).toMatchObject({ store: false });
  });

  it("rejects an Edge disconnect before turn.end even after partial audio", async () => {
    edgeSockets.closeBeforeTurnEnd = true;

    await expect(
      synthesizeCloud(
        "edge",
        {},
        "部分音频测试。",
        "zh-CN-XiaoxiaoNeural",
        new AbortController().signal
      )
    ).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
      provider: "edge",
      terminal: false,
      userMessage: "Edge 朗读服务连接提前中断，请稍后重试。"
    });
    expect(edgeSockets.instances[0]?.closed).toBe(true);
  });

  it("rejects an already-cancelled request before opening a network call", async () => {
    const controller = new AbortController();
    controller.abort();
    const calls = stubFetch(() => jsonResponse({ text: "unused" }));

    await expect(
      transcribeCloud(
        "groq",
        { apiKey: "test-groq-key" },
        syntheticWav(),
        "audio/wav",
        controller.signal
      )
    ).rejects.toMatchObject({
      code: "CANCELLED",
      terminal: true,
      userMessage: "请求已取消。"
    });
    expect(calls).toHaveLength(0);
  });
});
