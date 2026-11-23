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
  },
  {
    version: 3,
    name: "resume_library",
    apply(database) {
      database.exec(`
        CREATE TABLE resumes (
          id TEXT PRIMARY KEY CHECK (length(id) > 0),
          owner_id TEXT NOT NULL,
          name TEXT NOT NULL CHECK (length(trim(name)) > 0),
          latest_version_id TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          archived_at INTEGER,
          UNIQUE (id, owner_id),
          FOREIGN KEY (owner_id) REFERENCES owners(id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (latest_version_id, id, owner_id)
            REFERENCES resume_versions(id, resume_id, owner_id)
            DEFERRABLE INITIALLY DEFERRED
        );

        CREATE TABLE resume_versions (
          id TEXT PRIMARY KEY CHECK (length(id) > 0),
          resume_id TEXT NOT NULL,
          owner_id TEXT NOT NULL,
          version_number INTEGER NOT NULL CHECK (version_number > 0),
          base_version_id TEXT,
          markdown TEXT NOT NULL,
          source TEXT NOT NULL CHECK (source = 'manual'),
          created_at INTEGER NOT NULL,
          UNIQUE (id, resume_id, owner_id),
          UNIQUE (resume_id, version_number),
          FOREIGN KEY (resume_id, owner_id)
            REFERENCES resumes(id, owner_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (base_version_id, resume_id, owner_id)
            REFERENCES resume_versions(id, resume_id, owner_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT
        );

        CREATE TRIGGER resume_versions_append_only_update
        BEFORE UPDATE ON resume_versions
        BEGIN
          SELECT RAISE(ABORT, 'resume versions are append-only');
        END;

        CREATE TRIGGER resume_versions_append_only_delete
        BEFORE DELETE ON resume_versions
        BEGIN
          SELECT RAISE(ABORT, 'resume versions are append-only');
        END;

        CREATE TABLE request_receipts (
          owner_id TEXT NOT NULL,
          operation TEXT NOT NULL CHECK (length(operation) > 0),
          request_id TEXT NOT NULL CHECK (length(request_id) > 0),
          request_hash TEXT NOT NULL CHECK (length(request_hash) > 0),
          result_json TEXT NOT NULL CHECK (json_valid(result_json)),
          created_at INTEGER NOT NULL,
          PRIMARY KEY (owner_id, operation, request_id),
          FOREIGN KEY (owner_id) REFERENCES owners(id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT
        );

        CREATE INDEX resumes_owner_updated_idx
          ON resumes(owner_id, archived_at, updated_at DESC);

        CREATE INDEX resume_versions_resume_created_idx
          ON resume_versions(resume_id, version_number DESC);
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
