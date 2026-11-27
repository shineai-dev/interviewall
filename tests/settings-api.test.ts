import { afterEach, describe, expect, it, vi } from "vitest";

import {
  checkConnection,
  discoverConnectionModels,
  probeProviderConnection
} from "../apps/web/src/settings/api.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("settings model API", () => {
  it("requests catalog-only discovery for a saved connection", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          message: "已发现 1 个可用模型",
          models: [{ id: "fixture-model" }],
          valid: true
        }),
        {
          headers: { "Content-Type": "application/json" },
          status: 200
        }
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(discoverConnectionModels("connection one")).resolves.toEqual({
      message: "已发现 1 个可用模型",
      models: [{ id: "fixture-model" }],
      valid: true
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/settings/connections/connection%20one/check",
      expect.objectContaining({
        body: JSON.stringify({ model: "" }),
        method: "POST"
      })
    );
  });

  it("sends an explicitly pinned model unchanged for connection checks", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          message: "连接可用",
          models: [{ id: "fixture-model" }],
          valid: true
        }),
        {
          headers: { "Content-Type": "application/json" },
          status: 200
        }
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    await checkConnection("connection one", "pinned-model");

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/settings/connections/connection%20one/check",
      expect.objectContaining({
        body: JSON.stringify({ model: "pinned-model" }),
        method: "POST"
      })
    );
  });

  it("probes unsaved provider fields with the current abort signal", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          message: "已发现 1 个可用模型",
          models: [{ id: "draft-model" }],
          valid: true
        }),
        {
          headers: { "Content-Type": "application/json" },
          status: 200
        }
      )
    );
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();

    await probeProviderConnection(
      {
        apiKey: "draft-key",
        endpoint: "https://provider.example/v1",
        kind: "api"
      },
      controller.signal
    );

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/settings/provider-probe",
      expect.objectContaining({
        body: JSON.stringify({
          apiKey: "draft-key",
          endpoint: "https://provider.example/v1",
          kind: "api"
        }),
        method: "POST",
        signal: controller.signal
      })
    );
  });
});
