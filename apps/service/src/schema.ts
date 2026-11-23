import type { DatabaseSync } from "node:sqlite";

import type { WorkspaceIdentity } from "./workspace.js";

const LOCAL_OWNER_ID = "local-owner";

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
  }
];

function applyMigration(database: DatabaseSync, migration: Migration, now: number): void {
  database.exec("BEGIN IMMEDIATE");
  try {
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
  workspace: WorkspaceIdentity,
  now: number
): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `);

  const currentVersionRow = database
    .prepare("SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations")
    .get() as { version: number };

  for (const migration of migrations) {
    if (migration.version > currentVersionRow.version) {
      applyMigration(database, migration, now);
    }
  }

  database
    .prepare(
      "INSERT INTO owners (id, kind, created_at) VALUES (?, 'local', ?) ON CONFLICT(id) DO NOTHING"
    )
    .run(LOCAL_OWNER_ID, now);

  database
    .prepare(`
      INSERT INTO workspace_owners (workspace_id, owner_id, normalized_path, created_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(workspace_id) DO UPDATE SET
        owner_id = excluded.owner_id,
        normalized_path = excluded.normalized_path
    `)
    .run(workspace.id, LOCAL_OWNER_ID, workspace.normalizedPath, now);
}
