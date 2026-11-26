import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

const directoryPrefix = "interviewall-e2e-workspace-";
const markerName = ".interviewall-e2e-run";
const ownedDirectories = new WeakSet();

function directoryMarker(path, runId) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory()) {
    throw new Error("Expected a real directory");
  }
  return JSON.stringify([runId, path, String(stat.dev), String(stat.ino)]);
}

function hasRunMarker(path, runId) {
  const ownerPid = /^([1-9]\d*):[0-9a-f-]{36}$/.exec(runId ?? "")?.[1];
  if (!path || !ownerPid || !basename(path).startsWith(directoryPrefix)) {
    return false;
  }
  try {
    process.kill(Number(ownerPid), 0);
    return dirname(path) === realpathSync(tmpdir()) &&
      path === realpathSync(path) &&
      readFileSync(join(path, markerName), "utf8") === directoryMarker(path, runId);
  } catch {
    return false;
  }
}

export function resolveE2eDataDirectory(environment = process.env) {
  const path = environment.INTERVIEWALL_E2E_DATA_DIR;
  const runId = environment.INTERVIEWALL_E2E_RUN_ID;
  if (path !== undefined || runId !== undefined) {
    if (!hasRunMarker(path, runId)) {
      throw new Error(
        "InterviewAll E2E requires a fresh test-owned workspace. " +
        "Unset INTERVIEWALL_E2E_DATA_DIR and INTERVIEWALL_E2E_RUN_ID before starting a run."
      );
    }
    return { owned: false, path, runId };
  }

  const freshPath = mkdtempSync(join(realpathSync(tmpdir()), directoryPrefix));
  const freshRunId = `${process.pid}:${randomUUID()}`;
  try {
    writeFileSync(
      join(freshPath, markerName),
      directoryMarker(freshPath, freshRunId),
      { flag: "wx" }
    );
  } catch (error) {
    rmSync(freshPath, { force: true, recursive: true });
    throw error;
  }
  const handle = Object.freeze({ owned: true, path: freshPath, runId: freshRunId });
  ownedDirectories.add(handle);
  return handle;
}

export function cleanupE2eDataDirectory(handle) {
  if (ownedDirectories.has(handle) && hasRunMarker(handle.path, handle.runId)) {
    rmSync(handle.path, { force: true, recursive: true });
  }
}
