export interface E2eDataDirectoryHandle {
  owned: boolean;
  path: string;
}

export function resolveE2eDataDirectory(
  environment?: NodeJS.ProcessEnv
): E2eDataDirectoryHandle;

export function cleanupE2eDataDirectory(
  handle: E2eDataDirectoryHandle
): void;
