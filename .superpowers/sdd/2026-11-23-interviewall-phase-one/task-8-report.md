# Task 8 Report · Voice recording, local transcription, and durable drafts

Status complete.

- Worktree `C:/Projects/interviewall`
- Branch `feature/phase-one`
- Required base `d25a99fe1276b83a3a485edb3dd6a8a358a53537` (`d25a99f`)
- Commit subject `feat: add local voice answers and transcription`
- Scope InterviewAll Task 8 only
- Execution used the repository SDD ledger and inline implementation
- No child agents were used

## Implemented

- Added the shared React `Recorder` flow for microphone permission, MIME
  detection, recording, stop, upload, local ASR, editable transcript, explicit
  transcript save, answer submit, retry, draft recovery, discard, and text
  fallback.
- Added `audio/webm`, `audio/ogg`, `audio/mp4`, `audio/wav`, and `audio/mpeg`
  server support with a 25 MiB body limit and a ten-minute recording-duration
  limit.
- Added SQLite migration 10 for voice settings, temporary voice drafts, prompt
  pause intervals, typed answer timing, voice answer mode, and voice-draft
  ownership.
- Added upload, list, read, transcribe, transcript-save, and discard APIs.
  Draft reads enforce the local owner, round, and prompt relationships.
- Added request replay protection. An identical recording upload request
  replays the same draft, while reuse of the same request ID with different
  audio or core metadata returns a conflict.
- Added bounded loopback whisper.cpp HTTP transcription with fixed multipart
  fields, an allowlisted response shape, a 1 MiB response limit, and a
  configurable timeout from 50 ms to 120 seconds.
- Added an optional Windows `System.Speech` backend. It converts audio through
  FFmpeg using a fixed argument list to 16 kHz mono signed 16-bit PCM WAV, runs
  an installed locale recognizer with a bounded process timeout, and writes its
  UTF-8 JSON result through a temporary file so redirected Windows console
  encoding cannot corrupt Chinese text.
- Added independent voice settings. whisper.cpp and voice transcription do not
  reuse the interview model connection.
- Added temporary audio storage below the workspace data directory. Audio is
  removed after submit, discard, text fallback, or 24-hour expiry. Expiry marks
  the draft expired and preserves its transcript for editing and submission.
- Added durable answer timing for recording-start wait, selected recording
  duration, upload, transcription, calibration, confirmation, explicit pauses,
  and total elapsed time. Re-recording keeps each draft's own selected duration
  and only the submitted draft becomes the voice answer.
- Added comparison aggregation and rendering for the voice timing phases.
- Added synthetic browser microphone audio through Edge fake-media flags and a
  local whisper.cpp protocol fixture. No personal audio is used.

## Main files

- `apps/service/src/transcription.ts`
- `apps/service/src/http.ts`
- `apps/service/src/rounds.ts`
- `apps/service/src/schema.ts`
- `apps/service/src/server.ts`
- `apps/service/src/reports.ts`
- `apps/web/src/rounds/Recorder.tsx`
- `apps/web/src/rounds/api.ts`
- `apps/web/src/rounds/RoundScreen.tsx`
- `apps/web/src/settings/SettingsPage.tsx`
- `apps/web/src/settings/api.ts`
- `apps/web/src/reports/ComparisonDetails.tsx`
- `packages/contracts/src/index.ts`
- `tests/voice.test.ts`
- `tests/e2e/voice.spec.ts`
- `tests/comparison.test.ts`
- `tests/e2e/comparison.spec.ts`
- `playwright.config.ts`

## RED evidence

The initial focused service test was written before the voice implementation.

```text
Command: npm test -- tests/voice.test.ts
Observed: failed
Cause: apps/service/src/transcription.ts did not exist
```

The initial focused Edge test was written before the shared voice controls.

```text
Command: npx playwright test tests/e2e/voice.spec.ts --workers=1
Observed: failed
Cause: the voice controls were missing
```

The actual Windows recognizer exposed a UTF-8 regression after the first green
run. PowerShell redirected stdout in the active Windows code page, so Node
decoded Chinese recognition output as replacement characters. The regression
assertion was added before the fix and failed.

```text
Command: npm test -- tests/voice.test.ts
Observed: Test Files 1 failed (1), Tests 1 failed | 7 passed (8)
Failure: expected replacement-character output not to contain U+FFFD
Received prefix: "���������н����˻���ϵͳ"
Cause: PowerShell stdout encoding was not a stable UTF-8 transport
```

The recognizer was then changed to write UTF-8 JSON to a temporary result file.
The same test passed and retained real Han characters.

## GREEN evidence

