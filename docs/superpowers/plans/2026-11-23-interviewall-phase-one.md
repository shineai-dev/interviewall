# InterviewAll 一期实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal**　交付 Windows 上可从源码运行的 InterviewAll 桌面端和 Web，完成从简历到模拟、复盘、重练、简历优化的闭环。

**Architecture**　React 页面和 Electron 渲染端共用本地 Web，Node 服务处理模型、转写及 SQLite 业务数据。SQLite 内的不可变简历版本、已提交问答和报告是历史来源。LearnAll 的私有 AI 包固定到原提交安装，InterviewAll 在其上实现领域规则和持久化。

**Tech Stack**　TypeScript、React、Vite、Node.js 26、node:sqlite、Electron、Vitest、Playwright、whisper.cpp HTTP。开发依赖和打包产物用 npm 锁文件固定。

**Spec**　[已确认的一期设计](../specs/2026-11-23-interviewall-design.md)

## 约束

- 默认中文，每轮正式面试先自我介绍，约 60 分钟和 6 道主问题，单问交互、动态追问，轮末点评。子轮直接开始所选题目。
- 所有开发和验收使用合成简历、问题和录音。原 SRE 实录供设计参考。真实连接探针仅发送合成内容，服务端日志只记录运行及错误元数据。
- 数据绑定本地所有者，服务仅监听回环地址。浏览器和桌面读取同一数据目录，独立于 LearnAll 的服务、配置和存储。
- 面试和语音用独立连接配置。沉淀事实以当时的简历、提交的原话和显式保存动作为准。
- 手机端、多用户账号、在线同步、PDF／Word 导入和自动排版属于后续里程碑。

## 重点回归

| 输入或故障 | 期望 | 任务 |
| --- | --- | --- |
| v1 作答期间保存 v2，基于 v2 优化保存 v3，下一轮开始 | 当轮固定 v1，当前面试默认版本 v3，下一轮提示 v1 → v3 | 3、6、9 |
| 两端提交相同动作，或不同动作竞争同一题及简历基线 | 同一请求回放原结果，冲突端获得当前状态及完整草稿 | 2、3、6 |
| 模型失败、进程退出或路由切换发生在回答保存之后 | 用户回答只保存一次，失败可恢复，下次出题使用本轮有效上下文 | 3、4、5 |
| 矛盾意见标记错引、重复片段或跨题引用 | 已校验区间高亮原文，无法校验的批注退为题级备注 | 5 |
| 录音已上传，另一端恢复时遇到转写超时或已清理音频 | 有录音可重试，有文字可继续编辑，问题状态和有效计时可恢复 | 8、9 |

## 文件和接口边界

| 路径 | 责任 |
| --- | --- |
| `apps/service/src/server.ts`、`http.ts`、`workspace.ts` | 请求分发、本地服务身份、静态站点、工作区和生命周期 |
| `apps/service/src/db.ts`、`schema.ts` | 事务、迁移、所有者和关联完整性 |
| `apps/service/src/resumes.ts`、`optimization.ts` | 多简历、不可变版本、草稿、优化写回 |
| `apps/service/src/interviews.ts`、`rounds.ts`、`timing.ts` | 面试资料、正式轮和子轮、版本快照、状态推进及计时 |
| `apps/service/src/providers.ts`、`interviewer.ts`、`reports.ts` | AI 连接、题目生成和复盘评价 |
| `apps/service/src/transcription.ts` | 本机录音暂存、转写连接、重试和清理 |
| `packages/contracts/src/index.ts` | 入参与响应模型、枚举、业务错误 |
| `apps/web/src/` | 简历、面试、复盘、重练、设置和录音页面 |
| `apps/desktop/src/main.ts`、`lifecycle.ts` | 桌面窗口、同端口身份检测及自启服务管理 |
| `vendor/` | 固定源提交的 AI 包、校验值和更新说明 |
| `tests/`、`tests/e2e/` | 服务、协议、浏览器和 Electron 验收 |

对象 ID 使用字符串，时间使用毫秒。跨请求引用提交服务前验证所有者及上级 ID。以下方法均接受服务端注入的工作区上下文。写操作使用 `requestId`，同一标识且内容一致时回放已提交结果，负载发生变化时返回 409。运行状态的常规读回使用 `GET`。

## 里程碑 A · 简历与文本模拟

### 任务 1 · 项目和本地 HTTP 基座

**文件**　根目录 npm / TypeScript 配置、Vite 页面入口及测试配置、`apps/service/src/{server,http,workspace,db,schema}.ts`、`packages/contracts/src/index.ts`、`tests/workspace.test.ts`。

**接口**　`startServer(options: { dataDir: string, port: number }): Promise<LocalServer>`。返回可访问地址和 `close(): Promise<void>`。 `GET /api/health` 返回应用标识、协议版本和由规范化工作区路径派生的标识。

