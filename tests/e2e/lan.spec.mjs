import { test, expect } from "@playwright/test";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { BlockList } from "node:net";
import { createBridge, createCertificate, probeBackend } from "../../scripts/lan.mjs";
import { cleanupE2eDataDirectory, resolveE2eDataDirectory } from "./data-directory.mjs";

test("opens the workspace over authenticated HTTPS and persists a synthetic resume", async ({ browser }) => {
  test.skip(process.platform !== "win32", "The LAN certificate uses PowerShell on Windows.");
  // Load after the fixture build. Never use the user's database or bind a physical adapter.
  const { startServer } = await import("../../dist/service/apps/service/src/server.js");
  const directory = resolveE2eDataDirectory({});
  const host = "127.0.0.1";
  const allowed = new BlockList();
  allowed.addAddress(host);
  const password = randomBytes(16).toString("base64url");
  let service, bridge, page;
  try {
    service = await startServer({
      dataDir: directory.path, port: 0, discoverAgents: async () => ({ agents: [] })
    });
    const target = await probeBackend(new URL(service.origin).port);
    bridge = createBridge({ ...target, host, allowed, tls: createCertificate(host), password });
    bridge.listen(0, host);
    await once(bridge, "listening");
    const origin = "https://" + host + ":" + bridge.address().port;
    page = await browser.newPage({
      ignoreHTTPSErrors: true,
      httpCredentials: { username: "ia", password, origin }
    });
    await page.goto(origin + "/#/resumes");
    await expect(page.getByRole("tab", { name: "简历" })).toBeVisible();
    const status = await page.evaluate(async () => {
      const response = await fetch("/api/resumes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Synthetic LAN", markdown: "# LAN demo", requestId: "lan-demo" })
      });
      return response.status;
    });
    expect(status).toBe(201);
    await page.reload();
    await expect(page.getByText("Synthetic LAN", { exact: true }).first()).toBeVisible();
  } finally {
    await page?.close();
    bridge?.close();
    await service?.close();
    cleanupE2eDataDirectory(directory);
  }
});
