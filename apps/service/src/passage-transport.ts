import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import {
  MemorySessionStore,
  createAgentPassage,
  type AgentAdapter,
  type AgentConnectionConfig,
  type AgentPassage,
  type AgentSession
} from "agent-passage";

import type { ModelCompletionRequest } from "../../../packages/contracts/src/index.js";
import { AGENT_REQUEST_TIMEOUT_MS } from "./model-deadlines.js";

export type AgentKind = "codex" | "dsh" | "codebuddy";

export interface AgentCommand {
  readonly executable: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface AgentConnectionTarget {
  readonly connectionId: string;
  readonly kind: AgentKind;
  readonly incarnation: string;
}

export interface DiscoveredAgentModels {
  readonly currentModel: string | null;
  readonly defaultModel: string | null;
  readonly models: readonly { id: string; label?: string }[];
}

export interface PassageTransportOptions {
  dataDir: string;
  commandResolver?: (kind: AgentKind) => Promise<AgentCommand>;
  timeoutMs: number;
}

export interface AgentCompletionInput {
  purpose: ModelCompletionRequest["purpose"];
  target: AgentConnectionTarget;
  conversationId: string;
  requestId: string;
  model: string;
  messages: ModelCompletionRequest["messages"];
  signal: AbortSignal;
}

interface PreparedConnection {
  readonly sdkId: string;
  readonly workspace: string;
  readonly config: AgentConnectionConfig;
  readonly originalConnectionId: string;
}

interface HandleRecord {
  readonly session: AgentSession;
  readonly originalConnectionId: string;
}

interface ActiveOperation {
  readonly controller: AbortController;
  readonly done: Promise<void>;
  readonly originalConnectionId: string;
}

interface TrackedSession {
  readonly handles: Set<HandleRecord>;
  readonly pending: Set<ActiveOperation>;
  deleting?: Promise<void>;
  deleted: boolean;
  deleteCompleted: boolean;
}

interface InspectView {
  readonly messages?: unknown;
  readonly requests?: unknown;
  readonly toolExecutions?: unknown;
}

interface StoredRequestRow {
  readonly id?: unknown;
  readonly status?: unknown;
  readonly owner?: unknown;
  readonly expires?: unknown;
  readonly input?: unknown;
  readonly connection?: unknown;
}

interface StoredToolRow {
  readonly requestId?: unknown;
  readonly status?: unknown;
}

const RECOVERY_KIND = "interviewall_recovery";
const RECOVERY_PROBE_CONNECTION_ID = "interviewall_recovery_probe";

export class PassageSessionDeletedError extends Error {
  readonly code = "MODEL_SESSION_DELETED";

  constructor() {
    super("MODEL_SESSION_DELETED");
    this.name = "PassageSessionDeletedError";
  }
}

function abortError(reason: unknown): Error {
  if (reason instanceof Error) {
    return reason;
  }
  if (typeof reason === "string" && reason) {
    return new Error(reason);
  }
  return new Error("MODEL_CANCELLED");
}

function raceWithSignal<T>(
  operation: Promise<T>,
  signal: AbortSignal
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(abortError(signal.reason));
  }
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      cleanup();
      reject(abortError(signal.reason));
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

function safePathPart(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_");
}

function workspaceFor(dataDir: string, connectionId: string): string {
  return join(dataDir, "agent-cwd", safePathPart(connectionId));
}

function sdkConnectionIdFor(
  target: AgentConnectionTarget,
  workspace: string
): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([target.connectionId, target.kind, target.incarnation, workspace]))
    .digest("hex")
    .slice(0, 20);
  return `interviewall_${safePathPart(target.connectionId)}_${digest}`;
}

function commandError(message: string): Error {
  const error = new Error(message) as Error & { code?: string };
  error.code = "configuration";
  return error;
}

function validateCommand(command: AgentCommand): AgentCommand {
  if (
    !command ||
    typeof command !== "object" ||
    typeof command.executable !== "string" ||
    !command.executable.trim() ||
    !Array.isArray(command.args) ||
    command.args.some((arg) => typeof arg !== "string")
  ) {
    throw commandError("Agent command must include an executable and string arguments.");
  }
  return {
    args: [...command.args],
    executable: command.executable,
    ...(command.env ? { env: { ...command.env } } : {})
  };
}

