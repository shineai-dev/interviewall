import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DATA_DIR_ENV = "INTERVIEWALL_E2E_DATA_DIR";

export function resolveE2eDataDirectory(environment = process.env) {
  const suppliedPath = environment[DATA_DIR_ENV];
  if (suppliedPath) {
    return {
      owned: false,
      path: suppliedPath
    };
  }

  return {
    owned: true,
    path: mkdtempSync(join(tmpdir(), "interviewall-e2e-workspace-"))
  };
}

export function cleanupE2eDataDirectory(handle) {
  if (handle.owned) {
    rmSync(handle.path, { force: true, recursive: true });
  }
}
