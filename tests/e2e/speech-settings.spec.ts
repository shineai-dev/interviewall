import { expect, test, type APIRequestContext } from "@playwright/test";

interface SpeechConnectionResponse {
  id: string;
  kind: string;
  name: string;
  enabled: boolean;
  voice?: string;
  hasCredentials: boolean;
  credentialSourceId?: string;
  local?: {
    backend: "whisper_http" | "system_speech";
    endpoint: string | null;
    language: string;
    timeoutMs: number;
    available?: boolean;
    message?: string;
  };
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
const OWNED_TTS_NAME_PREFIX = "E2E Speech Settings TTS ";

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
  for (const category of ["asr", "tts"] as const) {
    for (const connection of settings?.[category].connections ?? []) {
      if (
        connection.name.startsWith(OWNED_NAME_PREFIX) ||
        connection.name.startsWith(OWNED_TTS_NAME_PREFIX)
      ) {
        ownedIds.add(connection.id);
      }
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
    for (const category of ["asr", "tts"] as const) {
      await request
        .put(`${baseURL}/api/speech/order`, {
          data: {
            category,
            fallback: false,
            ids: remaining[category].connections.map(
              (connection) => connection.id
            )
          }
        })
        .catch(() => undefined);
    }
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
    const seededLocalConnection = firstSettings.asr.connections.find(
      (connection) => connection.kind === "local"
    );
    expect(seededLocalConnection).toBeTruthy();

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
    const seededLocalRow = rows.filter({
      hasText: seededLocalConnection!.name
    });
    const disabledRow = rows.filter({ hasText: firstInitialName });
    const enabledRow = rows.filter({ hasText: secondInitialName });
    await expect(seededLocalRow).toBeVisible();
    await expect(disabledRow).toBeVisible();
    await expect(enabledRow).toBeVisible();
    await expect(disabledRow.getByText("首选", { exact: true })).toHaveCount(0);
    await expect(seededLocalRow.getByText("首选", { exact: true })).toBeVisible();
    await expect(enabledRow.getByText("首选", { exact: true })).toHaveCount(0);

    const rowNamesBeforeEdit = await rows.locator("strong").allTextContents();
    expect(rowNamesBeforeEdit.indexOf(firstInitialName)).toBeLessThan(
      rowNamesBeforeEdit.indexOf(secondInitialName)
    );

    // Bring both cards into view before pointer-down so the browser doesn't
    // scroll the destination underneath the source during the drag.
    await enabledRow.scrollIntoViewIfNeeded();
    await expect(disabledRow).toBeInViewport();
    await expect(enabledRow).toBeInViewport();
    const dragDownResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "PUT" &&
        new URL(response.url()).pathname === "/api/speech/order"
    );
    await disabledRow.locator(".speech-connection__grip").dragTo(enabledRow);
    const draggedDown = await dragDownResponse;
    expect(draggedDown.ok()).toBe(true);
    expect(draggedDown.request().postDataJSON()).toMatchObject({
      category: "asr",
      ids: [
        seededLocalConnection!.id,
        secondConnection!.id,
        firstConnection!.id
      ]
    });
    await expect(rows.nth(1)).toContainText(secondInitialName);
    await expect(rows.nth(2)).toContainText(firstInitialName);

    const dragUpResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "PUT" &&
        new URL(response.url()).pathname === "/api/speech/order"
    );
    await disabledRow.locator(".speech-connection__grip").dragTo(enabledRow);
    const draggedUp = await dragUpResponse;
    expect(draggedUp.ok()).toBe(true);
    expect(draggedUp.request().postDataJSON()).toMatchObject({
      category: "asr",
      ids: [
        seededLocalConnection!.id,
        firstConnection!.id,
        secondConnection!.id
      ]
    });
    await expect(rows.nth(1)).toContainText(firstInitialName);
    await expect(rows.nth(2)).toContainText(secondInitialName);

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
      ids: [
        seededLocalConnection!.id,
        secondConnection!.id,
        firstConnection!.id
      ]
    });
    await expect(rows.nth(1)).toContainText(secondEditedName);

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
      ids: [
        seededLocalConnection!.id,
        secondConnection!.id,
        firstConnection!.id
      ]
    });

    await page.reload();
    await expect(
      page.getByRole("heading", { name: "转写与朗读" })
    ).toBeVisible();
    const reloadedRows = page
      .locator(".speech-panel--asr")
      .locator(".speech-connection");
    await expect(reloadedRows.first()).toContainText(
      seededLocalConnection!.name
    );
    await expect(reloadedRows.nth(1)).toContainText(secondEditedName);
    await expect(reloadedRows.nth(2)).toContainText(firstInitialName);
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
      page.getByLabel(`启用 ${seededLocalConnection!.name}`)
    ).toBeChecked();
    const finalSettings = await readSpeechSettings(request, baseURL);
    expect(
      finalSettings.asr.connections.some(
        (connection) => connection.id === seededLocalConnection!.id
      )
    ).toBe(true);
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

