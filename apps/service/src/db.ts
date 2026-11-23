import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { migrateDatabase } from "./schema.js";
import type { WorkspaceIdentity } from "./workspace.js";

export interface LocalDatabase {
  readonly connection: DatabaseSync;
  transaction<T>(operation: (database: DatabaseSync) => T): T;
  close(): void;
}

export interface OpenDatabaseOptions {
  dataDir: string;
  workspace: WorkspaceIdentity;
  now?: number;
}

export function runInTransaction<T>(
  database: DatabaseSync,
  operation: (database: DatabaseSync) => T
): T {
  if (database.isTransaction) {
    return operation(database);
  }

  database.exec("BEGIN IMMEDIATE");
  try {
    const result = operation(database);
    database.exec("COMMIT");
    return result;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

export async function openLocalDatabase(
  options: OpenDatabaseOptions
): Promise<LocalDatabase> {
  await mkdir(options.dataDir, { recursive: true });

  const connection = new DatabaseSync(join(options.dataDir, "interviewall.sqlite"));
  try {
    connection.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
    `);

    migrateDatabase(connection, options.workspace, options.now ?? Date.now());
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
