import { createServer, type Server } from "node:http";
import {
  expect,
  test,
  type APIRequestContext,
  type Page
} from "@playwright/test";

import type { RoundDetail, VoiceDraft } from "../../packages/contracts/src/index.js";
import {
  installMediaCaptureProbe,
  waitForCapturedMedia
} from "./media-capture.js";
import { confirmRoundAction } from "./round-actions.js";

interface VoiceRound {
  roundId: string;
  interviewId: string;
  promptId: string;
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
  const currentResponse = await request.get(`${baseURL}/api/speech/settings`);
  expect(currentResponse.status()).toBe(200);
  const current = (await currentResponse.json()) as {
    asr: {
      connections: Array<{
        id: string;
        kind: string;
        name: string;
      }>;
    };
  };
  const existing = current.asr.connections.find(
    (connection) => connection.kind === "local"
  );
  const response = await request.post(`${baseURL}/api/speech/connections`, {
    data: {
      category: "asr",
      enabled: true,
      ...(existing ? { id: existing.id } : {}),
      kind: "local",
      local: {
        backend: "whisper_http",
        endpoint,
        language: "zh",
        timeoutMs: 5_000
      },
      name: existing?.name ?? "E2E 本地转写"
    }
  });
  expect(response.status()).toBe(200);
  const saved = (await response.json()) as {
    asr: {
      connections: Array<{
        id: string;
        kind: string;
      }>;
    };
  };
  const local = saved.asr.connections.find(
    (connection) => connection.kind === "local"
  );
  expect(local).toBeDefined();
  const ordered = await request.put(`${baseURL}/api/speech/order`, {
    data: {
      category: "asr",
      fallback: false,
      ids: [
        local!.id,
        ...saved.asr.connections
          .filter((connection) => connection.id !== local!.id)
          .map((connection) => connection.id)
      ]
    }
  });
  expect(ordered.status()).toBe(200);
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
  throw new Error(`Round did not expose the expected prompt: ${JSON.stringify(detail)}`);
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
  const roundPayload = (await round.json()) as RoundDetail;
  const current = await waitForCurrentPrompt(
    request,
    baseURL,
    roundPayload.id,
    "intro"
  );
  return {
    roundId: roundPayload.id,
    interviewId: interviewPayload.id,
    promptId: current.currentPrompt!.id
  };
}

async function startVoiceRecording(page: Page) {
  await page.getByRole("button", { name: "语音回答", exact: true }).click();
  await installMediaCaptureProbe(page);
  await page.getByRole("button", { name: "开始录音" }).click();
  const stop = page.getByRole("button", { name: "停止并转写" });
  await expect(stop).toBeVisible();
  await waitForCapturedMedia(page);
  return stop;
}

