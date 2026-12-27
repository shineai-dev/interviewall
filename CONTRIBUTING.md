# Contributing to InterviewAll

InterviewAll is an early local-development project. Changes should stay focused, preserve the local workspace model, and avoid assumptions about features outside the current Windows web and Electron scope.

## Before You Start

- Use Node.js `>=22.22.1` and npm.
- Install the locked dependencies with `npm ci`.
- Review `README.md`, `docs/architecture.md`, and `docs/guide.md` for current behavior and boundaries.
- Check with the repository owner or maintainer before a large UI redesign, storage migration, or new external provider integration.

## Project Layout

- `apps/web/`: React UI and browser API clients.
- `apps/desktop/`: Electron lifecycle, service attachment, and permission/navigation controls.
- `apps/service/`: local HTTP service, storage, model gateways, speech adapters, reports, and cleanup.
- `packages/contracts/`: shared TypeScript contracts.
- `tests/`: unit, integration, browser, and desktop tests.
- `docs/`: user, architecture, and verification material.

## Making Changes

- Preserve the loopback-only service and workspace verification checks.
- Preserve database workspace binding, deletion cleanup, and retry/idempotency behavior.
- Keep browser code independent of Electron and Node.js APIs.
- Add or update tests when behavior, persistence, or security boundaries change.
- Use synthetic data in fixtures. Do not commit real resumes, interview transcripts, audio recordings, API keys, cookies, account names, or machine-specific paths.
- Keep docs accurate and link only to files that exist in the repository.
- There is no license file in this repository. Do not add license headers or assume redistribution terms without an explicit owner decision.

## Validation

Run the checks relevant to your change:

```powershell
npm run typecheck
npm test
npm run build
npm run test:e2e:desktop
npx playwright test --project=edge --workers=1
git diff --check
```

Browser E2E tests require Microsoft Edge. Speech tests also require FFmpeg on `PATH` or at `INTERVIEWALL_FFMPEG_PATH`. E2E runs use temporary workspaces and must not point at personal data.

For desktop E2E runs, use a dedicated port when needed:

```powershell
$env:INTERVIEWALL_E2E_PORT = "4201"
npm run test:e2e:desktop
```

## Refresh the illustrated guides

Run this test alone. It creates a temporary workspace, uses synthetic agent replies, fake microphone input and dummy connections, and refuses to reuse an existing service.

```powershell
$env:INTERVIEWALL_GUIDE = "1"
$env:INTERVIEWALL_E2E_PORT = "4392"
npx playwright test guide.spec.ts --project=edge --output test-results/book
Remove-Item Env:INTERVIEWALL_GUIDE
```

Inspect the PNGs in the test output before copying them to `docs/images/`. Never copy traces or real account screens. Update both guides and run `node .github/check-docs.mjs`. The optional Windows recognition test requires `INTERVIEWALL_TEST_ASR_WAV` pointing to a synthetic Mandarin WAV sample.

## Pull Requests

Describe the user-visible change, implementation approach, validation performed, and any known limitations. Keep unrelated refactors out of the same pull request. Report security issues through the process in `SECURITY.md`.

See the [source publication checklist](docs/release.md) before preparing a public release.