- [ ] 先写 `health identifies only the requested workspace` 和 `rejects writes from a different browser origin`。断言临时工作区标识稳定且彼此不同，外部 Host／Origin 写入被拒绝，关闭后能复用端口。
- [ ] 运行 `npm test -- tests/workspace.test.ts`，确认由于服务能力缺失失败。
- [ ] 实现回环监听、请求大小限制、统一错误响应、测试注入的临时目录；建立 SQLite 迁移表、所有者记录、引用约束与事务工具。默认端口选用未被 LearnAll 使用的 4185。
- [ ] 运行本任务测试、类型检查与 `git diff --check`。通过后单独提交。

### 任务 2 · 简历库和版本

**文件**　`apps/service/src/resumes.ts`、`schema.ts`、`packages/contracts/src/index.ts`、`tests/resumes.test.ts`、`apps/web/src/resumes/`。

**接口**　`createResume({ name, markdown, requestId }): ResumeDetail`、`saveResumeVersion({ resumeId, baseVersionId, markdown, requestId }): ResumeVersion`、`readResume(resumeId): ResumeDetail`、`readVersion(resumeId, versionId): ResumeVersion`、`archiveResume({ resumeId, requestId }): ResumeDetail`。从 `/api/resumes` 暴露列表、详情、新建、追加和归档。

- [ ] 写测试断言 SRE 与 Java 简历各自从 v1 开始；保存改动生成 v2，原文仍可读；同文提交返回原版；错误归属或切错简历的 base 被拒绝。
- [ ] 写并发与回放测试。相同请求生成一次 v2；旧基线的另一请求返回 409 且携带新基线。
- [ ] 运行 `npm test -- tests/resumes.test.ts` 确认红灯。实现记录与 HTTP，启用独立命名、预览、任意两版对照、简历入口和归档。Markdown 渲染默认避免加载内嵌 HTML，diff 对大段替换截成可读区块。
- [ ] 验证接口与浏览器显示相同版本编号和内容。套件、构建、检查通过后提交。

### 任务 3 · 面试、开轮和可恢复问答

**文件**　`apps/service/src/{interviews,rounds,timing,schema}.ts`、`packages/contracts/src/index.ts`、`tests/rounds.test.ts`。

**接口**　定义 `ModelGateway.complete({ route, conversationId, requestId, purpose, messages }, signal): Promise<string>` 供任务 4 接入，`Route` 含 `connectionId` 和 `model`。`createInterview({ resumeId, role, company?, jd?, compensation?, requestId }): Interview`、`startRound({ interviewId, route, ignoreHistory, requestId }): RoundDetail`、`showPrompt({ roundId, promptId }): RoundDetail`、`answer({ roundId, promptId, text, input, requestId }): Promise<RoundDetail>`、`skip({ roundId, promptId, requestId }): Promise<RoundDetail>`、`advance(roundId): Promise<RoundDetail>`、`pause / resume / finish`。状态包含 `awaiting_intro`、`awaiting_answer`、`generating`、`needs_retry`、`ended`。 `RoundDetail` 含状态、计划、当前提示、问答原文、计时和实际简历版本。

- [ ] 写测试断言角色空白被拒绝，可只填岗位和简历。开正式轮首屏仅自我介绍邀请，首次有效提交后才出现主问题。用可注入模型替身返回计划和追问。
- [ ] 写版本测试断言 v1 启动后在简历库手工保存 v2，继续该轮始终用 v1，新开正式轮使用 v2 且提示上轮 v1。开轮用事务读取最新版。
- [ ] 写 `answer survives failed generation and restart`、`two clients cannot answer the same prompt twice`。断言状态重试只生成后续动作，已经提交的答复数量保持为 1。
- [ ] 写时间边界测试。用确定性时钟验证首次展示、显式暂停、文本用时、约 60 分钟提醒，以及模型等待与单题时钟独立。
- [ ] 运行 `npm test -- tests/rounds.test.ts` 确认红灯。实现面试记录和路由、SQLite 快照、状态机与计时。保存回答与条件推进使用独立的原子提交点，模型生成在事务外运行。早停保留已提交回答，已问未答和未问区别标记。
- [ ] 运行服务测试和类型检查，通过后提交。

### 任务 4 · 固定 AI 包、四条路由和文本面试页

**文件**　`vendor/`、`apps/service/src/{providers,interviewer}.ts`、`apps/web/src/{settings,interviews,rounds}/`、`tests/providers.test.ts`、`tests/e2e/text-round.spec.ts`。

**接口**　`ModelGateway.complete({ route, conversationId, requestId, purpose, messages }, signal): Promise<string>`。 `purpose` 为 `plan | question | report | resume`。 `Route` 含 `connectionId` 和 `model`。模型输出由对应业务模块校验。

