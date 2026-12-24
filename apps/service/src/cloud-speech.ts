import { execFile } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import WebSocket from "ws";

const execFileAsync = promisify(execFile);

const MAX_CLOUD_AUDIO_BYTES = 100 * 1024 * 1024;
const MAX_JSON_RESPONSE_BYTES = 8 * 1024 * 1024;
const GOOGLE_API_BASE_URL = "https://generativelanguage.googleapis.com";
const GOOGLE_API_REVISION = "2026-05-20";
const GOOGLE_DEFAULT_ASR_MODEL = "gemini-3.5-transcribe";
const GOOGLE_DEFAULT_TTS_MODEL = "gemini-3.8-flash-tts";
const GOOGLE_FILE_DELETE_TIMEOUT_MS = 5_000;
export function speechModel(kind: string, category: "tts" | "asr", voice: string): string {
  if (kind === "google") return category === "tts" ? GOOGLE_DEFAULT_TTS_MODEL : GOOGLE_DEFAULT_ASR_MODEL;
  if (kind === "edge") return voice || EDGE_DEFAULT_VOICE;
  if (kind === "groq") return "whisper-large-v3-turbo";
  if (kind === "tencent") return "16k_zh";
  return "";
}

const GROQ_TRANSCRIPTION_URL =
  "https://api.groq.com/openai/v1/audio/transcriptions";
const TENCENT_FLASH_HOST = "asr.cloud.tencent.com";
const TENCENT_FLASH_PATH_PREFIX = "/asr/flash/v1/";
const EDGE_TRUSTED_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
const EDGE_CHROMIUM_VERSION = "143.0.3650.75";
const EDGE_CHROMIUM_MAJOR = EDGE_CHROMIUM_VERSION.split(".", 1)[0]!;
const EDGE_DEFAULT_VOICE = "zh-CN-XiaoxiaoNeural";
const EDGE_OUTPUT_FORMAT = "audio-24khz-48kbitrate-mono-mp3";
const EDGE_TIMEOUT_MS = 60_000;
const EDGE_WS_BASE_URL =
  "wss://api.msedgeservices.com/tts/cognitiveservices/websocket/v1";
const GOOGLE_DEFAULT_VOICE = "Kore";
const EDGE_HEADERS = {
  "Accept-Encoding": "gzip, deflate, br, zstd",
  "Accept-Language": "en-US,en;q=0.9",
  "Cache-Control": "no-cache",
  Origin: "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold",
  Pragma: "no-cache",
  "User-Agent":
    `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ` +
    `AppleWebKit/537.36 (KHTML, like Gecko) ` +
    `Chrome/${EDGE_CHROMIUM_MAJOR}.0.0.0 Safari/537.36 ` +
    `Edg/${EDGE_CHROMIUM_MAJOR}.0.0.0`
};

const AUDIO_EXTENSIONS: Readonly<Record<string, string>> = {
  "audio/aac": ".aac",
  "audio/flac": ".flac",
  "audio/mp3": ".mp3",
  "audio/mp4": ".m4a",
  "audio/mpeg": ".mp3",
  "audio/ogg": ".ogg",
  "audio/wav": ".wav",
  "audio/webm": ".webm",
  "audio/x-flac": ".flac",
  "audio/x-m4a": ".m4a",
  "audio/x-wav": ".wav"
};

export type TranscribeCloudKind = "tencent" | "groq" | "google";
export type SynthesizeCloudKind = "edge" | "google";

export type CloudSpeechErrorCode =
  | "BILLING"
  | "AUTHENTICATION"
  | "CANCELLED"
  | "INVALID_AUDIO"
  | "INVALID_CONFIG"
  | "INVALID_INPUT"
  | "INVALID_RESPONSE"
  | "NO_SPEECH"
  | "RATE_LIMIT"
  | "TIMEOUT"
  | "UPSTREAM";

interface CloudSpeechErrorOptions {
  code?: CloudSpeechErrorCode;
  provider?: TranscribeCloudKind | SynthesizeCloudKind;
  statusCode?: number;
}

export class CloudSpeechError extends Error {
  readonly code: CloudSpeechErrorCode | undefined;
  readonly provider: TranscribeCloudKind | SynthesizeCloudKind | undefined;
  readonly statusCode: number | undefined;
  readonly terminal: boolean;
  readonly userMessage: string;

  constructor(
    userMessage: string,
    terminal: boolean,
    options: CloudSpeechErrorOptions = {}
  ) {
    super(userMessage);
    this.name = "CloudSpeechError";
    this.code = options.code;
    this.provider = options.provider;
    this.statusCode = options.statusCode;
    this.terminal = terminal;
    this.userMessage = userMessage;
  }
}

interface GoogleUploadedFile {
  mimeType: string;
  name: string;
  state?: string;
  uri: string;
}

interface TencentFlashResponse {
  audio_duration?: unknown;
  code?: unknown;
  flash_result?: unknown;
  message?: unknown;
  request_id?: unknown;
}

interface GoogleInteractionOutput {
  data?: unknown;
  mime_type?: unknown;
  text?: unknown;
  type?: unknown;
}

interface GoogleInteractionResponse {
  output_audio?: {
    data?: unknown;
    mime_type?: unknown;
  };
  output_text?: unknown;
  outputs?: unknown;
  steps?: unknown;
}

function speechError(
  provider: TranscribeCloudKind | SynthesizeCloudKind,
  code: CloudSpeechErrorCode,
  userMessage: string,
  terminal: boolean,
  statusCode?: number
): CloudSpeechError {
  return new CloudSpeechError(userMessage, terminal, {
    code,
    provider,
    statusCode
  });
}

