export type DiffRowKind = "equal" | "delete" | "insert";

export interface DiffRow {
  kind: DiffRowKind;
  text: string;
  beforeLine: number | null;
  afterLine: number | null;
}

export interface DiffSection {
  id: string;
  kind: "equal" | "change";
  rows: DiffRow[];
  previewRows: DiffRow[];
  hiddenRowCount: number;
  defaultExpanded: boolean;
}

interface VersionChoice {
  id: string;
  versionNumber: number;
}

export function selectVersionPair(
  versions: VersionChoice[],
  preferredAfterId?: string
): { beforeId: string; afterId: string } {
  if (versions.length === 0) {
    return { beforeId: "", afterId: "" };
  }

  const preferredIndex = preferredAfterId
    ? versions.findIndex((version) => version.id === preferredAfterId)
    : -1;
  const afterIndex = preferredIndex >= 0 ? preferredIndex : versions.length - 1;
  const beforeIndex = afterIndex > 0 ? afterIndex - 1 : 0;
  return {
    beforeId: versions[beforeIndex]!.id,
    afterId: versions[afterIndex]!.id
  };
}

function splitLines(text: string): string[] {
  return text === "" ? [] : text.replace(/\r\n?/g, "\n").split("\n");
}

function buildMiddleRows(
  before: string[],
  after: string[],
  beforeOffset: number,
  afterOffset: number
): DiffRow[] {
  const beforeCount = before.length;
  const afterCount = after.length;
  if (beforeCount * afterCount > 250_000) {
    return [
      ...before.map((text, index) => ({
        kind: "delete" as const,
        text,
        beforeLine: beforeOffset + index + 1,
        afterLine: null
      })),
      ...after.map((text, index) => ({
        kind: "insert" as const,
        text,
        beforeLine: null,
        afterLine: afterOffset + index + 1
      }))
    ];
  }

  const lengths = Array.from(
    { length: beforeCount + 1 },
    () => new Uint32Array(afterCount + 1)
  );
  for (let beforeIndex = beforeCount - 1; beforeIndex >= 0; beforeIndex -= 1) {
    for (let afterIndex = afterCount - 1; afterIndex >= 0; afterIndex -= 1) {
      lengths[beforeIndex]![afterIndex] =
        before[beforeIndex] === after[afterIndex]
          ? lengths[beforeIndex + 1]![afterIndex + 1]! + 1
          : Math.max(
              lengths[beforeIndex + 1]![afterIndex]!,
              lengths[beforeIndex]![afterIndex + 1]!
            );
    }
  }

  const rows: DiffRow[] = [];
  let beforeIndex = 0;
  let afterIndex = 0;
  while (beforeIndex < beforeCount && afterIndex < afterCount) {
    if (before[beforeIndex] === after[afterIndex]) {
      rows.push({
        kind: "equal",
        text: before[beforeIndex]!,
        beforeLine: beforeOffset + beforeIndex + 1,
        afterLine: afterOffset + afterIndex + 1
      });
      beforeIndex += 1;
      afterIndex += 1;
      continue;
    }

    if (
      lengths[beforeIndex + 1]![afterIndex]! >=
      lengths[beforeIndex]![afterIndex + 1]!
    ) {
      rows.push({
        kind: "delete",
        text: before[beforeIndex]!,
        beforeLine: beforeOffset + beforeIndex + 1,
        afterLine: null
      });
      beforeIndex += 1;
    } else {
      rows.push({
        kind: "insert",
        text: after[afterIndex]!,
        beforeLine: null,
        afterLine: afterOffset + afterIndex + 1
      });
      afterIndex += 1;
    }
  }

  while (beforeIndex < beforeCount) {
    rows.push({
      kind: "delete",
      text: before[beforeIndex]!,
      beforeLine: beforeOffset + beforeIndex + 1,
      afterLine: null
    });
    beforeIndex += 1;
  }
  while (afterIndex < afterCount) {
    rows.push({
      kind: "insert",
      text: after[afterIndex]!,
      beforeLine: null,
      afterLine: afterOffset + afterIndex + 1
    });
    afterIndex += 1;
  }
  return rows;
}

export function buildLineDiff(beforeText: string, afterText: string): DiffRow[] {
  const before = splitLines(beforeText);
  const after = splitLines(afterText);
  let prefixLength = 0;
  while (
    prefixLength < before.length &&
    prefixLength < after.length &&
    before[prefixLength] === after[prefixLength]
  ) {
    prefixLength += 1;
  }

  let suffixLength = 0;
  while (
    suffixLength < before.length - prefixLength &&
    suffixLength < after.length - prefixLength &&
    before[before.length - 1 - suffixLength] ===
      after[after.length - 1 - suffixLength]
  ) {
    suffixLength += 1;
  }

  const prefixRows: DiffRow[] = before
    .slice(0, prefixLength)
    .map((text, index) => ({
      kind: "equal",
      text,
      beforeLine: index + 1,
      afterLine: index + 1
    }));
  const middleRows = buildMiddleRows(
    before.slice(prefixLength, before.length - suffixLength),
    after.slice(prefixLength, after.length - suffixLength),
    prefixLength,
    prefixLength
  );
  const suffixRows: DiffRow[] = before
    .slice(before.length - suffixLength)
    .map((text, index) => ({
      kind: "equal",
      text,
      beforeLine: before.length - suffixLength + index + 1,
      afterLine: after.length - suffixLength + index + 1
    }));

  return [...prefixRows, ...middleRows, ...suffixRows];
}

function readablePreview(rows: DiffRow[], maxVisibleRows: number): DiffRow[] {
  if (rows.length <= maxVisibleRows) {
    return rows;
  }

  const leadingCount = Math.max(1, Math.floor(maxVisibleRows / 2));
  const trailingCount = maxVisibleRows - leadingCount;
  return [
    ...rows.slice(0, leadingCount),
    ...rows.slice(rows.length - trailingCount)
  ];
}

export function groupDiffSections(
  rows: DiffRow[],
  maxVisibleRows = 8
): DiffSection[] {
  const sections: DiffSection[] = [];
  let index = 0;

  while (index < rows.length) {
    const kind = rows[index]!.kind === "equal" ? "equal" : "change";
    const groupedRows: DiffRow[] = [];
    while (
      index < rows.length &&
      (rows[index]!.kind === "equal" ? "equal" : "change") === kind
    ) {
      groupedRows.push(rows[index]!);
      index += 1;
    }

    const hiddenRowCount =
      kind === "change"
        ? Math.max(0, groupedRows.length - maxVisibleRows)
        : 0;
    sections.push({
      id: `diff-section-${sections.length}`,
      kind,
      rows: groupedRows,
      previewRows:
        hiddenRowCount > 0
          ? readablePreview(groupedRows, maxVisibleRows)
          : groupedRows,
      hiddenRowCount,
      defaultExpanded: hiddenRowCount === 0
    });
  }

  return sections;
}
