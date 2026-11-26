import { describe, expect, it } from "vitest";

import type { RoundTiming } from "../packages/contracts/src/index.js";

describe("round reminder timing", () => {
  it("crosses the persisted target between server reads and freezes while paused", async () => {
    const module = (await import(
      "../apps/web/src/rounds/RoundScreen.js"
    )) as {
      isRoundReminderDue?: (
        timing: RoundTiming,
        displayedElapsedMs: number
      ) => boolean;
    };
    expect(module.isRoundReminderDue).toBeTypeOf("function");
    const timing: RoundTiming = {
      endedAt: null,
      pausedAt: null,
      pausedMs: 120_000,
      promptElapsedMs: null,
      reminderAt: 3_721_000,
      reminderDue: false,
      roundElapsedMs: 3_599_999,
      startedAt: 1_000
    };

    expect(module.isRoundReminderDue!(timing, 3_599_999)).toBe(false);
    expect(module.isRoundReminderDue!(timing, 3_600_000)).toBe(true);
    expect(
      module.isRoundReminderDue!(
        {
          ...timing,
          pausedAt: 1_601_000,
          pausedMs: 600_000,
          roundElapsedMs: 600_000
        },
        600_000
      )
    ).toBe(false);
  });
});
