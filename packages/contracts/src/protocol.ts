export const APP_ID = "interviewall" as const;
export const PROTOCOL_VERSION = 1 as const;
export const WORKSPACE_ID_HEADER = "x-interviewall-workspace-id";

export interface HealthResponse {
  app: typeof APP_ID;
  protocolVersion: typeof PROTOCOL_VERSION;
  workspaceId: string;
}

export interface ApiErrorResponse {
  error: {
    code: string;
    message: string;
    [detail: string]: unknown;
  };
}
