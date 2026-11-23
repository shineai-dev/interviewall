import { expect, test } from "@playwright/test";

const baseURL = "http://127.0.0.1:4199";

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
  expect(response.status()).toBe(200);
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
    (item) => item.currentPrompt?.topicId === topicId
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
    (item) => item.currentPrompt?.kind === "intro"
  );
  await answerCurrent(request, round, "八年合成交易系统 SRE 经验。");
  await completeTopic(request, round, "topic_1");
  round = await waitForRound(
    request,
    round.id,
    (item) => item.currentPrompt?.topicId === "topic_2"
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
  await expect(comparison.locator(".comparison-child")).toHaveCount(2);
  await expect(
    comparison.getByRole("link", { name: "查看父轮证据" }).first()
  ).toBeVisible();
  await expect(
    comparison.getByRole("link", { name: "查看子轮证据" }).first()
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
