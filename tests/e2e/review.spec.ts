import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { resolveE2eDataDirectory } from "./data-directory.mjs";
import { expect, test } from "@playwright/test";

import { confirmRoundAction } from "./round-actions.js";

const baseURL = `http://127.0.0.1:${process.env.INTERVIEWALL_E2E_PORT ?? 4199}`;
const LONG_ANSWER_PREFIX = Array.from(
  { length: 80 },
  (_, index) =>
    `合成背景 ${index + 1}: 这里记录与当前证据无关的上下文，用于验证长回答中的精确滚动。`
).join("\n");
const FIRST_TOPIC_ANSWER =
  `${LONG_ANSWER_PREFIX}\n` +
  "定位时我先看最近一次变更，再核对错误率和延迟。";

async function configureRoute(
  request: import("@playwright/test").APIRequestContext
): Promise<void> {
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
}

async function configureAlternateRoute(
  request: import("@playwright/test").APIRequestContext
): Promise<void> {
  const settings = await request.put(
    `${baseURL}/api/settings/connections/e2e-alt`,
    {
      data: {
        apiKey: "sk-e2e-alt-never-display",
        defaultModel: "e2e-alt-model",
        endpoint: "http://127.0.0.1:9/v1",
        kind: "api",
        models: ["e2e-alt-model"],
        name: "备用模型"
      }
    }
  );
  expect(settings.status()).toBe(200);
}

test.afterEach(async ({ request }) => {
  await request.delete(`${baseURL}/api/settings/connections/e2e-alt`);
});

async function completeFirstTopic(
  page: import("@playwright/test").Page
): Promise<void> {
  await page.getByLabel("回答").fill(FIRST_TOPIC_ANSWER);
  await page.getByRole("button", { name: "提交回答" }).click();
  await expect(page.getByTestId("interview-question")).toContainText("验证结果");
  await page
    .getByLabel("回答")
    .fill("我用恢复指标连续观察十分钟，并用回滚验证边界。");
  await page.getByRole("button", { name: "提交回答" }).click();
  await expect(page.getByTestId("interview-question")).toContainText("故障处置");
}

async function finishRound(
  page: import("@playwright/test").Page
): Promise<void> {
  const reviewHeading = page.getByRole("heading", { name: "本轮复盘" });
  const finishButton = page.getByRole("button", { name: "结束本轮" });
  await expect(finishButton).toBeEnabled();
  await confirmRoundAction(page, "结束本轮");
  await expect(reviewHeading).toBeVisible();
}

