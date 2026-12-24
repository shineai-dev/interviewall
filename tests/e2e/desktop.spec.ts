import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  _electron as electron,
  expect,
  test,
  type APIRequestContext,
  type ElectronApplication,
  type Page
} from "@playwright/test";

import type {
  VoiceDraft,
  VoiceDraftListResponse
} from "../../packages/contracts/src/index.js";
import {
  installMediaCaptureProbe,
  waitForCapturedMedia
} from "./media-capture.js";
import { confirmRoundAction } from "./round-actions.js";

const baseURL = `http://127.0.0.1:${process.env.INTERVIEWALL_E2E_PORT ?? 4199}`;
const asrText = "这是由桌面端到端验收转写替身返回的合成回答。";
const asrServers: Server[] = [];
const temporaryDirectories: string[] = [];
const electronApplications: ElectronApplication[] = [];

async function reserveLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Port reservation did not expose an address");
  }
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
  return address.port;
}

async function startAsrFixture() {
  const wavPayloads: Buffer[] = [];
  const server = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        chunks.push(chunk as Buffer);
      }
      const form = await new Response(Uint8Array.from(Buffer.concat(chunks)), {
        headers: { "Content-Type": request.headers["content-type"] ?? "" }
      }).formData();
      const file = form.get("file");
      if (!(file instanceof File) || file.type !== "audio/wav") {
        throw new Error("Expected a WAV file in the ASR request");
      }
      wavPayloads.push(Buffer.from(await file.arrayBuffer()));

      if (wavPayloads.length === 1) {
        response.writeHead(503).end("Synthetic first-attempt ASR failure");
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ text: asrText }));
    } catch {
      response.writeHead(400).end("Invalid ASR fixture request");
    }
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
  return { endpoint: `http://127.0.0.1:${address.port}/inference`, wavPayloads };
}

async function configureSyntheticServices(
  request: APIRequestContext
): Promise<Buffer[]> {
  const route = await request.put(
    `${baseURL}/api/settings/connections/e2e-api`,
    {
      data: {
        apiKey: "sk-e2e-never-display",
        defaultModel: "e2e-model",
        endpoint: "http://127.0.0.1:9/v1",
        kind: "api",
        models: ["e2e-model"],
        name: "桌面验收模型"
      }
    }
  );
  expect(route.status()).toBe(200);

  const { endpoint, wavPayloads } = await startAsrFixture();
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
  const voice = await request.post(`${baseURL}/api/speech/connections`, {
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
      name: existing?.name ?? "E2E 桌面本地转写"
    }
  });
  expect(voice.status()).toBe(200);
  const saved = (await voice.json()) as {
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
  return wavPayloads;
}

async function createResumeInWeb(page: Page, name: string): Promise<string> {
  await page.goto(`${baseURL}/#/resumes`);
  await page.getByRole("button", { name: "新建简历" }).click();
  await page.getByLabel("简历名称").fill(name);
  await page
    .getByRole("textbox", { name: "Markdown 正文", exact: true })
    .fill(
      "# 合成候选人\n\n## 经历\n\n- 负责合成交易系统容量治理\n- 完成合成故障演练"
    );
  await page.getByRole("button", { name: "创建并保存 v1" }).click();
  await expect(page.getByText(`已创建「${name}」v1。`)).toBeVisible();

  const response = await page.request.get(`${baseURL}/api/resumes`);
  expect(response.status()).toBe(200);
  const payload = (await response.json()) as {
    resumes: Array<{ id: string; name: string }>;
  };
  const resume = payload.resumes.find((item) => item.name === name);
  expect(resume).toBeDefined();
  return resume!.id;
}

async function startRoundInWeb(page: Page, role: string): Promise<string> {
  await page.getByRole("button", { name: "开始模拟" }).click();
  await page.getByLabel("目标岗位").fill(role);
  await page
    .getByLabel("职位描述")
    .fill("负责合成交易系统的稳定性、容量和故障响应。");
  await page.getByRole("button", { name: "开始面试" }).click();
  await expect(
    page.getByText(
      "请用一分钟介绍最相关的项目、职责和结果。"
    )
  ).toBeVisible();
  return page.url();
}

