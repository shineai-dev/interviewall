# InterviewAll

InterviewAll 是 Windows 本地运行的面试练习工作台。浏览器和 Electron
桌面端共用同一套 React 界面、回环 Node 服务、SQLite 数据库和模型配置。

## 运行环境

- Windows 10/11 x64
- Node.js `>=22.22.1` 是包元数据中的最低版本。实际验收使用开发运行时 Node
  `26.13.0`；其他满足下限的 Node 版本未在本任务中逐一验证。
- npm 和 Microsoft Edge
- Electron `45.4.1`，使用官方 Windows x64 运行时
- 仅使用文字时不需要 FFmpeg。使用语音时，`whisper_http` 和 Windows
  `System.Speech` 都会先调用 FFmpeg 转成标准 WAV，因此 FFmpeg 是必需依赖。

Electron `45.4.1` 的官方二进制由 npm 在首次使用时下载并缓存。已验证该运行时
内嵌 Node `24.22.3`，并可使用 `node:sqlite` 的 `DatabaseSync`。桌面自启的服务
子进程通过 `ELECTRON_RUN_AS_NODE=1` 使用该内嵌 Node，因此服务代码不得依赖
Node 26 专有 API。

## 安装与启动

```powershell
npm ci
```

浏览器版：

```powershell
npm run serve
```

打开 `http://127.0.0.1:4185`。`serve` 会先构建服务、Web 和桌面入口，再启动本地
服务。

桌面版：

```powershell
npm run desktop
```

桌面端先读取 `/api/health` 验证应用身份和当前工作区。匹配服务已运行时直接复用。
没有匹配服务时，桌面端启动自己持有的服务子进程。关闭桌面只关闭自启子进程，
独立运行的 `npm run serve` 不会被关闭。

Electron 已经提供服务时，直接在 Edge 打开同一个回环地址，默认是
`http://127.0.0.1:4185`。两端通过该服务读取同一个工作区，启动一次服务即可。

已有构建产物时，也可只启动 Electron：

```powershell
npm run desktop:start
```

## 工作区与端口

默认数据目录为 `%LOCALAPPDATA%\InterviewAll`，默认服务地址为
`http://127.0.0.1:4185`。服务只监听回环地址。

服务使用 `INTERVIEWALL_DATA_DIR` 选择保存简历、面试、连接设置和语音草稿的工作区。
Edge 通过回环 URL 访问服务，Electron 使用同一个工作区路径和服务地址。例如，先启动
独立服务：

```powershell
$env:INTERVIEWALL_DATA_DIR = "C:\Users\me\InterviewAllWorkspace"
$env:INTERVIEWALL_PORT = "4190"
npm run serve
```

另一个终端启动桌面：

```powershell
$env:INTERVIEWALL_DATA_DIR = "C:\Users\me\InterviewAllWorkspace"
$env:INTERVIEWALL_ORIGIN = "http://127.0.0.1:4190"
npm run desktop:start
```

此时 Edge 打开 `http://127.0.0.1:4190`。如果由 Electron 自启服务，设置
`INTERVIEWALL_DATA_DIR` 和 `INTERVIEWALL_ORIGIN` 后先启动 Electron，再从 Edge
打开 `INTERVIEWALL_ORIGIN` 指定的地址。

如果 `INTERVIEWALL_ORIGIN` 被其他应用占用，或服务属于另一个工作区，桌面窗口会
显示可读的启动错误，而不是空白窗口。

## 调用诊断与口述估算

进入「设置」时会自动扫描本机 DeepSeek Harness、Codex 和 CodeBuddy，也可重新扫描。选择可用客户端会创建连接草稿并读取模型列表。保存前不会更改已有连接。发现客户端不代表账号有调用额度。

「调用诊断」保留当前工作区最近 500 次已结束的调用，可按类型、状态或关键词筛选，也可以确认清空。模型列表探测、连接检测、模型请求和每次语音尝试分别记录。可沿同一请求查看语音服务的降级顺序。

诊断只记录调用元数据，不记录请求正文、模型回复、录音、密钥或原始异常。成功表示调用已返回，后续业务格式校验可能仍会失败。仅在兼容 API 返回用量时显示 Token。客户端未返回默认模型的具体型号时显示「跟随客户端」。

文字回答按每分钟 240 个汉字、150 个英文单词分段估算口述时长，数字和标点不折算。估算仅供参考，不参与评分、作答计时和自动收尾。语音仍使用实测时长。

## 模型连接

