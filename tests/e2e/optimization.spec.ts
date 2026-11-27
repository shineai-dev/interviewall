import { expect, test, type APIRequestContext } from "@playwright/test";

const baseURL = `http://127.0.0.1:${process.env.INTERVIEWALL_E2E_PORT ?? 4199}`;

async function configureSyntheticRoute(
  request: APIRequestContext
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

async function createSyntheticResume(
  request: APIRequestContext,
  name: string,
  requestId: string,
  markdown = "# 合成候选人\n\n- 负责交易系统可靠性与容量治理"
): Promise<{ id: string; versions: Array<{ id: string; versionNumber: number }> }> {
  const created = await request.post(`${baseURL}/api/resumes`, {
    data: {
      markdown,
      name,
      requestId
    }
  });
  expect(created.status()).toBe(201);
  return (await created.json()) as {
    id: string;
    versions: Array<{ id: string; versionNumber: number }>;
  };
}

test("edits a live optimization diff and keeps cancel from saving a version", async ({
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

  const created = await request.post(`${baseURL}/api/resumes`, {
    data: {
      markdown:
        "# 合成候选人\n\n- 负责交易系统可靠性与容量治理\n- 完成合成故障演练",
      name: "优化验收合成简历",
      requestId: "e2e-optimization-resume"
    }
  });
  expect(created.status()).toBe(201);
  const resume = (await created.json()) as {
    id: string;
    versions: Array<{ id: string; versionNumber: number }>;
  };

  await page.goto(`${baseURL}/#/resumes`);
  await page
    .getByRole("button", { name: /优化验收合成简历/ })
    .click();
  await expect(page.getByRole("heading", { name: "优化验收合成简历" })).toBeVisible();

  await page.getByRole("button", { name: "AI 优化", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "AI 简历优化" })
  ).toBeVisible();
  await page.getByRole("button", { name: "开始生成优化草稿" }).click();

  const editor = page.getByLabel("优化后的简历 Markdown");
  await expect(editor).toBeVisible();
  await expect(editor).toHaveValue(/优化表述/);
  await expect(page.locator(".diff-line--insert")).not.toHaveCount(0);
  await expect(page.locator(".optimization-meta .badge").first()).toHaveText(
    "基线 v1"
  );

  const generated = await editor.inputValue();
  await editor.fill(`${generated}\n- 用户补充：负责季度容量评审。`);
  await expect(
    page.locator(".diff-line--insert", { hasText: "用户补充" })
  ).toHaveCount(1);
  await editor.blur();
  await expect(page.getByText("草稿已自动保存。")).toBeVisible();

  const optimizationEditor = page.locator(".optimization-editor");
  await optimizationEditor
    .getByRole("button", { name: "保存为新版本" })
    .click();
  await expect(
    optimizationEditor.getByText("已保存为 v2。")
  ).toBeVisible();
  await optimizationEditor.getByRole("button", { name: "关闭" }).first().click();
  await expect(
    page.getByLabel("简历 Markdown 正文")
  ).toHaveValue(/用户补充：负责季度容量评审/);

  await page.getByRole("button", { name: "AI 优化", exact: true }).click();
  await page.getByRole("button", { name: "开始生成优化草稿" }).click();
  await expect(page.getByLabel("优化后的简历 Markdown")).toBeVisible();
  await page.getByRole("button", { name: "放弃草稿" }).click();

  const detail = await request.get(
    `${baseURL}/api/resumes/${encodeURIComponent(resume.id)}`
  );
  expect(detail.status()).toBe(200);
  const stored = (await detail.json()) as {
    latestVersionNumber: number;
    versions: Array<{ versionNumber: number }>;
  };
  expect(stored.latestVersionNumber).toBe(2);
  expect(stored.versions.map((version) => version.versionNumber)).toEqual([
    1, 2
  ]);
});

test("blocks autosave after a same-draft conflict until two tabs are reconciled", async ({
  browser,
  page,
  request
}) => {
  await configureSyntheticRoute(request);
  const resume = await createSyntheticResume(
    request,
    "并发优化验收合成简历",
    "e2e-optimization-concurrent-resume"
  );

  await page.goto(`${baseURL}/#/resumes`);
  await page
    .getByRole("button", { name: /并发优化验收合成简历/ })
    .click();
  await page.getByRole("button", { name: "AI 优化", exact: true }).click();
  await page.getByRole("button", { name: "开始生成优化草稿" }).click();
  const firstEditor = page.getByLabel("优化后的简历 Markdown");
  await expect(firstEditor).toHaveValue(/优化表述/);

  const secondPage = await browser.newPage();
  await secondPage.goto(`${baseURL}/#/resumes`);
  await secondPage
    .getByRole("button", { name: /并发优化验收合成简历/ })
    .click();
  await secondPage
    .getByRole("button", { name: "AI 优化", exact: true })
    .click();
  const secondEditor = secondPage.getByLabel("优化后的简历 Markdown");
  await expect(secondEditor).toBeVisible();

  const remoteMarkdown = `${await firstEditor.inputValue()}\n- 标签页甲保存的内容`;
  await firstEditor.fill(remoteMarkdown);
  await firstEditor.blur();
  await expect(page.getByText("草稿已自动保存。")).toBeVisible();

  const localMarkdown = `${await secondEditor.inputValue()}\n- 标签页乙保留的内容`;
  await secondEditor.fill(localMarkdown);
  await secondEditor.blur();
  const conflictPanel = secondPage.locator(".optimization-revision-conflict");
  await expect(conflictPanel).toBeVisible();
  await expect(conflictPanel).toContainText("标签页甲保存的内容");
  await expect(secondEditor).toHaveValue(/标签页乙保留的内容/);
  await expect(
    secondPage
      .locator(".optimization-editor")
      .getByRole("button", { name: "保存为新版本" })
  ).toBeDisabled();

  const drafts = await request.get(
    `${baseURL}/api/optimization/drafts?resumeId=${encodeURIComponent(resume.id)}`
  );
  const draft = ((await drafts.json()) as {
    drafts: Array<{ id: string; markdown: string }>;
  }).drafts[0]!;
  await secondPage.waitForTimeout(800);
  const afterBlockedBlur = await request.get(
    `${baseURL}/api/optimization/drafts/${encodeURIComponent(draft.id)}`
  );
  expect(
    ((await afterBlockedBlur.json()) as { markdown: string }).markdown
  ).toBe(remoteMarkdown);

  await conflictPanel
    .getByRole("button", { name: "保留本地并同步到远端草稿" })
    .click();
  await expect(secondPage.getByText("已将本地内容同步到最新远端修订。")).toBeVisible();
  const reconciled = await request.get(
    `${baseURL}/api/optimization/drafts/${encodeURIComponent(draft.id)}`
  );
  expect(
    ((await reconciled.json()) as { markdown: string }).markdown
  ).toBe(localMarkdown);
  await secondPage.close();
});

test("treats a newer draft revision in a base conflict as a blocking revision conflict", async ({
  page,
  request
}) => {
  await configureSyntheticRoute(request);
  const resume = await createSyntheticResume(
    request,
    "提交间隙并发验收合成简历",
    "e2e-optimization-commit-gap-resume"
  );

  await page.goto(`${baseURL}/#/resumes`);
  await page
    .getByRole("button", { name: /提交间隙并发验收合成简历/ })
    .click();
  await page.getByRole("button", { name: "AI 优化", exact: true }).click();
  await page.getByRole("button", { name: "开始生成优化草稿" }).click();

  const editor = page.getByLabel("优化后的简历 Markdown");
  await expect(editor).toHaveValue(/优化表述/);
  const localMarkdown =
    `${await editor.inputValue()}\n- 本标签页的未同步本地正文`;
  await editor.fill(localMarkdown);
  await editor.blur();
  await expect(page.getByText("草稿已自动保存。")).toBeVisible();

  const drafts = await request.get(
    `${baseURL}/api/optimization/drafts?resumeId=${encodeURIComponent(resume.id)}`
  );
  const draft = ((await drafts.json()) as {
    drafts: Array<{ id: string; revision: number }>;
  }).drafts[0]!;

  const v2Response = await request.post(
    `${baseURL}/api/resumes/${encodeURIComponent(resume.id)}/versions`,
    {
      data: {
        baseVersionId: resume.versions[0]!.id,
        markdown: "# 合成候选人\n\n- 另一客户端先保存的 v2",
        requestId: "e2e-optimization-commit-gap-v2"
      }
    }
  );
  expect(v2Response.status()).toBe(200);

  const remoteMarkdown =
    `${localMarkdown}\n- 提交间隙中另一标签页保存的远端正文`;
  await page.route(
    `**/api/optimization/drafts/${encodeURIComponent(draft.id)}/commit`,
    async (route) => {
      const response = await route.fetch();
      expect(response.status()).toBe(409);
      const payload = (await response.json()) as {
        error: {
          code: string;
          draft: { id: string; revision: number; markdown: string };
          [key: string]: unknown;
        };
      };
      const updated = await request.patch(
        `${baseURL}/api/optimization/drafts/${encodeURIComponent(draft.id)}`,
        {
          data: {
            markdown: remoteMarkdown,
            revision: payload.error.draft.revision
          }
        }
      );
      expect(updated.status()).toBe(200);
      payload.error.draft = (await updated.json()) as typeof payload.error.draft;
      await route.fulfill({
        body: JSON.stringify(payload),
        headers: {
          ...response.headers(),
          "content-type": "application/json"
        },
        status: response.status()
      });
    }
  );

  await page
    .locator(".optimization-editor")
    .getByRole("button", { name: "保存为新版本" })
    .click();
  const revisionConflict = page.locator(".optimization-revision-conflict");
  await expect(revisionConflict).toBeVisible();
  await expect(revisionConflict).toContainText("另一标签页保存的远端正文");
  await expect(page.locator(".conflict-panel")).toHaveCount(0);
  await expect(editor).toHaveValue(localMarkdown);

  await editor.blur();
  await page.waitForTimeout(700);
  const stored = await request.get(
    `${baseURL}/api/optimization/drafts/${encodeURIComponent(draft.id)}`
  );
  expect(((await stored.json()) as { markdown: string }).markdown).toBe(
    remoteMarkdown
  );
});

test("blocks failed-generation retry while a revision conflict is unresolved", async ({
  browser,
  page,
  request
}) => {
  await configureSyntheticRoute(request);
  const resume = await createSyntheticResume(
    request,
    "失败重试并发验收合成简历",
    "e2e-optimization-retry-conflict-resume",
    "# 合成候选人\n\n- E2E_OPTIMIZATION_RETRY 负责交易系统可靠性与容量治理"
  );

  await page.goto(`${baseURL}/#/resumes`);
  await page
    .getByRole("button", { name: /失败重试并发验收合成简历/ })
    .click();
  await page.getByRole("button", { name: "AI 优化", exact: true }).click();
  await page.getByRole("button", { name: "开始生成优化草稿" }).click();
  const firstEditor = page.getByLabel("优化后的简历 Markdown");
  await expect(
    page.locator(".optimization-editor").getByText("优化生成失败", {
      exact: true
    })
  ).toBeVisible();

  const secondPage = await browser.newPage();
  await secondPage.goto(`${baseURL}/#/resumes`);
  await secondPage
    .getByRole("button", { name: /失败重试并发验收合成简历/ })
    .click();
  await secondPage
    .getByRole("button", { name: "AI 优化", exact: true })
    .click();
  const secondEditor = secondPage.getByLabel("优化后的简历 Markdown");
  await expect(secondEditor).toBeVisible();

  const remoteMarkdown =
    `${await firstEditor.inputValue()}\n- 失败草稿的远端用户正文`;
  await firstEditor.fill(remoteMarkdown);
  await firstEditor.blur();
  await expect(page.getByText("草稿已自动保存。")).toBeVisible();

  const localMarkdown =
    `${await secondEditor.inputValue()}\n- 失败草稿的本地未同步正文`;
  await secondEditor.fill(localMarkdown);
  await secondEditor.blur();
  await expect(
    secondPage.locator(".optimization-revision-conflict")
  ).toBeVisible();

  const retry = secondPage
    .locator(".optimization-editor")
    .getByRole("button", { name: "重试生成" });
  await expect(retry).toBeDisabled();
  await retry.evaluate((button) => {
    (button as HTMLButtonElement).disabled = false;
    (button as HTMLButtonElement).click();
  });
  await secondPage.waitForTimeout(700);

  const drafts = await request.get(
    `${baseURL}/api/optimization/drafts?resumeId=${encodeURIComponent(resume.id)}`
  );
  const stored = ((await drafts.json()) as {
    drafts: Array<{ markdown: string; status: string }>;
  }).drafts[0]!;
  expect(stored.status).toBe("failed");
  expect(stored.markdown).toBe(remoteMarkdown);
  await secondPage.close();
});

test("keeps a newly selected resume when an earlier optimization refresh completes", async ({
  page,
  request
}) => {
  await configureSyntheticRoute(request);
  const firstResume = await createSyntheticResume(
    request,
    "后台刷新甲合成简历",
    "e2e-optimization-background-refresh-a"
  );
  const secondResumeMarkdown =
    "# 乙候选人\n\n- 当前选择乙简历的正文必须保持可见";
  await createSyntheticResume(
    request,
    "后台刷新乙合成简历",
    "e2e-optimization-background-refresh-b",
    secondResumeMarkdown
  );

  await page.goto(`${baseURL}/#/resumes`);
  await page
    .getByRole("button", { name: /后台刷新甲合成简历/ })
    .click();
  await page.getByRole("button", { name: "AI 优化", exact: true }).click();
  await page.getByRole("button", { name: "开始生成优化草稿" }).click();
  await expect(page.getByLabel("优化后的简历 Markdown")).toHaveValue(
    /优化表述/
  );

  let markRefreshStarted: (() => void) | undefined;
  let releaseRefresh: (() => void) | undefined;
  const refreshStarted = new Promise<void>((resolve) => {
    markRefreshStarted = resolve;
  });
  const refreshGate = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  await page.route(
    `**/api/resumes/${encodeURIComponent(firstResume.id)}`,
    async (route) => {
      const response = await route.fetch();
      markRefreshStarted?.();
      await refreshGate;
      await route.fulfill({ response });
    }
  );

  await page
    .locator(".optimization-editor")
    .getByRole("button", { name: "保存为新版本" })
    .click();
  await refreshStarted;
  await page
    .getByRole("button", { name: /后台刷新乙合成简历/ })
    .click();
  await expect(
    page.getByRole("heading", { name: "后台刷新乙合成简历" })
  ).toBeVisible();
  const editor = page.getByLabel("简历 Markdown 正文");
  await expect(editor).toHaveValue(secondResumeMarkdown);

  releaseRefresh?.();
  await expect(
    page.getByText(/「后台刷新甲合成简历」已保存为 v2/)
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "后台刷新乙合成简历" })
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "后台刷新甲合成简历" })
  ).toHaveCount(0);
  await expect(editor).toHaveValue(secondResumeMarkdown);
  await expect(
    page.getByRole("button", { name: /后台刷新甲合成简历.*v2/ })
  ).toBeVisible();
});

