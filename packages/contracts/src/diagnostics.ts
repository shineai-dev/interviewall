export interface CallDiagnostic {
  id: number;
  startedAt: number;
  durationMs: number;
  category: "model" | "asr" | "tts";
  purpose: string;
  provider: string;
  connectionId: string;
  connectionName: string;
  model: string;
  sessionId: string;
  requestId: string;
  attempt: number;
  status: "success" | "failed" | "cancelled";
  httpStatus: number | null;
  errorCode: string;
  message: string;
  inputTokens: number | null;
  outputTokens: number | null;
}
