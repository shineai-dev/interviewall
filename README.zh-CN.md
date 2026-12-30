<div align="center">

# InterviewAll

**面向 Windows 的本地优先面试练习工作台。**<br>
从一份真实简历和目标岗位出发，完成限时模拟面试、有原文依据的复盘、针对性重练与更清晰的回答。浏览器和 Electron 桌面端共享同一工作区、本地服务和 SQLite 数据库。

[快速开始](#快速开始) · [使用指南](docs/guide.zh-CN.md) · [架构说明](docs/architecture.md) · [参与贡献](CONTRIBUTING.md) · [安全说明](SECURITY.md) · [English](README.md)

<a href="docs/images/home.png"><img src="docs/images/home.png" alt="InterviewAll 工作台首页" width="100%"></a>

</div>

## 为什么选择 InterviewAll

面试准备最有价值的材料，是你要投递的简历、你亲口说出的回答，以及每个判断背后的原文证据。InterviewAll 把这些内容放在同一个本地工作区里，让练习、复盘和修改形成闭环。

- **带版本历史的 Markdown 简历库。** 创建多份简历，比较任意两个已保存版本，并把 AI 优化结果放在可编辑 diff 中核对后保存。每次实质修改都会生成不可变新版本，已经开始的面试轮次继续使用开轮时固定的快照。
- **有节奏的模拟面试。** 正式轮先完成自我介绍，再进入主问题与追问。追问会围绕项目细节、个人贡献、决策依据和前后口径展开。开始新一轮时可以选择是否参考历史回答，也可以暂停、恢复，或在关闭窗口后继续作答。
- **贴着你的原话做复盘。** 复盘默认打开总览，也可以逐项查看主问题、追问和整题总结。改进点可定位到原回答，分数只取自能核验原文证据的维度，跳过和未作答内容不会混入均分。
- **不覆盖正式记录的针对性练习。** 可选任意已回答题目重练，对照原答和历次尝试；回答打磨用分支版本逐轮优化推荐回答。只有明确采用某个打磨版本，才会更新复盘里的推荐回答。
- **本地数据与明确的模型路由。** 支持 OpenAI Chat Completions 兼容 API、Codex app-server、DeepSeek Harness ACP 和 CodeBuddy ACP。每轮固定模型路由并写入复盘，API 密钥保存在本地服务侧。
- **文字与语音并行。** 支持问题朗读、录音作答、提交前校对转写，以及多个朗读或转写连接之间的优先级与自动降级。只启用本地连接时，录音转写可以完全留在本机。

## 快速开始

### 运行环境

- Windows 10 或 11 x64
- Node.js `>=22.22.1` 与 npm
- Microsoft Edge
- 使用语音或本地转写时需要 FFmpeg

项目通过 npm 固定使用 Electron `45.4.1`，无需另外全局安装 Electron。纯文字练习不需要 FFmpeg。

### 安装与启动

在仓库根目录执行：

```powershell
npm ci
```

启动浏览器版：

```powershell
npm run serve
```

该命令会先构建本地服务、Web 界面和桌面入口，再在 [http://127.0.0.1:4185](http://127.0.0.1:4185) 启动服务。使用 Microsoft Edge 打开这个地址即可。

可选的[局域网 HTTPS 访问](docs/guide.zh-CN.md#lan)需要保留主服务，并在可信私有网络中另开 PowerShell 终端运行 `npm run lan`。

启动桌面版：

```powershell
npm run desktop
```

桌面端会先完成构建，再打开 Electron 窗口。它通过 `/api/health` 核对应用身份、服务地址和工作区。匹配的服务已经运行时直接复用；没有匹配服务时，桌面端会启动并持有自己的服务子进程。关闭桌面只关闭它自己启动的服务，独立运行的 `npm run serve` 不受影响。

已有构建产物时，可以只启动 Electron：

```powershell
npm run desktop:start
```

Electron 已经提供服务时，可以直接用 Edge 打开同一个回环地址。两端会读取同一个工作区、数据库、简历版本和设置，无需重复启动服务。

### 常用命令

| 命令 | 作用 |
| --- | --- |
| `npm run serve` | 构建全部目标并启动本地服务 |
| `npm run lan` | 在 4186 端口启动带认证的 HTTPS 局域网代理 |
| `npm run desktop` | 构建全部目标并启动 Electron |
| `npm run desktop:start` | 使用已有构建产物启动 Electron |
| `npm run build` | 构建本地服务、Web 与桌面入口 |
| `npm run build:contracts` | 单独构建前后端共用的接口契约包 |
| `npm run typecheck` | 运行 TypeScript 类型检查 |
| `npm test` | 运行 Vitest 单元与集成测试 |

## 工作区与配置

默认工作区位于 `%LOCALAPPDATA%\InterviewAll`，默认服务地址为 `http://127.0.0.1:4185`。服务只监听回环地址。

| 环境变量 | 说明 |
| --- | --- |
| `INTERVIEWALL_DATA_DIR` | 工作区目录，保存简历、面试、复盘、连接设置、SQLite 数据、SDK 会话和临时语音草稿 |
| `INTERVIEWALL_PORT` | 服务端口，取值 `0` 到 `65535`，默认 `4185` |
| `INTERVIEWALL_ORIGIN` | Electron 连接的本地地址，默认 `http://127.0.0.1:4185`。桌面端自行启动服务时，会使用该地址中的端口 |
| `INTERVIEWALL_FFMPEG_PATH` | 显式指定 FFmpeg 可执行文件；未设置时使用 `PATH` 中的 `ffmpeg` |
| `INTERVIEWALL_POWERSHELL_PATH` | Windows `System.Speech` 使用的 PowerShell 可执行文件，默认 `powershell.exe` |
| `INTERVIEWALL_SPEECH_VAULT_KEY` | 非 Windows 服务部署时用于加密语音凭据的 Base64 32 字节密钥；Windows 使用 DPAPI |

需要独立工作区和非默认端口时，让两个终端使用同一个工作区：

```powershell
$env:INTERVIEWALL_DATA_DIR = Join-Path $env:LOCALAPPDATA "InterviewAllWorkspace"
$env:INTERVIEWALL_PORT = "4190"
npm run serve
```

另一个终端：

```powershell
$env:INTERVIEWALL_DATA_DIR = Join-Path $env:LOCALAPPDATA "InterviewAllWorkspace"
$env:INTERVIEWALL_ORIGIN = "http://127.0.0.1:4190"
npm run desktop:start
```

此时在 Edge 打开 `http://127.0.0.1:4190`，即可与桌面端共享同一工作区。

## 简历、面试与复盘

### 简历版本

每份简历独立保存 Markdown 正文和版本历史。内容出现实质改动后才会生成新版本，版本视图可对比增删改并预览渲染结果。AI 优化从当前最新版或已绑定基线出发，把改动放在可编辑 diff 中，保存前不会替换任何已有版本。

已经开始的面试轮次会固定开轮时的简历版本。轮内即使另一端保存了新版本，当前轮次仍使用原快照；下一次真正开始新轮时才采用最新版本，并在界面说明版本变化。

### 正式轮与选题重练

正式轮从自我介绍开始，之后逐题生成主问题和追问。最多 6 道大题，答完最后一道及其追问就结束。有效时长达到 60 分钟时可选择继续答完所有题目、答完当前题或强制中断。自我介绍和追问不增加大题数。

每个正式轮使用独立的对话与请求标识，开始新一轮时可以决定是否引用以前的回答。选题重练沿用原轮次的对应题目和会话上下文，只评估本次重答，不改变正式题号、原回答、复盘或简历。

### 复盘顺序与评分口径

逐题复盘按「原始回答 → 回答分析 → 推荐回答」展示。点击「生成逐条分析」后，先分析当前主问题及每次追问，再结合各自的原文与分析生成推荐回答。两步分别保存，重试时复用已完成的步骤。

评分按百分制显示，沿用五级评估标准，内部每分对应 20 分。

- 单次作答只计算有原文证据的适用维度均分。
- 主问题取已作答的本题与各次追问的均分。
- 整轮对计分主问题等权平均。
- 跳过和未作答部分不计分，缺少可核验评分的回答不会继承整题分数。
- 历史报告保留原评分，需要时可以用原评估模型重新补评分。

自我介绍单独按表达结构、岗位匹配度、项目亮点、成果量化、时间控制、面试引导评估，也只为可核验的维度计分。它不进入正式题号、整轮均分、覆盖率或专项重练。

### 单题重练与回答打磨

单题重练支持已回答的自我介绍、主问题和追问。默认隐藏推荐回答，需要时可以主动展开。支持文字、可编辑的语音转写和 `Ctrl+Enter` 提交。文字计时从开始输入到提交，切换题目期间暂停；语音记录累计录音时长。每次成功评分后保存独立历史，便于对照原答和上一次尝试。草稿只保留在当前复盘页面，删除对应轮次时会一并删除重练历史。

回答打磨沿用已有推荐回答，没有推荐时使用你的原答。教练提供澄清问题和答疑。录音转写后的文字可先修改再发送，录音不进入正式面试。提问只更新所选版本的对话。V1 沿用原始复盘分析。自行编辑完整正文，点击「提交回答」后，新版本会有独立的分析和教练对话。只有采用版本才会更新复盘里的推荐回答，原回答、计时、分数和简历保持原样。打磨历史跟随轮次保存，删除轮次时一并清理。

## 模型连接

在「设置」中可以扫描本机的 DeepSeek Harness、Codex 和 CodeBuddy，也可以添加 API 连接。选择可用客户端会创建连接草稿并读取模型列表，保存前不会改动已有连接。

| 连接类型 | 接入方式 |
| --- | --- |
| OpenAI Chat Completions 兼容 API | 填写接口地址、API 密钥和模型，支持 JSON 与 SSE 响应 |
| Codex app-server | 使用本机 Codex CLI 的 app-server |
| DeepSeek Harness ACP | 使用本机 DeepSeek Harness 的 ACP 命令 |
| CodeBuddy ACP | 使用本机 CodeBuddy 的 ACP 命令 |

设为默认或修改默认连接的模型后，新旧面试的后续请求都会发往该连接，包括复盘、单题练习和教练问答。之后单独选择轮次模型时，以该轮的新选择为准。已生成的报告保留原评估模型。

InterviewAll 使用 `agent-passage@0.5.1` 管理 Agent 会话。SDK 会话保存在当前工作区的 `agent-passage.sqlite`。删除面试或轮次时，业务数据库会同时登记关联会话的清理任务，服务在提交删除后调用 SDK 的 `deleteSession`。遇到占用等临时失败会定期重试，并在重启后继续。清理范围限于 InterviewAll 的 SDK 记录，外部客户端自己的原生历史仍由相应客户端管理。

扫描发现客户端只能说明本机可以找到它，不能证明账号已经登录、拥有模型权限或仍有调用额度。排错时应结合连接检测、模型列表和「调用诊断」判断。

## 问题朗读与回答转写

朗读与转写连接分别配置，彼此独立。可以启停连接、拖动或上下移动来调整优先级，并用合成样本测试。打开对应类别的自动降级后，首选服务发生连接错误时，同一问题或同一份录音会按顺序尝试下一家已启用服务。

### 问题朗读

- **Edge 在线语音**：用于按题朗读、停止和重播。
- **Google Gemini TTS**：配置 Google API 密钥，也可以引用已有 Google 转写连接中的密钥。
- 可以单独开启自动朗读新问题。

### 回答转写

- **Windows `System.Speech`**：使用当前 Windows 语言包和可用中文识别器，只在 Windows 上可用。
- **本机 `whisper.cpp` HTTP**：默认目标为 `http://127.0.0.1:8080/inference`，只接受回环 HTTP 地址。whisper.cpp 服务需要另行安装和启动。
- **腾讯云录音文件识别极速版**：填写 AppID、SecretId 和 SecretKey。
- **Groq Whisper**：填写 API 密钥。
- **Google Gemini**：填写 API 密钥。使用 Google 月度 Cloud 额度时，需要把 API 项目关联到领取该额度的结算账号。

两种本地转写方式都会先调用 FFmpeg 转换浏览器录音格式，因此语音流程需要 FFmpeg。FFmpeg 在 `PATH` 中时可直接使用，也可指定固定位置：

```powershell
$env:INTERVIEWALL_FFMPEG_PATH = Join-Path $env:LOCALAPPDATA "Programs\ffmpeg\bin\ffmpeg.exe"
```

录音上传后，音频和可编辑转写草稿会保存在共享工作区，可在另一客户端继续校对。提交、放弃或超过 24 小时无活动后清理临时音频。已经提交的回答保留确认后的文字和计时，语音仍使用实测时长。

希望录音只留在本机时，在「设置 → 录音转写」中添加本地连接并只启用本地服务。临时转写失败时，录音仍保存在草稿中，可以重试同一份音频、编辑已有转写或切换为文字回答。

### 凭据保护

Windows 使用当前用户的 DPAPI 保护连接和语音密钥。非 Windows 服务部署需要通过密钥管理器注入 `INTERVIEWALL_SPEECH_VAULT_KEY`，其值为 32 个随机字节的 Base64 编码，服务重启后必须继续使用同一密钥。

## 调用诊断、口述估算与安全边界

「调用诊断」保留当前工作区最近 500 次已结束的调用，可按调用类型、状态或关键词筛选，也可以确认清空。模型列表探测、连接检测、模型请求和每次语音尝试分别记录，同一次请求的语音降级顺序可以沿链路查看。

诊断只记录调用元数据，不记录请求正文、模型回复、录音、密钥或原始异常。只有兼容 API 返回用量时才显示 Token。客户端没有返回默认模型的具体型号时显示「跟随客户端」。调用成功表示上游已经返回，InterviewAll 仍可能因响应格式或题目顺序不符合要求而把该次调用标记为失败，因此需要同时查看最终状态与耗时。

文字回答按每分钟 240 个汉字或 150 个英文单词分段估算口述时长，数字和标点不折算。这个估算只用于参考，不参与评分、作答计时和自动收尾。语音回答使用实测时长。

安全边界包括：

- 本地服务只监听 `127.0.0.1`，并校验同源写入和工作区身份。
- Electron 渲染进程启用 `contextIsolation` 与 Chromium 沙箱，关闭 Node 集成。
- 导航与重定向限制在已验证的本地源，新窗口和 WebView 请求被拒绝。
- 麦克风权限只开放给可信主窗口、精确本地源和纯音频请求。
- 模型与语音密钥由本地服务保存，不会返回给浏览器或桌面渲染进程。

完整设计请参阅 [SECURITY.md](SECURITY.md) 与 [docs/architecture.md](docs/architecture.md)。

## 故障排查

### 桌面端显示「InterviewAll 无法启动」

常见原因是配置端口已被其他应用占用，或端口上的 InterviewAll 服务属于另一个工作区。确认独立服务和桌面端使用相同的 `INTERVIEWALL_DATA_DIR` 与 `INTERVIEWALL_ORIGIN`。可访问 `http://127.0.0.1:<端口>/api/health` 检查服务是否可达。

如果由 Electron 自启服务，先设置好相同的 `INTERVIEWALL_DATA_DIR` 与 `INTERVIEWALL_ORIGIN`，再从桌面端打开。独立运行的服务不会随着桌面窗口关闭而退出。

### `npm run desktop:start` 无法打开窗口

该命令只启动 Electron，不会重新构建。先执行 `npm run build`、`npm run serve` 或 `npm run desktop` 生成 `dist` 构建产物。

### 语音转写失败

- 确认已安装 FFmpeg，并且在 `PATH` 中，或正确设置 `INTERVIEWALL_FFMPEG_PATH`。
- 使用 `System.Speech` 时，确认 Windows 已安装可用的中文语音识别器与语言包。
- 使用 `whisper.cpp` 时，确认本机 HTTP 服务正在运行，并只使用回环地址。
- 如果只需要局部校对，可在转写失败后保留同一录音草稿，修改已有文字后再提交。

### 模型连接不可用或报告生成失败

先确认本机客户端的登录状态、模型权限和剩余额度，再在「设置」中检测连接并刷新模型列表。扫描到客户端不代表账号一定可以调用。

普通面试提问和简历优化每次模型调用最多等待 2 分钟。复盘、回答分析、推荐回答、回答打磨和单题重练每次最多等待 5 分钟。回答分析和推荐回答分两次依次调用，分别计时。

要全局延长等待时间，可在启动服务前于 PowerShell 设置 `$env:INTERVIEWALL_MODEL_TIMEOUT_SECONDS = "600"`，再运行 `npm run serve`。允许 120 至 1800 的整数秒数，低于 300 时上述长任务仍保留 5 分钟。修改后需重启服务。

模型服务或客户端也可能更早结束请求。达到本地等待上限时，调用诊断会显示实际秒数。复盘失败可以在原轮次重试，无需重新提交回答，也不应开放额外的 Agent 命令执行权限。

### Playwright 提示工作区或运行标识不匹配

每次 Playwright 运行都会创建独立的临时工作区。启动前请清除当前终端中的 `INTERVIEWALL_E2E_DATA_DIR` 和 `INTERVIEWALL_E2E_RUN_ID`。直接运行 `node tests/e2e/start-fixture.mjs` 也会分配新的临时工作区。

## 验证命令

```powershell
npm run typecheck
npm test
npm run build
npx playwright test --project=edge --workers=1
npm run test:e2e:desktop
git diff --check
```

桌面端到端测试默认使用端口 `4199`。并行运行其他 Playwright 验收时，可以指定独立端口：

```powershell
$env:INTERVIEWALL_E2E_PORT = "4201"
npm run test:e2e:desktop
```

完整验收场景和记录见 [docs/verification/phase-one.md](docs/verification/phase-one.md)。

## 当前范围与文档

本仓库交付从源码运行的 Windows Web 与 Electron 开发版。安装包、手机端、多用户账号、在线同步、PDF／Word 导入和自动排版属于后续阶段。

| 文档 | 内容 |
| --- | --- |
| [docs/guide.zh-CN.md](docs/guide.zh-CN.md) | 中文安装、使用流程与故障排查指南 |
| [docs/guide.md](docs/guide.md) | 英文安装、使用流程与故障排查指南 |
| [docs/architecture.md](docs/architecture.md) | 应用架构与数据流 |
| [CONTRIBUTING.md](CONTRIBUTING.md) | 开发流程与贡献约定 |
| [SECURITY.md](SECURITY.md) | 安全模型与漏洞报告方式 |
| [docs/verification/phase-one.md](docs/verification/phase-one.md) | 一期验收场景与验证记录 |
| [README.md](README.md) | 英文首页 |

## 开源许可

InterviewAll 采用 [MIT 许可证](LICENSE)。
