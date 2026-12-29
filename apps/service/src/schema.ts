import type { DatabaseSync } from "node:sqlite";

import { WorkspaceBindingError } from "./workspace.js";

interface Migration {
  version: number;
  name: string;
  foreignKeysOff?: boolean;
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
  },
  {
    version: 4,
    name: "interviews_and_rounds",
    apply(database) {
      database.exec(`
        CREATE UNIQUE INDEX resume_versions_id_owner_idx
          ON resume_versions(id, owner_id);

        CREATE TABLE interviews (
          id TEXT PRIMARY KEY CHECK (length(id) > 0),
          owner_id TEXT NOT NULL,
          resume_id TEXT NOT NULL,
          role TEXT NOT NULL CHECK (length(trim(role)) > 0),
          company TEXT,
          jd TEXT,
          compensation TEXT,
          initial_version_id TEXT NOT NULL,
          default_version_id TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE (id, owner_id),
          FOREIGN KEY (owner_id) REFERENCES owners(id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (resume_id, owner_id)
            REFERENCES resumes(id, owner_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (initial_version_id, resume_id, owner_id)
            REFERENCES resume_versions(id, resume_id, owner_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (default_version_id, resume_id, owner_id)
            REFERENCES resume_versions(id, resume_id, owner_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT
        );

        CREATE TABLE interview_rounds (
          id TEXT PRIMARY KEY CHECK (length(id) > 0),
          owner_id TEXT NOT NULL,
          interview_id TEXT NOT NULL,
          round_type TEXT NOT NULL CHECK (round_type = 'formal'),
          formal_number INTEGER NOT NULL CHECK (formal_number > 0),
          parent_round_id TEXT,
          snapshot_version_id TEXT NOT NULL,
          history_base_version_id TEXT NOT NULL,
          previous_formal_round_id TEXT,
          route_connection_id TEXT NOT NULL CHECK (length(route_connection_id) > 0),
          route_model TEXT NOT NULL CHECK (length(route_model) > 0),
          conversation_id TEXT NOT NULL UNIQUE CHECK (length(conversation_id) > 0),
          ignore_history INTEGER NOT NULL CHECK (ignore_history IN (0, 1)),
          status TEXT NOT NULL CHECK (
            status IN (
              'awaiting_intro',
              'awaiting_answer',
              'paused',
              'generating',
              'needs_retry',
              'ended'
            )
          ),
          paused_from_status TEXT CHECK (
            paused_from_status IS NULL OR paused_from_status IN (
              'awaiting_intro',
              'awaiting_answer',
              'generating',
              'needs_retry'
            )
          ),
          current_prompt_id TEXT,
          plan_generated_at INTEGER,
          started_at INTEGER NOT NULL,
          ended_at INTEGER,
          paused_at INTEGER,
          paused_total_ms INTEGER NOT NULL DEFAULT 0 CHECK (paused_total_ms >= 0),
          state_version INTEGER NOT NULL DEFAULT 0 CHECK (state_version >= 0),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE (id, owner_id),
          UNIQUE (interview_id, formal_number),
          FOREIGN KEY (owner_id) REFERENCES owners(id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (interview_id, owner_id)
            REFERENCES interviews(id, owner_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (snapshot_version_id, owner_id)
            REFERENCES resume_versions(id, owner_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (history_base_version_id, owner_id)
            REFERENCES resume_versions(id, owner_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (previous_formal_round_id, owner_id)
            REFERENCES interview_rounds(id, owner_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (parent_round_id, owner_id)
            REFERENCES interview_rounds(id, owner_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT
        );

        CREATE TABLE round_topics (
          id TEXT NOT NULL CHECK (length(id) > 0),
          owner_id TEXT NOT NULL,
          round_id TEXT NOT NULL,
          ordinal INTEGER NOT NULL CHECK (ordinal > 0),
          title TEXT NOT NULL CHECK (length(trim(title)) > 0),
          objective TEXT NOT NULL CHECK (length(trim(objective)) > 0),
          created_at INTEGER NOT NULL,
          PRIMARY KEY (id, round_id),
          UNIQUE (round_id, ordinal),
          FOREIGN KEY (owner_id) REFERENCES owners(id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (round_id, owner_id)
            REFERENCES interview_rounds(id, owner_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT
        );

        CREATE TABLE round_prompts (
          id TEXT PRIMARY KEY CHECK (length(id) > 0),
          owner_id TEXT NOT NULL,
          round_id TEXT NOT NULL,
          topic_id TEXT,
          ordinal INTEGER NOT NULL CHECK (ordinal > 0),
          kind TEXT NOT NULL CHECK (kind IN ('intro', 'question', 'follow_up')),
          source TEXT NOT NULL CHECK (source IN ('fixed', 'model')),
          text TEXT NOT NULL CHECK (length(trim(text)) > 0),
          status TEXT NOT NULL CHECK (
            status IN ('awaiting', 'answered', 'skipped', 'unanswered')
          ),
          shown_at INTEGER,
          submitted_at INTEGER,
          prompt_paused_at INTEGER,
          prompt_paused_total_ms INTEGER NOT NULL DEFAULT 0
            CHECK (prompt_paused_total_ms >= 0),
          elapsed_ms INTEGER,
          created_at INTEGER NOT NULL,
          UNIQUE (round_id, ordinal),
          FOREIGN KEY (owner_id) REFERENCES owners(id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (round_id, owner_id)
            REFERENCES interview_rounds(id, owner_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (topic_id, round_id)
            REFERENCES round_topics(id, round_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT
        );

        CREATE UNIQUE INDEX round_prompts_id_round_idx
          ON round_prompts(id, round_id);

        CREATE TABLE round_answers (
          id TEXT PRIMARY KEY CHECK (length(id) > 0),
          owner_id TEXT NOT NULL,
          round_id TEXT NOT NULL,
          prompt_id TEXT NOT NULL UNIQUE,
          topic_id TEXT,
          text TEXT NOT NULL CHECK (length(trim(text)) > 0),
          input_mode TEXT NOT NULL CHECK (input_mode = 'text'),
          shown_at INTEGER NOT NULL,
          submitted_at INTEGER NOT NULL,
          elapsed_ms INTEGER NOT NULL CHECK (elapsed_ms >= 0),
          created_at INTEGER NOT NULL,
          FOREIGN KEY (owner_id) REFERENCES owners(id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (round_id, owner_id)
            REFERENCES interview_rounds(id, owner_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (prompt_id, round_id)
            REFERENCES round_prompts(id, round_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (topic_id, round_id)
            REFERENCES round_topics(id, round_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT
        );

        CREATE TRIGGER round_answers_append_only_update
        BEFORE UPDATE ON round_answers
        BEGIN
          SELECT RAISE(ABORT, 'round answers are append-only');
        END;

        CREATE TRIGGER round_answers_append_only_delete
        BEFORE DELETE ON round_answers
        BEGIN
          SELECT RAISE(ABORT, 'round answers are append-only');
        END;

        CREATE TABLE round_generation_jobs (
          round_id TEXT PRIMARY KEY,
          owner_id TEXT NOT NULL,
          stage TEXT NOT NULL CHECK (stage IN ('plan', 'question')),
          status TEXT NOT NULL CHECK (
            status IN ('pending', 'in_flight', 'failed', 'cancelled', 'idle')
          ),
          topic_id TEXT,
          after_prompt_id TEXT,
          request_id TEXT NOT NULL CHECK (length(request_id) > 0),
          token TEXT,
          attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
          last_error TEXT,
          updated_at INTEGER NOT NULL,
          FOREIGN KEY (owner_id) REFERENCES owners(id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (round_id, owner_id)
            REFERENCES interview_rounds(id, owner_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT
        );

        CREATE UNIQUE INDEX interviews_owner_created_idx
          ON interviews(owner_id, created_at DESC, id);

        CREATE UNIQUE INDEX interview_rounds_formal_number_idx
          ON interview_rounds(interview_id, formal_number);

        CREATE INDEX interview_rounds_interview_created_idx
          ON interview_rounds(interview_id, created_at DESC, id);

        CREATE INDEX round_topics_round_ordinal_idx
          ON round_topics(round_id, ordinal);

        CREATE INDEX round_prompts_round_ordinal_idx
          ON round_prompts(round_id, ordinal);

        CREATE INDEX round_generation_jobs_status_idx
          ON round_generation_jobs(owner_id, status, updated_at);
      `);
    }
  },
  {
    version: 5,
    name: "round_exposure_and_generation_ownership",
    apply(database) {
      database.exec(`
        ALTER TABLE interview_rounds
          ADD COLUMN timing_started_at INTEGER;

        UPDATE interview_rounds
        SET timing_started_at = started_at
        WHERE timing_started_at IS NULL;

        CREATE TABLE service_instances (
          id TEXT PRIMARY KEY CHECK (length(id) > 0),
          owner_id TEXT NOT NULL,
          started_at INTEGER NOT NULL,
          heartbeat_at INTEGER NOT NULL,
          closed_at INTEGER,
          FOREIGN KEY (owner_id) REFERENCES owners(id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT
        );

        CREATE INDEX service_instances_owner_heartbeat_idx
          ON service_instances(owner_id, closed_at, heartbeat_at DESC);

        ALTER TABLE round_generation_jobs
          ADD COLUMN owner_instance_id TEXT;

        ALTER TABLE round_generation_jobs
          ADD COLUMN lease_expires_at INTEGER;

        CREATE INDEX round_generation_jobs_instance_idx
          ON round_generation_jobs(owner_instance_id, lease_expires_at);
      `);
    }
  },
  {
    version: 6,
    name: "round_route_changes",
    apply(database) {
      database.exec(`
        CREATE TABLE round_route_changes (
          id TEXT PRIMARY KEY CHECK (length(id) > 0),
          owner_id TEXT NOT NULL,
          round_id TEXT NOT NULL,
          request_id TEXT NOT NULL CHECK (length(request_id) > 0),
          from_connection_id TEXT NOT NULL CHECK (length(from_connection_id) > 0),
          from_model TEXT NOT NULL CHECK (length(from_model) > 0),
          to_connection_id TEXT NOT NULL CHECK (length(to_connection_id) > 0),
          to_model TEXT NOT NULL CHECK (length(to_model) > 0),
          previous_conversation_id TEXT NOT NULL CHECK (length(previous_conversation_id) > 0),
          conversation_id TEXT NOT NULL CHECK (length(conversation_id) > 0),
          changed_at INTEGER NOT NULL,
          UNIQUE (round_id, request_id),
          FOREIGN KEY (owner_id) REFERENCES owners(id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (round_id, owner_id)
            REFERENCES interview_rounds(id, owner_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT
        );

        CREATE INDEX round_route_changes_round_changed_idx
          ON round_route_changes(round_id, changed_at, id);
      `);
    }
  },
  {
    version: 7,
    name: "round_reports_and_retests",
    foreignKeysOff: true,
    apply(database) {
      database.exec(`
        DROP INDEX interview_rounds_formal_number_idx;
        DROP INDEX interview_rounds_interview_created_idx;

        ALTER TABLE interview_rounds RENAME TO interview_rounds_legacy_7;

        CREATE TABLE interview_rounds (
          id TEXT PRIMARY KEY CHECK (length(id) > 0),
          owner_id TEXT NOT NULL,
          interview_id TEXT NOT NULL,
          round_type TEXT NOT NULL CHECK (round_type IN ('formal', 'retest')),
          formal_number INTEGER NOT NULL CHECK (formal_number > 0),
          parent_round_id TEXT,
          snapshot_version_id TEXT NOT NULL,
          history_base_version_id TEXT NOT NULL,
          previous_formal_round_id TEXT,
          route_connection_id TEXT NOT NULL CHECK (length(route_connection_id) > 0),
          route_model TEXT NOT NULL CHECK (length(route_model) > 0),
          conversation_id TEXT NOT NULL UNIQUE CHECK (length(conversation_id) > 0),
          ignore_history INTEGER NOT NULL CHECK (ignore_history IN (0, 1)),
          status TEXT NOT NULL CHECK (
            status IN (
              'awaiting_intro',
              'awaiting_answer',
              'paused',
              'generating',
              'needs_retry',
              'ended'
            )
          ),
          paused_from_status TEXT CHECK (
            paused_from_status IS NULL OR paused_from_status IN (
              'awaiting_intro',
              'awaiting_answer',
              'generating',
              'needs_retry'
            )
          ),
          current_prompt_id TEXT,
          plan_generated_at INTEGER,
          started_at INTEGER NOT NULL,
          timing_started_at INTEGER,
          ended_at INTEGER,
          paused_at INTEGER,
          paused_total_ms INTEGER NOT NULL DEFAULT 0 CHECK (paused_total_ms >= 0),
          state_version INTEGER NOT NULL DEFAULT 0 CHECK (state_version >= 0),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE (id, owner_id),
          FOREIGN KEY (owner_id) REFERENCES owners(id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (interview_id, owner_id)
            REFERENCES interviews(id, owner_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (snapshot_version_id, owner_id)
            REFERENCES resume_versions(id, owner_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (history_base_version_id, owner_id)
            REFERENCES resume_versions(id, owner_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (previous_formal_round_id, owner_id)
            REFERENCES interview_rounds(id, owner_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (parent_round_id, owner_id)
            REFERENCES interview_rounds(id, owner_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT
        );

        INSERT INTO interview_rounds (
          id,
          owner_id,
          interview_id,
          round_type,
          formal_number,
          parent_round_id,
          snapshot_version_id,
          history_base_version_id,
          previous_formal_round_id,
          route_connection_id,
          route_model,
          conversation_id,
          ignore_history,
          status,
          paused_from_status,
          current_prompt_id,
          plan_generated_at,
          started_at,
          timing_started_at,
          ended_at,
          paused_at,
          paused_total_ms,
          state_version,
          created_at,
          updated_at
        )
        SELECT
          id,
          owner_id,
          interview_id,
          round_type,
          formal_number,
          parent_round_id,
          snapshot_version_id,
          history_base_version_id,
          previous_formal_round_id,
          route_connection_id,
          route_model,
          conversation_id,
          ignore_history,
          status,
          paused_from_status,
          current_prompt_id,
          plan_generated_at,
          started_at,
          timing_started_at,
          ended_at,
          paused_at,
          paused_total_ms,
          state_version,
          created_at,
          updated_at
        FROM interview_rounds_legacy_7;

        DROP TABLE interview_rounds_legacy_7;

        CREATE UNIQUE INDEX interview_rounds_formal_number_idx
          ON interview_rounds(interview_id, formal_number)
          WHERE parent_round_id IS NULL;

        CREATE INDEX interview_rounds_interview_created_idx
          ON interview_rounds(interview_id, created_at DESC, id);

        CREATE INDEX interview_rounds_parent_created_idx
          ON interview_rounds(parent_round_id, created_at DESC, id)
          WHERE parent_round_id IS NOT NULL;

        CREATE TABLE round_reports (
          round_id TEXT PRIMARY KEY,
          owner_id TEXT NOT NULL,
          status TEXT NOT NULL CHECK (
            status IN ('pending', 'generating', 'ready', 'failed')
          ),
          request_id TEXT NOT NULL CHECK (length(request_id) > 0),
          conversation_id TEXT NOT NULL CHECK (length(conversation_id) > 0),
          assessment_connection_id TEXT NOT NULL
            CHECK (length(assessment_connection_id) > 0),
          assessment_model TEXT NOT NULL CHECK (length(assessment_model) > 0),
          token TEXT,
          owner_instance_id TEXT,
          lease_expires_at INTEGER,
          attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
          last_error TEXT,
          report_json TEXT CHECK (
            report_json IS NULL OR json_valid(report_json)
          ),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          FOREIGN KEY (owner_id) REFERENCES owners(id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (round_id, owner_id)
            REFERENCES interview_rounds(id, owner_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT
        );

        CREATE INDEX round_reports_status_updated_idx
          ON round_reports(owner_id, status, updated_at);

        CREATE INDEX round_reports_claim_idx
          ON round_reports(owner_instance_id, lease_expires_at);
      `);
    }
  },
  {
    version: 8,
    name: "resume_optimization_drafts",
    foreignKeysOff: true,
    apply(database) {
      database.exec(`
        DROP INDEX resume_versions_resume_created_idx;
        DROP INDEX resume_versions_id_owner_idx;

        ALTER TABLE resume_versions RENAME TO resume_versions_legacy_8;

        CREATE TABLE resume_versions (
          id TEXT PRIMARY KEY CHECK (length(id) > 0),
          resume_id TEXT NOT NULL,
          owner_id TEXT NOT NULL,
          version_number INTEGER NOT NULL CHECK (version_number > 0),
          base_version_id TEXT,
          markdown TEXT NOT NULL,
          source TEXT NOT NULL CHECK (source IN ('manual', 'optimization')),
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

        INSERT INTO resume_versions (
          id,
          resume_id,
          owner_id,
          version_number,
          base_version_id,
          markdown,
          source,
          created_at
        )
        SELECT
          id,
          resume_id,
          owner_id,
          version_number,
          base_version_id,
          markdown,
          source,
          created_at
        FROM resume_versions_legacy_8;

        DROP TABLE resume_versions_legacy_8;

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

        CREATE UNIQUE INDEX resume_versions_id_owner_idx
          ON resume_versions(id, owner_id);

        CREATE INDEX resume_versions_resume_created_idx
          ON resume_versions(resume_id, version_number DESC);

        CREATE TABLE optimization_drafts (
          id TEXT PRIMARY KEY CHECK (length(id) > 0),
          owner_id TEXT NOT NULL,
          resume_id TEXT NOT NULL,
          interview_id TEXT,
          round_id TEXT,
          base_version_id TEXT NOT NULL,
          source_version_id TEXT,
          route_connection_id TEXT NOT NULL CHECK (length(route_connection_id) > 0),
          route_model TEXT NOT NULL CHECK (length(route_model) > 0),
          conversation_id TEXT NOT NULL CHECK (length(conversation_id) > 0),
          request_id TEXT NOT NULL CHECK (length(request_id) > 0),
          status TEXT NOT NULL CHECK (
            status IN ('generating', 'ready', 'failed', 'committed', 'discarded')
          ),
          revision INTEGER NOT NULL CHECK (revision > 0),
          attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
          generated_markdown TEXT NOT NULL DEFAULT '',
          markdown TEXT NOT NULL DEFAULT '',
          evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json)),
          report_json TEXT CHECK (
            report_json IS NULL OR json_valid(report_json)
          ),
          committed_version_id TEXT,
          last_error TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE (owner_id, request_id),
          FOREIGN KEY (owner_id) REFERENCES owners(id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (resume_id, owner_id)
            REFERENCES resumes(id, owner_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (interview_id, owner_id)
            REFERENCES interviews(id, owner_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (round_id, owner_id)
            REFERENCES interview_rounds(id, owner_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (base_version_id, resume_id, owner_id)
            REFERENCES resume_versions(id, resume_id, owner_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (source_version_id, resume_id, owner_id)
            REFERENCES resume_versions(id, resume_id, owner_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (committed_version_id, resume_id, owner_id)
            REFERENCES resume_versions(id, resume_id, owner_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT
        );

        CREATE INDEX optimization_drafts_resume_updated_idx
          ON optimization_drafts(owner_id, resume_id, updated_at DESC, id);

        CREATE INDEX optimization_drafts_round_updated_idx
          ON optimization_drafts(owner_id, round_id, updated_at DESC, id);
      `);
    }
  },
  {
    version: 9,
    name: "optimization_generation_leases",
    apply(database) {
      database.exec(`
        ALTER TABLE optimization_drafts ADD COLUMN token TEXT;
        ALTER TABLE optimization_drafts ADD COLUMN owner_instance_id TEXT;
        ALTER TABLE optimization_drafts ADD COLUMN lease_expires_at INTEGER;

        CREATE INDEX optimization_drafts_claim_idx
          ON optimization_drafts(owner_instance_id, lease_expires_at);
      `);
    }
  },
  {
    version: 10,
    name: "voice_drafts_and_answer_timing",
    foreignKeysOff: true,
    apply(database) {
      database.exec(`
        CREATE TABLE voice_settings (
          owner_id TEXT PRIMARY KEY,
          backend TEXT NOT NULL CHECK (
            backend IN ('whisper_http', 'system_speech')
          ),
          endpoint TEXT,
          language TEXT NOT NULL CHECK (length(trim(language)) > 0),
          timeout_ms INTEGER NOT NULL CHECK (
            timeout_ms >= 50 AND timeout_ms <= 120000
          ),
          updated_at INTEGER NOT NULL,
          FOREIGN KEY (owner_id) REFERENCES owners(id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT
        );

        CREATE TABLE round_prompt_pauses (
          id TEXT PRIMARY KEY CHECK (length(id) > 0),
          owner_id TEXT NOT NULL,
          round_id TEXT NOT NULL,
          prompt_id TEXT NOT NULL,
          started_at INTEGER NOT NULL,
          ended_at INTEGER,
          created_at INTEGER NOT NULL,
          CHECK (ended_at IS NULL OR ended_at >= started_at),
          FOREIGN KEY (owner_id) REFERENCES owners(id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (round_id, owner_id)
            REFERENCES interview_rounds(id, owner_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (prompt_id, round_id)
            REFERENCES round_prompts(id, round_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT
        );

        CREATE INDEX round_prompt_pauses_prompt_started_idx
          ON round_prompt_pauses(prompt_id, started_at);

        CREATE TABLE voice_drafts (
          id TEXT PRIMARY KEY CHECK (length(id) > 0),
          owner_id TEXT NOT NULL,
          round_id TEXT NOT NULL,
          prompt_id TEXT NOT NULL,
          request_id TEXT NOT NULL CHECK (length(request_id) > 0),
          request_hash TEXT NOT NULL CHECK (length(request_hash) > 0),
          status TEXT NOT NULL CHECK (
            status IN (
              'uploaded',
              'transcribing',
              'ready',
              'failed',
              'expired',
              'submitted',
              'discarded'
            )
          ),
          revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
          content_type TEXT NOT NULL CHECK (length(content_type) > 0),
          audio_bytes INTEGER NOT NULL CHECK (audio_bytes > 0),
          recording_duration_ms INTEGER NOT NULL
            CHECK (recording_duration_ms > 0),
          audio_available INTEGER NOT NULL DEFAULT 1
            CHECK (audio_available IN (0, 1)),
          audio_file_name TEXT,
          transcript TEXT NOT NULL DEFAULT '',
          recording_start_wait_ms INTEGER NOT NULL DEFAULT 0
            CHECK (recording_start_wait_ms >= 0),
          upload_ms INTEGER NOT NULL DEFAULT 0 CHECK (upload_ms >= 0),
          transcription_ms INTEGER NOT NULL DEFAULT 0
            CHECK (transcription_ms >= 0),
          calibration_ms INTEGER NOT NULL DEFAULT 0
            CHECK (calibration_ms >= 0),
          confirmation_ms INTEGER NOT NULL DEFAULT 0
            CHECK (confirmation_ms >= 0),
          last_error TEXT,
          recording_started_at INTEGER,
          recording_stopped_at INTEGER,
          upload_started_at INTEGER,
          uploaded_at INTEGER NOT NULL,
          transcribed_at INTEGER,
          last_saved_at INTEGER,
          expires_at INTEGER NOT NULL,
          submitted_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE (id, owner_id),
          UNIQUE (owner_id, request_id),
          FOREIGN KEY (owner_id) REFERENCES owners(id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (round_id, owner_id)
            REFERENCES interview_rounds(id, owner_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (prompt_id, round_id)
            REFERENCES round_prompts(id, round_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT
        );

        CREATE INDEX voice_drafts_prompt_created_idx
          ON voice_drafts(round_id, prompt_id, created_at DESC, id);

        CREATE INDEX voice_drafts_expiry_idx
          ON voice_drafts(owner_id, expires_at)
          WHERE audio_available = 1;

        DROP TRIGGER round_answers_append_only_update;
        DROP TRIGGER round_answers_append_only_delete;

        ALTER TABLE round_answers RENAME TO round_answers_legacy_10;

        CREATE TABLE round_answers (
          id TEXT PRIMARY KEY CHECK (length(id) > 0),
          owner_id TEXT NOT NULL,
          round_id TEXT NOT NULL,
          prompt_id TEXT NOT NULL UNIQUE,
          topic_id TEXT,
          text TEXT NOT NULL CHECK (length(trim(text)) > 0),
          input_mode TEXT NOT NULL CHECK (input_mode IN ('text', 'voice')),
          voice_draft_id TEXT,
          shown_at INTEGER NOT NULL,
          submitted_at INTEGER NOT NULL,
          elapsed_ms INTEGER NOT NULL CHECK (elapsed_ms >= 0),
          timing_json TEXT CHECK (
            timing_json IS NULL OR json_valid(timing_json)
          ),
          created_at INTEGER NOT NULL,
          FOREIGN KEY (owner_id) REFERENCES owners(id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (round_id, owner_id)
            REFERENCES interview_rounds(id, owner_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (prompt_id, round_id)
            REFERENCES round_prompts(id, round_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (topic_id, round_id)
            REFERENCES round_topics(id, round_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT,
          FOREIGN KEY (voice_draft_id, owner_id)
            REFERENCES voice_drafts(id, owner_id)
            ON UPDATE RESTRICT
            ON DELETE RESTRICT
        );

        INSERT INTO round_answers (
          id,
          owner_id,
          round_id,
          prompt_id,
          topic_id,
          text,
          input_mode,
          voice_draft_id,
          shown_at,
          submitted_at,
          elapsed_ms,
          timing_json,
          created_at
        )
        SELECT
          id,
          owner_id,
          round_id,
          prompt_id,
          topic_id,
          text,
          input_mode,
          NULL,
          shown_at,
          submitted_at,
          elapsed_ms,
          json_object(
            'mode',
            'text',
            'totalMs',
            elapsed_ms,
            'pausedMs',
            0
          ),
          created_at
        FROM round_answers_legacy_10;

        DROP TABLE round_answers_legacy_10;

        CREATE TRIGGER round_answers_append_only_update
        BEFORE UPDATE ON round_answers
        BEGIN
          SELECT RAISE(ABORT, 'round answers are append-only');
        END;

        CREATE TRIGGER round_answers_append_only_delete
        BEFORE DELETE ON round_answers
        BEGIN
          SELECT RAISE(ABORT, 'round answers are append-only');
        END;
      `);
    }
  },
  {
    version: 11,
    name: "voice_transcription_lifecycle",
    apply(database) {
      database.exec(`
        ALTER TABLE voice_drafts ADD COLUMN transcription_token TEXT;
        ALTER TABLE voice_drafts ADD COLUMN transcription_claimed_at INTEGER;
        ALTER TABLE voice_drafts ADD COLUMN audio_delete_pending INTEGER
          NOT NULL DEFAULT 0 CHECK (audio_delete_pending IN (0, 1));

        CREATE INDEX voice_drafts_pending_delete_idx
          ON voice_drafts(owner_id, audio_delete_pending)
          WHERE audio_delete_pending = 1;
      `);
    }
  },
  {
    version: 12,
    name: "voice_retained_audio_cleanup",
    apply(database) {
      database.exec(`
        UPDATE voice_drafts
        SET audio_delete_pending = 1
        WHERE audio_available = 0
          AND audio_file_name IS NOT NULL
          AND audio_delete_pending = 0;
      `);
    }
  },
  {
    version: 13,
    name: "interview_rubric_version",
    apply(database) {
      database.exec(`
        ALTER TABLE interviews
          ADD COLUMN rubric_version INTEGER NOT NULL DEFAULT 1
          CHECK (rubric_version = 1);
      `);
    }
  },
  {
    version: 14,
    name: "speech_connections",
    apply(database) {
      database.exec(`
        CREATE TABLE speech_policy (
          category TEXT PRIMARY KEY CHECK(category IN ('asr', 'tts')),
          fallback INTEGER NOT NULL DEFAULT 0
        );
        INSERT INTO speech_policy(category) VALUES ('asr'), ('tts');
        CREATE TABLE speech_connections (
          id TEXT PRIMARY KEY, category TEXT NOT NULL REFERENCES speech_policy(category),
          kind TEXT NOT NULL, name TEXT NOT NULL, enabled INTEGER NOT NULL,
          position INTEGER NOT NULL, voice TEXT NOT NULL DEFAULT '',
          secret_ref TEXT, source_id TEXT REFERENCES speech_connections(id) ON DELETE RESTRICT
        );
        INSERT INTO speech_connections(id,category,kind,name,enabled,position)
        VALUES ('edge-default','tts','edge','Edge TTS',1,0);
        ALTER TABLE voice_drafts ADD COLUMN transcription_provider TEXT;
      `);
    }
  },
  {
    version: 15,
    name: "local_asr_provider",
    apply(database) {
      const columns = database
        .prepare("PRAGMA table_info(speech_connections)")
        .all() as Array<{ name: string }>;
      const names = new Set(columns.map((column) => column.name));
      if (!names.has("local_backend")) {
        database.exec(`
          ALTER TABLE speech_connections
            ADD COLUMN local_backend TEXT
            CHECK (
              local_backend IS NULL OR
              local_backend IN ('whisper_http', 'system_speech')
            );
          ALTER TABLE speech_connections
            ADD COLUMN local_endpoint TEXT;
          ALTER TABLE speech_connections
            ADD COLUMN local_language TEXT;
          ALTER TABLE speech_connections
            ADD COLUMN local_timeout_ms INTEGER
            CHECK (
              local_timeout_ms IS NULL OR
              (local_timeout_ms >= 50 AND local_timeout_ms <= 120000)
            );
        `);
      }
      const legacy = database
        .prepare(`
          SELECT backend, endpoint, language, timeout_ms
          FROM voice_settings
          ORDER BY updated_at DESC
          LIMIT 1
        `)
        .get() as
        | {
            backend: "whisper_http" | "system_speech";
            endpoint: string | null;
            language: string;
            timeout_ms: number;
          }
        | undefined;
      const fallback =
        process.platform === "win32"
          ? {
              backend: "system_speech" as const,
              endpoint: null,
              language: "zh-CN",
              timeout_ms: 45_000
            }
          : {
              backend: "whisper_http" as const,
              endpoint: "http://127.0.0.1:8080/inference",
              language: "zh",
              timeout_ms: 45_000
            };
      const config = legacy ?? fallback;
      database
        .prepare(`
          INSERT INTO speech_connections(
            id,
            category,
            kind,
            name,
            enabled,
            position,
            local_backend,
            local_endpoint,
            local_language,
            local_timeout_ms
          )
          SELECT
            'local-default',
            'asr',
            'local',
            '本机转写',
            1,
            COALESCE(
              (SELECT MAX(position) FROM speech_connections WHERE category = 'asr'),
              -1
            ) + 1,
            ?,
            ?,
            ?,
            ?
          WHERE NOT EXISTS (
            SELECT 1
            FROM speech_connections
            WHERE category = 'asr' AND kind = 'local'
          )
        `)
        .run(
          config.backend,
          config.endpoint,
          config.language,
          config.timeout_ms
        );
      database
        .prepare(`
          UPDATE speech_connections
          SET
            local_backend = ?,
            local_endpoint = ?,
            local_language = ?,
            local_timeout_ms = ?
          WHERE category = 'asr'
            AND kind = 'local'
            AND local_backend IS NULL
        `)
        .run(
          config.backend,
          config.endpoint,
          config.language,
          config.timeout_ms
        );
    }
  },
  {
    version: 16,
    name: "agent_passage_session_cleanup",
    apply(database) {
      // Queue cleanup atomically with deletion, including nested retests.
      database.exec(`
        CREATE TABLE pending_session_deletions (
          owner_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          PRIMARY KEY (owner_id, session_id)
        );
      `);
      for (const table of [
        "interview_rounds", "round_route_changes", "round_reports", "optimization_drafts"
      ]) {
        database.exec(`
          CREATE TRIGGER cleanup_${table}_session AFTER DELETE ON ${table}
          BEGIN
            INSERT OR IGNORE INTO pending_session_deletions(owner_id, session_id)
            VALUES (OLD.owner_id, OLD.conversation_id);
          END;
        `);
      }
      database.exec(`
        CREATE TRIGGER cleanup_previous_round_session AFTER DELETE ON round_route_changes
        BEGIN
          INSERT OR IGNORE INTO pending_session_deletions(owner_id, session_id)
          VALUES (OLD.owner_id, OLD.previous_conversation_id);
        END;
      `);
    }
  },
  {
    version: 17,
    name: "call_diagnostics",
    apply(database) {
      database.exec(`
        CREATE TABLE call_diagnostics (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          owner_id TEXT NOT NULL,
          metadata TEXT NOT NULL
        );
        CREATE INDEX call_diagnostics_owner ON call_diagnostics(owner_id, id);
      `);
    }
  },
  {
    version: 18,
    name: "answer_practice",
    apply(database) {
      database.exec(`
        CREATE TABLE answer_practice (
          id INTEGER PRIMARY KEY,
          owner_id TEXT NOT NULL,
          round_id TEXT NOT NULL REFERENCES round_reports(round_id) ON DELETE CASCADE,
          answer_id TEXT NOT NULL,
          request_id TEXT NOT NULL,
          result_json TEXT NOT NULL CHECK(json_valid(result_json)),
          UNIQUE(owner_id, round_id, request_id)
        );
        CREATE INDEX practice_by_answer ON answer_practice(owner_id, round_id, answer_id, id);
      `);
    }
  },
  {
    version: 19,
    name: "round_overtime_choice",
    apply(database) {
      database.exec(`ALTER TABLE interview_rounds ADD COLUMN overtime_choice TEXT
        CHECK(overtime_choice IN ('all', 'current', 'stop'))`);
    }
  }
];

function applyMigration(database: DatabaseSync, migration: Migration, now: number): void {
  const foreignKeys = database
    .prepare("PRAGMA foreign_keys")
    .get() as { foreign_keys: number };
  const legacyAlterTable = database
    .prepare("PRAGMA legacy_alter_table")
    .get() as { legacy_alter_table: number };
  if (migration.foreignKeysOff) {
    database.exec(`
      PRAGMA foreign_keys = OFF;
      PRAGMA legacy_alter_table = ON;
    `);
  }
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
    if (migration.foreignKeysOff) {
      const violations = database
        .prepare("PRAGMA foreign_key_check")
        .all();
      if (violations.length > 0) {
        throw new Error("Migration introduced foreign key violations");
      }
    }
    database
      .prepare(
        "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)"
      )
      .run(migration.version, migration.name, now);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  } finally {
    if (migration.foreignKeysOff) {
      database.exec(
        `PRAGMA legacy_alter_table = ${
          legacyAlterTable.legacy_alter_table === 1 ? "ON" : "OFF"
        };`
      );
      database.exec(
        `PRAGMA foreign_keys = ${foreignKeys.foreign_keys === 1 ? "ON" : "OFF"};`
      );
    }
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