function cancelledError(
  provider: TranscribeCloudKind | SynthesizeCloudKind,
  signal: AbortSignal
): CloudSpeechError {
  const reason = signal.reason as { name?: unknown } | undefined;
  if (reason?.name === "TimeoutError") {
    return speechError(
      provider,
      "TIMEOUT",
      "云服务请求超时，请稍后重试。",
      false
    );
  }
  return speechError(provider, "CANCELLED", "请求已取消。", true);
}

function assertNotAborted(
  provider: TranscribeCloudKind | SynthesizeCloudKind,
  signal: AbortSignal
): void {
  if (signal.aborted) {
    throw cancelledError(provider, signal);
  }
}

function requiredCredential(
  provider: TranscribeCloudKind | SynthesizeCloudKind,
  credentials: Record<string, string>,
  name: string
): string {
  const value = credentials[name]?.trim();
  if (!value) {
    throw speechError(
      provider,
      "INVALID_CONFIG",
      "连接凭据不完整，请检查配置。",
      false
    );
  }
  return value;
}

function optionalCredential(
  credentials: Record<string, string>,
  name: string
): string | undefined {
  const value = credentials[name]?.trim();
  return value || undefined;
}

function validateToken(
  provider: TranscribeCloudKind | SynthesizeCloudKind,
  value: string,
  description: string
): string {
  if (value.length > 200 || !/^[A-Za-z0-9._:-]+$/.test(value)) {
    throw speechError(
      provider,
      "INVALID_CONFIG",
      `${description}无效，请检查配置。`,
      false
    );
  }
  return value;
}

