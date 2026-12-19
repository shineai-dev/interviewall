import { describe, expect, it } from "vitest";

import type { CallDiagnostic } from "../packages/contracts/src/index.js";
import {
  filterDiagnostics,
  newestFirst,
  paginateDiagnostics,
  voiceFallbackChain
} from "../apps/web/src/diagnostics/diagnostics-state.js";

function entry(
  overrides: Partial<CallDiagnostic> & Pick<CallDiagnostic, "id">
): CallDiagnostic {
  return {
    attempt: 1,
    category: "model",
    connectionId: "connection",
    connectionName: "连接",
    durationMs: 100,
    errorCode: "",
    httpStatus: 200,
    inputTokens: null,
    message: "",
    model: "model",
    outputTokens: null,
    provider: "provider",
    purpose: "question",
    requestId: `request-${overrides.id}`,
    sessionId: "session",
    startedAt: overrides.id,
    status: "success",
    ...overrides
  };
}

describe("diagnostics state", () => {
  it("sorts newest first without mutating the input", () => {
    const input = [entry({ id: 1 }), entry({ id: 3 }), entry({ id: 2 })];
    expect(newestFirst(input).map((item) => item.id)).toEqual([3, 2, 1]);
    expect(input.map((item) => item.id)).toEqual([1, 3, 2]);
  });

  it("filters category, status, and normalized text fields", () => {
    const input = [
      entry({
        id: 3,
        category: "tts",
        connectionName: "本机朗读",
        errorCode: "RATE_LIMITED",
        status: "failed"
      }),
      entry({ id: 2, category: "tts", connectionName: "本机朗读" }),
      entry({ id: 1, connectionName: "Codex 默认" })
    ];

    expect(
      filterDiagnostics(input, {
        category: "tts",
        query: "  rate_limited ",
        status: "failed"
      }).map((item) => item.id)
    ).toEqual([3]);
    expect(
      filterDiagnostics(input, {
        category: "all",
        query: "codex",
        status: "all"
      }).map((item) => item.id)
    ).toEqual([1]);
  });

  it("links voice attempts by request id in ascending attempt order", () => {
    const selected = entry({
      id: 4,
      attempt: 2,
      category: "tts",
      requestId: "voice-1"
    });
    const input = [
      entry({
        id: 5,
        attempt: 1,
        category: "tts",
        requestId: "voice-2"
      }),
      selected,
      entry({
        id: 3,
        attempt: 1,
        category: "tts",
        requestId: "voice-1"
      }),
      entry({
        id: 6,
        attempt: 1,
        category: "model",
        requestId: "voice-1"
      })
    ];

    expect(voiceFallbackChain(selected, input).map((item) => item.id)).toEqual([
      3, 4
    ]);
  });

  it("clamps the current page and reports the page count", () => {
    const input = Array.from({ length: 23 }, (_, index) =>
      entry({ id: index + 1 })
    );
    expect(paginateDiagnostics(input, 2, 20)).toEqual({
      items: input.slice(20),
      page: 2,
      pageCount: 2
    });
    expect(paginateDiagnostics(input, 9, 20)).toEqual({
      items: input.slice(20),
      page: 2,
      pageCount: 2
    });
    expect(paginateDiagnostics([], 3, 20)).toEqual({
      items: [],
      page: 1,
      pageCount: 1
    });
  });
});