async function holdResponse(
  page: Page,
  url: string | ((url: URL) => boolean),
  errorMessage?: string
) {
  const marker = `data-held-${crypto.randomUUID()}`;
  await page.addInitScript((attribute) => {
    const json = Response.prototype.json;
    Response.prototype.json = async function () {
      const value: unknown = await json.call(this);
      if (this.headers.get("x-fixture-response") === attribute) {
        // Wait for the route's JSON consumers and their React updates to run.
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            document.documentElement.setAttribute(attribute, "");
          });
        });
      }
      return value;
    };
  }, marker);

  let markCaptured!: () => void;
  const captured = new Promise<void>((resolve) => {
    markCaptured = resolve;
  });
  let releaseResponse!: () => void;
  const released = new Promise<void>((resolve) => {
    releaseResponse = resolve;
  });
  let held = false;
  await page.route(url, async (route) => {
    // Keep interception enabled while a different handler has a route on hold.
    if (held) {
      await route.fallback();
      return;
    }
    held = true;
    const response = errorMessage ? undefined : await route.fetch();
    markCaptured();
    await released;
    const headers = { ...response?.headers(), "x-fixture-response": marker };
    if (response) {
      await route.fulfill({ response, headers });
    } else {
      await route.fulfill({
        status: 503,
        headers,
        json: { error: { code: "FIXTURE_FAILURE", message: errorMessage } }
      });
    }
  });

  return {
    captured,
    async release() {
      releaseResponse();
      await expect(page.locator(`html[${marker}]`)).toHaveCount(1);
    }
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
  request,
  baseURL: testBaseURL
}) => {
  const baseURL = testBaseURL!;
  const asrEndpoint = await startAsrFixture();
  await configureVoice(request, baseURL, asrEndpoint);
  const created = await createVoiceRound(request, baseURL, "record");

  await page.goto(
    `${baseURL}/#/rounds/${encodeURIComponent(created.roundId)}`
  );
  await expect(
    page.getByText(
      "请用一分钟介绍最相关的项目、职责和结果。"
    )
  ).toBeVisible();
  const stop = await startVoiceRecording(page);
  await stop.click();

  const transcript = page.getByLabel("转写文字");
  await expect(transcript).toHaveValue(
    "这是由本地转写替身返回的合成回答。",
    { timeout: 15_000 }
  );
  let answerRequests = 0;
  await page.route(
    (url) => url.pathname.endsWith("/answer"),
    async (route) => {
      answerRequests += 1;
      await route.continue();
    }
  );
  await transcript.fill("   ");
  await transcript.press("Control+Enter");
  await expect.poll(() => answerRequests).toBe(0);
  await transcript.fill("手工校对后的合成语音回答。");
  await transcript.evaluate((element) => {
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
  const submitButton = page.getByRole("button", {
    name: "确认并提交语音回答"
  });
  const actionAlignment = await page.locator(".voice-actions").evaluate(
    (actions) => {
      const button = actions.querySelector(".button--primary");
      const actionBounds = actions.getBoundingClientRect();
      const buttonBounds = button?.getBoundingClientRect();
      return {
        gap:
          buttonBounds === undefined
            ? Number.POSITIVE_INFINITY
            : actionBounds.right - buttonBounds.right,
        justifyContent: getComputedStyle(actions).justifyContent
      };
    }
  );
  expect(["flex-end", "flow-end"]).toContain(
    actionAlignment.justifyContent
  );
  expect(actionAlignment.gap).toBeLessThan(2);
  await expect(submitButton).toBeVisible();
  await transcript.press("Control+Enter");
  await expect.poll(() => answerRequests).toBe(1);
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

test("rejects an empty capture without uploading and makes recording usable again", async ({
  page,
  request,
  baseURL: testBaseURL
}) => {
  const baseURL = testBaseURL!;
  await configureVoice(request, baseURL, await startAsrFixture());
  const created = await createVoiceRound(request, baseURL, "empty-capture");

  await page.addInitScript(() => {
    class EmptyMediaRecorder extends EventTarget {
      static isTypeSupported(): boolean {
        return true;
      }

      mimeType = "audio/webm";
      state: RecordingState = "inactive";

      start(): void {
        this.state = "recording";
      }

      stop(): void {
        if (this.state === "inactive") {
          return;
        }
        this.state = "inactive";
        queueMicrotask(() => {
          this.dispatchEvent(
            new BlobEvent("dataavailable", {
              data: new Blob([], { type: this.mimeType })
            })
          );
          this.dispatchEvent(new Event("stop"));
        });
      }
    }

    Object.defineProperty(window, "MediaRecorder", {
      configurable: true,
      value: EmptyMediaRecorder
    });
  });

  let uploadRequests = 0;
  await page.route(
    (url) => url.pathname.endsWith("/recordings"),
    async (route) => {
      if (route.request().method() === "POST") {
        uploadRequests += 1;
      }
      await route.continue();
    }
  );

  await page.goto(
    `${baseURL}/#/rounds/${encodeURIComponent(created.roundId)}`
  );
  await expect(
    page.getByText("请用一分钟介绍最相关的项目、职责和结果。")
  ).toBeVisible();
  await page.getByRole("button", { name: "语音回答", exact: true }).click();
  await page.getByRole("button", { name: "开始录音" }).click();
  await page.getByRole("button", { name: "停止并转写" }).click();

  await expect(page.getByRole("alert")).toContainText(
    "未捕获到有效音频，请重新录音。"
  );
  await expect(
    page.getByRole("button", { name: "开始录音" })
  ).toBeEnabled();
  await expect(
    page.getByRole("button", { name: "重试上传" })
  ).toHaveCount(0);
  await expect.poll(() => uploadRequests).toBe(0);
});

test("shows microphone refusal and lets the same prompt fall back to text", async ({
  page,
  request,
  baseURL: testBaseURL
}) => {
  const baseURL = testBaseURL!;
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
  await page.getByRole("button", { name: "语音回答", exact: true }).click();
  await page.getByRole("button", { name: "开始录音" }).click();
  await expect(page.getByRole("alert")).toContainText("无法使用麦克风");
  await page.getByRole("button", { name: "改用文字回答" }).click();
  await page
    .getByRole("textbox", { name: "回答", exact: true })
    .fill("麦克风拒绝后改用文字提交的合成回答。");
  await page.getByRole("button", { name: "提交回答" }).click();
  await expect(page.getByTestId("interview-question")).toContainText(
    "容量治理"
  );
});

test("ignores microphone permission that resolves after switching to text", async ({
  page,
  request,
  baseURL: testBaseURL
}) => {
  const baseURL = testBaseURL!;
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
  await page.getByRole("button", { name: "语音回答", exact: true }).click();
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
    .getByRole("textbox", { name: "回答", exact: true })
    .fill("权限迟到后改用文字提交的合成回答。");
  await page.getByRole("button", { name: "提交回答" }).click();
  await expect(page.getByTestId("interview-question")).toContainText(
    "容量治理"
  );
});

test("follows an existing transcription and recovers one transient poll failure", async ({
  page,
  request,
  baseURL: testBaseURL
}) => {
  const baseURL = testBaseURL!;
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
  await page.getByRole("button", { name: "语音回答", exact: true }).click();
  await expect(page.getByText("正在转写…")).toBeVisible();
  await expect(page.getByLabel("转写文字")).toHaveValue(
    "轮询恢复后的合成转写。",
    { timeout: 10_000 }
  );
  expect(reads).toBeGreaterThanOrEqual(2);
});

test("invalidates a resumed transcription poll when a new recording replaces the draft", async ({
  page,
  request,
  baseURL: testBaseURL
}) => {
  const baseURL = testBaseURL!;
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
  await page.getByRole("button", { name: "语音回答", exact: true }).click();
  await expect(page.getByText("正在转写…")).toBeVisible();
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
  request,
  baseURL: testBaseURL
}) => {
  const baseURL = testBaseURL!;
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
  const answer = page.getByRole("textbox", { name: "回答", exact: true });
  await expect(answer).toBeEnabled({ timeout: 5_000 });
  await expect(
    page.getByRole("button", { name: "语音回答", exact: true })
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
  request,
  baseURL: testBaseURL
}) => {
  const baseURL = testBaseURL!;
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
  const voiceMode = page.getByRole("button", { name: "语音回答", exact: true });
  await expect(voiceMode).toBeDisabled();
  const retry = page.getByRole("button", { name: "重试记录题目展示" });
  await expect(retry).toBeVisible();
  await retry.click();
  await expect(voiceMode).toBeEnabled();

  await page.getByRole("button", { name: "暂停计时" }).click();
  await expect(page.getByRole("textbox", { name: "回答", exact: true })).toBeDisabled();
  await expect(voiceMode).toBeDisabled();
});

test("disables voice recording before the prompt is shown and while paused", async ({
  page,
  request,
  baseURL: testBaseURL
}) => {
  const baseURL = testBaseURL!;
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
  const voiceMode = page.getByRole("button", { name: "语音回答", exact: true });
  await expect(voiceMode).toBeDisabled();
  await expect(voiceMode).toBeEnabled({ timeout: 5_000 });
  await voiceMode.click();
  const start = page.getByRole("button", { name: "开始录音" });
  await expect(start).toBeEnabled();

  await page.getByRole("button", { name: "暂停计时" }).click();
  await expect(start).toBeDisabled();
});

for (const action of ["answer", "skip"] as const) {
  test(`keeps the next prompt and its draft after a delayed show and ${action}`, async ({
    page,
    request,
    baseURL
  }) => {
    const { roundId, promptId: introId } = await createVoiceRound(request, baseURL!, `late-show-${action}`);
    let promptId = introId;
    if (action === "skip") {
      const intro = await request.post(`/api/rounds/${roundId}/prompts/${introId}/answer`, {
        data: {
          requestId: "e2e-late-show-skip-intro",
          input: { mode: "text" },
          text: "用于开始主问题的合成自我介绍。"
        }
      });
      expect(intro.ok()).toBeTruthy();
      promptId = (
        await waitForCurrentPrompt(
          request,
          baseURL!,
          roundId,
          "question"
        )
      ).currentPrompt!.id;
    }
    const heldShow = await holdResponse(page, `**/api/rounds/${roundId}/prompts/${promptId}/show`);
    await page.goto(`/#/rounds/${roundId}`);
    await heldShow.captured;

    const answer = page.getByRole("textbox", { name: "回答", exact: true });
    const voiceMode = page.getByRole("button", { name: "语音回答", exact: true });
    await expect(voiceMode).toBeDisabled();
    if (action === "answer") {
      await answer.fill("已提交的合成自我介绍。");
      await page.getByRole("button", { name: "提交回答" }).click();
    } else {
      await confirmRoundAction(page, "跳过本题");
    }

    const nextPrompt = page.getByTestId("interview-question");
    const expectedTopic = action === "answer" ? "容量治理" : "故障处置";
    await expect(nextPrompt).toContainText(expectedTopic);
    await expect(voiceMode).toBeEnabled();
    await answer.fill("下一题尚未提交的合成草稿。");
    await heldShow.release();

    await expect(nextPrompt).toContainText(expectedTopic, { timeout: 2_000 });
    await expect(answer).toHaveValue("下一题尚未提交的合成草稿。");
  });
}

test("keeps paused controls disabled when a prior show completes", async ({
  page,
  request,
  baseURL
}) => {
  const { roundId, promptId } = await createVoiceRound(request, baseURL!, "late-show-pause");
  const heldShow = await holdResponse(page, `**/api/rounds/${roundId}/prompts/${promptId}/show`);
  await page.goto(`/#/rounds/${roundId}`);
  await heldShow.captured;
  await page.getByRole("button", { name: "暂停计时" }).click();
  const resume = page.getByRole("button", { name: "继续计时" });
  await expect(resume).toBeEnabled();

  await heldShow.release();

  await expect(resume).toBeEnabled({ timeout: 2_000 });
  await expect(page.getByRole("textbox", { name: "回答", exact: true })).toBeDisabled();
  const voiceMode = page.getByRole("button", { name: "语音回答", exact: true });
  await expect(voiceMode).toBeDisabled();
  await resume.click();
  await expect(voiceMode).toBeEnabled();
});

test("ignores a show while pause is pending and recovers the voice gate if pause fails", async ({
  page,
  request,
  baseURL
}) => {
  const { roundId, promptId } = await createVoiceRound(request, baseURL!, "late-show-pause-request");
  const heldShow = await holdResponse(page, `**/api/rounds/${roundId}/prompts/${promptId}/show`);
  const heldPause = await holdResponse(page, `**/api/rounds/${roundId}/pause`, "synthetic pause failure");
  await page.goto(`/#/rounds/${roundId}`);
  await heldShow.captured;
  await page.getByRole("button", { name: "暂停计时" }).click();
  await heldPause.captured;

  await heldShow.release();
  const voiceMode = page.getByRole("button", { name: "语音回答", exact: true });
  await expect(voiceMode).toBeDisabled({ timeout: 2_000 });
  await heldPause.release();
  await expect(page.getByRole("alert")).toHaveText("synthetic pause failure");
  await expect(voiceMode).toBeEnabled();
});

test("keeps a newer unshown prompt free of an older show error", async ({
  page,
  request,
  baseURL
}) => {
  const { roundId, promptId } = await createVoiceRound(request, baseURL!, "late-show-failure");
  const oldPath = `/api/rounds/${roundId}/prompts/${promptId}/show`;
  const oldShow = await holdResponse(page, `**${oldPath}`, "synthetic stale show failure");
  const newShow = await holdResponse(page, (url) =>
    url.pathname.startsWith(`/api/rounds/${roundId}/prompts/`) &&
    url.pathname.endsWith("/show") && url.pathname !== oldPath
  );
  await page.goto(`/#/rounds/${roundId}`);
  await oldShow.captured;
  const answer = page.getByRole("textbox", { name: "回答", exact: true });
  await answer.fill("展示失败响应到达前提交的合成回答。");
  await page.getByRole("button", { name: "提交回答" }).click();
  await newShow.captured;
  await expect(page.getByTestId("interview-question")).toContainText("容量治理");
  await answer.fill("第二题合成草稿。");

  await oldShow.release();
  await expect(page.getByRole("button", { name: "重试记录题目展示" })).toHaveCount(0, { timeout: 2_000 });
  await expect(answer).toHaveValue("第二题合成草稿。");
  await newShow.release();
  await expect(page.getByRole("button", { name: "语音回答", exact: true })).toBeEnabled();
});

test("keeps the voice gate open when a stale generation poll arrives after show", async ({
  page,
  request,
  baseURL
}) => {
  const { roundId } = await createVoiceRound(request, baseURL!, "late-round-poll");
  const roundURL = `**/api/rounds/${roundId}`;
  const heldPoll = await holdResponse(page, roundURL);
  await page.route(roundURL, async (route) => {
    const response = await route.fetch();
    const detail = (await response.json()) as RoundDetail;
    await route.fulfill({
      response,
      json: {
        ...detail,
        currentPrompt: null,
        status: "generating",
        generation: { ...detail.generation, stage: "question", status: "in_flight" }
      }
    });
  }, { times: 1 });

  await page.goto(`/#/rounds/${roundId}`);
  await expect(page.getByText("正在准备开场问题…")).toBeVisible();
  await heldPoll.captured;
  const voiceMode = page.getByRole("button", { name: "语音回答", exact: true });
  await expect(voiceMode).toBeEnabled();

  await heldPoll.release();
  await expect(voiceMode).toBeEnabled({ timeout: 2_000 });
});

const asrText = "这是由本地转写替身返回的合成回答。";

async function openReadyVoiceDraft(page: Page, roundId: string) {
  await page.goto(`/#/rounds/${roundId}`);
  const stop = await startVoiceRecording(page);
  await stop.click();
  await expect(page.getByLabel("转写文字")).toHaveValue(asrText, {
    timeout: 15_000
  });
}

for (const action of ["save", "discard", "switch to text"] as const) {
  test(`keeps Stop available when a delayed ${action} completes during Re-record`, async ({
    page,
    request,
    baseURL
  }) => {
    await configureVoice(request, baseURL!, await startAsrFixture());
    const { roundId, promptId } = await createVoiceRound(request, baseURL!, `late-draft-${action}`);
    const draftPath = `/api/rounds/${roundId}/prompts/${promptId}/recordings`;
    const heldDraft = await holdResponse(page, `**/api/voice-drafts/*/${action === "save" ? "transcript" : "discard"}`);
    await openReadyVoiceDraft(page, roundId);
    const stop = page.getByRole("button", { name: "停止并转写" });
    const transcript = page.getByLabel("转写文字");
    const list = await request.get(draftPath);
    const original = ((await list.json()) as { drafts: VoiceDraft[] }).drafts[0]!;

    if (action === "save") {
      await transcript.fill("正在保存的合成校对文字。");
      await page.getByRole("button", { name: "保存校对" }).click();
    } else if (action === "discard") {
      page.once("dialog", (dialog) => void dialog.accept());
      await page.getByRole("button", { name: "放弃录音" }).click();
    } else {
      await page.getByRole("button", { name: "改用文字回答" }).click();
    }
    await heldDraft.captured;
    const persisted = await request.get(`/api/voice-drafts/${original.id}`);
    expect(persisted.ok()).toBeTruthy();
    expect(await persisted.json()).toMatchObject(action === "save"
      ? { status: "ready", transcript: "正在保存的合成校对文字。" }
      : { status: "discarded", audioAvailable: false });

    await page.getByRole("button", { name: "重新录音" }).click();
    await expect(stop).toBeVisible();
    await heldDraft.release();

    await expect(stop).toBeVisible({ timeout: 2_000 });
    await waitForCapturedMedia(page);
    await stop.click();
    await expect(page.getByRole("button", { name: "重新录音" })).toBeEnabled();
    await expect(transcript).toHaveValue(asrText, { timeout: 15_000 });
    const replacement = await request.get(draftPath);
    const { drafts } = (await replacement.json()) as { drafts: VoiceDraft[] };
    expect(drafts.some((draft) => draft.id !== original.id && draft.status === "ready")).toBe(true);
  });
}

test("recovers the current prompt after Skip conflicts with a committed voice answer", async ({
  page,
  request,
  baseURL
}) => {
  await configureVoice(request, baseURL!, await startAsrFixture());
  const { roundId, promptId: introId } = await createVoiceRound(request, baseURL!, "late-voice-skip");
  const roundPath = `/api/rounds/${roundId}`;
  const intro = await request.post(`${roundPath}/prompts/${introId}/answer`, {
    data: {
      requestId: "e2e-late-voice-skip-intro",
      input: { mode: "text" },
      text: "用于开始主问题的合成自我介绍。"
    }
  });
  expect(intro.ok()).toBeTruthy();
  const promptId = (
    await waitForCurrentPrompt(
      request,
      baseURL!,
      roundId,
      "question"
    )
  ).currentPrompt!.id;
  const promptPath = `${roundPath}/prompts/${promptId}`;
  const heldAnswer = await holdResponse(page, `**${promptPath}/answer`);
  await openReadyVoiceDraft(page, roundId);
  const question = page.getByTestId("interview-question");
  await expect(question).toContainText("容量治理");

  await page.getByRole("button", { name: "确认并提交语音回答" }).click();
  await heldAnswer.captured;
  const conflict = page.waitForResponse(`**${promptPath}/skip`);
  await confirmRoundAction(page, "跳过本题");
  const skipped = await conflict;
  expect(skipped.status()).toBe(409);
  expect(await skipped.json()).toMatchObject({ error: { code: "PROMPT_NOT_CURRENT" } });
  const alert = page.getByRole("alert");
  await expect(alert).toHaveText("Only the current topic prompt can be skipped");
  await heldAnswer.release();

  await expect(question).toHaveText("你如何验证结果，而不只是完成动作？");
  await expect(alert).toHaveText("Only the current topic prompt can be skipped");
});

test("keeps the recorder busy after saving a correction for a pending voice answer", async ({
  page,
  request,
  baseURL
}) => {
  await configureVoice(request, baseURL!, await startAsrFixture());
  const { roundId, promptId } = await createVoiceRound(request, baseURL!, "late-voice-submit");
  const heldAnswer = await holdResponse(page, `**/api/rounds/${roundId}/prompts/${promptId}/answer`);
  await openReadyVoiceDraft(page, roundId);
  await page.getByLabel("转写文字").fill("提交前校对的合成语音回答。");
  await page.getByRole("button", { name: "确认并提交语音回答" }).click();
  await heldAnswer.captured;

  await expect(page.getByRole("button", { name: "重新录音" })).toHaveCount(0, { timeout: 2_000 });
  await heldAnswer.release();
  await expect(page.getByTestId("interview-question")).toContainText("容量治理");
});
