import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ExternalTaskCancelledError,
  startExternalTaskWatch,
  type ExternalTaskResource
} from "../apps/service/src/external-task-watch.js";

const resources: ReadonlyArray<{
  resource: ExternalTaskResource;
  table: string;
  idColumn: string;
  status: string;
  tokenColumn: string;
}> = [
  {
    resource: "round",
    table: "round_generation_jobs",
    idColumn: "round_id",
    status: "in_flight",
    tokenColumn: "token"
  },
  {
    resource: "report",
    table: "round_reports",
    idColumn: "round_id",
    status: "generating",
    tokenColumn: "token"
  },
  {
    resource: "optimization",
    table: "optimization_drafts",
    idColumn: "id",
    status: "generating",
    tokenColumn: "token"
  },
  {
    resource: "voice",
    table: "voice_drafts",
    idColumn: "id",
    status: "transcribing",
    tokenColumn: "transcription_token"
  }
];

describe("external task watch", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(resources)(
    "aborts an active $resource when its persisted token disappears",
    async ({ resource, table, idColumn, status, tokenColumn }) => {
      const database = new DatabaseSync(":memory:");
      try {
        database.exec(`
          CREATE TABLE ${table} (
            ${idColumn} TEXT NOT NULL,
            owner_id TEXT NOT NULL,
            status TEXT NOT NULL,
            ${tokenColumn} TEXT
          );
        `);
        database
          .prepare(`
            INSERT INTO ${table} (
              ${idColumn}, owner_id, status, ${tokenColumn}
            )
            VALUES ('resource-1', 'owner-1', ?, 'task-token')
          `)
          .run(status);

        const controller = new AbortController();
        const watch = startExternalTaskWatch({
          controller,
          database,
          intervalMs: 20,
          ownerId: "owner-1",
          resource,
          resourceId: "resource-1",
          token: "task-token"
        });
        expect(controller.signal.aborted).toBe(false);

        database
          .prepare(`DELETE FROM ${table} WHERE ${idColumn} = ?`)
          .run("resource-1");
        await vi.advanceTimersByTimeAsync(20);

        expect(controller.signal.aborted).toBe(true);
        expect(controller.signal.reason).toBeInstanceOf(
          ExternalTaskCancelledError
        );
        expect(controller.signal.reason).toMatchObject({
          resource,
          resourceId: "resource-1"
        });
        watch.stop();
      } finally {
        database.close();
      }
    }
  );

  it("keeps waiting after a transient SQLite busy read", async () => {
    let active = true;
    const busy = Object.assign(new Error("database is locked"), {
      code: "ERR_SQLITE_ERROR",
      errcode: 5
    });
    let firstRead = true;
    const database = {
      prepare: () => ({
        get: () => {
          if (firstRead) {
            firstRead = false;
            throw busy;
          }
          return active ? { found: 1 } : undefined;
        }
      })
    } as unknown as DatabaseSync;
    const controller = new AbortController();
    const watch = startExternalTaskWatch({
      controller,
      database,
      intervalMs: 20,
      ownerId: "owner-1",
      resource: "report",
      resourceId: "round-1",
      token: "task-token"
    });

    await vi.advanceTimersByTimeAsync(40);
    expect(controller.signal.aborted).toBe(false);

    active = false;
    await vi.advanceTimersByTimeAsync(20);
    expect(controller.signal.aborted).toBe(true);
    watch.stop();
  });

  it("aborts when another connection takes over the task token", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec(`
        CREATE TABLE round_reports (
          round_id TEXT NOT NULL,
          owner_id TEXT NOT NULL,
          status TEXT NOT NULL,
          token TEXT
        );
      `);
      database
        .prepare(`
          INSERT INTO round_reports (round_id, owner_id, status, token)
          VALUES ('round-1', 'owner-1', 'generating', 'original-token')
        `)
        .run();
      const controller = new AbortController();
      const watch = startExternalTaskWatch({
        controller,
        database,
        intervalMs: 20,
        ownerId: "owner-1",
        resource: "report",
        resourceId: "round-1",
        token: "original-token"
      });

      database
        .prepare(`
          UPDATE round_reports
          SET token = 'replacement-token'
          WHERE round_id = 'round-1'
        `)
        .run();
      await vi.advanceTimersByTimeAsync(20);

      expect(controller.signal.aborted).toBe(true);
      expect(controller.signal.reason).toMatchObject({
        code: "EXTERNAL_TASK_CANCELLED",
        resource: "report",
        resourceId: "round-1"
      });
      watch.stop();
    } finally {
      database.close();
    }
  });

  it("aborts when the persisted task leaves its active status", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec(`
        CREATE TABLE optimization_drafts (
          id TEXT NOT NULL,
          owner_id TEXT NOT NULL,
          status TEXT NOT NULL,
          token TEXT
        );
      `);
      database
        .prepare(`
          INSERT INTO optimization_drafts (id, owner_id, status, token)
          VALUES ('draft-1', 'owner-1', 'generating', 'task-token')
        `)
        .run();
      const controller = new AbortController();
      const watch = startExternalTaskWatch({
        controller,
        database,
        intervalMs: 20,
        ownerId: "owner-1",
        resource: "optimization",
        resourceId: "draft-1",
        token: "task-token"
      });

      database
        .prepare(`
          UPDATE optimization_drafts
          SET status = 'ready'
          WHERE id = 'draft-1'
        `)
        .run();
      await vi.advanceTimersByTimeAsync(20);

      expect(controller.signal.aborted).toBe(true);
      expect(controller.signal.reason).toMatchObject({
        code: "EXTERNAL_TASK_CANCELLED",
        resource: "optimization",
        resourceId: "draft-1"
      });
      watch.stop();
    } finally {
      database.close();
    }
  });

  it("clears its polling timer when the task ends normally", () => {
    const database = {
      prepare: () => ({
        get: () => ({ found: 1 })
      })
    } as unknown as DatabaseSync;
    const controller = new AbortController();
    const watch = startExternalTaskWatch({
      controller,
      database,
      intervalMs: 20,
      ownerId: "owner-1",
      resource: "optimization",
      resourceId: "draft-1",
      token: "task-token"
    });
    expect(vi.getTimerCount()).toBe(1);

    watch.stop();

    expect(vi.getTimerCount()).toBe(0);
    expect(controller.signal.aborted).toBe(false);
  });
});