function createRecoveryAdapter(): AgentAdapter {
  return {
    kind: RECOVERY_KIND,
    displayName: "InterviewAll session recovery",
    protocol: "internal",
    type: "local",
    async connect() {
      return {
        async inspect() {
          return { modelSelection: "fixed", restore: false };
        },
        async open() {
          throw new Error("Recovery connections cannot open native sessions.");
        },
        async close() {}
      };
    }
  };
}

function storedRequestRows(view: InspectView): StoredRequestRow[] {
  return Array.isArray(view.requests)
    ? (view.requests.filter(
        (row): row is Record<string, unknown> =>
          Boolean(row && typeof row === "object" && !Array.isArray(row))
      ) as StoredRequestRow[])
    : [];
}

function storedToolRows(view: InspectView): StoredToolRow[] {
  return Array.isArray(view.toolExecutions)
    ? (view.toolExecutions.filter(
        (row): row is Record<string, unknown> =>
          Boolean(row && typeof row === "object" && !Array.isArray(row))
      ) as StoredToolRow[])
    : [];
}

function isSafeAbandonedRequest(
  row: StoredRequestRow,
  view: InspectView
): row is StoredRequestRow & {
  id: string;
  input: string;
  connection: string;
} {
  if (
    typeof row.id !== "string" ||
    typeof row.input !== "string" ||
    typeof row.connection !== "string" ||
    !["sent", "acknowledged", "pending"].includes(String(row.status))
  ) {
    return false;
  }
  const live =
    typeof row.owner === "string" && Number(row.expires) > Date.now();
  if (live) {
    return false;
  }
  return !storedToolRows(view).some(
    (tool) => tool.requestId === row.id && tool.status === "pending"
  );
}

function isUnresolvedSessionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /active or unresolved|unresolved turn|unresolved tool|requires host confirmation/i.test(
    message
  );
}

function formattedMessage(message: {
  role: "system" | "user" | "assistant";
  content: string;
}): string {
  return `[${message.role}]\n${message.content}`;
}

function composeMessages(
  messages: ModelCompletionRequest["messages"]
): string {
  return messages.map(formattedMessage).join("\n\n");
}

function storedMessageTexts(view: InspectView): string[] {
  if (!Array.isArray(view.messages)) {
    return [];
  }
  return view.messages.flatMap((message) => {
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      return [];
    }
    if ((message as { role?: unknown }).role !== "user") return [];
    const text = (message as { text?: unknown }).text;
    return typeof text === "string" ? [text] : [];
  });
}

function questionPayload(content: string): Record<string, unknown> | undefined {
  try {
    const data = JSON.parse(content);
    if (data?.task === "interview_question" &&
        Array.isArray(data.answers) && Array.isArray(data.prompts)) return data;
  } catch {
    // Other callers can send free-form text.
  }
  return undefined;
}

// Only omit evidence already persisted in this session. Old rounds and API
// handoffs may have answers the SDK has never seen, even late in the round.
function incrementalQuestion(content: string, history: readonly string[]): string {
  const current = questionPayload(content);
  if (!current) return content;
  const known = new Set<string>();
  const marker = "[user]\n";
  for (const input of history) {
    const index = input.indexOf(marker);
    if (index < 0) continue;
    const previous = questionPayload(input.slice(index + marker.length));
    if (!previous) continue;
    for (const field of ["answers", "prompts"]) {
      for (const item of previous[field] as unknown[]) known.add(JSON.stringify(item));
    }
    if (previous.resume === current.resume) delete current.resume;
    if (JSON.stringify(previous.plan) === JSON.stringify(current.plan)) delete current.plan;
  }
  for (const field of ["answers", "prompts"]) {
    current[field] = (current[field] as unknown[]).filter(item => !known.has(JSON.stringify(item)));
  }
  return JSON.stringify(current);
}

