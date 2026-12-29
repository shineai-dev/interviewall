import { expect, test } from "@playwright/test";

test("creates and resumes a one-question-at-a-time interview", async ({
  page,
  request,
  baseURL: testBaseURL
}) => {
  const baseURL = testBaseURL!;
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
  await expect(page.getByRole("heading", { name: "转写与朗读" })).toBeVisible();
  await expect(page.getByRole("button", { name: "查看面试" })).toHaveCount(0);
  await expect(page.getByText("验收模型")).toBeVisible();
  await page
    .locator(".connection-card")
    .filter({ hasText: "验收模型" })
    .getByRole("button", { name: "编辑", exact: true })
    .click();
  await expect(page.getByLabel("连接类型")).toBeDisabled();
  await expect(page.getByLabel("接口地址")).toHaveAttribute("readonly");
  await expect(page.getByText("连接目标已固定")).toBeVisible();

  await page.getByRole("button", { name: "新建连接" }).click();
  await page.getByLabel("连接名称").fill("Agent 草稿");
  await page.getByLabel("连接标识").fill("ui-agent-draft");
  await page.getByLabel("模型").fill("fixture-agent");
  await page.getByLabel("API 密钥").fill("stale-ui-agent-secret");
  let agentDraftPayload: Record<string, unknown> | undefined;
  const captureAgentDraft = (request: import("@playwright/test").Request) => {
    if (
      request.method() === "PUT" &&
      request.url().endsWith("/connections/ui-agent-draft")
    ) {
      agentDraftPayload = request.postDataJSON() as Record<string, unknown>;
    }
  };
  page.on("request", captureAgentDraft);
  await page.getByLabel("连接类型").selectOption("codex");
  await page.getByRole("button", { name: "保存连接" }).click();
  await expect(page.getByText("连接已保存。")).toBeVisible();
  page.off("request", captureAgentDraft);
  expect(agentDraftPayload?.apiKey).toBeUndefined();

  await page.getByRole("tab", { name: "面试" }).click();
  await expect(
    page.getByRole("heading", { name: "面试", exact: true })
  ).toBeVisible();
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
      "请用一分钟介绍最相关的项目、职责和结果。"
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

  const committedAnswers = page.getByRole("tablist", {
    name: "已提交问答"
  });
  const activeCommittedAnswer = page.getByRole("tabpanel");
  await expect(committedAnswers).toBeVisible();
  await expect(activeCommittedAnswer).toHaveCount(1);
  await expect(
    committedAnswers.getByRole("tab", { name: "自我介绍" })
  ).toBeVisible();
  await expect(activeCommittedAnswer).toContainText(
    "请用一分钟介绍最相关的项目、职责和结果。"
  );
  await expect(activeCommittedAnswer).toContainText(
    "八年合成交易系统 SRE 经验，主导容量治理和故障演练。"
  );

  await page
    .getByLabel("回答")
    .fill("我先说明容量取舍，再用错误率验证结果。");
  await page.getByRole("button", { name: "提交回答" }).click();
  await expect(page.getByTestId("interview-question")).toContainText(
    "你如何验证结果，而不只是完成动作？"
  );
  await expect(
    committedAnswers.getByRole("tab", { name: "主问题 1" })
  ).toBeVisible();

  await page
    .getByLabel("回答")
    .fill("我连续观察十分钟，并以恢复指标作为停止条件。");
  await page.getByRole("button", { name: "提交回答" }).click();
  await expect(page.getByTestId("interview-question")).toContainText(
    "跨团队推进"
  );
  await expect(
    committedAnswers.getByRole("tab", { name: "追问 1" })
  ).toHaveAttribute("aria-selected", "true");
  await expect(activeCommittedAnswer).toHaveCount(1);
  await expect(activeCommittedAnswer).toContainText(
    "你如何验证结果，而不只是完成动作？"
  );
  await expect(activeCommittedAnswer).toContainText(
    "我连续观察十分钟，并以恢复指标作为停止条件。"
  );

  await committedAnswers.getByRole("tab", { name: "自我介绍" }).click();
  await expect(activeCommittedAnswer).toHaveCount(1);
  await expect(activeCommittedAnswer).toContainText(
    "请用一分钟介绍最相关的项目、职责和结果。"
  );
  await expect(activeCommittedAnswer).toContainText(
    "八年合成交易系统 SRE 经验，主导容量治理和故障演练。"
  );
  await expect(activeCommittedAnswer).not.toContainText(
    "我连续观察十分钟，并以恢复指标作为停止条件。"
  );

  await committedAnswers.getByRole("tab", { name: "主问题 1" }).click();
  await expect(activeCommittedAnswer).toHaveCount(1);
  await expect(activeCommittedAnswer).toContainText("故障处置");
  await expect(activeCommittedAnswer).toContainText(
    "我先说明容量取舍，再用错误率验证结果。"
  );
  await expect(activeCommittedAnswer).not.toContainText(
    "八年合成交易系统 SRE 经验，主导容量治理和故障演练。"
  );
  await page.keyboard.press("ArrowRight");
  await expect(
    committedAnswers.getByRole("tab", { name: "追问 1" })
  ).toHaveAttribute("aria-selected", "true");

  await page.getByRole("button", { name: "暂停计时" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "继续计时" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button", { name: "继续计时" })).toBeVisible();
  await page.getByRole("button", { name: "继续计时" }).click();

  await expect(page.getByText("主问题", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "结束本轮" }).click();
  await page.getByRole("button", { name: "确认结束本轮" }).click();
  await expect(page.getByRole("heading", { name: "本轮复盘" })).toBeVisible({
    timeout: 20_000
  });
  await expect(
    page.getByRole("tablist", { name: "已提交问答" })
  ).toHaveCount(0);
});

test("switches to a working route after generation fails", async ({
  page,
  request,
  baseURL: testBaseURL
}) => {
  const baseURL = testBaseURL!;
  const primary = await request.put(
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
  expect(primary.status()).toBe(200);
  const middle = await request.put(
    `${baseURL}/api/settings/connections/e2e-middle`,
    {
      data: {
        defaultModel: "middle-model",
        kind: "api",
        models: ["middle-model"],
        name: "中间模型",
        endpoint: "http://127.0.0.1:9/v1",
        apiKey: "sk-e2e-middle-never-display"
      }
    }
  );
  expect(middle.status()).toBe(200);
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
  await expect(page.getByRole("heading", { name: "面试开场生成失败，尚未开始计时" })).toBeVisible();
  await expect(page.getByTestId("interview-question")).toHaveCount(0);
  await expect(page.getByLabel("回答", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "重试生成" }).click();
  await expect(page.getByRole("heading", { name: /请用一分钟介绍/ })).toBeVisible();
  await page
    .getByLabel("回答")
    .fill("八年合成交易系统 SRE 经验，主导容量治理和故障演练。");
  await page.getByRole("button", { name: "提交回答" }).click();

  await expect(
    page.getByRole("heading", { name: "已提交的回答仍然保留" })
  ).toBeVisible();
  await page
    .getByLabel("切换模型")
    .selectOption({ label: "中间模型 · middle-model" });
  await page.getByRole("button", { name: "切换并继续" }).click();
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

test("starts the next formal round on the same interview and latest resume", async ({
  page,
  request,
  baseURL: testBaseURL
}) => {
  const baseURL = testBaseURL!;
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
      markdown: "# 合成候选人\n\n- 交易系统容量治理 v1",
      name: "多轮 SRE 简历",
      requestId: "e2e-formal-rounds-resume"
    }
  });
  expect(resume.status()).toBe(201);

  await page.goto(`${baseURL}/#/resumes`);
  await page.getByRole("button", { name: "开始模拟" }).click();
  await expect(page.getByRole("heading", { name: "创建模拟面试" })).toBeVisible();
  await expect(
    page.getByRole("checkbox", {
      name: "出题时参考以往回答和薄弱项"
    })
  ).toHaveCount(0);
  await page.getByLabel("目标岗位").fill("复用面试 SRE");
  await page
    .getByLabel("职位描述")
    .fill("负责合成交易系统的稳定性、容量与故障响应。");
  await page.getByRole("button", { name: "开始面试" }).click();
  await expect(
    page.getByText(
      "请用一分钟介绍最相关的项目、职责和结果。"
    )
  ).toBeVisible();

  await page.getByRole("button", { name: "结束本轮" }).click();
  await page.getByRole("button", { name: "确认结束本轮" }).click();
  await expect(page.getByRole("heading", { name: "本轮复盘" })).toBeVisible({
    timeout: 20_000
  });

  await page.getByRole("tab", { name: "简历" }).click();
  const editor = page.getByLabel("简历 Markdown 正文");
  await editor.fill("# 合成候选人\n\n- 交易系统容量治理 v2");
  await page.getByRole("button", { name: "保存为新版本" }).click();
  await expect(page.getByText(/已保存为 v2/)).toBeVisible();

  await page.getByRole("tab", { name: "面试" }).click();
  await page
    .locator(".interview-card")
    .filter({ hasText: "复用面试 SRE" })
    .getByRole("button", { name: "开新一轮" })
    .click();
  await expect(
    page.getByRole("heading", { name: "开始新一轮" })
  ).toBeVisible();
  const memoryToggle = page.getByRole("checkbox", {
    name: "出题时参考以往回答和薄弱项"
  });
  await expect(memoryToggle).toBeVisible();
  await expect(page.getByText("保存版本 v2")).toBeVisible();
  await expect(memoryToggle).toBeChecked();
  await memoryToggle.uncheck();
  const nextRoundRequest = page.waitForRequest(
    (nextRequest) =>
      nextRequest.method() === "POST" &&
      /\/api\/interviews\/[^/]+\/rounds$/.test(
        new URL(nextRequest.url()).pathname
      )
  );
  await page.getByRole("button", { name: "开始新一轮" }).click();
  expect((await nextRoundRequest).postDataJSON()).toMatchObject({
    ignoreHistory: true
  });
  await expect(page.getByText("第 2 轮 · 2 版简历")).toBeVisible();
  await expect(
    page.getByText("本轮使用简历 v2，上一轮为 v1。")
  ).toBeVisible();

  const interviews = await request.get(`${baseURL}/api/interviews`);
  const payload = (await interviews.json()) as {
    interviews: Array<{ role: string }>;
  };
  expect(
    payload.interviews.filter((interview) => interview.role === "复用面试 SRE")
  ).toHaveLength(1);
});
