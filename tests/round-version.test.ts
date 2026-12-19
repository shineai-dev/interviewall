import { describe, expect, it } from "vitest";

import type { RoundDetail } from "../packages/contracts/src/index.js";
import { roundVersionNoticeText } from "../apps/web/src/rounds/RoundScreen.js";

type VersionRound = Pick<
  RoundDetail,
  "formalNumber" | "roundKind" | "versionNotice"
>;

function round(
  roundKind: RoundDetail["roundKind"],
  formalNumber: number,
  updated = true
): VersionRound {
  return {
    formalNumber,
    roundKind,
    versionNotice: {
      currentVersionId: "version_current",
      currentVersionNumber: 3,
      previousVersionId: "version_previous",
      previousVersionNumber: 1,
      updated
    }
  };
}

describe("round version notices", () => {
  it("compares the first formal round with the version at interview creation", () => {
    const text = roundVersionNoticeText(round("formal", 1));
    expect(text).toBe("本轮使用简历 v3，创建时为 v1。");
    expect(text).not.toContain("上一轮");
  });

  it("keeps retest comparisons against the parent round", () => {
    expect(roundVersionNoticeText(round("retest", 1))).toBe(
      "本轮使用简历 v3，父轮为 v1。"
    );
  });

  it("keeps later formal rounds compared with the previous formal round", () => {
    expect(roundVersionNoticeText(round("formal", 2))).toBe(
      "本轮使用简历 v3，上一轮为 v1。"
    );
  });

  it("is hidden when the round uses the comparison version unchanged", () => {
    expect(roundVersionNoticeText(round("formal", 1, false))).toBeNull();
    expect(roundVersionNoticeText(round("retest", 1, false))).toBeNull();
  });
});