async function recordAudio(page: Page): Promise<void> {
  await page.getByRole("button", { name: "语音回答", exact: true }).click();
  await installMediaCaptureProbe(page);
  await page.getByRole("button", { name: "开始录音" }).click();
  await expect(page.getByText("录音中")).toBeVisible();
  await waitForCapturedMedia(page);
  await page.getByRole("button", { name: "停止并转写" }).click();
}

async function saveV2InWeb(page: Page, resumeName: string): Promise<void> {
  await page.getByRole("tab", { name: "简历" }).click();
  await page
    .locator(".resume-list-item")
    .filter({ hasText: resumeName })
    .click();
  const editor = page.getByLabel("简历 Markdown 正文");
  await expect(editor).toHaveValue(
    "# 合成候选人\n\n## 经历\n\n- 负责合成交易系统容量治理\n- 完成合成故障演练"
  );
  await editor.fill(
    "# 合成候选人\n\n- 负责交易系统的可靠性与容量治理 v2"
  );
  await expect(editor).toHaveValue(
    "# 合成候选人\n\n- 负责交易系统的可靠性与容量治理 v2"
  );
  await page.getByRole("button", { name: "保存为新版本" }).click();
  await expect(page.getByText(/已保存为 v2/)).toBeVisible();
}

async function launchDesktop(
  origin: string,
  dataDir: string,
  options: { profileDirectory?: string } = {}
): Promise<{ application: ElectronApplication; page: Page }> {
  const audioFile = process.env.INTERVIEWALL_E2E_AUDIO_FILE;
  if (!audioFile) {
    throw new Error("INTERVIEWALL_E2E_AUDIO_FILE is required");
  }
  const profileDirectory =
    options.profileDirectory ??
    await mkdtemp(join(tmpdir(), "interviewall-electron-profile-"));
  if (options.profileDirectory === undefined) {
    temporaryDirectories.push(profileDirectory);
  }
  const application = await electron.launch({
    args: [
      `--user-data-dir=${profileDirectory}`,
      "--use-fake-device-for-media-stream",
      `--use-file-for-fake-audio-capture=${audioFile}`,
      "."
    ],
    cwd: process.cwd(),
    env: {
      ...process.env,
      ELECTRON_DISABLE_SECURITY_WARNINGS: "true",
      INTERVIEWALL_DATA_DIR: dataDir,
      INTERVIEWALL_ORIGIN: origin
    }
  });
  electronApplications.push(application);
  return {
    application,
    page: await application.firstWindow()
  };
}

async function waitForReport(
  request: APIRequestContext,
  roundId: string
): Promise<void> {
  await expect
    .poll(
      async () => {
        const response = await request.get(
          `${baseURL}/api/rounds/${encodeURIComponent(roundId)}`
        );
        if (!response.ok()) {
          return `HTTP ${response.status()}`;
        }
        const round = (await response.json()) as {
          report?: { status?: string };
        };
        return round.report?.status ?? "missing";
      },
      { timeout: 20_000 }
    )
    .toBe("ready");
}

async function finishRound(page: Page): Promise<void> {
  const finish = page.getByRole("button", { name: "结束本轮" });
  await expect(finish).toBeEnabled();
  await confirmRoundAction(page, "结束本轮");
  await expect(page.getByText("报告已就绪")).toBeVisible({
    timeout: 20_000
  });
}

test.afterEach(async () => {
  await Promise.all(
    electronApplications.splice(0).map(async (application) => {
      try {
        await application.close();
      } catch {
        return;
      }
    })
  );
  await Promise.all(
    asrServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        })
    )
  );
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true }))
  );
});

