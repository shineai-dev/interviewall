// One budget per model call, read once at service startup. Longer report
// defaults are preserved when the interactive budget is increased.
export function modelDeadlines(value: string | undefined) {
  const seconds = value === undefined ? 120 : Number(value);
  if (!Number.isInteger(seconds) || seconds < 120 || seconds > 1800) {
    throw new Error("INTERVIEWALL_MODEL_TIMEOUT_SECONDS must be an integer from 120 to 1800");
  }
  const interactive = seconds * 1000;
  const report = Math.max(interactive, 300_000);
  // Let the gateway cancel first, before SDK expiry or another worker's reclaim.
  const agent = report + 15_000;
  return {
    interactive, report, agent,
    generationLease: interactive + 30_000,
    reportLease: agent + 15_000
  };
}

const limits = modelDeadlines(process.env.INTERVIEWALL_MODEL_TIMEOUT_SECONDS);
export const MODEL_TIMEOUT_MS = limits.interactive;
export const REPORT_TIMEOUT_MS = limits.report;
export const AGENT_REQUEST_TIMEOUT_MS = limits.agent;
export const GENERATION_LEASE_MS = limits.generationLease;
export const REPORT_LEASE_MS = limits.reportLease;

export class ModelDeadlineError extends Error {
  constructor(readonly timeoutMs: number, options?: ErrorOptions) {
    super("MODEL_TIMEOUT", options);
  }
}
