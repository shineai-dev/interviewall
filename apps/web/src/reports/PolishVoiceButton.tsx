import {
  LoaderCircle,
  Mic,
  RotateCcw,
  Square,
  X
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { selectRecordingMimeType } from "../rounds/Recorder.js";
import { WorkspaceApiError } from "../settings/api.js";
import "./polish-voice.css";

const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const MAX_RECORDING_MS = 10 * 60 * 1_000;
const ALLOWED_AUDIO_TYPES = new Set([
  "audio/webm",
  "audio/ogg",
  "audio/mp4",
  "audio/wav",
  "audio/x-wav",
  "audio/mpeg",
  "audio/mp3"
]);

type VoicePhase =
  | "idle"
  | "requesting"
  | "recording"
  | "transcribing"
  | "success"
  | "error";

export interface PolishVoiceButtonProps {
  disabled: boolean;
  onTranscript: (text: string, durationMs: number) => void;
  onBusyChange?: (busy: boolean) => void;
}

function normalizeAudioType(value: string): string {
  return value.split(";", 1)[0]!.trim().toLowerCase();
}

function errorMessage(value: unknown): string | undefined {
  if (
    typeof value !== "object" ||
    value === null ||
    !("error" in value) ||
    typeof value.error !== "object" ||
    value.error === null ||
    !("message" in value.error) ||
    typeof value.error.message !== "string"
  ) {
    return undefined;
  }
  const message = value.error.message.trim();
  return message || undefined;
}

function errorCode(value: unknown): string | undefined {
  if (
    typeof value !== "object" ||
    value === null ||
    !("error" in value) ||
    typeof value.error !== "object" ||
    value.error === null ||
    !("code" in value.error) ||
    typeof value.error.code !== "string"
  ) {
    return undefined;
  }
  const code = value.error.code.trim();
  return code || undefined;
}

function formatDuration(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1_000));
  return `${String(Math.floor(totalSeconds / 60)).padStart(2, "0")}:${String(
    totalSeconds % 60
  ).padStart(2, "0")}`;
}

function recordingErrorMessage(caught: unknown): string {
  if (caught instanceof Error) {
    if (caught.message === "RECORDING_UNSUPPORTED") {
      return "当前浏览器不支持录音，请改用文字输入。";
    }
    if (caught.name === "NotAllowedError" || caught.name === "PermissionDeniedError") {
      return "无法使用麦克风。请在浏览器中允许麦克风权限，并检查系统麦克风设置后重试。";
    }
    if (caught.name === "NotFoundError" || caught.name === "DevicesNotFoundError") {
      return "未找到可用的麦克风，请连接麦克风后重试。";
    }
    if (caught.name === "NotReadableError" || caught.name === "TrackStartError") {
      return "麦克风暂时无法使用，请关闭占用麦克风的程序后重试。";
    }
  }
  return "无法开始录音，请检查本机麦克风后重试。";
}

export function polishVoiceAudioError(
  audio: Pick<Blob, "size" | "type">
): string | null {
  if (audio.size <= 0) {
    return "未捕获到有效音频，请重新录音。";
  }
  if (audio.size > MAX_AUDIO_BYTES) {
    return "录音文件超过 25 MB，请缩短回答后重试。";
  }
  if (!ALLOWED_AUDIO_TYPES.has(normalizeAudioType(audio.type))) {
    return "当前浏览器生成的录音格式不受支持，请改用文字输入或更换浏览器。";
  }
  return null;
}

export async function requestPolishTranscript(
  audio: Blob,
  signal: AbortSignal
): Promise<string> {
  let response: Response;
  try {
    response = await fetch("/api/speech/transcribe", {
      body: audio,
      headers: { "Content-Type": normalizeAudioType(audio.type) },
      method: "POST",
      signal
    });
  } catch (caught) {
    if (caught instanceof Error && caught.name === "AbortError") {
      throw caught;
    }
    throw new Error("无法连接本地语音服务，请检查服务状态后重试。");
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    payload = undefined;
  }
  if (!response.ok) {
    throw new WorkspaceApiError(
      response.status,
      errorCode(payload) ?? "SPEECH_ERROR",
      errorMessage(payload) ?? `转写失败（HTTP ${response.status}）。`
    );
  }
  const text =
    typeof payload === "object" &&
    payload !== null &&
    "text" in payload &&
    typeof payload.text === "string"
      ? payload.text
      : "";
  if (!text.trim()) {
    throw new Error("转写服务没有返回可编辑文字，请重试。");
  }
  return text;
}