- [ ] 写四条路由的协议替身测试。OpenAI 兼容 HTTP、Codex app-server、DSH ACP、CodeBuddy ACP 分别完成一次握手或请求及短答，配置页结果不返回密钥。错误连接可检测，连接失败后按现有问答显式切换可继续。
- [ ] 写 UI 红灯用例。从简历进入创建流程，填写岗位和 JD，首屏只看到自我介绍，回答后逐题显示。跳过、暂停和刷新都可从原轮继续。
- [ ] 先运行 `npm test -- tests/providers.test.ts` 及 `npx playwright test text-round.spec.ts` 确认缺少所测能力。
- [ ] 从 `d465cb343652ff8102a7b24f39d08d416a08edfa` 在临时检出构建和打包 `@learnall/ai@0.1.0`，保留 SHA-256、源提交与打包步骤。安装使用仓内产物以及 npm lock，另验证从干净目录安装。使用共享包的连接工厂、Agent 命令解析和 ConversationRuntime，命令及范围由服务控制。
- [ ] 实现设置、模型路由和文本面试工作台。轮次锁定路由，显式切换从已提交问答重建。持久化连接只回传公有字段，Windows 用当前用户保护的凭据存储。面试模型先生成约 6 个主题，再逐题生成题干与单问追问，校验结构、题目关联、动作及追问预算。
- [ ] 运行协议测试、文本 E2E、干净安装、Web 构建与类型检查。记录可用的真实模型探针通过范围，提交。

## 里程碑 B · 复盘、重练和简历联动

### 任务 5 · 复盘、弱点和选题重练

**文件**　`apps/service/src/{reports,interviewer,rounds,schema}.ts`、`apps/web/src/reports/`、`tests/reports.test.ts`、`tests/e2e/review.spec.ts`。

**接口**　`generateReport(roundId): Promise<Report>`、`readReport(roundId): ReportState`、`startRetest({ parentRoundId, questionIds, route, requestId }): RoundDetail`。报告有引文区间、评分数组、问题状态、覆盖率、学习计划及版本／模型标识。

- [ ] 写测试断言约定的 6 个主题中 1 题得 4 分、1 题跳过且余下 4 题未问，均分为 4、覆盖率为 1／6、跳过题带答法无分数。无题量计划时覆盖率待定。
- [ ] 写引文测试。重复出现的文本仅按有效 ID 和区间高亮，伪造索引、错引或重复而无法唯一定位时渲染题级建议。维度分仅汇总有效值。
- [ ] 写模型失败后重试以及重练 E2E。选择跳过问题，重练仅考所选主题，有独立报告。第 2 正式轮编号仍为 2，正常轮可复测缺口，清空历史选项不发送前轮材料。
- [ ] 确认 `npm test -- tests/reports.test.ts` 与复盘界面的新增断言红灯。实现报告状态、严格结构校验、引用归一和确定性评分汇总。规划才可读取前轮摘要，评分读取当前轮。实现逐题原文、跳转高亮、参考回答和练习计划。
- [ ] 运行复盘测试和 E2E，通过后提交。

### 任务 6 · AI 简历优化和当前面试写回

**文件**　`apps/service/src/{optimization,resumes,schema}.ts`、`apps/web/src/resumes/OptimizationEditor.tsx`、`apps/web/src/reports/`、`tests/optimization.test.ts`。

**接口**　`createDraft({ resumeId, roundId?, route, requestId }): Promise<OptimizationDraft>`、`updateDraft({ draftId, markdown, revision }): OptimizationDraft`、`rebaseDraft({ draftId, baseVersionId, markdown, revision }): OptimizationDraft`、`commitDraft({ draftId, revision, requestId }): ResumeVersion`。草稿记录基线、原文引用、生成状态和修订号。

- [ ] 写真实 SQLite 集成测试，从 v1 报告发起优化且简历库已经有 v2，断言模型输入包含 v1 快照和回答，diff 基线为 v2。直接保存前用户改正文，最终 v3 含用户编辑，面试默认指针为 v3，历史轮仍为 v1。
- [ ] 写过期与重放测试。另一端保存新版后，旧草稿提交返回冲突，草稿仍可编辑和手动合并；合并提交后重放不会再新增版本。无改动、生成失败和放弃均保持指针。
- [ ] 运行 `npm test -- tests/optimization.test.ts` 确认红灯。实现可持久化优化草稿、显示基线和来源证据的动态 diff、编辑及显式保存。事务一并提交版本和发起面试的默认指针，保留既有轮次引用。简历库的独立优化共用此流程。
- [ ] 验证 v1–v4 完整场景和两端并发，运行全套服务测试，通过后提交。

### 任务 7 · 多轮对比