Focused voice suite after the encoding fix and size-limit regression:

```text
Command: npm test -- tests/voice.test.ts
Result: Test Files 1 passed (1), Tests 8 passed (8)
Duration: 2.99s
```

Focused voice and comparison service coverage:

```text
Command: npm test -- tests/voice.test.ts tests/comparison.test.ts
Result: Test Files 2 passed (2), Tests 13 passed (13)
Duration: 3.70s
```

Focused voice and comparison Edge coverage:

```text
Command: npx playwright test tests/e2e/voice.spec.ts tests/e2e/comparison.spec.ts --project=edge --workers=1 --reporter=line
Result: 4 passed (15.0s)
```

Full unit and integration suite:

```text
Command: npm test
Result: Test Files 9 passed (9), Tests 111 passed (111)
Duration: 20.75s
```

Typecheck:

```text
Command: npm run typecheck
Result: exit 0
```

Production build:

```text
Command: npm run build
Result: service TypeScript build passed
Vite: 194 modules transformed
dist/web/index.html                    0.44 kB
dist/web/assets/index-CbjnPkdi.css    40.26 kB
dist/web/assets/index-DuV4Rbs-.js    454.63 kB
Vite build: passed in 300ms
```

Full Edge project:

```text
Command: npx playwright test --project=edge --reporter=line
Result: 19 passed (57.9s)
```

Repository checks:

- `git diff --check` exited 0.
- Git emitted only expected LF-to-CRLF working-copy notices.

## Actual local Windows ASR evidence

The allowed local runtime probe used the existing synthetic 16 kHz mono WAV at
`C:/Users/developer/AppData/Local/Temp/interviewall-asr-example/sample-16k.wav`.

```text
Backend: installed Windows System.Speech zh-CN recognizer
Conversion: FFmpeg to 16 kHz mono PCM signed 16-bit WAV
Observed transcript: 裹在面试中介绍了缓存系统 我们用监控看研制并在故障时优先回滚
Observed characters: 30
Replacement characters: none
```

The sample contains only a generated Chinese practice answer. Technical terms
were not all recognized correctly, which confirms that transcript editing is
required for this optional fallback.

## whisper.cpp status

The official whisper.cpp Windows CPU package and base quantized weights were
downloaded and verified against their upstream digests during preparation.
Windows application control blocked `whisper-server.exe` when launched. No
policy, allowlist, signature check, or application-control rule was changed or
bypassed.

The implemented whisper.cpp connection was verified with a local HTTP protocol
double. It sends the audio file, `response_format=json`, `temperature=0`, and
the configured language through multipart form data. A first timeout leaves the
audio available and the second request can retry the same draft successfully.

## Timing design

- The prompt start remains the server-saved first-shown timestamp.
- Explicit pause intervals are persisted separately and subtracted from elapsed
  voice phases.
- Recording-start wait runs from prompt exposure to the selected recording's
  actual start.
- Recorded time comes from the selected draft's actual MediaRecorder stop
  interval.
- Upload time runs from the recorded stop point to the committed upload.
- Transcription time is measured around the local ASR call.
- Calibration time runs from transcription completion to the latest explicit
  transcript save.
- Confirmation time runs from the latest saved transcript or transcription to
  answer submission.
- Total time remains the answer's wall-clock elapsed time with explicit pauses
  removed. The component phases are stored separately for analysis.
- Submitting another draft discards unselected prompt drafts and never replaces
  the selected draft's recording duration.

## Data and scope disclosures

- All resumes, interview content, answers, audio, browser fixtures, and model
  responses used for verification were synthetic.
- The actual ASR probe sent only the supplied synthetic Chinese practice sample
  to the installed local recognizer.
- No private or user data was read or used.
- No external provider inference, remote send, push, pull request, deployment,
  or application-control change was performed.
- No child agents were used.
- No normal personal workspace changes were made.
- Electron integration, multi-device synchronization, accounts, and mobile
  support remain outside this task.

## Residual limitations

- The official downloaded whisper.cpp executable remains blocked on this
  Windows host. A permitted local whisper.cpp HTTP service can be configured
  when its executable is allowed by the host policy.
- Windows `System.Speech` recognition quality varies by installed language pack
  and content. The transcript remains editable, and whisper.cpp remains the
  preferred backend when an allowed local executable is available.
- Expired or submitted audio rows are removed through the local API lifecycle
  and on service startup. The current implementation does not run a background
  file-sweeping timer while the service is idle.
- Audio file deletion follows the durable database transition. A process crash
  in the narrow interval after the transaction and before filesystem deletion
  can leave an unreferenced temporary file until workspace cleanup.
