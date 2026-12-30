# InterviewAll user guide

[Back to README](../README.md) · [简体中文](guide.zh-CN.md)

All screenshots show the Chinese UI in an isolated Edge test workspace. The candidate, company, resume, model replies and diagnostics are fictional. The demo uses no personal credentials, paid calls or real microphone.

[1. Getting started](#step-1) · [2. Find your way around](#step-2) · [3. Configure models and speech](#step-3) · [4. Create a resume](#step-4) · [5. Check AI edits](#step-5) · [6. Manage versions](#step-6) · [7. Start an interview](#step-7) · [8. Introduce yourself](#step-8) · [9. Answer by text](#step-9) · [10. Speak or listen](#step-10) · [11. Follow-ups and finishing](#step-11) · [12. Read the report](#step-12) · [13. Inspect an answer](#step-13) · [14. Refine an answer with AI](#step-14) · [15. Retry a single turn](#step-15) · [16. Use the study plan](#step-16) · [17. Choose the next action](#step-17) · [18. Start another round](#step-18) · [19. Compare and manage rounds](#step-19) · [20. Diagnose failed calls](#step-20) · [21. Change appearance](#step-21)

<a id="step-1"></a>

## 1. Getting started

Install Node.js 22.22.1 or later, npm and Microsoft Edge on Windows 10/11 x64. Download the source and open a terminal in the folder containing package.json. Allow network access for npm dependencies and the Electron binary on first desktop launch.

```powershell
npm ci
npm run serve
```

<a id="step-2"></a>

## 2. Find your way around

Open the [local dashboard](http://127.0.0.1:4185) and keep the terminal running. For Electron, run `npm run desktop`. Both clients share records when configured for the same address and workspace. On first launch set up a model, then create a resume. Return to 工作台 to continue an interview or open a report.

![Find your way around](images/home.png)

<a id="lan"></a>

### Optional access from another device

The core service listens only on loopback. The optional bridge requires Windows, PowerShell 7.2 or later (`pwsh`), and a trusted private IPv4 network. Use your own devices only. An authenticated client has access to the entire workspace, including resumes, interviews, deletion and model calls.

1. Leave `npm run serve` running. In a second PowerShell terminal at the repository root, run `npm run lan`. If you changed the service port, set the same `INTERVIEWALL_PORT` in that terminal first.
2. The bridge selects a single eligible private IPv4 address. If several exist, check the adapter name with `Get-NetIPConfiguration` and specify it explicitly, for example `npm run lan -- "Wi-Fi"`.
3. On the host, open `notepad "$env:LOCALAPPDATA\InterviewAll-LAN.txt"` for the HTTPS URL, username, random password and SHA-256 certificate fingerprint. Keep this file and its contents private.
4. Open the URL on a device on the same subnet. The certificate is self-signed. Compare its fingerprint in the browser with the one on the host before entering credentials. Stop if you cannot verify it or it differs. Some devices may restrict microphone access.
5. Press Ctrl+C in the second terminal to stop the bridge. The core service keeps running. Each launch rotates the password and certificate. The local credentials file remains until overwritten or removed.

Never forward port 4186 to the Internet. For connection problems check the selected adapter, subnet, private-network firewall rules and Wi-Fi client isolation. Keep the firewall enabled. If the port is busy, check for an existing bridge. Restart the bridge after switching workspaces.

<a id="step-3"></a>

## 3. Configure models and speech

Open settings. For Codex, DeepSeek Harness or CodeBuddy, install and sign in to the client first. Scan for clients and check available models. Use 跟随客户端 to follow the native default where offered. For a Chat Completions API, enter its endpoint and key, wait for model discovery, select a model, save, test and set the default connection. Keep credentials out of resumes and answers.

Text interviews need no speech setup. Configure the two lists independently under 转写与朗读.

| Task | Options | Check |
| --- | --- | --- |
| Local transcription | Windows speech recognition or whisper.cpp | FFmpeg, language pack or local HTTP server |
| Cloud transcription | Google Gemini, Groq Whisper or Tencent Flash | Provider credentials, region and billing |
| Read-aloud | Edge online voices or Google Gemini TTS | Voice selection and test playback |

Enable a saved connection. Drag or use the arrow controls to put your preferred enabled connection first. With fallback enabled, a failed call may send the same text or audio to another provider. For local transcription only, disable all cloud transcription connections. Submitted text still goes to the selected interview model.

![Configure models and speech](images/settings.png)

<a id="step-4"></a>

## 4. Create a resume

In 简历管理 choose 新建简历. Give each role its own resume. Use Markdown headings for projects and bullets for responsibilities, actions and measurable results. Check the preview and save. Try fictional data before entering anything sensitive.

![Create a resume](images/resume.png)

<a id="step-5"></a>

## 5. Check AI edits

Select AI 优化, then 开始生成优化草稿. Review the line diff and edit unsupported claims or metrics. Autosave keeps the draft. Click 保存为新版本 to create a resume version, or discard the draft.

![Check AI edits](images/optimization.png)

<a id="step-6"></a>

## 6. Manage versions

Save manual edits as a new version and use the version list to compare earlier text. An active round keeps its starting snapshot. Review the version notice when starting another round after an update.

![Manage versions](images/versions.png)

<a id="step-7"></a>

## 7. Start an interview

Choose 开始模拟 on a resume. Enter the required role and optionally add the company, target compensation and job description. Verify the resume version and model, then click 开始面试. Keep repeated rounds for the same role in one interview so you can compare them.

![Start an interview](images/create.png)

<a id="step-8"></a>

## 8. Introduce yourself

The introduction comes before the first main question. Summarize a project, your contribution and its outcome. Submission records the answer and timing. Intro feedback is separate from the average across main topics.

The model generates the opening question. If both attempts fail, retry or switch models in the same round. The timer starts only when the question appears.

![Introduce yourself](images/intro.png)

<a id="step-9"></a>

## 9. Answer by text

Type an answer and press Ctrl+Enter or 提交回答. Enter inserts a line break. Elapsed time and estimated speaking time are distinct. Pause when stepping away. Skipping or ending early requires confirmation. Skipped items remain visible and do not count as zero.

![Answer by text](images/interview.png)

<a id="step-10"></a>

## 10. Speak or listen

Choose 语音回答, grant microphone access and select 开始录音. Stop with 停止并转写. The recording is transcribed after capture. Correct names and numbers before confirming submission. Play or stop a question aloud, or enable automatic reading. Playback is suspended during capture.

![Speak or listen](images/voice.png)

<a id="step-11"></a>

## 11. Follow-ups and finishing

Follow-ups use the current topic. Inspect earlier prompts and answers in the submitted-answer tabs. Formal rounds end after the sixth main question and its follow-ups, even within an hour. At 60 minutes excluding pauses, choose **继续答完所有题目** to finish the round, **答完当前题** to finish only this topic including follow-ups, or **强制中断** to stop immediately after confirmation. If recording, stop recording to see the options. The choice survives a reload. Expand **更多问题** to see unanswered prompts and follow-ups. For topics without a generated question, the review shows the planned title and objective. These entries are unscored. The review counts submitted main answers only. Skipped topics retain feedback without affecting the score. The demo ends early using 结束本轮.

![Follow-ups and finishing](images/followup.png)

<a id="step-12"></a>

## 12. Read the report

Start with 总览. Read the average together with coverage. A score of 80 on one answered topic describes only that topic. If generation fails, inspect diagnostics and retry from the same round. Submitted answers remain available.

![Read the report](images/overview.png)

<a id="step-13"></a>

## 13. Inspect an answer

In 逐题 choose the introduction or a topic. Switch between the main question, follow-ups and topic summary. Use 生成逐条分析 for detailed feedback. Read the original, strengths, improvements, missing details and suggested answer. Select evidence to find the quoted passage. A turn score and its topic score cover different scopes.

![Inspect an answer](images/answer.png)

<a id="step-14"></a>

## 14. Refine an answer with AI

Open 回答打磨 and click 开始打磨. Ask the coach a question using text or an edited voice transcript. The reply stays in the conversation. Write the answer in the editor and select 提交回答 to create a version you can compare. Adopting a version changes the suggested answer while preserving the original and formal score.

Select a version on the left. 教练 shows its conversation and clarification questions. V1 shows the original review in 回答分析. Submitting a complete answer generates a new analysis and starts a separate coach conversation for that version. If analysis fails, retry from your draft before leaving the page.

![Refine an answer with AI](images/polish.png)

<a id="step-15"></a>

## 15. Retry a single turn

Switch to 单题重练. Answer independently, submit for scoring, compare with the original or earlier attempts and choose 再练一次 to repeat. The introduction, main question and each follow-up have separate practice histories. Submit drafts before leaving the report.

![Retry a single turn](images/practice.png)

<a id="step-16"></a>

## 16. Use the study plan

Open 补习计划. For each weakness, note what to study, what to try and how to verify progress. Prioritize skipped topics and answers lacking evidence.

![Use the study plan](images/plan.png)

<a id="step-17"></a>

## 17. Choose the next action

操作 groups three paths. Optimize the resume using evidence from this report and verify the diff before saving. Select topics and start a retest for a child report outside the formal round count. Choose 开始新一轮 for a full round.

![Choose the next action](images/actions.png)

<a id="step-18"></a>

## 18. Start another round

Check the current resume and connection. Enable 出题时参考以往回答和薄弱项 to revisit weaknesses, or turn it off for independent questioning. This option is available when starting a subsequent formal round.

![Start another round](images/next.png)

<a id="step-19"></a>

## 19. Compare and manage rounds

Find the interview in 面试 and select 多轮对比. Compare topic coverage as well as scores and feedback. Check the confirmation scope before deleting. Removing a formal round affects its retests. Deleting an interview removes its rounds and reports. Saved resume versions remain in the library.

![Compare and manage rounds](images/comparison.png)

<a id="step-20"></a>

## 20. Diagnose failed calls

In 调用诊断 match timestamps, purpose, provider and status. Check the error code, duration and attempt number. Review credentials for authentication failures, provider billing for exhausted credit, and client login or connectivity for timeouts. A successful upstream response can still fail format validation. Redact connection names, models and request or session identifiers before sharing screenshots.

![Diagnose failed calls](images/diagnostics.png)

<a id="step-21"></a>

## 21. Change appearance

Open 外观风格 to switch between 序列 (Linear, default), 手记 (Folio) and 声场 (Pulse) during an interview. Preferences are local to the browser or desktop client. Folio and Pulse are shown below.

![Change appearance](images/folio.png)

![Pulse](images/pulse.png)

## Backup and troubleshooting

- If the UI is unavailable, check the terminal and [health endpoint](http://127.0.0.1:4185/api/health). For mismatched desktop and browser data, compare workspace path, user and port.
- Test transcription connections in settings. Check microphone permission, enabled services, FFmpeg and connectivity before retrying a potentially billable request.
- Close Electron and stop any standalone service before backing up the entire workspace, normally `%LOCALAPPDATA%\InterviewAll`. The database is bound to its path and Windows credentials depend on the user account. Restore under the same account at the original path. Never attach a workspace to an issue.
- [Configuration and checks](../README.md) · [Security](../SECURITY.md)
