import { estimateSpeechDurationMs, SPEECH_ESTIMATE_BASIS } from "../../../../packages/contracts/src/speech-estimate.js";
export * from "../../../../packages/contracts/src/speech-estimate.js";

export function formatEstimatedSpeechDuration(
  milliseconds: number
): string {
  const seconds = Math.max(
    1,
    Math.round(Math.max(0, milliseconds) / 1_000)
  );
  return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(
    seconds % 60
  ).padStart(2, "0")}`;
}

export function speechEstimateText(text: string): string | null {
  const durationMs = estimateSpeechDurationMs(text);
  return durationMs === null
    ? null
    : `口述估算约 ${formatEstimatedSpeechDuration(durationMs)}（${SPEECH_ESTIMATE_BASIS}）`;
}
