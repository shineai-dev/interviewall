import type {
  GenerateReportRequest,
  PracticeRequest,
  PracticeAttempt,
  PolishRequest,
  PolishResult,
  ReportPrompt,
  ReportState,
  RoundComparison,
  RoundDetail,
  StartRetestRequest
} from "../../../../packages/contracts/src/index.js";
import { WorkspaceApiError } from "../settings/api.js";

export interface ReportRecommendationsRequest {
  topicId: string;
}

export interface ReportRecommendationsResponse {
  recommendations: Record<string, string>;
  analyses: Record<string, NonNullable<ReportPrompt["analysis"]>>;
}

export interface BackfillReportScoresRequest {
  topicId: string;
}

async function requestJson<T>(
  path: string,
  init?: RequestInit
): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: {
      ...(init?.body === undefined ? {} : { "Content-Type": "application/json" }),
      ...init?.headers
    }
  });
  const payload = (await response.json()) as
    | T
    | {
        error?: {
          code?: string;
          message?: string;
        };
      };
  if (!response.ok) {
    const error =
      typeof payload === "object" && payload !== null && "error" in payload
        ? payload.error
        : undefined;
    throw new WorkspaceApiError(
      response.status,
      error?.code ?? "REQUEST_FAILED",
      error?.message ?? "请求失败"
    );
  }
  return payload as T;
}

export function readReport(
  roundId: string,
  signal?: AbortSignal
): Promise<ReportState> {
  return requestJson<ReportState>(
    `/api/rounds/${encodeURIComponent(roundId)}/report`,
    { signal }
  );
}

export function generateReport(
  roundId: string,
  input: GenerateReportRequest
): Promise<ReportState> {
  return requestJson<ReportState>(
    `/api/rounds/${encodeURIComponent(roundId)}/report`,
    {
      body: JSON.stringify(input),
      method: "POST"
    }
  );
}

export function generateReportRecommendations(
  roundId: string,
  input: ReportRecommendationsRequest
): Promise<ReportRecommendationsResponse> {
  return requestJson<ReportRecommendationsResponse>(
    `/api/rounds/${encodeURIComponent(roundId)}/report/recommendations`,
    {
      body: JSON.stringify(input),
      method: "POST"
    }
  );
}

export function backfillReportScores(
  roundId: string,
  input: BackfillReportScoresRequest,
  signal?: AbortSignal
): Promise<ReportState> {
  return requestJson<ReportState>(
    `/api/rounds/${encodeURIComponent(roundId)}/report/scores`,
    {
      body: JSON.stringify(input),
      method: "POST",
      signal
    }
  );
}

export function polishReportAnswer(
  roundId: string,
  input: PolishRequest
): Promise<PolishResult> {
  return requestJson<PolishResult>(
    `/api/rounds/${encodeURIComponent(roundId)}/report/polish`,
    {
      body: JSON.stringify(input),
      method: "POST"
    }
  );
}

export function startRetest(
  parentRoundId: string,
  input: Omit<StartRetestRequest, "parentRoundId">
): Promise<RoundDetail> {
  return requestJson<RoundDetail>(
    `/api/rounds/${encodeURIComponent(parentRoundId)}/retest`,
    {
      body: JSON.stringify({
        ...input,
        parentRoundId
      }),
      method: "POST"
    }
  );
}

export function readComparison(
  interviewId: string,
  signal?: AbortSignal
): Promise<RoundComparison> {
  return requestJson<RoundComparison>(
    `/api/interviews/${encodeURIComponent(interviewId)}/comparison`,
    { signal }
  );
}

export function readPractice(roundId: string, answerId: string, signal: AbortSignal) {
  return requestJson<PracticeAttempt[]>(
    "/api/rounds/" + encodeURIComponent(roundId) + "/report/practice?answerId=" + encodeURIComponent(answerId),
    { signal }
  );
}

export function submitPractice(roundId: string, input: PracticeRequest) {
  return requestJson<PracticeAttempt>(
    "/api/rounds/" + encodeURIComponent(roundId) + "/report/practice",
    { method:"POST", body:JSON.stringify(input) }
  );
}