export function PolishVoiceButton({
  disabled,
  onTranscript,
  onBusyChange
}: PolishVoiceButtonProps) {
  const [phase, setPhase] = useState<VoicePhase>("idle");
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [elapsedMs, setElapsedMs] = useState(0);
  const [canRetryTranscription, setCanRetryTranscription] = useState(false);

  const mounted = useRef(false);
  const disabledRef = useRef(disabled);
  const onTranscriptRef = useRef(onTranscript);
  const operation = useRef(0);
  const recorder = useRef<MediaRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const chunks = useRef<Blob[]>([]);
  const upload = useRef<AbortController | null>(null);
  const retryBlob = useRef<Blob | null>(null);
  const timer = useRef<number | null>(null);
  const startedAt = useRef(0);
  const duration = useRef(0);

  disabledRef.current = disabled;
  onTranscriptRef.current = onTranscript;

  function clearTimer(): void {
    if (timer.current !== null) {
      window.clearInterval(timer.current);
      timer.current = null;
    }
  }

  function releaseCapture(): void {
    clearTimer();
    const activeRecorder = recorder.current;
    recorder.current = null;
    if (activeRecorder) {
      activeRecorder.ondataavailable = null;
      activeRecorder.onstop = null;
      activeRecorder.onerror = null;
      if (activeRecorder.state !== "inactive") {
        try {
          activeRecorder.stop();
        } catch {
          // The capture is already closing.
        }
      }
    }
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
    chunks.current = [];
    startedAt.current = 0;
  }

  function cancelOperations(): void {
    operation.current += 1;
    upload.current?.abort();
    upload.current = null;
    releaseCapture();
  }

  function isCurrent(token: number): boolean {
    return (
      mounted.current &&
      !disabledRef.current &&
      operation.current === token
    );
  }

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      cancelOperations();
      retryBlob.current = null;
    };
  }, []);

  useEffect(() => {
    if (!disabled) {
      return;
    }
    cancelOperations();
    retryBlob.current = null;
    setPhase("idle");
    setError("");
    setSuccess("");
    setElapsedMs(0);
    setCanRetryTranscription(false);
  }, [disabled]);

  async function uploadRecording(blob: Blob, token: number): Promise<void> {
    if (!isCurrent(token)) {
      return;
    }
    setPhase("transcribing");
    setError("");
    setSuccess("");
    setCanRetryTranscription(false);
    const controller = new AbortController();
    upload.current = controller;
    try {
      const text = await requestPolishTranscript(blob, controller.signal);
      if (!isCurrent(token) || controller.signal.aborted) {
        return;
      }
      retryBlob.current = null;
      setSuccess("转写完成，已填入回答，可继续编辑。");
      setPhase("success");
      try {
        onTranscriptRef.current(text, duration.current);
      } catch {
        retryBlob.current = blob;
        setSuccess("");
        setCanRetryTranscription(true);
        setPhase("error");
        setError("转写完成，但无法填入当前回答，请重试。");
      }
    } catch (caught) {
      if (
        !isCurrent(token) ||
        controller.signal.aborted ||
        (caught instanceof Error && caught.name === "AbortError")
      ) {
        return;
      }
      retryBlob.current = blob;
      setCanRetryTranscription(true);
      setPhase("error");
      setError(
        caught instanceof Error
          ? caught.message
          : "转写失败，请稍后重试。"
      );
    } finally {
      if (upload.current === controller) {
        upload.current = null;
      }
    }
  }

  function stopRecording(): void {
    const activeRecorder = recorder.current;
    if (
      disabledRef.current ||
      !mounted.current ||
      !activeRecorder ||
      activeRecorder.state !== "recording"
    ) {
      return;
    }
    clearTimer();
    setError("");
    setSuccess("");
    setCanRetryTranscription(false);
    setPhase("transcribing");
    try {
      duration.current = Math.max(0, Date.now() - startedAt.current);
      activeRecorder.stop();
    } catch {
      releaseCapture();
      setPhase("error");
      setError("无法停止录音，请重新录音。");
    }
  }

  async function startRecording(): Promise<void> {
    if (disabledRef.current || !mounted.current) {
      return;
    }
    cancelOperations();
    retryBlob.current = null;
    const token = operation.current;
    setPhase("requesting");
    setError("");
    setSuccess("");
    setElapsedMs(0);
    setCanRetryTranscription(false);

    let media: MediaStream | undefined;
    try {
      if (
        typeof MediaRecorder === "undefined" ||
        typeof navigator === "undefined" ||
        !navigator.mediaDevices?.getUserMedia
      ) {
        throw new Error("RECORDING_UNSUPPORTED");
      }
      media = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!isCurrent(token)) {
        media.getTracks().forEach((track) => track.stop());
        return;
      }
      const capturedStream = media;
      stream.current = capturedStream;
      const mimeType = selectRecordingMimeType();
      const activeRecorder = mimeType
        ? new MediaRecorder(capturedStream, { mimeType })
        : new MediaRecorder(capturedStream);
      const captureStartedAt = Date.now();
      const captureChunks: Blob[] = [];
      chunks.current = captureChunks;
      startedAt.current = captureStartedAt;
      duration.current = 0;

      activeRecorder.ondataavailable = (event) => {
        if (event.data.size > 0) {
          captureChunks.push(event.data);
        }
      };
      activeRecorder.onerror = () => {
        if (!isCurrent(token)) {
          return;
        }
        releaseCapture();
        retryBlob.current = null;
        setCanRetryTranscription(false);
        setPhase("error");
        setError("录音过程中发生错误，请重新录音。");
      };
      activeRecorder.onstop = () => {
        if (recorder.current === activeRecorder) {
          recorder.current = null;
        }
        if (stream.current === capturedStream) {
          stream.current = null;
        }
        capturedStream.getTracks().forEach((track) => track.stop());
        clearTimer();
        if (!duration.current) duration.current = Math.max(0, Date.now() - captureStartedAt);
        startedAt.current = 0;
        if (!isCurrent(token)) {
          chunks.current = [];
          return;
        }
        const contentType =
          activeRecorder.mimeType || mimeType || "audio/webm";
        const blob = new Blob(captureChunks, { type: contentType });
        chunks.current = [];
        const audioError = polishVoiceAudioError(blob);
        if (audioError) {
          retryBlob.current = null;
          setCanRetryTranscription(false);
          setPhase("error");
          setError(audioError);
          return;
        }
        retryBlob.current = null;
        void uploadRecording(blob, token);
      };
      recorder.current = activeRecorder;
      activeRecorder.start(250);
      timer.current = window.setInterval(() => {
        if (!isCurrent(token) || !startedAt.current) {
          return;
        }
        const elapsed = Date.now() - startedAt.current;
        if (elapsed >= MAX_RECORDING_MS) {
          setElapsedMs(MAX_RECORDING_MS);
          stopRecording();
          return;
        }
        setElapsedMs(elapsed);
      }, 250);
      setPhase("recording");
    } catch (caught) {
      media?.getTracks().forEach((track) => track.stop());
      if (stream.current === media) {
        stream.current = null;
      }
      if (!isCurrent(token)) {
        return;
      }
      releaseCapture();
      retryBlob.current = null;
      setCanRetryTranscription(false);
      setPhase("error");
      setError(recordingErrorMessage(caught));
    }
  }

  function retryTranscription(): void {
    const blob = retryBlob.current;
    if (!blob || disabledRef.current || !mounted.current) {
      return;
    }
    cancelOperations();
    const token = operation.current;
    void uploadRecording(blob, token);
  }

  function cancelRecording(): void {
    cancelOperations();
    retryBlob.current = null;
    setPhase("idle");
    setError("");
    setSuccess("");
    setElapsedMs(0);
    setCanRetryTranscription(false);
  }

  const active =
    phase === "requesting" ||
    phase === "recording" ||
    phase === "transcribing";

  useEffect(() => { onBusyChange?.(active); }, [active, onBusyChange]);

  return (
    <div className="polish-voice" data-phase={phase}>
      <div className="polish-voice__controls">
        {phase === "requesting" ? (
          <button
            className="polish-voice__button polish-voice__button--primary"
            disabled
            type="button"
          >
            <LoaderCircle aria-hidden="true" size={15} />
            正在请求麦克风…
          </button>
        ) : phase === "recording" ? (
          <button
            aria-label="停止录音"
            className="polish-voice__button polish-voice__button--stop"
            onClick={stopRecording}
            type="button"
          >
            <Square aria-hidden="true" fill="currentColor" size={13} />
            停止录音
            <span className="polish-voice__timer">
              {formatDuration(elapsedMs)}
            </span>
          </button>
        ) : phase === "transcribing" ? (
          <button
            className="polish-voice__button polish-voice__button--primary"
            disabled
            type="button"
          >
            <LoaderCircle aria-hidden="true" size={15} />
            正在转写…
          </button>
        ) : phase === "error" && canRetryTranscription ? (
          <button
            aria-label="重试转写"
            className="polish-voice__button polish-voice__button--primary"
            onClick={retryTranscription}
            type="button"
          >
            <RotateCcw aria-hidden="true" size={14} />
            重试转写
          </button>
        ) : (
          <button
            aria-label="开始语音输入"
            className="polish-voice__button polish-voice__button--primary"
            disabled={disabled}
            onClick={() => void startRecording()}
            type="button"
          >
            <Mic aria-hidden="true" size={15} />
            {phase === "error" || phase === "success"
              ? "重新录音"
              : "语音输入"}
          </button>
        )}
        {phase === "error" && canRetryTranscription ? (
          <button
            aria-label="开始语音输入"
            className="polish-voice__button"
            disabled={disabled}
            onClick={() => void startRecording()}
            type="button"
          >
            <Mic aria-hidden="true" size={15} />
            重新录音
          </button>
        ) : null}
        {active ? (
          <button
            aria-label="取消录音"
            className="polish-voice__button polish-voice__button--quiet"
            onClick={cancelRecording}
            type="button"
          >
            <X aria-hidden="true" size={14} />
            取消
          </button>
        ) : null}
      </div>
      {error ? (
        <p className="polish-voice__message polish-voice__message--error" role="alert">
          {error}
        </p>
      ) : null}
      {success && phase === "success" ? (
        <p className="polish-voice__message" role="status">
          {success}
        </p>
      ) : null}
    </div>
  );
}
