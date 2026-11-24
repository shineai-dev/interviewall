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

## Task 8 Fix Round 1

Status complete on branch `feature/phase-one`.

- Review base `69ce7a1`
- Implementation commit `c96de9a` (`fix: harden local voice answer lifecycle`)
- Scope limited to the ten review findings below
- No Task 9 work, progress-ledger checkmark edit, child agent, normal personal
  workspace change, push, or external deployment

This round supersedes the initial report's limitations about the absence of an
idle audio sweep and the lack of durable retry state after a deletion failure.

### Review findings addressed

1. ASR claim, success, and failure now compare the active token, draft revision,
   and status. A late result returns `409` after a manual edit, discard, submit,
   or expiry and cannot restore an obsolete status or overwrite canonical text.
   Concurrent requests for one draft share one in-process claim, and database
   claim comparison prevents duplicate cross-request claims. Startup changes an
   interrupted `transcribing` row to a retryable `failed` row.
2. The browser recorder now carries a mount and generation guard. After
   `getUserMedia` resolves, an obsolete, unmounted, paused, hidden, or otherwise
   ineligible request stops every returned track and never starts
   `MediaRecorder`. Pausing or switching to text invalidates pending permission
   and suppresses upload from a cancelled stop event.
3. Loopback whisper HTTP uses `redirect: "error"`. Response bodies are read as a
   stream and rejected after 1 MiB before a larger buffer is retained. Caller
   abort signals are propagated, and store shutdown aborts and awaits active
   transcription work before the database closes.
4. A voice answer's comparison `elapsedMs` is
   `recordingStartWaitMs + recordedMs`. Upload, ASR, calibration, confirmation,
   and explicit pause durations remain distinct timing fields. The synthetic
   timing regression records `elapsedMs = 4_400` and the optional wall total
   `totalMs = 9_400`, so the phases remain available without inflating answer
   comparison time.
5. Expiry is refreshed by upload, ASR claim/completion/failure, and explicit
   transcript saves. An unref'd idle sweep closes with the server lifecycle and
   retries pending audio deletion. A failed unlink leaves
   `audio_delete_pending = 1` and the file name intact for restart retry. Expiry
   removes only audio and preserves the editable transcript.
6. Upload writes audio first, then rechecks the current shown prompt, round
   state, and pause state inside the storage commit transaction. Any losing new
   file is unlinked. The browser exposes voice mode and recording only after the
   prompt is shown, and disables recording while paused.
7. Loading an existing `transcribing` draft follows its server state instead of
   creating another claim. Poll failures in the 5xx/transient class recover
   within a bounded retry loop. A restarted interrupted job appears as a
   retryable failure with its original audio, while expired audio preserves the
   transcript without offering an impossible ASR retry.
8. Explicit transcript saves preserve the canonical text exactly, including
   leading, trailing, and newline characters. Voice submission compares that
   exact canonical text and stores it in the answer. `confirmationMs` is now a
   duration from the latest saved/transcribed point to submission, rather than a
   server timestamp.
9. Upload validation checks the declared MIME against structural WAV, WebM, OGG,
   MP4, and MP3 container data. WAV chunk bounds and format fields, WebM document
   and audio-codec identifiers, and OGG page bounds are checked. FFmpeg uses a
   fixed argument list, a bounded process timeout, a ten-minute extraction cap,
   mono 16 kHz signed PCM WAV output, output-byte checks, and duration/header
   validation. Browser WebM/OGG input is converted before the WAV-only
   whisper.cpp request. A real FFmpeg-generated WebM regression verifies the
   fixture sent as `recording.wav` starts with `RIFF` and identifies `WAVE`.
10. Removed `-ExecutionPolicy Bypass` from both the System.Speech script runner
    and the DPAPI PowerShell runner. A repository search reports no remaining
    `ExecutionPolicy` or `Bypass` invocation. The effective host policy is
    `RemoteSigned`; the local generated recognizer script runs without an
    override.

### RED evidence

The original review regressions were written before this fix round's production
changes.

