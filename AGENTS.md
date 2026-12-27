# Agent Guidance

## Project

InterviewAll is a Windows-first local interview practice workspace. A React/Vite web client and an Electron desktop shell share one loopback Node service and per-workspace local data.

Key paths:

- `apps/web/`: React UI, hash routing, themes, and browser API clients.
- `apps/desktop/`: Electron window, service discovery/startup, and browser security policy.
- `apps/service/`: loopback HTTP service, SQLite persistence, model providers, speech, reports, and background cleanup.
- `packages/contracts/`: shared API and domain types. Import from `@interviewall/contracts` or its exported subpaths. Run `npm run build:contracts` before standalone tools that need the compiled workspace.
- `tests/`: Vitest unit/integration tests and Playwright browser/desktop tests.
- `docs/`: user, architecture, and verification documentation.

## Commands

Use npm and the lockfile. Node `>=22.22.1` is required by `package.json`.

```powershell
npm ci
npm run typecheck
npm test
npm run build
npm run test:e2e:desktop
npx playwright test --project=edge --workers=1
```

`npm run test:e2e:desktop` uses port `4199` by default. Set `INTERVIEWALL_E2E_PORT` to a free port when another Playwright run may use it. Browser E2E requires Microsoft Edge and the fixture creates its own temporary workspace.

## Implementation Rules

- Keep the service bound to `127.0.0.1` and preserve host, origin, and workspace-header checks.
- Preserve workspace path binding and do not make a database portable between paths.
- Keep `apps/web` free of Node APIs. Desktop security settings must retain `contextIsolation`, `sandbox`, `webSecurity`, and disabled Node integration.
- Keep shared request and response shapes in `packages/contracts` current on both service and web sides.
- Preserve `requestId` idempotency and transaction boundaries for mutations that can be retried.
- Keep model, speech, and provider code compatible with the embedded runtime used by Electron as well as the minimum supported Node version.
- Use synthetic fixtures for tests. Never add real resumes, interview answers, recordings, API keys, account identifiers, or local machine paths.
- Update only the files needed for the task. Do not rewrite unrelated UI or dependency state.
- Documentation and code comments must remain free of secrets, personal data, and assumed license terms.

## Verification

Run the narrowest relevant check first, then expand to `npm run typecheck`, `npm test`, and `npm run build` when the change is ready. Use `git diff --check` before handing work back.

See `docs/architecture.md` for component boundaries and `CONTRIBUTING.md` for contribution workflow.
