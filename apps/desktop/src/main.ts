import {
  app,
  BrowserWindow,
  session,
  type MediaAccessPermissionRequest,
  type PermissionCheckHandlerHandlerDetails,
  type PermissionRequest,
  type Session
} from "electron";
import { homedir } from "node:os";
import { join } from "node:path";

import { WORKSPACE_ID_HEADER } from "../../../packages/contracts/src/index.js";
import { resolveWorkspaceIdentity } from "../../service/src/workspace.js";
import {
  attachOrStartService,
  DESKTOP_WEB_PREFERENCES,
  isAllowedMediaPermission,
  isSameLocalOrigin,
  type ServiceHandle
} from "./lifecycle.js";

const DEFAULT_ORIGIN = "http://127.0.0.1:4185";

let mainWindow: BrowserWindow | null = null;
let serviceHandle: ServiceHandle | null = null;
let shutdownComplete = false;
let workspaceSession: Session | null = null;
const diagnosticWindows = new WeakSet<BrowserWindow>();

function defaultDataDirectory(): string {
  const appDataDirectory =
    process.env.LOCALAPPDATA ??
    (process.platform === "win32"
      ? join(homedir(), "AppData", "Local")
      : join(homedir(), ".local", "share"));
  return join(appDataDirectory, "InterviewAll");
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function errorPage(error: unknown, origin: string): string {
  const message =
    error instanceof Error ? error.message : "本地服务启动失败。";
  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8">
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src 'unsafe-inline'"
    >
    <title>InterviewAll 启动失败</title>
    <style>
      :root { color-scheme: light; font-family: "Segoe UI", sans-serif; }
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f4f1ea; color: #25221d; }
      main { width: min(720px, calc(100vw - 64px)); padding: 36px; border: 1px solid #d5cec0; border-radius: 18px; background: white; box-shadow: 0 18px 60px rgba(55, 44, 26, .12); }
      h1 { margin: 0 0 14px; font-size: 30px; }
      p { line-height: 1.65; }
      code { display: block; margin: 20px 0; padding: 14px; overflow-wrap: anywhere; border-radius: 10px; background: #f1eee7; }
      .hint { color: #665f54; }
    </style>
  </head>
  <body>
    <main>
      <h1>InterviewAll 无法启动</h1>
      <p>桌面端无法连接或启动已验证的本地工作区。</p>
      <code>${escapeHtml(origin)}</code>
      <p>${escapeHtml(message)}</p>
      <p class="hint">关闭此窗口后，可检查端口占用、工作区路径或运行终端中的启动错误。</p>
    </main>
  </body>
</html>`;
}

function showErrorWindow(error: unknown, origin: string): void {
  const previousWindow = mainWindow;
  const window =
    previousWindow !== null && !previousWindow.isDestroyed()
      ? previousWindow
      : new BrowserWindow({
          backgroundColor: "#f4f1ea",
          height: 560,
          show: true,
          title: "InterviewAll 启动失败",
          webPreferences: DESKTOP_WEB_PREFERENCES,
          width: 820
        });
  mainWindow = window;
  if (window !== previousWindow) {
    window.on("closed", () => {
      if (mainWindow === window) {
        mainWindow = null;
      }
    });
  }
  if (diagnosticWindows.has(window)) {
    return;
  }
  diagnosticWindows.add(window);
  window.setTitle("InterviewAll 启动失败");
  void window
    .loadURL(
      `data:text/html;charset=utf-8,${encodeURIComponent(errorPage(error, origin))}`
    )
    .catch(() => undefined);
}

function installNavigationPolicy(window: BrowserWindow, origin: string): void {
  window.webContents.on("will-navigate", (event) => {
    if (!isSameLocalOrigin(origin, event.url)) {
      event.preventDefault();
    }
  });
  window.webContents.on("will-frame-navigate", (event) => {
    if (
      event.isMainFrame &&
      !isSameLocalOrigin(origin, event.url)
    ) {
      event.preventDefault();
    }
  });
  window.webContents.on("will-redirect", (event) => {
    if (!isSameLocalOrigin(origin, event.url)) {
      event.preventDefault();
    }
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-attach-webview", (event) => {
    event.preventDefault();
  });
}

function installSessionPolicy(
  browserSession: Session,
  origin: string,
  workspaceId: string
): void {
  const httpRequests = { urls: ["http://*/*", "https://*/*"] };
  browserSession.webRequest.onBeforeRequest(
    httpRequests,
    (details, callback) => {
      callback({
        cancel: !isSameLocalOrigin(origin, details.url)
      });
    }
  );
  const isTrustedWindow = (webContentsId: number | undefined): boolean =>
    webContentsId !== undefined &&
    mainWindow !== null &&
    !mainWindow.isDestroyed() &&
    mainWindow.webContents.id === webContentsId;

  browserSession.webRequest.onBeforeSendHeaders(httpRequests, (details, callback) => {
    if (!isSameLocalOrigin(origin, details.url)) {
      callback({});
      return;
    }
    const headers = details.requestHeaders;
    for (const name of Object.keys(headers)) {
      if (name.toLowerCase() === WORKSPACE_ID_HEADER) {
        delete headers[name];
      }
    }
    headers[WORKSPACE_ID_HEADER] = workspaceId;
    callback({ requestHeaders: headers });
  });

  browserSession.webRequest.onHeadersReceived(httpRequests, (details, callback) => {
    if (!isSameLocalOrigin(origin, details.url)) {
      callback({ cancel: true });
      return;
    }
    const identities = Object.entries(details.responseHeaders ?? {}).flatMap(
      ([name, values]) => name.toLowerCase() === WORKSPACE_ID_HEADER ? values : []
    );
    if (identities.length === 1 && identities[0] === workspaceId) {
      callback({});
      return;
    }

    callback({ cancel: true });
    if (isTrustedWindow(details.webContentsId)) {
      let receivedIdentity = "缺失";
      if (identities.length === 1) {
        receivedIdentity = identities[0]!;
      } else if (identities.length > 1) {
        receivedIdentity = `重复（${identities.join(", ")}）`;
      }
      showErrorWindow(
        new Error(
          `本地响应的工作区身份“${receivedIdentity}”与当前工作区 ${workspaceId} 不一致；已阻止加载。请关闭其他 InterviewAll 实例后重新启动。`
        ),
        origin
      );
    }
  });

  browserSession.setPermissionRequestHandler(
    (webContents, permission, callback, details) => {
      if (permission !== "media") {
        callback(false);
        return;
      }
      const mediaDetails = details as MediaAccessPermissionRequest;
      callback(
        isAllowedMediaPermission({
          isMainFrame: mediaDetails.isMainFrame,
          mediaTypes: mediaDetails.mediaTypes,
          permission,
          requestingOrigin: mediaDetails.requestingUrl,
          trustedWindow: isTrustedWindow(webContents.id),
          verifiedOrigin: origin
        })
      );
    }
  );

  browserSession.setPermissionCheckHandler(
    (webContents, permission, requestingOrigin, details) => {
      const mediaDetails = details as PermissionCheckHandlerHandlerDetails;
      return isAllowedMediaPermission({
        isMainFrame: mediaDetails.isMainFrame,
        mediaType: mediaDetails.mediaType,
        permission,
        requestingOrigin:
          mediaDetails.requestingUrl ??
          mediaDetails.securityOrigin ??
          requestingOrigin,
        trustedWindow: isTrustedWindow(webContents?.id),
        verifiedOrigin: origin
      });
    }
  );
}

function createMainWindow(
  origin: string,
  browserSession: Session
): void {
  const window = new BrowserWindow({
    backgroundColor: "#f4f1ea",
    height: 860,
    show: false,
    title: "InterviewAll",
    webPreferences: {
      ...DESKTOP_WEB_PREFERENCES,
      session: browserSession
    },
    width: 1320
  });
  mainWindow = window;
  installNavigationPolicy(window, origin);
  let loadFailureReported = false;
  const reportLoadFailure = (error: unknown): void => {
    if (mainWindow === window && !loadFailureReported) {
      loadFailureReported = true;
      showErrorWindow(error, origin);
    }
  };
  window.once("ready-to-show", () => window.show());
  window.on("closed", () => {
    if (mainWindow === window) {
      mainWindow = null;
    }
  });
  window.webContents.on(
    "did-fail-load",
    (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
      if (
        isMainFrame &&
        errorCode !== -3 &&
        isSameLocalOrigin(origin, validatedUrl)
      ) {
        reportLoadFailure(
          new Error(`${errorDescription} (${errorCode}) ${validatedUrl}`),
        );
      }
    }
  );
  void window.loadURL(origin).catch(reportLoadFailure);
}

async function startDesktop(): Promise<void> {
  const origin = process.env.INTERVIEWALL_ORIGIN ?? DEFAULT_ORIGIN;
  const dataDir = process.env.INTERVIEWALL_DATA_DIR ?? defaultDataDirectory();
  try {
    const workspace = await resolveWorkspaceIdentity(dataDir);
    const serviceCli = join(
      app.getAppPath(),
      "dist",
      "service",
      "apps",
      "service",
      "src",
      "cli.js"
    );
    serviceHandle = await attachOrStartService({
      origin,
      serviceEntrypoint: {
        args: [serviceCli],
        command: process.execPath,
        cwd: app.getAppPath(),
        env: {
          ELECTRON_RUN_AS_NODE: "1",
          INTERVIEWALL_DATA_DIR: dataDir
        }
      },
      workspaceId: workspace.id
    });
    workspaceSession = session.fromPartition(
      `interviewall-workspace-${workspace.id}`,
      { cache: false }
    );
    installSessionPolicy(workspaceSession, serviceHandle.origin, workspace.id);
    createMainWindow(serviceHandle.origin, workspaceSession);
  } catch (error) {
    showErrorWindow(error, origin);
  }
}

void app.whenReady().then(startDesktop);

app.on("activate", () => {
  if (
    BrowserWindow.getAllWindows().length === 0 &&
    serviceHandle !== null &&
    workspaceSession !== null
  ) {
    createMainWindow(serviceHandle.origin, workspaceSession);
  }
});

app.on("window-all-closed", () => {
  app.quit();
});

app.on("before-quit", (event) => {
  if (
    serviceHandle?.owned === true &&
    !shutdownComplete
  ) {
    event.preventDefault();
    void serviceHandle
      .close()
      .finally(() => {
        shutdownComplete = true;
        serviceHandle = null;
        app.quit();
      });
  }
});
