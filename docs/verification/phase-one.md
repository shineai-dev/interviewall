# InterviewAll 一期验收

## 环境

- 本次 E2E 审查修订在 `feature/phase-one` 上进行，起点为集成提交 `b0f3d16`。
- Windows x64
- 实际验收开发运行时：Node `26.13.0`
- 桌面运行时：Electron `45.4.1`，内嵌 Node `24.22.3`
- 浏览器：Microsoft Edge

包元数据保留 Node `>=22.22.1` 的最低版本，但本任务只实际验证了上述
Node `26.13.0` 和 Electron 内嵌 Node `24.22.3`。其他版本未据此推断为已支持。

Electron 官方 Windows x64 ZIP 的已认证 SHA-256 为
`2BA6223AFA9121F42831FEFE92C434334907540165294FC56697449D12E7CFE9`。
本任务未修改 Windows 应用控制、执行策略或网络策略。

## 自动化场景

`tests/desktop.test.ts` 覆盖：

- 匹配的应用身份和工作区复用已有服务。
- 其他应用占用端口时返回可诊断的 `SERVICE_IDENTITY_MISMATCH`。
- InterviewAll 服务属于其他工作区时返回 `WORKSPACE_MISMATCH`。
- 桌面关闭后，独立启动的服务继续运行。
- 自启子进程通过 IPC 完成关闭钩子后才退出。
- 自启子进程提前退出时返回 `SERVICE_EXITED` 和有限长度的诊断输出。
- 并发独立服务赢得端口时，只复用该服务，不生成错误的 owned handle。
- 麦克风只允许可信窗口、主框架、精确同源和纯音频请求。
- 其他来源、非主框架、摄像头、混合媒体和非媒体权限均拒绝。
- 渲染端启用 context isolation 和 sandbox，禁用 Node 集成。

`tests/e2e-data-directory.test.ts` 验证已有调用方工作区在解析阶段被拒绝，合成哨兵
及目录内容保持原样。Playwright 根进程为每次运行创建临时工作区，worker 和测试服务
使用继承的标识验证目录，只有创建者负责清理。测试服务在启动本地服务、打开 SQLite
之前完成验证。直接启动测试服务时会分配一个新工作区。

`tests/e2e/desktop.spec.ts` 使用临时工作区和合成数据覆盖：

- Web 创建简历 v1、创建面试并开始第 1 轮。
- Web 上传合成录音。第一次转写失败，录音仍保存在未提交草稿中。
- Web 保存简历 v2。Electron 恢复第 1 轮并重试同一草稿。断言草稿 ID 一致、没有新增
  草稿，且两次 ASR 请求的 WAV 文件字节完全相同。比较仅使用 multipart 的文件内容。
- Electron 实际申请合成麦克风、转写、校对并提交回答。
- 实际应用页面可见后，从应用文档注入指向独立回环 HTTP 监听器的合成链接；可信 URL
  保持不变，监听器收到零请求，摄像头媒体请求被拒绝。
- 第 1 轮始终使用 v1。桌面报告生成后以 v2 为基线、v1 为证据生成 AI 草稿。在 Electron
  修改生成内容并核对实时 diff 后保存 v3。
- 关闭 Electron 后，Web 使用的独立服务仍可访问。
- Edge 打开 v3 并核对保存后的完整 Markdown，再使用 v3 开始第 2 轮，显示 v1 → v3 提示。
- 第 2 轮进行中保存 v4，查看 v3 → v4 的实际版本 diff；第 2 轮继续固定 v3。
- 从第 1 轮报告完成并打开一个故障处置重练报告；重练使用 v4、父轮为 v1。
- 两轮正式报告显示趋势，比较区域包含重练子轮。
- 开始第 3 轮时自动采用 v4，并显示 v3 → v4 提示。
- 桌面启动自己持有的服务时，关闭桌面后该服务停止。
- 其他应用占用配置端口时，桌面显示“InterviewAll 无法启动”诊断页。

所有简历、面试问题、回答、录音和模型响应均为合成数据。桌面 E2E 的转写连接使用
本地 HTTP 协议替身。模型路由、报告、优化和比较使用仓库内的合成模型网关。

语音验收使用合成麦克风输入和本地转写协议替身。两种语音后端在实际转写前都会
调用 FFmpeg；因此语音需要 FFmpeg，仅文字使用不需要。可通过
`INTERVIEWALL_FFMPEG_PATH` 指定可执行文件路径，否则使用 `PATH` 中的
`ffmpeg`。

## 真实连接范围

集成验收使用 Electron `45.4.1` 做了一次独立的生产入口冒烟测试。Electron 通过实际编译的
本地 CLI `dist/service/apps/service/src/cli.js` 在新建的 `mkdtemp` 工作区和随机回环
端口自启服务。通过 Edge 界面创建含合成
Markdown 的简历 v1 后，重新加载 Electron 页面，看到相同的标题。关闭 Electron 后，
它持有的服务停止响应。该冒烟验收只用到文字工作流，没有调用模型或语音转写适配器。
专用桌面 E2E 使用合成模型网关与本地 ASR 协议替身。

