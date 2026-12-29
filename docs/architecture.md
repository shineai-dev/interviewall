# Architecture

InterviewAll is a local interview practice application for Windows. The browser interface and Electron desktop shell use the same React application and the same loopback Node service.

## Components

| Component | Location | Responsibility |
| --- | --- | --- |
| Web client | `apps/web/` | Renders the workspace, resume library, interview workflow, review screens, settings, and diagnostics. Calls the local JSON API and stores preferences and pending retest state in browser storage. |
| Desktop shell | `apps/desktop/` | Verifies an existing local service or starts an owned service, then loads the verified origin inside a hardened Electron window. |
| Local service | `apps/service/` | Serves static web assets and `/api/*`, opens SQLite, validates requests, manages providers and speech adapters, generates reports, and runs recovery tasks. |
| Contracts | `packages/contracts/` | Shared request, response, domain, and scoring types used across app boundaries. |
| Tests | `tests/` | Vitest coverage for service and desktop logic plus Playwright coverage for Edge and Electron workflows. |

## Shared contracts

The root npm project links the private workspace `@interviewall/contracts`. Its entry point re-exports the protocol, resume, optimization, provider, interview, round, speech, report, comparison and diagnostics modules. Use `@interviewall/contracts/speech-estimate` for the shared duration helpers. The package emits ESM and TypeScript declarations in `packages/contracts/dist`. Keep its runtime code browser-safe.

Run `npm ci` at the repository root. The standard build, test and typecheck commands build contracts automatically. Run `npm run build:contracts` before invoking individual tools directly on a fresh checkout or after editing a shared type.

## Runtime Topology

1. `apps/service/src/cli.ts` resolves the workspace directory and port, then starts the HTTP server.
2. The service binds exclusively to `127.0.0.1`, applies request size limits, opens the workspace database, initializes stores, recovers pending work, and starts the voice-draft sweep.
3. The web client requests `/api/health`. A successful response identifies the app, protocol version, and workspace ID.
4. Electron resolves the configured workspace and calls `/api/health` at the configured origin. A matching service is reused. Otherwise Electron starts the compiled service with `ELECTRON_RUN_AS_NODE=1`, waits for its IPC ready message and health check, and treats it as owned.
5. Closing Electron stops an owned service. A separately started service continues running.

The optional `scripts/lan.mjs` process binds one private IPv4 address on port 4186. It verifies the selected subnet, HTTPS authority, browser origin and per-launch credentials, then forwards requests to the loopback service with the workspace ID from its initial health check. Credentials and cookies stay out of the upstream request.

The default origin is `http://127.0.0.1:4185`. `INTERVIEWALL_DATA_DIR` and `INTERVIEWALL_ORIGIN` select a workspace and service address for both entry points. `INTERVIEWALL_PORT` selects the port for a directly started service.

## Request and Security Boundaries

- The HTTP layer rejects non-loopback Host values. Write requests with an Origin header must match the local service origin.
- `x-interviewall-workspace-id` identifies the expected workspace on client requests. Responses include the service workspace ID, and Electron cancels responses whose identity does not match.
- JSON request bodies are capped at 64 KiB. Audio upload routes use a separate larger limit.
- Electron enables `contextIsolation`, `sandbox`, and `webSecurity`, disables Node integration, blocks non-origin HTTP(S) requests, navigation, redirects, new windows, and webviews, and allows microphone access only for the trusted main frame on the exact verified origin.
- The browser client never receives saved API keys. The service reads credentials from its local vault when making provider calls.

## Data Model and Storage

Each workspace is identified from its canonical physical path. The normalized path is hashed to a stable workspace ID. The service binds a database to that ID and path and rejects a database copied from another workspace path.

Typical workspace contents:

| Path | Contents |
| --- | --- |
| `interviewall.sqlite` | Primary application database with resumes, versions, interviews, rounds, prompts, answers, reports, practice history, polish state, optimization drafts, speech drafts, settings, and diagnostics. |
| `agent-passage.sqlite` | SDK conversation state for local agent integrations. Session cleanup is coordinated with application deletion. |
| `settings.json` | Local provider and workspace settings managed by the service. |
| `credentials/` | Protected provider and speech credential files. Windows protection uses the current user's DPAPI. |
| `voice-audio/` | Temporary uploaded recording files used while a speech draft is pending. These are removed after submission, discard, or expiry. |

SQLite enables foreign keys, WAL journaling, recursive triggers, a busy timeout, and transactions for state-changing operations. Mutating APIs accept request IDs where retries can occur so repeated requests do not create duplicate records.

## Domain Flow

- Resumes are versioned immutable snapshots. A round pins the resume version that was current when it started.
- An interview owns formal rounds. A formal round starts with an introduction and continues through planned topics, main questions, and follow-ups until it is ended.
- Reports retain the original answer evidence, per-dimension scores on a five-level scale, a 100-point display score, and model routing metadata. Skipped or unanswered material does not receive a fabricated score.
- Review features include analysis and recommendation generation, single-question practice, answer polishing, and retesting against a parent round.
- Deletion cascades through related rounds, reports, practice data, polish state, voice drafts, optimization drafts, and queued SDK session cleanup.
- Pending report generation, optimization writes, audio cleanup, and SDK deletion are resumed or retried by background recovery paths when the service restarts.

## Current Boundary

The repository delivers a source-run development build for Windows web and Electron use. Packaging, installers, mobile clients, multi-user accounts, cloud sync, and document import or export remain outside the current scope. The core service remains loopback-only, and any separate network bridge must be configured and secured deliberately.
