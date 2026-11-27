import { expect, test, type APIRequestContext } from "@playwright/test";

interface SpeechConnectionResponse {
  id: string;
  kind: string;
  name: string;
  enabled: boolean;
  voice?: string;
  hasCredentials: boolean;
  credentialSourceId?: string;
}

interface SpeechSettingsResponse {
  asr: {
    fallback: boolean;
    connections: SpeechConnectionResponse[];
  };
  tts: {
    fallback: boolean;
    connections: SpeechConnectionResponse[];
  };
}

const OWNED_NAME_PREFIX = "E2E Speech Settings ASR ";

async function readSpeechSettings(
  request: APIRequestContext,
  baseURL: string
): Promise<SpeechSettingsResponse> {
  const response = await request.get(`${baseURL}/api/speech/settings`);
  expect(response.status()).toBe(200);
  return (await response.json()) as SpeechSettingsResponse;
}

async function cleanupSpeechConnections(
  request: APIRequestContext,
  baseURL: string,
  createdIds: Set<string>
): Promise<void> {
  const settings = await readSpeechSettings(request, baseURL).catch(
    () => undefined
  );
  const ownedIds = new Set(createdIds);
  for (const connection of settings?.asr.connections ?? []) {
    if (connection.name.startsWith(OWNED_NAME_PREFIX)) {
      ownedIds.add(connection.id);
    }
  }
  for (const id of ownedIds) {
    await request
      .delete(`${baseURL}/api/speech/connections/${encodeURIComponent(id)}`)
      .catch(() => undefined);
  }

  const remaining = await readSpeechSettings(request, baseURL).catch(
    () => undefined
  );
  if (remaining) {
    await request
      .put(`${baseURL}/api/speech/order`, {
        data: {
          category: "asr",
          fallback: false,
          ids: remaining.asr.connections.map((connection) => connection.id)
        }
      })
      .catch(() => undefined);
  }
}