test("keeps typing entered while a same-resume optimization refresh settles", async ({
  page,
  request
}) => {
  await configureSyntheticRoute(request);
  const resume = await createSyntheticResume(
    request,
    "延迟刷新同简历验收合成简历",
    "e2e-optimization-delayed-same-resume-refresh"
  );

  await page.goto(`${baseURL}/#/resumes`);
  await page
    .getByRole("button", { name: /延迟刷新同简历验收合成简历/ })
    .click();
  await page.getByRole("button", { name: "AI 优化", exact: true }).click();
  await page.getByRole("button", { name: "开始生成优化草稿" }).click();
  await expect(page.getByLabel("优化后的简历 Markdown")).toHaveValue(
    /优化表述/
  );

  let markRefreshStarted: (() => void) | undefined;
  let releaseRefresh: (() => void) | undefined;
  const refreshStarted = new Promise<void>((resolve) => {
    markRefreshStarted = resolve;
  });
  const refreshGate = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  await page.route(
    `**/api/resumes/${encodeURIComponent(resume.id)}`,
    async (route) => {
      const response = await route.fetch();
      markRefreshStarted?.();
      await refreshGate;
      await route.fulfill({ response });
    }
  );

  await page
    .locator(".optimization-editor")
    .getByRole("button", { name: "保存为新版本" })
    .click();
  await refreshStarted;

  const editor = page.getByLabel("简历 Markdown 正文");
  const typedWhileRefreshing =
    `${await editor.inputValue()}\n- 延迟刷新期间输入的本地内容`;
  await editor.fill(typedWhileRefreshing);

  releaseRefresh?.();
  await expect(page.getByText(/已保留当前手工草稿/)).toBeVisible();
  await expect(editor).toHaveValue(typedWhileRefreshing);
  await expect(page.locator(".editor-panel .base-label")).toHaveText("基线 v1");
  await expect(
    page.getByRole("button", { name: /延迟刷新同简历验收合成简历.*v2/ })
  ).toBeVisible();
});