test("integrates local recording configuration into ordered and toggleable ASR providers", async ({
  page,
  request,
  baseURL: configuredBaseURL
}) => {
  if (!configuredBaseURL) {
    throw new Error("Playwright baseURL is required.");
  }
  const baseURL = configuredBaseURL;
  const createdIds = new Set<string>();
  const localName = `${OWNED_NAME_PREFIX}Local whisper`;
  const cloudName = `${OWNED_NAME_PREFIX}Google backup`;

  await cleanupSpeechConnections(request, baseURL, createdIds);
  const initialSettings = await readSpeechSettings(request, baseURL);
  const seededLocalConnection = initialSettings.asr.connections.find(
    (connection) => connection.kind === "local"
  );
  expect(seededLocalConnection).toBeTruthy();

  try {
    await page.goto(`${baseURL}/#/settings`);
    await expect(
      page.getByRole("heading", { name: "转写与朗读" })
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "语音转写", exact: true })
    ).toHaveCount(0);
    await expect(page.getByLabel("转写后端")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "保存转写设置" })
    ).toHaveCount(0);

    const asrPanel = page.locator(".speech-panel--asr");
    await asrPanel
      .getByRole("button", { name: "添加转写连接" })
      .click();
    let form = asrPanel.locator(".speech-form");
    await form.getByLabel("服务类型").selectOption("local");
    await form.getByLabel("连接名称").fill(localName);
    await form.getByLabel("本地后端").selectOption("whisper_http");
    await form
      .getByLabel("回环推理地址")
      .fill("http://127.0.0.1:9/inference");
    await form.getByLabel("识别语言").fill("zh-CN");
    await form.getByLabel("转写超时毫秒").fill("60000");
    await form.getByLabel("保存后启用此连接").check();

    const localSaveResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/speech/connections"
    );
    await form.getByRole("button", { name: "保存连接" }).click();
    const localSave = await localSaveResponse;
    expect(localSave.ok()).toBe(true);
    expect(localSave.request().postDataJSON()).toMatchObject({
      category: "asr",
      enabled: true,
      kind: "local",
      local: {
        backend: "whisper_http",
        endpoint: "http://127.0.0.1:9/inference",
        language: "zh-CN",
        timeoutMs: 60000
      },
      name: localName
    });
    const localSettings = (await localSave.json()) as SpeechSettingsResponse;
    const localConnection = localSettings.asr.connections.find(
      (connection) => connection.name === localName
    );
    expect(localConnection?.kind).toBe("local");
    expect(localConnection?.local).toMatchObject({
      backend: "whisper_http",
      endpoint: "http://127.0.0.1:9/inference",
      language: "zh-CN",
      timeoutMs: 60000
    });
    createdIds.add(localConnection!.id);

    await asrPanel
      .getByRole("button", { name: "添加转写连接" })
      .click();
    form = asrPanel.locator(".speech-form");
    await form.getByLabel("服务类型").selectOption("google");
    await form.getByLabel("连接名称").fill(cloudName);
    await form.getByLabel("API Key").fill("synthetic-local-order-key");
    await form.getByLabel("保存后启用此连接").check();
    const cloudSaveResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/speech/connections"
    );
    await form.getByRole("button", { name: "保存连接" }).click();
    const cloudSave = await cloudSaveResponse;
    expect(cloudSave.ok()).toBe(true);
    const cloudSettings = (await cloudSave.json()) as SpeechSettingsResponse;
    const cloudConnection = cloudSettings.asr.connections.find(
      (connection) => connection.name === cloudName
    );
    expect(cloudConnection?.kind).toBe("google");
    createdIds.add(cloudConnection!.id);

    const localRow = asrPanel
      .locator(".speech-connection")
      .filter({ hasText: localName });
    const orderResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "PUT" &&
        new URL(response.url()).pathname === "/api/speech/order"
    );
    await localRow
      .getByRole("button", { name: `下移 ${localName}` })
      .click();
    const ordered = await orderResponse;
    expect(ordered.ok()).toBe(true);
    expect(ordered.request().postDataJSON()).toMatchObject({
      category: "asr",
      ids: [
        seededLocalConnection!.id,
        cloudConnection!.id,
        localConnection!.id
      ]
    });

    const localToggle = page.getByLabel(`启用 ${localName}`);
    await expect(localToggle).toBeChecked();
    const toggleResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/speech/connections"
    );
    await localToggle.click();
    const toggled = await toggleResponse;
    expect(toggled.ok()).toBe(true);
    expect(toggled.request().postDataJSON()).toMatchObject({
      category: "asr",
      enabled: false,
      id: localConnection!.id,
      kind: "local",
      local: {
        backend: "whisper_http",
        endpoint: "http://127.0.0.1:9/inference",
        language: "zh-CN",
        timeoutMs: 60000
      },
      name: localName
    });
    await expect(localToggle).not.toBeChecked();

    await page.reload();
    const reloadedRows = page
      .locator(".speech-panel--asr")
      .locator(".speech-connection");
    await expect(reloadedRows.first()).toContainText(
      seededLocalConnection!.name
    );
    await expect(reloadedRows.nth(1)).toContainText(cloudName);
    await expect(reloadedRows.last()).toContainText(localName);
    await expect(page.getByLabel(`启用 ${localName}`)).not.toBeChecked();

    await reloadedRows
      .last()
      .getByRole("button", { name: `编辑 ${localName}` })
      .click();
    form = page.locator(".speech-panel--asr").locator(".speech-form");
    await expect(form.getByLabel("本地后端")).toHaveValue("whisper_http");
    await expect(form.getByLabel("回环推理地址")).toHaveValue(
      "http://127.0.0.1:9/inference"
    );
    await expect(form.getByLabel("识别语言")).toHaveValue("zh-CN");
    await expect(form.getByLabel("转写超时毫秒")).toHaveValue("60000");
    await form.getByRole("button", { name: "取消" }).click();

    page.once("dialog", (dialog) => void dialog.accept());
    const deleteLocalResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "DELETE" &&
        new URL(response.url()).pathname ===
          `/api/speech/connections/${encodeURIComponent(localConnection!.id)}`
    );
    await page
      .getByRole("button", { name: `删除 ${localName}` })
      .click();
    expect((await deleteLocalResponse).ok()).toBe(true);

    page.once("dialog", (dialog) => void dialog.accept());
    const deleteCloudResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "DELETE" &&
        new URL(response.url()).pathname ===
          `/api/speech/connections/${encodeURIComponent(cloudConnection!.id)}`
    );
    await page
      .getByRole("button", { name: `删除 ${cloudName}` })
      .click();
    expect((await deleteCloudResponse).ok()).toBe(true);
  } finally {
    await cleanupSpeechConnections(request, baseURL, createdIds);
  }
});

