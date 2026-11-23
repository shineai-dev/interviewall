import { expect, test } from "@playwright/test";

const baseURL = "http://127.0.0.1:4199";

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

async function completeFirstTopic(
  page: import("@playwright/test").Page
): Promise<void> {
  await page
    .getByLabel("回答")
    .fill("😀我先定位最近一次变更，再核对错误率和延迟。");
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
  page.once("dialog", (dialog) => void dialog.accept());
  await finishButton.click();
  await expect(reviewHeading).toBeVisible();
}

test("reviews raw answers with exact evidence and starts a selected retest", async ({
  page,
  request
}) => {
  await configureRoute(request);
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

  await page.getByRole("button", { name: "跳过本题" }).click();
  await finishRound(page);

  await expect(page.getByText("报告已就绪")).toBeVisible();
  await expect(page.getByText("已答主问题均分")).toBeVisible();
  await expect(
    page.locator(".report-stats").getByText("4.0", { exact: true })
  ).toBeVisible();
  await expect(page.getByText("覆盖率 1 / 6")).toBeVisible();
  await expect(
    page.locator(".report-dimensions").getByText("技术准确性")
  ).toBeVisible();
  await expect(
    page
      .getByRole("article", { name: "容量治理" })
      .getByText("😀我先定位最近一次变更，再核对错误率和延迟。", {
        exact: true
      })
  ).toBeVisible();
  await expect(
    page.getByRole("article", { name: "容量治理" }).locator("mark").first()
  ).toContainText("最近一次变更");

  const skipped = page.getByRole("article", { name: "故障处置" });
  await expect(skipped.getByText("跳过", { exact: true })).toBeVisible();
  await expect(skipped.getByText("参考答法")).toBeVisible();
  await expect(skipped.getByText("暂无分数")).toBeVisible();
  await page
    .getByRole("checkbox", { name: "选择重练 故障处置" })
    .check();

  const parentRoundId = decodeURIComponent(
    new URL(page.url()).hash.split("/")[2]!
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
  await page.reload();
  await expect(
    page.getByRole("checkbox", { name: "选择重练 故障处置" })
  ).toBeChecked();
  await page.getByRole("button", { name: "开始重练" }).click();

  await expect(page.getByText(/第 1 轮重练/)).toBeVisible();
  await expect(page.getByText("本轮使用简历 v2，父轮为 v1。")).toBeVisible();
  await expect(
    page.getByText(
      "请先用一到两分钟做个自我介绍，重点说明与该岗位相关的经历、职责和代表性成果。"
    )
  ).toHaveCount(0);
  await expect(page.getByTestId("interview-question")).toContainText("故障处置");
  const childRoundId = decodeURIComponent(
    new URL(page.url()).hash.split("/")[2]!
  );
  expect(childRoundId).not.toBe(parentRoundId);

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
  await expect(page.getByText("已答主问题均分")).toBeVisible();
});
