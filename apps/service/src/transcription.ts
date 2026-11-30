import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  unlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve
} from "node:path";
import { promisify } from "node:util";

import type {
  SaveTranscriptRequest,
  SaveVoiceSettingsRequest,
  TranscriptionBackendKind,
  UploadRecordingInput,
  VoiceAnswerTiming,
  VoiceDraft,
  VoiceDraftStatus,
  VoiceSettings
} from "../../../packages/contracts/src/index.js";
import type { LocalDatabase } from "./db.js";
import { startExternalTaskWatch } from "./external-task-watch.js";
import {
  SpeechError,
  type LocalSpeechConfig,
  type SpeechConnections
} from "./speech-connections.js";
import { readClock, type Clock } from "./timing.js";

const execFileAsync = promisify(execFile);

export const AUDIO_DRAFT_TTL_MS = 24 * 60 * 60 * 1_000;
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
export const MAX_RECORDING_DURATION_MS = 10 * 60 * 1_000;
export const DEFAULT_TRANSCRIPTION_TIMEOUT_MS = 45_000;
export const MIN_TRANSCRIPTION_TIMEOUT_MS = 50;
export const MAX_TRANSCRIPTION_TIMEOUT_MS = 120_000;
export const DEFAULT_VOICE_SWEEP_INTERVAL_MS = 60_000;
export const MAX_TRANSCRIPTION_RESPONSE_BYTES = 1024 * 1024;
const AUDIO_CONVERSION_TIMEOUT_PADDING_MS = 5_000;
const AUDIO_ORPHAN_GRACE_MS = 15 * 60 * 1_000;
const SERVICE_AUDIO_FILE_PATTERN =
  /^voice_[a-z0-9_-]+\.(?:webm|ogg|m4a|wav|mp3)$/i;

const ALLOWED_AUDIO_TYPES = new Set([
  "audio/webm",
  "audio/ogg",
  "audio/mp4",
  "audio/wav",
  "audio/x-wav",
  "audio/mpeg",
  "audio/mp3"
]);

const AUDIO_EXTENSIONS: Record<string, string> = {
  "audio/webm": ".webm",
  "audio/ogg": ".ogg",
  "audio/mp4": ".m4a",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/mpeg": ".mp3",
  "audio/mp3": ".mp3"
};
const ALLOWED_AUDIO_FILE_EXTENSIONS = new Set(
  Object.values(AUDIO_EXTENSIONS)
);

const SYSTEM_SPEECH_SCRIPT = String.raw`
param(
  [Parameter(Mandatory = $true)][string]$WavePath,
  [Parameter(Mandatory = $true)][string]$Culture,
  [Parameter(Mandatory = $true)][string]$OutputPath
)
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Speech
$cultureInfo = [System.Globalization.CultureInfo]::GetCultureInfo($Culture)
$engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine($cultureInfo)
$script:recognized = New-Object System.Collections.Generic.List[string]
try {
  $engine.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
  $engine.SetInputToWaveFile($WavePath)
  while ($true) {
    try {
      $result = $engine.Recognize()
    } catch [System.InvalidOperationException] {
      break
    }
    if ($null -eq $result) {
      break
    }
    if (-not [string]::IsNullOrWhiteSpace($result.Text)) {
      $script:recognized.Add($result.Text)
    }
  }
  $json = ConvertTo-Json -Compress -InputObject @($script:recognized)
  [System.IO.File]::WriteAllText(
    $OutputPath,
    $json,
    [System.Text.UTF8Encoding]::new($false)
  )
} finally {
  $engine.Dispose()
}
`;

interface VoiceSettingsRow {
  backend: TranscriptionBackendKind;
  endpoint: string | null;
  language: string;
  timeout_ms: number;
}

interface VoiceDraftRow {
  transcription_provider: string | null;
  id: string;
  round_id: string;
  prompt_id: string;
  request_id: string;
  request_hash: string;
  status: VoiceDraftStatus;
  revision: number;
  content_type: string;
  audio_bytes: number;
  recording_duration_ms: number;
  audio_available: number;
  audio_file_name: string | null;
  transcript: string;
  recording_start_wait_ms: number;
  upload_ms: number;
  transcription_ms: number;
  calibration_ms: number;
  confirmation_ms: number;
  last_error: string | null;
  transcription_token: string | null;
  transcription_claimed_at: number | null;
  audio_delete_pending: number;
  recording_started_at: number | null;
  recording_stopped_at: number | null;
  upload_started_at: number | null;
  uploaded_at: number;
  transcribed_at: number | null;
  last_saved_at: number | null;
  expires_at: number;
  submitted_at: number | null;
  created_at: number;
  updated_at: number;
}

interface PromptContextRow {
  prompt_id: string;
  prompt_status: "awaiting" | "answered" | "skipped" | "unanswered";
  round_id: string;
  shown_at: number | null;
  prompt_paused_total_ms: number;
  prompt_paused_at: number | null;
  current_prompt_id: string | null;
  round_status:
    | "awaiting_intro"
    | "awaiting_answer"
    | "paused"
    | "generating"
    | "needs_retry"
    | "ended";
}

interface PauseRow {
  started_at: number;
  ended_at: number | null;
}

interface PreparedVoiceAnswer {
  text: string;
  timing: VoiceAnswerTiming;
  audioDrafts: AudioDeletionTarget[];
}

interface AudioDeletionTarget {
  id: string;
  fileName: string | null;
}

export interface AudioFileRemovalCandidate {
  draftId: string;
  fileName: string;
}

export interface AudioFileRemovalSkipped
  extends AudioFileRemovalCandidate {
  reason:
    | "draft_not_found"
    | "binding_mismatch"
    | "extension_not_allowed"
    | "path_not_owned"
    | "still_referenced"
    | "file_missing"
    | "unlink_failed";
}

export interface AudioFileRemovalResult {
  removed: AudioFileRemovalCandidate[];
  skipped: AudioFileRemovalSkipped[];
}

export interface VoiceDraftStoreOptions {
  speech?: SpeechConnections;
  ownerId: string;
  /** The physical workspace path used to open the database. */
  dataDir: string;
  settings: VoiceSettingsStore;
  now?: Clock;
  newId?: () => string;
  sweepIntervalMs?: number;
  beforeUploadCommit?: () => Promise<void>;
  removeOrphanAudioFile?: (path: string) => Promise<void>;
}

export type TranscriptionServiceErrorCode =
  | "INVALID_VOICE_INPUT"
  | "VOICE_DRAFT_NOT_FOUND"
  | "VOICE_DRAFT_CONFLICT"
  | "VOICE_DRAFT_NOT_CURRENT"
  | "VOICE_AUDIO_EXPIRED"
  | "VOICE_AUDIO_UNAVAILABLE"
  | "VOICE_FORMAT_UNSUPPORTED"
  | "VOICE_TRANSCRIPTION_FAILED"
  | "TRANSCRIPTION_TIMEOUT"
  | "REQUEST_ID_REUSED";

export class TranscriptionServiceError extends Error {
  constructor(
    readonly status: number,
    readonly code: TranscriptionServiceErrorCode,
    message: string,
    readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "TranscriptionServiceError";
  }
}

class TranscriptionTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TranscriptionTimeoutError";
  }
}

function assertNonEmpty(
  value: unknown,
  field: string
): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TranscriptionServiceError(
      400,
      "INVALID_VOICE_INPUT",
      `${field} must be a non-empty string`
    );
  }
}

function assertRequestId(value: unknown): asserts value is string {
  assertNonEmpty(value, "requestId");
  if (value.length > 200) {
    throw new TranscriptionServiceError(
      400,
      "INVALID_VOICE_INPUT",
      "requestId must not exceed 200 characters"
    );
  }
}

function normalizeContentType(value: unknown): string {
  assertNonEmpty(value, "contentType");
  const normalized = value.split(";", 1)[0]!.trim().toLowerCase();
  if (!ALLOWED_AUDIO_TYPES.has(normalized)) {
    throw new TranscriptionServiceError(
      415,
      "VOICE_FORMAT_UNSUPPORTED",
      "Unsupported recording format"
    );
  }
  return normalized;
}

function startsWithBytes(bytes: Uint8Array, signature: readonly number[]): boolean {
  return signature.every((value, index) => bytes[index] === value);
}