test("keeps an added local ASR configuration independent from the migrated local default", async ({
  page,
  request,
  baseURL: configuredBaseURL
}) => {
  if (!configuredBaseURL) {
    throw new Error("Playwright baseURL is required.");
  }
  const baseURL = configuredBaseURL;
  const createdIds = new Set<string>();
  const addedName = `${OWNED_NAME_PREFIX}Windows local`;

  await cleanupSpeechConnections(request, baseURL, createdIds);

  try {
    const baseline = await readSpeechSettings(request, baseURL);
    const migratedLocal = baseline.asr.connections.find(
      (connection) => connection.kind === "local"
    );
    expect(migratedLocal).toBeTruthy();
    expect(migratedLocal?.local).toBeTruthy();
    const migratedSettings = {
      backend: migratedLocal!.local!.backend,
      endpoint: migratedLocal!.local!.endpoint,
      language: migratedLocal!.local!.language,
      timeoutMs: migratedLocal!.local!.timeoutMs
    };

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
    await form.getByLabel("服务类型").selectOption("local");
    await form.getByLabel("连接名称").fill(addedName);
    await form.getByLabel("本地后端").selectOption("system_speech");
    await form.getByLabel("识别语言").fill("en-US");
    await form.getByLabel("转写超时毫秒").fill("32000");

    const addResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/speech/connections"
    );
    await form.getByRole("button", { name: "保存连接" }).click();
    const addResponse = await addResponsePromise;
    expect(addResponse.ok()).toBe(true);
    const addedSettings =
      (await addResponse.json()) as SpeechSettingsResponse;
    const addedConnection = addedSettings.asr.connections.find(
      (connection) => connection.name === addedName
    );
    expect(addedConnection).toMatchObject({
      kind: "local",
      local: {
        backend: "system_speech",
        endpoint: null,
        language: "en-US",
        timeoutMs: 32000
      }
    });
    createdIds.add(addedConnection!.id);
    expect(addedConnection!.id).not.toBe(migratedLocal!.id);
    expect(
      addedSettings.asr.connections.filter(
        (connection) => connection.kind === "local"
      )
    ).toHaveLength(2);
    expect(
      addedSettings.asr.connections.find(
        (connection) => connection.id === migratedLocal!.id
      )
    ).toMatchObject({
      enabled: migratedLocal!.enabled,
      kind: "local",
      local: migratedSettings
    });

    const rows = asrPanel.locator(".speech-connection");
    const migratedRow = rows.filter({ hasText: migratedLocal!.name });
    const addedRow = rows.filter({ hasText: addedName });
    await expect(migratedRow).toBeVisible();
    await expect(addedRow).toBeVisible();

    await addedRow
      .getByRole("button", { name: `编辑 ${addedName}` })
      .click();
    form = asrPanel.locator(".speech-form");
    await expect(form.getByLabel("本地后端")).toHaveValue("system_speech");
    await expect(form.getByLabel("识别语言")).toHaveValue("en-US");
    await expect(form.getByLabel("转写超时毫秒")).toHaveValue("32000");
    await form.getByRole("button", { name: "取消" }).click();

    await migratedRow
      .getByRole("button", { name: `编辑 ${migratedLocal!.name}` })
      .click();
    form = asrPanel.locator(".speech-form");
    await expect(form.getByLabel("本地后端")).toHaveValue(
      migratedSettings.backend
    );
    await expect(form.getByLabel("识别语言")).toHaveValue(
      migratedSettings.language
    );
    await expect(form.getByLabel("转写超时毫秒")).toHaveValue(
      String(migratedSettings.timeoutMs)
    );
    await form.getByRole("button", { name: "取消" }).click();

    const addedToggle = page.getByLabel(`启用 ${addedName}`);
    await expect(addedToggle).not.toBeChecked();
    const toggleResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/speech/connections"
    );
    await addedToggle.click();
    const toggleResponse = await toggleResponsePromise;
    expect(toggleResponse.ok()).toBe(true);
    expect(toggleResponse.request().postDataJSON()).toMatchObject({
      category: "asr",
      enabled: true,
      id: addedConnection!.id,
      kind: "local",
      local: {
        backend: "system_speech",
        endpoint: null,
        language: "en-US",
        timeoutMs: 32000
      },
      name: addedName
    });
    const toggledSettings =
      (await toggleResponse.json()) as SpeechSettingsResponse;
    expect(
      toggledSettings.asr.connections.find(
        (connection) => connection.id === migratedLocal!.id
      )
    ).toMatchObject({
      enabled: migratedLocal!.enabled,
      local: migratedSettings
    });
    await expect(page.getByLabel(`启用 ${migratedLocal!.name}`)).toHaveJSProperty(
      "checked",
      migratedLocal!.enabled
    );

    await page.reload();
    const reloadedPanel = page.locator(".speech-panel--asr");
    const reloadedMigratedRow = reloadedPanel
      .locator(".speech-connection")
      .filter({ hasText: migratedLocal!.name });
    const reloadedAddedRow = reloadedPanel
      .locator(".speech-connection")
      .filter({ hasText: addedName });
    await expect(reloadedMigratedRow).toBeVisible();
    await expect(reloadedAddedRow).toBeVisible();

    await reloadedAddedRow
      .getByRole("button", { name: `编辑 ${addedName}` })
      .click();
    form = reloadedPanel.locator(".speech-form");
    await expect(form.getByLabel("本地后端")).toHaveValue("system_speech");
    await expect(form.getByLabel("识别语言")).toHaveValue("en-US");
    await expect(form.getByLabel("转写超时毫秒")).toHaveValue("32000");
    await form.getByRole("button", { name: "取消" }).click();

    await reloadedMigratedRow
      .getByRole("button", { name: `编辑 ${migratedLocal!.name}` })
      .click();
    form = reloadedPanel.locator(".speech-form");
    await expect(form.getByLabel("本地后端")).toHaveValue(
      migratedSettings.backend
    );
    await expect(form.getByLabel("识别语言")).toHaveValue(
      migratedSettings.language
    );
    await expect(form.getByLabel("转写超时毫秒")).toHaveValue(
      String(migratedSettings.timeoutMs)
    );
    await form.getByRole("button", { name: "取消" }).click();

    const reloadedRows = reloadedPanel.locator(".speech-connection");
    await expect(reloadedRows).toHaveCount(2);
    const migratedIndex = await reloadedRows
      .filter({ hasText: migratedLocal!.name })
      .evaluate((element) =>
        Array.from(element.parentElement?.children ?? []).indexOf(element)
      );
    const addedIndex = await reloadedAddedRow.evaluate((element) =>
      Array.from(element.parentElement?.children ?? []).indexOf(element)
    );
    const draggedDown = migratedIndex < addedIndex;
    const dragResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === "PUT" &&
        new URL(response.url()).pathname === "/api/speech/order"
    );
    if (draggedDown) {
      await reloadedMigratedRow.dragTo(reloadedAddedRow);
    } else {
      await reloadedAddedRow.dragTo(reloadedMigratedRow);
    }
    const dragResponse = await dragResponsePromise;
    expect(dragResponse.ok()).toBe(true);
    const movedId = draggedDown ? migratedLocal!.id : addedConnection!.id;
    const movedName = draggedDown ? migratedLocal!.name : addedName;
    const dragDownBody = dragResponse.request().postDataJSON() as {
      ids: string[];
    };
    expect(dragDownBody.ids[dragDownBody.ids.length - 1]).toBe(movedId);
    const postDragIds = await reloadedRows.locator("strong").allTextContents();
    expect(postDragIds[postDragIds.length - 1]).toBe(movedName);

    const dragBackResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === "PUT" &&
        new URL(response.url()).pathname === "/api/speech/order"
    );
    await reloadedRows.last().dragTo(reloadedRows.first());
    const dragBackResponse = await dragBackResponsePromise;
    expect(dragBackResponse.ok()).toBe(true);
    const dragBackBody = dragBackResponse.request().postDataJSON() as {
      ids: string[];
    };
    expect(dragBackBody.ids[0]).toBe(movedId);
    const postDragBackIds = await reloadedRows
      .locator("strong")
      .allTextContents();
    expect(postDragBackIds[0]).toBe(movedName);
  } finally {
    await cleanupSpeechConnections(request, baseURL, createdIds);
  }
});