export class PassageTransport {
  readonly #dataDir: string;
  readonly #commandResolver: PassageTransportOptions["commandResolver"];
  readonly #timeoutMs: number;
  readonly #sessions = new Map<string, TrackedSession>();
  readonly #connections = new Map<string, PreparedConnection>();
  readonly #pendingCommands = new Map<string, Promise<AgentCommand>>();
  readonly #mainRegistered = new Set<string>();
  readonly #closedController = new AbortController();
  #sdk: AgentPassage | undefined;
  #closed = false;
  #closePromise: Promise<void> | undefined;

  constructor(options: PassageTransportOptions) {
    this.#dataDir = options.dataDir;
    this.#commandResolver = options.commandResolver;
    this.#timeoutMs = options.timeoutMs;
  }

  async completeAgent(input: AgentCompletionInput): Promise<string> {
    if (this.#closed) {
      throw new Error("MODEL_GATEWAY_CLOSED");
    }
    const state = this.#sessionState(input.conversationId);
    if (state.deleted) {
      throw new PassageSessionDeletedError();
    }
    if (state.pending.size > 0) {
      throw new Error("Session already has a turn in progress.");
    }

    const operationController = new AbortController();
    let finishOperation!: () => void;
    const done = new Promise<void>((resolveDone) => {
      finishOperation = resolveDone;
    });
    const operation: ActiveOperation = {
      controller: operationController,
      done,
      originalConnectionId: input.target.connectionId
    };
    state.pending.add(operation);
    let handle: HandleRecord | undefined;

    try {
      const signal = AbortSignal.any([
        input.signal,
        operationController.signal,
        this.#closedController.signal
      ]);
      const connection = await this.#prepareConnection(input.target, signal);
      signal.throwIfAborted();
      const sdk = this.#mainSdk();
      this.#registerForSdk(sdk, connection, true);
      const session = await sdk.openSession({
        id: input.conversationId,
        connection: connection.sdkId,
        workspace: connection.workspace,
        ...(input.model ? { model: input.model } : {})
      });
      handle = {
        session,
        originalConnectionId: input.target.connectionId
      };
      state.handles.add(handle);
      signal.throwIfAborted();

      await this.#clearAbandoned(
        input.conversationId,
        session,
        connection.sdkId,
        signal
      );
      signal.throwIfAborted();
      const view = await session.debug.inspect();
      const inspected = view as InspectView;
      const storedRequest = storedRequestRows(inspected).find(
        (row) => row.id === input.requestId
      );
      const replayInput =
        storedRequest?.status === "completed" &&
        storedRequest.connection === connection.sdkId &&
        typeof storedRequest.input === "string"
          ? storedRequest.input
          : undefined;
      const text =
        replayInput ??
        this.#composeForSession(input.messages, storedMessageTexts(inspected));
      let result;
      const pendingCommands = new Set<string>();
      try {
        result = await session.send(text, {
          requestId: input.requestId,
          signal,
          onEvent(event) {
            if ((input.purpose !== "report" && input.purpose !== "polish" && input.purpose !== "practice") || event.type !== "tool-status") return;
            if (event.status === "pending" || event.status === "in_progress") {
              if (event.kind === "execute") pendingCommands.add(event.toolCallId);
            } else {
              pendingCommands.delete(event.toolCallId);
            }
          },
          onPermissionRequest: () => "deny"
        });
      } catch (error) {
        await this.#confirmSafeRequests(session).catch(() => undefined);
        if (!signal.aborted && pendingCommands.size) {
          throw new Error("MODEL_REPORT_TOOL_INTERRUPTED", { cause: error });
        }
        throw error;
      }
      if (!result.text.trim()) {
        if (pendingCommands.size) throw new Error("MODEL_REPORT_TOOL_INTERRUPTED");
        throw new Error("MODEL_EMPTY_RESPONSE");
      }
      return result.text;
    } catch (error) {
      if (operationController.signal.aborted && !input.signal.aborted) {
        if (this.#closedController.signal.aborted) {
          throw new Error("MODEL_GATEWAY_CLOSED");
        }
        const reason = operationController.signal.reason;
        throw reason instanceof PassageSessionDeletedError
          ? reason
          : abortError(reason);
      }
      throw error;
    } finally {
      if (handle) {
        state.handles.delete(handle);
        await handle.session.close().catch(() => undefined);
      }
      state.pending.delete(operation);
      finishOperation();
      if (
        !state.deleted &&
        state.pending.size === 0 &&
        state.handles.size === 0 &&
        !state.deleting
      ) {
        this.#sessions.delete(input.conversationId);
      }
    }
  }

  async listAgentModels(
    target: AgentConnectionTarget,
    signal: AbortSignal
  ): Promise<DiscoveredAgentModels> {
    if (this.#closed) {
      throw new Error("MODEL_GATEWAY_CLOSED");
    }
    signal.throwIfAborted();
    const connection = await this.#prepareConnection(target, signal);
    signal.throwIfAborted();
    const sdk = createAgentPassage({
      autoDetect: false,
      detectionTimeoutMs: Math.max(1, Math.min(this.#timeoutMs, 20_000)),
      directory: this.#dataDir,
      getAccess: () => undefined,
      projectId: "interviewall",
      store: new MemorySessionStore()
    });
    this.#registerForSdk(sdk, connection, false);
    try {
      const catalog = await raceWithSignal(
        sdk.listModels(connection.sdkId, {
          allowSessionCreation: true,
          refresh: true
        }),
        signal
      );
      if (catalog.status === "error") {
        throw new Error("Agent unavailable");
      }
      return {
        currentModel: catalog.currentModelId ?? null,
        defaultModel: catalog.defaultModelId ?? null,
        models: catalog.models.map(model => ({ id: model.id, label: model.name }))
      };
    } finally {
      await sdk.close().catch(() => undefined);
    }
  }

  async deleteSession(id: string): Promise<void> {
    const state = this.#sessionState(id);
    if (state.deleteCompleted) {
      return;
    }
    if (state.deleting) {
      return state.deleting;
    }
    state.deleted = true;
    const deletion = (async () => {
      for (const operation of state.pending) {
        operation.controller.abort(new PassageSessionDeletedError());
      }
      await Promise.allSettled(
        [...state.handles].map((handle) =>
          handle.session.close().catch(() => undefined)
        )
      );
      await Promise.allSettled([...state.pending].map((operation) => operation.done));

      const sdk = this.#mainSdk();
      try {
        await sdk.deleteSession(id);
      } catch (error) {
        if (!isUnresolvedSessionError(error)) {
          throw error;
        }
        await this.#recoverStoredRequests(id, []);
        await sdk.deleteSession(id);
      }
      state.deleteCompleted = true;
    })().finally(() => {
      if (!state.deleteCompleted) {
        state.deleting = undefined;
      }
    });
    state.deleting = deletion;
    return deletion;
  }

  async invalidate(connectionId?: string): Promise<void> {
    const matchingHandles: HandleRecord[] = [];
    const matchingOperations: ActiveOperation[] = [];
    for (const state of this.#sessions.values()) {
      for (const handle of state.handles) {
        if (
          connectionId === undefined ||
          handle.originalConnectionId === connectionId
        ) {
          matchingHandles.push(handle);
        }
      }
      for (const operation of state.pending) {
        if (
          connectionId === undefined ||
          operation.originalConnectionId === connectionId
        ) {
          operation.controller.abort(new Error("MODEL_CONNECTION_INVALIDATED"));
          matchingOperations.push(operation);
        }
      }
    }
    for (const [key, connection] of [...this.#connections]) {
      if (
        connectionId === undefined ||
        connection.originalConnectionId === connectionId
      ) {
        this.#connections.delete(key);
      }
    }
    await Promise.allSettled(
      matchingHandles.map((handle) =>
        handle.session.close().catch(() => undefined)
      )
    );
    await Promise.allSettled(
      matchingOperations.map((operation) => operation.done)
    );
  }

  close(): Promise<void> {
    this.#closePromise ??= (async () => {
      this.#closed = true;
      this.#closedController.abort(new Error("MODEL_GATEWAY_CLOSED"));
      const handles: HandleRecord[] = [];
      const pending: ActiveOperation[] = [];
      for (const state of this.#sessions.values()) {
        handles.push(...state.handles);
        pending.push(...state.pending);
      }
      for (const operation of pending) {
        operation.controller.abort(new Error("MODEL_GATEWAY_CLOSED"));
      }
      await Promise.allSettled(
        handles.map((handle) => handle.session.close().catch(() => undefined))
      );
      await Promise.allSettled(pending.map((operation) => operation.done));
      await this.#sdk?.close().catch(() => undefined);
    })();
    return this.#closePromise;
  }

  #sessionState(id: string): TrackedSession {
    let state = this.#sessions.get(id);
    if (!state) {
      state = {
        deleteCompleted: false,
        deleted: false,
        handles: new Set(),
        pending: new Set()
      };
      this.#sessions.set(id, state);
    }
    return state;
  }

  #mainSdk(): AgentPassage {
    if (!this.#sdk) {
      const sdk = createAgentPassage({
        autoDetect: false,
        detectionTimeoutMs: Math.max(1, Math.min(this.#timeoutMs, 20_000)),
        directory: this.#dataDir,
        getAccess: () => undefined,
        projectId: "interviewall",
        store: join(this.#dataDir, "agent-passage.sqlite")
      });
      this.#sdk = sdk;
    }
    return this.#sdk;
  }

  #registerForSdk(
    sdk: AgentPassage,
    connection: PreparedConnection,
    main: boolean
  ): void {
    if (main && this.#mainRegistered.has(connection.sdkId)) {
      return;
    }
    // Shared sessions can serve long reports. The gateway still enforces
    // the shorter deadline for each interactive turn and discovery probe.
    sdk.registerConnection(main
      ? { ...connection.config, requestTimeoutMs: AGENT_REQUEST_TIMEOUT_MS }
      : connection.config);
    if (main) {
      this.#mainRegistered.add(connection.sdkId);
    }
  }

  async #prepareConnection(
    target: AgentConnectionTarget,
    signal: AbortSignal
  ): Promise<PreparedConnection> {
    const workspace = workspaceFor(this.#dataDir, target.connectionId);
    const sdkId = sdkConnectionIdFor(target, workspace);
    const key = JSON.stringify([
      target.connectionId,
      target.kind,
      target.incarnation,
      workspace
    ]);
    const existing = this.#connections.get(key);
    if (existing) {
      return existing;
    }

    await raceWithSignal(mkdir(workspace, { recursive: true }), signal);
    signal.throwIfAborted();
    const resolver = this.#commandResolver;
    if (!resolver) return this.#buildConnection(target, workspace, sdkId);
    let pendingCommand = this.#pendingCommands.get(key);
    if (!pendingCommand) {
      pendingCommand = Promise.resolve().then(() =>
        resolver(target.kind)
      );
      this.#pendingCommands.set(key, pendingCommand);
      const clear = () => {
        if (this.#pendingCommands.get(key) === pendingCommand) {
          this.#pendingCommands.delete(key);
        }
      };
      pendingCommand.then(clear, clear);
    }
    const command = validateCommand(
      await raceWithSignal(pendingCommand, signal)
    );
    signal.throwIfAborted();

    const cached = this.#connections.get(key);
    if (cached) {
      return cached;
    }
    const prepared = this.#buildConnection(target, workspace, sdkId, command);
    this.#connections.set(key, prepared);
    return prepared;
  }

  #buildConnection(
    target: AgentConnectionTarget,
    workspace: string,
    sdkId: string,
    command?: AgentCommand
  ): PreparedConnection {
    const processCommand = command && {
      executable: command.executable,
      args: [...command.args],
      ...(command.env ? { env: { ...command.env } } : {})
    };
    const config: AgentConnectionConfig =
      target.kind === "codex"
        ? {
            id: sdkId,
            kind: "codex",
            cwd: workspace,
            ...(processCommand && { command: processCommand.executable, args: processCommand.args, env: processCommand.env })
          }
        : {
            id: sdkId,
            kind: target.kind === "dsh" ? "deepseek-harness" : target.kind,
            ...(processCommand && { command: processCommand }),
            defaultWorkspace: workspace
          };
    return {
      config,
      originalConnectionId: target.connectionId,
      sdkId,
      workspace
    };
  }

  #composeForSession(
    messages: ModelCompletionRequest["messages"],
    history: readonly string[]
  ): string {
    if (messages.length === 0) {
      throw new Error("MODEL_EMPTY_INPUT");
    }
    if (history.length === 0) {
      return composeMessages(messages);
    }
    const last = messages.at(-1)!;
    if (last.role !== "user") return composeMessages(messages);
    return composeMessages([
      ...messages.slice(0, -1),
      { ...last, content: incrementalQuestion(last.content, history) }
    ]);
  }

  async #clearAbandoned(
    id: string,
    session: AgentSession,
    sdkConnectionId: string,
    signal: AbortSignal
  ): Promise<void> {
    const view = (await session.debug.inspect()) as InspectView;
    const otherConnections = new Set<string>();
    for (const row of storedRequestRows(view)) {
      if (!isSafeAbandonedRequest(row, view)) {
        continue;
      }
      if (row.connection === sdkConnectionId) {
        await session
          .confirmAbandoned(row.id, row.input)
          .catch(() => undefined);
      } else {
        otherConnections.add(row.connection);
      }
    }
    if (otherConnections.size > 0) {
      signal.throwIfAborted();
      await this.#recoverStoredRequests(id, otherConnections, signal);
    }
  }

  async #confirmSafeRequests(session: AgentSession): Promise<void> {
    const view = (await session.debug.inspect()) as InspectView;
    for (const row of storedRequestRows(view)) {
      if (
        isSafeAbandonedRequest(row, view) &&
        row.connection === session.connection
      ) {
        await session
          .confirmAbandoned(row.id, row.input)
          .catch(() => undefined);
      }
    }
  }

  async #recoverStoredRequests(
    id: string,
    initialConnectionIds: Iterable<string>,
    suppliedSignal?: AbortSignal
  ): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    let signal = suppliedSignal;
    if (!signal) {
      const controller = new AbortController();
      timer = setTimeout(
        () => controller.abort(new Error("MODEL_TIMEOUT")),
        Math.max(1, this.#timeoutMs)
      );
      timer.unref();
      signal = controller.signal;
    }
    const sdk = createAgentPassage({
      autoDetect: false,
      detectionTimeoutMs: Math.max(1, Math.min(this.#timeoutMs, 20_000)),
      directory: this.#dataDir,
      getAccess: () => undefined,
      projectId: "interviewall",
      store: join(this.#dataDir, "agent-passage.sqlite")
    });
    sdk.registerAgent(createRecoveryAdapter());
    const queue = [...initialConnectionIds];
    if (queue.length === 0) {
      queue.push(RECOVERY_PROBE_CONNECTION_ID);
    }
    const attempted = new Set<string>();
    const registered = new Set<string>();
    try {
      while (queue.length > 0) {
        signal.throwIfAborted();
        const connectionId = queue.shift();
        if (!connectionId || attempted.has(connectionId)) {
          continue;
        }
        attempted.add(connectionId);
        if (!registered.has(connectionId)) {
          sdk.registerConnection({ id: connectionId, kind: RECOVERY_KIND });
          registered.add(connectionId);
        }
        let session: AgentSession;
        try {
          session = await sdk.openSession({ id, connection: connectionId });
        } catch {
          continue;
        }
        try {
          const view = (await session.debug.inspect()) as InspectView;
          for (const row of storedRequestRows(view)) {
            if (!isSafeAbandonedRequest(row, view)) {
              continue;
            }
            if (row.connection === connectionId) {
              await session
                .confirmAbandoned(row.id, row.input)
                .catch(() => undefined);
            } else if (!attempted.has(row.connection)) {
              queue.push(row.connection);
            }
          }
        } finally {
          await session.close().catch(() => undefined);
        }
      }
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
      await sdk.close().catch(() => undefined);
    }
  }
}
