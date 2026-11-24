import { createServer, type Server } from "node:http";
import { expect, test, type APIRequestContext } from "@playwright/test";

interface VoiceRound {
  roundId: string;
  interviewId: string;
}

const asrServers: Server[] = [];

async function startAsrFixture(): Promise<string> {
  const server = createServer((_request, response) => {
    response.writeHead(200, {
      "Content-Type": "application/json"
    });
    response.end(
      JSON.stringify({
        text: "这是由本地转写替身返回的合成回答。"
      })
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  asrServers.push(server);
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("ASR fixture did not expose an address");
  }
  return `http://127.0.0.1:${address.port}/inference`;
}

async function configureVoice(
  request: APIRequestContext,
  baseURL: string,
  endpoint: string
): Promise<void> {
  const response = await request.put(`${baseURL}/api/settings/voice`, {
    data: {
      backend: "whisper_http",
      endpoint,
      language: "zh",
      timeoutMs: 5_000
    }
  });
  expect(response.status()).toBe(200);
}

async function createVoiceRound(
  request: APIRequestContext,
  baseURL: string,
  suffix: string
): Promise<VoiceRound> {
  const resume = await request.post(`${baseURL}/api/resumes`, {
    data: {
      markdown:
        "# 合成候选人\n\n负责交易系统的稳定性、容量与故障响应。",
      name: `语音合成简历 ${suffix}`,
      requestId: `e2e-voice-resume-${suffix}`
    }
  });
  expect(resume.status()).toBe(201);
  const resumePayload = (await resume.json()) as { id: string };

  const interview = await request.post(`${baseURL}/api/interviews`, {
    data: {
      resumeId: resumePayload.id,
      role: `语音岗位 ${suffix}`,
      requestId: `e2e-voice-interview-${suffix}`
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
        requestId: `e2e-voice-round-${suffix}`
      }
    }
  );
  expect(round.status()).toBe(201);
  const roundPayload = (await round.json()) as { id: string };
  return {
    roundId: roundPayload.id,
    interviewId: interviewPayload.id
  };
}

test.afterEach(async () => {
  await Promise.all(
    asrServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error) {
              reject(error);
            } else {
              resolve();
            }
          });
          server.closeAllConnections();
        })
    )
  );
});

test("records with MediaRecorder, transcribes, edits, and submits a voice answer", async ({
  page,
  request
}) => {
  const baseURL = "http://127.0.0.1:4199";
  const asrEndpoint = await startAsrFixture();
  await configureVoice(request, baseURL, asrEndpoint);
  const created = await createVoiceRound(request, baseURL, "record");

  await page.goto(
    `${baseURL}/#/rounds/${encodeURIComponent(created.roundId)}`
  );
  await expect(
    page.getByText(
      "请先用一到两分钟做个自我介绍，重点说明与该岗位相关的经历、职责和代表性成果。"
    )
  ).toBeVisible();
  await page.getByRole("button", { name: "语音回答" }).click();
  await page.getByRole("button", { name: "开始录音" }).click();
  await expect(page.getByText("录音中")).toBeVisible();
  await page.waitForTimeout(350);
  await page.getByRole("button", { name: "停止并转写" }).click();

  const transcript = page.getByLabel("转写文字");
  await expect(transcript).toHaveValue(
    "这是由本地转写替身返回的合成回答。",
    { timeout: 15_000 }
  );
  await transcript.fill("手工校对后的合成语音回答。");
  await page
    .getByRole("button", { name: "确认并提交语音回答" })
    .click();
  await expect(page.getByTestId("interview-question")).toContainText(
    "容量治理"
  );

  const detailResponse = await request.get(
    `${baseURL}/api/rounds/${encodeURIComponent(created.roundId)}`
  );
  expect(detailResponse.status()).toBe(200);
  const detail = (await detailResponse.json()) as {
    answers: Array<{
      inputMode: string;
      text: string;
      timing: {
        mode: string;
        recordedMs: number;
        transcriptionMs: number;
      };
    }>;
  };
  expect(detail.answers[0]).toMatchObject({
    inputMode: "voice",
    text: "手工校对后的合成语音回答。",
    timing: {
      mode: "voice",
      transcriptionMs: expect.any(Number)
    }
  });
  expect(detail.answers[0]!.timing.recordedMs).toBeGreaterThan(0);
});

