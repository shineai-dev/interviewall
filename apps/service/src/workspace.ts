import { createHash } from "node:crypto";
import { normalize, parse, resolve } from "node:path";

export interface WorkspaceIdentity {
  id: string;
  normalizedPath: string;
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

export function createWorkspaceIdentity(workspacePath: string): WorkspaceIdentity {
  const normalizedPath = normalizeWorkspacePath(workspacePath);
  const digest = createHash("sha256").update(normalizedPath, "utf8").digest("hex");

  return {
    id: `ws_${digest.slice(0, 32)}`,
    normalizedPath
  };
}