test("persists synthetic TTS connections through edit, order, fallback, audio test, reload, and delete", async ({
  page,
  request,
  baseURL: configuredBaseURL
}) => {
  if (!configuredBaseURL) {
    throw new Error("Playwright baseURL is required.");
  }
  const baseURL = configuredBaseURL;
  const createdIds = new Set<string>();
  const initialName = `${OWNED_TTS_NAME_PREFIX}Google initial`;
  const editedName = `${OWNED_TTS_NAME_PREFIX}Google edited`;

  await cleanupSpeechConnections(request, baseURL, createdIds);

  try {
    const baseline = await readSpeechSettings(request, baseURL);
    expect(baseline.tts.connections).toHaveLength(1);
    const edge = baseline.tts.connections[0];
    expect(edge).toMatchObject({ enabled: true, kind: "edge" });

    await page.goto(`${baseURL}/#/settings`);
    const panel = page.locator(".speech-panel--tts");
    await expect(panel.locator(".speech-connection")).toHaveCount(1);
    await expect(
      panel.locator(".speech-connection").first().getByText("首选", {
        exact: true
      })
    ).toBeVisible();

    await panel.getByRole("button", { name: "添加朗读连接" }).click();
    let form = panel.locator(".speech-form");
    await form.getByLabel("服务类型").selectOption("google");
    await form.getByLabel("连接名称").fill(initialName);
    await form.getByLabel("音色标识（可选）").fill("zh-CN-Chirp3-HD-Aoede");
    await form
      .getByRole("textbox", { name: "API Key", exact: true })
      .fill("synthetic-google-tts-key");

    const addResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/speech/connections"
    );
    await form.getByRole("button", { name: "保存连接" }).click();
    const addResponse = await addResponsePromise;
    expect(addResponse.ok()).toBe(true);
    const addedSettings =
      (await addResponse.json()) as SpeechSettingsResponse;
    const google = addedSettings.tts.connections.find(
      (connection) => connection.name === initialName
    );
    expect(google).toMatchObject({
      enabled: false,
      kind: "google",
      voice: "zh-CN-Chirp3-HD-Aoede"
    });
    createdIds.add(google!.id);

    const rows = panel.locator(".speech-connection");
    await expect(rows).toHaveCount(2);
    await expect(rows.first()).toContainText(edge.name);
    await expect(rows.first().getByText("首选", { exact: true })).toBeVisible();

    await rows
      .filter({ hasText: initialName })
      .getByRole("button", { name: `编辑 ${initialName}` })
      .click();
    form = panel.locator(".speech-form");
    await expect(form.getByLabel("服务类型")).toBeDisabled();
    await expect(form.getByLabel("音色标识（可选）")).toHaveValue(
      "zh-CN-Chirp3-HD-Aoede"
    );
    await form.getByLabel("连接名称").fill(editedName);
    const editResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/speech/connections"
    );
    await form.getByRole("button", { name: "保存连接" }).click();
    expect((await editResponsePromise).ok()).toBe(true);

    const googleRow = rows.filter({ hasText: editedName });
    const toggleResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/speech/connections"
    );
    await googleRow.getByLabel(`启用 ${editedName}`).click();
    expect((await toggleResponsePromise).ok()).toBe(true);
    await expect(googleRow.getByLabel(`启用 ${editedName}`)).toBeChecked();
    await expect(rows.first().getByText("首选", { exact: true })).toBeVisible();

    const dragResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === "PUT" &&
        new URL(response.url()).pathname === "/api/speech/order"
    );
    await rows.first().dragTo(rows.last());
    const dragResponse = await dragResponsePromise;
    expect(dragResponse.ok()).toBe(true);
    expect(dragResponse.request().postDataJSON()).toMatchObject({
      category: "tts",
      ids: [google!.id, edge.id]
    });
    await expect(rows.first()).toContainText(editedName);
    await expect(rows.first().getByText("首选", { exact: true })).toBeVisible();

    await page.route("**/api/speech/test", async (route) => {
      await route.fulfill({
        body: Buffer.from("RIFFsynthetic-audio", "ascii"),
        contentType: "audio/wav",
        status: 200
      });
    });
    const testResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/speech/test"
    );
    await googleRow
      .getByRole("button", { name: `测试 ${editedName}` })
      .click();
    expect((await testResponsePromise).ok()).toBe(true);
    await expect(page.getByLabel("朗读试听音频")).toBeVisible();

    const fallback = page.getByLabel("朗读自动降级");
    await expect(fallback).not.toBeChecked();
    const fallbackResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === "PUT" &&
        new URL(response.url()).pathname === "/api/speech/order"
    );
    await fallback.check();
    const fallbackResponse = await fallbackResponsePromise;
    expect(fallbackResponse.ok()).toBe(true);
    expect(fallbackResponse.request().postDataJSON()).toMatchObject({
      category: "tts",
      fallback: true,
      ids: [google!.id, edge.id]
    });

    await page.reload();
    const reloadedRows = page
      .locator(".speech-panel--tts")
      .locator(".speech-connection");
    await expect(reloadedRows.first()).toContainText(editedName);
    await expect(reloadedRows.last()).toContainText(edge.name);
    await expect(page.getByLabel("朗读自动降级")).toBeChecked();

    page.once("dialog", (dialog) => void dialog.accept());
    const deleteResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === "DELETE" &&
        new URL(response.url()).pathname ===
          `/api/speech/connections/${encodeURIComponent(google!.id)}`
    );
    await page
      .getByRole("button", { name: `删除 ${editedName}` })
      .click();
    expect((await deleteResponsePromise).ok()).toBe(true);
    await expect(page.locator(".speech-panel--tts .speech-connection")).toHaveCount(
      1
    );
  } finally {
    await cleanupSpeechConnections(request, baseURL, createdIds);
  }
});
