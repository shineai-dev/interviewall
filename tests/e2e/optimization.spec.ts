import { expect, test } from "@playwright/test";

const baseURL = "http://127.0.0.1:4199";

test("edits a live optimization diff and keeps cancel from saving a version", async ({
  page,
  request
}) => {
  const settings = await request.put(
    `${baseURL}/api/settings/connections/e2e-api`,
    {
      data: {
        apiKey: "sk-e2e-never-display",
        defaultModel: "e2e-model",
        endpoint: "http://127.0.0.1:9/v1",
        kind: "api",
        models: ["e2e-model"],
        name: "验收模型"
      }
    }
  );
  expect(settings.status()).toBe(200);

  const created = await request.post(`${baseURL}/api/resumes`, {
    data: {
      markdown:
        "# 合成候选人\n\n- 负责交易系统可靠性与容量治理\n- 完成合成故障演练",
      name: "优化验收合成简历",
      requestId: "e2e-optimization-resume"
    }
  });
  expect(created.status()).toBe(201);
  const resume = (await created.json()) as {
    id: string;
    versions: Array<{ id: string; versionNumber: number }>;
  };

  await page.goto(`${baseURL}/#/resumes`);
  await page
    .getByRole("button", { name: /优化验收合成简历/ })
    .click();
  await expect(page.getByRole("heading", { name: "优化验收合成简历" })).toBeVisible();

  await page.getByRole("button", { name: "AI 优化", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "AI 简历优化" })
  ).toBeVisible();
  await page.getByRole("button", { name: "开始生成优化草稿" }).click();

  const editor = page.getByLabel("优化后的简历 Markdown");
  await expect(editor).toBeVisible();
  await expect(editor).toHaveValue(/主导容量治理/);
  await expect(page.locator(".diff-line--insert")).not.toHaveCount(0);
  await expect(page.locator(".optimization-meta .badge").first()).toHaveText(
    "基线 v1"
  );

  const generated = await editor.inputValue();
  await editor.fill(`${generated}\n- 用户补充：负责季度容量评审。`);
  await expect(
    page.locator(".diff-line--insert", { hasText: "用户补充" })
  ).toHaveCount(1);
  await editor.blur();
  await expect(page.getByText("草稿已自动保存。")).toBeVisible();

  const optimizationEditor = page.locator(".optimization-editor");
  await optimizationEditor
    .getByRole("button", { name: "保存为新版本" })
    .click();
  await expect(
    optimizationEditor.getByText("已保存为 v2。")
  ).toBeVisible();
  await optimizationEditor.getByRole("button", { name: "关闭" }).first().click();
  await expect(
    page.getByLabel("简历 Markdown 正文")
  ).toHaveValue(/用户补充：负责季度容量评审/);

  await page.getByRole("button", { name: "AI 优化", exact: true }).click();
  await page.getByRole("button", { name: "开始生成优化草稿" }).click();
  await expect(page.getByLabel("优化后的简历 Markdown")).toBeVisible();
  await page.getByRole("button", { name: "放弃草稿" }).click();

  const detail = await request.get(
    `${baseURL}/api/resumes/${encodeURIComponent(resume.id)}`
  );
  expect(detail.status()).toBe(200);
  const stored = (await detail.json()) as {
    latestVersionNumber: number;
    versions: Array<{ versionNumber: number }>;
  };
  expect(stored.latestVersionNumber).toBe(2);
  expect(stored.versions.map((version) => version.versionNumber)).toEqual([
    1, 2
  ]);
});