function googleModelResource(
  provider: TranscribeCloudKind | SynthesizeCloudKind,
  value: string,
  description: string
): string {
  const model = value.replace(/^models\//, "");
  validateToken(provider, model, description);
  return `models/${model}`;
}

function normalizeAudio(
  provider: TranscribeCloudKind,
  audio: Buffer,
  mime: string
): { audio: Buffer; mime: string } {
  if (!(audio instanceof Buffer) || audio.length === 0) {
    throw speechError(
      provider,
      "INVALID_AUDIO",
      "录音内容为空，请重新录制。",
      true
    );
  }
  if (audio.length > MAX_CLOUD_AUDIO_BYTES) {
    throw speechError(
      provider,
      "INVALID_AUDIO",
      "录音文件过大，请缩短回答后重试。",
      true
    );
  }
  if (typeof mime !== "string") {
    throw speechError(
      provider,
      "INVALID_AUDIO",
      "录音格式无法识别，请重新录制。",
      true
    );
  }
  const normalized = mime.split(";", 1)[0]!.trim().toLowerCase();
  if (!(normalized in AUDIO_EXTENSIONS)) {
    throw speechError(
      provider,
      "INVALID_AUDIO",
      "录音格式无法识别，请重新录制。",
      true
    );
  }
  return { audio, mime: normalized };
}

function synthesizeInput(
  provider: SynthesizeCloudKind,
  text: string,
  voice: string,
  defaultVoice: string
) {
  const normalizedText = text.trim();
  if (!normalizedText) {
    throw speechError(
      provider,
      "INVALID_INPUT",
      "没有问题文字可朗读。",
      true
    );
  }
  const normalizedVoice = voice.trim() || defaultVoice;
  return { text: normalizedText, voice: normalizedVoice };
}

async function providerFetch(
  provider: TranscribeCloudKind | SynthesizeCloudKind,
  input: string | URL,
  init: RequestInit,
  signal: AbortSignal
): Promise<Response> {
  assertNotAborted(provider, signal);
  try {
    return await fetch(input, { ...init, signal });
  } catch (error) {
    if (signal.aborted) {
      throw cancelledError(provider, signal);
    }
    if (error instanceof CloudSpeechError) {
      throw error;
    }
    throw speechError(
      provider,
      "UPSTREAM",
      "无法连接云服务，请稍后重试。",
      false
    );
  }
}

async function readBoundedResponse(
  provider: TranscribeCloudKind | SynthesizeCloudKind,
  response: Response,
  maximumBytes = MAX_JSON_RESPONSE_BYTES
): Promise<Buffer> {
  if (!response.body) {
    return Buffer.alloc(0);
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > maximumBytes) {
        await reader.cancel().catch(() => undefined);
        throw speechError(
          provider,
          "INVALID_RESPONSE",
          "云服务返回了无法识别的结果。",
          false
        );
      }
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    if (error instanceof CloudSpeechError) {
      throw error;
    }
    throw speechError(
      provider,
      "INVALID_RESPONSE",
      "云服务返回了无法识别的结果。",
      false
    );
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

async function responseError(
  provider: TranscribeCloudKind | SynthesizeCloudKind,
  response: Response
): Promise<CloudSpeechError> {
  let diagnostic = "";
  try {
    diagnostic = (await readBoundedResponse(provider, response, 64 * 1024))
      .toString("utf8")
      .toLowerCase();
  } catch {
    diagnostic = "";
  }
  // A schema error can list "audio" as an allowed value alongside INVALID_ARGUMENT.
  const invalidAudio =
    !diagnostic.includes("supported values:") &&
    /audio|recording|decode|decod|codec|media|file format|unsupported format/.test(
      diagnostic
    ) && /invalid|corrupt|decode|unsupported|format|process/.test(diagnostic);
  if (response.status === 402) {
    const message = provider === "google" && /prepayment credits are depleted/.test(diagnostic)
      ? "Google AI Studio 预付余额不足，请检查该项目的账单与预付余额。"
      : "服务余额不足或尚未开通计费，请检查账单。";
    return speechError(provider, "BILLING", message + "（HTTP 402）", false, 402);
  }
  if (response.status === 404) {
    return speechError(provider, "INVALID_CONFIG", "接口或模型不存在，请检查服务配置（HTTP 404）。", false, 404);
  }
  if (response.status === 401 || response.status === 403) {
    return speechError(
      provider,
      "AUTHENTICATION",
      "云服务鉴权失败，请检查连接配置。",
      false,
      response.status
    );
  }
  if (response.status === 408 || response.status === 504) {
    return speechError(
      provider,
      "TIMEOUT",
      "云服务请求超时，请稍后重试。",
      false,
      response.status
    );
  }
  if (response.status === 413) {
    return speechError(
      provider,
      "INVALID_AUDIO",
      "录音文件无法识别，请重新录制。",
      false,
      response.status
    );
  }
  if (response.status === 415 || response.status === 422) {
    return speechError(
      provider,
      "INVALID_AUDIO",
      "录音文件无法识别，请重新录制。",
      true,
      response.status
    );
  }
  if (response.status === 429) {
    return speechError(
      provider,
      "RATE_LIMIT",
      "云服务请求过于频繁，请稍后重试。",
      false,
      response.status
    );
  }
  if (response.status === 400 && invalidAudio) {
    return speechError(
      provider,
      "INVALID_AUDIO",
      "录音文件无法识别，请重新录制。",
      true,
      response.status
    );
  }
  if (response.status === 400) {
    return speechError(
      provider,
      "INVALID_CONFIG",
      "云服务拒绝了请求，请检查连接配置。",
      false,
      response.status
    );
  }
  return speechError(
    provider,
    "UPSTREAM",
    response.status >= 500
      ? "云服务暂时不可用，请稍后重试。"
      : "云服务无法完成请求，请稍后重试。",
    false,
    response.status
  );
}

async function requireOk(
  provider: TranscribeCloudKind | SynthesizeCloudKind,
  response: Response
): Promise<void> {
  if (!response.ok) {
    throw await responseError(provider, response);
  }
}

async function parseJsonResponse<T>(
  provider: TranscribeCloudKind | SynthesizeCloudKind,
  response: Response
): Promise<T> {
  const raw = await readBoundedResponse(provider, response);
  try {
    return JSON.parse(raw.toString("utf8")) as T;
  } catch {
    throw speechError(
      provider,
      "INVALID_RESPONSE",
      "云服务返回了无法识别的结果。",
      false
    );
  }
}

async function transcribeGroq(
  credentials: Record<string, string>,
  audio: Buffer,
  mime: string,
  signal: AbortSignal
): Promise<string> {
  const prepared = normalizeAudio("groq", audio, mime);
  const apiKey = requiredCredential("groq", credentials, "apiKey");
  const model = validateToken(
    "groq",
    optionalCredential(credentials, "model") ?? speechModel("groq", "asr", ""),
    "转写模型"
  );
  const language = optionalCredential(credentials, "language");
  if (
    language &&
    (language.length > 35 || !/^[A-Za-z0-9_-]+$/.test(language))
  ) {
    throw speechError(
      "groq",
      "INVALID_CONFIG",
      "转写语言无效，请检查配置。",
      false
    );
  }

  const form = new FormData();
  form.append("model", model);
  form.append("temperature", "0");
  form.append("response_format", "json");
  if (language) {
    form.append("language", language);
  }
  form.append(
    "file",
    new Blob([new Uint8Array(prepared.audio)], { type: prepared.mime }),
    `recording${AUDIO_EXTENSIONS[prepared.mime]}`
  );

  const response = await providerFetch(
    "groq",
    GROQ_TRANSCRIPTION_URL,
    {
      body: form,
      headers: { Authorization: `Bearer ${apiKey}` },
      method: "POST"
    },
    signal
  );
  await requireOk("groq", response);
  const parsed = await parseJsonResponse<{ text?: unknown }>("groq", response);
  if (typeof parsed.text !== "string") {
    throw speechError(
      "groq",
      "INVALID_RESPONSE",
      "云服务返回了无法识别的结果。",
      false
    );
  }
  const transcript = parsed.text.trim();
  if (!transcript) {
    throw speechError(
      "groq",
      "NO_SPEECH",
      "没有检测到可转写的语音。",
      true
    );
  }
  return transcript;
}

function tencentAudioFormat(mime: string): {
  needsConversion: boolean;
  voiceFormat: "aac" | "m4a" | "mp3" | "wav";
} {
  switch (mime) {
    case "audio/aac":
      return { needsConversion: false, voiceFormat: "aac" };
    case "audio/mp3":
    case "audio/mpeg":
      return { needsConversion: false, voiceFormat: "mp3" };
    case "audio/mp4":
    case "audio/x-m4a":
      return { needsConversion: false, voiceFormat: "m4a" };
    case "audio/wav":
    case "audio/x-wav":
      return { needsConversion: false, voiceFormat: "wav" };
    default:
      return { needsConversion: true, voiceFormat: "wav" };
  }
}

async function convertToWav(
  provider: TranscribeCloudKind,
  audio: Buffer,
  mime: string,
  signal: AbortSignal
): Promise<Buffer> {
  const directory = await mkdtemp(join(tmpdir(), "interviewall-cloud-speech-"));
  const inputPath = join(directory, `input${AUDIO_EXTENSIONS[mime] ?? ".audio"}`);
  const outputPath = join(directory, "output.wav");
  try {
    await writeFile(inputPath, audio);
    const executable = process.env.INTERVIEWALL_FFMPEG_PATH?.trim() || "ffmpeg";
    await execFileAsync(
      executable,
      [
        "-nostdin",
        "-y",
        "-v",
        "error",
        "-i",
        inputPath,
        "-map_metadata",
        "-1",
        "-vn",
        "-t",
        "600",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-c:a",
        "pcm_s16le",
        "-f",
        "wav",
        outputPath
      ],
      {
        maxBuffer: 2 * 1024 * 1024,
        signal,
        timeout: 35_000,
        windowsHide: true
      }
    );
    const output = await readFile(outputPath);
    if (
      output.length <= 44 ||
      output.subarray(0, 4).toString("ascii") !== "RIFF" ||
      output.subarray(8, 12).toString("ascii") !== "WAVE"
    ) {
      throw new Error("Invalid converted WAV");
    }
    return output;
  } catch (error) {
    if (signal.aborted) {
      throw cancelledError(provider, signal);
    }
    throw speechError(
      provider,
      "INVALID_AUDIO",
      "录音文件无法识别，请重新录制。",
      true
    );
  } finally {
    await rm(directory, { force: true, recursive: true }).catch(
      () => undefined
    );
  }
}

function sortedQuery(parameters: Record<string, string>): string {
  return Object.entries(parameters)
    .sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0
    )
    .map(
      ([key, value]) =>
        `${encodeURIComponent(key)}=${encodeURIComponent(value)}`
    )
    .join("&");
}

async function transcribeTencent(
  credentials: Record<string, string>,
  audio: Buffer,
  mime: string,
  signal: AbortSignal
): Promise<string> {
  const prepared = normalizeAudio("tencent", audio, mime);
  const appId = requiredCredential("tencent", credentials, "appId");
  if (!/^\d+$/.test(appId)) {
    throw speechError(
      "tencent",
      "INVALID_CONFIG",
      "腾讯云 AppID 无效，请检查配置。",
      false
    );
  }
  const secretId = requiredCredential("tencent", credentials, "secretId");
  const secretKey = requiredCredential("tencent", credentials, "secretKey");
  const engineType = validateToken(
    "tencent",
    optionalCredential(credentials, "engineType") ?? speechModel("tencent", "asr", ""),
    "腾讯云识别引擎"
  );
  const format = tencentAudioFormat(prepared.mime);
  const uploadedAudio = format.needsConversion
    ? await convertToWav("tencent", prepared.audio, prepared.mime, signal)
    : prepared.audio;
  const parameters = {
    convert_num_mode: "1",
    engine_type: engineType,
    filter_dirty: "0",
    filter_modal: "0",
    filter_punc: "0",
    first_channel_only: "1",
    secretid: secretId,
    speaker_diarization: "0",
    timestamp: String(Math.floor(Date.now() / 1_000)),
    voice_format: format.voiceFormat,
    word_info: "0"
  };
  const query = sortedQuery(parameters);
  const resourcePath = `${TENCENT_FLASH_PATH_PREFIX}${appId}`;
  const authorization = createHmac("sha1", secretKey)
    .update(`POST${TENCENT_FLASH_HOST}${resourcePath}?${query}`)
    .digest("base64");
  const response = await providerFetch(
    "tencent",
    `https://${TENCENT_FLASH_HOST}${resourcePath}?${query}`,
    {
      body: new Uint8Array(uploadedAudio),
      headers: {
        Authorization: authorization,
        "Content-Length": String(uploadedAudio.length),
        "Content-Type": "application/octet-stream"
      },
      method: "POST"
    },
    signal
  );
  await requireOk("tencent", response);
  const parsed = await parseJsonResponse<TencentFlashResponse>(
    "tencent",
    response
  );
  if (!Number.isInteger(parsed.code)) {
    throw speechError(
      "tencent",
      "INVALID_RESPONSE",
      "云服务返回了无法识别的结果。",
      false
    );
  }
  if (parsed.code !== 0) {
    if (parsed.code === 4002 || parsed.code === 4003 || parsed.code === 4005) {
      throw speechError(
        "tencent",
        "AUTHENTICATION",
        "腾讯云鉴权失败，请检查连接配置。",
        false
      );
    }
    if (parsed.code === 4004 || parsed.code === 4006) {
      throw speechError(
        "tencent",
        "RATE_LIMIT",
        "腾讯云请求过于频繁或额度不足，请稍后重试。",
        false
      );
    }
    if (
      parsed.code === 4007 ||
      parsed.code === 4011 ||
      parsed.code === 4012
    ) {
      throw speechError(
        "tencent",
        "INVALID_AUDIO",
        "录音文件无法识别，请重新录制。",
        true
      );
    }
    throw speechError(
      "tencent",
      "UPSTREAM",
      "腾讯云暂时无法完成转写，请稍后重试。",
      false
    );
  }
  if (!Array.isArray(parsed.flash_result)) {
    throw speechError(
      "tencent",
      "INVALID_RESPONSE",
      "云服务返回了无法识别的结果。",
      false
    );
  }
  const transcript = parsed.flash_result
    .map((result) => {
      if (
        typeof result === "object" &&
        result !== null &&
        typeof (result as { text?: unknown }).text === "string"
      ) {
        return (result as { text: string }).text.trim();
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
  if (!transcript) {
    throw speechError(
      "tencent",
      "NO_SPEECH",
      "没有检测到可转写的语音。",
      true
    );
  }
  return transcript;
}

function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
  assertNotAborted("google", signal);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, milliseconds);
    const abort = () => {
      clearTimeout(timer);
      reject(cancelledError("google", signal));
    };
    signal.addEventListener("abort", abort, { once: true });
  });
}