InterviewAll 服务使用 `agent-passage@0.5.0` 对接本地 Agent。每轮独立保存对话，同轮切换 Agent 时会向所选服务提供必要的上下文。复盘和简历优化各自使用独立会话。开始新一轮时，是否引用以前的回答仍由开轮选项决定。

SDK 会话保存在当前工作区的 `agent-passage.sqlite`。删除面试或轮次时，业务库会同时登记关联会话的清理任务。服务在提交删除后调用 SDK 的 `deleteSession`，遇到占用等失败会定期重试，并在重启后继续。清理范围为 InterviewAll 的 SDK 记录，外部客户端的原生历史由相应客户端管理。

在“设置”添加面试模型连接。API 连接可从服务提供的模型列表选择；ACP 连接可沿用客户端当前模型。

- OpenAI Chat Completions 兼容 API。填写接口地址和 API 密钥。API 直接发送业务消息，兼容 JSON 和 SSE 响应，不创建本地 Agent 会话。
- Codex app-server。使用本机 Codex CLI 的 app-server。
- DeepSeek Harness ACP。使用本机 DeepSeek Harness 的 ACP 命令。
- CodeBuddy ACP。使用本机 CodeBuddy 的 ACP 命令。

保存后可在连接列表中点“检测”，再点“设为默认”指定新面试使用的模型。

API 密钥由本地服务保存，不会回传到浏览器或桌面渲染进程。面试连接与语音转写
设置相互独立。每轮开始时固定模型路由，报告记录对话配置和实际评估模型。

正式轮开场先做自我介绍。自动收尾要求有效面试时间达到 60 分钟，并且至少答过 5 道主问题。自我介绍和追问不增加主问题数。专项重练按选定题目进行。

复盘默认打开总览。逐题复盘左侧选择大题、主问题、追问或整题总结，右侧只显示当前项。分数证据位于对应维度下，点击可定位到原文。补习计划单独查看。在操作区可以优化简历、选择题目重练，或开始新一轮正式面试。开始新一轮时可以选择是否参考此前的回答。

在面试列表可以删除整场面试；打开轮次详情后可以删除该轮。删除正式轮会一并删除它的重练，单独删除重练则保留正式轮。确认前会显示删除范围。已经保存的简历版本会保留。

评分按百分制显示，沿用原有五级评估标准，内部每分对应 20 分。单次作答取有原文证据的适用维度均分，大题取已答主问题与各次追问的均分，整轮对计分大题等权平均。跳过和未回答部分不计分。缺少可核验评分的回答不会套用整题分数。历史报告保留原评分，点击「补评分」会调用原评估模型并重算该题与整轮成绩。

逐题复盘按原始回答、回答分析、推荐回答的顺序展示。点击「生成逐条分析」后，先分析当前大题和每次追问，再结合各自的原文与分析生成推荐回答。两步分别保存，重试时复用已有分析。旧报告可点击「根据分析更新推荐回答」。有唯一原文引文的改进点可定位到原回答。补习计划汇总已分析的待补内容。保留原文、证据、分数与整题建议。跳过的题仍展示参考答法。

逐题复盘的首个标签为已回答的「自我介绍」。它单独按表达结构、岗位匹配度、项目亮点、成果量化、时间控制、面试引导评估，只有能核验原文证据的维度参与计分。自我介绍不计入正式题号、整轮均分、覆盖率或专项重练。总览只列自我介绍分数，旧报告可按需补评分。

逐题复盘中的「单题重练」只练当前选中的自我介绍、主问题或追问。默认隐藏推荐回答，可主动展开。支持文字、可编辑的语音转写和 Ctrl+Enter 提交。文字计时从开始输入到提交，切换题目期间暂停。含语音的回答记录累计录音时长，不计转写耗时。练习使用原轮次会话和唯一请求标识，只根据本次重答的原文证据评分。每次成功评分后保存独立历史，可对照原答和上一次重练。不会改动正式复盘、打磨版本或面试轮次。草稿只在当前复盘页面保留，删除轮次会同时删除重练历史。

在逐题复盘选中已回答的自我介绍、主问题或追问，打开「回答打磨」。首次打磨将已有推荐回答作为 V1，没有推荐时生成初稿。AI 可以询问项目细节，也可以在信息足够时停止追问。录音转写后可以修改文字再发送，录音不会存入正式面试。每次发送以所选版本为起点，自动保存新版本。可对比版本、手动保存或采用指定版本。只有采用才更新复盘里的推荐回答，原始回答、计时、分数和简历保持不变。