test("reviews raw answers with exact evidence and starts a selected retest", async ({
  page,
  request
}) => {
  await configureRoute(request);
  await configureAlternateRoute(request);
  const resumeResponse = await request.post(`${baseURL}/api/resumes`, {
    data: {
      markdown: "# 合成候选人\n\n- 交易系统容量治理\n- 合成告警故障处置",
      name: "复盘合成简历",
      requestId: "e2e-review-resume"
    }
  });
  expect(resumeResponse.status()).toBe(201);
  const resume = (await resumeResponse.json()) as {
    id: string;
    versions: Array<{ id: string }>;
  };

  await page.goto(`${baseURL}/#/resumes`);
  await page.getByRole("button", { name: "开始模拟" }).click();
  await page.getByLabel("目标岗位").fill("复盘 SRE");
  await page
    .getByLabel("职位描述")
    .fill("负责合成交易系统的稳定性、容量与故障响应。");
  await page.getByRole("button", { name: "开始面试" }).click();
  await page
    .getByLabel("回答")
    .fill("八年合成交易系统 SRE 经验，主导容量治理和故障演练。");
  await page.getByRole("button", { name: "提交回答" }).click();
  await expect(page.getByTestId("interview-question")).toContainText("容量治理");
  await completeFirstTopic(page);

  await confirmRoundAction(page, "跳过本题");
  await finishRound(page);

  await expect(page.getByText("报告已就绪")).toBeVisible();
  await expect(page.getByText("已答大题均分")).toBeVisible();
  await expect(
    page.locator(".report-stats").getByText("80", { exact: true })
  ).toBeVisible();
  await expect(page.getByText("覆盖率 1 / 6")).toBeVisible();
  const chart = page.locator(".report-score-chart__canvas");
  const chartY = await chart.locator("circle").first().getAttribute("cy");
  const top = Number(await chart.locator(".report-score-chart__grid").first().getAttribute("y1"));
  const bottom = Number(await chart.locator(".report-score-chart__grid").last().getAttribute("y1"));
  expect(Number(chartY)).toBeGreaterThan(Math.min(top, bottom));
  expect(Number(chartY)).toBeLessThan(Math.max(top, bottom));
  await expect(
    page.locator(".report-dimensions").getByText("技术准确性")
  ).toBeVisible();
  const reviewModules = page.getByRole("tablist", { name: "复盘模块" });
  await expect(reviewModules.getByRole("tab")).toHaveText([
    "总览",
    "逐题",
    "补习计划",
    "操作"
  ]);
  await expect(
    reviewModules.getByRole("tab", { name: "总览" })
  ).toHaveAttribute("aria-selected", "true");
  await expect(page.getByText("查看自我介绍与反馈")).toHaveCount(0);
  await reviewModules.getByRole("tab", { name: "逐题" }).click();
  const introTab = page.getByRole("tab", {name:"自我介绍", exact:true});
  await expect(introTab).toHaveAttribute("aria-selected","true");
  await expect(introTab).toContainText("80");
  const opening = page.getByRole("article",{name:"自我介绍"});
  await expect(opening).toContainText("请用一分钟介绍最相关的项目");
  await expect(opening).toContainText("八年合成交易系统");
  await expect(opening).toContainText("开场明确了个人职责");
  await expect(opening).toContainText("表达结构");
  await page.getByRole("tab", {name:"回答打磨"}).click();
  await expect(page.getByRole("region",{name:"原始回答"})).toContainText("八年合成交易系统");
  await page.getByRole("button",{name:"开始打磨"}).click();
  await expect(page.getByLabel("打磨版本内容")).toHaveValue("八年合成交易系统 SRE 经验，主导容量治理和故障演练。");
  await page.getByRole("tab", {name:"容量治理"}).click();
  await expect(
    page.getByRole("article", { name: "容量治理" })
  ).toContainText(FIRST_TOPIC_ANSWER);
  await expect(page.locator(".report-question")).toHaveCount(1);
  const evidenceArticle = page.getByRole("article", { name: "容量治理" });
  await page.getByRole("button", { name: "整题总结" }).click();
  await evidenceArticle.getByRole("button", { name: "查看证据 最近一次变更" }).first().click();
  await expect(evidenceArticle.locator('[data-evidence-active="true"]').first()).toBeInViewport();
  await page.getByRole("button", { name: "补评分" }).click();
  await expect(page.getByRole("button", { name: "补评分" })).toHaveCount(0);
  await expect(evidenceArticle).toContainText("70");
  const rail = evidenceArticle.getByRole("complementary", { name: "评分详情" });
  await page.setViewportSize({ width: 1600, height: 900 });
  const checkButtonGap = async () => {
    await expect.poll(() => evidenceArticle.evaluate(article => {
      const content = article.querySelector(".report-selected-answer")!;
      const last = content.querySelectorAll(":scope > :not(.report-recommendation-action)");
      const button = article.querySelector(".report-recommendation-button")!;
      return button.getBoundingClientRect().top - last[last.length - 1]!.getBoundingClientRect().bottom;
    })).toBeLessThanOrEqual(18);
  };
  await checkButtonGap();
  await expect(rail).toHaveCSS("position", "sticky");
  await expect.poll(() => rail.evaluate(el => {
    const reading = el.previousElementSibling!.getBoundingClientRect();
    return el.getBoundingClientRect().left - reading.right;
  })).toBeGreaterThan(0);
  await evidenceArticle.locator(".report-answer-text").first().evaluate(el =>
    el.scrollIntoView({block:"start"}));
  await expect(rail).toBeInViewport();
  await page.setViewportSize({ width: 768, height: 900 });
  await expect(rail).toHaveCSS("position", "static");
  await checkButtonGap();
  await expect.poll(() => rail.evaluate(el =>
    el.getBoundingClientRect().top - el.previousElementSibling!.getBoundingClientRect().bottom
  )).toBeGreaterThanOrEqual(0);
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(page.locator(".report-question-subtab__score")).toHaveText(["70", "90", "80"]);
  await expect(evidenceArticle).not.toContainText("连续观察十分钟");
  const firstAnswer = evidenceArticle.locator(".report-answer-text").first();
  expect(
    await firstAnswer.evaluate((element) =>
      element.getBoundingClientRect().height
    )
  ).toBeGreaterThan(720);
  const firstEvidenceLink = evidenceArticle
    .locator(".report-evidence-link")
    .first();
  await expect(firstEvidenceLink).toHaveAccessibleName(
    "查看证据 最近一次变更"
  );
  await firstEvidenceLink.focus();
  await page.keyboard.press("Enter");
  await expect(
    evidenceArticle.locator('[data-evidence-active="true"]').first()
  ).toBeInViewport();
  const evidenceLinks = page.locator(".report-evidence-link");
  await expect(evidenceLinks).toHaveCount(2);
  await evidenceLinks.nth(1).click();
  await expect(
    page
      .getByRole("article", { name: "容量治理" })
      .locator('[data-evidence-active="true"]')
      .first()
  ).toBeInViewport();
  await reviewModules.getByRole("tab", { name: "总览" }).click();
  await expect(
    page.getByRole("heading", { name: "本轮模型配置" })
  ).toBeVisible();
  const modelHistory = page.locator(".report-model-history");
  await expect(modelHistory.getByText("对话路由配置")).toBeVisible();
  await expect(modelHistory.getByText("评估实际模型")).toBeVisible();
  await expect(modelHistory.getByText(/e2e-model/)).toHaveCount(2);
  await reviewModules.getByRole("tab", { name: "操作" }).click();
  await page.getByRole("button", { name: "根据本轮优化简历" }).click();
  const optimizationEditor = page.locator(".optimization-editor");
  await expect(
    optimizationEditor.getByRole("heading", { name: "AI 简历优化" })
  ).toBeVisible();
  await expect(
    optimizationEditor.getByText(/将绑定.*v1/)
  ).toBeVisible();
  await optimizationEditor
    .getByRole("button", { name: "开始生成优化草稿" })
    .click();
  await expect(
    optimizationEditor.getByLabel("优化后的简历 Markdown")
  ).toBeVisible();
  const optimizedMarkdown = optimizationEditor.getByLabel(
    "优化后的简历 Markdown"
  );
  const unsavedMarkdown = `${await optimizedMarkdown.inputValue()}\n- 切换标签时保留的合成编辑`;
  await optimizedMarkdown.fill(unsavedMarkdown);
  await page.evaluate(() => {
    const tabs = document.querySelectorAll<HTMLButtonElement>(
      '[aria-label="复盘模块"] [role="tab"]'
    );
    const overview = Array.from(tabs).find(
      (tab) => tab.textContent?.trim() === "总览"
    );
    overview?.click();
  });
  await expect(optimizationEditor).toBeHidden();
  await reviewModules.getByRole("tab", { name: "操作" }).click();
  await expect(optimizedMarkdown).toHaveValue(unsavedMarkdown);
  await expect(optimizationEditor.getByText("证据版本 v1")).toBeVisible();
  await expect(
    optimizationEditor.locator(".optimization-evidence")
  ).toContainText("最近一次变更");
  await optimizationEditor
    .getByRole("button", { name: "放弃草稿" })
    .click();
  await expect(optimizationEditor).toHaveCount(0);
  await reviewModules.getByRole("tab", { name: "逐题" }).click();
  await page.getByRole("button", { name: "整题总结" }).click();
  await expect(evidenceArticle).toContainText("80");
  await expect(evidenceArticle.locator(".report-answer-text")).toHaveCount(0);
  await expect(evidenceArticle.locator(".report-evidence-link")).toHaveCount(4);
  await evidenceArticle.getByRole("button", { name: "查看证据 回滚验证边界" }).click();
  await expect(evidenceArticle.locator('[data-evidence-active="true"]').first()).toHaveText("回滚验证边界");
  await page.getByRole("button", { name: /主问题/ }).click();

  await page.route("**/report/recommendations", route => route.fulfill({
    status: 502, json: { error: { code: "RECOMMENDATION_FAILED", message: "模型未返回完整的推荐回答，请重试" } }
  }), { times: 1 });
  await evidenceArticle.getByRole("button", { name: "生成逐条分析" }).click();
  await evidenceArticle.getByRole("button", { name: "重试生成逐条分析" }).click();
  await expect(evidenceArticle).toContainText("我会先核对最近变更，再用错误率验证恢复情况。");
  await expect(evidenceArticle).toContainText(FIRST_TOPIC_ANSWER);
  const analyses = evidenceArticle.getByText("回答分析", { exact: true });
  await expect(analyses).toHaveCount(1);
  await expect(evidenceArticle.getByText("明确了观察时长")).toHaveCount(0);
  await expect(evidenceArticle.getByText("主动排查变更")).toBeVisible();
  await expect(evidenceArticle.locator(
    ".report-prompt-line > span, .report-answer-line > span, .report-answer-analysis > span, .report-recommendation-line > span"
  )).toHaveText([/原题|主问题/, "原始回答", "回答分析", "推荐回答"]);
  await expect(evidenceArticle.locator(".report-answer-text")).toHaveCount(1);
  await page.getByRole("button", { name: /追问 1/ }).click();
  await expect(evidenceArticle).toContainText("90");
  await expect(evidenceArticle).not.toContainText(FIRST_TOPIC_ANSWER);
  await expect(evidenceArticle.getByText("明确了观察时长")).toBeVisible();
  await evidenceArticle.getByText("说明为何选十分钟").click();
  await expect(evidenceArticle.locator('[data-evidence-active="true"]').first()).toHaveText("连续观察十分钟");
  await firstEvidenceLink.click();
  await expect(evidenceArticle.locator('[data-evidence-active="true"]').filter({ hasText: "连续观察十分钟" })).toHaveCount(0);
  await reviewModules.getByRole("tab", { name: "补习计划" }).click();
  await expect(page.getByText("恢复阈值", { exact: true })).toHaveCount(1);
  await expect(page.getByText("回滚验证方法", { exact: true })).toBeVisible();
  await reviewModules.getByRole("tab", { name: "逐题" }).click();
  await page.getByRole("tab", { name: "故障处置" }).click();
  await expect(page.locator(".report-question")).toHaveCount(1);
  await expect(
    page.getByRole("article", { name: "容量治理" })
  ).toHaveCount(0);
  const skipped = page.getByRole("article", { name: "故障处置" });
  await expect(skipped.getByRole("button", { name: "生成逐条分析" })).toHaveCount(0);
  await expect(skipped.getByText("跳过", { exact: true })).toBeVisible();
  await expect(skipped.getByText("参考答法")).toBeVisible();
  await expect(skipped.getByText("暂无分数")).toBeVisible();
  await page.getByRole("tab", { name: "容量治理" }).click();
  await expect(evidenceArticle.getByText("推荐回答", { exact: true }).first()).toBeVisible();
  await expect(evidenceArticle.getByRole("button", { name: "生成逐条分析" })).toHaveCount(0);
  await reviewModules.getByRole("tab", { name: "操作" }).click();
  await page
    .getByRole("checkbox", { name: "选择重练 故障处置" })
    .check();

  const parentRoundUrl = page.url();
  const parentRoundId = decodeURIComponent(
    new URL(parentRoundUrl).hash.split("/")[2]!
  );
  const savedResume = await request.post(
    `${baseURL}/api/resumes/${resume.id}/versions`,
    {
      data: {
        baseVersionId: resume.versions[0]!.id,
        markdown: "# 合成候选人\n\n- 交易系统可靠性 v2",
        requestId: "e2e-review-resume-v2"
      }
    }
  );
  expect(savedResume.status()).toBe(200);
  const interviewsResponse = await request.get(`${baseURL}/api/interviews`);
  expect(interviewsResponse.status()).toBe(200);
  const interviews = (await interviewsResponse.json()) as {
    interviews: Array<{ id: string; role: string }>;
  };
  const interview = interviews.interviews.find(
    (item) => item.role === "复盘 SRE"
  )!;
  await page.reload();
  await reviewModules.getByRole("tab", { name: "操作" }).click();
  await expect(
    page.getByRole("checkbox", { name: "选择重练 故障处置" })
  ).toBeChecked();
  await page
    .getByLabel("重练模型")
    .selectOption({ label: "备用模型 · e2e-alt-model" });
  const retestRequests: Array<{
    requestId: string;
    route: { connectionId: string; model: string };
  }> = [];
  let loseRetestResponse = true;
  await page.route(/\/api\/rounds\/[^/]+\/retest$/, async (route) => {
    const payload = route.request().postDataJSON() as {
      requestId: string;
      route: { connectionId: string; model: string };
    };
    retestRequests.push({
      requestId: payload.requestId,
      route: payload.route
    });
    if (loseRetestResponse) {
      loseRetestResponse = false;
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      await route.abort("failed");
      return;
    }
    await route.continue();
  });
  await page.getByRole("button", { name: "开始重练" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  const pendingStorageKey = `interviewall:retest-pending:${parentRoundId}`;
  const pendingStorage = await page.evaluate(
    (key) => window.sessionStorage.getItem(key),
    pendingStorageKey
  );
  expect(pendingStorage).not.toBeNull();
  const pending = JSON.parse(pendingStorage!) as {
    payload: {
      route: { connectionId: string; model: string };
    } & Record<string, unknown>;
    requestId: string;
  };
  expect(pending.requestId).toBe(retestRequests[0]!.requestId);
  expect(pending.payload.route).toEqual({
    connectionId: "e2e-alt",
    model: "e2e-alt-model"
  });
  expect(Object.keys(pending.payload).sort()).toEqual([
    "parentRoundId",
    "questionIds",
    "route"
  ]);
  expect(pendingStorage).not.toContain("最近一次变更");
  expect(pendingStorage).not.toContain("复盘合成简历");

  const selectedTopic = page.getByRole("checkbox", {
    name: "选择重练 故障处置"
  });
  const unselectedTopic = page.getByRole("checkbox", {
    name: "选择重练 容量治理"
  });
  const retestModel = page.getByLabel("重练模型");
  await expect(selectedTopic).toBeDisabled();
  await expect(retestModel).toBeDisabled();

  await page.reload();
  await reviewModules.getByRole("tab", { name: "操作" }).click();
  await expect(selectedTopic).toBeChecked();
  await expect(selectedTopic).toBeDisabled();
  await expect(unselectedTopic).not.toBeChecked();
  await expect(unselectedTopic).toBeDisabled();
  await expect(retestModel).toHaveValue("e2e-alt\ne2e-alt-model");
  await expect(retestModel).toBeDisabled();
  await expect(
    page.getByText("上次重练请求可能已提交，再次开始会复用同一请求。")
  ).toBeVisible();
  await page.getByRole("button", { name: "开始重练" }).click();

  await expect(page.getByText(/第 1 轮重练/)).toBeVisible();
  await expect(page.getByText("本轮使用简历 v2，父轮为 v1。")).toBeVisible();
  await expect(
    page.getByText(
      "请用一分钟介绍最相关的项目、职责和结果。"
    )
  ).toHaveCount(0);
  await expect(page.getByTestId("interview-question")).toContainText("故障处置");
  const childRoundId = decodeURIComponent(
    new URL(page.url()).hash.split("/")[2]!
  );
  expect(childRoundId).not.toBe(parentRoundId);
  await page.unroute(/\/api\/rounds\/[^/]+\/retest$/);
  expect(retestRequests).toHaveLength(2);
  expect(retestRequests[0]!.requestId).toBe(retestRequests[1]!.requestId);
  expect(retestRequests[0]!.route).toEqual({
    connectionId: "e2e-alt",
    model: "e2e-alt-model"
  });
  expect(retestRequests[1]!.route).toEqual({
    connectionId: "e2e-alt",
    model: "e2e-alt-model"
  });
  await expect
    .poll(() =>
      page.evaluate(
        (key) => window.sessionStorage.getItem(key),
        pendingStorageKey
      )
    )
    .toBeNull();
  const roundsResponse = await request.get(
    `${baseURL}/api/interviews/${interview.id}/rounds`
  );
  expect(roundsResponse.status()).toBe(200);
  const rounds = (await roundsResponse.json()) as {
    rounds: Array<{ id: string; parentRoundId: string | null }>;
  };
  expect(
    rounds.rounds.filter((item) => item.parentRoundId === parentRoundId)
  ).toHaveLength(1);

  await page.goto(parentRoundUrl);
  await page
    .getByRole("tablist", { name: "复盘模块" })
    .getByRole("tab", { name: "操作" })
    .click();
  await expect(selectedTopic).toBeEnabled();
  await expect(unselectedTopic).toBeEnabled();
  await expect(retestModel).toBeEnabled();
  await page.getByRole("button", { name: "开始新一轮" }).click();
  await expect(page).toHaveURL(
    new RegExp(`/new/${resume.id}/${interview.id}$`)
  );
  await expect(
    page.getByRole("heading", { name: "开始新一轮" })
  ).toBeVisible();
  await expect(
    page.getByRole("checkbox", {
      name: "出题时参考以往回答和薄弱项"
    })
  ).toBeVisible();

  await page.goto(parentRoundUrl);
  await page.getByRole("tab", { name: "面试" }).click();
  const interviewCard = page
    .locator(".interview-card")
    .filter({ hasText: "复盘 SRE" });
  await expect(
    interviewCard.getByRole("button", { name: "继续重练" })
  ).toBeVisible();
  await expect(
    interviewCard.getByRole("button", { name: "开新一轮" })
  ).toBeVisible();
  await interviewCard.getByRole("button", { name: "继续重练" }).click();
  await expect(page.getByTestId("interview-question")).toContainText("故障处置");

  await page
    .getByLabel("回答")
    .fill("我先对齐共同目标，再拆解分歧，并让双方共同验证结果。");
  await page.getByRole("button", { name: "提交回答" }).click();
  await expect(page.getByTestId("interview-question")).toContainText("验证结果");
  await page
    .getByLabel("回答")
    .fill("我们以错误率和延迟恢复作为共同完成条件。");
  await page.getByRole("button", { name: "提交回答" }).click();
  await expect(page.getByText("报告已就绪")).toBeVisible();
  await expect(
    page.locator(".report-panel").getByText("第 1 轮重练 · 2 版简历")
  ).toBeVisible();
  await expect(page.getByText("覆盖率 1 / 1")).toBeVisible();
  await page
    .getByRole("tablist", { name: "复盘模块" })
    .getByRole("tab", { name: "操作" })
    .click();
  await expect(
    page.getByRole("heading", { name: "只重练选中的主题" })
  ).toHaveCount(0);
  await page.getByRole("tab", { name: "面试" }).click();
  const endedChildCard = page
    .locator(".interview-card")
    .filter({ hasText: "复盘 SRE" });
  await expect(
    endedChildCard.getByRole("button", { name: "查看重练" })
  ).toBeVisible();
});

test("practices one turn with voice, history, and isolated drafts", async ({ page, request }) => {
  await configureRoute(request);
  const resume = await request.post(baseURL + "/api/resumes", { data: {
    markdown: "# 合成候选人\n\n- 容量治理", name: "单题练习演示", requestId: "e2e-practice"
  }});
  expect(resume.status()).toBe(201);
  await page.goto(baseURL + "/#/resumes");
  await page.getByRole("button", { name: "开始模拟" }).click();
  await page.getByLabel("目标岗位").fill("单题练习 SRE");
  await page.getByRole("button", { name: "开始面试" }).click();
  await page.getByLabel("回答").fill("负责稳定性和可观测性。");
  await page.getByRole("button", { name: "提交回答" }).click();
  await expect(page.getByTestId("interview-question")).toContainText("容量治理");
  await completeFirstTopic(page);
  await finishRound(page);
  await page.getByRole("tab", { name: "逐题" }).click();
  const reportUrl = baseURL + "/api/rounds/" + page.url().split("/rounds/")[1]!.split("/")[0] + "/report";
  const before = (await (await request.get(reportUrl)).json()).report;
  const tab = (name:string) => page.getByRole("tab",{name,exact:true});
  const answer = page.getByRole("textbox",{name:"重练回答"});
  const submit = page.getByRole("button",{name:/提交评分/});
  const panel = page.getByRole("article",{name:"单题重练"});
  await tab("单题重练").click();
  await expect(panel).toContainText("请用一分钟介绍");
  await answer.fill("自我介绍草稿");
  await tab("容量治理").click();
  await tab("单题重练").click();
  await expect(answer).toHaveValue("");
  await answer.fill("先检查变更，再验证容量。");
  await page.getByRole("button",{name:"追问 1"}).click();
  await expect(answer).toHaveValue("");
  await expect(panel).toContainText("验证结果");
  await page.getByRole("button",{name:"主问题",exact:true}).click();
  await expect(answer).toHaveValue("先检查变更，再验证容量。");
  await answer.press("Control+Enter");
  await expect(panel.getByRole("status")).toContainText("80 / 100");
  await page.getByRole("button",{name:"再练一次"}).click();
  await page.route("**/speech/transcribe",route=>route.fulfill({json:{text:"容量恢复后观察十分钟"}}));
  await page.getByRole("button",{name:"开始语音输入"}).click();
  const stop = page.getByRole("button",{name:"停止录音"});
  await expect(stop.locator(".polish-voice__timer")).toHaveText(/00:0[1-9]/);
  await stop.click();
  await expect(answer).toHaveValue("容量恢复后观察十分钟");
  await answer.fill("容量恢复后观察十分钟，并核对错误率。");
  await submit.click();
  await expect(panel.getByRole("status")).toContainText("90 / 100");
  await expect(panel).toContainText("语音输入");
  await expect(panel).toContainText("2 次重练");
  await expect(panel).toContainText("+10");
  await page.getByRole("button",{name:"对照原答"}).click();
  await expect(panel).toContainText(FIRST_TOPIC_ANSWER);
  await page.setViewportSize({width:390,height:844});
  await expect.poll(()=>panel.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  await page.setViewportSize({width:1440,height:900});
  await tab("自我介绍").click();
  await expect(answer).toHaveValue("自我介绍草稿");
  await page.reload();
  await tab("逐题").click();
  await tab("容量治理").click();
  await tab("单题重练").click();
  await expect(panel).toContainText("2 次重练");
  await panel.getByRole("button",{name:/第 1 次/}).click();
  await expect(panel).toContainText("先检查变更，再验证容量。");
  await page.getByRole("button",{name:"追问 1"}).click();
  await expect(panel.getByText("历史对比")).toHaveCount(0);
  await answer.fill("复核错误率和响应时间。");
  await submit.click();
  await expect(panel).toContainText("1 次重练");
  expect((await (await request.get(reportUrl)).json()).report).toEqual(before);
});

test("switches an existing interview from settings before the next prompt", async ({page,request}) => {
  await configureRoute(request);
  await configureAlternateRoute(request);
  const resume = await request.post(baseURL + "/api/resumes", {data:{
    markdown:"# 合成候选人", name:"切换演示", requestId:"switch-example"
  }});
  expect(resume.status()).toBe(201);
  await page.goto(baseURL + "/#/resumes");
  await page.getByRole("button", {name:"开始模拟"}).first().click();
  await page.getByLabel("目标岗位").fill("打磨 SRE");
  await page.getByRole("button", {name:"开始面试"}).click();
  await expect(page.locator(".prompt-model")).toHaveText("e2e-model");
  const url = page.url();
  await page.goto(baseURL + "/#/settings");
  await page.locator(".connection-card").filter({hasText:"备用模型"}).getByRole("button",{name:"设为默认"}).click();
  await expect(page.getByText("后续面试、复盘和教练问答将使用新默认模型。")).toBeVisible();
  await page.goto(url);
  await expect(page.locator(".prompt-model")).toHaveText("e2e-alt-model");
  await page.getByLabel("回答").fill("负责稳定性和可观测性。");
  await page.getByRole("button", {name:"提交回答"}).click();
  await expect(page.getByTestId("interview-question")).toContainText("容量治理");
  await expect(page.locator(".prompt-model")).toHaveText("e2e-alt-model");
  await completeFirstTopic(page);
  await finishRound(page);
  await page.goto(baseURL + "/#/settings");
  await page.locator(".connection-card").filter({hasText:"验收模型"}).getByRole("button",{name:"设为默认"}).click();
  await expect(page.getByText("后续面试、复盘和教练问答将使用新默认模型。")).toBeVisible();
  await page.goto(url);
  await expect(page.locator(".report-model-history")).toContainText("后续分析、教练问答和重练将使用 验收模型 · e2e-model");
  await expect(page.locator(".report-model-history")).toContainText("备用模型 · e2e-alt-model");
});

test("polishes a single answer and adopts an edited version without rescoring", async ({ page, request }) => {
  await configureRoute(request);
  const resume = await request.post(baseURL + "/api/resumes", { data: {
    markdown: "# 合成候选人\n\n- 容量治理", name: "打磨演示", requestId: "e2e-polishing"
  }});
  expect(resume.status()).toBe(201);
  await page.goto(baseURL + "/#/resumes");
  await page.getByRole("button", { name: "开始模拟" }).click();
  await page.getByLabel("目标岗位").fill("打磨 SRE");
  await page.getByRole("button", { name: "开始面试" }).click();
  await page.getByLabel("回答").fill("负责稳定性和可观测性。");
  await page.getByRole("button", { name: "提交回答" }).click();
  await expect(page.getByTestId("interview-question")).toContainText("容量治理");
  await completeFirstTopic(page);
  await finishRound(page);
  await page.getByRole("tab", { name: "逐题" }).click();
  await page.getByRole("tab", {name:"容量治理"}).click();
  const turn = page.getByRole("article", { name: "容量治理" });
  const reportUrl = baseURL + "/api/rounds/" + page.url().split("/rounds/")[1]!.split("/")[0] + "/report";
  await turn.getByRole("button", { name: "生成逐条分析" }).click();
  await expect(turn).toContainText("主动排查变更");
  const before = (await (await request.get(reportUrl)).json()).report;
  await page.getByRole("tab", { name: "回答打磨" }).click();
  const original = page.getByRole("region", { name: "原始回答" }).locator("p");
  await expect(original).toBeVisible();
  await expect(original).toHaveText(FIRST_TOPIC_ANSWER);
  await page.getByRole("button", { name: "开始打磨" }).click();
  await expect(page.getByText("恢复指标观察多久？").first()).toBeVisible();
  const editor = page.getByLabel("打磨版本内容");
  const reply = page.getByLabel("向教练提问");
  await expect(editor).toHaveValue("我会先核对最近变更，再用错误率验证恢复情况。");
  await page.route("**/speech/transcribe", route => route.fulfill({
    json: {text:"错误率连续观察十分钟"}
  }));
  await page.getByRole("button", {name:"开始语音输入"}).click();
  const stop = page.getByRole("button", {name:"停止录音"});
  await expect(stop).toBeEnabled();
  await expect(stop.locator(".polish-voice__timer")).toHaveText(/00:0[1-9]/);
  await stop.click();
  await expect(reply).toHaveValue(/错误率连续观察十分钟/);
  await reply.fill("观察窗口如何确定？");
  await page.getByRole("button", {name:"追问 1"}).click();
  await expect(original).toBeVisible();
  await expect(original).toHaveText("我用恢复指标连续观察十分钟，并用回滚验证边界。");
  await expect(editor).toHaveCount(0);
  await page.getByRole("button", {name:"主问题",exact:true}).click();
  await expect(reply).toHaveValue("观察窗口如何确定？");
  const myDraft = "我会对照变更前后的错误率，再观察十分钟确认恢复。";
  await editor.fill(myDraft);
  await page.getByRole("button", {name:"发送问题"}).click();
  await expect(page.getByText("观察窗口需要覆盖完整的流量波动周期。")).toBeVisible();
  await expect(editor).toHaveValue(myDraft);
  await expect(reply).toHaveValue("");
  await expect(page.getByRole("button", {name:"选择版本 V2"})).toHaveCount(0);
  await expect(page.getByText("恢复指标观察多久？")).toBeVisible();
  await page.getByRole("button", {name:"提交回答"}).click();
  await expect(page.getByRole("button", {name:"选择版本 V2"})).toBeVisible();
  await expect(page.locator(".answer-polish .diff-panel")).toContainText("核对最近变更");
  const panel = page.locator(".answer-polish");
  const coach = panel.getByRole("tab", {name:"教练",exact:true});
  const analysis = panel.getByRole("tab", {name:"回答分析"});
  await expect(coach).toHaveAttribute("aria-selected", "true");
  await expect(panel.getByText("先确认你的恢复验证方法。")).toHaveCount(0);
  await expect(panel.getByText("观察窗口如何确定？")).toHaveCount(0);
  await reply.fill("V2 草稿");
  await analysis.click();
  await expect(panel.getByRole("button", {name:"分析此版本"})).toHaveCount(0);
  await expect(panel.getByText("验证时长清楚")).toBeVisible();
  await expect(panel.getByText("补充结果")).toBeVisible();
  await coach.click();
  await expect(reply).toHaveValue("V2 草稿");
  await expect.poll(() => panel.locator(".answer-polish__editor-head").evaluate(el => el.clientHeight)).toBeLessThan(120);
  await page.setViewportSize({width:390,height:844});
  await expect.poll(() => panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await page.setViewportSize({width:1440,height:900});
  await editor.fill("我会先对照变更前后的错误率，并观察十分钟。");
  await expect(page.getByRole("button", {name:"采用版本"})).toBeDisabled();
  await page.getByRole("button", {name:"提交回答"}).click();
  await expect(page.getByRole("button", {name:"选择版本 V3"})).toBeVisible();
  await page.getByRole("button", {name:"选择版本 V1"}).click();
  await expect(editor).toHaveValue("我会先核对最近变更，再用错误率验证恢复情况。");
  await expect(panel.getByText("恢复指标观察多久？")).toBeVisible();
  await expect(panel.getByText("观察窗口如何确定？")).toBeVisible();
  await expect(reply).toHaveValue("");
  await analysis.click();
  await expect(panel.getByText("定位变更清楚")).toHaveCount(0);
  await expect(panel.getByRole("button", {name:"分析此版本"})).toHaveCount(0);
  await expect(panel.getByText("主动排查变更")).toBeVisible();
  await expect(panel.getByText("给出延迟阈值")).toBeVisible();
  await expect(page.getByLabel("对比基准版本")).toHaveValue("2");
  await page.getByRole("button", {name:"选择版本 V2"}).click();
  await expect(editor).toHaveValue("我会对照变更前后的错误率，再观察十分钟确认恢复。");
  await expect(panel.getByText("验证时长清楚")).toBeVisible();
  await coach.click();
  await expect(reply).toHaveValue("V2 草稿");
  await page.getByRole("button", {name:"选择版本 V3"}).click();
  await expect(reply).toHaveValue("");
  await analysis.click();
  await expect(panel.getByRole("button", {name:"分析此版本"})).toHaveCount(0);
  await expect(panel.getByText("验证时长清楚")).toBeVisible();
  await expect(page.getByRole("button", {name:"选择版本 V4"})).toHaveCount(0);
  const adoption = page.waitForResponse(r => r.url().endsWith("/report/polish") && r.request().postDataJSON().action === "adopt");
  await page.getByRole("button", {name:"采用版本"}).click();
  expect((await adoption).status()).toBe(200);
  await page.reload();
  await page.getByRole("tab", { name: "逐题" }).click();
  await page.getByRole("tab", {name:"容量治理"}).click();
  await expect(turn).toContainText("我会先对照变更前后的错误率，并观察十分钟。");
  await expect(turn).toContainText(FIRST_TOPIC_ANSWER);
  const after = (await (await request.get(reportUrl)).json()).report;
  expect(after.summary).toEqual(before.summary);
  expect(after.questions[0].prompts[0].polish.adoptedVersion).toBe(3);
  expect(after.questions[0].prompts[1].polish).toBeUndefined();
});

test("keeps a failed report on the ended round and retries it", async ({
  page,
  request
}) => {
  await configureRoute(request);
  const resume = await request.post(`${baseURL}/api/resumes`, {
    data: {
      markdown: "# 合成候选人\n\nE2E_REPORT_FAILURE\n- 交易系统容量治理",
      name: "报告重试简历",
      requestId: "e2e-report-failure-resume"
    }
  });
  expect(resume.status()).toBe(201);

  await page.goto(`${baseURL}/#/resumes`);
  await page.getByRole("button", { name: "开始模拟" }).click();
  await page
    .getByLabel("目标岗位")
    .fill("E2E_REPORT_FAILURE 报告重试 SRE");
  await page
    .getByLabel("职位描述")
    .fill("负责合成交易系统的稳定性、容量与故障响应。");
  await page.getByRole("button", { name: "开始面试" }).click();
  await page
    .getByLabel("回答")
    .fill("八年合成交易系统 SRE 经验。");
  await page.getByRole("button", { name: "提交回答" }).click();
  await expect(page.getByTestId("interview-question")).toContainText("容量治理");
  await finishRound(page);

  await expect(page.getByText("报告生成失败")).toBeVisible();
  await expect(page.getByText("已提交的回答仍然保留")).toBeVisible();
  await page.getByRole("button", { name: "重试报告" }).click();
  await expect(page.getByText("报告已就绪")).toBeVisible();
  await expect(page.getByText("已答大题均分")).toBeVisible();
});

test("recovers automatically after one transient report poll failure", async ({
  page,
  request
}) => {
  await configureRoute(request);
  const resume = await request.post(`${baseURL}/api/resumes`, {
    data: {
      markdown: "# 合成候选人\n\n- 交易系统容量治理",
      name: "轮询恢复简历",
      requestId: "e2e-report-poll-resume"
    }
  });
  expect(resume.status()).toBe(201);

  await page.goto(`${baseURL}/#/resumes`);
  await page.getByRole("button", { name: "开始模拟" }).click();
  await page
    .getByLabel("目标岗位")
    .fill("E2E_REPORT_POLLING 轮询恢复 SRE");
  await page
    .getByLabel("职位描述")
    .fill("负责合成交易系统的稳定性与容量。");
  await page.getByRole("button", { name: "开始面试" }).click();

  let reportGets = 0;
  let failedPolls = 0;
  await page.route("**/api/rounds/*/report", async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    reportGets += 1;
    if (reportGets === 2 && failedPolls === 0) {
      failedPolls += 1;
      await route.abort("failed");
      return;
    }
    await route.continue();
  });

  await finishRound(page);
  await expect(page.getByText("报告已就绪")).toBeVisible({
    timeout: 10_000
  });
  expect(failedPolls).toBe(1);
});

for (const choice of ["all", "current", "stop"] as const) {
  test(`overtime decision: ${choice}`, async ({ page, request }) => {
    await configureRoute(request);
    await request.post(`${baseURL}/api/resumes`, {
      data: { markdown: "# 合成候选人\n\n- 容量治理", name: "时长验收", requestId: `overtime-${choice}` }
    });
    await page.goto(`${baseURL}/#/resumes`);
    await page.getByRole("button", { name: "开始模拟" }).click();
    await page.getByLabel("目标岗位").fill("时长验收 SRE");
    await page.getByRole("button", { name: "开始面试" }).click();
    await page.getByLabel("回答").fill("我负责交易系统稳定性。");
    await page.getByRole("button", { name: "提交回答" }).click();
    await expect(page.getByTestId("interview-question")).toContainText("容量治理");
    await page.getByLabel("回答").fill("定位时我先看最近一次变更，再核对错误率和延迟。");
    await page.getByRole("button", { name: "提交回答" }).click();
    await expect(page.getByTestId("interview-question")).toContainText("验证结果");

    // Advance only this synthetic round, leaving the shared fixture clock untouched.
    const id = decodeURIComponent(new URL(page.url()).hash.split("/")[2]!);
    const db = new DatabaseSync(join(resolveE2eDataDirectory().path, "interviewall.sqlite"));
    try {
      expect(db.prepare("UPDATE interview_rounds SET timing_started_at = timing_started_at - 3600000 WHERE id = ?")
        .run(id).changes).toBe(1);
    } finally {
      db.close();
    }
    await page.reload();
    const dialog = page.getByRole("dialog", { name: /已面试 60 分钟/ });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: /^强制中断/ }).click();
    await page.getByRole("button", { name: "返回选择" }).click();
    await expect(dialog).toBeVisible();
    if (choice === "stop") {
      await dialog.getByRole("button", { name: /^强制中断/ }).click();
      await page.getByRole("button", { name: "确认强制中断" }).click();
    } else {
      await dialog.getByRole("button", { name: choice === "all" ? /^继续答完/ : /^答完当前题/ }).click();
      await expect(dialog).toHaveCount(0);
      await page.reload();
      await expect(page.getByTestId("interview-question")).toContainText("验证结果");
      await expect(dialog).toHaveCount(0);
      await page.getByLabel("回答").fill("我用恢复指标连续观察十分钟，并用回滚验证边界。");
      await page.getByRole("button", { name: "提交回答" }).click();
      if (choice === "all") {
        await expect(page.getByTestId("interview-question")).toContainText("故障处置");
        return;
      }
    }
    await expect(page.getByRole("heading", { name: "本轮复盘" })).toBeVisible();
    const detail = await (await request.get(`${baseURL}/api/rounds/${id}`)).json();
    expect(detail.plan.topics).toHaveLength(1);
    expect(detail.answers).toHaveLength(choice === "stop" ? 2 : 3);
    const extras = page.locator("details").filter({ hasText: "更多问题" });
    await expect(extras.locator("li").first()).toBeHidden();
    await extras.locator("summary").click();
    await expect(extras.locator("li")).toHaveCount(choice === "stop" ? 6 : 5);
    await expect(extras.getByText("故障处置", { exact: true })).toBeVisible();
    await expect(extras.getByText(/你如何验证结果/)).toHaveCount(choice === "stop" ? 1 : 0);
    await extras.locator("summary").click();
    await expect(extras.locator("li").first()).toBeHidden();
  });
}