async function uploadGoogleFile(
  apiKey: string,
  audio: Buffer,
  mime: string,
  signal: AbortSignal
): Promise<GoogleUploadedFile> {
  const startResponse = await providerFetch(
    "google",
    `${GOOGLE_API_BASE_URL}/upload/v1beta/files`,
    {
      body: JSON.stringify({ file: { display_name: "interview-answer" } }),
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": apiKey,
        "X-Goog-Upload-Command": "start",
        "X-Goog-Upload-Header-Content-Length": String(audio.length),
        "X-Goog-Upload-Header-Content-Type": mime,
        "X-Goog-Upload-Protocol": "resumable"
      },
      method: "POST"
    },
    signal
  );
  await requireOk("google", startResponse);
  const uploadUrl = startResponse.headers.get("x-goog-upload-url");
  if (!uploadUrl) {
    throw speechError(
      "google",
      "INVALID_RESPONSE",
      "云端文件上传失败，请稍后重试。",
      false
    );
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(uploadUrl);
  } catch {
    throw speechError(
      "google",
      "INVALID_RESPONSE",
      "云端文件上传失败，请稍后重试。",
      false
    );
  }
  if (parsedUrl.protocol !== "https:") {
    throw speechError(
      "google",
      "INVALID_RESPONSE",
      "云端文件上传失败，请稍后重试。",
      false
    );
  }

  const uploadResponse = await providerFetch(
    "google",
    parsedUrl,
    {
      body: new Uint8Array(audio),
      headers: {
        "Content-Length": String(audio.length),
        "X-Goog-Upload-Command": "upload, finalize",
        "X-Goog-Upload-Offset": "0"
      },
      method: "POST"
    },
    signal
  );
  await requireOk("google", uploadResponse);
  const uploaded = await parseJsonResponse<{ file?: unknown }>(
    "google",
    uploadResponse
  );
  if (
    typeof uploaded.file !== "object" ||
    uploaded.file === null ||
    typeof (uploaded.file as { name?: unknown }).name !== "string" ||
    typeof (uploaded.file as { uri?: unknown }).uri !== "string"
  ) {
    throw speechError(
      "google",
      "INVALID_RESPONSE",
      "云端文件上传失败，请稍后重试。",
      false
    );
  }
  const uploadedFile = uploaded.file as GoogleUploadedFile;
  return {
    mimeType:
      typeof uploadedFile.mimeType === "string"
        ? uploadedFile.mimeType
        : mime,
    name: uploadedFile.name,
    state: uploadedFile.state,
    uri: uploadedFile.uri
  };
}

