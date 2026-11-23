import { createHash } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { normalize, parse, resolve } from "node:path";

export interface WorkspaceIdentity {
  id: string;
  physicalPath: string;
  normalizedPath: string;
}

export type WorkspaceBindingErrorCode =
  | "WORKSPACE_BINDING_CONFLICT"
  | "WORKSPACE_BINDING_MISMATCH";

export class WorkspaceBindingError extends Error {
  constructor(
    readonly code: WorkspaceBindingErrorCode,
    message: string
  ) {
    super(message);
    this.name = "WorkspaceBindingError";
  }
}

export function normalizeWorkspacePath(workspacePath: string): string {
  const resolvedPath = resolve(normalize(workspacePath));
  const pathWithoutTrailingSeparator =
    resolvedPath === parse(resolvedPath).root
      ? resolvedPath
      : resolvedPath.replace(/[\\/]+$/, "");

  return process.platform === "win32"
    ? pathWithoutTrailingSeparator.toLowerCase()
    : pathWithoutTrailingSeparator;
}

function createWorkspaceIdentityAtPhysicalPath(
  physicalPath: string
): WorkspaceIdentity {
  const normalizedPath = normalizeWorkspacePath(physicalPath);
  const digest = createHash("sha256").update(normalizedPath, "utf8").digest("hex");

  return {
    id: `ws_${digest.slice(0, 32)}`,
    physicalPath,
    normalizedPath
  };
}

export async function resolveWorkspaceIdentity(
  workspacePath: string
): Promise<WorkspaceIdentity> {
  const requestedPath = resolve(workspacePath);
  await mkdir(requestedPath, { recursive: true });
  return createWorkspaceIdentityAtPhysicalPath(await realpath(requestedPath));
}
