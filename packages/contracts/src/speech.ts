export type TranscriptionBackendKind = "whisper_http" | "system_speech";

export interface VoiceSettings {
  backend: TranscriptionBackendKind;
  endpoint: string | null;
  language: string;
  timeoutMs: number;
  available: boolean;
  message: string;
}

export interface SaveVoiceSettingsRequest {
  backend: TranscriptionBackendKind;
  endpoint?: string | null;
  language: string;
  timeoutMs: number;
}

export type SpeechCategory = "asr" | "tts";
export type SpeechConnectionKind =
  | "local"
  | "tencent"
  | "groq"
  | "google"
  | "edge";

export interface SpeechCredentials {
  apiKey?: string;
  appId?: string;
  secretId?: string;
  secretKey?: string;
}

export interface SpeechConnection {
  id: string;
  kind: SpeechConnectionKind;
  name: string;
  enabled: boolean;
  voice?: string;
  hasCredentials: boolean;
  credentialSourceId?: string;
  local?: VoiceSettings;
}

export interface SpeechCategorySettings {
  fallback: boolean;
  connections: SpeechConnection[];
}

export interface SpeechSettings {
  asr: SpeechCategorySettings;
  tts: SpeechCategorySettings;
}

export interface SaveSpeechConnectionRequest {
  category: SpeechCategory;
  id?: string;
  kind: SpeechConnectionKind;
  name: string;
  enabled: boolean;
  voice?: string;
  credentials?: SpeechCredentials;
  credentialSourceId?: string;
  local?: SaveVoiceSettingsRequest;
}

export interface OrderSpeechConnectionsRequest {
  category: SpeechCategory;
  ids: string[];
  fallback: boolean;
}

export type VoiceDraftStatus =
  | "uploaded"
  | "transcribing"
  | "ready"
  | "failed"
  | "expired"
  | "submitted"
  | "discarded";

export interface VoiceDraftTimings {
  recordingStartWaitMs: number;
  recordedMs: number;
  uploadMs: number;
  transcriptionMs: number;
  calibrationMs: number;
  confirmationMs: number;
}

export interface VoiceDraft {
  transcriptionProvider?: string | null;
  id: string;
  roundId: string;
  promptId: string;
  requestId: string;
  status: VoiceDraftStatus;
  revision: number;
  contentType: string;
  audioBytes: number;
  recordingDurationMs: number;
  audioAvailable: boolean;
  transcript: string;
  timings: VoiceDraftTimings;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

export interface UploadRecordingInput {
  roundId: string;
  promptId: string;
  contentType: string;
  bytes: Uint8Array;
  recordingDurationMs: number;
  requestId: string;
  recordingStartedAt?: number;
  recordingStoppedAt?: number;
  uploadStartedAt?: number;
}

export interface SaveTranscriptRequest {
  text: string;
  revision: number;
}

export interface VoiceDraftListResponse {
  drafts: VoiceDraft[];
}
