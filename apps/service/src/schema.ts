import type { DatabaseSync } from "node:sqlite";

import { WorkspaceBindingError } from "./workspace.js";

interface Migration {
  version: number;
  name: string;
  apply(database: DatabaseSync): void;
}

const migrations: Migration[] = [
  {
    version: 1,
    name: "workspace_ownership",
    apply(database) {
      database.exec(`
        CREATE TABLE owners (
          id TEXT PRIMARY KEY CHECK (length(id) > 0),
          kind TEXT NOT NULL CHECK (kind = 'local'),
          created_at INTEGER NOT NULL
        );

        CREATE TABLE workspace_owners (
          workspace_id TEXT PRIMARY KEY CHECK (length(workspace_id) > 0),
          owner_id TEXT NOT NULL,
          normalized_path TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          FOREIGN KEY (owner_id) REFERENCES owners(id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT
        );

        CREATE INDEX workspace_owners_owner_id_idx
          ON workspace_owners(owner_id);
      `);
    }
  },
  {
    version: 2,
    name: "single_workspace_binding",
    apply(database) {
      const countRow = database
        .prepare("SELECT COUNT(*) AS count FROM workspace_owners")
        .get() as { count: number };
      if (countRow.count > 1) {
        throw new WorkspaceBindingError(
          "WORKSPACE_BINDING_CONFLICT",
          "The database contains more than one workspace binding"
        );
      }

      const binding =
        countRow.count === 1
          ? (database
              .prepare(
                "SELECT workspace_id, owner_id, normalized_path, created_at FROM workspace_owners"
              )
              .get() as {
              workspace_id: string;
              owner_id: string;
              normalized_path: string;
              created_at: number;
            })
          : undefined;

      database.exec(`
        ALTER TABLE workspace_owners RENAME TO workspace_owners_legacy;
        DROP INDEX workspace_owners_owner_id_idx;
        DROP TABLE workspace_owners_legacy;

        CREATE TABLE workspace_owners (
          singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
          workspace_id TEXT NOT NULL UNIQUE CHECK (length(workspace_id) > 0),
          owner_id TEXT NOT NULL,
          normalized_path TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          FOREIGN KEY (owner_id) REFERENCES owners(id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT
        );
      `);

      if (binding) {
        database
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
          .run(
            binding.workspace_id,
            binding.owner_id,
            binding.normalized_path,
            binding.created_at
          );
      }

      database.exec(`
        CREATE INDEX workspace_owners_owner_id_idx
          ON workspace_owners(owner_id);
      `);
    }
  }
];

function applyMigration(database: DatabaseSync, migration: Migration, now: number): void {
  database.exec("BEGIN IMMEDIATE");
  try {
    const alreadyApplied = database
      .prepare("SELECT 1 AS applied FROM schema_migrations WHERE version = ?")
      .get(migration.version);
    if (alreadyApplied) {
      database.exec("COMMIT");
      return;
    }

    migration.apply(database);
    database
      .prepare(
        "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)"
      )
      .run(migration.version, migration.name, now);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

export function migrateDatabase(
  database: DatabaseSync,
  now: number
): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `);

  for (const migration of migrations) {
    applyMigration(database, migration, now);
  }
}
