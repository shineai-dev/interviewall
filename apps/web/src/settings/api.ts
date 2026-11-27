import type {
  ProviderConnectionCheck,
  ProbeProviderConnectionRequest,
  ProviderSettings,
  SaveProviderConnectionRequest,
  SaveVoiceSettingsRequest,
  SetDefaultRouteRequest,
  VoiceSettings
} from "../../../../packages/contracts/src/index.js";

export class WorkspaceApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "WorkspaceApiError";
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
    | { error?: { code?: string; message?: string } };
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

export function readSettings(): Promise<ProviderSettings> {
  return requestJson<ProviderSettings>("/api/settings");
}

export function saveConnection(
  id: string,
  input: SaveProviderConnectionRequest
): Promise<ProviderSettings> {
  return requestJson<ProviderSettings>(
    `/api/settings/connections/${encodeURIComponent(id)}`,
    {
      body: JSON.stringify(input),
      method: "PUT"
    }
  );
}

export function deleteConnection(id: string): Promise<ProviderSettings> {
  return requestJson<ProviderSettings>(
    `/api/settings/connections/${encodeURIComponent(id)}`,
    { method: "DELETE" }
  );
}

export function checkConnection(
  id: string,
  model: string
): Promise<ProviderConnectionCheck> {
  return requestJson<ProviderConnectionCheck>(
    `/api/settings/connections/${encodeURIComponent(id)}/check`,
    {
      body: JSON.stringify({ model }),
      method: "POST"
    }
  );
}

export function discoverConnectionModels(
  id: string
): Promise<ProviderConnectionCheck> {
  return checkConnection(id, "");
}

export function probeProviderConnection(
  input: ProbeProviderConnectionRequest,
  signal: AbortSignal
): Promise<ProviderConnectionCheck> {
  return requestJson<ProviderConnectionCheck>(
    "/api/settings/provider-probe",
    {
      body: JSON.stringify(input),
      method: "POST",
      signal
    }
  );
}

export function setDefaultRoute(
  input: SetDefaultRouteRequest
): Promise<ProviderSettings> {
  return requestJson<ProviderSettings>("/api/settings/default", {
    body: JSON.stringify(input),
    method: "PUT"
  });
}

export function readVoiceSettings(): Promise<VoiceSettings> {
  return requestJson<VoiceSettings>("/api/settings/voice");
}

export function saveVoiceSettings(
  input: SaveVoiceSettingsRequest
): Promise<VoiceSettings> {
  return requestJson<VoiceSettings>("/api/settings/voice", {
    body: JSON.stringify(input),
    method: "PUT"
  });
}