function isStructurallyValidWav(bytes: Uint8Array): boolean {
  if (
    bytes.length < 44 ||
    Buffer.from(bytes.subarray(0, 4)).toString("ascii") !== "RIFF" ||
    Buffer.from(bytes.subarray(8, 12)).toString("ascii") !== "WAVE"
  ) {
    return false;
  }
  const view = Buffer.from(bytes);
  const declaredSize = view.readUInt32LE(4);
  if (declaredSize < 36 || declaredSize + 8 > bytes.length) {
    return false;
  }
  let offset = 12;
  let hasFormat = false;
  let hasAudioData = false;
  while (offset + 8 <= bytes.length) {
    const chunkId = view.subarray(offset, offset + 4).toString("ascii");
    const chunkSize = view.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkSize;
    if (dataEnd > bytes.length) {
      return false;
    }
    if (chunkId === "fmt ") {
      if (chunkSize < 16) {
        return false;
      }
      const format = view.readUInt16LE(dataStart);
      const channels = view.readUInt16LE(dataStart + 2);
      const sampleRate = view.readUInt32LE(dataStart + 4);
      const blockAlign = view.readUInt16LE(dataStart + 12);
      const bitsPerSample = view.readUInt16LE(dataStart + 14);
      if (
        (format !== 1 && format !== 0xfffe) ||
        channels < 1 ||
        sampleRate < 1 ||
        blockAlign < 1 ||
        bitsPerSample < 1
      ) {
        return false;
      }
      hasFormat = true;
    } else if (chunkId === "data") {
      if (chunkSize === 0) {
        return false;
      }
      hasAudioData = true;
    }
    offset = dataEnd + (chunkSize % 2);
  }
  return hasFormat && hasAudioData;
}

function isStructurallyValidWebm(bytes: Uint8Array): boolean {
  if (
    bytes.length < 32 ||
    !startsWithBytes(bytes, [0x1a, 0x45, 0xdf, 0xa3])
  ) {
    return false;
  }
  const view = Buffer.from(bytes);
  return (
    view.indexOf("webm", 4, "ascii") >= 0 &&
    (view.indexOf("A_OPUS", 0, "ascii") >= 0 ||
      view.indexOf("A_VORBIS", 0, "ascii") >= 0)
  );
}

function isStructurallyValidOgg(bytes: Uint8Array): boolean {
  if (
    bytes.length < 28 ||
    Buffer.from(bytes.subarray(0, 4)).toString("ascii") !== "OggS"
  ) {
    return false;
  }
  const segmentCount = bytes[26]!;
  const segmentTableEnd = 27 + segmentCount;
  if (segmentTableEnd > bytes.length) {
    return false;
  }
  let payloadBytes = 0;
  for (let index = 0; index < segmentCount; index += 1) {
    payloadBytes += bytes[27 + index]!;
  }
  if (payloadBytes === 0 || segmentTableEnd + payloadBytes > bytes.length) {
    return false;
  }
  const packet = Buffer.from(bytes.subarray(segmentTableEnd)).toString(
    "latin1"
  );
  return packet.includes("OpusHead") || packet.includes("\u0001vorbis");
}

function isStructurallyValidMp4(bytes: Uint8Array): boolean {
  if (bytes.length < 12) {
    return false;
  }
  const view = Buffer.from(bytes);
  const boxSize = view.readUInt32BE(0);
  return (
    boxSize >= 12 &&
    boxSize <= bytes.length &&
    view.subarray(4, 8).toString("ascii") === "ftyp"
  );
}

function assertAudioContainer(bytes: Uint8Array, contentType: string): void {
  let valid = false;
  if (contentType === "audio/wav" || contentType === "audio/x-wav") {
    valid = isStructurallyValidWav(bytes);
  } else if (contentType === "audio/webm") {
    valid = isStructurallyValidWebm(bytes);
  } else if (contentType === "audio/ogg") {
    valid = isStructurallyValidOgg(bytes);
  } else if (contentType === "audio/mp4") {
    valid = isStructurallyValidMp4(bytes);
  } else if (contentType === "audio/mpeg" || contentType === "audio/mp3") {
    valid =
      (bytes.length >= 3 &&
        Buffer.from(bytes.subarray(0, 3)).toString("ascii") === "ID3") ||
      (bytes.length >= 2 &&
        bytes[0] === 0xff &&
        (bytes[1]! & 0xe0) === 0xe0);
  }
  if (!valid) {
    throw new TranscriptionServiceError(
      415,
      "VOICE_FORMAT_UNSUPPORTED",
      "Audio bytes do not match the declared recording format"
    );
  }
}

function validateStandardWav(bytes: Uint8Array): void {
  if (
    bytes.length < 44 ||
    Buffer.from(bytes.subarray(0, 4)).toString("ascii") !== "RIFF" ||
    Buffer.from(bytes.subarray(8, 12)).toString("ascii") !== "WAVE"
  ) {
    throw new Error("Converted audio is not a WAV container");
  }
  const view = Buffer.from(bytes);
  const channels = view.readUInt16LE(22);
  const sampleRate = view.readUInt32LE(24);
  const byteRate = view.readUInt32LE(28);
  const bitsPerSample = view.readUInt16LE(34);
  const dataSize = view.readUInt32LE(40);
  if (
    channels !== 1 ||
    sampleRate !== 16_000 ||
    byteRate !== 32_000 ||
    bitsPerSample !== 16
  ) {
    throw new Error("Converted audio is not 16 kHz mono PCM");
  }
  const durationMs = (dataSize / byteRate) * 1_000;
  if (
    dataSize > bytes.length - 44 ||
    durationMs > MAX_RECORDING_DURATION_MS + 1_000
  ) {
    throw new Error("Converted audio exceeds the recording duration limit");
  }
}

function normalizeLanguage(value: unknown): string {
  assertNonEmpty(value, "language");
  const language = value.trim();
  if (language.length > 35 || !/^[A-Za-z0-9_-]+$/.test(language)) {
    throw new TranscriptionServiceError(
      400,
      "INVALID_VOICE_INPUT",
      "language must be a short locale identifier"
    );
  }
  return language;
}

function normalizeTimeout(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < MIN_TRANSCRIPTION_TIMEOUT_MS ||
    value > MAX_TRANSCRIPTION_TIMEOUT_MS
  ) {
    throw new TranscriptionServiceError(
      400,
      "INVALID_VOICE_INPUT",
      `timeoutMs must be an integer from ${MIN_TRANSCRIPTION_TIMEOUT_MS} to ${MAX_TRANSCRIPTION_TIMEOUT_MS}`
    );
  }
  return value;
}

