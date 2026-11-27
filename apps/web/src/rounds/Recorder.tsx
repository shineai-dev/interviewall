import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent
} from "react";

import type {
  RoundDetail,
  VoiceDraft
} from "../../../../packages/contracts/src/index.js";
import { answerPrompt } from "../interviews/api.js";
import {
  discardVoiceDraft,
  listVoiceDrafts,
  readVoiceDraft,
  saveVoiceTranscript,
  transcribeVoiceDraft,
  uploadRecording
} from "./api.js";
import { WorkspaceApiError } from "../settings/api.js";
import {
  shouldSubmitAnswerOnKeyDown,
  type AnswerShortcutEvent
} from "./interaction.js";

const MIME_CANDIDATES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
  "audio/ogg",
  "audio/mp4",
  "audio/wav"
] as const;

type RecorderPhase =
  | "idle"
  | "requesting"
  | "recording"
  | "uploading"
  | "transcribing"
  | "ready"
  | "failed";

interface PendingRecording {
  blob: Blob;
  draftEpoch: number;
  recordingDurationMs: number;
  recordingStartedAt: number;
  recordingStoppedAt: number;
  uploadStartedAt: number;
  requestId: string;
}

interface RecorderProps {
  roundId: string;
  promptId: string;
  disabled: boolean;
  onAnswered: (detail: RoundDetail) => boolean;
  onSwitchToText: () => void;
  onRecordingActiveChange: (active: boolean) => void;
  onRecordingStart: () => void;
  onOpenSettings: () => void;
}

type TranscriptionProviderDraft = {
  transcriptionProvider?: string | null;
};

export function transcriptionProviderLabel(
  draft: TranscriptionProviderDraft
): string {
  const provider = draft.transcriptionProvider?.trim();
  return provider ? provider : "服务未标注";
}

interface VoiceTranscriptShortcutInput {
  canEdit: boolean;
  disabled: boolean;
  event: AnswerShortcutEvent;
  submitting: boolean;
  transcript: string;
}

export function shouldSubmitVoiceTranscriptOnKeyDown(
  input: VoiceTranscriptShortcutInput
): boolean {
  return (
    input.canEdit &&
    !input.disabled &&
    !input.submitting &&
    input.transcript.trim().length > 0 &&
    shouldSubmitAnswerOnKeyDown(input.event)
  );
}

export function selectRecordingMimeType(
  supported: (mimeType: string) => boolean = (mimeType) =>
    typeof MediaRecorder !== "undefined" &&
    typeof MediaRecorder.isTypeSupported === "function" &&
    MediaRecorder.isTypeSupported(mimeType)
): string | null {
  return MIME_CANDIDATES.find(supported) ?? null;
}

function requestId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

function formatDuration(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1_000));
  return `${String(Math.floor(totalSeconds / 60)).padStart(2, "0")}:${String(
    totalSeconds % 60
  ).padStart(2, "0")}`;
}

function wait(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = window.setTimeout(finish, milliseconds);
    function finish(): void {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    }
    signal.addEventListener("abort", finish, { once: true });
  });
}

function isTransientPollError(error: unknown): boolean {
  return !(error instanceof WorkspaceApiError) || error.status >= 500;
}

