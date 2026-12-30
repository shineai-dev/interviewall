export interface Route {
  connectionId: string;
  model: string;
}

export type ModelPurpose =
  | "intro"
  | "plan"
  | "question"
  | "report"
  | "practice"
  | "polish"
  | "resume";

export interface ModelMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ModelCompletionRequest {
  route: Route;
  conversationId: string;
  requestId: string;
  purpose: ModelPurpose;
  messages: readonly ModelMessage[];
}

export interface ModelGateway {
  deleteSession?(id: string): Promise<void>;
  complete(
    input: ModelCompletionRequest,
    signal: AbortSignal
  ): Promise<string>;
}

export type ProviderKind = "api" | "codex" | "dsh" | "codebuddy";

export interface ProviderConnection {
  id: string;
  kind: ProviderKind;
  name: string;
  endpoint: string | null;
  defaultModel: string;
  models: string[];
  credentialStored: boolean;
  updatedAt: number;
}

export interface ProviderSettings {
  connections: ProviderConnection[];
  defaultRoute: Route | null;
  roundOverride?: { route: Route; changedAt: number };
}

export function effectiveRoundRoute(
  round: { route: Route; createdAt: number; routeHistory: { changedAt: number }[] },
  override: ProviderSettings["roundOverride"]
): Route {
  const selectedAt = round.routeHistory.at(-1)?.changedAt ?? round.createdAt;
  return override && override.changedAt > selectedAt ? override.route : round.route;
}

export interface SaveProviderConnectionRequest {
  kind: ProviderKind;
  name: string;
  endpoint?: string | null;
  apiKey?: string;
  defaultModel: string;
  models?: string[];
}

export interface ProbeProviderConnectionRequest {
  kind: ProviderKind;
  endpoint?: string | null;
  apiKey?: string;
}

export interface SetDefaultRouteRequest {
  route: Route;
}

export interface CheckProviderConnectionRequest {
  model: string;
}

export interface ProviderModel {
  id: string;
  label?: string;
}

export interface ProviderConnectionCheck {
  valid: boolean;
  message: string;
  models: ProviderModel[];
}