test("keeps unsaved manual resume text when optimization commits a new version", async ({
  page,
  request
}) => {
  await configureSyntheticRoute(request);
  await createSyntheticResume(
    request,
    "手工草稿保留验收合成简历",
    "e2e-optimization-manual-draft-resume"
  );

  await page.goto(`${baseURL}/#/resumes`);
  await page
    .getByRole("button", { name: /手工草稿保留验收合成简历/ })
    .click();
  const manualEditor = page.getByLabel("简历 Markdown 正文");
  const unsavedManual =
    "# 合成候选人\n\n- 用户尚未保存的手工修改，必须跨优化提交保留。";
  await manualEditor.fill(unsavedManual);

  await page.getByRole("button", { name: "AI 优化", exact: true }).click();
  await page.getByRole("button", { name: "开始生成优化草稿" }).click();
  const optimizationEditor = page.locator(".optimization-editor");
  await expect(page.getByLabel("优化后的简历 Markdown")).toHaveValue(
    /优化表述/
  );
  await optimizationEditor
    .getByRole("button", { name: "保存为新版本" })
    .click();
  await expect(optimizationEditor.getByText("已保存为 v2。")).toBeVisible();
  await optimizationEditor.getByRole("button", { name: "关闭" }).first().click();

  await expect(manualEditor).toHaveValue(unsavedManual);
  await expect(page.locator(".editor-panel .base-label")).toHaveText("基线 v1");
  await expect(page.getByText(/已保留当前手工草稿/)).toBeVisible();
});