test("shares Web and Electron interview, voice, resume, retest, and trend state", async ({
  browser,
  request
}) => {
  test.setTimeout(120_000);
  const wavPayloads = await configureSyntheticServices(request);
  const web = await browser.newPage();
  const resumeName = `Web 与 Electron 共享验收简历 ${Date.now()}`;
  const resumeId = await createResumeInWeb(web, resumeName);
  const firstRoundUrl = await startRoundInWeb(web, "桌面共享 SRE");
  const firstRoundId = decodeURIComponent(
    new URL(firstRoundUrl).hash.split("/")[2]!
  );

  const upload = web.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname.endsWith("/recordings")
  );
  await recordAudio(web);
  const uploaded = await upload;
  expect(uploaded.status()).toBe(201);
  const originalDraft = (await uploaded.json()) as VoiceDraft;
  await expect(web.getByRole("alert")).toContainText("转写失败");
  await expect(
    web.getByRole("button", { name: "重试同一录音" })
  ).toBeEnabled();
  const draftUrl = `${baseURL}/api/voice-drafts/${originalDraft.id}`;
  const failedDraft = await request.get(draftUrl);
  expect(failedDraft.status()).toBe(200);
  expect(await failedDraft.json()).toMatchObject({
    id: originalDraft.id,
    audioAvailable: true,
    status: "failed"
  });
  expect(wavPayloads).toHaveLength(1);
  const originalWav = wavPayloads[0]!;
  expect(originalWav.length).toBeGreaterThan(44);
  expect(originalWav.toString("ascii", 0, 4)).toBe("RIFF");
  expect(originalWav.toString("ascii", 8, 12)).toBe("WAVE");
  await saveV2InWeb(web, resumeName);
  await web.goto(firstRoundUrl);

  const dataDir = process.env.INTERVIEWALL_E2E_DATA_DIR;
  if (!dataDir) {
    throw new Error("INTERVIEWALL_E2E_DATA_DIR is required");
  }
  const desktop = await launchDesktop(baseURL, dataDir);
  const runtimeNode = await desktop.application.evaluate(
    () => process.versions.node
  );
  expect(runtimeNode).toBe("24.22.3");

  const rendererIsolation = await desktop.page.evaluate(() => ({
    processType: typeof process,
    requireType: typeof require
  }));
  expect(rendererIsolation).toEqual({
    processType: "undefined",
    requireType: "undefined"
  });
  await expect(
    desktop.page.getByRole("tab", { name: "简历" })
  ).toBeVisible();
  let foreignRequests = 0;
  const foreign = createServer((_request, response) => {
    foreignRequests += 1;
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end("<!doctype html><title>foreign</title>");
  });
  await new Promise<void>((resolve, reject) => {
    foreign.once("error", reject);
    foreign.listen(0, "127.0.0.1", resolve);
  });
  const foreignAddress = foreign.address();
  if (foreignAddress === null || typeof foreignAddress === "string") {
    throw new Error("Foreign navigation fixture did not expose an address");
  }
  const foreignOrigin = `http://127.0.0.1:${foreignAddress.port}`;
  try {
    await expect(desktop.page).toHaveURL(`${baseURL}/#/home`);
    const trustedUrl = desktop.page.url();
    expect(new URL(trustedUrl).origin).toBe(baseURL);
    await desktop.page.evaluate((url) => {
      const link = document.createElement("a");
      link.href = url;
      link.id = "cross-origin-probe";
      link.textContent = "cross-origin-probe";
      document.body.append(link);
    }, foreignOrigin);
    await desktop.page
      .getByRole("link", { name: "cross-origin-probe" })
      .evaluate((link) => (link as HTMLAnchorElement).click());
    await desktop.page.waitForTimeout(250);
    expect(desktop.page.url()).toBe(trustedUrl);
    expect(foreignRequests).toBe(0);
  } finally {
    await new Promise<void>((resolve) => {
      foreign.closeAllConnections();
      foreign.close(() => resolve());
    });
  }
  const cameraPermission = await desktop.page.evaluate(async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: true });
      stream.getTracks().forEach((track) => track.stop());
      return "allowed";
    } catch {
      return "denied";
    }
  });
  expect(cameraPermission).toBe("denied");

  await desktop.page.goto(firstRoundUrl);
  await expect(
    desktop.page.getByText(
      "请用一分钟介绍最相关的项目、职责和结果。"
    )
  ).toBeVisible();
  await desktop.page.getByRole("button", { name: "语音回答", exact: true }).click();
  const retry = desktop.page.getByRole("button", { name: "重试同一录音" });
  await expect(retry).toBeEnabled();
  expect(wavPayloads).toHaveLength(1);
  const [retried] = await Promise.all([
    desktop.page.waitForResponse(
      (response) =>
        response.url() === `${draftUrl}/transcribe` &&
        response.request().method() === "POST"
    ),
    retry.click()
  ]);
  expect(retried.status()).toBe(200);
  expect(await retried.json()).toMatchObject({
    id: originalDraft.id,
    status: "ready"
  });
  await expect(desktop.page.getByLabel("转写文字")).toHaveValue(asrText);
  expect(wavPayloads).toHaveLength(2);
  expect(wavPayloads[1]!.equals(originalWav)).toBe(true);
  const persisted = await request.get(uploaded.url());
  expect(persisted.status()).toBe(200);
  const { drafts } = (await persisted.json()) as VoiceDraftListResponse;
  expect(drafts.map((draft) => draft.id)).toEqual([originalDraft.id]);
  await desktop.page
    .getByRole("button", { name: "确认并提交语音回答" })
    .click();

  await expect(
    desktop.page.getByTestId("interview-question")
  ).toContainText("容量治理");
  await recordAudio(desktop.page);
  await expect(desktop.page.getByLabel("转写文字")).toHaveValue(asrText, {
    timeout: 15_000
  });
  await desktop.page
    .getByLabel("转写文字")
    .fill("Electron 麦克风权限与合成语音回答共享成功。");
  await desktop.page
    .getByRole("button", { name: "确认并提交语音回答" })
    .click();
  await expect(
    desktop.page.getByTestId("interview-question")
  ).toContainText("验证结果");
  await desktop.page
    .getByRole("textbox", { name: "回答", exact: true })
    .fill("我用恢复指标连续观察十分钟，并用回滚边界验证结果。");
  await desktop.page.getByRole("button", { name: "提交回答" }).click();
  await expect(desktop.page.getByTestId("interview-question")).toContainText(
    "故障处置"
  );

  await finishRound(desktop.page);
  const firstRound = await request.get(
    `${baseURL}/api/rounds/${encodeURIComponent(firstRoundId)}`
  );
  expect(firstRound.status()).toBe(200);
  expect(
    ((await firstRound.json()) as {
      resumeVersion: { versionNumber: number };
    }).resumeVersion.versionNumber
  ).toBe(1);

  await desktop.page.getByRole("tab", { name: "操作", exact: true }).click();
  await desktop.page
    .getByRole("button", { name: "根据本轮优化简历" })
    .click();
  const optimization = desktop.page.locator(".optimization-editor");
  await optimization
    .getByRole("button", { name: "开始生成优化草稿" })
    .click();
  const draftEditor = optimization.getByLabel("优化后的简历 Markdown");
  const generatedLine = "- 优化表述：负责交易系统的可靠性与容量治理。";
  const editedLine = "- 人工校对：负责合成交易系统的容量治理与故障演练。";
  await expect(draftEditor).toHaveValue(/优化表述：负责交易系统的可靠性与容量治理。/);
  await expect(optimization.getByText("证据版本 v1")).toBeVisible();
  await expect(
    optimization.getByText("基线 v2", { exact: true })
  ).toBeVisible();
  const liveDiff = optimization.getByRole("region", {
    name: "基线 v2 → 当前优化草稿"
  });
  const insertedLines = liveDiff.locator(".diff-line--insert code");
  await expect(insertedLines).toHaveText([generatedLine]);
  const editedMarkdown = (await draftEditor.inputValue()).replace(
    generatedLine,
    editedLine
  );
  await draftEditor.fill(editedMarkdown);
  await expect(insertedLines).toHaveText([editedLine]);
  const saveVersion = optimization.getByRole("button", {
    name: "保存为新版本"
  });
  await expect(saveVersion).toBeEnabled();
  await saveVersion.click();
  await expect(optimization.getByText("已保存为 v3。")).toBeVisible();

  await desktop.application.close();
  expect((await fetch(`${baseURL}/api/health`)).status).toBe(200);

  await web.goto(`${baseURL}/#/resumes`);
  await web
    .locator(".resume-list-item")
    .filter({ hasText: resumeName })
    .click();
  await expect(web.getByText("当前 v3")).toBeVisible();
  await expect(web.getByLabel("简历 Markdown 正文")).toHaveValue(editedMarkdown);

  await web.getByRole("tab", { name: "面试" }).click();
  const interviewCard = web
    .locator(".interview-card")
    .filter({ hasText: "桌面共享 SRE" });
  await interviewCard.getByRole("button", { name: "开新一轮" }).click();
  await expect(web.getByText("保存版本 v3")).toBeVisible();
  await web.getByRole("button", { name: "开始新一轮" }).click();
  await expect(
    web.getByText("本轮使用简历 v3，上一轮为 v1。")
  ).toBeVisible();
  const secondRoundUrl = web.url();
  const secondRoundId = decodeURIComponent(
    new URL(secondRoundUrl).hash.split("/")[2]!
  );

  await web.getByRole("tab", { name: "简历" }).click();
  await web
    .locator(".resume-list-item")
    .filter({ hasText: resumeName })
    .click();
  await expect(web.getByText("当前 v3")).toBeVisible();
  await expect(web.getByText("基线 v3")).toBeVisible();
  const v4Editor = web.getByLabel("简历 Markdown 正文");
  const v4Markdown =
    `${await v4Editor.inputValue()}\n` +
    "- 正式轮二保存的 v4 容量演练结果";
  await v4Editor.fill(v4Markdown);
  await web.getByRole("button", { name: "保存为新版本" }).click();
  await expect(web.getByText(/已保存为 v4/)).toBeVisible();
  await expect(web.getByRole("region", { name: "v3 → v4" })).toContainText(
    "正式轮二保存的 v4 容量演练结果"
  );

  await web.goto(secondRoundUrl);
  await web
    .getByRole("textbox", { name: "回答", exact: true })
    .fill("第二轮合成的自我介绍，确认跨端版本切换。");
  await web.getByRole("button", { name: "提交回答" }).click();
  await expect(web.getByTestId("interview-question")).toContainText("容量治理");
  await web
    .getByRole("textbox", { name: "回答", exact: true })
    .fill("第二轮合成回答，说明容量治理和恢复验证。");
  await web.getByRole("button", { name: "提交回答" }).click();
  await finishRound(web);
  const secondRound = await request.get(
    `${baseURL}/api/rounds/${encodeURIComponent(secondRoundId)}`
  );
  expect(secondRound.status()).toBe(200);
  expect(
    ((await secondRound.json()) as {
      resumeVersion: { versionNumber: number };
    }).resumeVersion.versionNumber
  ).toBe(3);

  await web.goto(firstRoundUrl);
  await expect(web.getByText("报告已就绪")).toBeVisible();
  await web.getByRole("tab", { name: "操作", exact: true }).click();
  await web
    .getByRole("checkbox", { name: "选择重练 故障处置" })
    .check();
  await web.getByRole("button", { name: "开始重练" }).click();
  await expect(web.getByText(/第 1 轮重练/)).toBeVisible();
  await expect(
    web.getByText("本轮使用简历 v4，父轮为 v1。")
  ).toBeVisible();
  await expect(web.getByTestId("interview-question")).toContainText("故障处置");
  await web
    .getByRole("textbox", { name: "回答", exact: true })
    .fill("我先对齐共同目标，再拆解故障处置分歧。");
  await web.getByRole("button", { name: "提交回答" }).click();
  await expect(web.getByTestId("interview-question")).toContainText("验证结果");
  await web
    .getByRole("textbox", { name: "回答", exact: true })
    .fill("我们以错误率和延迟恢复作为共同完成条件。");
  await web.getByRole("button", { name: "提交回答" }).click();
  await expect(web.getByText("报告已就绪")).toBeVisible({
    timeout: 20_000
  });
  await expect(
    web.locator(".report-panel").getByText("第 1 轮重练 · 4 版简历")
  ).toBeVisible();

  await web.getByRole("tab", { name: "面试" }).click();
  await interviewCard.getByRole("button", { name: "多轮对比" }).click();
  const comparison = web.getByRole("region", { name: "多轮对比" });
  await expect(comparison).toBeVisible();
  await expect(comparison.getByTestId("formal-score-point")).toHaveCount(2);
  await expect(
    comparison.getByRole("columnheader", { name: "第 1 轮" })
  ).toBeVisible();
  await expect(
    comparison.getByRole("columnheader", { name: "第 2 轮" })
  ).toBeVisible();
  await expect(comparison.locator(".comparison-child")).toHaveCount(1);

  await interviewCard.getByRole("button", { name: "收起多轮对比" }).click();
  await web.getByRole("tab", { name: "工作台" }).click();
  const insight = web.getByRole("complementary", {
    name: "评分与能力分析"
  });
  await expect(insight).toBeVisible();
  await expect(insight.locator(".ia-big-score strong")).toHaveText("80");
  await expect(insight.locator(".ia-big-score")).toContainText("/ 100");
  await expect(insight.locator(".ia-big-score")).toContainText("持平");
  await expect(
    insight.locator(".ia-trend text").filter({ hasText: /^\d+$/ })
  ).toHaveText(["100", "80", "60", "40", "20"]);
  await expect(insight.locator(".ia-bars .ia-bar strong")).toHaveText([
    "80",
    "80"
  ]);
  await expect(insight.locator(".ia-tip")).toContainText(
    "暂无低于 80 分的维度"
  );
  await web.getByRole("tab", { name: "面试" }).click();
  await interviewCard.getByRole("button", { name: "开新一轮" }).click();
  await expect(web.getByText("保存版本 v4")).toBeVisible();
  await web.getByRole("button", { name: "开始新一轮" }).click();
  await expect(
    web.getByText("本轮使用简历 v4，上一轮为 v3。")
  ).toBeVisible();

  expect(resumeId).toBeTruthy();
});