打磨沿用本轮最后使用的面试连接与模型。Agent 复用本轮原会话，各次请求以任务、请求、轮次、题目、提示、回答和基准版本标识当前目标。普通 API 将本题上下文、固定简历和打磨对话随请求发送。打磨历史跟随轮次保存，删除轮次时一同删除。发送补充内容会调用模型，手动编辑、对比与采用均在本地完成。

复盘报告默认最多等待模型 5 分钟，普通面试提问仍为 85 秒。达到本地等待上限时，调用诊断会标明具体秒数。模型服务或客户端也可能提前结束请求。复盘失败后可以在原轮次重试，无需重新提交回答。

## 问题朗读与回答转写

设置页分别保存朗读与转写的连接。可以启停连接，用拖动或上下移动调整优先级。第一条已启用连接为首选。打开对应类别的自动降级后，首选服务发生连接错误时，同一条问题或同一份录音会按顺序发给下一家已启用服务。使用“测试”发送合成样本。

- 问题朗读支持 Edge 在线语音和 Google Gemini TTS。Google 可引用已有 Google 转写连接的密钥。题目旁可朗读、停止或重播；自动朗读新问题可单独开启。
- 录音文件转写支持本地转写、腾讯云录音文件识别极速版（AppID、SecretId、SecretKey）、Groq Whisper（API Key）和 Google Gemini（API Key）。停录后校对文字再提交，识别等待时间单独记录。想使用 Google 月度 Cloud 额度，请将 API 项目关联到领取该额度的结算账号。
- Windows 使用当前用户的 DPAPI 保护服务密钥。其他服务端系统可通过密钥管理器注入 `INTERVIEWALL_SPEECH_VAULT_KEY`，其值为 32 个随机字节的 Base64 编码，重启应使用同一密钥。应用服务目前仍以本机工作区模式启动。

在「设置」的「录音转写」里添加本地连接。它和在线服务共用优先级与自动降级设置。希望录音始终留在本机时，只启用本地连接。本地连接使用 InterviewAll 服务所在机器上的识别工具。

- `Windows System.Speech`：使用本机 Windows 语言包，需要可用的中文识别器和
  FFmpeg。
- `本机 whisper.cpp HTTP`：默认目标
  `http://127.0.0.1:8080/inference`，只允许回环 HTTP 地址。whisper.cpp 服务
  需另行安装和启动，FFmpeg 用于转换浏览器录音格式。

FFmpeg 在 `PATH` 中时直接使用。也可指定固定路径：

```powershell
$env:INTERVIEWALL_FFMPEG_PATH = "C:\tools\ffmpeg\bin\ffmpeg.exe"
```

录音上传后，音频和可编辑转写草稿保存在共享工作区中，可在另一客户端恢复。
提交、放弃或过期后清理临时音频，已提交回答保留确认后的文字与计时。

## 安全边界

- 渲染进程启用 `contextIsolation` 和 `sandbox`，禁用 Node 集成。
- 同源导航和重定向限制在已验证的 `http://127.0.0.1:<port>`。
- 新窗口和 WebView 被拒绝。
- 麦克风权限只允许已验证窗口的主框架、精确同源、纯音频请求；其他来源和摄像头
  请求均拒绝。

## 验证命令

```powershell
npm run typecheck
npm test
npm run build
npx playwright test --project=edge --workers=1
npm run test:e2e:desktop
git diff --check
```

桌面测试默认使用 `4199`。并行运行其他 Playwright 验收时可指定独立端口：

```powershell
$env:INTERVIEWALL_E2E_PORT = "4201"
npm run test:e2e:desktop
```

每次 Playwright 运行都用 `mkdtemp` 创建专用临时工作区。worker 和测试服务只接受继承的
本次运行标识及其匹配目录，创建者负责清理。运行前请清除
`INTERVIEWALL_E2E_DATA_DIR` 和 `INTERVIEWALL_E2E_RUN_ID`；目录或标识不匹配时，
测试服务会在打开数据库前退出。直接运行 `node tests/e2e/start-fixture.mjs` 同样会
分配新的临时工作区。

完整验收说明见 [docs/verification/phase-one.md](docs/verification/phase-one.md)。

## 当前范围

本仓库交付从源码运行的 Windows Web 和 Electron 开发版。安装包、手机端、多用户
账号、在线同步、PDF/Word 导入和自动排版不在当前一期范围内。