test("shows microphone refusal and lets the same prompt fall back to text", async ({
  page,
  request
}) => {
  const baseURL = "http://127.0.0.1:4199";
  const created = await createVoiceRound(request, baseURL, "denied");
  await page.addInitScript(() => {
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
      configurable: true,
      value: async () => {
        throw new DOMException("Permission denied", "NotAllowedError");
      }
    });
  });

  await page.goto(
    `${baseURL}/#/rounds/${encodeURIComponent(created.roundId)}`
  );
  await page.getByRole("button", { name: "语音回答" }).click();
  await page.getByRole("button", { name: "开始录音" }).click();
  await expect(page.getByRole("alert")).toContainText("无法使用麦克风");
  await page.getByRole("button", { name: "改用文字回答" }).click();
  await page
    .getByLabel("回答")
    .fill("麦克风拒绝后改用文字提交的合成回答。");
  await page.getByRole("button", { name: "提交回答" }).click();
  await expect(page.getByTestId("interview-question")).toContainText(
    "容量治理"
  );
});

test("ignores microphone permission that resolves after switching to text", async ({
  page,
  request
}) => {
  const baseURL = "http://127.0.0.1:4199";
  const created = await createVoiceRound(request, baseURL, "stale-mic");
  await page.addInitScript(() => {
    const originalGetUserMedia =
      navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    const originalStart = MediaRecorder.prototype.start;
    Object.defineProperty(window, "__recorderStartCount", {
      configurable: true,
      value: 0,
      writable: true
    });
    MediaRecorder.prototype.start = function (...args: []) {
      (window as typeof window & { __recorderStartCount: number })
        .__recorderStartCount += 1;
      return originalStart.apply(this, args);
    };
    Object.defineProperty(window, "__resolvePendingMicrophone", {
      configurable: true,
      value: () => {
        void originalGetUserMedia({ audio: true }).then((stream) => {
          (
            window as typeof window & {
              __finishPendingMicrophone: (value: MediaStream) => void;
            }
          ).__finishPendingMicrophone(stream);
        });
      }
    });
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
      configurable: true,
      value: () =>
        new Promise<MediaStream>((resolve) => {
          (
            window as typeof window & {
              __finishPendingMicrophone: (value: MediaStream) => void;
            }
          ).__finishPendingMicrophone = resolve;
        })
    });
  });

  await page.goto(
    `${baseURL}/#/rounds/${encodeURIComponent(created.roundId)}`
  );
  await page.getByRole("button", { name: "语音回答" }).click();
  await page.getByRole("button", { name: "开始录音" }).click();
  await expect(page.getByText("正在请求麦克风…")).toBeVisible();
  await page.getByRole("button", { name: "改用文字回答" }).click();
  await page.evaluate(() => {
    (
      window as typeof window & { __resolvePendingMicrophone: () => void }
    ).__resolvePendingMicrophone();
  });
  await page.waitForTimeout(500);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as typeof window & {
              __recorderStartCount: number;
            }
          ).__recorderStartCount
      )
    )
    .toBe(0);
  await page
    .getByLabel("回答")
    .fill("权限迟到后改用文字提交的合成回答。");
  await page.getByRole("button", { name: "提交回答" }).click();
  await expect(page.getByTestId("interview-question")).toContainText(
    "容量治理"
  );
});