async function waitForGoogleFile(
  apiKey: string,
  uploaded: GoogleUploadedFile,
  signal: AbortSignal
): Promise<GoogleUploadedFile> {
  let file = uploaded;
  for (
    let attempt = 0;
    file.state === "PROCESSING" && attempt < 40;
    attempt += 1
  ) {
    await delay(250, signal);
    const metadataResponse = await providerFetch(
      "google",
      `${GOOGLE_API_BASE_URL}/v1beta/${encodeURI(file.name)}`,
      {
        headers: { "X-Goog-Api-Key": apiKey },
        method: "GET"
      },
      signal
    );
    await requireOk("google", metadataResponse);
    file = await parseJsonResponse<GoogleUploadedFile>(
      "google",
      metadataResponse
    );
  }
  if (file.state === "FAILED") {
    throw speechError(
      "google",
      "INVALID_AUDIO",
      "录音文件无法识别，请重新录制。",
      true
    );
  }
  if (file.state === "PROCESSING") {
    throw speechError(
      "google",
      "TIMEOUT",
      "云端文件处理超时，请稍后重试。",
      false
    );
  }
  return {
    mimeType: file.mimeType || uploaded.mimeType,
    name: file.name,
    state: file.state,
    uri: file.uri
  };
}

function interactionText(payload: GoogleInteractionResponse): string {
  if (typeof payload.output_text === "string") {
    return payload.output_text.trim();
  }
  const outputs = Array.isArray(payload.outputs) ? payload.outputs : [];
  const fromOutputs = outputs
    .filter(
      (item): item is GoogleInteractionOutput =>
        typeof item === "object" &&
        item !== null &&
        (item as GoogleInteractionOutput).type === "text" &&
        typeof (item as GoogleInteractionOutput).text === "string"
    )
    .map((item) => String(item.text).trim())
    .filter(Boolean);
  if (fromOutputs.length > 0) {
    return fromOutputs.join("\n");
  }
  const steps = Array.isArray(payload.steps) ? payload.steps : [];
  const fromSteps: string[] = [];
  for (const step of steps) {
    if (
      typeof step !== "object" ||
      step === null ||
      !Array.isArray((step as { content?: unknown }).content)
    ) {
      continue;
    }
    for (const item of (step as { content: unknown[] }).content) {
      if (
        typeof item === "object" &&
        item !== null &&
        (item as GoogleInteractionOutput).type === "text" &&
        typeof (item as GoogleInteractionOutput).text === "string"
      ) {
        fromSteps.push(String((item as GoogleInteractionOutput).text).trim());
      }
    }
  }
  return fromSteps.filter(Boolean).join("\n");
}