test("persists synthetic ASR connections through add, edit, order, fallback, reload, and delete", async ({
  page,
  request,
  baseURL: configuredBaseURL
}) => {
  if (!configuredBaseURL) {
    throw new Error("Playwright baseURL is required.");
  }
  const baseURL = configuredBaseURL;
  const createdIds = new Set<string>();
  const firstInitialName = `${OWNED_NAME_PREFIX}Google disabled`;
  const secondInitialName = `${OWNED_NAME_PREFIX}Groq enabled`;
  const secondEditedName = `${OWNED_NAME_PREFIX}Groq edited`;

  await cleanupSpeechConnections(request, baseURL, createdIds);

  try {
    await page.goto(`${baseURL}/#/settings`);
    await expect(
      page.getByRole("heading", { name: "转写与朗读" })
    ).toBeVisible();

    const asrPanel = page.locator(".speech-panel--asr");
    const addButton = asrPanel.getByRole("button", {
      name: "添加转写连接"
    });

    await addButton.click();
    let form = asrPanel.locator(".speech-form");
    await form.getByLabel("服务类型").selectOption("google");
    await form.getByLabel("连接名称").fill(firstInitialName);
    await form.getByLabel("API Key").fill("synthetic-google-asr-key");
    await expect(form.getByLabel("保存后启用此连接")).not.toBeChecked();

    const firstSaveResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/speech/connections"
    );
    await form.getByRole("button", { name: "保存连接" }).click();
    const firstSave = await firstSaveResponse;
    expect(firstSave.ok()).toBe(true);
    const firstSettings = (await firstSave.json()) as SpeechSettingsResponse;
    const firstConnection = firstSettings.asr.connections.find(
      (connection) => connection.name === firstInitialName
    );
    expect(firstConnection).toBeTruthy();
    createdIds.add(firstConnection!.id);

    await addButton.click();
    form = asrPanel.locator(".speech-form");
    await form.getByLabel("服务类型").selectOption("groq");
    await form.getByLabel("连接名称").fill(secondInitialName);
    await form.getByLabel("API Key").fill("synthetic-groq-asr-key");
    await form.getByLabel("保存后启用此连接").check();

    const secondSaveResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/speech/connections"
    );
    await form.getByRole("button", { name: "保存连接" }).click();
    const secondSave = await secondSaveResponse;
    expect(secondSave.ok()).toBe(true);
    const secondSettings = (await secondSave.json()) as SpeechSettingsResponse;
    const secondConnection = secondSettings.asr.connections.find(
      (connection) => connection.name === secondInitialName
    );
    expect(secondConnection).toBeTruthy();
    createdIds.add(secondConnection!.id);

    const rows = asrPanel.locator(".speech-connection");
    const disabledRow = rows.filter({ hasText: firstInitialName });
    const enabledRow = rows.filter({ hasText: secondInitialName });
    await expect(disabledRow).toBeVisible();
    await expect(enabledRow).toBeVisible();
    await expect(disabledRow.getByText("首选", { exact: true })).toHaveCount(0);
    await expect(enabledRow.getByText("首选", { exact: true })).toBeVisible();

    const rowNamesBeforeEdit = await rows.locator("strong").allTextContents();
    expect(rowNamesBeforeEdit.indexOf(firstInitialName)).toBeLessThan(
      rowNamesBeforeEdit.indexOf(secondInitialName)
    );

    const dragDownResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "PUT" &&
        new URL(response.url()).pathname === "/api/speech/order"
    );
    await rows.first().dragTo(rows.last());
    const draggedDown = await dragDownResponse;
    expect(draggedDown.ok()).toBe(true);
    expect(draggedDown.request().postDataJSON()).toMatchObject({
      category: "asr",
      ids: [secondConnection!.id, firstConnection!.id]
    });
    await expect(rows.first()).toContainText(secondInitialName);
    await expect(rows.last()).toContainText(firstInitialName);

    const dragUpResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "PUT" &&
        new URL(response.url()).pathname === "/api/speech/order"
    );
    await rows.last().dragTo(rows.first());
    const draggedUp = await dragUpResponse;
    expect(draggedUp.ok()).toBe(true);
    expect(draggedUp.request().postDataJSON()).toMatchObject({
      category: "asr",
      ids: [firstConnection!.id, secondConnection!.id]
    });
    await expect(rows.first()).toContainText(firstInitialName);
    await expect(rows.last()).toContainText(secondInitialName);

    await enabledRow
      .getByRole("button", { name: `编辑 ${secondInitialName}` })
      .click();
    form = asrPanel.locator(".speech-form");
    await expect(form.getByLabel("服务类型")).toBeDisabled();
    await form.getByLabel("连接名称").fill(secondEditedName);

    const editResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/speech/connections"
    );
    await form.getByRole("button", { name: "保存连接" }).click();
    const edited = await editResponse;
    expect(edited.ok()).toBe(true);
    const editedSettings = (await edited.json()) as SpeechSettingsResponse;
    expect(
      editedSettings.asr.connections.find(
        (connection) => connection.id === secondConnection!.id
      )?.name
    ).toBe(secondEditedName);

    const editedEnabledRow = rows.filter({ hasText: secondEditedName });
    const orderResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "PUT" &&
        new URL(response.url()).pathname === "/api/speech/order"
    );
    await editedEnabledRow
      .getByRole("button", { name: `上移 ${secondEditedName}` })
      .click();
    const reordered = await orderResponse;
    expect(reordered.ok()).toBe(true);
    expect(reordered.request().postDataJSON()).toMatchObject({
      category: "asr",
      ids: [secondConnection!.id, firstConnection!.id]
    });
    await expect(rows.first()).toContainText(secondEditedName);

    const fallback = page.getByLabel("转写自动降级");
    await expect(fallback).not.toBeChecked();
    const fallbackResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "PUT" &&
        new URL(response.url()).pathname === "/api/speech/order"
    );
    await fallback.check();
    const fallbackSaved = await fallbackResponse;
    expect(fallbackSaved.ok()).toBe(true);
    expect(fallbackSaved.request().postDataJSON()).toMatchObject({
      category: "asr",
      fallback: true,
      ids: [secondConnection!.id, firstConnection!.id]
    });

    await page.reload();
    await expect(
      page.getByRole("heading", { name: "转写与朗读" })
    ).toBeVisible();
    const reloadedRows = page
      .locator(".speech-panel--asr")
      .locator(".speech-connection");
    await expect(reloadedRows.first()).toContainText(secondEditedName);
    await expect(reloadedRows.nth(1)).toContainText(firstInitialName);
    await expect(page.getByLabel("转写自动降级")).toBeChecked();

    page.once("dialog", (dialog) => void dialog.accept());
    const deleteEditedResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "DELETE" &&
        new URL(response.url()).pathname ===
          `/api/speech/connections/${encodeURIComponent(secondConnection!.id)}`
    );
    await page
      .getByRole("button", { name: `删除 ${secondEditedName}` })
      .click();
    expect((await deleteEditedResponse).ok()).toBe(true);

    page.once("dialog", (dialog) => void dialog.accept());
    const deleteFirstResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "DELETE" &&
        new URL(response.url()).pathname ===
          `/api/speech/connections/${encodeURIComponent(firstConnection!.id)}`
    );
    await page
      .getByRole("button", { name: `删除 ${firstInitialName}` })
      .click();
    expect((await deleteFirstResponse).ok()).toBe(true);

    await expect(
      page.getByText("当前没有启用的云端转写。已有本地转写设置保持生效。")
    ).toBeVisible();
    const finalSettings = await readSpeechSettings(request, baseURL);
    expect(
      finalSettings.asr.connections.some(
        (connection) =>
          connection.id === firstConnection!.id ||
          connection.id === secondConnection!.id
      )
    ).toBe(false);
  } finally {
    await cleanupSpeechConnections(request, baseURL, createdIds);
  }
});
