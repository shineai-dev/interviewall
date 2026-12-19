import { expect, test, type Page } from "@playwright/test";

interface CallDiagnostic {
  id: number;
  startedAt: number;
  durationMs: number;
  category: "model" | "asr" | "tts";
  purpose: string;
  provider: string;
  connectionId: string;
  connectionName: string;
  model: string;
  sessionId: string;
  requestId: string;
  attempt: number;
  status: "success" | "failed" | "cancelled";
  httpStatus: number | null;
  errorCode: string;
  message: string;
  inputTokens: number | null;
  outputTokens: number | null;
}

function diagnostic(
  overrides: Partial<CallDiagnostic> & Pick<CallDiagnostic, "id">
): CallDiagnostic {
  return {
    attempt: 1,
    category: "model",
    connectionId: "connection-1",
    connectionName: "本机模型",
    durationMs: 420,
    errorCode: "",
    httpStatus: 200,
    inputTokens: null,
    message: "",
    model: "model-a",
    outputTokens: null,
    provider: "codex",
    purpose: "question",
    requestId: `request-${overrides.id}`,
    sessionId: "session-1",
    startedAt: Date.UTC(2026, 11, 19, 8, 0, overrides.id),
    status: "success",
    ...overrides
  };
}

async function mockDiagnostics(
  page: Page,
  options: {
    entries: CallDiagnostic[];
    onClear?: () => { status: number; message?: string };
  }
): Promise<{ clearCalls: () => number }> {
  let entries = options.entries;
  let clearCalls = 0;
  await page.route("**/api/diagnostics", async (route) => {
    const method = route.request().method();
    if (method === "GET") {
      await route.fulfill({
        body: JSON.stringify({ entries }),
        contentType: "application/json",
        status: 200
      });
      return;
    }
    if (method === "DELETE") {
      clearCalls += 1;
      const clearResult = options.onClear?.() ?? { status: 200 };
      if (clearResult.status >= 400) {
        await route.fulfill({
          body: JSON.stringify({
            error: {
              code: "DIAGNOSTICS_CLEAR_FAILED",
              message: clearResult.message ?? "无法清空调用诊断记录"
            }
          }),
          contentType: "application/json",
          status: clearResult.status
        });
        return;
      }
      entries = [];
      await route.fulfill({
        body: JSON.stringify({ entries }),
        contentType: "application/json",
        status: 200
      });
      return;
    }
    await route.fallback();
  });
  return { clearCalls: () => clearCalls };
}

test("switches to diagnostics, refreshes records, and keeps prior rows on refresh failure", async ({
  page
}) => {
  let mode: "empty" | "filled" | "error" = "empty";
  await page.route("**/api/diagnostics", async (route) => {
    if (mode === "error") {
      await route.fulfill({
        body: JSON.stringify({
          error: {
            code: "DIAGNOSTICS_UNAVAILABLE",
            message: "诊断服务暂时不可用"
          }
        }),
        contentType: "application/json",
        status: 503
      });
      return;
    }
    await route.fulfill({
      body: JSON.stringify({
        entries:
          mode === "filled"
            ? [
                diagnostic({
                  id: 1,
                  connectionName: "本机 Codex",
                  purpose: "models"
                })
              ]
            : []
      }),
      contentType: "application/json",
      status: 200
    });
  });

  await page.goto("/#/diagnostics");
  await expect(
    page.getByRole("tab", { name: "调用诊断", exact: true })
  ).toHaveAttribute("aria-selected", "true");
  await expect(
    page.getByRole("heading", { name: "调用诊断", exact: true })
  ).toBeVisible();
  await expect(page.getByText("暂无调用记录", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "清空记录", exact: true })
  ).toBeDisabled();

  mode = "filled";
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  const entry = page.locator(".diagnostics-entry");
  await expect(entry).toHaveCount(1);
  await expect(entry).toContainText("本机 Codex");
  await expect(entry).toContainText("读取模型列表");

  mode = "error";
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("诊断服务暂时不可用");
  await expect(entry).toHaveCount(1);
});