async function deleteGoogleFile(
  apiKey: string,
  file: GoogleUploadedFile
): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(
    () =>
      controller.abort(
        new DOMException("Google file cleanup timed out", "TimeoutError")
      ),
    GOOGLE_FILE_DELETE_TIMEOUT_MS
  );
  try {
    const response = await providerFetch(
      "google",
      `${GOOGLE_API_BASE_URL}/v1beta/${encodeURI(file.name)}`,
      {
        headers: { "X-Goog-Api-Key": apiKey },
        method: "DELETE"
      },
      controller.signal
    );
    await readBoundedResponse("google", response, 64 * 1024);
    if (!response.ok && response.status !== 404) {
      console.warn("Google 转写临时文件清理失败，HTTP %d。", response.status);
    }
  } catch {
    console.warn("Google 转写临时文件清理请求未完成。");
  } finally {
    clearTimeout(timer);
  }
}

async function transcribeGoogle(
  credentials: Record<string, string>,
  audio: Buffer,
  mime: string,
  signal: AbortSignal
): Promise<string> {
  const prepared = normalizeAudio("google", audio, mime);
  const apiKey = requiredCredential("google", credentials, "apiKey");
  const model = googleModelResource(
    "google",
    optionalCredential(credentials, "model") ?? GOOGLE_DEFAULT_ASR_MODEL,
    "Gemini 转写模型"
  );
  const file = await uploadGoogleFile(
    apiKey,
    prepared.audio,
    prepared.mime,
    signal
  );
  try {
    const readyFile = await waitForGoogleFile(apiKey, file, signal);
    const response = await providerFetch(
      "google",
      `${GOOGLE_API_BASE_URL}/v1beta/interactions`,
      {
        body: JSON.stringify({
          generation_config: {
            transcription_config: {
              language_codes: []
            }
          },
          input: [
            {
              uri: readyFile.uri,
              mime_type: prepared.mime,
              type: "audio"
            }
          ],
          model,
          store: false
        }),
        headers: {
          "Api-Revision": GOOGLE_API_REVISION,
          "Content-Type": "application/json",
          "X-Goog-Api-Key": apiKey
        },
        method: "POST"
      },
      signal
    );
    await requireOk("google", response);
    const parsed = await parseJsonResponse<GoogleInteractionResponse>(
      "google",
      response
    );
    const transcript = interactionText(parsed);
    if (!transcript) {
      throw speechError(
        "google",
        "NO_SPEECH",
        "没有检测到可转写的语音。",
        true
      );
    }
    return transcript;
  } finally {
    await deleteGoogleFile(apiKey, file);
  }
}

const EDGE_TOKEN_PREFIX =
  "Copyright (C) Microsoft Corporation. All rights reserved.";
const WINDOWS_EPOCH_SECONDS = 11_644_473_600n;

function rotateLeft16(value: number): number {
  return ((value << 16) | (value >>> 16)) >>> 0;
}

function edgeSwapTerm(
  word: number,
  key: number,
  multipliers: readonly [number, number, number]
): number {
  const sum =
    Math.imul(word, key) + Math.imul(rotateLeft16(word), multipliers[0]);
  const product = Math.imul(rotateLeft16(sum), multipliers[1]) >>> 0;
  return (
    Math.imul(rotateLeft16(product), multipliers[2]) +
    product
  ) >>> 0;
}

function edgeMixTerm(value: number, multipliers: readonly number[]): number {
  let mixed = value;
  for (const multiplier of multipliers) {
    mixed = Math.imul(rotateLeft16(mixed), multiplier) >>> 0;
  }
  return mixed;
}

function edgeChecksum(message: Buffer, digest: Buffer): Buffer {
  const firstKey = (digest.readUInt32LE(0) | 1) >>> 0;
  const secondKey = (digest.readUInt32LE(4) | 1) >>> 0;
  const padded = Buffer.alloc(Math.ceil(message.length / 8) * 8);
  message.copy(padded);
  let swapSum = 0;
  let lastSwap = 0;
  let mixed = 0;
  let mixSum = 0;
  for (let offset = 0; offset < padded.length; offset += 8) {
    const firstWord = padded.readUInt32LE(offset);
    const secondWord = padded.readUInt32LE(offset + 4);
    const firstSwap = edgeSwapTerm(firstWord, firstKey, [
      0xef0569fb, 0x76f50f34, 0xc3efea97
    ]);
    lastSwap = edgeSwapTerm(secondWord, secondKey, [
      0xc31713db, 0x1881ce3c, 0x35bd1ec9
    ]);
    swapSum = (swapSum + firstSwap + lastSwap) >>> 0;
    mixed = edgeMixTerm(Math.imul(mixed + firstWord, firstKey), [
      0xcf98b111, 0x87085b9f, 0x12ceb96d, 0x257e1d83
    ]);
    mixSum = (mixSum + mixed) >>> 0;
    mixed = edgeMixTerm(Math.imul(mixed + secondWord, secondKey), [
      0xa27416f5, 0xd38396ff, 0x7c932b89, 0xbfa49f69
    ]);
    mixSum = (mixSum + mixed) >>> 0;
  }
  const output = Buffer.alloc(8);
  output.writeUInt32LE((lastSwap ^ mixed) >>> 0, 0);
  output.writeUInt32LE((swapSum ^ mixSum) >>> 0, 4);
  return output;
}

