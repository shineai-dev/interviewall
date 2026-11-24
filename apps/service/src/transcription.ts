import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  unlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { readClock, type Clock } from "./timing.js";

const execFileAsync = promisify(execFile);

export const AUDIO_DRAFT_TTL_MS = 24 * 60 * 60 * 1_000;
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
export const MAX_RECORDING_DURATION_MS = 10 * 60 * 1_000;
export const DEFAULT_TRANSCRIPTION_TIMEOUT_MS = 45_000;
export const MIN_TRANSCRIPTION_TIMEOUT_MS = 50;
export const MAX_TRANSCRIPTION_TIMEOUT_MS = 120_000;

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
  timing: VoiceAnswerTiming;
  audioFileNames: string[];
}

export interface VoiceDraftStoreOptions {
  ownerId: string;
  dataDir: string;
  settings: VoiceSettingsStore;
  now?: Clock;
  newId?: () => string;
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

  save(input: SaveVoiceSettingsRequest): VoiceSettings {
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
    const now = readClock(this.now);
    this.database.transaction((database) => {
      database
        .prepare(`
          UPDATE voice_settings
          SET backend = ?, endpoint = ?, language = ?, timeout_ms = ?, updated_at = ?
          WHERE owner_id = ?
        `)
        .run(
          input.backend,
          endpoint,
          language,
          timeoutMs,
          now,
          this.ownerId
        );
    });
    return this.read();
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
}): Promise<string> {
  const language = normalizeLanguage(input.language);
  const timeoutMs = normalizeTimeout(input.timeoutMs);
  const directory = await mkdtemp(join(tmpdir(), "interviewall-system-speech-"));
  const wavPath = join(directory, "recording-16k-mono.wav");
  const scriptPath = join(directory, "recognize.ps1");
  const outputPath = join(directory, "recognized.json");
  try {
    await writeFile(scriptPath, SYSTEM_SPEECH_SCRIPT, "utf8");
    const ffmpeg = process.env.INTERVIEWALL_FFMPEG_PATH?.trim() || "ffmpeg";
    await execFileAsync(
      ffmpeg,
      [
        "-nostdin",
        "-y",
        "-i",
        input.inputPath,
        "-ac",
        "1",
        "-ar",
        "16000",
        "-c:a",
        "pcm_s16le",
        wavPath
      ],
      {
        maxBuffer: 2 * 1024 * 1024,
        timeout: timeoutMs,
        windowsHide: true
      }
    );
    const powershell =
      process.env.INTERVIEWALL_POWERSHELL_PATH?.trim() || "powershell.exe";
    await execFileAsync(
      powershell,
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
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

export async function transcribeWithWhisperHttp(input: {
  endpoint: string;
  bytes: Uint8Array;
  contentType: string;
  language: string;
  timeoutMs: number;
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

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(endpoint, {
      body: form,
      method: "POST",
      signal: controller.signal
    });
    const raw = await response.text();
    if (raw.length > 1024 * 1024) {
      throw new Error("Whisper response exceeded 1 MiB");
    }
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
    if (
      controller.signal.aborted ||
      (error instanceof Error && error.name === "AbortError")
    ) {
      throw new TranscriptionTimeoutError(
        "Whisper HTTP transcription timeout"
      );
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export class VoiceDraftStore {
  private readonly now: Clock;
  private readonly newId: () => string;
  private readonly audioDirectory: string;
  private readonly activeTranscriptions = new Map<string, Promise<VoiceDraft>>();

  constructor(
    private readonly database: LocalDatabase,
    private readonly ownerId: string,
    private readonly settings: VoiceSettingsStore,
    options: Omit<VoiceDraftStoreOptions, "ownerId" | "settings">
  ) {
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? randomUUID;
    this.audioDirectory = join(options.dataDir, "voice-audio");
  }

  async cleanupExpired(): Promise<void> {
    const now = readClock(this.now);
    const expired = this.database.transaction((database) => {
      const rows = database
        .prepare(`
          SELECT id, audio_file_name
          FROM voice_drafts
          WHERE owner_id = ?
            AND audio_available = 1
            AND expires_at <= ?
            AND status NOT IN ('submitted', 'discarded')
        `)
        .all(this.ownerId, now) as Array<{
        id: string;
        audio_file_name: string | null;
      }>;
      database
        .prepare(`
          UPDATE voice_drafts
          SET
            audio_available = 0,
            status = 'expired',
            revision = revision + 1,
            updated_at = ?
          WHERE owner_id = ?
            AND audio_available = 1
            AND expires_at <= ?
            AND status NOT IN ('submitted', 'discarded')
        `)
        .run(now, this.ownerId, now);
      return rows;
    });
    await Promise.all(
      expired.map((row) =>
        this.removeAudio(row.audio_file_name).catch(() => undefined)
      )
    );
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

    const prompt = this.requirePrompt(
      this.database.connection,
      input.roundId,
      input.promptId
    );
    if (
      prompt.round_status === "ended" ||
      prompt.round_status === "paused" ||
      prompt.round_status === "generating" ||
      prompt.round_status === "needs_retry"
    ) {
      throw new TranscriptionServiceError(
        409,
        "VOICE_DRAFT_NOT_CURRENT",
        "Recordings can only be uploaded for an answerable current prompt"
      );
    }
    if (prompt.current_prompt_id !== input.promptId) {
      throw new TranscriptionServiceError(
        409,
        "VOICE_DRAFT_NOT_CURRENT",
        "The prompt is no longer current"
      );
    }
    if (prompt.shown_at === null) {
      throw new TranscriptionServiceError(
        409,
        "VOICE_DRAFT_NOT_CURRENT",
        "The prompt must be shown before recording"
      );
    }

    const draftId = `voice_${this.newId()}`;
    const fileName = `${draftId}${AUDIO_EXTENSIONS[contentType]}`;
    const audioPath = join(this.audioDirectory, fileName);
    await mkdir(this.audioDirectory, { recursive: true });
    await writeFile(audioPath, bytes, { flag: "wx" });
    try {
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
        const recordingStartWaitMs = elapsedWithoutPauses(
          database,
          input.promptId,
          this.ownerId,
          prompt.shown_at!,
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
      const prompt = this.requirePrompt(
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
            updated_at = ?
          WHERE id = ? AND owner_id = ?
        `)
        .run(
          input.text.trim(),
          calibrationMs,
          now,
          now,
          draftId,
          this.ownerId
        );
      void prompt;
      return mapDraft(this.requireDraft(database, draftId));
    });
  }

  async transcribe(draftId: string): Promise<VoiceDraft> {
    assertNonEmpty(draftId, "draftId");
    const existing = this.activeTranscriptions.get(draftId);
    if (existing) {
      return existing;
    }
    const operation = this.runTranscription(draftId).finally(() => {
      this.activeTranscriptions.delete(draftId);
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
            updated_at = ?
          WHERE id = ? AND owner_id = ?
        `)
        .run(now, draftId, this.ownerId);
      return this.requireDraft(database, draftId);
    });
    await this.removeAudio(result.audio_file_name);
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
    if (input.text.trim() !== draft.transcript.trim()) {
      throw new TranscriptionServiceError(
        409,
        "VOICE_DRAFT_CONFLICT",
        "Save the edited transcript before submitting the voice answer"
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
    const audioFileNames = new Set<string>();
    if (draft.audio_file_name && draft.audio_available === 1) {
      audioFileNames.add(draft.audio_file_name);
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
      if (sibling.audio_available === 1 && sibling.audio_file_name) {
        audioFileNames.add(sibling.audio_file_name);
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
          updated_at = ?
        WHERE id = ? AND owner_id = ?
      `)
      .run(now, now, now, input.draftId, this.ownerId);
    database
      .prepare(`
        UPDATE voice_drafts
        SET
          status = 'discarded',
          audio_available = 0,
          revision = revision + 1,
          updated_at = ?
        WHERE owner_id = ? AND round_id = ? AND prompt_id = ?
          AND id <> ?
          AND status NOT IN ('submitted', 'discarded')
      `)
      .run(now, this.ownerId, input.roundId, input.promptId, input.draftId);
    return {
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
      audioFileNames: [...audioFileNames]
    };
  }

  discardPromptDrafts(
    database: LocalDatabase["connection"],
    roundId: string,
    promptId: string,
    now: number
  ): string[] {
    const rows = database
      .prepare(`
        SELECT audio_file_name
        FROM voice_drafts
        WHERE owner_id = ? AND round_id = ? AND prompt_id = ?
          AND status NOT IN ('submitted', 'discarded')
          AND audio_available = 1
      `)
      .all(this.ownerId, roundId, promptId) as Array<{
      audio_file_name: string | null;
    }>;
    database
      .prepare(`
        UPDATE voice_drafts
        SET
          status = 'discarded',
          audio_available = 0,
          revision = revision + 1,
          updated_at = ?
        WHERE owner_id = ? AND round_id = ? AND prompt_id = ?
          AND status NOT IN ('submitted', 'discarded')
      `)
      .run(now, this.ownerId, roundId, promptId);
    return rows.flatMap((row) =>
      row.audio_file_name ? [row.audio_file_name] : []
    );
  }

  async finalizeAudioDeletion(fileNames: readonly string[]): Promise<void> {
    await Promise.all(
      fileNames.map((fileName) =>
        this.removeAudio(fileName).catch(() => undefined)
      )
    );
  }

  private async runTranscription(draftId: string): Promise<VoiceDraft> {
    await this.cleanupExpired();
    const initial = this.requireDraft(this.database.connection, draftId);
    if (initial.status === "expired" || initial.expires_at <= readClock(this.now)) {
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
    if (initial.status === "submitted" || initial.status === "discarded") {
      throw new TranscriptionServiceError(
        409,
        "VOICE_DRAFT_CONFLICT",
        "The voice draft is no longer transcribable"
      );
    }

    const startedAt = readClock(this.now);
    this.database.transaction((database) => {
      database
        .prepare(`
          UPDATE voice_drafts
          SET status = 'transcribing', last_error = NULL, revision = revision + 1,
              updated_at = ?
          WHERE id = ? AND owner_id = ?
        `)
        .run(startedAt, draftId, this.ownerId);
    });

    try {
      const settings = this.settings.read();
      let transcript: string;
      if (settings.backend === "system_speech") {
        transcript = await transcribeSystemSpeechFile({
          inputPath: join(this.audioDirectory, initial.audio_file_name),
          language: settings.language,
          timeoutMs: settings.timeoutMs
        });
      } else if (settings.endpoint) {
        transcript = await transcribeWithWhisperHttp({
          endpoint: settings.endpoint,
          bytes: await readFile(
            join(this.audioDirectory, initial.audio_file_name)
          ),
          contentType: initial.content_type,
          language: settings.language,
          timeoutMs: settings.timeoutMs
        });
      } else {
        throw new Error("Whisper endpoint is not configured");
      }
      const completedAt = readClock(this.now);
      return this.database.transaction((database) => {
        database
          .prepare(`
            UPDATE voice_drafts
            SET
              transcript = ?,
              status = 'ready',
              revision = revision + 1,
              transcription_ms = ?,
              calibration_ms = 0,
              transcribed_at = ?,
              last_saved_at = NULL,
              last_error = NULL,
              updated_at = ?
            WHERE id = ? AND owner_id = ?
          `)
          .run(
            transcript.trim(),
            Math.max(0, completedAt - startedAt),
            completedAt,
            completedAt,
            draftId,
            this.ownerId
          );
        return mapDraft(this.requireDraft(database, draftId));
      });
    } catch (error) {
      const completedAt = readClock(this.now);
      const timeout =
        error instanceof TranscriptionTimeoutError ||
        (error instanceof Error && /timed? ?out/i.test(error.message));
      const message = timeout
        ? "Transcription timeout; retry the same recording"
        : "Local transcription failed; retry the same recording";
      this.database.transaction((database) => {
        database
          .prepare(`
            UPDATE voice_drafts
            SET
              status = 'failed',
              revision = revision + 1,
              transcription_ms = ?,
              last_error = ?,
              updated_at = ?
            WHERE id = ? AND owner_id = ?
          `)
          .run(
            Math.max(0, completedAt - startedAt),
            message,
            completedAt,
            draftId,
            this.ownerId
          );
      });
      throw new TranscriptionServiceError(
        timeout ? 504 : 502,
        timeout ? "TRANSCRIPTION_TIMEOUT" : "VOICE_TRANSCRIPTION_FAILED",
        message,
        { currentDraft: mapDraft(this.requireDraft(this.database.connection, draftId)) }
      );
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

  private requirePrompt(
    database: LocalDatabase["connection"],
    roundId: string,
    promptId: string
  ): PromptContextRow {
    const row = database
      .prepare(`
        SELECT
          prompt.id AS prompt_id,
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

  private async removeAudio(fileName: string | null): Promise<void> {
    if (!fileName) {
      return;
    }
    await unlink(join(this.audioDirectory, fileName)).catch((error) => {
      if (
        !(
          error instanceof Error &&
          "code" in error &&
          error.code === "ENOENT"
        )
      ) {
        throw error;
      }
    });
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
      dataDir: options.dataDir,
      now: options.now,
      newId: options.newId
    }
  );
}
