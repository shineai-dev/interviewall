import { expect, test } from "@playwright/test";

const baseURL = `http://127.0.0.1:${process.env.INTERVIEWALL_E2E_PORT ?? 4199}`;

interface RoundDetail {
  currentPrompt: {
    id: string;
    kind: string;
    topicId: string | null;
  } | null;
  id: string;
  status: string;
}

interface ResumeDetail {
  id: string;
  versions: Array<{ id: string }>;
}

let sequence = 0;

function requestId(prefix: string): string {
  sequence += 1;
  return `${prefix}-${sequence}`;
}

async function readJson<T>(
  response: import("@playwright/test").APIResponse
): Promise<T> {
  return (await response.json()) as T;
}

async function waitForRound(
  request: import("@playwright/test").APIRequestContext,
  roundId: string,
  predicate: (round: RoundDetail) => boolean
): Promise<RoundDetail> {
  const deadline = Date.now() + 8_000;
  let last: RoundDetail | undefined;
  while (Date.now() < deadline) {
    const response = await request.get(`${baseURL}/api/rounds/${roundId}`);
    expect(response.status()).toBe(200);
    last = await readJson<RoundDetail>(response);
    if (predicate(last)) {
      return last;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(
    `Round did not reach the expected state: ${JSON.stringify(last)}`
  );
}

async function waitForReport(
  request: import("@playwright/test").APIRequestContext,
  roundId: string
): Promise<void> {
  const deadline = Date.now() + 8_000;
  let last: Record<string, unknown> | undefined;
  while (Date.now() < deadline) {
    const response = await request.get(
      `${baseURL}/api/rounds/${roundId}/report`
    );
    expect(response.status()).toBe(200);
    last = await readJson<Record<string, unknown>>(response);
    if (last.status === "ready") {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Report did not become ready: ${JSON.stringify(last)}`);
}

async function answerCurrent(
  request: import("@playwright/test").APIRequestContext,
  round: RoundDetail,
  text: string
): Promise<void> {
  expect(round.currentPrompt).not.toBeNull();
  const response = await request.post(
    `${baseURL}/api/rounds/${round.id}/prompts/` +
      `${round.currentPrompt!.id}/answer`,
    {
      data: {
        input: { mode: "text" },
        requestId: requestId("comparison-answer"),
        text
      }
    }
  );
  expect(response.status(), await response.text()).toBe(200);
}

async function skipCurrent(
  request: import("@playwright/test").APIRequestContext,
  round: RoundDetail
): Promise<void> {
  expect(round.currentPrompt).not.toBeNull();
  const response = await request.post(
    `${baseURL}/api/rounds/${round.id}/prompts/` +
      `${round.currentPrompt!.id}/skip`,
    {
      data: { requestId: requestId("comparison-skip") }
    }
  );
  expect(response.status()).toBe(200);
}

async function finishRound(
  request: import("@playwright/test").APIRequestContext,
  roundId: string
): Promise<void> {
  const response = await request.post(
    `${baseURL}/api/rounds/${roundId}/finish`,
    {
      data: { requestId: requestId("comparison-finish") }
    }
  );
  expect(response.status()).toBe(200);
}

async function completeTopic(
  request: import("@playwright/test").APIRequestContext,
  round: RoundDetail,
  topicId: string
): Promise<void> {
  let current = await waitForRound(
    request,
    round.id,
    (item) =>
      item.status === "awaiting_answer" &&
      item.currentPrompt?.topicId === topicId
  );
  await answerCurrent(
    request,
    current,
    "我先说明容量取舍，再用错误率验证结果。"
  );
  current = await waitForRound(
    request,
    round.id,
    (item) =>
      item.status === "awaiting_answer" &&
      item.currentPrompt?.topicId === topicId &&
      item.currentPrompt.kind === "follow_up"
  );
  await answerCurrent(
    request,
    current,
    "我连续观察十分钟，并以恢复指标作为停止条件。"
  );
}

async function completeFormal(
  request: import("@playwright/test").APIRequestContext,
  interviewId: string
): Promise<RoundDetail> {
  const response = await request.post(
    `${baseURL}/api/interviews/${interviewId}/rounds`,
    {
      data: {
        ignoreHistory: false,
        requestId: requestId("comparison-round"),
        route: {
          connectionId: "e2e-api",
          model: "e2e-model"
        }
      }
    }
  );
  expect(response.status()).toBe(201);
  let round = await readJson<RoundDetail>(response);
  round = await waitForRound(
    request,
    round.id,
    (item) =>
      item.status === "awaiting_intro" &&
      item.currentPrompt?.kind === "intro"
  );
  await answerCurrent(request, round, "八年合成交易系统 SRE 经验。");
  await completeTopic(request, round, "topic_1");
  round = await waitForRound(
    request,
    round.id,
    (item) =>
      item.status === "awaiting_answer" &&
      item.currentPrompt?.topicId === "topic_2"
  );
  await skipCurrent(request, round);
  await finishRound(request, round.id);
  await waitForReport(request, round.id);
  return round;
}

async function completeChild(
  request: import("@playwright/test").APIRequestContext,
  parentRoundId: string,
  topicId: string
): Promise<RoundDetail> {
  const response = await request.post(
    `${baseURL}/api/rounds/${parentRoundId}/retest`,
    {
      data: {
        parentRoundId,
        questionIds: [topicId],
        requestId: requestId("comparison-child"),
        route: {
          connectionId: "e2e-api",
          model: "e2e-model"
        }
      }
    }
  );
  expect(response.status()).toBe(200);
  const child = await readJson<RoundDetail>(response);
  await completeTopic(request, child, topicId);
  await waitForRound(
    request,
    child.id,
    (round) => round.status === "ended"
  );
  await waitForReport(request, child.id);
  return child;
}

test("compares formal rounds with nested retests and evidence links", async ({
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

  const resumeResponse = await request.post(`${baseURL}/api/resumes`, {
    data: {
      markdown: "# 合成候选人\n\n- 交易系统容量治理 v1",
      name: "多轮对比合成简历",
      requestId: "comparison-resume"
    }
  });
  expect(resumeResponse.status()).toBe(201);
  const resume = await readJson<ResumeDetail>(resumeResponse);

  const interviewResponse = await request.post(`${baseURL}/api/interviews`, {
    data: {
      jd: "负责合成交易系统的稳定性、容量和故障响应。",
      requestId: "comparison-interview",
      resumeId: resume.id,
      role: "E2E 多轮对比 SRE"
    }
  });
  expect(interviewResponse.status()).toBe(201);
  const interview = await readJson<{ id: string }>(interviewResponse);

  const formalOne = await completeFormal(request, interview.id);
  const childOne = await completeChild(request, formalOne.id, "topic_2");

  const resumeV2Response = await request.post(
    `${baseURL}/api/resumes/${resume.id}/versions`,
    {
      data: {
        baseVersionId: resume.versions[0]!.id,
        markdown: "# 合成候选人\n\n- 交易系统容量治理 v2",
        requestId: "comparison-resume-v2"
      }
    }
  );
  expect(resumeV2Response.status()).toBe(200);
  const resumeV2 = await readJson<{ id: string }>(resumeV2Response);
  const childTwo = await completeChild(request, formalOne.id, "topic_1");

  const resumeV3Response = await request.post(
    `${baseURL}/api/resumes/${resume.id}/versions`,
    {
      data: {
        baseVersionId: resumeV2.id,
        markdown: "# 合成候选人\n\n- 交易系统容量治理 v3",
        requestId: "comparison-resume-v3"
      }
    }
  );
  expect(resumeV3Response.status()).toBe(200);
  const formalTwo = await completeFormal(request, interview.id);

  await page.goto(`${baseURL}/#/interviews`);
  const card = page
    .locator(".interview-card")
    .filter({ hasText: "E2E 多轮对比 SRE" });
  await card.getByRole("button", { name: "多轮对比" }).click();

  const comparison = page.getByRole("region", { name: "多轮对比" });
  await expect(comparison).toBeVisible();
  await expect(
    comparison.getByTestId("formal-score-point")
  ).toHaveCount(2);
  await expect(
    comparison.locator(".comparison-trend figcaption")
  ).toContainText("百分制");
  const trendChart = comparison.locator(".comparison-chart");
  await expect(
    trendChart.locator(".comparison-chart-value")
  ).toHaveText(["80", "80"]);
  await expect(
    trendChart
      .locator(".comparison-chart-axis")
      .filter({ hasText: /^\d+$/ })
  ).toHaveText(["20", "40", "60", "80", "100"]);
  await expect(
    comparison
      .locator(".comparison-table tbody tr")
      .filter({ hasText: "已答均分" })
      .locator("td")
  ).toHaveText(["80", "80"]);
  await expect(
    comparison.getByRole("columnheader", { name: "第 1 轮" })
  ).toBeVisible();
  await expect(
    comparison.getByRole("columnheader", { name: "第 2 轮" })
  ).toBeVisible();
  await expect(comparison.getByText("文字").first()).toBeVisible();
  await expect(comparison.getByText("语音")).toHaveCount(0);
  await expect(
    comparison.getByText("缺少共同目标和结果验证").first()
  ).toBeVisible();
  await expect(
    comparison.getByText("对话配置历史").first()
  ).toBeVisible();
  await expect(
    comparison.getByText("评估实际模型").first()
  ).toBeVisible();
  await expect(comparison.locator(".comparison-child")).toHaveCount(2);
  const childOneSummary = comparison
    .locator(".comparison-child")
    .filter({ hasText: "1 版简历" });
  await expect(
    childOneSummary.getByRole("columnheader", { name: "父轮反馈" })
  ).toBeVisible();
  await expect(
    childOneSummary.getByRole("columnheader", { name: "重练反馈" })
  ).toBeVisible();
  await expect(
    childOneSummary.getByRole("columnheader", { name: "弱项与证据" })
  ).toHaveCount(0);
  await expect(
    childOneSummary.getByText("缺少共同目标和结果验证")
  ).toBeVisible();
  await expect(childOneSummary.getByLabel("重练暂无反馈")).toBeVisible();
  await expect(
    childOneSummary.getByRole("link", { name: "父轮来源" })
  ).toBeVisible();
  await expect(
    childOneSummary.getByRole("link", { name: "重练来源" })
  ).toBeVisible();
  await expect(
    childOneSummary
      .locator(".comparison-child-stats")
      .getByText("60", { exact: true })
  ).toBeVisible();
  const childTwoSummary = comparison
    .locator(".comparison-child")
    .filter({ hasText: "2 版简历" });
  const childTwoTopic = childTwoSummary
    .locator(".comparison-child-table tbody tr")
    .first();
  await expect(childTwoTopic.locator("td").nth(0)).toContainText("80");
  await expect(childTwoTopic.locator("td").nth(1)).toContainText("60");
  await expect(
    comparison.getByRole("link", { name: "查看父轮证据" }).first()
  ).toBeVisible();
  await expect(
    comparison.getByRole("link", { name: "查看重练证据" }).first()
  ).toBeVisible();
  await expect(
    comparison.getByRole("link", {
      name: `第 1 轮重练 · 2 版简历`
    })
  ).toBeVisible();

  await comparison
    .getByRole("link", { name: "查看第 1 轮报告" })
    .click();
  await expect(page).toHaveURL(new RegExp(`/rounds/${formalOne.id}$`));
  await expect(page.getByRole("heading", { name: "本轮复盘" })).toBeVisible();

  await page.goto(`${baseURL}/#/interviews`);
  await card.getByRole("button", { name: "多轮对比" }).click();
  await comparison
    .getByRole("link", { name: "第 1 轮 · 故障处置" })
    .first()
    .click();
  await expect(page).toHaveURL(
    new RegExp(`/rounds/${formalOne.id}/topic/topic_2$`)
  );
  await expect(
    page
      .getByRole("tablist", { name: "复盘模块" })
      .getByRole("tab", { name: "逐题" })
  ).toHaveAttribute("aria-selected", "true");
  await expect(
    page.getByRole("tab", { name: "故障处置" })
  ).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".report-question")).toHaveCount(1);
  await expect(
    page.getByRole("article", { name: "故障处置" })
  ).toBeFocused();

  await page.goto(`${baseURL}/#/interviews`);
  await card.getByRole("button", { name: "多轮对比" }).click();
  await expect(
    page.getByRole("region", { name: "多轮对比" })
  ).toContainText("第 2 轮");
  expect(formalTwo.id).not.toBe(formalOne.id);
  expect(childOne.id).not.toBe(childTwo.id);
});

test("distinguishes a ready empty plan and an unfinished child retest", async ({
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

  const resumeResponse = await request.post(`${baseURL}/api/resumes`, {
    data: {
      markdown: "# 合成候选人\n\n- 空计划与未完成重练",
      name: "对比状态合成简历",
      requestId: requestId("comparison-state-resume")
    }
  });
  expect(resumeResponse.status()).toBe(201);
  const resume = await readJson<ResumeDetail>(resumeResponse);

  const interviewResponse = await request.post(`${baseURL}/api/interviews`, {
    data: {
      jd: "负责合成交易系统的稳定性、容量和故障响应。",
      requestId: requestId("comparison-state-interview"),
      resumeId: resume.id,
      role: "E2E 对比状态 SRE"
    }
  });
  expect(interviewResponse.status()).toBe(201);
  const interview = await readJson<{ id: string }>(interviewResponse);

  const parent = await completeFormal(request, interview.id);
  const childResponse = await request.post(
    `${baseURL}/api/rounds/${parent.id}/retest`,
    {
      data: {
        parentRoundId: parent.id,
        questionIds: ["topic_2"],
        requestId: requestId("comparison-state-child"),
        route: {
          connectionId: "e2e-api",
          model: "e2e-model"
        }
      }
    }
  );
  expect(childResponse.status()).toBe(200);
  const unfinishedChild = await readJson<RoundDetail>(childResponse);

  const comparisonResponse = await request.get(
    `${baseURL}/api/interviews/${interview.id}/comparison`
  );
  expect(comparisonResponse.status()).toBe(200);
  const comparisonPayload = await readJson<Record<string, any>>(
    comparisonResponse
  );
  comparisonPayload.formalRounds[0].topics = [];
  comparisonPayload.formalRounds[0].models.interviewModels = [
    {
      connectionId: "e2e-api",
      model: "e2e-model"
    },
    {
      connectionId: "e2e-alt",
      model: "e2e-alt-model"
    }
  ];
  comparisonPayload.formalRounds[0].inputTimings = [
    {
      answerCount: 2,
      averageMs: 2_000,
      elapsedMs: 4_000,
      inputMode: "text"
    },
    {
      answerCount: 2,
      averageMs: 7_500,
      elapsedMs: 15_000,
      inputMode: "voice",
      voiceTiming: {
        calibrationMs: 3_000,
        confirmationMs: 1_000,
        pausedMs: 0,
        recordedMs: 6_000,
        recordingStartWaitMs: 4_000,
        transcriptionMs: 2_000,
        uploadMs: 1_000
      }
    }
  ];

  await page.route(
    `**/api/interviews/${interview.id}/comparison`,
    async (route) => {
      await route.fulfill({
        body: JSON.stringify(comparisonPayload),
        contentType: "application/json",
        status: 200
      });
    }
  );

  await page.goto(`${baseURL}/#/interviews`);
  const card = page
    .locator(".interview-card")
    .filter({ hasText: "E2E 对比状态 SRE" });
  await card.getByRole("button", { name: "多轮对比" }).click();

  const comparison = page.getByRole("region", { name: "多轮对比" });
  const formalRound = comparison.locator(".comparison-formal-round");
  const modelTable = comparison.locator(".comparison-table");
  await expect(formalRound).toContainText("本轮没有生成题目计划");
  await expect(
    modelTable.getByText("对话配置历史")
  ).toBeVisible();
  await expect(
    modelTable.getByText("评估实际模型")
  ).toBeVisible();
  await expect(modelTable.getByText("e2e-alt-model")).toBeVisible();
  await expect(modelTable.getByText("语音")).toBeVisible();
  const voiceTiming = modelTable.getByLabel("语音用时");
  await expect(voiceTiming.getByText("2 题")).toBeVisible();
  await expect(voiceTiming.getByText("总 00:10")).toBeVisible();
  await expect(voiceTiming.getByText("均 00:05")).toBeVisible();
  await expect(voiceTiming).toContainText(
    "等待 00:04 · 录音 00:06 · 上传 00:01 · 转写 00:02 · 校对 00:03 · 确认 00:01"
  );
  await expect(
    comparison.getByText("报告未就绪，暂不展示题目、分数或证据。")
  ).toHaveCount(0);

  const child = comparison.locator(".comparison-child");
  await expect(child).toHaveCount(1);
  const continueLink = child.getByRole("link", { name: "继续重练" });
  await expect(continueLink).toHaveAttribute(
    "href",
    `#/rounds/${unfinishedChild.id}`
  );
  await expect(child.getByLabel("重练暂无反馈")).toBeVisible();
  await expect(
    child.getByRole("link", { name: "查看重练证据" })
  ).toHaveCount(0);
});