function generateEdgeToken(now = new Date()): string {
  const seconds =
    BigInt(Math.floor(now.getTime() / 1_000)) + WINDOWS_EPOCH_SECONDS;
  const ticks = (seconds - (seconds % 300n)) * 10_000_000n;
  const message = Buffer.from(
    `${EDGE_TOKEN_PREFIX}${ticks}${EDGE_TRUSTED_CLIENT_TOKEN}`,
    "ascii"
  );
  const digest = createHash("sha256").update(message).digest();
  return `${edgeChecksum(message, digest).toString("hex")}-${digest.toString("hex")}`.toUpperCase();
}

function edgeFrame(headers: Record<string, string>, body: string): string {
  const lines = Object.entries({
    "X-Timestamp": new Date().toISOString(),
    ...headers
  }).map(([key, value]) => `${key}:${value}`);
  return `${lines.join("\r\n")}\r\n\r\n${body}`;
}

function escapeXml(value: string): string {
  return value.replace(/[<>&'"]/g, (character) => {
    switch (character) {
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case "&":
        return "&amp;";
      case "'":
        return "&apos;";
      default:
        return "&quot;";
    }
  });
}

function edgeSsml(text: string, voice: string): string {
  const languageParts = voice.split("-");
  const language =
    languageParts.length >= 2
      ? `${languageParts[0]}-${languageParts[1]}`
      : "en-US";
  return (
    "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' " +
    `xml:lang='${escapeXml(language)}'><voice name='${escapeXml(voice)}'>` +
    `<prosody pitch='+0Hz' rate='+0%' volume='+0%'>${escapeXml(text)}` +
    "</prosody></voice></speak>"
  );
}

function synthesizeEdge(
  text: string,
  voice: string,
  signal: AbortSignal
): Promise<{ audio: Buffer; mime: string }> {
  const prepared = synthesizeInput("edge", text, voice, EDGE_DEFAULT_VOICE);
  if (!/^[A-Za-z0-9._:-]+$/.test(prepared.voice)) {
    throw speechError(
      "edge",
      "INVALID_INPUT",
      "Edge 朗读音色无效。",
      true
    );
  }
  assertNotAborted("edge", signal);
  const connectionId = randomUUID().replaceAll("-", "");
  const muid = randomUUID().replaceAll("-", "").toUpperCase();
  const url =
    `${EDGE_WS_BASE_URL}?Ocp-Apim-Subscription-Key=${EDGE_TRUSTED_CLIENT_TOKEN}` +
    `&ConnectionId=${connectionId}` +
    `&Sec-MS-GEC=${generateEdgeToken()}` +
    `&Sec-MS-GEC-Version=2-${EDGE_CHROMIUM_VERSION}`;
  const socket = new WebSocket(url, {
    headers: {
      ...EDGE_HEADERS,
      Cookie: `muid=${muid};`
    }
  });
  socket.binaryType = "arraybuffer";

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let settled = false;
    let turnEnded = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    };
    const fail = (error: CloudSpeechError) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      socket.terminate();
      reject(error);
    };
    const succeed = () => {
      if (settled) {
        return;
      }
      if (chunks.length === 0) {
        fail(
          speechError(
            "edge",
            "INVALID_RESPONSE",
            "Edge 朗读服务没有返回音频。",
            false
          )
        );
        return;
      }
      settled = true;
      cleanup();
      resolve({ audio: Buffer.concat(chunks), mime: "audio/mpeg" });
    };
    const abort = () => fail(cancelledError("edge", signal));
    const timer = setTimeout(
      () =>
        fail(
          speechError(
            "edge",
            "TIMEOUT",
            "Edge 朗读请求超时，请稍后重试。",
            false
          )
        ),
      EDGE_TIMEOUT_MS
    );
    signal.addEventListener("abort", abort, { once: true });
    socket.onopen = () => {
      socket.send(
        edgeFrame(
          {
            "Content-Type": "application/json; charset=utf-8",
            Path: "speech.config"
          },
          JSON.stringify({
            context: {
              synthesis: {
                audio: {
                  metadataoptions: {
                    sentenceBoundaryEnabled: false,
                    wordBoundaryEnabled: false
                  },
                  outputFormat: EDGE_OUTPUT_FORMAT
                }
              }
            }
          })
        )
      );
      socket.send(
        edgeFrame(
          {
            "Content-Type": "application/ssml+xml",
            "X-RequestId": connectionId,
            Path: "ssml"
          },
          edgeSsml(prepared.text, prepared.voice)
        )
      );
    };
    socket.onmessage = (event) => {
      const data = event.data;
      if (typeof data === "string") {
        if (data.includes("Path:turn.end")) {
          turnEnded = true;
          socket.close();
        }
        return;
      }
      let bytes: Buffer;
      if (data instanceof ArrayBuffer) {
        bytes = Buffer.from(data);
      } else if (Array.isArray(data)) {
        bytes = Buffer.concat(data.map((part) => Buffer.from(part)));
      } else {
        bytes = Buffer.from(data);
      }
      if (bytes.length < 2) {
        return;
      }
      const headerLength = bytes.readUInt16BE(0);
      if (headerLength > bytes.length - 2) {
        return;
      }
      const headers = bytes
        .subarray(2, 2 + headerLength)
        .toString("utf8");
      if (headers.includes("Path:audio")) {
        const payload = bytes.subarray(2 + headerLength);
        if (payload.length > 0) {
          chunks.push(Buffer.from(payload));
        }
      }
    };
    socket.onerror = () =>
      fail(
        speechError(
          "edge",
          "UPSTREAM",
          "Edge 朗读服务暂时不可用，请稍后重试。",
          false
        )
      );
    socket.onclose = () => {
      if (!turnEnded) {
        fail(
          speechError(
            "edge",
            "INVALID_RESPONSE",
            "Edge 朗读服务连接提前中断，请稍后重试。",
            false
          )
        );
        return;
      }
      succeed();
    };
  });
}