test("keeps failed-draft user text and shows a retry suggestion separately", async ({
  page,
  request
}) => {
  await configureSyntheticRoute(request);
  await createSyntheticResume(
    request,
    "失败重试验收合成简历",
    "e2e-optimization-retry-resume",
    "# 合成候选人\n\n- E2E_OPTIMIZATION_RETRY 负责交易系统可靠性与容量治理"
  );

  await page.goto(`${baseURL}/#/resumes`);
  await page
    .getByRole("button", { name: /失败重试验收合成简历/ })
    .click();
  await page.getByRole("button", { name: "AI 优化", exact: true }).click();
  await page.getByRole("button", { name: "开始生成优化草稿" }).click();
  const optimizationEditor = page.locator(".optimization-editor");
  await expect(
    optimizationEditor.getByText("优化生成失败", { exact: true })
  ).toBeVisible();

  const editor = page.getByLabel("优化后的简历 Markdown");
  const userMarkdown =
    "# 合成候选人\n\n- 用户在失败期间保存的正文，重试后必须保留。";
  await editor.fill(userMarkdown);
  await editor.blur();
  await expect(page.getByText("草稿已自动保存。")).toBeVisible();

  await optimizationEditor
    .getByRole("button", { name: "重试生成" })
    .click();
  await expect(
    optimizationEditor.getByText(
      "新建议已生成，当前用户正文保持不变。",
      { exact: true }
    )
  ).toBeVisible();
  await expect(editor).toHaveValue(userMarkdown);
  const suggestion = page.getByLabel("待采用的 AI 优化建议");
  await expect(suggestion).toContainText("优化表述");

  await page.reload();
  await page
    .getByRole("button", { name: /失败重试验收合成简历/ })
    .click();
  await page.getByRole("button", { name: "AI 优化", exact: true }).click();
  await expect(editor).toHaveValue(userMarkdown);
  await expect(page.getByLabel("待采用的 AI 优化建议")).toContainText(
    "优化表述"
  );
  await optimizationEditor
    .getByRole("button", { name: "采用 AI 建议" })
    .click();
  await expect(editor).toHaveValue(/优化表述/);
});

