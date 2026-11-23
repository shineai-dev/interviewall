export const ROUND_REMINDER_MS = 60 * 60 * 1_000;

export type Clock = () => number;

export function readClock(now: Clock): number {
  const value = now();
  if (!Number.isFinite(value) || value < 0) {
    throw new TypeError("Clock must return a non-negative finite timestamp");
  }
  return value;
}

export function openPauseOverlapMs(
  startedAt: number | null,
  pausedAt: number | null,
  now: number
): number {
  if (startedAt === null || pausedAt === null) {
    return 0;
  }
  return Math.max(0, now - Math.max(startedAt, pausedAt));
}

export function elapsedOutsidePauses(
  startedAt: number,
  endedAt: number,
  pausedTotalMs: number,
  pausedAt: number | null
): number {
  const endingAt = endedAt;
  const openPauseMs = pausedAt === null ? 0 : Math.max(0, endingAt - pausedAt);
  return Math.max(
    0,
    endingAt - startedAt - pausedTotalMs - openPauseMs
  );
}

export function roundElapsedMs(
  startedAt: number,
  endedAt: number | null,
  pausedTotalMs: number,
  pausedAt: number | null,
  now: number
): number {
  return elapsedOutsidePauses(
    startedAt,
    endedAt ?? now,
    pausedTotalMs,
    endedAt === null ? pausedAt : null
  );
}

export function promptElapsedMs(
  shownAt: number | null,
  submittedAt: number | null,
  pausedTotalMs: number,
  pausedAt: number | null,
  now: number
): number | null {
  if (shownAt === null) {
    return null;
  }

  return elapsedOutsidePauses(
    shownAt,
    submittedAt ?? now,
    pausedTotalMs,
    submittedAt === null ? pausedAt : null
  );
}

export function isRoundReminderDue(
  startedAt: number,
  endedAt: number | null,
  pausedTotalMs: number,
  pausedAt: number | null,
  now: number
): boolean {
  return (
    roundElapsedMs(startedAt, endedAt, pausedTotalMs, pausedAt, now) >=
    ROUND_REMINDER_MS
  );
}
