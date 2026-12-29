import { createServer, type RequestListener } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DpapiCredentialVault,
  MemoryCredentialVault,
  openProviderSettings,
  ProviderGateway
} from "../apps/service/src/providers.js";

const mocks = vi.hoisted(() => ({
  readCredentialFile: vi.fn(),
  renameSync: vi.fn(),
  spawn: vi.fn(),
  stageSettings: vi.fn()
}));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    renameSync(...args: Parameters<typeof fs.renameSync>) {
      return mocks.renameSync.getMockImplementation()
        ? mocks.renameSync(...args)
        : fs.renameSync(...args);
    }
  };
});

vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn: mocks.spawn
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    readFile: (path: string, options: Parameters<typeof fs.readFile>[1]) =>
      path.endsWith(".dpapi")
        ? mocks.readCredentialFile(path, options)
        : fs.readFile(path, options),
    async writeFile(...args: Parameters<typeof fs.writeFile>) {
      await fs.writeFile(...args);
      if (String(args[0]).includes("settings.json.") && String(args[0]).endsWith(".tmp")) {
        await mocks.stageSettings(String(args[1]));
      }
    }
  };
});

const workspaces: string[] = [];
const api = {
  defaultModel: "fixture-api",
  endpoint: "http://127.0.0.1:1/v1",
  kind: "api",
  name: "Fixture API"
} as const;
const local = {
  defaultModel: "fixture-codex",
  kind: "codex",
  name: "Fixture Agent"
} as const;

async function createWorkspace(): Promise<string> {
  const dataDir = await mkdtemp(join(tmpdir(), "interviewall-provider-race-"));
  workspaces.push(dataDir);
  return dataDir;
}

function gate<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function controlDeadline(milliseconds: number): Promise<() => void> {
  const trigger = gate<() => void>();
  const realSetTimeout = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, timeout, ...args) => {
    if (timeout === milliseconds) {
      trigger.resolve(() => callback(...args));
    }
    return realSetTimeout(callback, timeout, ...args);
  });
  return trigger.promise;
}

async function startProvider(handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected a local HTTP server");
  }
  return {
    endpoint: `http://127.0.0.1:${address.port}/v1`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  for (const dataDir of workspaces.splice(0)) {
    await rm(dataDir, { force: true, recursive: true });
  }
});

