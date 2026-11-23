import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  AcpAgentConnection,
  CodexAgentConnection,
  ConversationRuntime,
  ModelClientError,
  OpenAICompatibleConnection,
  createConversationConnection,
  normalizeOpenAIEndpoint,
  resolveInstalledAgentCommand,
  type AgentCommand,
  type AgentKind,
  type ConversationConnection,
  type ModelEvent
} from "@learnall/ai";

import type {
  ModelCompletionRequest,
  ModelGateway,
  ProviderConnection,
  ProviderConnectionCheck,
  ProviderKind,
  ProviderModel,
  ProviderSettings,
  Route,
  SaveProviderConnectionRequest
} from "../../../packages/contracts/src/index.js";

const MAX_MODELS = 200;
const MAX_MODEL_LENGTH = 240;
const MAX_NAME_LENGTH = 120;
const PROVIDER_TIMEOUT_MS = 85_000;
const PROVIDER_KINDS = new Set<ProviderKind>([
  "api",
  "codex",
  "dsh",
  "codebuddy"
]);

interface PersistedConnection {
  id: string;
  kind: ProviderKind;
  name: string;
  endpoint: string | null;
  defaultModel: string;
  models: string[];
  credentialReference: string | null;
  credentialOrigin: string | null;
  updatedAt: number;
}

interface PersistedSettings {
  version: 1;
  connections: PersistedConnection[];
  defaultRoute: Route | null;
  destinations: Record<
    string,
    {
      kind: ProviderKind;
      endpoint: string | null;
    }
  >;
}

interface CredentialBundle {
  version: 1;
  origin: string;
  apiKey: string;
}

export interface CredentialVault {
  delete(reference: string): Promise<void>;
  has(reference: string): Promise<boolean>;
  read(reference: string): Promise<string | undefined>;
  write(reference: string, secret: string): Promise<void>;
}

export interface ProviderSettingsOptions {
  dataDir: string;
  vault?: CredentialVault;
  now?: () => number;
}

export interface ProviderGatewayOptions {
  dataDir: string;
  settings: ProviderSettingsService;
  commandResolver?: (kind: AgentKind) => Promise<AgentCommand>;
  connectionFactory?: typeof createConversationConnection;
  timeoutMs?: number;
  newId?: () => string;
}

export class ProviderSettingsError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "ProviderSettingsError";
  }
}

export class MemoryCredentialVault implements CredentialVault {
  readonly values = new Map<string, string>();

  async delete(reference: string): Promise<void> {
    this.values.delete(reference);
  }

  async has(reference: string): Promise<boolean> {
    return this.values.has(reference);
  }

  async read(reference: string): Promise<string | undefined> {
    return this.values.get(reference);
  }

  async write(reference: string, secret: string): Promise<void> {
    this.values.set(reference, secret);
  }
}

const DPAPI_PROTECT_SCRIPT = `
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Security
$secret = [Console]::In.ReadToEnd()
$bytes = [Text.Encoding]::UTF8.GetBytes($secret)
$protected = [Security.Cryptography.ProtectedData]::Protect(
  $bytes,
  $null,
  [Security.Cryptography.DataProtectionScope]::CurrentUser
)
[Convert]::ToBase64String($protected)
`;

const DPAPI_UNPROTECT_SCRIPT = `
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Security
$encoded = [Console]::In.ReadToEnd()
$protected = [Convert]::FromBase64String($encoded)
$bytes = [Security.Cryptography.ProtectedData]::Unprotect(
  $protected,
  $null,
  [Security.Cryptography.DataProtectionScope]::CurrentUser
)
[Text.Encoding]::UTF8.GetString($bytes)
`;

function encodedPowerShell(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

async function runPowerShell(script: string, input: string): Promise<string> {
  const child = spawn("powershell.exe", [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-EncodedCommand",
    encodedPowerShell(script)
  ]);
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
  child.stdin.end(input, "utf8");

  const exitCode = await new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? 1));
  });
  if (exitCode !== 0) {
    throw new Error(
      `Windows DPAPI operation failed (${exitCode}): ${Buffer.concat(stderr)
        .toString("utf8")
        .trim()}`
    );
  }
  return Buffer.concat(stdout).toString("utf8").trim();
}