test("restarts into workspace B from a shared profile at the same origin", async () => {
  const port = await reserveLoopbackPort();
  const origin = `http://127.0.0.1:${port}`;
  const profileDirectory = await mkdtemp(
    join(tmpdir(), "interviewall-electron-shared-profile-")
  );
  const workspaceADirectory = await mkdtemp(
    join(tmpdir(), "interviewall-desktop-workspace-a-")
  );
  const workspaceBDirectory = await mkdtemp(
    join(tmpdir(), "interviewall-desktop-workspace-b-")
  );
  temporaryDirectories.push(
    profileDirectory,
    workspaceADirectory,
    workspaceBDirectory
  );

  const first = await launchDesktop(origin, workspaceADirectory, {
    profileDirectory
  });
  await expect(first.page.getByRole("tab", { name: "简历" })).toBeVisible();
  const firstHealth = await fetch(`${origin}/api/health`);
  expect(firstHealth.status).toBe(200);
  const firstWorkspaceId = (
    (await firstHealth.json()) as { workspaceId: string }
  ).workspaceId;

  await first.application.close();
  await expect
    .poll(async () => {
      try {
        await fetch(`${origin}/api/health`);
        return "running";
      } catch {
        return "stopped";
      }
    })
    .toBe("stopped");

  const second = await launchDesktop(origin, workspaceBDirectory, {
    profileDirectory
  });
  await expect(second.page.getByRole("tab", { name: "简历" })).toBeVisible();
  const secondHealth = await fetch(`${origin}/api/health`);
  expect(secondHealth.status).toBe(200);
  const secondWorkspaceId = (
    (await secondHealth.json()) as { workspaceId: string }
  ).workspaceId;
  expect(secondWorkspaceId).not.toBe(firstWorkspaceId);
});

