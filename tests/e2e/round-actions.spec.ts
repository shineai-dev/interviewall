import { expect, test, type APIRequestContext } from "@playwright/test";

import type { RoundDetail } from "../../packages/contracts/src/index.js";
import { confirmRoundActionTwice } from "./round-actions.js";

interface FixtureRound {
  roundId: string;
  introPromptId: string;
}

async function waitForCurrentPrompt(
  request: APIRequestContext,
  baseURL: string,
  roundId: string,
  kind?: NonNullable<RoundDetail["currentPrompt"]>["kind"]
): Promise<RoundDetail> {
  const deadline = Date.now() + 8_000;
  let detail: RoundDetail | undefined;
  while (Date.now() < deadline) {
    const response = await request.get(
      `${baseURL}/api/rounds/${encodeURIComponent(roundId)}`
    );
    expect(response.status()).toBe(200);
    detail = (await response.json()) as RoundDetail;
    if (
      detail.currentPrompt !== null &&
      (kind === undefined || detail.currentPrompt.kind === kind)
    ) {
      return detail;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(
    `Round did not expose the expected prompt: ${JSON.stringify(detail)}`
  );
}

async function createRound(
  request: APIRequestContext,
  baseURL: string,
  suffix: string
): Promise<FixtureRound> {
  const connection = await request.put(
    `${baseURL}/api/settings/connections/e2e-api`,
    {
      data: {
        apiKey: "sk-e2e-never-display",
        defaultModel: "e2e-model",
        endpoint: "http://127.0.0.1:9/v1",
        kind: "api",
        models: ["e2e-model"],
        name: "确认交互验收模型"
      }
    }
  );
  expect(connection.status()).toBe(200);

  const resume = await request.post(`${baseURL}/api/resumes`, {
    data: {
      markdown:
        "# 合成候选人\n\n负责交易系统的稳定性、容量与故障响应。",
      name: `确认交互简历 ${suffix}`,
      requestId: `e2e-confirm-resume-${suffix}`
    }
  });
  expect(resume.status()).toBe(201);
  const resumePayload = (await resume.json()) as { id: string };

  const interview = await request.post(`${baseURL}/api/interviews`, {
    data: {
      resumeId: resumePayload.id,
      role: `确认交互岗位 ${suffix}`,
      requestId: `e2e-confirm-interview-${suffix}`
    }
  });
  expect(interview.status()).toBe(201);
  const interviewPayload = (await interview.json()) as { id: string };

  const round = await request.post(
    `${baseURL}/api/interviews/${interviewPayload.id}/rounds`,
    {
      data: {
        route: {
          connectionId: "e2e-api",
          model: "e2e-model"
        },
        ignoreHistory: false,
        requestId: `e2e-confirm-round-${suffix}`
      }
    }
  );
  expect(round.status()).toBe(201);
  const roundPayload = (await round.json()) as RoundDetail;
  const current = await waitForCurrentPrompt(
    request,
    baseURL,
    roundPayload.id
  );
  return {
    introPromptId: current.currentPrompt!.id,
    roundId: roundPayload.id
  };
}

test("cancels Skip without losing the draft, focus, or running clock and confirms once", async ({
  page,
  request,
  baseURL
}) => {
  const created = await createRound(request, baseURL!, "skip");
  const intro = await request.post(
    `${baseURL}/api/rounds/${created.roundId}/prompts/${created.introPromptId}/answer`,
    {
      data: {
        requestId: "e2e-confirm-skip-intro",
        input: { mode: "text" },
        text: "用于开始主问题的合成自我介绍。"
      }
    }
  );
  expect(intro.ok()).toBe(true);
  await waitForCurrentPrompt(request, baseURL!, created.roundId, "question");

  await page.goto(`/#/rounds/${created.roundId}`);
  const question = page.getByTestId("interview-question");
  await expect(question).toContainText("容量治理");

  const draft = page.getByLabel("回答");
  const preservedDraft = "取消跳过时仍保留的回答草稿。";
  await draft.fill(preservedDraft);
  await draft.focus();
  const clock = page.locator(".round-clock");
  const clockBeforeConfirmation = await clock.textContent();
  expect(clockBeforeConfirmation).not.toBeNull();

  let skipRequests = 0;
  const countSkipRequests = (pageRequest: import("@playwright/test").Request) => {
    if (
      pageRequest.method() === "POST" &&
      new URL(pageRequest.url()).pathname.endsWith("/skip")
    ) {
      skipRequests += 1;
    }
  };
  page.on("request", countSkipRequests);

  await page.getByRole("button", { name: "跳过本题" }).click();
  const confirmation = page.getByRole("group", { name: "跳过本题确认" });
  await expect(confirmation).toBeVisible();
  await expect(clock).not.toHaveText(clockBeforeConfirmation!, {
    timeout: 2_500
  });
  await confirmation
    .getByRole("button", { name: "取消跳过本题" })
    .click();
  await expect(draft).toHaveValue(preservedDraft);
  await expect(draft).toBeFocused();
  await expect(question).toContainText("容量治理");

  const skipped = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname.endsWith("/skip")
  );
  await confirmRoundActionTwice(page, "跳过本题");
  expect((await skipped).ok()).toBe(true);
  await expect.poll(() => skipRequests).toBe(1);
  await expect(question).not.toContainText("容量治理");
  page.off("request", countSkipRequests);
});

test("cancels Finish without losing the draft, focus, or running clock and confirms once", async ({
  page,
  request,
  baseURL
}) => {
  const created = await createRound(request, baseURL!, "finish");
  await page.goto(`/#/rounds/${created.roundId}`);
  await expect(
    page.getByText("请用一分钟介绍最相关的项目、职责和结果。")
  ).toBeVisible();

  const draft = page.getByLabel("回答");
  const preservedDraft = "结束本轮前取消时保留的回答草稿。";
  await draft.fill(preservedDraft);
  await draft.focus();
  const clock = page.locator(".round-clock");
  const clockBeforeConfirmation = await clock.textContent();
  expect(clockBeforeConfirmation).not.toBeNull();

  let finishRequests = 0;
  const countFinishRequests = (
    pageRequest: import("@playwright/test").Request
  ) => {
    if (
      pageRequest.method() === "POST" &&
      new URL(pageRequest.url()).pathname.endsWith("/finish")
    ) {
      finishRequests += 1;
    }
  };
  page.on("request", countFinishRequests);

  await page.getByRole("button", { name: "结束本轮" }).click();
  const confirmation = page.getByRole("group", { name: "结束本轮确认" });
  await expect(confirmation).toBeVisible();
  await expect(clock).not.toHaveText(clockBeforeConfirmation!, {
    timeout: 2_500
  });
  await confirmation
    .getByRole("button", { name: "取消结束本轮" })
    .click();
  await expect(draft).toHaveValue(preservedDraft);
  await expect(draft).toBeFocused();

  await confirmRoundActionTwice(page, "结束本轮");
  await expect(page.getByRole("heading", { name: "本轮复盘" })).toBeVisible();
  await expect.poll(() => finishRequests).toBe(1);
  page.off("request", countFinishRequests);
});
