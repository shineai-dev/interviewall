export interface E2eDataDirectoryHandle {
  readonly owned: boolean;
  readonly path: string;
  readonly runId: string;
}

export function resolveE2eDataDirectory(
  environment?: NodeJS.ProcessEnv
): E2eDataDirectoryHandle;

export function cleanupE2eDataDirectory(
  handle: E2eDataDirectoryHandle
): void;
