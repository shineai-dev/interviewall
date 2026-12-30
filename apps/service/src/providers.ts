import { describeFailure, type CallLog } from "./diagnostics.js";
import { ModelDeadlineError, MODEL_TIMEOUT_MS, REPORT_TIMEOUT_MS } from "./model-deadlines.js";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { renameSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

import type {
  ModelCompletionRequest,
  ModelGateway,
  ProviderConnection,
  ProviderConnectionCheck,
  ProviderKind,
  ProviderModel,
  ProviderSettings,
  ProbeProviderConnectionRequest,
  Route,
  SaveProviderConnectionRequest
} from "@interviewall/contracts";
import { normalizeOpenAIEndpoint, completeApi } from "./passage-api.js";
import {
  PassageTransport,
  type AgentCommand,
  type AgentConnectionTarget,
  type AgentKind
} from "./passage-transport.js";

export type { AgentCommand, AgentKind } from "./passage-transport.js";

const MAX_MODELS = 200;
const MAX_MODEL_LENGTH = 240;
const MAX_NAME_LENGTH = 120;
const AUTO_MODEL_ID = "auto";
const SQLITE_BUSY = 5;
const PROVIDER_KINDS = new Set<ProviderKind>([
  "api",
  "codex",
  "dsh",
  "codebuddy"
]);

interface PersistedConnection {
  id: string;
  incarnation: string;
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
  revision?: string;
  roundOverride?: ProviderSettings["roundOverride"];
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
  read(reference: string, signal?: AbortSignal): Promise<string | undefined>;
  write(reference: string, secret: string): Promise<void>;
}

export interface ProviderSettingsOptions {
  dataDir: string;
  vault?: CredentialVault;
  now?: () => number;
}

export interface ProviderGatewayOptions {
  log?: CallLog;
  dataDir: string;
  settings: ProviderSettingsService;
  commandResolver?: (kind: AgentKind) => Promise<AgentCommand>;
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

async function runPowerShell(
  script: string,
  input: string,
  signal?: AbortSignal
): Promise<string> {
  signal?.throwIfAborted();
  const args = [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-EncodedCommand",
    encodedPowerShell(script)
  ];
  const child = spawn("powershell.exe", args, { signal, windowsHide: true });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
  const exitCode = await new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? 1));
    child.stdin.once("error", reject);
    child.stdin.end(input, "utf8");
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

  async read(reference: string, signal?: AbortSignal): Promise<string | undefined> {
    signal?.throwIfAborted();
    let stored: string;
    try {
      stored = await readFile(this.#pathFor(reference), {
        encoding: "utf8",
        signal
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return undefined;
      }
      throw error;
    }
    return runPowerShell(DPAPI_UNPROTECT_SCRIPT, stored, signal);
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

  constructor(options: ProviderSettingsOptions) {
    this.#settingsPath = join(options.dataDir, "settings.json");
    this.#vault =
      options.vault ??
      new DpapiCredentialVault(join(options.dataDir, "credentials"));
    this.#now = options.now ?? Date.now;
  }

  async load(): Promise<void> {
    await this.#readPersisted();
  }

  async #readPersisted(signal?: AbortSignal): Promise<PersistedSettings> {
    try {
      const text = await readFile(this.#settingsPath, {
        encoding: "utf8",
        signal
      });
      const parsed = JSON.parse(text) as Partial<PersistedSettings>;
      this.#validatePersisted(parsed);
      const destinations = { ...(parsed.destinations ?? {}) };
      for (const connection of parsed.connections!) {
        // Keep existing registrations stable across reads and settings writes.
        connection.incarnation ??= "legacy";
        destinations[connection.id] ??= {
          endpoint: connection.endpoint,
          kind: connection.kind
        };
      }
      return {
        connections: parsed.connections!,
        defaultRoute: parsed.defaultRoute ?? null,
        destinations,
        roundOverride: parsed.roundOverride,
        revision: parsed.revision,
        version: 1
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return defaultSettings();
      }
      signal?.throwIfAborted();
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

  async getPublicSettings(): Promise<ProviderSettings> {
    return this.#toPublicSettings(await this.#readPersisted());
  }

  async #toPublicSettings(settings: PersistedSettings): Promise<ProviderSettings> {
    const connections: ProviderConnection[] = [];
    for (const connection of settings.connections) {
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
      roundOverride: settings.roundOverride,
      defaultRoute: settings.defaultRoute ? { ...settings.defaultRoute } : null
    };
  }

  async roundOverride() {
    return (await this.#readPersisted()).roundOverride;
  }

  async readConnection(id: string, signal?: AbortSignal) {
    const settings = await this.#readPersisted(signal);
    return {
      connection: this.#findConnection(settings, id),
      revision: settings.revision
    };
  }

  #findConnection(settings: PersistedSettings, id: string): PersistedConnection {
    const connection = settings.connections.find((candidate) => candidate.id === id);
    if (!connection) {
      throw new ProviderSettingsError(
        404,
        "PROVIDER_NOT_FOUND",
        "Provider connection was not found"
      );
    }
    return connection;
  }

  async getApiKey(id: string, signal?: AbortSignal): Promise<string | undefined> {
    signal?.throwIfAborted();
    const settings = await this.#readPersisted(signal);
    const connection = this.#findConnection(settings, id);
    if (
      connection.kind !== "api" ||
      connection.credentialReference === null ||
      connection.credentialOrigin === null ||
      connection.endpoint === null ||
      endpointOrigin(connection.endpoint) !== connection.credentialOrigin
    ) {
      return undefined;
    }
    signal?.throwIfAborted();
    let stored = await this.#vault.read(connection.credentialReference, signal);
    signal?.throwIfAborted();
    if (stored === undefined) {
      // Rotation publishes the new reference before removing the old one.
      const latest = (await this.#readPersisted(signal)).connections.find(
        (candidate) => candidate.id === id
      );
      signal?.throwIfAborted();
      if (
        !latest ||
        latest.incarnation !== connection.incarnation ||
        latest.kind !== connection.kind ||
        latest.endpoint !== connection.endpoint ||
        latest.credentialOrigin !== connection.credentialOrigin ||
        typeof latest.credentialReference !== "string" ||
        latest.credentialReference === connection.credentialReference
      ) {
        return undefined;
      }
      stored = await this.#vault.read(latest.credentialReference, signal);
      signal?.throwIfAborted();
    }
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
    if (defaultModel.length > MAX_MODEL_LENGTH) {
      throw new ProviderSettingsError(
        400,
        "INVALID_PROVIDER_INPUT",
        "Default model is too long"
      );
    }
    const storedDefaultModel = defaultModel || AUTO_MODEL_ID;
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

    let stagedReference: string | null = null;
    let supersededReference: string | null = null;
    let nextSettings: PersistedSettings;
    try {
      nextSettings = await this.#updateSettings(async (settings) => {
        const prior = settings.connections.find(
          (connection) => connection.id === id
        );
        const knownDestination = settings.destinations[id];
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
          supersededReference = credentialReference;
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
          const nextReference = `${id}.${randomUUID()}`;
          await this.#vault.write(
            nextReference,
            JSON.stringify({
              apiKey,
              origin: newOrigin,
              version: 1
            } satisfies CredentialBundle)
          );
          stagedReference = nextReference;
          if (credentialReference) {
            supersededReference = credentialReference;
          }
          credentialReference = nextReference;
          credentialOrigin = newOrigin;
        }

        const next: PersistedConnection = {
          credentialOrigin,
          credentialReference,
          defaultModel: storedDefaultModel,
          endpoint,
          id,
          incarnation: prior?.incarnation ?? randomUUID(),
          kind,
          models: normalizeModels(input.models, storedDefaultModel),
          name,
          updatedAt: this.#now()
        };
        const connections = settings.connections.filter(
          (connection) => connection.id !== id
        );
        connections.push(next);
        connections.sort((left, right) => left.id.localeCompare(right.id));
        const defaultRoute =
          settings.defaultRoute === null
            ? { connectionId: id, model: storedDefaultModel }
            : settings.defaultRoute.connectionId === id
              ? { connectionId: id, model: storedDefaultModel }
              : settings.defaultRoute;
        return {
          connections,
          defaultRoute,
          roundOverride: settings.defaultRoute?.connectionId === id && settings.defaultRoute.model !== storedDefaultModel
            ? { route: defaultRoute, changedAt: this.#now() }
            : settings.roundOverride,
          destinations: {
            ...settings.destinations,
            [id]: { endpoint, kind }
          },
          version: 1
        };
      });
    } catch (error) {
      if (stagedReference) {
        await this.#vault.delete(stagedReference).catch(() => undefined);
      }
      throw error;
    }
    if (supersededReference) {
      await this.#vault.delete(supersededReference).catch(() => undefined);
    }
    return this.#toPublicSettings(nextSettings);
  }

  async deleteConnection(id: string): Promise<ProviderSettings> {
    let retiredReference: string | null = null;
    const next = await this.#updateSettings(async (settings) => {
      const connection = this.#findConnection(settings, id);
      retiredReference = connection.credentialReference;
      const connections = settings.connections.filter(
        (candidate) => candidate.id !== id
      );
      const defaultRoute =
        settings.defaultRoute?.connectionId === id
          ? connections[0]
            ? {
                connectionId: connections[0].id,
                model: connections[0].defaultModel
              }
            : null
          : settings.defaultRoute;
      return { ...settings, connections, defaultRoute };
    });
    if (retiredReference) {
      await this.#vault.delete(retiredReference).catch(() => undefined);
    }
    return this.#toPublicSettings(next);
  }

  async setDefaultRoute(route: Route): Promise<ProviderSettings> {
    const next = await this.#updateSettings((settings) => {
      const connection = this.#findConnection(settings, route.connectionId);
      if (!connection.models.includes(route.model)) {
        throw new ProviderSettingsError(
          400,
          "INVALID_PROVIDER_INPUT",
          "The selected model is not available for this connection"
        );
      }
      return { ...settings, defaultRoute: { ...route }, roundOverride: { route: { ...route }, changedAt: this.#now() } };
    });
    return this.#toPublicSettings(next);
  }

  async setModels(
    id: string,
    models: readonly string[],
    signal?: AbortSignal
  ): Promise<void> {
    await this.#updateSettings(
      (settings) => {
        const connection = this.#findConnection(settings, id);
        const discovered = normalizeModels(models, "");
        const preservedDefault =
          connection.defaultModel === AUTO_MODEL_ID
            ? connection.kind === "api"
              ? discovered[0] ?? AUTO_MODEL_ID
              : AUTO_MODEL_ID
            : connection.defaultModel;
        const normalized = normalizeModels(discovered, preservedDefault);
        const defaultRoute =
          settings.defaultRoute?.connectionId === id &&
          !normalized.includes(settings.defaultRoute.model)
            ? { connectionId: id, model: preservedDefault }
            : settings.defaultRoute;
        return {
          ...settings,
          connections: settings.connections.map((candidate) =>
            candidate.id === id
              ? {
                  ...candidate,
                  defaultModel: preservedDefault,
                  models: normalized,
                  updatedAt: this.#now()
                }
              : candidate
          ),
          defaultRoute
        };
      },
      signal
    );
  }

  async #updateSettings(
    update: (settings: PersistedSettings) => PersistedSettings | Promise<PersistedSettings>,
    signal?: AbortSignal
  ): Promise<PersistedSettings> {
    signal?.throwIfAborted();
    await mkdir(dirname(this.#settingsPath), { recursive: true });
    signal?.throwIfAborted();
    // A dedicated SQLite lock serializes writers across processes without locking
    // interview data. The OS releases the lock if a writer exits.
    const lock = new DatabaseSync(`${this.#settingsPath}.lock.sqlite`, { timeout: 0 });
    try {
      for (;;) {
        signal?.throwIfAborted();
        try {
          lock.exec("BEGIN IMMEDIATE");
          break;
        } catch (error) {
          if ((error as { errcode?: number }).errcode !== SQLITE_BUSY) {
            throw error;
          }
          await delay(10, undefined, { signal });
        }
      }
      const current = await this.#readPersisted(signal);
      signal?.throwIfAborted();
      const next = await update(current);
      next.revision = randomUUID();
      await this.#commit(next, signal);
      return next;
    } finally {
      lock.close();
    }
  }

  async #commit(next: PersistedSettings, signal?: AbortSignal): Promise<void> {
    const temporary = `${this.#settingsPath}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
        signal
      });
      // Publish in the same turn as the final cancellation check.
      signal?.throwIfAborted();
      renameSync(temporary, this.#settingsPath);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  #validatePersisted(value: Partial<PersistedSettings>): void {
    if (
      value.version !== 1 ||
      (value.roundOverride !== undefined && (
        !Number.isSafeInteger(value.roundOverride?.changedAt) ||
        typeof value.roundOverride?.route?.model !== "string" ||
        typeof value.roundOverride?.route?.connectionId !== "string"
      )) ||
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
        (connection.incarnation !== undefined &&
          typeof connection.incarnation !== "string") ||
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

const MODEL_CLIENT_ERROR_CODES = new Set([
  "configuration",
  "cancelled",
  "unauthorized",
  "rate_limited",
  "server",
  "upstream",
  "malformed_response",
  "network"
]);

function isModelClientErrorCode(value: unknown): value is string {
  return typeof value === "string" && MODEL_CLIENT_ERROR_CODES.has(value);
}

function providerClientError(
  message: string,
  code: string,
  cause?: unknown
): Error {
  const error = new Error(
    message,
    cause === undefined ? undefined : { cause }
  ) as Error & { code?: string };
  error.code = code;
  return error;
}

function normalizeGatewayError(error: unknown): unknown {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    isModelClientErrorCode(error.code)
  ) {
    return new Error(`MODEL_${error.code.toUpperCase()}`, { cause: error });
  }
  return error;
}

function apiModelsUrl(endpoint: string): string {
  const url = new URL(endpoint);
  let path = url.pathname.replace(/\/+$/, "");
  if (/\/chat\/completions$/i.test(path)) {
    path = path.replace(/\/chat\/completions$/i, "/models");
  } else if (!/\/models$/i.test(path)) {
    path = `${path}/models`;
  }
  url.pathname = path || "/models";
  url.hash = "";
  return url.toString();
}

function parseApiModels(raw: string): ProviderModel[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw providerClientError(
      "API model discovery returned invalid JSON",
      "malformed_response",
      cause
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw providerClientError(
      "API model discovery returned an invalid payload",
      "malformed_response"
    );
  }
  const record = parsed as Record<string, unknown>;
  const entries = Array.isArray(record.data)
    ? record.data
    : Array.isArray(record.models)
      ? record.models
      : [];
  const seen = new Set<string>();
  const models: ProviderModel[] = [];
  for (const entry of entries) {
    const candidate =
      typeof entry === "string"
        ? entry
        : typeof entry === "object" && entry !== null && !Array.isArray(entry)
          ? (entry as Record<string, unknown>).id
          : undefined;
    if (typeof candidate !== "string") {
      continue;
    }
    const id = candidate.trim();
    if (!id || id.length > MAX_MODEL_LENGTH || seen.has(id)) {
      continue;
    }
    seen.add(id);
    models.push({ id });
    if (models.length >= MAX_MODELS) {
      break;
    }
  }
  return models;
}

export class ProviderGateway implements ModelGateway {
  readonly #settings: ProviderSettingsService;
  readonly #dataDir: string;
  readonly #timeoutMs: number;
  readonly #reportTimeoutMs: number;
  readonly #newId: () => string;
  readonly #transport: PassageTransport;
  readonly #log?: CallLog;
  #closed = false;

  constructor(options: ProviderGatewayOptions) {
    this.#log = options.log;
    this.#settings = options.settings;
    this.#dataDir = options.dataDir;
    this.#timeoutMs = options.timeoutMs ?? MODEL_TIMEOUT_MS;
    this.#reportTimeoutMs = options.timeoutMs ?? REPORT_TIMEOUT_MS;
    this.#newId = options.newId ?? randomUUID;
    if (
      !Number.isInteger(this.#timeoutMs) ||
      this.#timeoutMs < 1 ||
      this.#timeoutMs > MODEL_TIMEOUT_MS
    ) {
      throw new ProviderSettingsError(
        500,
        "INVALID_PROVIDER_TIMEOUT",
        `Provider timeout must be between 1 and ${MODEL_TIMEOUT_MS} milliseconds`
      );
    }
    this.#transport = new PassageTransport({
      commandResolver: options.commandResolver,
      dataDir: this.#dataDir,
      timeoutMs: this.#timeoutMs
    });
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
    const deadlineMs = input.purpose === "report" || input.purpose === "polish" || input.purpose === "practice" ? this.#reportTimeoutMs : this.#timeoutMs;
    const abortFromCaller = () => controller.abort(signal.reason);
    signal.addEventListener("abort", abortFromCaller, { once: true });
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort(new ModelDeadlineError(deadlineMs));
    }, deadlineMs);
    timeout.unref();

    const diagnostic = this.#log?.start({
      category: "model",
      purpose: input.conversationId.startsWith("provider_check_") ? "check" : input.purpose,
      connectionId: input.route.connectionId,
      model: input.route.model,
      requestId: input.requestId,
      sessionId: input.conversationId,
      attempt: Number(input.requestId.match(/:(\d+)$/)?.[1]) || 1
    });
    try {
      const { connection } = await raceWithSignal(
        this.#settings.readConnection(input.route.connectionId, controller.signal),
        controller.signal
      );
      if (diagnostic) {
        diagnostic.info.provider = connection.kind;
        diagnostic.info.connectionName = connection.name;
        if (connection.kind === "api") diagnostic.info.sessionId = "";
      }
      const model = await this.#resolveCompletionModel(
        connection,
        input.route,
        controller.signal
      );
      if (diagnostic) diagnostic.info.model = model || "auto";
      const result =
        connection.kind === "api"
          ? await this.#completeApi(connection, model, input, controller.signal, diagnostic?.usage)
          : await this.#transport.completeAgent({
              purpose: input.purpose,
              conversationId: input.conversationId,
              messages: input.messages,
              model,
              requestId: input.requestId,
              signal: controller.signal,
              target: this.#agentTarget(connection)
            });
      if (!result.trim()) {
        throw new Error("MODEL_EMPTY_RESPONSE");
      }
      diagnostic?.finish();
      return result;
    } catch (error) {
      if (timedOut) {
        const failure = new ModelDeadlineError(deadlineMs, { cause: error });
        diagnostic?.finish(failure);
        throw failure;
      }
      diagnostic?.finish(signal.aborted ? new Error("MODEL_CANCELLED") : error ?? new Error());
      if (signal.aborted) {
        throw new Error("MODEL_CANCELLED", { cause: error });
      }
      throw normalizeGatewayError(error);
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener("abort", abortFromCaller);
    }
  }

  async checkConnection(
    connectionId: string,
    model: string
  ): Promise<ProviderConnectionCheck> {
    const checkController = new AbortController();
    const checkTimeout = setTimeout(
      () => checkController.abort(new Error("PROVIDER_CHECK_TIMEOUT")),
      MODEL_TIMEOUT_MS + 30_000
    );
    checkTimeout.unref();
    const signal = checkController.signal;
    let connection: PersistedConnection | undefined;
    let models: ProviderModel[] = [];
    let temporaryConversationId: string | undefined;
    try {
      const snapshot = await raceWithSignal(
        this.#settings.readConnection(connectionId, signal),
        signal
      );
      if (typeof model !== "string") {
        throw new ProviderSettingsError(
          400,
          "INVALID_PROVIDER_INPUT",
          "Model must be a string"
        );
      }
      connection = snapshot.connection;
      const discovery = await this.#discoverModels(connection, signal);
      models = discovery.models;
      const requestedModel = model.trim();
      if (!requestedModel) {
        if (models.length === 0) {
          throw new ProviderSettingsError(
            400,
            "INVALID_PROVIDER_INPUT",
            "The provider did not return an available model"
          );
        }
        await raceWithSignal(
          this.#settings.setModels(
            connectionId,
            models.map((item) => item.id),
            signal
          ),
          signal
        );
        return {
          message: `已发现 ${models.length} 个可用模型`,
          models,
          valid: true
        };
      }
      if (!models.some((item) => item.id === requestedModel)) {
        await raceWithSignal(
          this.#settings.setModels(
            connectionId,
            models.map((item) => item.id),
            signal
          ),
          signal
        );
        return {
          message: `请求的模型 ${requestedModel} 当前不可用。`,
          models,
          valid: false
        };
      }
      temporaryConversationId = `provider_check_${this.#newId()}`;
      const answer = await this.complete(
        {
          conversationId: temporaryConversationId,
          messages: [
            {
              content:
                "This is a connection check. Reply briefly with OK. Do not use tools.",
              role: "user"
            }
          ],
          purpose: "plan",
          requestId: `provider_check_${this.#newId()}`,
          route: { connectionId, model: requestedModel }
        },
        signal
      );
      signal.throwIfAborted();
      if (!answer.trim()) {
        throw new Error("Empty model response");
      }
      if (models.length > 0) {
        await raceWithSignal(
          this.#settings.setModels(
            connectionId,
            models.map((item) => item.id),
            signal
          ),
          signal
        );
      }
      return {
        message: "连接可用",
        models,
        valid: true
      };
    } catch (error) {
      if (!connection && !signal.aborted) {
        throw error;
      }
      return {
        message: describeFailure(signal.aborted ? new Error("MODEL_TIMEOUT") : error).message,
        models,
        valid: false
      };
    } finally {
      clearTimeout(checkTimeout);
      if (temporaryConversationId && connection?.kind !== "api") {
        await this.#transport
          .deleteSession(temporaryConversationId)
          .catch(() => undefined);
      }
    }
  }

  async probeConnection(
    input: ProbeProviderConnectionRequest,
    signal: AbortSignal
  ): Promise<ProviderConnectionCheck> {
    if (!PROVIDER_KINDS.has(input.kind)) {
      throw new ProviderSettingsError(
        400,
        "INVALID_PROVIDER_INPUT",
        "Provider kind must be api, codex, dsh, or codebuddy"
      );
    }
    const apiKey = input.apiKey?.trim();
    let endpoint: string | null = null;
    if (input.kind === "api") {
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
    if (apiKey && input.kind !== "api") {
      throw new ProviderSettingsError(
        400,
        "INVALID_PROVIDER_INPUT",
        "Only API connections accept an API key"
      );
    }

    const connection: PersistedConnection = {
      credentialOrigin: null,
      credentialReference: null,
      defaultModel: AUTO_MODEL_ID,
      endpoint,
      id: `probe-${this.#newId()}`,
      incarnation: "probe",
      kind: input.kind,
      models: [],
      name: "Draft provider",
      updatedAt: 0
    };
    try {
      signal.throwIfAborted();
      const discovery = await this.#discoverModels(connection, signal, apiKey);
      signal.throwIfAborted();
      if (discovery.models.length === 0) {
        throw new ProviderSettingsError(
          400,
          "INVALID_PROVIDER_INPUT",
          "The provider did not return an available model"
        );
      }
      return {
        message: `已发现 ${discovery.models.length} 个可用模型`,
        models: discovery.models,
        valid: true
      };
    } catch (error) {
      if (signal.aborted || error instanceof ProviderSettingsError) {
        throw error;
      }
      return {
        message: describeFailure(error).message,
        models: [],
        valid: false
      };
    }
  }

  async invalidate(connectionId?: string): Promise<void> {
    await this.#transport.invalidate(connectionId);
  }

  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    await this.#transport.close();
  }

  async deleteSession(id: string): Promise<void> {
    if (this.#closed) {
      throw new Error("MODEL_GATEWAY_CLOSED");
    }
    await this.#transport.deleteSession(id);
  }

  #agentTarget(connection: PersistedConnection): AgentConnectionTarget {
    if (connection.kind === "api") {
      throw new ProviderSettingsError(
        500,
        "INVALID_PROVIDER_INPUT",
        "API connections are not agent targets"
      );
    }
    return {
      connectionId: connection.id,
      incarnation: connection.incarnation,
      kind: connection.kind as AgentKind
    };
  }

  async #completeApi(
    connection: PersistedConnection,
    model: string,
    input: ModelCompletionRequest,
    signal: AbortSignal,
    onUsage?: (input: unknown, output: unknown) => void
  ): Promise<string> {
    if (!connection.endpoint) {
      throw new Error("MODEL_CONFIGURATION");
    }
    const apiKey = await raceWithSignal(
      this.#settings.getApiKey(connection.id, signal),
      signal
    );
    signal.throwIfAborted();
    return completeApi({
      onUsage,
      apiKey,
      endpoint: connection.endpoint,
      messages: input.messages,
      model,
      signal
    });
  }

  async #listApiModels(
    connection: PersistedConnection,
    signal: AbortSignal,
    apiKeyOverride?: string
  ): Promise<ProviderModel[]> {
    if (!connection.endpoint) {
      throw new Error("MODEL_CONFIGURATION");
    }
    const apiKey =
      apiKeyOverride ??
      (await raceWithSignal(
        this.#settings.getApiKey(connection.id, signal),
        signal
      ));
    signal.throwIfAborted();

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error("MODEL_TIMEOUT"));
    }, Math.min(this.#timeoutMs, 20_000));
    timer.unref();
    const abortFromCaller = () => controller.abort(signal.reason);
    signal.addEventListener("abort", abortFromCaller, { once: true });
    try {
      const response = await fetch(apiModelsUrl(connection.endpoint), {
        headers: {
          accept: "application/json",
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {})
        },
        method: "GET",
        redirect: "error",
        signal: controller.signal
      });
      signal.throwIfAborted();
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw Object.assign(providerClientError(
          `API model discovery failed (${response.status})`,
          response.status === 401
            ? "unauthorized"
            : response.status === 429
              ? "rate_limited"
              : response.status >= 500
                ? "server"
                : "upstream"
        ), { status: response.status });
      }
      const raw = await response.text();
      signal.throwIfAborted();
      return parseApiModels(raw);
    } catch (error) {
      if (signal.aborted) {
        throw abortReason(signal);
      }
      if (timedOut) {
        throw new Error("MODEL_TIMEOUT", { cause: error });
      }
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        isModelClientErrorCode(error.code)
      ) {
        throw error;
      }
      throw providerClientError(
        "API model discovery could not reach the provider",
        "network",
        error
      );
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abortFromCaller);
    }
  }

  async #discoverModels(connection: PersistedConnection, signal: AbortSignal, apiKey?: string) {
    const call = this.#log?.start({
      category: "model", purpose: "models", provider: connection.kind,
      requestId: randomUUID(), connectionId: connection.id,
      connectionName: connection.incarnation === "probe" ? "未保存的连接" : connection.name
    });
    try {
      const discovery = connection.kind === "api"
        ? { currentModel: null, models: await this.#listApiModels(connection, signal, apiKey) }
        : await this.#listAgentModels(connection, signal);
      call?.finish(discovery.models.length ? undefined : new Error("MODEL_EMPTY_RESPONSE"));
      return discovery;
    } catch (error) {
      call?.finish(signal.aborted ? signal.reason ?? new Error("MODEL_CANCELLED") : error ?? new Error());
      throw error;
    }
  }

  async #listAgentModels(
    connection: PersistedConnection,
    signal: AbortSignal
  ): Promise<{ currentModel: string | null; models: ProviderModel[] }> {
    const discovered = await this.#transport.listAgentModels(
      this.#agentTarget(connection),
      signal
    );
    return {
      currentModel: discovered.currentModel,
      models: discovered.models.map((item) => ({
        id: item.id,
        ...(item.label ? { label: item.label } : {})
      }))
    };
  }

  async #resolveCompletionModel(
    connection: PersistedConnection,
    route: Route,
    signal: AbortSignal
  ): Promise<string> {
    if (route.model !== AUTO_MODEL_ID) {
      return route.model;
    }
    if (connection.kind === "api") {
      const models = await this.#listApiModels(connection, signal);
      const firstModel = models[0]?.id;
      if (!firstModel) {
        throw new ProviderSettingsError(
          400,
          "INVALID_PROVIDER_INPUT",
          "The provider did not return an available model"
        );
      }
      return firstModel;
    }
    // Omit the model so ACP uses the native session selection without a second probe.
    if (connection.kind === "dsh" || connection.kind === "codebuddy") return "";
    const discovered = await this.#transport.listAgentModels(
      this.#agentTarget(connection),
      signal
    );
    const selected =
      discovered.defaultModel ??
      discovered.currentModel ??
      discovered.models[0]?.id;
    if (!selected) {
      throw new ProviderSettingsError(
        400,
        "INVALID_PROVIDER_INPUT",
        "The provider did not return an available model"
      );
    }
    return selected;
  }
}

export async function openProviderSettings(
  options: ProviderSettingsOptions
): Promise<ProviderSettingsService> {
  const settings = new ProviderSettingsService(options);
  await settings.load();
  return settings;
}