function googleAudioOutput(
  payload: GoogleInteractionResponse
): { audio: Buffer; mime: string } | undefined {
  const direct = payload.output_audio;
  if (direct && typeof direct.data === "string") {
    const audio = decodeAudioData(direct.data);
    return {
      audio,
      mime:
        typeof direct.mime_type === "string" ? direct.mime_type : "audio/wav"
    };
  }
  const outputs = Array.isArray(payload.outputs) ? payload.outputs : [];
  for (const output of outputs) {
    if (
      typeof output === "object" &&
      output !== null &&
      (output as GoogleInteractionOutput).type === "audio" &&
      typeof (output as GoogleInteractionOutput).data === "string"
    ) {
      return {
        audio: decodeAudioData(
          (output as GoogleInteractionOutput).data as string
        ),
        mime:
          typeof (output as GoogleInteractionOutput).mime_type === "string"
            ? String((output as GoogleInteractionOutput).mime_type)
            : "audio/wav"
      };
    }
  }
  const steps = Array.isArray(payload.steps) ? payload.steps : [];
  for (const step of steps) {
    if (
      typeof step !== "object" ||
      step === null ||
      !Array.isArray((step as { content?: unknown }).content)
    ) {
      continue;
    }
    for (const output of (step as { content: unknown[] }).content) {
      if (
        typeof output === "object" &&
        output !== null &&
        (output as GoogleInteractionOutput).type === "audio" &&
        typeof (output as GoogleInteractionOutput).data === "string"
      ) {
        return {
          audio: decodeAudioData(
            (output as GoogleInteractionOutput).data as string
          ),
          mime:
            typeof (output as GoogleInteractionOutput).mime_type === "string"
              ? String((output as GoogleInteractionOutput).mime_type)
              : "audio/wav"
        };
      }
    }
  }
  return undefined;
}

function decodeAudioData(value: string): Buffer {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) {
    throw speechError(
      "google",
      "INVALID_RESPONSE",
      "Gemini 朗读服务返回了无法识别的结果。",
      false
    );
  }
  const audio = Buffer.from(value, "base64");
  if (audio.length === 0) {
    throw speechError(
      "google",
      "INVALID_RESPONSE",
      "Gemini 朗读服务没有返回音频。",
      false
    );
  }
  return audio;
}

async function synthesizeGoogle(
  credentials: Record<string, string>,
  text: string,
  voice: string,
  signal: AbortSignal
): Promise<{ audio: Buffer; mime: string }> {
  const prepared = synthesizeInput(
    "google",
    text,
    voice,
    GOOGLE_DEFAULT_VOICE
  );
  const apiKey = requiredCredential("google", credentials, "apiKey");
  const model = validateToken(
    "google",
    optionalCredential(credentials, "model") ?? GOOGLE_DEFAULT_TTS_MODEL,
    "Gemini 朗读模型"
  );
  validateToken("google", prepared.voice, "Gemini 朗读音色");
  const response = await providerFetch(
    "google",
    `${GOOGLE_API_BASE_URL}/v1beta/interactions`,
    {
      body: JSON.stringify({
        generation_config: {
          speech_config: [{ voice: prepared.voice }]
        },
        input: [
          {
            content: [
              {
                text: prepared.text,
                type: "text"
              }
            ],
            type: "user_input"
          }
        ],
        model,
        response_format: {
          mime_type: "audio/wav",
          type: "audio"
        },
        store: false
      }),
      headers: {
        "Api-Revision": GOOGLE_API_REVISION,
        "Content-Type": "application/json",
        "X-Goog-Api-Key": apiKey
      },
      method: "POST"
    },
    signal
  );
  await requireOk("google", response);
  const parsed = await parseJsonResponse<GoogleInteractionResponse>(
    "google",
    response
  );
  const output = googleAudioOutput(parsed);
  if (!output) {
    throw speechError(
      "google",
      "INVALID_RESPONSE",
      "Gemini 朗读服务没有返回音频。",
      false
    );
  }
  return output;
}

export async function transcribeCloud(
  kind: TranscribeCloudKind,
  credentials: Record<string, string>,
  audio: Buffer,
  mime: string,
  signal: AbortSignal
): Promise<string> {
  switch (kind) {
    case "tencent":
      return transcribeTencent(credentials, audio, mime, signal);
    case "groq":
      return transcribeGroq(credentials, audio, mime, signal);
    case "google":
      return transcribeGoogle(credentials, audio, mime, signal);
    default:
      throw speechError(
        "groq",
        "INVALID_CONFIG",
        "转写连接类型无效，请检查配置。",
        false
      );
  }
}

export async function synthesizeCloud(
  kind: SynthesizeCloudKind,
  credentials: Record<string, string>,
  text: string,
  voice: string,
  signal: AbortSignal
): Promise<{ audio: Buffer; mime: string }> {
  switch (kind) {
    case "edge":
      return synthesizeEdge(text, voice, signal);
    case "google":
      return synthesizeGoogle(credentials, text, voice, signal);
    default:
      throw speechError(
        "edge",
        "INVALID_CONFIG",
        "朗读连接类型无效，请检查配置。",
        false
      );
  }
}
