export interface PendingMutation<TPayload> {
  requestId: string;
  payload: TPayload;
  payloadKey: string;
}

function payloadKey(payload: unknown): string {
  return JSON.stringify(payload);
}

export function ensurePendingMutation<TPayload>(
  current: PendingMutation<TPayload> | null,
  payload: TPayload,
  createRequestId: () => string
): PendingMutation<TPayload> {
  const nextKey = payloadKey(payload);
  if (current?.payloadKey === nextKey) {
    return current;
  }
  return {
    requestId: createRequestId(),
    payload,
    payloadKey: nextKey
  };
}

export function isAmbiguousMutationFailure(error: unknown): boolean {
  if (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    typeof error.status === "number"
  ) {
    return error.status >= 500;
  }
  return true;
}
