import type {
  SaveTranscriptRequest,
  VoiceDraft,
  VoiceDraftListResponse
} from "../../../../packages/contracts/src/index.js";
import { WorkspaceApiError } from "../settings/api.js";

async function readError(
  response: Response
): Promise<WorkspaceApiError> {
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    payload = undefined;
  }
  const error =
    typeof payload === "object" &&
    payload !== null &&
    "error" in payload &&
    typeof payload.error === "object" &&
    payload.error !== null
      ? (payload.error as { code?: unknown; message?: unknown })
      : undefined;
  return new WorkspaceApiError(
    response.status,
    typeof error?.code === "string" ? error.code : "REQUEST_FAILED",
    typeof error?.message === "string" ? error.message : "语音请求失败"
  );
}

async function requestJson<T>(
  path: string,
  init?: RequestInit
): Promise<T> {
  const response = await fetch(path, init);
  if (!response.ok) {
    throw await readError(response);
  }
  return (await response.json()) as T;
}

export function listVoiceDrafts(
  roundId: string,
  promptId: string
): Promise<VoiceDraftListResponse> {
  return requestJson<VoiceDraftListResponse>(
    `/api/rounds/${encodeURIComponent(roundId)}/prompts/` +
      `${encodeURIComponent(promptId)}/recordings`
  );
}

export async function uploadRecording(input: {
  roundId: string;
  promptId: string;
  blob: Blob;
  recordingDurationMs: number;
  recordingStartedAt: number;
  recordingStoppedAt: number;
  uploadStartedAt: number;
  requestId: string;
}): Promise<VoiceDraft> {
  const response = await fetch(
    `/api/rounds/${encodeURIComponent(input.roundId)}/prompts/` +
      `${encodeURIComponent(input.promptId)}/recordings`,
    {
      body: input.blob,
      headers: {
        "Content-Type": input.blob.type,
        "X-InterviewAll-Recording-Duration-Ms": String(
          Math.max(1, Math.round(input.recordingDurationMs))
        ),
        "X-InterviewAll-Recording-Started-At": String(
          Math.round(input.recordingStartedAt)
        ),
        "X-InterviewAll-Recording-Stopped-At": String(
          Math.round(input.recordingStoppedAt)
        ),
        "X-InterviewAll-Request-Id": input.requestId,
        "X-InterviewAll-Upload-Started-At": String(
          Math.round(input.uploadStartedAt)
        )
      },
      method: "POST"
    }
  );
  if (!response.ok) {
    throw await readError(response);
  }
  return (await response.json()) as VoiceDraft;
}

export function readVoiceDraft(draftId: string): Promise<VoiceDraft> {
  return requestJson<VoiceDraft>(
    `/api/voice-drafts/${encodeURIComponent(draftId)}`
  );
}

export function transcribeVoiceDraft(draftId: string): Promise<VoiceDraft> {
  return requestJson<VoiceDraft>(
    `/api/voice-drafts/${encodeURIComponent(draftId)}/transcribe`,
    { method: "POST" }
  );
}

export function saveVoiceTranscript(
  draftId: string,
  input: SaveTranscriptRequest
): Promise<VoiceDraft> {
  return requestJson<VoiceDraft>(
    `/api/voice-drafts/${encodeURIComponent(draftId)}/transcript`,
    {
      body: JSON.stringify(input),
      headers: {
        "Content-Type": "application/json"
      },
      method: "PUT"
    }
  );
}

export function discardVoiceDraft(draftId: string): Promise<VoiceDraft> {
  return requestJson<VoiceDraft>(
    `/api/voice-drafts/${encodeURIComponent(draftId)}/discard`,
    { method: "POST" }
  );
}