test("filters diagnostics, shows unestimated tokens, and links voice fallback attempts", async ({
  page
}) => {
  const entries: CallDiagnostic[] = [
    diagnostic({
      id: 4,
      attempt: 2,
      category: "tts",
      connectionId: "tts-edge",
      connectionName: "本机朗读",
      durationMs: 1250,
      errorCode: "",
      httpStatus: 200,
      inputTokens: null,
      message: "",
      model: "voice-a",
      outputTokens: 1200,
      provider: "edge",
      purpose: "read_aloud",
      requestId: "voice-request-1",
      sessionId: "voice-session-1",
      status: "success"
    }),
    diagnostic({
      id: 3,
      attempt: 1,
      category: "tts",
      connectionId: "tts-cloud",
      connectionName: "云端朗读",
      durationMs: 318,
      errorCode: "RATE_LIMITED",
      httpStatus: 429,
      inputTokens: null,
      message: "请求过于频繁",
      model: "voice-a",
      outputTokens: null,
      provider: "azure",
      purpose: "read_aloud",
      requestId: "voice-request-1",
      sessionId: "voice-session-1",
      status: "failed"
    }),
    diagnostic({
      id: 2,
      connectionId: "codex-main",
      connectionName: "本机 Codex",
      errorCode: "UPSTREAM_FAILED",
      httpStatus: 502,
      inputTokens: 321,
      message: "模型服务返回异常",
      outputTokens: null,
      purpose: "report",
      requestId: "model-request-2",
      sessionId: "session-model-2",
      status: "failed"
    }),
    diagnostic({
      id: 1,
      connectionId: "codex-main",
      connectionName: "本机 Codex",
      errorCode: "",
      httpStatus: 200,
      inputTokens: 0,
      message: "",
      outputTokens: null,
      purpose: "check",
      requestId: "model-request-1",
      sessionId: "session-model-1",
      status: "success"
    })
  ];
  await mockDiagnostics(page, { entries });

  await page.goto("/#/diagnostics");
  const rows = page.locator(".diagnostics-entry");
  await expect(rows).toHaveCount(4);
  await expect(rows.nth(0)).toContainText("语音朗读");
  await expect(rows.nth(1)).toContainText("RATE_LIMITED");
  await expect(rows.nth(0)).toContainText("同一请求共 2 次尝试");

  await page.getByLabel("调用类型").selectOption("tts");
  await expect(rows).toHaveCount(2);
  await rows.nth(0).click();

  const detail = page.getByRole("complementary", { name: "调用详情" });
  await expect(detail).toBeVisible();
  await expect(detail.getByText("1,200", { exact: true })).toBeVisible();
  await expect(detail.getByText("未提供", { exact: true })).toBeVisible();
  await expect(
    detail.getByRole("heading", { name: "降级链路", exact: true })
  ).toBeVisible();
  const chain = detail.getByRole("list", { name: "降级尝试" });
  await expect(chain.getByRole("listitem")).toHaveCount(2);
  await expect(chain.getByRole("listitem").nth(0)).toContainText(
    "第 1 次尝试"
  );
  await expect(chain.getByRole("listitem").nth(1)).toContainText(
    "第 2 次尝试"
  );

  await chain.getByRole("button").nth(0).click();
  await expect(detail).toContainText("RATE_LIMITED");
  await expect(detail).toContainText("请求过于频繁");
  await expect(detail).toContainText("429");

  await page.getByLabel("调用状态").selectOption("failed");
  await expect(rows).toHaveCount(1);
  await page.getByLabel("搜索记录").fill("azure");
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("云端朗读");

  await page.getByLabel("搜索记录").fill("不存在的记录");
  await expect(
    page.getByText("没有符合筛选条件的记录", { exact: true })
  ).toBeVisible();
  await page
    .getByRole("button", { name: "查看全部记录", exact: true })
    .click();
  await expect(rows).toHaveCount(4);

  await rows.nth(3).click();
  await expect(rows.nth(3)).toContainText("连接检测");
  await expect(detail.getByText("0", { exact: true })).toBeVisible();
  await expect(detail.getByText("未提供", { exact: true })).toBeVisible();
});

test("paginates newer diagnostic records twenty per page", async ({ page }) => {
  const entries = Array.from({ length: 23 }, (_, index) => {
    const id = 23 - index;
    return diagnostic({
      durationMs: index + 1,
      connectionName: `分页连接 ${id}`,
      id
    });
  });
  await mockDiagnostics(page, { entries });

  await page.goto("/#/diagnostics");
  const rows = page.locator(".diagnostics-entry");
  await expect(rows).toHaveCount(20);
  await expect(page.getByText("第 1 / 2 页", { exact: true })).toBeVisible();
  await expect(rows.nth(0)).toContainText("分页连接 23");

  await page.getByRole("button", { name: "下一页", exact: true }).click();
  await expect(rows).toHaveCount(3);
  await expect(page.getByText("第 2 / 2 页", { exact: true })).toBeVisible();
  await expect(rows.nth(0)).toContainText("分页连接 3");
  await expect(rows.nth(2)).toContainText("分页连接 1");
});

test("requires confirmation before clearing and keeps records when clearing fails", async ({
  page
}) => {
  let clearResult: { status: number; message?: string } = {
    message: "清空服务暂时不可用",
    status: 500
  };
  const mocked = await mockDiagnostics(page, {
    entries: [
      diagnostic({ id: 2, connectionName: "本机 Codex" }),
      diagnostic({ id: 1, connectionName: "本机 Codex" })
    ],
    onClear: () => clearResult
  });

  await page.goto("/#/diagnostics");
  const rows = page.locator(".diagnostics-entry");
  await expect(rows).toHaveCount(2);

  await page.getByRole("button", { name: "清空记录", exact: true }).click();
  const confirmation = page.getByRole("group", {
    name: "清空调用诊断确认"
  });
  await expect(confirmation).toContainText("2 条调用诊断记录");
  await confirmation
    .getByRole("button", { name: "取消清空", exact: true })
    .click();
  await expect(confirmation).toBeHidden();
  await expect(rows).toHaveCount(2);
  expect(mocked.clearCalls()).toBe(0);

  await page.getByRole("button", { name: "清空记录", exact: true }).click();
  await confirmation
    .getByRole("button", { name: "确认清空", exact: true })
    .click();
  await expect(confirmation.getByRole("alert")).toContainText(
    "清空服务暂时不可用"
  );
  await expect(rows).toHaveCount(2);
  expect(mocked.clearCalls()).toBe(1);

  clearResult = { status: 200 };
  await confirmation
    .getByRole("button", { name: "确认清空", exact: true })
    .click();
  await expect(page.getByText("暂无调用记录", { exact: true })).toBeVisible();
  await expect(rows).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "清空记录", exact: true })
  ).toBeDisabled();
  expect(mocked.clearCalls()).toBe(2);
});
