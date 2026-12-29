import type {
  AnswerRequest,
  CreateInterviewRequest,
  DeleteInterviewResponse,
  DeleteResourceRequest,
  DeleteRoundResponse,
  Interview,
  InterviewListResponse,
  OvertimeRequest,
  RoundControlRequest,
  RoundDetail,
  RoundListResponse,
  SkipRequest,
  StartRoundRequest,
  SwitchRoundRouteRequest
} from "@interviewall/contracts";
import { WorkspaceApiError } from "../settings/api.js";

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
          round?: RoundDetail;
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

export function listInterviews(): Promise<InterviewListResponse> {
  return requestJson<InterviewListResponse>("/api/interviews");
}

export function createInterview(
  input: CreateInterviewRequest
): Promise<Interview> {
  return requestJson<Interview>("/api/interviews", {
    body: JSON.stringify(input),
    method: "POST"
  });
}

export function readInterview(interviewId: string): Promise<Interview> {
  return requestJson<Interview>(
    `/api/interviews/${encodeURIComponent(interviewId)}`
  );
}

export function deleteInterview(
  interviewId: string,
  input: DeleteResourceRequest
): Promise<DeleteInterviewResponse> {
  return requestJson<DeleteInterviewResponse>(
    `/api/interviews/${encodeURIComponent(interviewId)}`,
    {
      body: JSON.stringify(input),
      method: "DELETE"
    }
  );
}

export function listRounds(interviewId: string): Promise<RoundListResponse> {
  return requestJson<RoundListResponse>(
    `/api/interviews/${encodeURIComponent(interviewId)}/rounds`
  );
}

export function startRound(
  interviewId: string,
  input: StartRoundRequest
): Promise<RoundDetail> {
  return requestJson<RoundDetail>(
    `/api/interviews/${encodeURIComponent(interviewId)}/rounds`,
    {
      body: JSON.stringify(input),
      method: "POST"
    }
  );
}

export function readRound(roundId: string): Promise<RoundDetail> {
  return requestJson<RoundDetail>(
    `/api/rounds/${encodeURIComponent(roundId)}`
  );
}

export function deleteRound(
  roundId: string,
  input: DeleteResourceRequest
): Promise<DeleteRoundResponse> {
  return requestJson<DeleteRoundResponse>(
    `/api/rounds/${encodeURIComponent(roundId)}`,
    {
      body: JSON.stringify(input),
      method: "DELETE"
    }
  );
}

export function showPrompt(
  roundId: string,
  promptId: string
): Promise<RoundDetail> {
  return requestJson<RoundDetail>(
    `/api/rounds/${encodeURIComponent(roundId)}/prompts/${encodeURIComponent(promptId)}/show`,
    { method: "POST" }
  );
}

export function answerPrompt(
  roundId: string,
  promptId: string,
  input: AnswerRequest
): Promise<RoundDetail> {
  return requestJson<RoundDetail>(
    `/api/rounds/${encodeURIComponent(roundId)}/prompts/${encodeURIComponent(promptId)}/answer`,
    {
      body: JSON.stringify(input),
      method: "POST"
    }
  );
}

export function skipPrompt(
  roundId: string,
  promptId: string,
  input: SkipRequest
): Promise<RoundDetail> {
  return requestJson<RoundDetail>(
    `/api/rounds/${encodeURIComponent(roundId)}/prompts/${encodeURIComponent(promptId)}/skip`,
    {
      body: JSON.stringify(input),
      method: "POST"
    }
  );
}

export function advanceRound(roundId: string): Promise<RoundDetail> {
  return requestJson<RoundDetail>(
    `/api/rounds/${encodeURIComponent(roundId)}/advance`,
    { method: "POST" }
  );
}

export function chooseOvertime(roundId: string, input: OvertimeRequest): Promise<RoundDetail> {
  return requestJson<RoundDetail>(`/api/rounds/${encodeURIComponent(roundId)}/overtime`, {
    body: JSON.stringify(input),
    method: "POST"
  });
}

export function controlRound(
  roundId: string,
  action: "pause" | "resume" | "finish",
  input: RoundControlRequest
): Promise<RoundDetail> {
  return requestJson<RoundDetail>(
    `/api/rounds/${encodeURIComponent(roundId)}/${action}`,
    {
      body: JSON.stringify(input),
      method: "POST"
    }
  );
}

export function switchRoundRoute(
  roundId: string,
  input: SwitchRoundRouteRequest
): Promise<RoundDetail> {
  return requestJson<RoundDetail>(
    `/api/rounds/${encodeURIComponent(roundId)}/route`,
    {
      body: JSON.stringify(input),
      method: "POST"
    }
  );
}
