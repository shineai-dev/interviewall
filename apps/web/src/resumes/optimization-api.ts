import type {
  CommitOptimizationDraftRequest,
  CreateOptimizationDraftRequest,
  DiscardOptimizationDraftRequest,
  OptimizationDraft,
  OptimizationDraftListResponse,
  RebaseOptimizationDraftRequest,
  ResumeVersion,
  UpdateOptimizationDraftRequest
} from "../../../../packages/contracts/src/index.js";

export class OptimizationApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = "OptimizationApiError";
  }
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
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
          [detail: string]: unknown;
        };
      };
  if (!response.ok) {
    const error =
      typeof payload === "object" &&
      payload !== null &&
      "error" in payload &&
      typeof payload.error === "object"
        ? payload.error
        : {};
    throw new OptimizationApiError(
      response.status,
      typeof error.code === "string" ? error.code : "REQUEST_FAILED",
      typeof error.message === "string" ? error.message : "简历优化请求失败。",
      error
    );
  }
  return payload as T;
}

export function listOptimizationDrafts(
  resumeId: string,
  roundId?: string
): Promise<OptimizationDraftListResponse> {
  const query = new URLSearchParams({ resumeId });
  if (roundId) {
    query.set("roundId", roundId);
  }
  return requestJson<OptimizationDraftListResponse>(
    `/api/optimization/drafts?${query.toString()}`
  );
}

export function createOptimizationDraft(
  input: CreateOptimizationDraftRequest
): Promise<OptimizationDraft> {
  return requestJson<OptimizationDraft>("/api/optimization/drafts", {
    body: JSON.stringify(input),
    method: "POST"
  });
}

export function readOptimizationDraft(draftId: string): Promise<OptimizationDraft> {
  return requestJson<OptimizationDraft>(
    `/api/optimization/drafts/${encodeURIComponent(draftId)}`
  );
}

export function updateOptimizationDraft(
  draftId: string,
  input: UpdateOptimizationDraftRequest
): Promise<OptimizationDraft> {
  return requestJson<OptimizationDraft>(
    `/api/optimization/drafts/${encodeURIComponent(draftId)}`,
    {
      body: JSON.stringify(input),
      method: "PATCH"
    }
  );
}

export function rebaseOptimizationDraft(
  draftId: string,
  input: RebaseOptimizationDraftRequest
): Promise<OptimizationDraft> {
  return requestJson<OptimizationDraft>(
    `/api/optimization/drafts/${encodeURIComponent(draftId)}/rebase`,
    {
      body: JSON.stringify(input),
      method: "PATCH"
    }
  );
}

export function commitOptimizationDraft(
  draftId: string,
  input: CommitOptimizationDraftRequest
): Promise<ResumeVersion> {
  return requestJson<ResumeVersion>(
    `/api/optimization/drafts/${encodeURIComponent(draftId)}/commit`,
    {
      body: JSON.stringify(input),
      method: "POST"
    }
  );
}

export function discardOptimizationDraft(
  draftId: string,
  input: DiscardOptimizationDraftRequest
): Promise<OptimizationDraft> {
  return requestJson<OptimizationDraft>(
    `/api/optimization/drafts/${encodeURIComponent(draftId)}/discard`,
    {
      body: JSON.stringify(input),
      method: "POST"
    }
  );
}
