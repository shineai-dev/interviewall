import { expect, test } from "@playwright/test";

test("creates and resumes a one-question-at-a-time interview", async ({
  page,
  request
}) => {
  const baseURL = "http://127.0.0.1:4199";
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

  const resume = await request.post(`${baseURL}/api/resumes`, {
    data: {
      markdown: "# 合成候选人\n\n- 交易系统容量治理\n- 合成告警故障处置",
      name: "合成 SRE 简历",
      requestId: "e2e-resume"
    }
  });
  expect(resume.status()).toBe(201);

  await page.goto(`${baseURL}/#/resumes`);
  await expect(page.getByRole("tab", { name: "简历" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "面试" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "设置" })).toBeVisible();
  await page.getByRole("tab", { name: "设置" }).click();
  await expect(page.getByRole("heading", { name: "连接设置" })).toBeVisible();
  await expect(page.getByText("验收模型")).toBeVisible();
  await page.getByRole("tab", { name: "面试" }).click();
  await expect(page.getByRole("heading", { name: "还没有面试记录" })).toBeVisible();
  await page.getByRole("tab", { name: "简历" }).click();

  await page.getByRole("button", { name: "开始模拟" }).click();
  await expect(page.getByRole("heading", { name: "创建模拟面试" })).toBeVisible();
  await page.getByLabel("目标岗位").fill("高级 SRE");
  await page
    .getByLabel("职位描述")
    .fill("负责合成交易系统的稳定性、容量与故障响应。");
  await page.getByRole("button", { name: "开始面试" }).click();

  await expect(
    page.getByText(
      "请先用一到两分钟做个自我介绍，重点说明与该岗位相关的经历、职责和代表性成果。"
    )
  ).toBeVisible();
  await expect(page.getByTestId("interview-question")).toHaveCount(0);
  await expect(page.getByTestId("topic-list")).toHaveCount(0);

  await page
    .getByLabel("回答")
    .fill("八年合成交易系统 SRE 经验，主导容量治理和故障演练。");
  let answerAttempts = 0;
  const answerRequest = (url: URL) => url.pathname.endsWith("/answer");
  await page.route(answerRequest, async (route) => {
    answerAttempts += 1;
    if (answerAttempts > 1) {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    await route.abort("failed");
  });
  await page.getByRole("button", { name: "提交回答" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect.poll(() => answerAttempts).toBe(1);
  await expect(page.getByLabel("回答")).toHaveValue(
    "八年合成交易系统 SRE 经验，主导容量治理和故障演练。"
  );

  const roundId = decodeURIComponent(new URL(page.url()).hash.split("/")[2]!);
  const current = await request.get(
    `${baseURL}/api/rounds/${encodeURIComponent(roundId)}`
  );
  expect(current.status()).toBe(200);
  const currentRound = (await current.json()) as {
    currentPrompt?: { id: string };
  };
  expect(currentRound.currentPrompt?.id).toBeTruthy();
  const skipped = await request.post(
    `${baseURL}/api/rounds/${encodeURIComponent(roundId)}/prompts/${encodeURIComponent(currentRound.currentPrompt!.id)}/skip`,
    { data: { requestId: "e2e-external-skip" } }
  );
  expect(skipped.status()).toBe(200);

  await page
    .getByLabel("回答")
    .fill("八年合成交易系统 SRE 经验，主导容量治理和故障演练。");
  await page.getByRole("button", { name: "提交回答" }).click();
  await expect.poll(() => answerAttempts).toBe(2);
  await expect(page.getByTestId("interview-question")).toContainText(
    "故障处置"
  );
  await page.unroute(answerRequest);

  await page.getByRole("button", { name: "暂停计时" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "继续计时" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button", { name: "继续计时" })).toBeVisible();
  await page.getByRole("button", { name: "继续计时" }).click();

  await page.getByRole("button", { name: "跳过本题" }).click();
  await expect(page.getByTestId("interview-question")).toContainText(
    "跨团队推进"
  );
  await expect(page.getByText("主问题")).toBeVisible();
});

test("switches to a working route after generation fails", async ({
  page,
  request
}) => {
  const baseURL = "http://127.0.0.1:4199";
  const backup = await request.put(
    `${baseURL}/api/settings/connections/e2e-backup`,
    {
      data: {
        defaultModel: "backup-model",
        kind: "api",
        models: ["backup-model"],
        name: "备份模型",
        endpoint: "http://127.0.0.1:9/v1",
        apiKey: "sk-e2e-backup-never-display"
      }
    }
  );
  expect(backup.status()).toBe(200);

  const resume = await request.post(`${baseURL}/api/resumes`, {
    data: {
      markdown:
        "# 合成候选人\n\nE2E_ROUTE_FAILURE\n\n- 交易系统容量治理\n- 合成告警故障处置",
      name: "路由切换简历",
      requestId: "e2e-route-resume"
    }
  });
  expect(resume.status()).toBe(201);

  await page.goto(`${baseURL}/#/resumes`);
  await page.getByRole("button", { name: "开始模拟" }).click();
  await page.getByLabel("目标岗位").fill("高级 SRE");
  await page
    .getByLabel("职位描述")
    .fill("负责合成交易系统的稳定性、容量与故障响应。");
  await page.getByRole("button", { name: "开始面试" }).click();
  await page
    .getByLabel("回答")
    .fill("八年合成交易系统 SRE 经验，主导容量治理和故障演练。");
  await page.getByRole("button", { name: "提交回答" }).click();

  await expect(
    page.getByRole("heading", { name: "已提交的回答仍然保留" })
  ).toBeVisible();
  await page
    .getByLabel("切换模型")
    .selectOption({ label: "备份模型 · backup-model" });
  await page.getByRole("button", { name: "切换并继续" }).click();
  await expect(page.getByTestId("interview-question")).toContainText(
    "容量治理"
  );
  await expect(page.getByText("backup-model")).toBeVisible();
});
