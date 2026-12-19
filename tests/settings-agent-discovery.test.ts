import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AgentDiscovery,
  createAgentDraft,
  fetchDiscoveredAgents
} from "../apps/web/src/settings/AgentDiscovery.js";
import { SettingsPage } from "../apps/web/src/settings/SettingsPage.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("settings agent discovery", () => {
  it("requests local agents with the current abort signal", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          agents: [
            {
              available: true,
              displayName: "DeepSeek Harness",
              kind: "dsh"
            },
            {
              available: false,
              displayName: "Codex\nCLI",
              kind: "codex"
            },
            {
              available: true,
              displayName: "",
              kind: "codebuddy"
            },
            {
              available: true,
              displayName: "Unsupported",
              kind: "unknown"
            }
          ]
        }),
        {
          headers: { "Content-Type": "application/json" },
          status: 200
        }
      )
    );
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();

    await expect(fetchDiscoveredAgents(controller.signal)).resolves.toEqual([
      {
        available: true,
        displayName: "DeepSeek Harness",
        kind: "dsh"
      },
      {
        available: false,
        displayName: "Codex CLI",
        kind: "codex"
      },
      {
        available: true,
        displayName: "CodeBuddy",
        kind: "codebuddy"
      }
    ]);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/settings/agents",
      expect.objectContaining({ signal: controller.signal })
    );
  });

  it("rejects a failed discovery response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 503 }))
    );

    await expect(fetchDiscoveredAgents()).rejects.toThrow(
      "无法读取本机 Agent"
    );
  });

  it("creates an unsaved draft with a fresh ID without mutating saved connections", () => {
    const savedConnections = [{ id: "codex" }, { id: "codex-2" }];
    const before = structuredClone(savedConnections);

    const draft = createAgentDraft(
      {
        available: true,
        displayName: "Codex",
        kind: "codex"
      },
      savedConnections
    );

    expect(draft).toEqual({
      apiKey: "",
      defaultModel: "auto",
      endpoint: "",
      id: "codex-3",
      kind: "codex",
      name: "Codex"
    });
    expect(savedConnections).toEqual(before);
  });

  it("renders automatic discovery controls on the settings page", () => {
    const markup = renderToStaticMarkup(createElement(SettingsPage, {}));

    expect(markup).toContain("本机 Agent");
    expect(markup).toContain("重新扫描");
    expect(markup).toContain("正在扫描本机 Agent");
  });

  it("renders the discovery panel independently", () => {
    const markup = renderToStaticMarkup(
      createElement(AgentDiscovery, {
        onSelect: () => undefined
      })
    );

    expect(markup).toContain("重新扫描");
  });
});