test("follows an existing transcription and recovers one transient poll failure", async ({
  page,
  request
}) => {
  const baseURL = "http://127.0.0.1:4199";
  const created = await createVoiceRound(request, baseURL, "follow-asr");
  const draft = {
    audioAvailable: true,
    audioBytes: 32_000,
    contentType: "audio/wav",
    createdAt: Date.now(),
    expiresAt: Date.now() + 86_400_000,
    id: "voice-follow-existing",
    lastError: null,
    promptId: "",
    recordingDurationMs: 1_000,
    requestId: "follow-existing",
    revision: 2,
    roundId: created.roundId,
    status: "transcribing",
    timings: {
      calibrationMs: 0,
      confirmationMs: 0,
      recordedMs: 1_000,
      recordingStartWaitMs: 500,
      transcriptionMs: 0,
      uploadMs: 100
    },
    transcript: "",
    updatedAt: Date.now()
  };
  const roundResponse = await request.get(
    `${baseURL}/api/rounds/${encodeURIComponent(created.roundId)}`
  );
  expect(roundResponse.status()).toBe(200);
  const round = (await roundResponse.json()) as {
    currentPrompt: { id: string };
  };
  draft.promptId = round.currentPrompt.id;

  let reads = 0;
  await page.route(
    `**/api/rounds/${created.roundId}/prompts/${round.currentPrompt.id}/recordings`,
    async (route) => {
      await route.fulfill({
        body: JSON.stringify({ drafts: [draft] }),
        contentType: "application/json",
        status: 200
      });
    }
  );
  await page.route("**/api/voice-drafts/voice-follow-existing", async (route) => {
    reads += 1;
    if (reads === 1) {
      await route.fulfill({
        body: JSON.stringify({
          error: {
            code: "TRANSIENT_POLL",
            message: "temporary fixture failure"
          }
        }),
        contentType: "application/json",
        status: 503
      });
      return;
    }
    await route.fulfill({
      body: JSON.stringify({
        ...draft,
        revision: 3,
        status: "ready",
        transcript: "轮询恢复后的合成转写。"
      }),
      contentType: "application/json",
      status: 200
    });
  });

  await page.goto(
    `${baseURL}/#/rounds/${encodeURIComponent(created.roundId)}`
  );
  await page.getByRole("button", { name: "语音回答" }).click();
  await expect(page.getByText("正在本机转写…")).toBeVisible();
  await expect(page.getByLabel("转写文字")).toHaveValue(
    "轮询恢复后的合成转写。",
    { timeout: 10_000 }
  );
  expect(reads).toBeGreaterThanOrEqual(2);
});

test("invalidates a resumed transcription poll when a new recording replaces the draft", async ({
  page,
  request
}) => {
  const baseURL = "http://127.0.0.1:4199";
  const created = await createVoiceRound(request, baseURL, "stale-follow");
  const draft = {
    audioAvailable: true,
    audioBytes: 32_000,
    contentType: "audio/wav",
    createdAt: Date.now(),
    expiresAt: Date.now() + 86_400_000,
    id: "voice-stale-follow",
    lastError: null,
    promptId: "",
    recordingDurationMs: 1_000,
    requestId: "stale-follow",
    revision: 2,
    roundId: created.roundId,
    status: "transcribing",
    timings: {
      calibrationMs: 0,
      confirmationMs: 0,
      recordedMs: 1_000,
      recordingStartWaitMs: 500,
      transcriptionMs: 0,
      uploadMs: 100
    },
    transcript: "",
    updatedAt: Date.now()
  };
  const roundResponse = await request.get(
    `${baseURL}/api/rounds/${encodeURIComponent(created.roundId)}`
  );
  expect(roundResponse.status()).toBe(200);
  const round = (await roundResponse.json()) as {
    currentPrompt: { id: string };
  };
  draft.promptId = round.currentPrompt.id;

  let releaseHeldRead: (() => void) | undefined;
  const heldRead = new Promise<void>((resolve) => {
    releaseHeldRead = resolve;
  });
  await page.route(
    `**/api/rounds/${created.roundId}/prompts/${round.currentPrompt.id}/recordings`,
    async (route) => {
      await route.fulfill({
        body: JSON.stringify({ drafts: [draft] }),
        contentType: "application/json",
        status: 200
      });
    }
  );
  await page.route("**/api/voice-drafts/voice-stale-follow", async (route) => {
    await heldRead;
    await route.fulfill({
      body: JSON.stringify({
        ...draft,
        revision: 3,
        status: "ready",
        transcript: "不应恢复的陈旧转写。"
      }),
      contentType: "application/json",
      status: 200
    });
  });
  await page.route(
    "**/api/voice-drafts/voice-stale-follow/discard",
    async (route) => {
      await route.fulfill({
        body: JSON.stringify({
          ...draft,
          audioAvailable: false,
          revision: 3,
          status: "discarded",
          transcript: ""
        }),
        contentType: "application/json",
        status: 200
      });
    }
  );

  await page.goto(
    `${baseURL}/#/rounds/${encodeURIComponent(created.roundId)}`
  );
  await page.getByRole("button", { name: "语音回答" }).click();
  await expect(page.getByText("正在本机转写…")).toBeVisible();
  page.once("dialog", (dialog) => void dialog.accept());
  await page.getByRole("button", { name: "放弃录音" }).click();
  await page.getByRole("button", { name: "开始录音" }).click();
  await expect(page.getByText("录音中")).toBeVisible();

  releaseHeldRead?.();
  await page.waitForTimeout(750);
  await expect(
    page.getByRole("button", { name: "停止并转写" })
  ).toBeVisible();
  await expect(page.getByText("不应恢复的陈旧转写。")).toHaveCount(0);
});

