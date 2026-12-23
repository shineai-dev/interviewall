// The gateway cancels first. Allow the agent to acknowledge cancellation
// before another process can reclaim a report job.
export const REPORT_TIMEOUT_MS = 300_000;
export const AGENT_REQUEST_TIMEOUT_MS = REPORT_TIMEOUT_MS + 15_000;
export const REPORT_LEASE_MS = AGENT_REQUEST_TIMEOUT_MS + 15_000;

export class ModelDeadlineError extends Error {
  constructor(readonly timeoutMs: number, options?: ErrorOptions) {
    super("MODEL_TIMEOUT", options);
  }
}
