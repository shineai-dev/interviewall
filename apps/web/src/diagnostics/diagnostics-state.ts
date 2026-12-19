import type { CallDiagnostic } from "../../../../packages/contracts/src/index.js";

export type DiagnosticCategoryFilter = "all" | CallDiagnostic["category"];
export type DiagnosticStatusFilter = "all" | CallDiagnostic["status"];

export interface DiagnosticsFilter {
  category: DiagnosticCategoryFilter;
  status: DiagnosticStatusFilter;
  query: string;
}

const SEARCH_FIELDS: ReadonlyArray<keyof CallDiagnostic> = [
  "purpose",
  "provider",
  "connectionId",
  "connectionName",
  "model",
  "sessionId",
  "requestId",
  "errorCode",
  "message"
];

export function newestFirst(
  entries: readonly CallDiagnostic[]
): CallDiagnostic[] {
  return [...entries].sort(
    (left, right) => right.startedAt - left.startedAt || right.id - left.id
  );
}

export function filterDiagnostics(
  entries: readonly CallDiagnostic[],
  filter: DiagnosticsFilter
): CallDiagnostic[] {
  const query = filter.query.trim().toLocaleLowerCase("zh-CN");
  return entries.filter((entry) => {
    if (filter.category !== "all" && entry.category !== filter.category) {
      return false;
    }
    if (filter.status !== "all" && entry.status !== filter.status) {
      return false;
    }
    if (query === "") {
      return true;
    }
    const searchable = [
      ...SEARCH_FIELDS.map((field) => String(entry[field])),
      entry.status,
      String(entry.attempt),
      entry.httpStatus === null ? "" : String(entry.httpStatus)
    ]
      .join("\n")
      .toLocaleLowerCase("zh-CN");
    return searchable.includes(query);
  });
}

export function voiceFallbackChain(
  selected: CallDiagnostic,
  entries: readonly CallDiagnostic[]
): CallDiagnostic[] {
  if (
    selected.requestId === "" ||
    (selected.category !== "asr" && selected.category !== "tts")
  ) {
    return [];
  }
  const candidates = entries.some((entry) => entry.id === selected.id)
    ? entries
    : [...entries, selected];
  return candidates
    .filter(
      (entry) =>
        entry.category === selected.category &&
        entry.requestId === selected.requestId
    )
    .sort(
      (left, right) =>
        left.attempt - right.attempt ||
        left.startedAt - right.startedAt ||
        left.id - right.id
    );
}

export function paginateDiagnostics(
  entries: readonly CallDiagnostic[],
  requestedPage: number,
  pageSize: number
): {
  items: CallDiagnostic[];
  page: number;
  pageCount: number;
} {
  const pageCount = Math.max(1, Math.ceil(entries.length / pageSize));
  const page = Math.min(Math.max(1, Math.trunc(requestedPage)), pageCount);
  const start = (page - 1) * pageSize;
  return {
    items: entries.slice(start, start + pageSize),
    page,
    pageCount
  };
}