**文件**　`apps/service/src/reports.ts`、`apps/web/src/reports/{Comparison,RetestSummary}.tsx`、`tests/comparison.test.ts`。

**接口**　`getComparison(interviewId): RoundComparison` 使用任务 5 的报告与轮次读取能力，返回正式轮序列、共同维度、覆盖率、版本、模型、按输入方式汇总的计时和所属子轮。

- [ ] 写测试覆盖 v1、v3 两个正式轮和两次子轮，验证图表只含两条正式轮数据，父轮可看到子轮分数和源题，空值不会被画成 0，文字和语音用时分别汇总。
- [ ] 运行 `npm test -- tests/comparison.test.ts` 确认红灯。实现趋势图和并排可读表格，支持点击轮次进入报告，通过题目和弱项追到原文证据。
- [ ] 验证空工作区、仅一轮、全部跳过、不同维度的对比，运行套件后提交。

## 里程碑 C · 语音与双端交付

### 任务 8 · 录音、后端转写和跨端草稿

**文件**　`apps/service/src/{transcription,timing,schema}.ts`、`apps/web/src/rounds/{Recorder,VoiceDraft}.tsx`、`tests/voice.test.ts`、`tests/e2e/voice.spec.ts`。

**接口**　`uploadRecording({ roundId, promptId, contentType, bytes, recordingDurationMs, requestId }): VoiceDraft`、`transcribe(draftId): Promise<VoiceDraft>`、`saveTranscript({ draftId, text, revision }): VoiceDraft`。提交语音回答传 `voiceDraftId`，服务验证草稿归属及关联。转写连接实现 whisper.cpp 的本地 HTTP 推理接口。

- [ ] 写测试验证录音上传完成后服务能从新客户端读草稿，首个转写超时但可重试，空转写可手改，提交后只保留文字与时间，过期清理音频保留已转写内容。
- [ ] 写录音用时测试，断言录音开始前等待、最终录音长度、上传、推理和校对单独记录，重新录音时只计被选中音频长度。同题切回文字能提交。
- [ ] 用 `npm test -- tests/voice.test.ts` 确认红灯。实现 MediaRecorder、大小／格式限制、服务端临时文件与 24 小时清理。针对实际容器按需用本机 FFmpeg 转为 WAV，用固定参数调用。转写过程不参与单题语音作答计时。上传完成后草稿随轮恢复。
- [ ] 浏览器用合成音频和本地 ASR 替身验收，再在目标 Windows 上用实际多语 ASR 转写非个人中文样音。检验麦克风拒绝、手动校对和重复提交。运行语音测试并提交。

### 任务 9 · Electron、端到端验收和使用说明

**文件**　`apps/desktop/src/{main,lifecycle}.ts`、`tests/desktop.test.ts`、`tests/e2e/desktop.spec.ts`、`README.md`、`docs/verification/phase-one.md`。

**接口**　`attachOrStartService({ origin, workspaceId, serviceEntrypoint }): Promise<ServiceHandle>`。 `ServiceHandle` 提供 `owned` 和 `close()`。服务身份与工作区都匹配时复用。

- [ ] 写测试断言重复启动会复用正确服务，占用端口的其他应用或其他工作区得到可诊断错误，关闭 Electron 后独立启动的浏览器服务仍运行。自启服务退出行为另测。
- [ ] 写双端 E2E。Web 创建简历并开轮，Electron 恢复同轮；Web 保存 v2，桌面继续按 v1 完成。桌面复盘后保存 v3，Web 看到 v3，开下一轮收到 v1 → v3 提示。子轮、语音稿恢复、趋势都按设计校验。
- [ ] 运行桌面测试确认红灯。实现主进程生命周期、同源导航与麦克风授权范围。桌面渲染端通过回环加载已验证服务，启用 context isolation 和 sandbox。独立 Electron 与 Web 复用同一个数据库，桌面只管理自己启动的子进程。
- [ ] 运行 `npm ci`、`npm run typecheck`、`npm test`、`npm run build`、`npx playwright test --workers=1` 及 `git diff --check`。结果区分测试替身和真实连接。用新的临时工作区完成一次手工 Web／桌面验收。
- [ ] 写清启动、模型连接、转写安装与工作区路径。做一期整体验收和独立代码审查，修复发现的阻塞问题，再提交并交付本地运行入口。

## 技术参考

- 服务侧 SQLite 接口见 [Node.js SQLite 文档](https://nodejs.org/api/sqlite.html)。
- 桌面子进程的实现选择和生命周期见 [Electron utilityProcess 文档](https://www.electronjs.org/docs/latest/api/utility-process)。
- 转写请求和格式要求见 [whisper.cpp HTTP 服务](https://github.com/ggml-org/whisper.cpp/blob/master/examples/server/README.md)。
