import { readFileSync } from "node:fs";

import { expect, test } from "@playwright/test";

async function createRound(
  request: import("@playwright/test").APIRequestContext,
  baseURL: string
) {
  const resume = await request.post(`${baseURL}/api/resumes`, {
    data: {
      markdown:
        "# 自动朗读候选人\n\n- 负责交易系统容量治理\n- 负责故障处置",
      name: "自动朗读验收简历",
      requestId: "e2e-reading-resume"
    }
  });
  expect(resume.status()).toBe(201);
  const resumePayload = (await resume.json()) as { id: string };

  const interview = await request.post(`${baseURL}/api/interviews`, {
    data: {
      resumeId: resumePayload.id,
      role: "自动朗读验收岗位",
      requestId: "e2e-reading-interview"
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
        requestId: "e2e-reading-round"
      }
    }
  );
  expect(round.status()).toBe(201);
  const roundPayload = (await round.json()) as { id: string };
  return roundPayload.id;
}

test("reads, replays, remembers, and stops question audio before recording", async ({
  page,
  request,
  baseURL: testBaseURL
}) => {
  const baseURL = testBaseURL!;
  const connection = await request.put(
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
  expect(connection.status()).toBe(200);

  const speech = await request.post(`${baseURL}/api/speech/connections`, {
    data: {
      category: "tts",
      enabled: true,
      kind: "edge",
      name: "Edge 自动朗读",
      voice: "zh-CN-XiaoxiaoNeural"
    }
  });
  expect(speech.status()).toBe(200);

  const roundId = await createRound(request, baseURL);
  const audio = readFileSync(process.env.INTERVIEWALL_E2E_AUDIO_FILE!);
  const synthesisRequests: Array<{
    headers: Record<string, string>;
    text: string;
  }> = [];
  await page.route("**/api/speech/synthesize", async (route) => {
    synthesisRequests.push({
      headers: route.request().headers(),
      text: (route.request().postDataJSON() as { text: string }).text
    });
    await route.fulfill({
      body: audio,
      contentType: "audio/wav",
      status: 200
    });
  });
  await page.addInitScript(() => {
    const state = {
      pauseCount: 0,
      playCount: 0
    };
    Object.defineProperty(window, "__questionAudio", {
      configurable: true,
      value: state
    });
    HTMLMediaElement.prototype.play = async function () {
      state.playCount += 1;
    };
    HTMLMediaElement.prototype.pause = function () {
      state.pauseCount += 1;
    };
  });

  await page.goto(
    `${baseURL}/#/rounds/${encodeURIComponent(roundId)}`
  );
  await expect(page.getByText("自我介绍")).toBeVisible();
  await expect(page.locator(".prompt-panel h3")).toBeVisible();
  const questionSize = await page
    .locator(".prompt-panel h3")
    .evaluate((element) => Number.parseFloat(getComputedStyle(element).fontSize));
  expect(questionSize).toBeLessThanOrEqual(27);

  let answerRequests = 0;
  await page.route(
    (url) => url.pathname.endsWith("/answer"),
    async (route) => {
      answerRequests += 1;
      await route.continue();
    }
  );
  const answer = page.getByLabel("回答");
  await answer.fill("八年交易系统稳定性经验，负责容量治理和故障处置。");
  await answer.evaluate((element) => {
    element.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
        key: "Enter",
        keyCode: 229,
        which: 229
      })
    );
  });
  await expect.poll(() => answerRequests).toBe(0);
  await answer.press("Control+Enter");
  await expect.poll(() => answerRequests).toBe(1);
  await expect(page.getByTestId("interview-question")).toContainText(
    "容量治理"
  );

  const actionBar = page.locator(".answer-action-bar");
  await expect(actionBar).toBeVisible();
  await expect(actionBar.getByRole("button", { name: "提交回答" })).toBeVisible();
  await expect(actionBar.getByRole("button", { name: "跳过本题" })).toBeVisible();
  await expect(actionBar.getByRole("button", { name: "结束本轮" })).toBeVisible();

  const autoRead = page.getByLabel("自动朗读新题目");
  await expect(autoRead).toBeEnabled();
  await expect(autoRead).not.toBeChecked();
  await autoRead.check();
  await expect(page.getByText("正在朗读")).toBeVisible();
  await expect.poll(() => synthesisRequests.length).toBe(1);
  expect(synthesisRequests[0]?.text).toContain("容量治理");
  expect(synthesisRequests[0]?.headers["x-interviewall-request-id"]).toMatch(
    /^speech-/
  );
  expect(synthesisRequests[0]?.headers.origin).toBe(baseURL);

  await page.getByRole("button", { name: "重播题目" }).click();
  await expect(page.getByText("正在朗读")).toBeVisible();
  await expect.poll(() => synthesisRequests.length).toBe(1);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              __questionAudio: { playCount: number };
            }
          ).__questionAudio.playCount
      )
    )
    .toBe(2);

  await page.getByLabel("回答").fill("我用恢复指标和十分钟观测窗口验证结果。");
  const pausesBeforePromptChange = await page.evaluate(
    () =>
      (
        window as unknown as {
          __questionAudio: { pauseCount: number };
        }
      ).__questionAudio.pauseCount
  );
  await page.getByLabel("回答").press("Control+Enter");
  await expect(page.getByTestId("interview-question")).toContainText(
    "你如何验证结果"
  );
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              __questionAudio: { pauseCount: number };
            }
          ).__questionAudio.pauseCount
      )
    )
    .toBeGreaterThan(pausesBeforePromptChange);
  await expect.poll(() => synthesisRequests.length).toBe(2);

  await page.getByRole("button", { name: "语音回答" }).click();
  const pausesBeforeRecording = await page.evaluate(
    () =>
      (
        window as unknown as {
          __questionAudio: { pauseCount: number };
        }
      ).__questionAudio.pauseCount
  );
  await page.getByRole("button", { name: "开始录音" }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              __questionAudio: { pauseCount: number };
            }
          ).__questionAudio.pauseCount
      )
    )
    .toBeGreaterThan(pausesBeforeRecording);
  const manualRead = page.getByRole("button", { name: "朗读题目" });
  await expect(manualRead).toBeDisabled();
  const requestsBeforeAutoToggle = synthesisRequests.length;
  await autoRead.uncheck();
  await autoRead.check();
  await page.waitForTimeout(300);
  expect(synthesisRequests).toHaveLength(requestsBeforeAutoToggle);

  await page.reload();
  await expect(page.getByLabel("自动朗读新题目")).toBeChecked();
  await expect(page.getByText("正在朗读")).toBeVisible();
  const pausesBeforeNavigation = await page.evaluate(
    () =>
      (
        window as unknown as {
          __questionAudio: { pauseCount: number };
        }
      ).__questionAudio.pauseCount
  );
  await page.getByRole("button", { name: "返回" }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              __questionAudio: { pauseCount: number };
            }
          ).__questionAudio.pauseCount
      )
    )
    .toBeGreaterThan(pausesBeforeNavigation);
});
