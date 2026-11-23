import type {
  ResumeDetail,
  ResumeSummary
} from "../../../../packages/contracts/src/index.js";

import { selectVersionPair } from "./diff.js";

function summaryOf(detail: ResumeDetail): ResumeSummary {
  const { versions: _versions, ...summary } = detail;
  return summary;
}

function archivedRank(summary: ResumeSummary): number {
  return summary.archivedAt === null ? 0 : 1;
}

function isNewerSummary(
  candidate: ResumeSummary,
  current: ResumeSummary
): boolean {
  if (candidate.latestVersionNumber !== current.latestVersionNumber) {
    return candidate.latestVersionNumber > current.latestVersionNumber;
  }
  if (archivedRank(candidate) !== archivedRank(current)) {
    return archivedRank(candidate) > archivedRank(current);
  }
  return candidate.updatedAt >= current.updatedAt;
}

export function mergeDetailSummary(
  resumes: ResumeSummary[],
  detail: ResumeDetail
): ResumeSummary[] {
  const summary = summaryOf(detail);
  const existing = resumes.find((resume) => resume.id === summary.id);
  if (!existing) {
    return [summary, ...resumes];
  }
  if (!isNewerSummary(summary, existing)) {
    return resumes;
  }
  return resumes.map((resume) =>
    resume.id === summary.id ? summary : resume
  );
}

export interface SaveRefreshInput {
  requestedResumeId: string;
  activeResumeId: string | null;
  capturedDetailRevision: number;
  activeDetailRevision: number;
  submittedMarkdown: string;
  currentDraft: string;
  capturedBeforeVersionId: string;
  capturedAfterVersionId: string;
  activeBeforeVersionId: string;
  activeAfterVersionId: string;
  savedVersionId: string;
  latest: ResumeDetail;
}

export type SaveRefreshDecision =
  | { acceptDetail: false }
  | {
      acceptDetail: true;
      preserveDraft: boolean;
      preserveComparison: boolean;
      baseVersionId: string;
      beforeId: string;
      afterId: string;
      hasNewerVersion: boolean;
    };

export function reconcileSaveRefresh(
  input: SaveRefreshInput
): SaveRefreshDecision {
  if (
    input.requestedResumeId !== input.activeResumeId ||
    input.capturedDetailRevision !== input.activeDetailRevision ||
    !input.latest.versions.some(
      (version) => version.id === input.savedVersionId
    )
  ) {
    return { acceptDetail: false };
  }

  const pair = selectVersionPair(input.latest.versions, input.savedVersionId);
  return {
    acceptDetail: true,
    preserveDraft: input.currentDraft !== input.submittedMarkdown,
    preserveComparison:
      input.activeBeforeVersionId !== input.capturedBeforeVersionId ||
      input.activeAfterVersionId !== input.capturedAfterVersionId,
    baseVersionId: input.savedVersionId,
    beforeId: pair.beforeId,
    afterId: pair.afterId,
    hasNewerVersion: input.latest.latestVersionId !== input.savedVersionId
  };
}

export function reconcileConflictRecovery(latest: ResumeDetail): {
  baseVersionId: string;
  beforeId: string;
  afterId: string;
} {
  const pair = selectVersionPair(latest.versions, latest.latestVersionId);
  return {
    baseVersionId: latest.latestVersionId,
    beforeId: pair.beforeId,
    afterId: pair.afterId
  };
}