export function Recorder({
  roundId,
  promptId,
  disabled,
  onAnswered,
  onSwitchToText,
  onRecordingActiveChange,
  onRecordingStart,
  onOpenSettings
}: RecorderProps) {
  const [draft, setDraft] = useState<VoiceDraft | null>(null);
  const [transcript, setTranscript] = useState("");
  const [savedTranscript, setSavedTranscript] = useState("");
  const [phase, setPhase] = useState<RecorderPhase>("idle");
  const [error, setError] = useState("");
  const [recordingStartedAt, setRecordingStartedAt] = useState<number | null>(
    null
  );
  const [pending, setPending] = useState<PendingRecording | null>(null);
  const captureActive =
    phase === "requesting" || phase === "recording";
  const recorder = useRef<MediaRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const answerRequestIds = useRef(new Map<string, string>());
  const mounted = useRef(false);
  const eligible = useRef(!disabled);
  const generation = useRef(0);
  const draftEpoch = useRef(0);

  eligible.current = !disabled;

  function ownsDraft(epoch: number): boolean {
    return mounted.current && draftEpoch.current === epoch;
  }

  function cancelRecorder(): void {
    generation.current += 1;
    if (recorder.current?.state !== "inactive") {
      recorder.current?.stop();
    }
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
    recorder.current = null;
  }

  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    const initialEpoch = draftEpoch.current;
    void listVoiceDrafts(roundId, promptId)
      .then(({ drafts }) => {
        if (
          controller.signal.aborted ||
          draftEpoch.current !== initialEpoch
        ) {
          return;
        }
        const latest = drafts.find(
          (item) =>
            item.status !== "submitted" && item.status !== "discarded"
        );
        if (!latest) {
          return;
        }
        setDraft(latest);
        setTranscript(latest.transcript);
        setSavedTranscript(latest.transcript);
        if (latest.status === "transcribing") {
          setPhase("transcribing");
          void followTranscription(
            latest,
            controller.signal,
            initialEpoch
          );
        } else if (latest.status === "uploaded" && latest.audioAvailable) {
          void runTranscription(
            latest,
            controller.signal,
            initialEpoch
          );
        } else {
          setPhase(latest.status === "failed" ? "failed" : "ready");
        }
      })
      .catch(() => undefined);
    return () => {
      mounted.current = false;
      controller.abort();
      cancelRecorder();
      onRecordingActiveChange(false);
    };
  }, [roundId, promptId]);

  useEffect(() => {
    onRecordingActiveChange(captureActive);
  }, [captureActive]);

  useEffect(() => {
    eligible.current = !disabled;
    if (!disabled) {
      return;
    }
    cancelRecorder();
    onRecordingActiveChange(false);
    setRecordingStartedAt(null);
    setPhase((current) =>
      current === "requesting" || current === "recording"
        ? "idle"
        : current
    );
  }, [disabled]);

  async function startRecording(): Promise<void> {
    if (!mounted.current || !eligible.current || disabled) {
      return;
    }
    onRecordingStart();
    onRecordingActiveChange(true);
    const operationGeneration = generation.current + 1;
    generation.current = operationGeneration;
    draftEpoch.current += 1;
    setPending(null);
    setError("");
    setPhase("requesting");
    try {
      if (
        typeof MediaRecorder === "undefined" ||
        !navigator.mediaDevices?.getUserMedia
      ) {
        throw new Error("RECORDING_UNSUPPORTED");
      }
      const media = await navigator.mediaDevices.getUserMedia({
        audio: true
      });
      if (
        !mounted.current ||
        !eligible.current ||
        operationGeneration !== generation.current
      ) {
        media.getTracks().forEach((track) => track.stop());
        return;
      }
      stream.current = media;
      const mimeType = selectRecordingMimeType();
      const recorderInstance = mimeType
        ? new MediaRecorder(media, { mimeType })
        : new MediaRecorder(media);
      const chunks: Blob[] = [];
      const captureStartedAt = Date.now();
      setRecordingStartedAt(captureStartedAt);
      recorderInstance.addEventListener("dataavailable", (event) => {
        if (event.data.size > 0) {
          chunks.push(event.data);
        }
      });
      recorderInstance.addEventListener(
        "stop",
        () => {
          const stoppedAt = Date.now();
          const duration = Math.max(1, stoppedAt - captureStartedAt);
          const contentType =
            recorderInstance.mimeType || mimeType || "audio/webm";
          media.getTracks().forEach((track) => track.stop());
          if (recorder.current === recorderInstance) {
            stream.current = null;
            recorder.current = null;
          }
          if (
            !mounted.current ||
            !eligible.current ||
            operationGeneration !== generation.current
          ) {
            return;
          }
          const blob = new Blob(chunks, { type: contentType });
          if (blob.size === 0) {
            setPending(null);
            setRecordingStartedAt(null);
            setPhase("idle");
            setError("未捕获到有效音频，请重新录音。");
            onRecordingActiveChange(false);
            return;
          }
          const recording: PendingRecording = {
            blob,
            draftEpoch: draftEpoch.current,
            recordingDurationMs: duration,
            recordingStartedAt: captureStartedAt,
            recordingStoppedAt: stoppedAt,
            uploadStartedAt: stoppedAt,
            requestId: requestId("recording-upload")
          };
          setPending(recording);
          void uploadPending(recording);
        },
        { once: true }
      );
      recorder.current = recorderInstance;
      recorderInstance.start(250);
      setPhase("recording");
    } catch (caught) {
      if (
        !mounted.current ||
        operationGeneration !== generation.current
      ) {
        return;
      }
      stream.current?.getTracks().forEach((track) => track.stop());
      stream.current = null;
      recorder.current = null;
      setPhase("failed");
      onRecordingActiveChange(false);
      if (
        caught instanceof DOMException &&
        (caught.name === "NotAllowedError" ||
          caught.name === "PermissionDeniedError")
      ) {
        setError(
          "无法使用麦克风。请在浏览器中允许麦克风权限，或改用文字回答。"
        );
      } else if (
        caught instanceof Error &&
        caught.message === "RECORDING_UNSUPPORTED"
      ) {
        setError("当前浏览器不支持录音，请改用文字回答。");
      } else {
        setError("无法开始录音，请检查本机麦克风后重试。");
      }
    }
  }

  function stopRecording(): void {
    if (
      eligible.current &&
      recorder.current?.state === "recording"
    ) {
      setPhase("uploading");
      onRecordingActiveChange(false);
      recorder.current.stop();
    }
  }

  async function uploadPending(recording: PendingRecording): Promise<void> {
    setPhase("uploading");
    setError("");
    try {
      const uploaded = await uploadRecording({
        blob: recording.blob,
        promptId,
        recordingDurationMs: recording.recordingDurationMs,
        recordingStartedAt: recording.recordingStartedAt,
        recordingStoppedAt: recording.recordingStoppedAt,
        roundId,
        uploadStartedAt: recording.uploadStartedAt,
        requestId: recording.requestId
      });
      if (
        !mounted.current ||
        draftEpoch.current !== recording.draftEpoch
      ) {
        return;
      }
      draftEpoch.current += 1;
      const currentEpoch = draftEpoch.current;
      setPending(null);
      setDraft(uploaded);
      setTranscript(uploaded.transcript);
      setSavedTranscript(uploaded.transcript);
      await runTranscription(uploaded, undefined, currentEpoch);
    } catch (caught) {
      if (
        !mounted.current ||
        draftEpoch.current !== recording.draftEpoch
      ) {
        return;
      }
      setPhase("failed");
      setError(
        caught instanceof Error
          ? `录音已保存在当前页面，上传失败。${caught.message}`
          : "录音上传失败，可以在当前页面重试。"
      );
    }
  }

  async function runTranscription(
    current: VoiceDraft,
    signal?: AbortSignal,
    expectedEpoch = draftEpoch.current
  ): Promise<void> {
    if (!mounted.current || draftEpoch.current !== expectedEpoch) {
      return;
    }
    setPhase("transcribing");
    setError("");
    try {
      const transcribed = await transcribeVoiceDraft(current.id);
      if (
        !mounted.current ||
        signal?.aborted ||
        draftEpoch.current !== expectedEpoch
      ) {
        return;
      }
      setDraft(transcribed);
      setTranscript(transcribed.transcript);
      setSavedTranscript(transcribed.transcript);
      setPhase("ready");
    } catch (caught) {
      if (
        !mounted.current ||
        signal?.aborted ||
        draftEpoch.current !== expectedEpoch
      ) {
        return;
      }
      let latest = current;
      try {
        latest = await readVoiceDraft(current.id);
      } catch {
        // Keep the last known draft if the refresh also fails.
      }
      if (
        !mounted.current ||
        signal?.aborted ||
        draftEpoch.current !== expectedEpoch
      ) {
        return;
      }
      setDraft(latest);
      setTranscript(latest.transcript);
      setSavedTranscript(latest.transcript);
      if (latest.status === "transcribing") {
        await followTranscription(
          latest,
          signal ?? new AbortController().signal,
          expectedEpoch
        );
        return;
      }
      if (
        latest.status === "ready" ||
        latest.status === "expired" ||
        latest.status === "submitted" ||
        latest.status === "discarded"
      ) {
        setPhase("ready");
        return;
      }
      setPhase("failed");
      setError(
        caught instanceof Error
          ? `转写失败。录音仍可重试。${caught.message}`
          : "转写失败。录音仍可重试。"
      );
    }
  }

  async function followTranscription(
    current: VoiceDraft,
    signal: AbortSignal,
    expectedEpoch: number
  ): Promise<void> {
    let latest = current;
    let transientFailures = 0;
    setPhase("transcribing");
    setError("");
    while (
      mounted.current &&
      !signal.aborted &&
      draftEpoch.current === expectedEpoch
    ) {
      await wait(500, signal);
      if (
        !mounted.current ||
        signal.aborted ||
        draftEpoch.current !== expectedEpoch
      ) {
        return;
      }
      try {
        latest = await readVoiceDraft(current.id);
        transientFailures = 0;
      } catch (caught) {
        if (
          !mounted.current ||
          signal.aborted ||
          draftEpoch.current !== expectedEpoch ||
          !isTransientPollError(caught)
        ) {
          if (
            !mounted.current ||
            signal.aborted ||
            draftEpoch.current !== expectedEpoch
          ) {
            return;
          }
          setDraft(latest);
          setTranscript(latest.transcript);
          setSavedTranscript(latest.transcript);
          setPhase("failed");
          setError(
            caught instanceof Error
              ? caught.message
              : "无法读取转写进度。"
          );
          return;
        }
        transientFailures += 1;
        if (transientFailures < 5) {
          continue;
        }
        setPhase("failed");
        setError("暂时无法读取转写进度，请稍后重试。");
        return;
      }
      if (
        !mounted.current ||
        signal.aborted ||
        draftEpoch.current !== expectedEpoch
      ) {
        return;
      }
      setDraft(latest);
      setTranscript(latest.transcript);
      setSavedTranscript(latest.transcript);
      if (latest.status === "transcribing") {
        continue;
      }
      if (latest.status === "uploaded") {
        await runTranscription(latest, signal, expectedEpoch);
        return;
      }
      if (latest.status === "failed") {
        setPhase("failed");
        setError(
          latest.lastError ?? "转写失败，可以重试同一录音。"
        );
        return;
      }
      setPhase("ready");
      return;
    }
  }

  async function saveTranscript(): Promise<VoiceDraft | null> {
    if (!draft) {
      return null;
    }
    if (transcript === savedTranscript) {
      return draft;
    }
    const epoch = draftEpoch.current;
    setError("");
    try {
      const saved = await saveVoiceTranscript(draft.id, {
        revision: draft.revision,
        text: transcript
      });
      if (!ownsDraft(epoch)) {
        return null;
      }
      setDraft(saved);
      setTranscript((current) =>
        current === transcript ? saved.transcript : current
      );
      setSavedTranscript(saved.transcript);
      return saved;
    } catch (caught) {
      if (ownsDraft(epoch)) {
        setError(
          caught instanceof Error ? caught.message : "无法保存转写文字。"
        );
      }
      return null;
    }
  }

  async function submitAnswer(): Promise<void> {
    if (!draft || transcript.trim().length === 0) {
      setError("请先确认一段非空的回答文字。");
      return;
    }
    const epoch = draftEpoch.current;
    const controlGeneration = generation.current;
    setError("");
    setPhase("uploading");
    try {
      const saved = await saveTranscript();
      if (
        !saved ||
        !ownsDraft(epoch) ||
        !eligible.current ||
        controlGeneration !== generation.current
      ) {
        return;
      }
      const text = saved.transcript;
      const key = `${saved.id}:${text}`;
      const stableRequestId =
        answerRequestIds.current.get(key) ?? requestId("voice-answer");
      answerRequestIds.current.set(key, stableRequestId);
      const detail = await answerPrompt(roundId, promptId, {
        input: { mode: "voice" },
        requestId: stableRequestId,
        text,
        voiceDraftId: saved.id
      });
      // The round owns the accepted answer even if the user switched input modes.
      if (onAnswered(detail) && ownsDraft(epoch)) {
        answerRequestIds.current.delete(key);
      }
    } catch (caught) {
      if (
        ownsDraft(epoch) &&
        controlGeneration === generation.current &&
        eligible.current
      ) {
        setError(
          caught instanceof Error ? caught.message : "语音回答提交失败。"
        );
      }
    } finally {
      if (ownsDraft(epoch)) {
        setPhase("ready");
      }
    }
  }

  async function discardAndSwitchToText(): Promise<void> {
    const epoch = ++draftEpoch.current;
    cancelRecorder();
    const controlGeneration = generation.current;
    setPending(null);
    if (draft && draft.status !== "submitted" && draft.status !== "discarded") {
      try {
        await discardVoiceDraft(draft.id);
      } catch {
        // The text answer path also discards prompt drafts transactionally.
      }
    }
    if (!ownsDraft(epoch)) {
      return;
    }
    setDraft(null);
    setTranscript("");
    setSavedTranscript("");
    setPhase("idle");
    if (controlGeneration === generation.current) {
      onSwitchToText();
    }
  }

  async function discardDraft(): Promise<void> {
    if (!draft || !window.confirm("放弃这段录音及其音频？")) {
      return;
    }
    const epoch = ++draftEpoch.current;
    cancelRecorder();
    try {
      await discardVoiceDraft(draft.id);
      if (!ownsDraft(epoch)) {
        return;
      }
      setDraft(null);
      setTranscript("");
      setSavedTranscript("");
      setPhase("idle");
      setError("");
    } catch (caught) {
      if (ownsDraft(epoch)) {
        setError(
          caught instanceof Error ? caught.message : "无法放弃录音。"
        );
      }
    }
  }

  const recordingElapsed =
    phase === "recording" && recordingStartedAt !== null
      ? Math.max(0, Date.now() - recordingStartedAt)
      : draft?.recordingDurationMs ?? 0;
  const editable =
    draft !== null &&
    (phase === "ready" || draft.status === "ready" || draft.status === "expired");
  const canEdit =
    !disabled && !captureActive && phase !== "uploading" && phase !== "transcribing";
  const submitting = phase === "uploading" || phase === "transcribing";

  return (
    <section className="voice-recorder" aria-label="语音回答">
      {error ? (
        <p className="notice notice--error" role="alert">{error}</p>
      ) : null}

      <div className="voice-recorder-heading">
        <div>
          <p className="section-kicker">语音回答录音</p>
          <h4>
            {phase === "recording"
              ? "录音中"
              : phase === "uploading"
                ? "正在上传"
                : phase === "transcribing"
                  ? "正在转写"
                  : draft
                    ? "校对转写"
                    : "准备录音"}
          </h4>
        </div>
        <time className="recording-duration">
          {formatDuration(recordingElapsed)}
        </time>
      </div>
      {draft ? (
        <p className="voice-provider-note">
          转写服务
          <strong>
            {transcriptionProviderLabel(draft)}
          </strong>
        </p>
      ) : null}

      {phase === "recording" ? (
        <button
          className="button button--danger"
          type="button"
          onClick={stopRecording}
        >
          停止并转写
        </button>
      ) : phase === "requesting" ? (
        <button className="button button--quiet" type="button" disabled>
          正在请求麦克风…
        </button>
      ) : phase === "uploading" ? (
        <button className="button button--quiet" type="button" disabled>
          正在保存录音…
        </button>
      ) : phase === "transcribing" ? (
        <button className="button button--quiet" type="button" disabled>
          正在转写…
        </button>
      ) : phase === "failed" && pending ? (
        <button
          className="button button--primary"
          type="button"
          onClick={() => void uploadPending(pending)}
        >
          重试上传
        </button>
      ) : phase === "failed" && draft?.audioAvailable ? (
        <button
          className="button button--primary"
          type="button"
          onClick={() => void runTranscription(draft)}
        >
          重试同一录音
        </button>
      ) : (
        <button
          className="button button--primary"
          type="button"
          onClick={() => void startRecording()}
          disabled={disabled}
        >
          {draft ? "重新录音" : "开始录音"}
        </button>
      )}

      {editable ? (
        <>
          <label className="field voice-transcript">
            <span>转写文字</span>
            <textarea
              aria-label="转写文字"
              aria-keyshortcuts="Control+Enter"
              value={transcript}
              onChange={(event) => setTranscript(event.target.value)}
              onKeyDown={(
                event: ReactKeyboardEvent<HTMLTextAreaElement>
              ) => {
                if (
                  shouldSubmitVoiceTranscriptOnKeyDown({
                    canEdit,
                    disabled,
                    event: {
                      ctrlKey: event.ctrlKey,
                      isComposing: event.nativeEvent.isComposing,
                      key: event.key,
                      keyCode: event.nativeEvent.keyCode
                    },
                    submitting,
                    transcript
                  })
                ) {
                  event.preventDefault();
                  void submitAnswer();
                }
              }}
              rows={7}
              disabled={!canEdit}
              placeholder="转写结果可能不准确，请校对后提交。"
            />
          </label>
          <p className="voice-draft-note">
            {draft.audioAvailable
              ? "录音将在提交、放弃或 24 小时无活动后清理。"
              : "音频已清理，转写文字仍可编辑和提交。"}
          </p>
          <div className="voice-actions">
            <button
              className="button button--quiet"
              type="button"
              onClick={() => void saveTranscript()}
              disabled={!canEdit || transcript === savedTranscript}
            >
              {transcript === savedTranscript ? "校对已保存" : "保存校对"}
            </button>
            <span className="voice-submit-hint">Ctrl+Enter 提交</span>
            <button
              className="button button--primary"
              type="button"
              aria-keyshortcuts="Control+Enter"
              onClick={() => void submitAnswer()}
              disabled={!canEdit || transcript.trim().length === 0}
            >
              确认并提交语音回答
            </button>
          </div>
        </>
      ) : null}

      <div className="voice-secondary-actions">
        <button
          className="text-button"
          type="button"
          onClick={() => void discardAndSwitchToText()}
          disabled={disabled && phase !== "failed"}
        >
          改用文字回答
        </button>
        {draft && draft.status !== "submitted" ? (
          <button
            className="text-button text-button--danger"
            type="button"
            onClick={() => void discardDraft()}
            disabled={captureActive || phase === "uploading"}
          >
            放弃录音
          </button>
        ) : null}
        <button
          className="text-button"
          type="button"
          onClick={onOpenSettings}
        >
          转写设置
        </button>
      </div>
    </section>
  );
}
