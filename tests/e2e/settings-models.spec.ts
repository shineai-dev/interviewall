import { createServer } from "node:http";

import { expect, test } from "@playwright/test";

test("discovers API models and uses them in the new interview form", async ({
  page,
  request
}) => {
  const upstream = createServer((request, response) => {
    if (request.url === "/v1/models") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          data: [{ id: "ui-discovered-model" }]
        })
      );
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) =>
    upstream.listen(0, "127.0.0.1", resolve)
  );
  const address = upstream.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected the API fixture to expose a port");
  }

  try {
    await page.goto("/#/settings");
    await expect(
      page.getByRole("heading", { name: "连接设置", exact: true })
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "转写与朗读", exact: true })
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "语音转写", exact: true })
    ).toHaveCount(0);
    await expect(page.getByLabel("转写后端")).toHaveCount(0);
    await expect(page.getByLabel("语言")).toHaveCount(0);
    await expect(page.getByLabel("超时毫秒")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "查看面试", exact: true })
    ).toHaveCount(0);

    await page.getByRole("button", { name: "新建连接", exact: true }).click();
    await page.getByLabel("连接名称").fill("UI 自动发现");
    await page.getByLabel("连接标识").fill("ui-auto-discovery");
    await page
      .getByLabel("接口地址")
      .fill(`http://127.0.0.1:${address.port}/v1`);
    await page.getByLabel("API 密钥").fill("sk-ui-auto-discovery");
    await expect(page.getByLabel("模型")).toHaveValue(
      "ui-discovered-model"
    );
    const beforeSave = await request.get("/api/settings");
    expect(
      ((await beforeSave.json()) as {
        connections: Array<{ id: string }>;
      }).connections
    ).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "ui-auto-discovery" })
      ])
    );
    await page.getByRole("button", { name: "保存连接", exact: true }).click();

    await expect(
      page.getByText("连接已保存。已自动发现 1 个可用模型。", {
        exact: true
      })
    ).toBeVisible();
    await expect(page.getByLabel("模型")).toHaveValue(
      "ui-discovered-model"
    );

    const acp = await request.put(
      "/api/settings/connections/ui-native-default",
      {
        data: {
          defaultModel: "auto",
          kind: "dsh",
          models: ["auto", "ui-native-model"],
          name: "UI 原生默认"
        }
      }
    );
    expect(acp.status()).toBe(200);
    await page.route("**/api/settings/provider-probe", async (route) => {
      const body = route.request().postDataJSON() as { kind?: string };
      if (body.kind !== "dsh") {
        await route.continue();
        return;
      }
      await route.fulfill({
        body: JSON.stringify({
          message: "已发现 2 个可用模型",
          models: [
            { id: "ui-native-model", label: "UI Native Model" },
            { id: "ui-native-backup", label: "UI Native Backup" }
          ],
          valid: true
        }),
        contentType: "application/json",
        status: 200
      });
    });
    await page.getByRole("button", { name: "新建连接", exact: true }).click();
    await page.getByLabel("连接类型").selectOption("dsh");
    await expect(
      page.getByLabel("模型").locator("option", {
        hasText: "UI Native Model"
      })
    ).toHaveCount(1);
    await expect(
      page.getByLabel("模型").locator("option", {
        hasText: "跟随 ACP 当前默认"
      })
    ).toHaveCount(1);
    await expect(page.getByLabel("模型")).not.toHaveAttribute("type", "text");

    const resume = await request.post("/api/resumes", {
      data: {
        markdown:
          "# UI model option resume\n\n- Model discovery\n- Interview routing",
        name: "UI model option resume",
        requestId: "ui-model-option-resume"
      }
    });
    expect(resume.status()).toBe(201);
    await page.goto("/#/resumes");
    await page.getByRole("button", { name: "开始模拟" }).click();
    const modelOptions = page.getByLabel("面试模型").locator("option");
    await expect(modelOptions).toContainText([
      "UI 自动发现 · ui-discovered-model"
    ]);
    await expect(modelOptions).not.toContainText(["auto"]);
  } finally {
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test("ignores a stale pre-save probe after the API key changes", async ({
  page,
  request
}) => {
  let releaseStale: (() => void) | undefined;
  const staleStarted = new Promise<void>((resolve) => {
    void page.route("**/api/settings/provider-probe", async (route) => {
      const body = route.request().postDataJSON() as { apiKey?: string };
      if (body.apiKey !== "sk-stale-probe") {
        await route.fulfill({
          body: JSON.stringify({
            message: "已发现 1 个可用模型",
            models: [{ id: "fresh-probe-model" }],
            valid: true
          }),
          contentType: "application/json",
          status: 200
        });
        return;
      }
      resolve();
      await new Promise<void>((release) => {
        releaseStale = release;
      });
      try {
        await route.fulfill({
          body: JSON.stringify({
            message: "已发现 1 个可用模型",
            models: [{ id: "stale-probe-model" }],
            valid: true
          }),
          contentType: "application/json",
          status: 200
        });
      } catch {
        // The form aborts the superseded request before it can update state.
      }
    });
  });

  await page.goto("/#/settings");
  await page.getByRole("button", { name: "新建连接", exact: true }).click();
  await page.getByLabel("连接名称").fill("Stale probe");
  await page.getByLabel("连接标识").fill("ui-stale-probe");
  await page
    .getByLabel("接口地址")
    .fill("https://provider.example/v1");
  await page.getByLabel("API 密钥").fill("sk-stale-probe");
  await staleStarted;
  await page.getByLabel("API 密钥").fill("sk-fresh-probe");
  await expect(page.getByLabel("模型")).toHaveValue("fresh-probe-model");
  releaseStale?.();
  await page.waitForTimeout(300);
  await expect(page.getByLabel("模型")).toHaveValue("fresh-probe-model");

  const persisted = await request.get("/api/settings");
  expect(
    ((await persisted.json()) as {
      connections: Array<{ id: string }>;
    }).connections.some((connection) => connection.id === "ui-stale-probe")
  ).toBe(false);
});
