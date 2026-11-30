import { randomUUID } from "node:crypto";

import { expect, test, type APIRequestContext } from "@playwright/test";

interface InterviewFixture {
  interviewId: string;
  role: string;
}

async function configureRoute(
  request: APIRequestContext,
  baseURL: string
): Promise<void> {
  const response = await request.put(
    `${baseURL}/api/settings/connections/e2e-api`,
    {
      data: {
        apiKey: "sk-e2e-delete-never-display",
        defaultModel: "e2e-model",
        endpoint: "http://127.0.0.1:9/v1",
        kind: "api",
        models: ["e2e-model"],
        name: "删除验收模型"
      }
    }
  );
  expect(response.status()).toBe(200);
}

async function createInterviewFixture(
  request: APIRequestContext,
  baseURL: string,
  label: string
): Promise<InterviewFixture> {
  const suffix = randomUUID();
  const resume = await request.post(`${baseURL}/api/resumes`, {
    data: {
      markdown: `# 合成删除候选人\n\n- ${label} 的隔离测试经历`,
      name: `删除验收简历 ${label}`,
      requestId: `e2e-delete-resume-${suffix}`
    }
  });
  expect(resume.status()).toBe(201);
  const resumePayload = (await resume.json()) as { id: string };

  const role = `删除验收岗位 ${label} ${suffix.slice(0, 8)}`;
  const interview = await request.post(`${baseURL}/api/interviews`, {
    data: {
      resumeId: resumePayload.id,
      role,
      requestId: `e2e-delete-interview-${suffix}`
    }
  });
  expect(interview.status()).toBe(201);
  const interviewPayload = (await interview.json()) as { id: string };
  return { interviewId: interviewPayload.id, role };
}

async function startRound(
  request: APIRequestContext,
  baseURL: string,
  interviewId: string
): Promise<string> {
  const suffix = randomUUID();
  const response = await request.post(
    `${baseURL}/api/interviews/${encodeURIComponent(interviewId)}/rounds`,
    {
      data: {
        ignoreHistory: false,
        requestId: `e2e-delete-round-${suffix}`,
        route: {
          connectionId: "e2e-api",
          model: "e2e-model"
        }
      }
    }
  );
  expect(response.status()).toBe(201);
  const round = (await response.json()) as { id: string };
  return round.id;
}

function isDeleteRequest(
  method: string,
  url: URL,
  pathname: string
): boolean {
  return method === "DELETE" && url.pathname === pathname;
}

test("deletes one interview after cancellation and recovers from failure", async ({
  page,
  request,
  baseURL
}) => {
  const serverURL = baseURL!;
  await configureRoute(request, serverURL);
  const target = await createInterviewFixture(
    request,
    serverURL,
    "待删除"
  );
  const survivor = await createInterviewFixture(
    request,
    serverURL,
    "保留"
  );

  await page.goto(`${serverURL}/#/interviews`);
  const targetCard = page
    .locator(".interview-card")
    .filter({ hasText: target.role });
  const survivorCard = page
    .locator(".interview-card")
    .filter({ hasText: survivor.role });
  await expect(targetCard).toBeVisible();
  await expect(survivorCard).toBeVisible();

  const deleteRequestIds: string[] = [];
  const countDeleteRequests = (
    pageRequest: import("@playwright/test").Request
  ) => {
    if (
      isDeleteRequest(
        pageRequest.method(),
        new URL(pageRequest.url()),
        `/api/interviews/${target.interviewId}`
      )
    ) {
      const payload = pageRequest.postDataJSON() as {
        requestId?: string;
      };
      deleteRequestIds.push(payload.requestId ?? "");
    }
  };
  page.on("request", countDeleteRequests);

  const deleteInterviewButton = targetCard.getByRole("button", {
    exact: true,
    name: "删除面试"
  });
  await expect(deleteInterviewButton).toBeVisible();
  await deleteInterviewButton.click();
  const confirmation = page.getByRole("group", { name: "删除面试确认" });
  await expect(confirmation).toBeVisible();
  await expect(confirmation).toContainText("所有轮次和重练");
  await confirmation
    .getByRole("button", { name: "取消删除面试" })
    .click();
  await expect(confirmation).toHaveCount(0);
  await expect(deleteInterviewButton).toBeFocused();
  await expect(targetCard).toBeVisible();
  expect(deleteRequestIds).toHaveLength(0);

  const failurePattern = `**/api/interviews/${target.interviewId}`;
  await page.route(failurePattern, async (route) => {
    if (route.request().method() !== "DELETE") {
      await route.continue();
      return;
    }
    await route.fulfill({
      body: JSON.stringify({
        error: {
          code: "SYNTHETIC_DELETE_FAILED",
          message: "合成删除故障"
        }
      }),
      contentType: "application/json",
      status: 503
    });
  });
  await deleteInterviewButton.click();
  await page
    .getByRole("group", { name: "删除面试确认" })
    .getByRole("button", { name: "确认删除面试" })
    .evaluate((button) => {
      (button as HTMLButtonElement).click();
      (button as HTMLButtonElement).click();
    });
  await expect(page.getByRole("alert")).toContainText("合成删除故障");
  await expect(targetCard).toBeVisible();
  expect(new URL(page.url()).hash).toBe("#/interviews");
  expect(deleteRequestIds).toHaveLength(1);
  await page.unroute(failurePattern);

  const deletedResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "DELETE" &&
      new URL(response.url()).pathname ===
        `/api/interviews/${target.interviewId}`
  );
  await page
    .getByRole("group", { name: "删除面试确认" })
    .getByRole("button", { name: "确认删除面试" })
    .click();
  expect((await deletedResponse).ok()).toBe(true);
  await expect(targetCard).toHaveCount(0);
  await expect(survivorCard).toBeVisible();
  expect(new URL(page.url()).hash).toBe("#/interviews");
  expect(deleteRequestIds).toHaveLength(2);
  expect(deleteRequestIds[0]).toBeTruthy();
  expect(deleteRequestIds[1]).toBe(deleteRequestIds[0]);

  const missing = await request.get(
    `${serverURL}/api/interviews/${target.interviewId}`
  );
  expect(missing.status()).toBe(404);
  page.off("request", countDeleteRequests);
});