async function convertAudioToStandardWav(input: {
  inputPath: string;
  outputPath: string;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<void> {
  const ffmpeg = process.env.INTERVIEWALL_FFMPEG_PATH?.trim() || "ffmpeg";
  const conversionTimeoutMs = Math.max(
    5_000,
    Math.min(input.timeoutMs, 30_000)
  );
  await execFileAsync(
    ffmpeg,
    [
      "-nostdin",
      "-y",
      "-v",
      "error",
      "-i",
      input.inputPath,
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
      input.outputPath
    ],
    {
      maxBuffer: 2 * 1024 * 1024,
      signal: input.signal,
      timeout: conversionTimeoutMs + AUDIO_CONVERSION_TIMEOUT_PADDING_MS,
      windowsHide: true
    }
  );
  const outputStat = await stat(input.outputPath);
  if (outputStat.size <= 0 || outputStat.size > MAX_AUDIO_BYTES) {
    throw new Error("Converted audio exceeds the audio byte limit");
  }
  validateStandardWav(await readFile(input.outputPath));
}

function normalizeLoopbackEndpoint(value: unknown): string {
  assertNonEmpty(value, "endpoint");
  let endpoint: URL;
  try {
    endpoint = new URL(value);
  } catch {
    throw new TranscriptionServiceError(
      400,
      "INVALID_VOICE_INPUT",
      "endpoint must be a valid URL"
    );
  }
  if (
    endpoint.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "::1", "[::1]"].includes(
      endpoint.hostname
    ) ||
    endpoint.username ||
    endpoint.password
  ) {
    throw new TranscriptionServiceError(
      400,
      "INVALID_VOICE_INPUT",
      "Whisper endpoint must be a loopback HTTP URL"
    );
  }
  return endpoint.toString();
}

function defaultSettings(now: number): VoiceSettingsRow {
  const windows = process.platform === "win32";
  return {
    backend: windows ? "system_speech" : "whisper_http",
    endpoint: windows ? null : "http://127.0.0.1:8080/inference",
    language: windows ? "zh-CN" : "zh",
    timeout_ms: DEFAULT_TRANSCRIPTION_TIMEOUT_MS
  };
}

function settingsAvailability(
  settings: VoiceSettingsRow
): Pick<VoiceSettings, "available" | "message"> {
  if (settings.backend === "system_speech") {
    return process.platform === "win32"
      ? {
          available: true,
          message:
            "使用 Windows 本地 System.Speech；识别质量因设备与语言包而异，文字可编辑。"
        }
      : {
          available: false,
          message: "System.Speech 仅在 Windows 上可用。"
        };
  }
  return {
    available: settings.endpoint !== null,
    message:
      "使用本机回环 whisper.cpp HTTP 服务；超时后可重试同一录音。"
  };
}

export class VoiceSettingsStore {
  constructor(
    private readonly database: LocalDatabase,
    private readonly ownerId: string,
    private readonly now: Clock
  ) {
    const nowValue = readClock(this.now);
    this.database.transaction((database) => {
      const existing = database
        .prepare("SELECT 1 AS found FROM voice_settings WHERE owner_id = ?")
        .get(this.ownerId);
      if (existing) {
        return;
      }
      const settings = defaultSettings(nowValue);
      database
        .prepare(`
          INSERT INTO voice_settings (
            owner_id,
            backend,
            endpoint,
            language,
            timeout_ms,
            updated_at
          )
          VALUES (?, ?, ?, ?, ?, ?)
        `)
        .run(
          this.ownerId,
          settings.backend,
          settings.endpoint,
          settings.language,
          settings.timeout_ms,
          nowValue
        );
    });
  }

  read(): VoiceSettings {
    const row = this.requireRow();
    return {
      backend: row.backend,
      endpoint: row.endpoint,
      language: row.language,
      timeoutMs: row.timeout_ms,
      ...settingsAvailability(row)
    };
  }

  normalize(input: SaveVoiceSettingsRequest): LocalSpeechConfig {
    if (
      input.backend !== "whisper_http" &&
      input.backend !== "system_speech"
    ) {
      throw new TranscriptionServiceError(
        400,
        "INVALID_VOICE_INPUT",
        "backend must be whisper_http or system_speech"
      );
    }
    const language = normalizeLanguage(input.language);
    const timeoutMs = normalizeTimeout(input.timeoutMs);
    const endpoint =
      input.backend === "whisper_http"
        ? normalizeLoopbackEndpoint(
            input.endpoint ?? "http://127.0.0.1:8080/inference"
          )
        : null;
    return {
      backend: input.backend,
      endpoint,
      language,
      timeoutMs
    };
  }

  describe(
    config: LocalSpeechConfig
  ): Pick<VoiceSettings, "available" | "message"> {
    return settingsAvailability({
      backend: config.backend,
      endpoint: config.endpoint,
      language: config.language,
      timeout_ms: config.timeoutMs
    });
  }

  save(input: SaveVoiceSettingsRequest): VoiceSettings {
    const config = this.normalize(input);
    const now = readClock(this.now);
    this.database.transaction((database) => {
      database
        .prepare(`
          UPDATE voice_settings
          SET backend = ?, endpoint = ?, language = ?, timeout_ms = ?, updated_at = ?
          WHERE owner_id = ?
        `)
        .run(
          config.backend,
          config.endpoint,
          config.language,
          config.timeoutMs,
          now,
          this.ownerId
        );
      database
        .prepare(`
          UPDATE speech_connections
          SET
            local_backend = ?,
            local_endpoint = ?,
            local_language = ?,
            local_timeout_ms = ?
          WHERE id = 'local-default'
            AND category = 'asr'
            AND kind = 'local'
        `)
        .run(
          config.backend,
          config.endpoint,
          config.language,
          config.timeoutMs
        );
    });
    return this.read();
  }

  async transcribe(
    audio: Buffer,
    mime: string,
    signal: AbortSignal
  ): Promise<string> {
    const settings = this.read();
    return this.transcribeConfigured(
      {
        backend: settings.backend,
        endpoint: settings.endpoint,
        language: settings.language,
        timeoutMs: settings.timeoutMs
      },
      audio,
      mime,
      signal
    );
  }

  async transcribeConfigured(
    config: LocalSpeechConfig,
    audio: Buffer,
    mime: string,
    signal: AbortSignal
  ): Promise<string> {
    const availability = this.describe(config);
    if (!availability.available) {
      throw new SpeechError(availability.message, 409);
    }
    const contentType = normalizeContentType(mime);
    const directory = await mkdtemp(
      join(tmpdir(), "interviewall-local-transcription-")
    );
    try {
      const inputPath = join(
        directory,
        `input${AUDIO_EXTENSIONS[contentType] ?? ".audio"}`
      );
      await writeFile(inputPath, audio);
      if (config.backend === "system_speech") {
        return await transcribeSystemSpeechFile({
          inputPath,
          language: config.language,
          signal,
          timeoutMs: config.timeoutMs
        });
      }
      if (!config.endpoint) {
        throw new SpeechError("whisper.cpp HTTP 地址尚未配置。", 409);
      }
      const wavPath = join(directory, "recording.wav");
      await convertAudioToStandardWav({
        inputPath,
        outputPath: wavPath,
        signal,
        timeoutMs: config.timeoutMs
      });
      return await transcribeWithWhisperHttp({
        bytes: await readFile(wavPath),
        contentType: "audio/wav",
        endpoint: config.endpoint,
        language: config.language,
        signal,
        timeoutMs: config.timeoutMs
      });
    } finally {
      await rm(directory, { force: true, recursive: true }).catch(
        () => undefined
      );
    }
  }

  private requireRow(): VoiceSettingsRow {
    const row = this.database.connection
      .prepare(`
        SELECT backend, endpoint, language, timeout_ms
        FROM voice_settings
        WHERE owner_id = ?
      `)
      .get(this.ownerId) as VoiceSettingsRow | undefined;
    if (!row) {
      throw new Error("Voice settings are unavailable");
    }
    return row;
  }
}

function hashRequest(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(value), "utf8")
    .digest("hex");
}

function mapDraft(row: VoiceDraftRow): VoiceDraft {
  return {
    transcriptionProvider: row.transcription_provider,
    id: row.id,
    roundId: row.round_id,
    promptId: row.prompt_id,
    requestId: row.request_id,
    status: row.status,
    revision: row.revision,
    contentType: row.content_type,
    audioBytes: row.audio_bytes,
    recordingDurationMs: row.recording_duration_ms,
    audioAvailable: row.audio_available === 1,
    transcript: row.transcript,
    timings: {
      recordingStartWaitMs: row.recording_start_wait_ms,
      recordedMs: row.recording_duration_ms,
      uploadMs: row.upload_ms,
      transcriptionMs: row.transcription_ms,
      calibrationMs: row.calibration_ms,
      confirmationMs: row.confirmation_ms
    },
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at
  };
}

function readPauses(
  database: LocalDatabase["connection"],
  promptId: string,
  ownerId: string,
  start: number,
  end: number
): PauseRow[] {
  if (end <= start) {
    return [];
  }
  return database
    .prepare(`
      SELECT started_at, ended_at
      FROM round_prompt_pauses
      WHERE prompt_id = ? AND owner_id = ?
        AND started_at < ?
        AND (ended_at IS NULL OR ended_at > ?)
      ORDER BY started_at ASC
    `)
    .all(promptId, ownerId, end, start) as unknown as PauseRow[];
}

function pausedBetween(
  database: LocalDatabase["connection"],
  promptId: string,
  ownerId: string,
  start: number,
  end: number
): number {
  return readPauses(database, promptId, ownerId, start, end).reduce(
    (total, pause) =>
      total +
      Math.max(
        0,
        Math.min(end, pause.ended_at ?? end) -
          Math.max(start, pause.started_at)
      ),
    0
  );
}

function elapsedWithoutPauses(
  database: LocalDatabase["connection"],
  promptId: string,
  ownerId: string,
  start: number,
  end: number
): number {
  return Math.max(
    0,
    end - start - pausedBetween(database, promptId, ownerId, start, end)
  );
}

