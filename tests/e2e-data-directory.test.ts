import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  cleanupE2eDataDirectory,
  resolveE2eDataDirectory
} from "./e2e/data-directory.mjs";

describe("E2E data directory ownership", () => {
  it("does not remove a caller-supplied directory", () => {
    const suppliedDirectory = mkdtempSync(
      join(tmpdir(), "interviewall-e2e-supplied-")
    );
    const sentinel = join(suppliedDirectory, "keep.txt");
    writeFileSync(sentinel, "keep");

    const handle = resolveE2eDataDirectory({
      INTERVIEWALL_E2E_DATA_DIR: suppliedDirectory
    });
    expect(handle).toEqual({
      owned: false,
      path: suppliedDirectory
    });

    cleanupE2eDataDirectory(handle);

    expect(existsSync(sentinel)).toBe(true);
  });

  it("removes only a directory created by the current process", () => {
    const handle = resolveE2eDataDirectory({});
    expect(handle.owned).toBe(true);
    expect(existsSync(handle.path)).toBe(true);

    cleanupE2eDataDirectory(handle);

    expect(existsSync(handle.path)).toBe(false);
  });
});