test("starts and gracefully stops an app-owned service", async () => {
  const port = await reserveLoopbackPort();
  const origin = `http://127.0.0.1:${port}`;
  const dataDir = await mkdtemp(
    join(tmpdir(), "interviewall-desktop-owned-e2e-")
  );
  temporaryDirectories.push(dataDir);

  const desktop = await launchDesktop(origin, dataDir);
  await expect(
    desktop.page.getByRole("tab", { name: "简历" })
  ).toBeVisible();
  expect((await fetch(`${origin}/api/health`)).status).toBe(200);

  await desktop.application.close();
  await expect
    .poll(async () => {
      try {
        await fetch(`${origin}/api/health`);
        return "running";
      } catch {
        return "stopped";
      }
    })
    .toBe("stopped");
});

test("shows a visible diagnostic when the configured origin is another app", async () => {
  const foreign = createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ app: "not-interviewall" }));
  });
  await new Promise<void>((resolve, reject) => {
    foreign.once("error", reject);
    foreign.listen(0, "127.0.0.1", resolve);
  });
  const address = foreign.address();
  if (address === null || typeof address === "string") {
    throw new Error("Foreign server did not expose an address");
  }
  const origin = `http://127.0.0.1:${address.port}`;
  const dataDir = await mkdtemp(
    join(tmpdir(), "interviewall-desktop-error-e2e-")
  );
  temporaryDirectories.push(dataDir);

  try {
    const desktop = await launchDesktop(origin, dataDir);
    await expect(
      desktop.page.getByRole("heading", { name: "InterviewAll 无法启动" })
    ).toBeVisible();
    await expect(
      desktop.page.getByText(origin, { exact: true })
    ).toBeVisible();
  } finally {
    await new Promise<void>((resolve) => {
      foreign.closeAllConnections();
      foreign.close(() => resolve());
    });
  }
});