function parseSystemSpeechOutput(stdout: string): string {
  const value = stdout.trim();
  if (value.length === 0) {
    return "";
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return value;
  }
  if (typeof parsed === "string") {
    return parsed.trim();
  }
  if (Array.isArray(parsed)) {
    return parsed
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean)
      .join(" ");
  }
  return "";
}

export async function transcribeSystemSpeechFile(input: {
  inputPath: string;
  language: string;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<string> {
  const language = normalizeLanguage(input.language);
  const timeoutMs = normalizeTimeout(input.timeoutMs);
  const directory = await mkdtemp(join(tmpdir(), "interviewall-system-speech-"));
  const wavPath = join(directory, "recording-16k-mono.wav");
  const scriptPath = join(directory, "recognize.ps1");
  const outputPath = join(directory, "recognized.json");
  try {
    await writeFile(scriptPath, SYSTEM_SPEECH_SCRIPT, "utf8");
    await convertAudioToStandardWav({
      inputPath: input.inputPath,
      outputPath: wavPath,
      timeoutMs,
      signal: input.signal
    });
    const powershell =
      process.env.INTERVIEWALL_POWERSHELL_PATH?.trim() || "powershell.exe";
    await execFileAsync(
      powershell,
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-File",
        scriptPath,
        "-WavePath",
        wavPath,
        "-Culture",
        language,
        "-OutputPath",
        outputPath
      ],
      {
        maxBuffer: 2 * 1024 * 1024,
        signal: input.signal,
        timeout: timeoutMs + 5_000,
        windowsHide: true
      }
    );
    return parseSystemSpeechOutput(await readFile(outputPath, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/timed? ?out/i.test(message)) {
      throw new TranscriptionTimeoutError(
        "System.Speech transcription timeout"
      );
    }
    throw new Error(`System.Speech transcription failed: ${message}`);
  } finally {
    await rm(directory, { force: true, recursive: true }).catch(
      () => undefined
    );
  }
}

async function readBoundedResponse(response: Response): Promise<Uint8Array> {
  if (!response.body) {
    return new Uint8Array();
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      totalBytes += value.byteLength;
      if (totalBytes > MAX_TRANSCRIPTION_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error("Whisper response exceeded 1 MiB");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

export async function transcribeWithWhisperHttp(input: {
  endpoint: string;
  bytes: Uint8Array;
  contentType: string;
  language: string;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<string> {
  const endpoint = normalizeLoopbackEndpoint(input.endpoint);
  const contentType = normalizeContentType(input.contentType);
  const language = normalizeLanguage(input.language);
  const timeoutMs = normalizeTimeout(input.timeoutMs);
  const form = new FormData();
  form.append(
    "file",
    new Blob([new Uint8Array(input.bytes)], { type: contentType }),
    `recording${AUDIO_EXTENSIONS[contentType] ?? ".audio"}`
  );
  form.append("response_format", "json");
  form.append("temperature", "0");
  form.append("language", language);

  if (input.signal?.aborted) {
    throw new DOMException(
      "Whisper HTTP transcription was cancelled",
      "AbortError"
    );
  }
  const controller = new AbortController();
  let timedOut = false;
  const abortFromCaller = () => {
    controller.abort(input.signal?.reason);
  };
  input.signal?.addEventListener("abort", abortFromCaller, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const response = await fetch(endpoint, {
      body: form,
      method: "POST",
      redirect: "error",
      signal: controller.signal
    });
    const raw = new TextDecoder().decode(await readBoundedResponse(response));
    if (!response.ok) {
      throw new Error(`Whisper HTTP returned ${response.status}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("Whisper HTTP response was not valid JSON");
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed) ||
      typeof (parsed as { text?: unknown }).text !== "string"
    ) {
      throw new Error("Whisper HTTP response did not contain text");
    }
    return (parsed as { text: string }).text;
  } catch (error) {
    if (timedOut) {
      throw new TranscriptionTimeoutError(
        "Whisper HTTP transcription timeout"
      );
    }
    throw error;
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", abortFromCaller);
  }
}

export class VoiceDraftStore {
  private readonly now: Clock;
  private readonly newId: () => string;
  private readonly audioDirectory: string;
  private readonly activeTranscriptions = new Map<string, Promise<VoiceDraft>>();
  private readonly transcriptionControllers = new Map<
    string,
    AbortController
  >();
  private readonly sweepIntervalMs: number;
  private readonly speech?: SpeechConnections;
  private readonly beforeUploadCommit:
    | (() => Promise<void>)
    | undefined;
  private readonly removeOrphanAudioFile: (path: string) => Promise<void>;
  private sweepTimer: ReturnType<typeof setInterval> | undefined;
  private closed = false;

  constructor(
    private readonly database: LocalDatabase,
    private readonly ownerId: string,
    private readonly settings: VoiceSettingsStore,
    options: Omit<VoiceDraftStoreOptions, "ownerId" | "settings">
  ) {
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? randomUUID;
    this.audioDirectory = join(options.dataDir, "voice-audio");
    this.speech = options.speech;
    this.sweepIntervalMs =
      options.sweepIntervalMs ?? DEFAULT_VOICE_SWEEP_INTERVAL_MS;
    this.beforeUploadCommit = options.beforeUploadCommit;
    this.removeOrphanAudioFile =
      options.removeOrphanAudioFile ?? ((path) => unlink(path));
  }

  async start(): Promise<void> {
    if (this.closed) {
      throw new Error("Voice draft store is closed");
    }
    await this.cleanupExpired();
    await this.recoverInterruptedTranscriptions();
    await this.retryPendingAudioDeletion();
    await this.sweepOrphanAudio();
    if (this.sweepIntervalMs > 0 && !this.sweepTimer) {
      this.sweepTimer = setInterval(() => {
        void this.sweep().catch(() => undefined);
      }, this.sweepIntervalMs);
      this.sweepTimer.unref();
    }
  }

  async sweep(): Promise<void> {
    if (this.closed) {
      return;
    }
    await this.cleanupExpired();
    await this.retryPendingAudioDeletion();
    await this.sweepOrphanAudio();
  }

  cancelTranscriptions(draftIds: readonly string[]): void {
    for (const draftId of draftIds) {
      this.transcriptionControllers.get(draftId)?.abort();
    }
  }

  async removeAudioFiles(
    candidates: ReadonlyArray<AudioFileRemovalCandidate>
  ): Promise<AudioFileRemovalResult> {
    const result: AudioFileRemovalResult = {
      removed: [],
      skipped: []
    };
    if (candidates.length === 0) {
      return result;
    }

    const uniqueCandidates = [
      ...new Map(
        candidates.map((candidate) => [
          `${candidate.draftId}\0${candidate.fileName}`,
          candidate
        ])
      ).values()
    ];
    const otherReference = this.database.connection.prepare(
      "SELECT 1 FROM voice_drafts WHERE audio_file_name = ? AND id <> ? LIMIT 1"
    );
    for (const candidate of uniqueCandidates) {
      const reason = this.#audioRemovalValidationReason(candidate);
      if (reason) {
        result.skipped.push({ ...candidate, reason });
        continue;
      }
      let audioDirectory: string | undefined;
      try {
        audioDirectory = await this.resolveOwnedAudioDirectory();
      } catch (error) {
        result.skipped.push({
          ...candidate,
          reason:
            error instanceof Error &&
            "code" in error &&
            error.code === "ENOENT"
              ? "file_missing"
              : "path_not_owned"
        });
        continue;
      }
      if (!audioDirectory) {
        result.skipped.push({ ...candidate, reason: "path_not_owned" });
        continue;
      }
      const audioPath = resolve(audioDirectory, candidate.fileName);
      if (
        dirname(audioPath) !== audioDirectory ||
        basename(audioPath) !== candidate.fileName
      ) {
        result.skipped.push({ ...candidate, reason: "path_not_owned" });
        continue;
      }

      try {
        const checkedDirectory = await this.resolveOwnedAudioDirectory();
        if (checkedDirectory !== audioDirectory) {
          result.skipped.push({ ...candidate, reason: "path_not_owned" });
          continue;
        }
        if (otherReference.get(candidate.fileName, candidate.draftId)) {
          result.skipped.push({ ...candidate, reason: "still_referenced" });
          continue;
        }
        await unlink(audioPath);
        result.removed.push(candidate);
      } catch (error) {
        result.skipped.push({
          ...candidate,
          reason:
            error instanceof Error &&
            "code" in error &&
            error.code === "ENOENT"
              ? "file_missing"
              : "unlink_failed"
        });
      }
    }
    return result;
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    for (const controller of this.transcriptionControllers.values()) {
      controller.abort();
    }
    await Promise.allSettled(this.activeTranscriptions.values());
  }

  async cleanupExpired(): Promise<void> {
    const now = readClock(this.now);
    this.database.transaction((database) => {
      database
        .prepare(`
          UPDATE voice_drafts
          SET
            audio_available = 0,
            status = 'expired',
            revision = revision + 1,
            transcription_token = NULL,
            transcription_claimed_at = NULL,
            audio_delete_pending = CASE
              WHEN audio_file_name IS NOT NULL THEN 1
              ELSE audio_delete_pending
            END,
            updated_at = ?
          WHERE owner_id = ?
            AND audio_available = 1
            AND expires_at <= ?
            AND status NOT IN ('submitted', 'discarded')
        `)
        .run(now, this.ownerId, now);
    });
    await this.retryPendingAudioDeletion();
  }

  async uploadRecording(input: UploadRecordingInput): Promise<{
    draft: VoiceDraft;
    replayed: boolean;
  }> {
    assertNonEmpty(input.roundId, "roundId");
    assertNonEmpty(input.promptId, "promptId");
    assertRequestId(input.requestId);
    const contentType = normalizeContentType(input.contentType);
    const bytes = Buffer.from(input.bytes);
    if (bytes.length === 0 || bytes.length > MAX_AUDIO_BYTES) {
      throw new TranscriptionServiceError(
        413,
        "INVALID_VOICE_INPUT",
        `Recording must be between 1 and ${MAX_AUDIO_BYTES} bytes`
      );
    }
    assertAudioContainer(bytes, contentType);
    if (
      typeof input.recordingDurationMs !== "number" ||
      !Number.isFinite(input.recordingDurationMs) ||
      input.recordingDurationMs <= 0 ||
      input.recordingDurationMs > MAX_RECORDING_DURATION_MS
    ) {
      throw new TranscriptionServiceError(
        400,
        "INVALID_VOICE_INPUT",
        "recordingDurationMs must be positive and no more than ten minutes"
      );
    }

    const now = readClock(this.now);
    const byteHash = createHash("sha256").update(bytes).digest("hex");
    const normalizedTiming = {
      recordingStartedAt: this.normalizeTimestamp(
        input.recordingStartedAt,
        now - input.recordingDurationMs,
        now
      ),
      recordingStoppedAt: this.normalizeTimestamp(
        input.recordingStoppedAt,
        now,
        now
      ),
      uploadStartedAt: this.normalizeTimestamp(
        input.uploadStartedAt,
        now,
        now
      )
    };
    const requestHash = hashRequest({
      roundId: input.roundId,
      promptId: input.promptId,
      contentType,
      byteHash,
      recordingDurationMs: input.recordingDurationMs
    });
    const existing = this.database.connection
      .prepare(`
        SELECT *
        FROM voice_drafts
        WHERE owner_id = ? AND request_id = ?
      `)
      .get(this.ownerId, input.requestId) as VoiceDraftRow | undefined;
    if (existing) {
      if (existing.request_hash !== requestHash) {
        throw new TranscriptionServiceError(
          409,
          "REQUEST_ID_REUSED",
          "requestId was already used for a different recording"
        );
      }
      return {
        draft: mapDraft(existing),
        replayed: true
      };
    }

    this.assertAnswerablePrompt(
      this.database.connection,
      input.roundId,
      input.promptId
    );

    const draftId = `voice_${this.newId()}`;
    const fileName = `${draftId}${AUDIO_EXTENSIONS[contentType]}`;
    const audioPath = join(this.audioDirectory, fileName);
    await mkdir(this.audioDirectory, { recursive: true });
    await writeFile(audioPath, bytes, { flag: "wx" });
    try {
      await this.beforeUploadCommit?.();
      const stored = this.database.transaction((database) => {
        const duplicate = database
          .prepare(`
            SELECT *
            FROM voice_drafts
            WHERE owner_id = ? AND request_id = ?
          `)
          .get(this.ownerId, input.requestId) as VoiceDraftRow | undefined;
        if (duplicate) {
          if (duplicate.request_hash !== requestHash) {
            throw new TranscriptionServiceError(
              409,
              "REQUEST_ID_REUSED",
              "requestId was already used for a different recording"
            );
          }
          return {
            draft: mapDraft(duplicate),
            duplicate: true
          };
        }
        const currentPrompt = this.assertAnswerablePrompt(
          database,
          input.roundId,
          input.promptId
        );
        const recordingStartWaitMs = elapsedWithoutPauses(
          database,
          input.promptId,
          this.ownerId,
          currentPrompt.shown_at!,
          normalizedTiming.recordingStartedAt
        );
        const uploadMs = Math.max(
          0,
          now - normalizedTiming.uploadStartedAt
        );
        database
          .prepare(`
            INSERT INTO voice_drafts (
              id,
              owner_id,
              round_id,
              prompt_id,
              request_id,
              request_hash,
              status,
              revision,
              content_type,
              audio_bytes,
              recording_duration_ms,
              audio_available,
              audio_file_name,
              transcript,
              recording_start_wait_ms,
              upload_ms,
              transcription_ms,
              calibration_ms,
              confirmation_ms,
              last_error,
              recording_started_at,
              recording_stopped_at,
              upload_started_at,
              uploaded_at,
              transcribed_at,
              last_saved_at,
              expires_at,
              submitted_at,
              created_at,
              updated_at
            )
            VALUES (
              ?, ?, ?, ?, ?, ?, 'uploaded', 1, ?, ?, ?, 1, ?, '',
              ?, ?, 0, 0, 0, NULL, ?, ?, ?, ?, NULL, NULL, ?, NULL, ?, ?
            )
          `)
          .run(
            draftId,
            this.ownerId,
            input.roundId,
            input.promptId,
            input.requestId,
            requestHash,
            contentType,
            bytes.length,
            input.recordingDurationMs,
            fileName,
            recordingStartWaitMs,
            uploadMs,
            normalizedTiming.recordingStartedAt,
            normalizedTiming.recordingStoppedAt,
            normalizedTiming.uploadStartedAt,
            now,
            now + AUDIO_DRAFT_TTL_MS,
            now,
            now
          );
        return {
          draft: mapDraft(this.requireDraft(database, draftId)),
          duplicate: false
        };
      });
      if (stored.duplicate) {
        await unlink(audioPath).catch(() => undefined);
      }
      return {
        draft: stored.draft,
        replayed: stored.duplicate
      };
    } catch (error) {
      await unlink(audioPath).catch(() => undefined);
      throw error;
    }
  }

  async readDraft(draftId: string): Promise<VoiceDraft> {
    assertNonEmpty(draftId, "draftId");
    await this.cleanupExpired();
    return mapDraft(this.requireDraft(this.database.connection, draftId));
  }

  async listForPrompt(
    roundId: string,
    promptId: string
  ): Promise<VoiceDraft[]> {
    assertNonEmpty(roundId, "roundId");
    assertNonEmpty(promptId, "promptId");
    this.requirePrompt(this.database.connection, roundId, promptId);
    await this.cleanupExpired();
    return (
      this.database.connection
        .prepare(`
          SELECT *
          FROM voice_drafts
          WHERE owner_id = ? AND round_id = ? AND prompt_id = ?
            AND status <> 'discarded'
          ORDER BY created_at DESC, id DESC
        `)
        .all(this.ownerId, roundId, promptId) as unknown as VoiceDraftRow[]
    ).map(mapDraft);
  }

  async saveTranscript(
    draftId: string,
    input: SaveTranscriptRequest
  ): Promise<VoiceDraft> {
    assertNonEmpty(draftId, "draftId");
    if (
      typeof input.text !== "string" ||
      input.text.length > 200_000
    ) {
      throw new TranscriptionServiceError(
        400,
        "INVALID_VOICE_INPUT",
        "text must be a string no longer than 200000 characters"
      );
    }
    if (
      typeof input.revision !== "number" ||
      !Number.isInteger(input.revision) ||
      input.revision < 1
    ) {
      throw new TranscriptionServiceError(
        400,
        "INVALID_VOICE_INPUT",
        "revision must be a positive integer"
      );
    }
    await this.cleanupExpired();
    return this.database.transaction((database) => {
      const draft = this.requireDraft(database, draftId);
      if (draft.revision !== input.revision) {
        throw new TranscriptionServiceError(
          409,
          "VOICE_DRAFT_CONFLICT",
          "The voice draft changed in another client",
          { currentDraft: mapDraft(draft) }
        );
      }
      if (draft.status === "submitted" || draft.status === "discarded") {
        throw new TranscriptionServiceError(
          409,
          "VOICE_DRAFT_CONFLICT",
          "The voice draft is no longer editable"
        );
      }
      const now = readClock(this.now);
      this.requirePrompt(
        database,
        draft.round_id,
        draft.prompt_id
      );
      const calibrationStart = draft.transcribed_at ?? draft.uploaded_at;
      const calibrationMs = elapsedWithoutPauses(
        database,
        draft.prompt_id,
        this.ownerId,
        calibrationStart,
        now
      );
      database
        .prepare(`
          UPDATE voice_drafts
          SET
            transcript = ?,
            status = CASE WHEN status = 'expired' THEN 'expired' ELSE 'ready' END,
            revision = revision + 1,
            calibration_ms = ?,
            last_saved_at = ?,
            transcription_token = NULL,
            transcription_claimed_at = NULL,
            expires_at = CASE
              WHEN audio_available = 1 THEN ?
              ELSE expires_at
            END,
            updated_at = ?
          WHERE id = ? AND owner_id = ?
        `)
        .run(
          input.text,
          calibrationMs,
          now,
          now + AUDIO_DRAFT_TTL_MS,
          now,
          draftId,
          this.ownerId
        );
      return mapDraft(this.requireDraft(database, draftId));
    });
  }

  async transcribe(draftId: string): Promise<VoiceDraft> {
    assertNonEmpty(draftId, "draftId");
    if (this.closed) {
      throw new TranscriptionServiceError(
        409,
        "VOICE_DRAFT_CONFLICT",
        "Voice draft store is closed"
      );
    }
    const existing = this.activeTranscriptions.get(draftId);
    if (existing) {
      return existing;
    }
    const controller = new AbortController();
    this.transcriptionControllers.set(draftId, controller);
    const operation = this.runTranscription(
      draftId,
      controller
    ).finally(() => {
      this.activeTranscriptions.delete(draftId);
      this.transcriptionControllers.delete(draftId);
    });
    this.activeTranscriptions.set(draftId, operation);
    return operation;
  }

  async discard(draftId: string): Promise<VoiceDraft> {
    assertNonEmpty(draftId, "draftId");
    await this.cleanupExpired();
    const result = this.database.transaction((database) => {
      const draft = this.requireDraft(database, draftId);
      if (draft.status === "submitted") {
        throw new TranscriptionServiceError(
          409,
          "VOICE_DRAFT_CONFLICT",
          "The voice draft was already submitted"
        );
      }
      const now = readClock(this.now);
      database
        .prepare(`
          UPDATE voice_drafts
          SET
            status = 'discarded',
            audio_available = 0,
            revision = revision + 1,
            transcription_token = NULL,
            transcription_claimed_at = NULL,
            audio_delete_pending = CASE
              WHEN audio_file_name IS NOT NULL THEN 1
              ELSE audio_delete_pending
            END,
            updated_at = ?
          WHERE id = ? AND owner_id = ?
        `)
        .run(now, draftId, this.ownerId);
      return this.requireDraft(database, draftId);
    });
    await this.retryPendingAudioDeletion(result.id);
    return mapDraft(result);
  }

  prepareVoiceAnswer(
    database: LocalDatabase["connection"],
    input: {
      draftId: string;
      roundId: string;
      promptId: string;
      text: string;
      now: number;
    }
  ): PreparedVoiceAnswer {
    const draft = this.requireDraft(database, input.draftId);
    if (
      draft.round_id !== input.roundId ||
      draft.prompt_id !== input.promptId
    ) {
      throw new TranscriptionServiceError(
        409,
        "VOICE_DRAFT_NOT_CURRENT",
        "Voice draft does not belong to this round prompt"
      );
    }
    if (draft.status === "submitted") {
      throw new TranscriptionServiceError(
        409,
        "VOICE_DRAFT_CONFLICT",
        "Voice draft was already submitted"
      );
    }
    if (draft.status === "discarded") {
      throw new TranscriptionServiceError(
        409,
        "VOICE_DRAFT_CONFLICT",
        "Voice draft was discarded"
      );
    }
    if (input.text !== draft.transcript) {
      throw new TranscriptionServiceError(
        409,
        "VOICE_DRAFT_CONFLICT",
        "Submit the canonical saved transcript without changing its text"
      );
    }
    if (draft.transcript.trim().length === 0) {
      throw new TranscriptionServiceError(
        400,
        "INVALID_VOICE_INPUT",
        "A voice answer transcript cannot be empty"
      );
    }
    const prompt = this.requirePrompt(
      database,
      input.roundId,
      input.promptId
    );
    if (prompt.shown_at === null) {
      throw new TranscriptionServiceError(
        409,
        "VOICE_DRAFT_NOT_CURRENT",
        "Prompt timing is unavailable"
      );
    }
    const now = input.now;
    const totalMs = elapsedWithoutPauses(
      database,
      input.promptId,
      this.ownerId,
      prompt.shown_at,
      now
    );
    const pausedMs = pausedBetween(
      database,
      input.promptId,
      this.ownerId,
      prompt.shown_at,
      now
    );
    const confirmationMs = elapsedWithoutPauses(
      database,
      input.promptId,
      this.ownerId,
      draft.last_saved_at ?? draft.transcribed_at ?? draft.uploaded_at,
      now
    );
    const audioDrafts = new Map<string, AudioDeletionTarget>();
    if (draft.audio_file_name) {
      audioDrafts.set(draft.id, {
        id: draft.id,
        fileName: draft.audio_file_name
      });
    }
    const siblings = database
      .prepare(`
        SELECT id, audio_file_name, audio_available
        FROM voice_drafts
        WHERE owner_id = ? AND round_id = ? AND prompt_id = ?
          AND id <> ?
          AND status NOT IN ('submitted', 'discarded')
      `)
      .all(
        this.ownerId,
        input.roundId,
        input.promptId,
        input.draftId
      ) as Array<{
      id: string;
      audio_file_name: string | null;
      audio_available: number;
    }>;
    for (const sibling of siblings) {
      if (sibling.audio_file_name) {
        audioDrafts.set(sibling.id, {
          id: sibling.id,
          fileName: sibling.audio_file_name
        });
      }
    }
    database
      .prepare(`
        UPDATE voice_drafts
        SET
          status = 'submitted',
          audio_available = 0,
          confirmation_ms = ?,
          submitted_at = ?,
          revision = revision + 1,
          transcription_token = NULL,
          transcription_claimed_at = NULL,
          audio_delete_pending = CASE
            WHEN audio_file_name IS NOT NULL THEN 1
            ELSE audio_delete_pending
          END,
          updated_at = ?
        WHERE id = ? AND owner_id = ?
      `)
      .run(confirmationMs, now, now, input.draftId, this.ownerId);
    database
      .prepare(`
        UPDATE voice_drafts
        SET
          status = 'discarded',
          audio_available = 0,
          revision = revision + 1,
          transcription_token = NULL,
          transcription_claimed_at = NULL,
          audio_delete_pending = CASE
            WHEN audio_file_name IS NOT NULL THEN 1
            ELSE audio_delete_pending
          END,
          updated_at = ?
        WHERE owner_id = ? AND round_id = ? AND prompt_id = ?
          AND id <> ?
          AND status NOT IN ('submitted', 'discarded')
      `)
      .run(now, this.ownerId, input.roundId, input.promptId, input.draftId);
    return {
      text: draft.transcript,
      timing: {
        mode: "voice",
        recordingStartWaitMs: draft.recording_start_wait_ms,
        recordedMs: draft.recording_duration_ms,
        uploadMs: draft.upload_ms,
        transcriptionMs: draft.transcription_ms,
        calibrationMs: draft.calibration_ms,
        confirmationMs,
        pausedMs,
        totalMs
      },
      audioDrafts: [...audioDrafts.values()]
    };
  }

  discardPromptDrafts(
    database: LocalDatabase["connection"],
    roundId: string,
    promptId: string,
    now: number
  ): AudioDeletionTarget[] {
    const rows = database
      .prepare(`
        SELECT id, audio_file_name
        FROM voice_drafts
        WHERE owner_id = ? AND round_id = ? AND prompt_id = ?
          AND status NOT IN ('submitted', 'discarded')
          AND audio_available = 1
      `)
      .all(this.ownerId, roundId, promptId) as Array<{
      id: string;
      audio_file_name: string | null;
    }>;
    database
      .prepare(`
        UPDATE voice_drafts
        SET
          status = 'discarded',
          audio_available = 0,
          revision = revision + 1,
          transcription_token = NULL,
          transcription_claimed_at = NULL,
          audio_delete_pending = CASE
            WHEN audio_file_name IS NOT NULL THEN 1
            ELSE audio_delete_pending
          END,
          updated_at = ?
        WHERE owner_id = ? AND round_id = ? AND prompt_id = ?
          AND status NOT IN ('submitted', 'discarded')
      `)
      .run(now, this.ownerId, roundId, promptId);
    return rows.map((row) => ({
      fileName: row.audio_file_name,
      id: row.id
    }));
  }

  async finalizeAudioDeletion(
    audioDrafts: readonly AudioDeletionTarget[]
  ): Promise<void> {
    await Promise.all(
      audioDrafts.map((audio) =>
        this.retryPendingAudioDeletion(audio.id)
      )
    );
  }

  private async retryPendingAudioDeletion(
    draftId?: string
  ): Promise<void> {
    const rows = this.database.connection
      .prepare(`
        SELECT id, audio_file_name
        FROM voice_drafts
        WHERE owner_id = ?
          AND audio_delete_pending = 1
          ${draftId ? "AND id = ?" : ""}
      `)
      .all(
        ...(draftId
          ? [this.ownerId, draftId]
          : [this.ownerId])
      ) as Array<{ id: string; audio_file_name: string | null }>;
    await Promise.all(
      rows.map(async (row) => {
        this.transcriptionControllers.get(row.id)?.abort();
        if (!row.audio_file_name) {
          return;
        }
        const removal = await this.removeAudioFiles([
          {
            draftId: row.id,
            fileName: row.audio_file_name
          }
        ]);
        const completed =
          removal.removed.length === 1 ||
          removal.skipped.some((item) => item.reason === "file_missing");
        if (!completed) {
          return;
        }
        this.database.transaction((database) => {
          database
            .prepare(`
              UPDATE voice_drafts
              SET
                audio_delete_pending = 0,
                audio_file_name = NULL
              WHERE id = ? AND owner_id = ?
                AND audio_delete_pending = 1
            `)
            .run(row.id, this.ownerId);
        });
      })
    );
  }

  private async resolveOwnedAudioDirectory(): Promise<string | undefined> {
    if (!(await lstat(this.audioDirectory)).isDirectory()) {
      return undefined;
    }
    const physicalPath = await realpath(this.audioDirectory);
    // Compare with the startup path so a replaced workspace or audio directory
    // cannot redirect cleanup to files belonging to another workspace.
    return relative(this.audioDirectory, physicalPath) === ""
      ? physicalPath
      : undefined;
  }

  private async sweepOrphanAudio(): Promise<void> {
    const referencedRows = this.database.connection
      .prepare(`
        SELECT audio_file_name
        FROM voice_drafts
        WHERE audio_file_name IS NOT NULL
      `)
      .all() as Array<{ audio_file_name: string | null }>;
    const referenced = new Set(
      referencedRows.flatMap((row) =>
        row.audio_file_name ? [row.audio_file_name] : []
      )
    );
    let root: string;
    let entries;
    try {
      const audioDirectory = await this.resolveOwnedAudioDirectory();
      if (!audioDirectory) {
        return;
      }
      root = audioDirectory;
      entries = await readdir(root, { withFileTypes: true });
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        return;
      }
      throw error;
    }

    const agedBefore =
      readClock(this.now) - AUDIO_DRAFT_TTL_MS - AUDIO_ORPHAN_GRACE_MS;
    for (const entry of entries) {
      if (
        !entry.isFile() ||
        !SERVICE_AUDIO_FILE_PATTERN.test(entry.name) ||
        referenced.has(entry.name)
      ) {
        continue;
      }
      const audioPath = resolve(root, entry.name);
      const relativePath = relative(root, audioPath);
      if (
        relativePath === "" ||
        relativePath.startsWith("..") ||
        isAbsolute(relativePath)
      ) {
        continue;
      }
      try {
        const file = await stat(audioPath);
        if (!file.isFile() || file.mtimeMs > agedBefore) {
          continue;
        }
        if (!(await this.resolveOwnedAudioDirectory())) {
          return;
        }
        await this.removeOrphanAudioFile(audioPath);
      } catch {
        continue;
      }
    }
  }

  private recoverInterruptedTranscriptions(): void {
    const now = readClock(this.now);
    this.database.transaction((database) => {
      database
        .prepare(`
          UPDATE voice_drafts
          SET
            status = 'failed',
            revision = revision + 1,
            last_error = ?,
            transcription_token = NULL,
            transcription_claimed_at = NULL,
            updated_at = ?
          WHERE owner_id = ? AND status = 'transcribing'
        `)
        .run(
          "Transcription was interrupted; retry the same recording",
          now,
          this.ownerId
        );
    });
  }

  private async runTranscription(
    draftId: string,
    controller: AbortController
  ): Promise<VoiceDraft> {
    const signal = controller.signal;
    await this.cleanupExpired();
    const initial = this.requireDraft(this.database.connection, draftId);
    if (
      initial.status === "expired" ||
      initial.expires_at <= readClock(this.now)
    ) {
      await this.cleanupExpired();
      throw new TranscriptionServiceError(
        410,
        "VOICE_AUDIO_EXPIRED",
        "Recording audio has expired; the transcript remains editable"
      );
    }
    if (initial.audio_available !== 1 || !initial.audio_file_name) {
      throw new TranscriptionServiceError(
        410,
        "VOICE_AUDIO_UNAVAILABLE",
        "Recording audio is no longer available"
      );
    }
    if (
      initial.status === "submitted" ||
      initial.status === "discarded" ||
      initial.status === "ready"
    ) {
      throw new TranscriptionServiceError(
        409,
        "VOICE_DRAFT_CONFLICT",
        "The voice draft is no longer transcribable"
      );
    }

    const startedAt = readClock(this.now);
    const transcriptionToken = `asr_${this.newId()}`;
    const claimedRevision = this.database.transaction((database) => {
      const claimed = database
        .prepare(`
          UPDATE voice_drafts
          SET
            status = 'transcribing',
            last_error = NULL,
            revision = revision + 1,
            transcription_token = ?,
            transcription_claimed_at = ?,
            expires_at = ?,
            updated_at = ?
          WHERE id = ? AND owner_id = ? AND revision = ?
            AND status IN ('uploaded', 'failed')
            AND audio_available = 1
        `)
        .run(
          transcriptionToken,
          startedAt,
          startedAt + AUDIO_DRAFT_TTL_MS,
          startedAt,
          draftId,
          this.ownerId,
          initial.revision
        );
      if (Number(claimed.changes) !== 1) {
        throw new TranscriptionServiceError(
          409,
          "VOICE_DRAFT_CONFLICT",
          "Another client already claimed transcription for this draft",
          {
            currentDraft: mapDraft(
              this.requireDraft(database, draftId)
            )
          }
        );
      }
      return initial.revision + 1;
    });

    const watch = startExternalTaskWatch({
      controller,
      database: this.database.connection,
      ownerId: this.ownerId,
      resource: "voice",
      resourceId: draftId,
      token: transcriptionToken
    });
    try {
      let transcript: string;
      let provider: string | null = null;
      if (this.speech) {
        const audio = await readFile(
          join(this.audioDirectory, initial.audio_file_name),
          { signal }
        );
        const result = await this.speech.transcribe(
          audio,
          initial.content_type,
          signal,
          undefined,
          watch.assertActive
        );
        transcript = result.value;
        provider = result.provider;
      } else {
        transcript = await this.settings.transcribe(
          await readFile(
            join(this.audioDirectory, initial.audio_file_name),
            { signal }
          ),
          initial.content_type,
          signal
        );
      }
      const completedAt = readClock(this.now);
      return this.database.transaction((database) => {
        const completed = database
          .prepare(`
            UPDATE voice_drafts
            SET
              transcript = ?,
              status = 'ready',
              transcription_provider = ?,
              revision = revision + 1,
              transcription_ms = ?,
              calibration_ms = 0,
              transcribed_at = ?,
              last_saved_at = NULL,
              last_error = NULL,
              transcription_token = NULL,
              transcription_claimed_at = NULL,
              expires_at = ?,
              updated_at = ?
            WHERE id = ? AND owner_id = ?
              AND status = 'transcribing'
              AND transcription_token = ?
              AND revision = ?
          `)
          .run(
            transcript.trim(),
            provider,
            Math.max(0, completedAt - startedAt),
            completedAt,
            completedAt + AUDIO_DRAFT_TTL_MS,
            completedAt,
            draftId,
            this.ownerId,
            transcriptionToken,
            claimedRevision
          );
        if (Number(completed.changes) !== 1) {
          throw new TranscriptionServiceError(
            409,
            "VOICE_DRAFT_CONFLICT",
            "The voice draft changed before transcription completed",
            {
              currentDraft: mapDraft(
                this.requireDraft(database, draftId)
              )
            }
          );
        }
        return mapDraft(this.requireDraft(database, draftId));
      });
    } catch (error) {
      if (error instanceof TranscriptionServiceError) {
        throw error;
      }
      const completedAt = readClock(this.now);
      const timeout =
        error instanceof TranscriptionTimeoutError ||
        (error instanceof Error && /timed? ?out/i.test(error.message));
      const message = error instanceof SpeechError ? error.message : timeout
        ? "Transcription timeout; retry the same recording"
        : "Local transcription failed; retry the same recording";
      this.database.transaction((database) => {
        const failed = database
          .prepare(`
            UPDATE voice_drafts
            SET
              status = 'failed',
              revision = revision + 1,
              transcription_ms = ?,
              last_error = ?,
              transcription_token = NULL,
              transcription_claimed_at = NULL,
              expires_at = ?,
              updated_at = ?
            WHERE id = ? AND owner_id = ?
              AND status = 'transcribing'
              AND transcription_token = ?
              AND revision = ?
          `)
          .run(
            Math.max(0, completedAt - startedAt),
            message,
            completedAt + AUDIO_DRAFT_TTL_MS,
            completedAt,
            draftId,
            this.ownerId,
            transcriptionToken,
            claimedRevision
          );
        if (Number(failed.changes) !== 1) {
          throw new TranscriptionServiceError(
            409,
            "VOICE_DRAFT_CONFLICT",
            "The voice draft changed before transcription failed",
            {
              currentDraft: mapDraft(
                this.requireDraft(database, draftId)
              )
            }
          );
        }
      });
      throw new TranscriptionServiceError(
        timeout ? 504 : 502,
        timeout ? "TRANSCRIPTION_TIMEOUT" : "VOICE_TRANSCRIPTION_FAILED",
        message,
        { currentDraft: mapDraft(this.requireDraft(this.database.connection, draftId)) }
      );
    } finally {
      watch.stop();
    }
  }

  private requireDraft(
    database: LocalDatabase["connection"],
    draftId: string
  ): VoiceDraftRow {
    const row = database
      .prepare(`
        SELECT *
        FROM voice_drafts
        WHERE id = ? AND owner_id = ?
      `)
      .get(draftId, this.ownerId) as VoiceDraftRow | undefined;
    if (!row) {
      throw new TranscriptionServiceError(
        404,
        "VOICE_DRAFT_NOT_FOUND",
        "Voice draft not found in this local workspace"
      );
    }
    return row;
  }

  private assertAnswerablePrompt(
    database: LocalDatabase["connection"],
    roundId: string,
    promptId: string
  ): PromptContextRow {
    const prompt = this.requirePrompt(database, roundId, promptId);
    if (
      prompt.round_status === "ended" ||
      prompt.round_status === "paused" ||
      prompt.round_status === "generating" ||
      prompt.round_status === "needs_retry" ||
      prompt.prompt_paused_at !== null
    ) {
      throw new TranscriptionServiceError(
        409,
        "VOICE_DRAFT_NOT_CURRENT",
        "Recordings can only be uploaded for an unpaused answerable prompt"
      );
    }
    if (
      prompt.current_prompt_id !== promptId ||
      prompt.prompt_status !== "awaiting"
    ) {
      throw new TranscriptionServiceError(
        409,
        "VOICE_DRAFT_NOT_CURRENT",
        "The prompt is no longer answerable"
      );
    }
    if (prompt.shown_at === null) {
      throw new TranscriptionServiceError(
        409,
        "VOICE_DRAFT_NOT_CURRENT",
        "The prompt must be shown before recording"
      );
    }
    return prompt;
  }

  private requirePrompt(
    database: LocalDatabase["connection"],
    roundId: string,
    promptId: string
  ): PromptContextRow {
    const row = database
      .prepare(`
        SELECT
          prompt.id AS prompt_id,
          prompt.status AS prompt_status,
          prompt.round_id,
          prompt.shown_at,
          prompt.prompt_paused_total_ms,
          prompt.prompt_paused_at,
          round.current_prompt_id,
          round.status AS round_status
        FROM round_prompts AS prompt
        JOIN interview_rounds AS round
          ON round.id = prompt.round_id
         AND round.owner_id = prompt.owner_id
        WHERE prompt.id = ? AND prompt.round_id = ? AND prompt.owner_id = ?
      `)
      .get(promptId, roundId, this.ownerId) as PromptContextRow | undefined;
    if (!row) {
      throw new TranscriptionServiceError(
        404,
        "VOICE_DRAFT_NOT_FOUND",
        "Prompt not found in this local round"
      );
    }
    return row;
  }

  private normalizeTimestamp(
    value: unknown,
    fallback: number,
    now: number
  ): number {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      return Math.max(0, Math.floor(fallback));
    }
    return Math.min(now, Math.max(0, Math.floor(value)));
  }

  #audioRemovalValidationReason(
    candidate: AudioFileRemovalCandidate
  ): AudioFileRemovalSkipped["reason"] | undefined {
    if (
      typeof candidate.draftId !== "string" ||
      candidate.draftId.length === 0 ||
      candidate.draftId.includes("\0") ||
      candidate.draftId.includes("/") ||
      candidate.draftId.includes("\\")
    ) {
      return "draft_not_found";
    }
    if (
      typeof candidate.fileName !== "string" ||
      candidate.fileName.length === 0 ||
      candidate.fileName.includes("\0") ||
      candidate.fileName.includes("/") ||
      candidate.fileName.includes("\\") ||
      isAbsolute(candidate.fileName) ||
      basename(candidate.fileName) !== candidate.fileName
    ) {
      return "path_not_owned";
    }
    const extension = extname(candidate.fileName);
    if (!ALLOWED_AUDIO_FILE_EXTENSIONS.has(extension)) {
      return "extension_not_allowed";
    }
    if (
      candidate.fileName !== `${candidate.draftId}${extension}`
    ) {
      return "binding_mismatch";
    }
    return undefined;
  }
}

export function createVoiceSettingsStore(
  database: LocalDatabase,
  options: {
    ownerId: string;
    now?: Clock;
  }
): VoiceSettingsStore {
  return new VoiceSettingsStore(
    database,
    options.ownerId,
    options.now ?? Date.now
  );
}

export function createVoiceDraftStore(
  database: LocalDatabase,
  options: VoiceDraftStoreOptions
): VoiceDraftStore {
  return new VoiceDraftStore(
    database,
    options.ownerId,
    options.settings,
    {
      beforeUploadCommit: options.beforeUploadCommit,
      speech: options.speech,
      dataDir: options.dataDir,
      now: options.now,
      newId: options.newId,
      removeOrphanAudioFile: options.removeOrphanAudioFile,
      sweepIntervalMs: options.sweepIntervalMs
    }
  );
}