test("uses text fallback when the first prompt-show request fails", async ({
  page,
  request
}) => {
  const baseURL = "http://127.0.0.1:4199";
  const created = await createVoiceRound(request, baseURL, "show-text-fallback");
  await page.route(
    `**/api/rounds/${created.roundId}/prompts/*/show`,
    async (route) => {
      await route.fulfill({
        body: JSON.stringify({
          error: {
            code: "SHOW_RETRY",
            message: "synthetic prompt-show failure"
          }
        }),
        contentType: "application/json",
        status: 503
      });
    }
  );

  await page.goto(
    `${baseURL}/#/rounds/${encodeURIComponent(created.roundId)}`
  );
  const answer = page.getByLabel("回答");
  await expect(answer).toBeEnabled({ timeout: 5_000 });
  await expect(
    page.getByRole("button", { name: "语音回答" })
  ).toBeDisabled();
  await answer.fill("首次展示失败后仍可通过文字提交的合成回答。");
  await expect(
    page.getByRole("button", { name: "提交回答" })
  ).toBeEnabled();
  await page.getByRole("button", { name: "提交回答" }).click();
  await expect(page.getByTestId("interview-question")).toContainText(
    "容量治理"
  );
});

test("retries prompt show and keeps paused controls disabled", async ({
  page,
  request
}) => {
  const baseURL = "http://127.0.0.1:4199";
  const created = await createVoiceRound(request, baseURL, "show-retry");
  let showAttempts = 0;
  await page.route(
    `**/api/rounds/${created.roundId}/prompts/*/show`,
    async (route) => {
      showAttempts += 1;
      if (showAttempts === 1) {
        await route.fulfill({
          body: JSON.stringify({
            error: {
              code: "SHOW_RETRY",
              message: "synthetic first prompt-show failure"
            }
          }),
          contentType: "application/json",
          status: 503
        });
        return;
      }
      await route.continue();
    }
  );

  await page.goto(
    `${baseURL}/#/rounds/${encodeURIComponent(created.roundId)}`
  );
  const voiceMode = page.getByRole("button", { name: "语音回答" });
  await expect(voiceMode).toBeDisabled();
  const retry = page.getByRole("button", { name: "重试记录题目展示" });
  await expect(retry).toBeVisible();
  await retry.click();
  await expect(voiceMode).toBeEnabled();

  await page.getByRole("button", { name: "暂停计时" }).click();
  await expect(page.getByLabel("回答")).toBeDisabled();
  await expect(voiceMode).toBeDisabled();
});

test("disables voice recording before the prompt is shown and while paused", async ({
  page,
  request
}) => {
  const baseURL = "http://127.0.0.1:4199";
  const created = await createVoiceRound(request, baseURL, "record-gates");
  await page.route(
    `**/api/rounds/${created.roundId}/prompts/*/show`,
    async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      await route.continue();
    }
  );

  await page.goto(
    `${baseURL}/#/rounds/${encodeURIComponent(created.roundId)}`
  );
  const voiceMode = page.getByRole("button", { name: "语音回答" });
  await expect(voiceMode).toBeDisabled();
  await expect(voiceMode).toBeEnabled({ timeout: 5_000 });
  await voiceMode.click();
  const start = page.getByRole("button", { name: "开始录音" });
  await expect(start).toBeEnabled();

  await page.getByRole("button", { name: "暂停计时" }).click();
  await expect(start).toBeDisabled();
});
