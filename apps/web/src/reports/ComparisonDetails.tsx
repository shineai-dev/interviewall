import type {
  ComparisonInputTiming,
  ComparisonModelIdentity,
  Route
} from "../../../../packages/contracts/src/index.js";
import {
  formatEstimatedSpeechDuration,
  SPEECH_ESTIMATE_BASIS
} from "./speechEstimate.js";

const INPUT_MODE_LABELS = {
  text: "文字",
  voice: "语音"
} as const;

function formatDuration(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1_000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(
    2,
    "0"
  )}`;
}

function EmptyValue({ label }: { label: string }) {
  return (
    <span className="comparison-empty" aria-label={label}>
      —
    </span>
  );
}

function RouteValue({ route }: { route: Route }) {
  return (
    <span className="comparison-model-value">
      <span>{route.model}</span>
      <small>{route.connectionId}</small>
    </span>
  );
}

export function ComparisonModelDetails({
  models
}: {
  models: ComparisonModelIdentity;
}) {
  const assessment = models.assessmentModel;
  return (
    <dl className="comparison-model-details" aria-label="模型配置与实际评估">
      <div>
        <dt>对话配置历史</dt>
        <dd>
          {models.interviewModels.length === 0 ? (
            <EmptyValue label="暂无对话模型" />
          ) : (
            <ol className="comparison-model-history">
              {models.interviewModels.map((route) => (
                <li key={`${route.connectionId}:${route.model}`}>
                  <RouteValue route={route} />
                </li>
              ))}
            </ol>
          )}
        </dd>
      </div>
      <div>
        <dt>评估实际模型</dt>
        <dd>
          {assessment === null ? (
            <EmptyValue label="暂无评估模型" />
          ) : (
            <RouteValue route={assessment} />
          )}
        </dd>
      </div>
    </dl>
  );
}

export function ComparisonInputTimings({
  timings
}: {
  timings: readonly ComparisonInputTiming[];
}) {
  if (timings.length === 0) {
    return <EmptyValue label="暂无计时" />;
  }
  return (
    <div className="comparison-input-timings">
      {timings.map((timing) => {
        const { textSpeechEstimate } = timing;
        const candidateElapsedMs = timing.voiceTiming
          ? timing.voiceTiming.recordingStartWaitMs +
            timing.voiceTiming.recordedMs
          : timing.elapsedMs;
        const candidateAverageMs =
          timing.voiceTiming && timing.answerCount > 0
            ? candidateElapsedMs / timing.answerCount
            : timing.averageMs;
        return (
          <div
            aria-label={`${INPUT_MODE_LABELS[timing.inputMode]}用时`}
            key={timing.inputMode}
          >
            <span>{INPUT_MODE_LABELS[timing.inputMode]}</span>
            <span>{timing.answerCount} 题</span>
            <span>
              总{" "}
              <time
                dateTime={`PT${Math.floor(candidateElapsedMs / 1_000)}S`}
              >
                {formatDuration(candidateElapsedMs)}
              </time>
            </span>
            <span>均 {formatDuration(candidateAverageMs)}</span>
            {timing.inputMode === "text" && textSpeechEstimate ? (
              <span className="comparison-voice-phases">
                口述估算约{" "}
                {formatEstimatedSpeechDuration(
                  textSpeechEstimate.elapsedMs
                )}{" "}
                · 均{" "}
                {formatEstimatedSpeechDuration(
                  textSpeechEstimate.averageMs
                )}{" "}
                （{SPEECH_ESTIMATE_BASIS}）
              </span>
            ) : null}
            {timing.voiceTiming ? (
              <span className="comparison-voice-phases">
                等待{" "}
                {formatDuration(
                  timing.voiceTiming.recordingStartWaitMs
                )}
                {" · "}录音{" "}
                {formatDuration(timing.voiceTiming.recordedMs)}
                {" · "}上传 {formatDuration(timing.voiceTiming.uploadMs)}
                {" · "}转写{" "}
                {formatDuration(timing.voiceTiming.transcriptionMs)}
                {" · "}校对{" "}
                {formatDuration(timing.voiceTiming.calibrationMs)}
                {" · "}确认{" "}
                {formatDuration(timing.voiceTiming.confirmationMs)}
              </span>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
