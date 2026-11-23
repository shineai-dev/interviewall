import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isAsyncFunction } from "node:util/types";

import { migrateDatabase } from "./schema.js";
import {
  WorkspaceBindingError,
  type WorkspaceIdentity
} from "./workspace.js";

export const LOCAL_OWNER_ID = "local-owner";

export type SynchronousResult<T> = T extends PromiseLike<unknown> ? never : T;

export interface LocalDatabase {
  readonly connection: DatabaseSync;
  transaction<T>(
    operation: (database: DatabaseSync) => SynchronousResult<T>
  ): T;
  close(): void;
}

export interface OpenDatabaseOptions {
  workspace: WorkspaceIdentity;
  now?: number;
}

interface WorkspaceBindingRow {
  workspace_id: string;
  owner_id: string;
  normalized_path: string;
  created_at: number;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  if (
    (typeof value !== "object" && typeof value !== "function") ||
    value === null
  ) {
    return false;
  }

  return typeof (value as { then?: unknown }).then === "function";
}

export function runInTransaction<T>(
  database: DatabaseSync,
  operation: (database: DatabaseSync) => SynchronousResult<T>
): T {
  if (isAsyncFunction(operation)) {
    throw new TypeError("Transaction callbacks cannot be async");
  }

  const execute = (): T => {
    const result = operation(database);
    if (isPromiseLike(result)) {
      void Promise.resolve(result).catch(() => undefined);
      throw new TypeError("Transaction callbacks must be synchronous");
    }
    return result;
  };

  if (database.isTransaction) {
    return execute();
  }

  database.exec("BEGIN IMMEDIATE");
  try {
    const result = execute();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

function readWorkspaceBinding(database: DatabaseSync): WorkspaceBindingRow | undefined {
  return database
    .prepare(
      "SELECT workspace_id, owner_id, normalized_path, created_at FROM workspace_owners WHERE singleton_id = 1"
    )
    .get() as WorkspaceBindingRow | undefined;
}

function bindWorkspace(
  database: DatabaseSync,
  workspace: WorkspaceIdentity,
  now: number
): void {
  runInTransaction(database, (connection) => {
    connection
      .prepare(
        "INSERT INTO owners (id, kind, created_at) VALUES (?, 'local', ?) ON CONFLICT(id) DO NOTHING"
      )
      .run(LOCAL_OWNER_ID, now);

    const binding = readWorkspaceBinding(connection);
    if (!binding) {
      connection
        .prepare(`
          INSERT INTO workspace_owners (
            singleton_id,
            workspace_id,
            owner_id,
            normalized_path,
            created_at
          )
          VALUES (1, ?, ?, ?, ?)
        `)
        .run(workspace.id, LOCAL_OWNER_ID, workspace.normalizedPath, now);
      return;
    }

    if (
      binding.workspace_id === workspace.id &&
      binding.normalized_path === workspace.normalizedPath
    ) {
      return;
    }

    throw new WorkspaceBindingError(
      "WORKSPACE_BINDING_MISMATCH",
      "The database is already bound to a different workspace"
    );
  });
}

export async function openLocalDatabase(
  options: OpenDatabaseOptions
): Promise<LocalDatabase> {
  await mkdir(options.workspace.physicalPath, { recursive: true });

  const connection = new DatabaseSync(
    join(options.workspace.physicalPath, "interviewall.sqlite")
  );
  try {
    connection.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA recursive_triggers = ON;
      PRAGMA synchronous = NORMAL;
    `);

    const now = options.now ?? Date.now();
    migrateDatabase(connection, now);
    bindWorkspace(connection, options.workspace, now);
  } catch (error) {
    connection.close();
    throw error;
  }

  let closed = false;

  return {
    connection,
    transaction: (operation) => runInTransaction(connection, operation),
    close() {
      if (!closed) {
        closed = true;
        connection.close();
      }
    }
  };
}