describe("provider deadline resources", () => {
  it("does not spawn DPAPI after credential filesystem work outlives completion", async () => {
    const dataDir = await createWorkspace();
    const vault = new MemoryCredentialVault();
    const seed = await openProviderSettings({ dataDir, vault });
    await seed.saveConnection("api", { ...api, apiKey: "fixture-key" });
    const settings = await openProviderSettings({
      dataDir,
      vault: new DpapiCredentialVault(join(dataDir, "credentials"))
    });
    const readStarted = gate();
    const releaseRead = gate();
    mocks.readCredentialFile.mockImplementation(async () => {
      readStarted.resolve();
      await releaseRead.promise;
      return "fixture-ciphertext";
    });
    mocks.spawn.mockImplementation(() => {
      throw new Error("Unexpected DPAPI subprocess");
    });
    const gateway = new ProviderGateway({ dataDir, settings, timeoutMs: 5_000 });
    try {
      const triggerDeadline = controlDeadline(5_000);
      const completed = gateway.complete(
        {
          conversationId: "fixture-conversation",
          messages: [{ content: "Reply with OK", role: "user" }],
          purpose: "plan",
          requestId: "fixture-request",
          route: { connectionId: "api", model: api.defaultModel }
        },
        new AbortController().signal
      );
      const rejected = expect(completed).rejects.toThrow("MODEL_TIMEOUT");
      await readStarted.promise;
      (await triggerDeadline)();
      await rejected;
      releaseRead.resolve();
      await delay(0);
      expect(mocks.spawn).not.toHaveBeenCalled();
      expect(mocks.readCredentialFile).toHaveBeenCalledWith(
        expect.stringMatching(/\.dpapi$/),
        expect.objectContaining({ signal: expect.objectContaining({ aborted: true }) })
      );
    } finally {
      releaseRead.resolve();
      await gateway.close();
    }
  });

  it.each([
    { name: "outer check", timeout: 150_000 },
    { name: "SDK discovery", timeout: 5_000 }
  ])("closes a real model-list request at the $name deadline", async ({ timeout }) => {
    const requested = gate();
    const disconnected = gate();
    const provider = await startProvider((_request, response) => {
      response.once("close", disconnected.resolve);
      requested.resolve();
    });
    const dataDir = await createWorkspace();
    const settings = await openProviderSettings({ dataDir, vault: new MemoryCredentialVault() });
    await settings.saveConnection("api", { ...api, endpoint: provider.endpoint });
    const gateway = new ProviderGateway({ dataDir, settings, timeoutMs: 5_000 });
    try {
      const triggerDeadline = controlDeadline(timeout);
      const checked = gateway.checkConnection("api", api.defaultModel);
      await requested.promise;
      (await triggerDeadline)();
      expect(await checked).toMatchObject({ valid: false });
      expect(await Promise.race([
        disconnected.promise.then(() => "closed"),
        delay(300, "still open")
      ])).toBe("closed");
    } finally {
      await gateway.close();
      await provider.close();
    }
  });

  it.each(["staging the model list", "waiting for the settings lock"] as const)(
    "returns discovered models without a late write when the check times out while %s",
    async (heldAt) => {
      const provider = await startProvider((request, response) => {
        if (request.url === "/v1/models") {
          response.writeHead(200, { "Content-Type": "application/json" });
          response.end(JSON.stringify({ data: [{ id: "discovered" }] }));
        } else {
          response.writeHead(200, { "Content-Type": "text/event-stream" });
          response.end('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
        }
      });
      const dataDir = await createWorkspace();
      const vault = new MemoryCredentialVault();
      const settings = await openProviderSettings({ dataDir, vault });
      await settings.saveConnection("api", { ...api, endpoint: provider.endpoint });
      const gateway = new ProviderGateway({ dataDir, settings, timeoutMs: 5_000 });
      const setModelsStarted = gate();
      const release = gate();
      let otherSave: Promise<unknown> | undefined;
      try {
        if (heldAt === "staging the model list") {
          mocks.stageSettings.mockImplementationOnce(async () => {
            setModelsStarted.resolve();
            await release.promise;
          });
        } else {
          const writeStarted = gate();
          const write = vault.write.bind(vault);
          vi.spyOn(vault, "write").mockImplementationOnce(async (...args) => {
            writeStarted.resolve();
            await release.promise;
            await write(...args);
          });
          otherSave = settings.saveConnection("other", { ...api, apiKey: "fixture-key" });
          await writeStarted.promise;
          const setModels = settings.setModels.bind(settings);
          vi.spyOn(settings, "setModels").mockImplementationOnce((...args) => {
            setModelsStarted.resolve();
            return setModels(...args);
          });
        }

        const triggerDeadline = controlDeadline(150_000);
        const checked = gateway.checkConnection("api", api.defaultModel);
        await setModelsStarted.promise;
        (await triggerDeadline)();
        const atDeadline = await Promise.race([checked, delay(150, "still pending")]);
        release.resolve();
        await otherSave;
        await checked;
        // A following mutation waits for any staged settings write to finish.
        await settings.setDefaultRoute({ connectionId: "api", model: api.defaultModel });
        const persisted = await readFile(join(dataDir, "settings.json"), "utf8");
        expect(JSON.parse(persisted).connections[0].models).toEqual([api.defaultModel]);
        expect(atDeadline).toMatchObject({ valid: false, models: [{ id: "discovered" }] });

        expect(await gateway.checkConnection("api", api.defaultModel)).toMatchObject({
          message: expect.stringContaining(api.defaultModel),
          valid: false,
          models: [{ id: "discovered" }]
        });
        expect((await settings.getPublicSettings()).connections[0]).toMatchObject({
          defaultModel: api.defaultModel,
          models: [api.defaultModel, "discovered"]
        });
      } finally {
        release.resolve();
        await otherSave;
        await gateway.close();
        await provider.close();
      }
    }
  );
});

describe("provider settings serialization", () => {
  it.each(["rotation", "second rotation", "recreation", "abort", "unchanged"] as const)(
    "handles a missing vault result after %s during an in-flight credential read",
    async (change) => {
      const dataDir = await createWorkspace();
      const vault = new MemoryCredentialVault();
      const writer = await openProviderSettings({ dataDir, vault });
      await writer.saveConnection("primary", { ...api, apiKey: "original-key" });
      const [originalReference] = vault.values.keys();
      expect(originalReference).toBeDefined();
      const reader = await openProviderSettings({ dataDir, vault });
      const readStarted = gate<string>();
      const releaseRead = gate();
      const controller = new AbortController();
      const read = vault.read.bind(vault);
      const readSpy = vi.spyOn(vault, "read").mockImplementationOnce(async (reference) => {
        readStarted.resolve(reference);
        await releaseRead.promise;
        return read(reference);
      });
      if (change === "second rotation") {
        readSpy.mockImplementationOnce(async (reference) => {
          await writer.saveConnection("primary", { ...api, apiKey: "newest-key" });
          return read(reference);
        });
      }
      const pending = reader.getApiKey("primary", controller.signal);
      const observed = pending.catch((error: unknown) => error);
      try {
        expect(await readStarted.promise).toBe(originalReference);
        if (change === "recreation") {
          await writer.deleteConnection("primary");
        }
        if (change === "unchanged") {
          await vault.delete(originalReference!);
        } else {
          await writer.saveConnection("primary", { ...api, apiKey: "replacement-key" });
        }
        expect(vault.values.has(originalReference!)).toBe(false);
        if (change === "abort") {
          controller.abort(new Error("credential read cancelled"));
        }
      } finally {
        releaseRead.resolve();
        await observed;
      }
      if (change === "rotation") {
        await expect(pending).resolves.toBe("replacement-key");
        const [replacementReference] = vault.values.keys();
        expect(readSpy.mock.calls).toEqual([
          [originalReference, controller.signal],
          [replacementReference, controller.signal]
        ]);
      } else if (change === "abort") {
        await expect(pending).rejects.toBe(controller.signal.reason);
      } else {
        await expect(pending).resolves.toBeUndefined();
      }
      expect(readSpy).toHaveBeenCalledTimes(
        change === "rotation" || change === "second rotation" ? 2 : 1
      );
    }
  );

  it("keeps the old connection and credential when rotation or deletion cannot publish", async () => {
    const dataDir = await createWorkspace();
    const vault = new MemoryCredentialVault();
    const settings = await openProviderSettings({ dataDir, vault });
    await settings.saveConnection("primary", {
      ...api,
      apiKey: "original-key"
    });
    const originalReferences = [...vault.values.keys()];

    mocks.renameSync.mockImplementationOnce(() => {
      throw new Error("injected settings rename failure");
    });
    await expect(
      settings.saveConnection("primary", {
        ...api,
        apiKey: "rotated-key",
        name: "Rotated Name"
      })
    ).rejects.toThrow("injected settings rename failure");
    expect(await settings.getApiKey("primary")).toBe("original-key");
    expect(
      (await settings.getPublicSettings()).connections.find(
        (connection) => connection.id === "primary"
      )
    ).toMatchObject({ name: api.name });

    mocks.renameSync.mockImplementationOnce(() => {
      throw new Error("injected delete rename failure");
    });
    await expect(settings.deleteConnection("primary")).rejects.toThrow(
      "injected delete rename failure"
    );
    expect(await settings.getApiKey("primary")).toBe("original-key");
    expect(
      (await settings.getPublicSettings()).connections.map(
        (connection) => connection.id
      )
    ).toContain("primary");

    await settings.saveConnection("primary", {
      ...api,
      apiKey: "final-key"
    });
    expect(await settings.getApiKey("primary")).toBe("final-key");
    expect(
      originalReferences.every((reference) => !vault.values.has(reference))
    ).toBe(true);
    await settings.deleteConnection("primary");
    expect(await settings.getPublicSettings()).toMatchObject({
      connections: []
    });
    expect(vault.values.size).toBe(0);
  });

  it("serializes destination validation and a competing create while the vault write is held", async () => {
    const dataDir = await createWorkspace();
    const vault = new MemoryCredentialVault();
    const first = await openProviderSettings({ dataDir, vault });
    const second = await openProviderSettings({ dataDir, vault });
    const entered = gate();
    const releaseWrite = gate();
    const write = vault.write.bind(vault);
    vi.spyOn(vault, "write").mockImplementationOnce(async (...args) => {
      entered.resolve();
      await releaseWrite.promise;
      await write(...args);
    });
    const saving = first.saveConnection("pinned", { ...api, apiKey: "fixture-key" });
    await entered.promise;
    const competing = second.saveConnection("pinned", local);
    const outcome = competing.then(() => "accepted", (error: { code: string }) => error.code);
    try {
      await Promise.race([outcome, delay(100)]);
    } finally {
      releaseWrite.resolve();
    }
    expect((await saving).connections[0]).toMatchObject({ id: "pinned", credentialStored: true });
    expect(await outcome).toBe("PROVIDER_DESTINATION_IMMUTABLE");
    expect(await second.getApiKey("pinned")).toBe("fixture-key");
    expect(await second.getPublicSettings()).toEqual(await first.getPublicSettings());
  });

  it("preserves a concurrent create, update, default and deletion tombstone across settings instances", async () => {
    const dataDir = await createWorkspace();
    const vault = new MemoryCredentialVault();
    const first = await openProviderSettings({ dataDir, vault });
    await first.saveConnection("primary", { ...api, apiKey: "fixture-key", models: ["alternate"] });
    const second = await openProviderSettings({ dataDir, vault });
    const staged = gate();
    const releaseStage = gate();
    mocks.stageSettings.mockImplementationOnce(async () => {
      staged.resolve();
      await releaseStage.promise;
    });
    const route = { connectionId: "primary", model: "alternate" };
    const settingDefault = first.setDefaultRoute(route);
    await staged.promise;
    const concurrent = (async () => {
      await second.saveConnection("retired", local);
      await second.deleteConnection("retired");
      const created = await second.saveConnection("created", local);
      const updated = await second.saveConnection("created", { ...local, name: "Updated" });
      return { created, updated };
    })();
    try {
      await Promise.race([concurrent, delay(100)]);
    } finally {
      releaseStage.resolve();
    }

    expect((await settingDefault).defaultRoute).toEqual(route);
    const { created, updated } = await concurrent;
    expect(created.connections.find(({ id }) => id === "created")?.name).toBe(local.name);
    expect(updated.connections.find(({ id }) => id === "created")?.name).toBe("Updated");
    const reopened = await openProviderSettings({ dataDir, vault });
    expect(await reopened.getPublicSettings()).toEqual(updated);
    expect(updated.defaultRoute).toEqual(route);
    expect(await reopened.getApiKey("primary")).toBe("fixture-key");
    await expect(reopened.saveConnection("retired", api)).rejects.toMatchObject({
      code: "PROVIDER_DESTINATION_IMMUTABLE"
    });
  });
});