test("updates the rebase target after a newer version wins the race", async ({
  page,
  request
}) => {
  await configureSyntheticRoute(request);
  const resume = await createSyntheticResume(
    request,
    "重设基线竞态验收合成简历",
    "e2e-optimization-rebase-race-resume"
  );
  const v1 = resume.versions[0]!;

  await page.goto(`${baseURL}/#/resumes`);
  await page
    .getByRole("button", { name: /重设基线竞态验收合成简历/ })
    .click();
  await page.getByRole("button", { name: "AI 优化", exact: true }).click();
  await page.getByRole("button", { name: "开始生成优化草稿" }).click();
  const optimizationEditor = page.locator(".optimization-editor");
  const editor = page.getByLabel("优化后的简历 Markdown");
  await expect(editor).toHaveValue(/优化表述/);
  const localMarkdown =
    `${await editor.inputValue()}\n- 优化草稿中的用户内容，重设基线后仍须保留。`;
  await editor.fill(localMarkdown);
  await editor.blur();
  await expect(page.getByText("草稿已自动保存。")).toBeVisible();

  const v2Response = await request.post(
    `${baseURL}/api/resumes/${encodeURIComponent(resume.id)}/versions`,
    {
      data: {
        baseVersionId: v1.id,
        markdown: `${v1.id}\n- 另一端的 v2`,
        requestId: "e2e-optimization-rebase-v2"
      }
    }
  );
  expect(v2Response.status()).toBe(200);
  const v2 = (await v2Response.json()) as {
    id: string;
    versionNumber: number;
  };

  await optimizationEditor
    .getByRole("button", { name: "保存为新版本" })
    .click();
  const conflictPanel = page.locator(".conflict-panel");
  await expect(conflictPanel).toContainText("当前最新版为 v2");

  const v3Response = await request.post(
    `${baseURL}/api/resumes/${encodeURIComponent(resume.id)}/versions`,
    {
      data: {
        baseVersionId: v2.id,
        markdown: `${v2.id}\n- 另一端的 v3`,
        requestId: "e2e-optimization-rebase-v3"
      }
    }
  );
  expect(v3Response.status()).toBe(200);

  await conflictPanel
    .getByRole("button", { name: "采用当前版并保留草稿" })
    .click();
  await expect(conflictPanel).toContainText("当前最新版为 v3");
  await expect(editor).toHaveValue(/重设基线后仍须保留/);
  await conflictPanel
    .getByRole("button", { name: "采用当前版并保留草稿" })
    .click();
  await expect(page.getByText(/已采用 v3 为基线/)).toBeVisible();
  await optimizationEditor
    .getByRole("button", { name: "保存为新版本" })
    .click();
  await expect(
    optimizationEditor.getByText("已保存为 v4。", { exact: true })
  ).toBeVisible();

  const detail = await request.get(
    `${baseURL}/api/resumes/${encodeURIComponent(resume.id)}`
  );
  const stored = (await detail.json()) as {
    latestVersionNumber: number;
    latestVersionId: string;
    versions: Array<{ id: string; markdown: string; versionNumber: number }>;
  };
  expect(stored.latestVersionNumber).toBe(4);
  expect(
    stored.versions.find((version) => version.id === stored.latestVersionId)
      ?.markdown
  ).toContain("重设基线后仍须保留");
});
