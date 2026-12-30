<div align="center">

# InterviewAll

**A local-first interview practice workbench for Windows.**<br>
Turn a real resume and job description into timed mock interviews, evidence-backed reviews, targeted retakes, and clearer answers. The browser and Electron desktop app share one workspace, local service, and SQLite database.

[Quick start](#quick-start) · [Guide](docs/guide.md) · [Architecture](docs/architecture.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Chinese](README.zh-CN.md)

<a href="docs/images/home.png"><img src="docs/images/home.png" alt="InterviewAll dashboard" width="100%"></a>

</div>

## Why InterviewAll

InterviewAll keeps preparation grounded in your actual experience: the resume you send, the answers you give, and the evidence behind each score.

- **Resume library with version history.** Write Markdown resumes, compare any two saved versions, and request an AI optimization that opens as an editable diff. Saving creates a new immutable version, while completed interviews keep the resume snapshot they started with.
- **Structured mock interviews.** Each formal round opens with a self-introduction, then moves through main questions and evidence-seeking follow-ups. Start a new round with or without earlier history, pause or resume, and recover an in-progress round after closing the window.
- **Reviews tied to your own words.** Open an overview or inspect one question, follow-up, or question summary at a time. Evidence links jump to the original passage, scores show the dimensions that can be verified, and skipped or unanswered items stay clearly separated from scored answers.
- **Practice that leaves the formal record intact.** Run targeted retakes from chosen questions, compare each new attempt with the original, or refine a recommended answer through a branching version history. Practice history and answer polishing do not overwrite original answers, timers, scores, or resume versions.
- **Local data with explicit model routes.** Use an OpenAI Chat Completions-compatible API, Codex app-server, DeepSeek Harness ACP, or CodeBuddy ACP. Each round records the route it used, and API keys remain in the local service.
- **Text and voice practice.** Read questions aloud, answer by typing or recording, edit transcription text before submitting, and set fallback order across enabled speech services. A local-only speech configuration is available for recordings that should stay on the machine.

## Quick start

### Prerequisites

- Windows 10 or 11 x64
- Node.js `>=22.22.1` and npm
- Microsoft Edge
- FFmpeg when using voice input or local transcription

Electron `45.4.1` is pinned by the project and installed through npm. A separate global Electron installation is unnecessary. With a text-only workflow, FFmpeg can be omitted.

### Install and run

From the repository root:

```powershell
npm ci
```

Start the browser edition:

```powershell
npm run serve
```

This builds the service, web interface, and desktop entry, then starts the local service at [http://127.0.0.1:4185](http://127.0.0.1:4185). Open that address in Microsoft Edge.

For [optional HTTPS access from another device](docs/guide.md#lan), keep the service running and use `npm run lan` in a second PowerShell terminal on a trusted private network.

Start the desktop edition:

```powershell
npm run desktop
```

The desktop app builds the project and opens the shared interface in Electron. It reuses a running InterviewAll service only when the app identity, address, and workspace all match. Otherwise it starts and owns its own local service. Closing the desktop app stops only a service it started.

After an initial build, launch Electron directly with:

```powershell
npm run desktop:start
```

When Electron already provides the service, Edge can open the same loopback address and share the workspace and settings without another server.

### Common commands

| Command | Purpose |
| --- | --- |
| `npm run serve` | Build all targets and run the local service |
| `npm run lan` | Start the optional authenticated HTTPS bridge on port 4186 |
| `npm run desktop` | Build all targets and launch Electron |
| `npm run desktop:start` | Launch Electron from existing build output |
| `npm run build` | Build service, web, and desktop targets |
| `npm run build:contracts` | Build the shared contracts workspace |
| `npm run typecheck` | Run TypeScript checks |
| `npm test` | Run the Vitest suite |

## Workspaces and configuration

The default workspace is `%LOCALAPPDATA%\InterviewAll`, and the default service address is `http://127.0.0.1:4185`. The service accepts connections on loopback only.

| Variable | Meaning |
| --- | --- |
| `INTERVIEWALL_DATA_DIR` | Workspace directory for resumes, interviews, reports, settings, SQLite data, SDK sessions, and temporary voice drafts |
| `INTERVIEWALL_PORT` | Service port from `0` to `65535`, default `4185` |
| `INTERVIEWALL_ORIGIN` | Loopback origin Electron connects to, default `http://127.0.0.1:4185`. When Electron launches its own service, the port comes from this origin |
| `INTERVIEWALL_FFMPEG_PATH` | Explicit FFmpeg executable path. Otherwise InterviewAll uses `ffmpeg` from `PATH` |
| `INTERVIEWALL_POWERSHELL_PATH` | Optional PowerShell executable used by Windows `System.Speech`, default `powershell.exe` |
| `INTERVIEWALL_SPEECH_VAULT_KEY` | Base64-encoded 32-byte encryption key for speech credentials on non-Windows server deployments. Windows uses DPAPI |

To use a separate workspace and port, set the same workspace in both terminals:

```powershell
$env:INTERVIEWALL_DATA_DIR = Join-Path $env:LOCALAPPDATA "InterviewAllWorkspace"
$env:INTERVIEWALL_PORT = "4190"
npm run serve
```

```powershell
$env:INTERVIEWALL_DATA_DIR = Join-Path $env:LOCALAPPDATA "InterviewAllWorkspace"
$env:INTERVIEWALL_ORIGIN = "http://127.0.0.1:4190"
npm run desktop:start
```

Open `http://127.0.0.1:4190` in Edge to use the same workspace from the browser.

## Model connections

Add connections in Settings or rescan for locally installed clients. Setting the default or changing the model on the default connection also routes future requests from existing rounds to that provider, including reports, practice and coaching. A later explicit round selection takes precedence. Completed reports keep their original assessment metadata.

| Connection | Integration |
| --- | --- |
| OpenAI Chat Completions-compatible API | Endpoint, API key, and model selection, with JSON and SSE response support |
| Codex app-server | Local Codex CLI app-server |
| DeepSeek Harness ACP | Local DeepSeek Harness ACP command |
| CodeBuddy ACP | Local CodeBuddy ACP command |

InterviewAll uses `agent-passage@0.5.1` for agent-backed connections. SDK session state is stored in the workspace's `agent-passage.sqlite`. Deleting an interview or round schedules cleanup of the associated SDK session and retries transient deletion failures after restarts. Histories owned by external clients remain under those clients' control.

Discovering a client shows that it is reachable. Account access, model availability, and remaining quota still depend on that client or API account. Use connection detection, model listing, and Call diagnostics to distinguish configuration, authentication, billing, quota, timeout, and response-format issues.

## Voice and speech services

Question reading and answer transcription are configured independently in Settings. Connections can be enabled, disabled, reordered, tested with a synthetic sample, and arranged for automatic fallback on connection errors.

- **Question reading:** Edge online voice and Google Gemini TTS.
- **Answer transcription:** local Windows `System.Speech`, local `whisper.cpp` HTTP on loopback, Tencent Cloud Flash ASR, Groq Whisper, and Google Gemini.
- **Local processing:** `System.Speech` uses Windows language-pack recognizers. `whisper.cpp` needs a separately installed and running service. Both local transcription paths require FFmpeg to convert browser recordings.
- **Drafts:** uploaded audio and editable transcription drafts are stored in the shared workspace so another client can resume them. Submitted audio is cleaned up, and unsubmitted drafts expire after 24 hours of inactivity.
- **Credential protection:** Windows stores provider and speech secrets with the current user's DPAPI. A non-Windows server deployment must supply a stable 32-byte key through `INTERVIEWALL_SPEECH_VAULT_KEY`.

For an FFmpeg installation outside `PATH`:

```powershell
$env:INTERVIEWALL_FFMPEG_PATH = Join-Path $env:LOCALAPPDATA "Programs\ffmpeg\bin\ffmpeg.exe"
```

## Review, scoring, and practice

Formal rounds have a self-introduction followed by main questions and follow-ups. A round ends after six main questions and their follow-ups. At 60 active minutes, choose to finish all questions, finish the current topic, or stop immediately. Only answered topics count toward the final score. Targeted retakes focus on selected questions and do not create new formal round numbers.

Reviews use a percentage display over the five-level rubric. A single answer is scored from the applicable dimensions that have verifiable evidence. A main question averages its answered prompts and follow-ups. A round averages scored main questions with equal weight. Skipped and unanswered items receive no score, and an unverifiable answer does not inherit its question's overall score. Existing reports keep their stored scores and can be rescored with the original evaluation model.

The self-introduction is assessed separately for structure, role fit, project highlights, measurable outcomes, time control, and interview direction. It is excluded from formal question numbering, the round average, coverage, and targeted retake selection.

Per-question review separates the original answer, analysis, and recommended answer. Analysis and recommendation generation are saved as separate steps so a retry can reuse completed work. The single-question retake tool hides the recommended answer by default, accepts text or editable voice transcription, and stores its own attempt history. Answer polishing starts from an existing recommendation or your original answer. Coach replies stay in the selected version’s conversation. V1 uses the original review analysis. Edit the full answer and select 提交回答 to create a version with its own analysis and coach conversation. Only an explicit adoption updates the recommended answer in the review.

## Security, diagnostics, and privacy

- The service listens on `127.0.0.1` and enforces same-origin write requests and workspace identity checks.
- Electron renderers run with `contextIsolation`, Chromium sandboxing, and `nodeIntegration` disabled. Navigation and redirects are restricted to the verified local origin. New windows and webviews are denied.
- Microphone permission is limited to the trusted main window, the verified local origin, and audio-only requests.
- Model and speech credentials are held by the local service and are not returned to the browser or desktop renderer.
- Call diagnostics keep metadata for the latest 500 completed calls in the current workspace. Entries can be filtered and cleared. They omit prompts, model replies, recordings, keys, and raw upstream exceptions. Token counts appear only when a provider reports usage. A transport-level success can still fail InterviewAll's response validation, so inspect the final status as well as the duration.

See [SECURITY.md](SECURITY.md) and [docs/architecture.md](docs/architecture.md) for the full boundaries and design.

## Verification

```powershell
npm run typecheck
npm test
npm run build
npx playwright test --project=edge --workers=1
npm run test:e2e:desktop
git diff --check
```

Playwright creates an isolated temporary workspace for each run. Before starting a run, clear `INTERVIEWALL_E2E_DATA_DIR` and `INTERVIEWALL_E2E_RUN_ID` so stale values cannot bind the test service to the wrong directory. Desktop end-to-end tests default to port `4199`; set `INTERVIEWALL_E2E_PORT` to another port when running suites in parallel.

Detailed acceptance coverage is recorded in [docs/verification/phase-one.md](docs/verification/phase-one.md).

## Troubleshooting

- **The desktop window reports that InterviewAll cannot start.** Another process may occupy the configured port, or an InterviewAll service may belong to a different workspace. Make `INTERVIEWALL_DATA_DIR` and `INTERVIEWALL_ORIGIN` agree across desktop and standalone launches. You can check the configured service at `http://127.0.0.1:<port>/api/health`.
- **`npm run desktop:start` exits before opening a window.** Run `npm run build`, `npm run serve`, or `npm run desktop` once to create the required `dist` output.
- **Voice capture ends with a transcription error.** Install FFmpeg and confirm it is on `PATH` or set `INTERVIEWALL_FFMPEG_PATH`. For `System.Speech`, verify the Windows speech recognizer and language pack. For `whisper.cpp`, confirm the configured loopback endpoint is running. A failed transcription leaves the recording in an editable draft so you can retry the same audio or switch to text.
- **A saved model connection fails during a round.** Check that the chosen client is still signed in and has access to the selected model, then review Call diagnostics for the recorded error class. Discovery alone does not prove that the account can make calls.
- **A review is taking longer than expected.** Interview questions and resume optimization allow two minutes per model call. Reports, per-answer analysis, rewrites, polishing and practice allow five minutes per call. Analysis and rewriting run sequentially. To increase the timeout for the entire service, set `$env:INTERVIEWALL_MODEL_TIMEOUT_SECONDS = "600"` in PowerShell before starting the service. The value must be an integer from 120 to 1800 seconds. Values below 300 keep the five-minute limit for longer tasks. The model or client can also end a request earlier. A failed report can be retried on the same round without resubmitting answers.
- **Playwright refuses to start its fixture.** Remove inherited `INTERVIEWALL_E2E_DATA_DIR` and `INTERVIEWALL_E2E_RUN_ID` values before retrying.

## Scope and documentation

This repository delivers the source-run Windows browser and Electron development edition. Installers, mobile clients, user accounts, online synchronization, PDF and Word import, and automatic resume layout belong to later phases.

| Document | Contents |
| --- | --- |
| [docs/guide.md](docs/guide.md) | English setup, workflow, and troubleshooting guide |
| [docs/guide.zh-CN.md](docs/guide.zh-CN.md) | Chinese setup, workflow, and troubleshooting guide |
| [docs/architecture.md](docs/architecture.md) | Application architecture and data flow |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Development workflow and contribution expectations |
| [SECURITY.md](SECURITY.md) | Security model and vulnerability reporting |
| [docs/verification/phase-one.md](docs/verification/phase-one.md) | Phase-one acceptance scenarios and recorded verification |
| [README.zh-CN.md](README.zh-CN.md) | Chinese landing page |

## License

InterviewAll is licensed under the [MIT License](LICENSE).
