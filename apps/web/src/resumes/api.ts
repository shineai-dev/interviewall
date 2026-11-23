import type {
  ArchiveResumeRequest,
  CreateResumeRequest,
  ResumeDetail,
  ResumeListResponse,
  ResumeVersion,
  SaveResumeVersionRequest
} from "../../../../packages/contracts/src/index.js";

export class ResumeApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = "ResumeApiError";
  }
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
        error: {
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
    throw new ResumeApiError(
      response.status,
      typeof error.code === "string" ? error.code : "REQUEST_FAILED",
      typeof error.message === "string" ? error.message : "请求失败",
      error
    );
  }

  return payload as T;
}

export function listResumes(): Promise<ResumeListResponse> {
  return requestJson<ResumeListResponse>("/api/resumes");
}

export function createResume(input: CreateResumeRequest): Promise<ResumeDetail> {
  return requestJson<ResumeDetail>("/api/resumes", {
    method: "POST",
    body: JSON.stringify(input)
  });
}

export function readResume(resumeId: string): Promise<ResumeDetail> {
  return requestJson<ResumeDetail>(
    `/api/resumes/${encodeURIComponent(resumeId)}`
  );
}

export function saveResumeVersion(
  resumeId: string,
  input: SaveResumeVersionRequest
): Promise<ResumeVersion> {
  return requestJson<ResumeVersion>(
    `/api/resumes/${encodeURIComponent(resumeId)}/versions`,
    {
      method: "POST",
      body: JSON.stringify(input)
    }
  );
}

export function archiveResume(
  resumeId: string,
  input: ArchiveResumeRequest
): Promise<ResumeDetail> {
  return requestJson<ResumeDetail>(
    `/api/resumes/${encodeURIComponent(resumeId)}/archive`,
    {
      method: "POST",
      body: JSON.stringify(input)
    }
  );
}