```text
Command: npm test -- tests/voice.test.ts
Result: 14 tests, 9 failed | 5 passed
Examples: stale ASR returned 200 instead of 409; redirect followed; token and
pending-delete columns missing; expiry did not refresh; idle sweep timed out;
voice whitespace mismatch returned 200; prompt recheck hook ignored; WAV bytes
declared as WebM returned 201 instead of 415.
```

```text
Command: npx playwright test tests/e2e/voice.spec.ts --project=edge --workers=1 --reporter=line
Result: 2 passed | 3 failed
Failures: late microphone permission started recording; existing transcribing
draft was not followed; voice mode was enabled before show and while paused.
```

Additional fix-round regressions were also watched fail before their production
changes.

```text
Command: npm test -- tests/voice.test.ts
Result: 17 tests, 2 failed | 15 passed
Failures: an already-aborted HTTP request still reached the fixture, and the
saved canonical transcript lost its leading/trailing whitespace.
```

```text
Command: npm test -- tests/voice.test.ts -t "rejects mismatched draft ownership and unsupported audio formats"
Result: 1 failed | 16 skipped
Failure: a forged RIFF/WAVE header without valid chunks returned 201 instead of
415.
```

### GREEN evidence

```text
Command: npm test -- tests/voice.test.ts
Result: Test Files 1 passed (1), Tests 17 passed (17)
Duration: 5.49s
```

```text
Command: npm test -- tests/comparison.test.ts
Result: Test Files 1 passed (1), Tests 5 passed (5)
Duration: 1.25s
```

```text
Command: npx playwright test tests/e2e/voice.spec.ts --project=edge --workers=1 --reporter=line
Result: 5 passed (15.9s)
```

```text
Command: npm test
Result: Test Files 9 passed (9), Tests 120 passed (120)
Duration: 19.47s
```

```text
Command: npm run typecheck
Result: exit 0
```

```text
Command: npm run build
Result: service TypeScript build passed
Vite: 194 modules transformed
dist/web/index.html                    0.44 kB
dist/web/assets/index-CbjnPkdi.css    40.26 kB
dist/web/assets/index-D5EBDg1f.js    456.62 kB
Vite build: passed in 288ms
```

```text
Command: npx playwright test --project=edge --reporter=line
Result: 22 passed (1.1m)
```

```text
Command: git diff --check
Result: exit 0; only expected LF-to-CRLF working-copy notices
```

### Actual local Windows runtime evidence

The existing synthetic sample at
`C:/Users/developer/AppData/Local/Temp/interviewall-asr-example/sample-16k.wav`
was passed through the built `transcribeSystemSpeechFile` implementation with
language `zh-CN` and a 60-second bound. FFmpeg converted it to the fixed
mono/16 kHz/signed-16-bit WAV form before recognition.

```text
Backend: installed Windows System.Speech zh-CN recognizer
Transcript: 裹在面试中介绍了缓存系统 我们用监控看研制并在故障时优先回滚
Has Han characters: true
Contains U+FFFD: false
```

Observed execution-policy scopes:

```text
Get-ExecutionPolicy                         -> RemoteSigned
Get-ExecutionPolicy -Scope CurrentUser      -> Undefined
Get-ExecutionPolicy -Scope LocalMachine     -> RemoteSigned
```

The actual effective policy is `RemoteSigned`. The recognizer ran without
`-ExecutionPolicy Bypass`.

### whisper.cpp and data status

The official downloaded `whisper-server.exe` remains blocked by Windows
application control. No policy, allowlist, signature rule, or application
control was changed or bypassed. whisper.cpp HTTP behavior was verified with a
loopback protocol fixture, including redirect rejection, the streamed response
cap, caller cancellation, bounded timeout, retry of the same audio, and real
WebM-to-WAV conversion.

All resumes, prompts, answers, fixtures, browser microphone input, and ASR
responses used in this round were synthetic. The only actual local recognizer
input was the supplied generated Chinese practice sample. No private microphone
audio or personal workspace data was used.