test("deletes a round from its detail after cancellation and recovers from failure", async ({
  page,
  request,
  baseURL
}) => {
  const serverURL = baseURL!;
  await configureRoute(request, serverURL);
  const interview = await createInterviewFixture(
    request,
    serverURL,
    "轮次"
  );
  const roundId = await startRound(
    request,
    serverURL,
    interview.interviewId
  );

  await page.goto(
    `${serverURL}/#/rounds/${encodeURIComponent(roundId)}`
  );
  const deleteRound = page.getByRole("button", {
    exact: true,
    name: "删除本轮"
  });
  await expect(deleteRound).toBeVisible();

  const deleteRequestIds: string[] = [];
  const countDeleteRequests = (
    pageRequest: import("@playwright/test").Request
  ) => {
    if (
      isDeleteRequest(
        pageRequest.method(),
        new URL(pageRequest.url()),
        `/api/rounds/${roundId}`
      )
    ) {
      const payload = pageRequest.postDataJSON() as {
        requestId?: string;
      };
      deleteRequestIds.push(payload.requestId ?? "");
    }
  };
  page.on("request", countDeleteRequests);

  await deleteRound.click();
  const confirmation = page.getByRole("group", { name: "删除本轮确认" });
  await expect(confirmation).toBeVisible();
  await expect(confirmation).toContainText(
    "正式轮会同时删除它的重练"
  );
  await confirmation
    .getByRole("button", { name: "取消删除本轮" })
    .click();
  await expect(confirmation).toHaveCount(0);
  await expect(deleteRound).toBeFocused();
  await expect(page).toHaveURL(new RegExp(`#/rounds/${roundId}$`));
  expect(deleteRequestIds).toHaveLength(0);

  const failurePattern = `**/api/rounds/${roundId}`;
  await page.route(failurePattern, async (route) => {
    if (route.request().method() !== "DELETE") {
      await route.continue();
      return;
    }
    await route.fulfill({
      body: JSON.stringify({
        error: {
          code: "SYNTHETIC_DELETE_FAILED",
          message: "合成轮次删除故障"
        }
      }),
      contentType: "application/json",
      status: 503
    });
  });
  await deleteRound.click();
  await page
    .getByRole("group", { name: "删除本轮确认" })
    .getByRole("button", { name: "确认删除本轮" })
    .evaluate((button) => {
      (button as HTMLButtonElement).click();
      (button as HTMLButtonElement).click();
    });
  await expect(page.getByRole("alert")).toContainText(
    "合成轮次删除故障"
  );
  await expect(page).toHaveURL(new RegExp(`#/rounds/${roundId}$`));
  expect(deleteRequestIds).toHaveLength(1);
  await page.unroute(failurePattern);

  const deletedResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "DELETE" &&
      new URL(response.url()).pathname === `/api/rounds/${roundId}`
  );
  await page
    .getByRole("group", { name: "删除本轮确认" })
    .getByRole("button", { name: "确认删除本轮" })
    .click();
  expect((await deletedResponse).ok()).toBe(true);
  await expect(page).toHaveURL(/#\/interviews$/);
  const interviewCard = page
    .locator(".interview-card")
    .filter({ hasText: interview.role });
  await expect(interviewCard).toBeVisible();
  await expect(interviewCard).toContainText("未开始");
  expect(deleteRequestIds).toHaveLength(2);
  expect(deleteRequestIds[0]).toBeTruthy();
  expect(deleteRequestIds[1]).toBe(deleteRequestIds[0]);

  const missing = await request.get(`${serverURL}/api/rounds/${roundId}`);
  expect(missing.status()).toBe(404);
  page.off("request", countDeleteRequests);
});