export class DpapiCredentialVault implements CredentialVault {
  readonly #directory: string;

  constructor(directory: string) {
    this.#directory = directory;
  }

  async delete(reference: string): Promise<void> {
    await rm(this.#pathFor(reference), { force: true });
  }

  async has(reference: string): Promise<boolean> {
    try {
      return (await readFile(this.#pathFor(reference))).length > 0;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return false;
      }
      throw error;
    }
  }

  async read(reference: string): Promise<string | undefined> {
    let stored: string;
    try {
      stored = await readFile(this.#pathFor(reference), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return undefined;
      }
      throw error;
    }
    return runPowerShell(DPAPI_UNPROTECT_SCRIPT, stored);
  }

  async write(reference: string, secret: string): Promise<void> {
    if (process.platform !== "win32") {
      throw new ProviderSettingsError(
        500,
        "CREDENTIAL_STORAGE_UNAVAILABLE",
        "Protected Windows credential storage is unavailable"
      );
    }
    await mkdir(this.#directory, { recursive: true });
    const protectedValue = await runPowerShell(DPAPI_PROTECT_SCRIPT, secret);
    const path = this.#pathFor(reference);
    const temporary = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${protectedValue}\n`, {
      encoding: "utf8",
      mode: 0o600
    });
    await rename(temporary, path);
  }

  #pathFor(reference: string): string {
    return join(
      this.#directory,
      `${reference.replace(/[^A-Za-z0-9._-]/g, "_")}.dpapi`
    );
  }
}

function assertConnectionId(value: string): string {
  const id = value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) {
    throw new ProviderSettingsError(
      400,
      "INVALID_PROVIDER_INPUT",
      "Connection ID must use 1-64 letters, numbers, dots, underscores, or dashes"
    );
  }
  return id;
}

function normalizeName(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new ProviderSettingsError(
      400,
      "INVALID_PROVIDER_INPUT",
      "Connection name is required"
    );
  }
  return value.trim().slice(0, MAX_NAME_LENGTH);
}

function normalizeModels(values: unknown, defaultModel: string): string[] {
  const source = Array.isArray(values) ? values : [];
  const models = new Set<string>();
  for (const value of [defaultModel, ...source]) {
    if (typeof value !== "string") {
      continue;
    }
    const model = value.trim();
    if (model && model.length <= MAX_MODEL_LENGTH) {
      models.add(model);
    }
    if (models.size >= MAX_MODELS) {
      break;
    }
  }
  return [...models];
}

function endpointOrigin(endpoint: string): string {
  return new URL(endpoint).origin;
}

function decodeBundle(value: string): CredentialBundle | null {
  try {
    const parsed = JSON.parse(value) as Partial<CredentialBundle>;
    if (
      parsed.version === 1 &&
      typeof parsed.origin === "string" &&
      typeof parsed.apiKey === "string" &&
      parsed.apiKey
    ) {
      return parsed as CredentialBundle;
    }
  } catch {
    return null;
  }
  return null;
}

function defaultSettings(): PersistedSettings {
  return {
    connections: [],
    defaultRoute: null,
    destinations: {},
    version: 1
  };
}

export class ProviderSettingsService {
  readonly #settingsPath: string;
  readonly #vault: CredentialVault;
  readonly #now: () => number;
  #settings = defaultSettings();
  #revision = 0;

  constructor(options: ProviderSettingsOptions) {
    this.#settingsPath = join(options.dataDir, "settings.json");
    this.#vault =
      options.vault ??
      new DpapiCredentialVault(join(options.dataDir, "credentials"));
    this.#now = options.now ?? Date.now;
  }

  async load(): Promise<void> {
    try {
      const parsed = JSON.parse(
        await readFile(this.#settingsPath, "utf8")
      ) as Partial<PersistedSettings>;
      this.#validatePersisted(parsed);
      const destinations = { ...(parsed.destinations ?? {}) };
      for (const connection of parsed.connections!) {
        destinations[connection.id] ??= {
          endpoint: connection.endpoint,
          kind: connection.kind
        };
      }
      this.#settings = {
        connections: parsed.connections!,
        defaultRoute: parsed.defaultRoute ?? null,
        destinations,
        version: 1
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.#settings = defaultSettings();
        return;
      }
      if (error instanceof ProviderSettingsError) {
        throw error;
      }
      throw new ProviderSettingsError(
        500,
        "PROVIDER_SETTINGS_INVALID",
        "Provider settings could not be read"
      );
    }
  }

  revision(): number {
    return this.#revision;
  }

  async getPublicSettings(): Promise<ProviderSettings> {
    const connections: ProviderConnection[] = [];
    for (const connection of this.#settings.connections) {
      connections.push({
        credentialStored:
          connection.credentialReference !== null &&
          (await this.#vault.has(connection.credentialReference)),
        defaultModel: connection.defaultModel,
        endpoint: connection.endpoint,
        id: connection.id,
        kind: connection.kind,
        models: [...connection.models],
        name: connection.name,
        updatedAt: connection.updatedAt
      });
    }
    return {
      connections,
      defaultRoute: this.#settings.defaultRoute
        ? { ...this.#settings.defaultRoute }
        : null
    };
  }

  readConnection(id: string): PersistedConnection {
    const connection = this.#settings.connections.find(
      (candidate) => candidate.id === id
    );
    if (!connection) {
      throw new ProviderSettingsError(
        404,
        "PROVIDER_NOT_FOUND",
        "Provider connection was not found"
      );
    }
    return structuredClone(connection);
  }

  async getApiKey(id: string): Promise<string | undefined> {
    const connection = this.readConnection(id);
    if (
      connection.kind !== "api" ||
      connection.credentialReference === null ||
      connection.credentialOrigin === null ||
      connection.endpoint === null ||
      endpointOrigin(connection.endpoint) !== connection.credentialOrigin
    ) {
      return undefined;
    }
    const stored = await this.#vault.read(connection.credentialReference);
    const bundle = stored ? decodeBundle(stored) : null;
    return bundle?.origin === connection.credentialOrigin
      ? bundle.apiKey
      : undefined;
  }

  async saveConnection(
    rawId: string,
    input: SaveProviderConnectionRequest
  ): Promise<ProviderSettings> {
    const id = assertConnectionId(rawId);
    const kind = input.kind;
    if (!PROVIDER_KINDS.has(kind)) {
      throw new ProviderSettingsError(
        400,
        "INVALID_PROVIDER_INPUT",
        "Provider kind must be api, codex, dsh, or codebuddy"
      );
    }
    const name = normalizeName(input.name);
    const defaultModel =
      typeof input.defaultModel === "string" ? input.defaultModel.trim() : "";
    if (!defaultModel || defaultModel.length > MAX_MODEL_LENGTH) {
      throw new ProviderSettingsError(
        400,
        "INVALID_PROVIDER_INPUT",
        "Default model is required"
      );
    }
    const apiKey = input.apiKey?.trim();

    let endpoint: string | null = null;
    if (kind === "api") {
      try {
        endpoint = normalizeOpenAIEndpoint(input.endpoint ?? "", {
          credentialed: Boolean(apiKey)
        });
      } catch {
        throw new ProviderSettingsError(
          400,
          "INVALID_PROVIDER_INPUT",
          "API endpoint must be a clean HTTP loopback or HTTPS URL"
        );
      }
    } else if (input.endpoint) {
      throw new ProviderSettingsError(
        400,
        "INVALID_PROVIDER_INPUT",
        "Local agent connections do not accept an endpoint"
      );
    }
    if (apiKey && kind !== "api") {
      throw new ProviderSettingsError(
        400,
        "INVALID_PROVIDER_INPUT",
        "Only API connections accept an API key"
      );
    }

    const prior = this.#settings.connections.find(
      (connection) => connection.id === id
    );
    const knownDestination = this.#settings.destinations[id];
    if (
      (prior &&
        (prior.kind !== kind || prior.endpoint !== endpoint)) ||
      (knownDestination &&
        (knownDestination.kind !== kind ||
          knownDestination.endpoint !== endpoint))
    ) {
      throw new ProviderSettingsError(
        409,
        "PROVIDER_DESTINATION_IMMUTABLE",
        "A connection destination is immutable. Create a new connection ID to change its kind or endpoint"
      );
    }
    let credentialReference = prior?.credentialReference ?? null;
    let credentialOrigin = prior?.credentialOrigin ?? null;
    const newOrigin = endpoint ? endpointOrigin(endpoint) : null;
    if (prior && prior.credentialOrigin !== newOrigin) {
      if (credentialReference) {
        await this.#vault.delete(credentialReference);
      }
      credentialReference = null;
      credentialOrigin = null;
    }

    if (apiKey) {
      if (newOrigin === null) {
        throw new ProviderSettingsError(
          400,
          "INVALID_PROVIDER_INPUT",
          "API connections require an endpoint"
        );
      }
      credentialReference = id;
      credentialOrigin = newOrigin;
      await this.#vault.write(
        id,
        JSON.stringify({
          apiKey,
          origin: newOrigin,
          version: 1
        } satisfies CredentialBundle)
      );
    }

    const next: PersistedConnection = {
      credentialOrigin,
      credentialReference,
      defaultModel,
      endpoint,
      id,
      kind,
      models: normalizeModels(input.models, defaultModel),
      name,
      updatedAt: this.#now()
    };
    const connections = this.#settings.connections.filter(
      (connection) => connection.id !== id
    );
    connections.push(next);
    connections.sort((left, right) => left.id.localeCompare(right.id));
    const defaultRoute =
      this.#settings.defaultRoute === null
        ? { connectionId: id, model: defaultModel }
        : this.#settings.defaultRoute.connectionId === id
          ? { connectionId: id, model: defaultModel }
          : this.#settings.defaultRoute;
    await this.#commit({
      connections,
      defaultRoute,
      destinations: {
        ...this.#settings.destinations,
        [id]: { endpoint, kind }
      },
      version: 1
    });
    return this.getPublicSettings();
  }

  async deleteConnection(id: string): Promise<ProviderSettings> {
    const connection = this.readConnection(id);
    if (connection.credentialReference) {
      await this.#vault.delete(connection.credentialReference);
    }
    const connections = this.#settings.connections.filter(
      (candidate) => candidate.id !== id
    );
    const defaultRoute =
      this.#settings.defaultRoute?.connectionId === id
        ? connections[0]
          ? {
              connectionId: connections[0].id,
              model: connections[0].defaultModel
            }
          : null
        : this.#settings.defaultRoute;
    await this.#commit({
      ...this.#settings,
      connections,
      defaultRoute
    });
    return this.getPublicSettings();
  }

  async setDefaultRoute(route: Route): Promise<ProviderSettings> {
    const connection = this.readConnection(route.connectionId);
    if (!connection.models.includes(route.model)) {
      throw new ProviderSettingsError(
        400,
        "INVALID_PROVIDER_INPUT",
        "The selected model is not available for this connection"
      );
    }
    await this.#commit({
      ...this.#settings,
      defaultRoute: { ...route }
    });
    return this.getPublicSettings();
  }

  async setModels(id: string, models: readonly string[]): Promise<void> {
    const connection = this.readConnection(id);
    const normalized = normalizeModels(models, connection.defaultModel);
    await this.#commit({
      ...this.#settings,
      connections: this.#settings.connections.map((candidate) =>
        candidate.id === id
          ? {
              ...candidate,
              models: normalized,
              updatedAt: this.#now()
            }
          : candidate
      )
    });
  }

  async #commit(next: PersistedSettings): Promise<void> {
    await mkdir(dirname(this.#settingsPath), { recursive: true });
    const temporary = `${this.#settingsPath}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600
    });
    await rename(temporary, this.#settingsPath);
    this.#settings = structuredClone(next);
    this.#revision += 1;
  }

  #validatePersisted(value: Partial<PersistedSettings>): void {
    if (
      value.version !== 1 ||
      !Array.isArray(value.connections) ||
      !(
        value.defaultRoute === null ||
        (typeof value.defaultRoute === "object" &&
          typeof value.defaultRoute.connectionId === "string" &&
          typeof value.defaultRoute.model === "string")
      )
    ) {
      throw new ProviderSettingsError(
        500,
        "PROVIDER_SETTINGS_INVALID",
        "Provider settings do not match version 1"
      );
    }
    if (
      value.destinations !== undefined &&
      (typeof value.destinations !== "object" ||
        value.destinations === null ||
        Array.isArray(value.destinations))
    ) {
      throw new ProviderSettingsError(
        500,
        "PROVIDER_SETTINGS_INVALID",
        "Provider destination identities are invalid"
      );
    }
    for (const destination of Object.values(value.destinations ?? {})) {
      if (
        typeof destination !== "object" ||
        destination === null ||
        !PROVIDER_KINDS.has(destination.kind) ||
        !(
          destination.endpoint === null ||
          typeof destination.endpoint === "string"
        )
      ) {
        throw new ProviderSettingsError(
          500,
          "PROVIDER_SETTINGS_INVALID",
          "Provider destination identity is invalid"
        );
      }
    }
    for (const connection of value.connections) {
      if (
        typeof connection !== "object" ||
        connection === null ||
        typeof connection.id !== "string" ||
        !PROVIDER_KINDS.has(connection.kind) ||
        typeof connection.name !== "string" ||
        typeof connection.defaultModel !== "string" ||
        !Array.isArray(connection.models)
      ) {
        throw new ProviderSettingsError(
          500,
          "PROVIDER_SETTINGS_INVALID",
          "Provider settings contain an invalid connection"
        );
      }
    }
    if (
      value.defaultRoute &&
      !value.connections.some(
        (connection) => connection.id === value.defaultRoute?.connectionId
      )
    ) {
      throw new ProviderSettingsError(
        500,
        "PROVIDER_SETTINGS_INVALID",
        "The default provider route does not exist"
      );
    }
  }
}

interface CachedConnection {
  connection: ConversationConnection;
  signature: string;
}

interface ConnectionCloseResult {
  close?: () => Promise<void>;
}

function textFromEvents(events: readonly ModelEvent[]): {
  completed: boolean;
  text: string;
} {
  return {
    completed: events.some((event) => event.type === "completed"),
    text: events
      .filter(
        (event): event is Extract<ModelEvent, { type: "text-delta" }> =>
          event.type === "text-delta"
      )
      .map((event) => event.delta)
      .join("")
  };
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error("MODEL_CANCELLED");
}

function raceWithSignal<T>(
  operation: Promise<T>,
  signal: AbortSignal
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(abortReason(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      cleanup();
      reject(abortReason(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      }
    );
  });
}

function closeWithoutWaiting(connection: unknown): void {
  try {
    void Promise.resolve(
      (connection as ConnectionCloseResult | undefined)?.close?.()
    ).catch(() => undefined);
  } catch {
    // Best-effort cleanup must not hold the request or shutdown path.
  }
}

export class ProviderGateway implements ModelGateway {
  readonly #settings: ProviderSettingsService;
  readonly #dataDir: string;
  readonly #commandResolver: (kind: AgentKind) => Promise<AgentCommand>;
  readonly #connectionFactory: typeof createConversationConnection;
  readonly #timeoutMs: number;
  readonly #newId: () => string;
  readonly #connections = new Map<string, CachedConnection>();
  #closed = false;

  constructor(options: ProviderGatewayOptions) {
    this.#settings = options.settings;
    this.#dataDir = options.dataDir;
    this.#commandResolver =
      options.commandResolver ??
      ((kind) => resolveInstalledAgentCommand(kind));
    this.#connectionFactory =
      options.connectionFactory ?? createConversationConnection;
    this.#timeoutMs = options.timeoutMs ?? PROVIDER_TIMEOUT_MS;
    this.#newId = options.newId ?? randomUUID;
    if (
      !Number.isInteger(this.#timeoutMs) ||
      this.#timeoutMs < 1 ||
      this.#timeoutMs > 90_000
    ) {
      throw new ProviderSettingsError(
        500,
        "INVALID_PROVIDER_TIMEOUT",
        "Provider timeout must be between 1 and 90000 milliseconds"
      );
    }
  }

  async complete(
    input: ModelCompletionRequest,
    signal: AbortSignal
  ): Promise<string> {
    if (this.#closed) {
      throw new Error("MODEL_GATEWAY_CLOSED");
    }
    if (signal.aborted) {
      throw new Error("MODEL_CANCELLED");
    }

    const controller = new AbortController();
    let timedOut = false;
    const abortFromCaller = () => controller.abort(signal.reason);
    signal.addEventListener("abort", abortFromCaller, { once: true });
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error("MODEL_TIMEOUT"));
    }, this.#timeoutMs);
    timeout.unref();

    const attemptId = this.#newId();
    const runtime = new ConversationRuntime({
      historyBudget: {
        maxBytes: 128 * 1024,
        maxMessages: 240
      },
      resolve: async (connectionId, workspace) =>
        this.#resolve(connectionId, workspace, controller.signal)
    });
    const iterator = runtime
      .sendTurn(
        {
          connectionId: input.route.connectionId,
          conversationId: `transport_conversation_${attemptId}`,
          history: [],
          messages: [...input.messages],
          model: input.route.model,
          requestId: `transport_${attemptId}`
        },
        controller.signal
      )
      [Symbol.asyncIterator]();
    const events: ModelEvent[] = [];
    let exhausted = false;
    try {
      while (true) {
        const next = await raceWithSignal(iterator.next(), controller.signal);
        if (next.done) {
          exhausted = true;
          break;
        }
        events.push(next.value);
      }
    } catch (error) {
      if (timedOut) {
        throw new Error("MODEL_TIMEOUT", { cause: error });
      }
      if (signal.aborted) {
        throw new Error("MODEL_CANCELLED", { cause: error });
      }
      if (error instanceof ModelClientError) {
        throw new Error(`MODEL_${error.code.toUpperCase()}`, { cause: error });
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener("abort", abortFromCaller);
      if (!exhausted) {
        void Promise.resolve(iterator.return?.()).catch(() => undefined);
      }
    }

    const result = textFromEvents(events);
    if (!result.completed) {
      throw new Error("MODEL_INCOMPLETE");
    }
    if (!result.text.trim()) {
      throw new Error("MODEL_EMPTY_RESPONSE");
    }
    return result.text;
  }

  async checkConnection(
    connectionId: string,
    model: string
  ): Promise<ProviderConnectionCheck> {
    const connection = this.#settings.readConnection(connectionId);
    if (typeof model !== "string" || !model.trim()) {
      throw new ProviderSettingsError(
        400,
        "INVALID_PROVIDER_INPUT",
        "Model is required"
      );
    }
    const checkController = new AbortController();
    const checkTimeout = setTimeout(
      () => checkController.abort(new Error("PROVIDER_CHECK_TIMEOUT")),
      90_000
    );
    checkTimeout.unref();
    let models: ProviderModel[] = [];
    try {
      models =
        connection.kind === "api"
          ? await this.#listApiModels(connection, checkController.signal)
          : await this.#listAgentModels(connection, checkController.signal);
      const answer = await this.complete(
        {
          conversationId: `provider_check_${this.#newId()}`,
          messages: [
            {
              content:
                "This is a connection check. Reply briefly with OK. Do not use tools.",
              role: "user"
            }
          ],
          purpose: "plan",
          requestId: `provider_check_${this.#newId()}`,
          route: { connectionId, model: model.trim() }
        },
        checkController.signal
      );
      if (!answer.trim()) {
        throw new Error("Empty model response");
      }
      if (models.length > 0) {
        await this.#settings.setModels(
          connectionId,
          models.map((item) => item.id)
        );
      }
      return {
        message: "连接可用",
        models,
        valid: true
      };
    } catch {
      return {
        message: "连接不可用，请检查地址、凭据或本机 Agent 安装。",
        models,
        valid: false
      };
    } finally {
      clearTimeout(checkTimeout);
    }
  }

  async invalidate(connectionId?: string): Promise<void> {
    const ids =
      connectionId === undefined
        ? [...this.#connections.keys()]
        : [connectionId];
    for (const id of ids) {
      const cached = this.#connections.get(id);
      this.#connections.delete(id);
      if (cached) {
        closeWithoutWaiting(cached.connection);
      }
    }
  }

  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    await this.invalidate();
  }

  async #resolve(
    connectionId: string,
    workspace: string | undefined,
    signal: AbortSignal
  ): Promise<ConversationConnection> {
    signal.throwIfAborted();
    const settingsRevision = this.#settings.revision();
    const connection = this.#settings.readConnection(connectionId);
    const signature = `${settingsRevision}:${connection.updatedAt}:${workspace ?? ""}`;
    const cached = this.#connections.get(connectionId);
    if (cached?.signature === signature) {
      signal.throwIfAborted();
      return cached.connection;
    }
    if (cached) {
      this.#connections.delete(connectionId);
      closeWithoutWaiting(cached.connection);
    }

    let resolved: ConversationConnection;
    if (connection.kind === "api") {
      if (!connection.endpoint) {
        throw new ModelClientError("API endpoint is missing", {
          code: "configuration"
        });
      }
      const apiKey = await raceWithSignal(
        this.#settings.getApiKey(connectionId),
        signal
      );
      signal.throwIfAborted();
      resolved = this.#connectionFactory({
        kind: "api",
        options: {
          apiKey,
          endpoint: connection.endpoint,
          timeoutMs: this.#timeoutMs
        }
      });
    } else {
      const cwd = join(
        this.#dataDir,
        "agent-cwd",
        connectionId.replace(/[^A-Za-z0-9._-]/g, "_")
      );
      await raceWithSignal(mkdir(cwd, { recursive: true }), signal);
      const command = await raceWithSignal(
        this.#commandResolver(connection.kind),
        signal
      );
      signal.throwIfAborted();
      resolved = this.#connectionFactory({
        kind: connection.kind === "dsh" ? "acp" : connection.kind,
        options: {
          command,
          connectionId,
          cwd,
          timeoutMs: this.#timeoutMs
        }
      });
    }
    if (signal.aborted) {
      closeWithoutWaiting(resolved);
      signal.throwIfAborted();
    }
    this.#connections.set(connectionId, { connection: resolved, signature });
    return resolved;
  }

  async #listApiModels(
    connection: PersistedConnection,
    signal: AbortSignal
  ): Promise<ProviderModel[]> {
    if (!connection.endpoint) {
      throw new Error("API endpoint is missing");
    }
    const apiKey = await raceWithSignal(
      this.#settings.getApiKey(connection.id),
      signal
    );
    signal.throwIfAborted();
    const api = new OpenAICompatibleConnection({
      apiKey,
      endpoint: connection.endpoint,
      timeoutMs: Math.min(this.#timeoutMs, 20_000)
    });
    const listed = await raceWithSignal(api.listModels(), signal);
    return listed.map((item) => ({ id: item.id }));
  }

  async #listAgentModels(
    connection: PersistedConnection,
    signal: AbortSignal
  ): Promise<ProviderModel[]> {
    const kind = connection.kind as AgentKind;
    const cwd = join(
      this.#dataDir,
      "agent-probe",
      connection.id.replace(/[^A-Za-z0-9._-]/g, "_")
    );
    await raceWithSignal(mkdir(cwd, { recursive: true }), signal);
    const command = await raceWithSignal(this.#commandResolver(kind), signal);
    signal.throwIfAborted();
    const options = {
      command,
      connectionId: connection.id,
      cwd,
      timeoutMs: Math.min(this.#timeoutMs, 20_000)
    };
    const agent =
      kind === "codex"
        ? new CodexAgentConnection(options)
        : new AcpAgentConnection({ ...options, kind });
    try {
      const capabilities = await raceWithSignal(agent.probe(), signal);
      if (!capabilities.available) {
        throw new Error(capabilities.error ?? "Agent unavailable");
      }
      return capabilities.models.map((item) => ({
        id: item.id,
        label: item.label
      }));
    } finally {
      if (signal.aborted) {
        closeWithoutWaiting({ close: () => agent.close() });
      } else {
        await raceWithSignal(agent.close(), signal).catch(() => undefined);
      }
    }
  }
}

export async function openProviderSettings(
  options: ProviderSettingsOptions
): Promise<ProviderSettingsService> {
  const settings = new ProviderSettingsService(options);
  await settings.load();
  return settings;
}
