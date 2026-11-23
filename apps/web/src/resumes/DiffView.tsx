import { useState } from "react";

import {
  buildLineDiff,
  groupDiffSections,
  type DiffRow
} from "./diff.js";

interface DiffViewProps {
  before: string;
  after: string;
  beforeLabel: string;
  afterLabel: string;
}

function lineLabel(row: DiffRow): string {
  const before = row.beforeLine === null ? "" : String(row.beforeLine);
  const after = row.afterLine === null ? "" : String(row.afterLine);
  return `${before.padStart(4, " ")} ${after.padStart(4, " ")}`;
}

export function DiffView({
  before,
  after,
  beforeLabel,
  afterLabel
}: DiffViewProps) {
  const sections = groupDiffSections(buildLineDiff(before, after), 8);
  const [expanded, setExpanded] = useState<Set<string>>(
    () =>
      new Set(
        sections
          .filter((section) => section.defaultExpanded)
          .map((section) => section.id)
      )
  );

  if (before === after) {
    return <p className="empty-note">两个版本内容相同。</p>;
  }

  return (
    <section className="diff-panel" aria-labelledby="diff-heading">
      <div className="panel-heading panel-heading--compact">
        <div>
          <p className="section-kicker">逐行对照</p>
          <h3 id="diff-heading">
            {beforeLabel} → {afterLabel}
          </h3>
        </div>
        <div className="diff-legend" aria-label="差异图例">
          <span className="diff-legend__delete">删除</span>
          <span className="diff-legend__insert">新增</span>
        </div>
      </div>

      <div className="diff-sections">
        {sections.map((section) => {
          const isExpanded = expanded.has(section.id);
          const rows = isExpanded ? section.rows : section.previewRows;

          return (
            <div className={`diff-section diff-section--${section.kind}`} key={section.id}>
              {rows.map((row, rowIndex) => (
                <div className={`diff-line diff-line--${row.kind}`} key={`${section.id}-${rowIndex}`}>
                  <span className="diff-gutter" aria-hidden="true">
                    {lineLabel(row)}
                  </span>
                  <span className="diff-sign" aria-hidden="true">
                    {row.kind === "delete" ? "−" : row.kind === "insert" ? "+" : " "}
                  </span>
                  <code>{row.text || " "}</code>
                </div>
              ))}
              {section.hiddenRowCount > 0 ? (
                <button
                  className="diff-expand"
                  type="button"
                  aria-expanded={isExpanded}
                  onClick={() => {
                    setExpanded((current) => {
                      const next = new Set(current);
                      if (next.has(section.id)) {
                        next.delete(section.id);
                      } else {
                        next.add(section.id);
                      }
                      return next;
                    });
                  }}
                >
                  {isExpanded
                    ? "收起大段改动"
                    : `展开剩余 ${section.hiddenRowCount} 行改动`}
                </button>
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}