本任务验证了真实 Electron 运行时、真实 Edge、真实本地 HTTP 服务、SQLite
共享存储、Electron IPC 生命周期和 Chromium 合成麦克风。没有向外部模型提供商
发送请求，也没有使用真实个人录音或凭据。

真实模型连接仍需在“设置”中由用户配置。`System.Speech` 的实际 Windows 识别器
已在任务 8 使用合成中文样音验证；本任务的桌面端到端转写使用本地协议替身，以
保证可重复和离线执行。

## 安全验收

- Electron 主进程只加载健康身份和工作区都匹配的回环服务。
- `will-navigate`、`will-frame-navigate` 与 `will-redirect` 都使用 `event.url`
  执行精确同源检查；会话请求过滤也取消非可信来源的 HTTP(S) 请求。
- 新窗口和 WebView 被拒绝。
- 请求与检查权限时，只允许可信主窗口的主框架、精确同源、纯音频媒体。
- `contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`、
  `webSecurity: true`。
- 服务保持 `127.0.0.1` 监听和同源写入限制。

## 桌面交付基线命令记录

以下结果来自原桌面交付分支 `feature/phase-one-desktop`，其开发基线为 `dce7e0e`。

```text
npm ci
  142 packages added; 0 vulnerabilities

npm run typecheck
  passed

npm test
  11 files passed; 135 tests passed

npm run test:desktop
  1 file passed; 10 tests passed

npm run build
  service, Web and desktop builds passed

npx playwright test --project=edge --workers=1 --reporter=line
  25 passed (1.1m)

npm run test:e2e:desktop
  3 passed (20.9s), using INTERVIEWALL_E2E_PORT=4201

npx playwright test --workers=1 --reporter=line
  28 passed (1.4m), Edge and desktop projects on default port 4199

Electron runtime probe
  Electron 45.4.1; Node 24.22.3; node:sqlite DatabaseSync.isTransaction boolean;
  AbortSignal.any function

git diff --check
  passed
```

## 桌面集成复验

在 `feature/phase-one` 的 `2a3f09e` 上通过了 typecheck、三端构建、19 项桌面生命周期测试和 3 项 Electron 端到端测试。

- 独立启动的第二个服务争抢同一端口时，正在转写的草稿保留原认领信息。已有服务继续处理原工作区。
- 桌面绑定工作区 A 后，用同一端口上的工作区 B 和无关 HTTP 服务分别替换监听者。更新前，实际 Electron 能看到两种替换页面。更新后，两次都显示重启诊断，普通浏览器仍可访问替换服务。
- 在新的临时目录中，以 Electron 45.4.1 启动正式构建的本地服务。Edge 写入合成 Markdown 简历，Electron 重新打开时读取了同一版本。关闭桌面后，自启服务停止。
- 使用合成的中文 WAV，在 Windows System.Speech 配置上得到了 30 个可用字符。识别结果可以在提交前校对。

## 一期合并验收

2026-11-26 在 Windows x64 验收 `feature/phase-one` 的应用代码 `bc1f3a3`。宿主使用 Node 26.13.0，Electron 45.4.1 内嵌 Node 24.22.3。

| 检查 | 结果 |
| --- | --- |
| `npm ci` | 安装 142 个依赖包 |
| `npm run typecheck` | 通过 |
| `npm run build` | 本地服务、Web、Electron 均构建通过 |
| `npm test` | 12 个文件，174 项通过 |
| `npx playwright test --workers=1 --reporter=line` | 36 项 Edge 与 4 项 Electron 端到端测试通过 |
| `git diff --check dd6ebad..HEAD` | 通过 |

两端验收从 v1 开始，进行中的轮次保留原版简历。复盘以最新的 v2 生成草稿，Electron 编辑并核对实时 diff 后保存 v3，Edge 读取相同正文。下一轮提示 v1 到 v3，第三轮采用 v4。验收同时覆盖重练报告、趋势对比，以及在另一端重试同一段录音时 WAV 文件内容完全一致。

实际 Electron 另行验证了同一用户配置和端口下显式重启至两个工作区都能正常打开，以及运行中换成其他工作区或无关服务时显示诊断。实际 Edge 的加速时钟探针确认暂停期间用时保持固定，继续后跨过 60 分钟会立即显示提醒。Windows DPAPI 使用合成密钥验证了轮换、退役、删除及响应脱敏。Windows System.Speech 实际转写了合成中文 WAV。自动化模型和 ASR 流程使用协议替身，开发期真实连接另用合成数据验证了 DeepSeek Harness 的出题和简历优化，以及 Codex、CodeBuddy 的握手和模型发现。

## 已记录的边界

- 自定义端口验收覆盖显式非默认端口。本机 Web 默认使用 4185。HTTP 默认端口 80 的兼容性另行记录。
- 简历保存成功后的详情读取失败时，侧栏版本可能在下次刷新时更新。
- 第一轮若在创建后、开轮前遇到新版本，提示里的比较基准是创建时的简历，界面可能沿用「上一轮」措辞。对应版本的 diff 可在简历库查看。
- 放弃旧录音和重新录音重叠且麦克风申请失败时，切换输入方式并返回可以刷新旧草稿控件。
