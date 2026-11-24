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
