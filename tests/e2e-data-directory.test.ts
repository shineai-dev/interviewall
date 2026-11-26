import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  cleanupE2eDataDirectory,
  resolveE2eDataDirectory
} from "./e2e/data-directory.mjs";

describe("E2E data directory ownership", () => {
  it("rejects an existing caller workspace at fixture startup without touching it", () => {
    const suppliedDirectory = mkdtempSync(
      join(tmpdir(), "interviewall-e2e-supplied-")
    );
    const sentinel = join(suppliedDirectory, "keep.txt");
    writeFileSync(sentinel, "keep");

    try {
      expect(() => resolveE2eDataDirectory({
        INTERVIEWALL_E2E_DATA_DIR: suppliedDirectory
      })).toThrow(/test-owned workspace/);
      expect(readdirSync(suppliedDirectory)).toEqual(["keep.txt"]);
      expect(readFileSync(sentinel, "utf8")).toBe("keep");
    } finally {
      rmSync(suppliedDirectory, { force: true, recursive: true });
    }
  });

  it("removes only a directory created by the current process", () => {
    const handle = resolveE2eDataDirectory({});
    expect(handle.owned).toBe(true);
    expect(existsSync(handle.path)).toBe(true);

    cleanupE2eDataDirectory(handle);

    expect(existsSync(handle.path)).toBe(false);
  });

  it("allows an inherited run to open its own directory and rejects a mismatched path", () => {
    const owner = resolveE2eDataDirectory({});
    const other = resolveE2eDataDirectory({});
    const inheritedEnvironment = {
      INTERVIEWALL_E2E_DATA_DIR: owner.path,
      INTERVIEWALL_E2E_RUN_ID: owner.runId
    };
    try {
      const inherited = resolveE2eDataDirectory(inheritedEnvironment);
      expect(inherited.path).toBe(owner.path);
      expect(inherited.owned).toBe(false);
      cleanupE2eDataDirectory(inherited);
      expect(existsSync(owner.path)).toBe(true);

      expect(() => resolveE2eDataDirectory({
        ...inheritedEnvironment,
        INTERVIEWALL_E2E_DATA_DIR: other.path
      })).toThrow(/test-owned workspace/);
    } finally {
      cleanupE2eDataDirectory(other);
      cleanupE2eDataDirectory(owner);
    }
  });
});
