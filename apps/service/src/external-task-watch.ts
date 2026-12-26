import type { DatabaseSync } from "node:sqlite";

export type ExternalTaskResource =
  | "round"
  | "report"
  | "readyReport"
  | "optimization"
  | "voice";

interface ResourceSpec {
  idColumn: string;
  status: string;
  table: string;
  tokenColumn: string;
}

const RESOURCE_SPECS: Record<ExternalTaskResource, ResourceSpec> = {
  round: {
    idColumn: "round_id",
    status: "in_flight",
    table: "round_generation_jobs",
    tokenColumn: "token"
  },
  readyReport: {
    idColumn: "round_id",
    status: "ready",
    table: "round_reports",
    tokenColumn: "request_id"
  },
  report: {
    idColumn: "round_id",
    status: "generating",
    table: "round_reports",
    tokenColumn: "token"
  },
  optimization: {
    idColumn: "id",
    status: "generating",
    table: "optimization_drafts",
    tokenColumn: "token"
  },
  voice: {
    idColumn: "id",
    status: "transcribing",
    table: "voice_drafts",
    tokenColumn: "transcription_token"
  }
};

const DEFAULT_INTERVAL_MS = 1_000;

export class ExternalTaskCancelledError extends Error {
  readonly code = "EXTERNAL_TASK_CANCELLED";

  constructor(
    readonly resource: ExternalTaskResource,
    readonly resourceId: string
  ) {
    super(`The ${resource} task is no longer owned by this service`);
    this.name = "ExternalTaskCancelledError";
  }
}

export interface ExternalTaskWatch {
  assertActive(): void;
  stop(): void;
}

export interface ExternalTaskWatchOptions {
  controller: AbortController;
  database: DatabaseSync;
  intervalMs?: number;
  ownerId: string;
  resource: ExternalTaskResource;
  resourceId: string;
  token: string;
}

export function isTransientDatabaseBusy(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const value = error as {
    code?: unknown;
    errcode?: unknown;
    message?: unknown;
  };
  return (
    value.code === "SQLITE_BUSY" ||
    value.code === "ERR_SQLITE_BUSY" ||
    value.errcode === 5 ||
    (typeof value.message === "string" &&
      /SQLITE_BUSY|database(?: table)? is locked/i.test(value.message))
  );
}

function taskIsActive(
  database: DatabaseSync,
  resource: ExternalTaskResource,
  ownerId: string,
  resourceId: string,
  token: string
): boolean {
  const spec = RESOURCE_SPECS[resource];
  return Boolean(
    database
      .prepare(`
        SELECT 1 AS found
        FROM ${spec.table}
        WHERE ${spec.idColumn} = ?
          AND owner_id = ?
          AND status = ?
          AND ${spec.tokenColumn} = ?
      `)
      .get(resourceId, ownerId, spec.status, token)
  );
}

export function startExternalTaskWatch(
  options: ExternalTaskWatchOptions
): ExternalTaskWatch {
  let stopping = false;
  let checking = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  const invalidate = (): void => {
    if (stopping) {
      return;
    }
    stopping = true;
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
    options.controller.abort(
      new ExternalTaskCancelledError(
        options.resource,
        options.resourceId
      )
    );
  };

  const inspect = (): void => {
    if (stopping || checking) {
      return;
    }
    checking = true;
    try {
      if (
        !taskIsActive(
          options.database,
          options.resource,
          options.ownerId,
          options.resourceId,
          options.token
        )
      ) {
        invalidate();
      }
    } catch (error) {
      if (!isTransientDatabaseBusy(error)) {
        invalidate();
      }
    } finally {
      checking = false;
    }
  };

  const stop = (): void => {
    if (stopping) {
      return;
    }
    stopping = true;
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  if (!options.controller.signal.aborted) {
    inspect();
    if (!stopping) {
      timer = setInterval(inspect, options.intervalMs ?? DEFAULT_INTERVAL_MS);
      timer.unref();
    }
  }

  return {
    assertActive() {
      if (!stopping) {
        inspect();
      }
      options.controller.signal.throwIfAborted();
    },
    stop
  };
}
