import { effectiveRoundRoute } from "@interviewall/contracts";
import { FailureHint } from "../FailureHint.js";
import { SoundWave } from "../SoundWave.js";
import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent
} from "react";
import {
  ArrowLeft,
  ArrowUp,
  AudioLines,
  ChevronDown,
  Clock3,
  Feather,
  FileText,
  History,
  Mic,
  Pause,
  Play,
  SkipForward,
  Square,
  Trash2,
  Volume2
} from "lucide-react";

import type {
  ProviderSettings,
  RoundDetail,
  RoundTiming,
  Route
} from "@interviewall/contracts";
import { readSettings, WorkspaceApiError } from "../settings/api.js";
import { ReportPanel } from "../reports/ReportPanel.js";
import { speechEstimateText } from "../reports/speechEstimate.js";
import {
  advanceRound,
  answerPrompt,
  chooseOvertime,
  controlRound,
  deleteRound,
  readRound,
  showPrompt,
  skipPrompt,
  switchRoundRoute
} from "../interviews/api.js";
import { shouldSubmitAnswerOnKeyDown } from "./interaction.js";
import { Recorder } from "./Recorder.js";
import "./RoundScreen.css";
import "./themes.css";

export { shouldSubmitAnswerOnKeyDown } from "./interaction.js";

interface RoundScreenProps {
  roundId: string;
  focusTopicId?: string;
  openActions?: boolean;
  onDeleted: (parentRoundId: string | null) => void;
  onOpenRound: (roundId: string) => void;
  onStartNextRound: (round: RoundDetail) => void;
  onBack: () => void;
  onOpenSettings: () => void;
  onReviewChange?: (ended: boolean) => void;
}

const AUTO_READ_STORAGE_KEY = "interviewall.auto-read-questions";

type AutoReadStorage = Pick<Storage, "getItem" | "setItem">;

interface AutoReadPromptInput {
  available: boolean;
  enabled: boolean;
  recordingActive: boolean;
  text: string;
}

interface QuestionAudio {
  src: string;
  play(): Promise<void>;
  pause(): void;
  removeAttribute(name: string): void;
  load?(): void;
  onended?: (() => void) | null;
}

type AudioFetcher = (
  path: string,
  init?: RequestInit
) => Promise<Response>;

interface QuestionAudioControllerOptions {
  createAudio?: () => QuestionAudio;
  createObjectURL?: (blob: Blob) => string;
  fetcher?: AudioFetcher;
  onEnded?: () => void;
  requestId?: () => string;
  revokeObjectURL?: (url: string) => void;
}

interface QuestionAudioPlayInput {
  cacheKey: string;
  text: string;
}

export function readAutoReadPreference(
  storage: AutoReadStorage | null = typeof window === "undefined"
    ? null
    : window.localStorage
): boolean {
  try {
    return storage?.getItem(AUTO_READ_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

export function writeAutoReadPreference(
  storage: AutoReadStorage | null,
  enabled: boolean
): void {
  try {
    storage?.setItem(AUTO_READ_STORAGE_KEY, String(enabled));
  } catch {
    // A blocked storage area should not prevent changing this session.
  }
}

export function shouldAutoReadPrompt(
  input: AutoReadPromptInput
): boolean {
  return (
    input.enabled &&
    input.available &&
    !input.recordingActive &&
    input.text.trim().length > 0
  );
}

export function questionPromptForReading(
  round: Pick<RoundDetail, "currentPrompt" | "status"> | null
): RoundDetail["currentPrompt"] {
  if (
    round?.currentPrompt === null ||
    round?.currentPrompt === undefined ||
    round.currentPrompt.status !== "awaiting" ||
    round.status === "generating" ||
    round.status === "needs_retry" ||
    round.status === "ended"
  ) {
    return null;
  }
  return round.currentPrompt;
}

export function roundGenerationNote(
  round: Pick<RoundDetail, "currentPrompt" | "plan">
): string {
  return round.plan === null && round.currentPrompt === null
    ? "正在准备开场问题…"
    : "正在准备下一问…";
}

export function roundVersionNoticeText(
  round: Pick<
    RoundDetail,
    "formalNumber" | "roundKind" | "versionNotice"
  >
): string | null {
  if (!round.versionNotice.updated) {
    return null;
  }
  const current = round.versionNotice.currentVersionNumber;
  const previous = round.versionNotice.previousVersionNumber;
  if (round.roundKind === "retest") {
    return `本轮使用简历 v${current}，父轮为 v${previous}。`;
  }
  return round.formalNumber === 1
    ? `本轮使用简历 v${current}，创建时为 v${previous}。`
    : `本轮使用简历 v${current}，上一轮为 v${previous}。`;
}

export function isSpeechSynthesisConfigured(settings: unknown): boolean {
  if (typeof settings !== "object" || settings === null) {
    return false;
  }
  const tts = (settings as { tts?: unknown }).tts;
  if (typeof tts !== "object" || tts === null) {
    return false;
  }
  const connections = (tts as { connections?: unknown }).connections;
  return (
    Array.isArray(connections) &&
    connections.some(
      (connection) =>
        typeof connection === "object" &&
        connection !== null &&
        (connection as { enabled?: unknown }).enabled === true
    )
  );
}

export function speechSynthesisCacheKey(settings: unknown): string {
  if (typeof settings !== "object" || settings === null) {
    return "";
  }
  const tts = (settings as { tts?: unknown }).tts;
  if (typeof tts !== "object" || tts === null) {
    return "";
  }
  const connections = (tts as { connections?: unknown }).connections;
  if (!Array.isArray(connections)) {
    return "";
  }
  return connections
    .filter(
      (connection): connection is Record<string, unknown> =>
        typeof connection === "object" &&
        connection !== null &&
        (connection as { enabled?: unknown }).enabled === true
    )
    .map(
      (connection) =>
        `${String(connection.id ?? "")}:` +
        `${String(connection.kind ?? "")}:` +
        `${String(connection.voice ?? "")}`
    )
    .join("|");
}

export class QuestionAudioController {
  readonly #cache = new Map<string, string>();
  readonly #createAudio: () => QuestionAudio;
  readonly #createObjectURL: (blob: Blob) => string;
  readonly #fetcher: AudioFetcher;
  readonly #onEnded?: () => void;
  readonly #requestId: () => string;
  readonly #revokeObjectURL: (url: string) => void;
  #abortController: AbortController | null = null;
  #audio: QuestionAudio | null = null;
  #generation = 0;

  constructor(options: QuestionAudioControllerOptions = {}) {
    this.#createAudio =
      options.createAudio ??
      (() =>
        new Audio() as unknown as QuestionAudio);
    this.#createObjectURL =
      options.createObjectURL ??
      ((blob) => URL.createObjectURL(blob));
    this.#fetcher =
      options.fetcher ??
      ((path, init) => fetch(path, init));
    this.#onEnded = options.onEnded;
    this.#requestId = options.requestId ?? (() => nextId("speech"));
    this.#revokeObjectURL =
      options.revokeObjectURL ??
      ((url) => URL.revokeObjectURL(url));
  }

  async play(
    input: QuestionAudioPlayInput
  ): Promise<"played" | "cancelled"> {
    this.stop();
    const generation = this.#generation;
    let objectUrl = this.#cache.get(input.cacheKey);
    if (objectUrl === undefined) {
      const controller = new AbortController();
      this.#abortController = controller;
      let response: Response;
      try {
        response = await this.#fetcher("/api/speech/synthesize", {
          body: JSON.stringify({ text: input.text }),
          headers: {
            "Content-Type": "application/json",
            "X-InterviewAll-Request-Id": this.#requestId()
          },
          method: "POST",
          signal: controller.signal
        });
      } catch (error) {
        if (generation !== this.#generation) {
          return "cancelled";
        }
        throw error;
      }
      if (generation !== this.#generation) {
        return "cancelled";
      }
      if (!response.ok) {
        throw await this.#readSynthesisError(response);
      }
      const blob = await response.blob();
      if (generation !== this.#generation) {
        return "cancelled";
      }
      if (blob.size === 0) {
        throw new Error("朗读服务没有返回音频。");
      }
      objectUrl = this.#createObjectURL(blob);
      if (generation !== this.#generation) {
        this.#revokeObjectURL(objectUrl);
        return "cancelled";
      }
      this.#cache.set(input.cacheKey, objectUrl);
      this.#abortController = null;
    }
    if (generation !== this.#generation) {
      return "cancelled";
    }
    const audio = this.#createAudio();
    this.#audio = audio;
    audio.onended = () => {
      if (this.#audio === audio) {
        this.#audio = null;
        this.#onEnded?.();
      }
    };
    audio.src = objectUrl;
    try {
      await audio.play();
    } catch (error) {
      if (generation !== this.#generation) {
        return "cancelled";
      }
      throw error;
    }
    return generation === this.#generation ? "played" : "cancelled";
  }

  stop(): void {
    this.#generation += 1;
    this.#abortController?.abort();
    this.#abortController = null;
    if (this.#audio) {
      this.#audio.pause();
      this.#audio.removeAttribute("src");
      this.#audio.load?.();
      this.#audio = null;
    }
  }

  dispose(): void {
    this.stop();
    for (const objectUrl of this.#cache.values()) {
      this.#revokeObjectURL(objectUrl);
    }
    this.#cache.clear();
  }

  async #readSynthesisError(response: Response): Promise<Error> {
    try {
      const payload = (await response.json()) as {
        error?: { code?: unknown; message?: unknown };
      };
      if (typeof payload.error?.message === "string") {
        return new WorkspaceApiError(
          response.status,
          typeof payload.error.code === "string"
            ? payload.error.code
            : "SPEECH_SYNTHESIS_FAILED",
          payload.error.message
        );
      }
    } catch {
      // Use the generic message when the server did not return JSON.
    }
    return new WorkspaceApiError(
      response.status,
      "SPEECH_SYNTHESIS_FAILED",
      `题目朗读暂不可用（${response.status}）。`
    );
  }
}

interface RoundAnswerActionsProps {
  canSubmit: boolean;
  canSkip: boolean;
  endDisabled: boolean;
  onEnd: () => void;
  onSkip: () => void;
  onSubmit?: () => void;
  skipDisabled: boolean;
  submitting: boolean;
}

interface QuestionReadingControlsProps {
  autoReadEnabled: boolean;
  canRespond: boolean;
  onChangeAutoRead: (enabled: boolean) => void;
  onReplay: () => void;
  onStop: () => void;
  readingError: string;
  readingState: "idle" | "loading" | "playing";
  recordingActive: boolean;
  speechAvailable: boolean;
}

export function QuestionReadingControls({
  autoReadEnabled,
  canRespond,
  onChangeAutoRead,
  onReplay,
  onStop,
  readingError,
  readingState,
  recordingActive,
  speechAvailable
}: QuestionReadingControlsProps) {
  return (
    <div className="question-reading">
      <div className="question-reading__controls">
        <button
          className="button button--quiet"
          type="button"
          onClick={onStop}
          disabled={readingState === "idle"}
        >
          <Square aria-hidden="true" size={12} />
          <span>停止</span>
        </button>
        <button
          className="button button--quiet"
          type="button"
          onClick={onReplay}
          disabled={
            !speechAvailable ||
            recordingActive ||
            !canRespond ||
            readingState === "loading"
          }
        >
          <Volume2 aria-hidden="true" size={15} />
          <span>{readingState === "idle" ? "朗读题目" : "重播题目"}</span>
        </button>
        <label className="question-auto-read">
          <input
            type="checkbox"
            checked={autoReadEnabled}
            onChange={(event) => onChangeAutoRead(event.target.checked)}
          />
          自动朗读新题目
        </label>
        {recordingActive ? (
          <span className="question-reading__status">
            录音期间暂停题目朗读
          </span>
        ) : !speechAvailable ? (
          <span className="question-reading__status">
            请先在语音设置中启用朗读连接
          </span>
        ) : null}
      </div>
      {readingState === "loading" ? (
        <span className="question-reading__status" role="status">
          正在合成音频…
        </span>
      ) : readingState === "playing" ? (
        <span className="question-reading__status" role="status">
          正在朗读
        </span>
      ) : null}
      {readingError ? (
        <p className="question-reading__error" role="alert">
          {readingError} 可以继续阅读文字并作答。
        </p>
      ) : null}
    </div>
  );
}

export function RoundAnswerActions({
  canSubmit,
  canSkip,
  endDisabled,
  onEnd,
  onSkip,
  onSubmit,
  skipDisabled,
  submitting
}: RoundAnswerActionsProps) {
  const [pendingAction, setPendingAction] = useState<
    "skip" | "finish" | null
  >(null);
  const confirming = useRef(false);
  const confirmButton = useRef<HTMLButtonElement | null>(null);
  const focusBeforeConfirmation = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (pendingAction !== null) {
      confirmButton.current?.focus();
    }
  }, [pendingAction]);

  function rememberFocus(): void {
    const active = document.activeElement;
    if (active instanceof HTMLElement) {
      focusBeforeConfirmation.current = active;
    }
  }

  function openConfirmation(
    action: "skip" | "finish",
    trigger: HTMLButtonElement
  ): void {
    confirming.current = false;
    focusBeforeConfirmation.current ??= trigger;
    setPendingAction(action);
  }

  function cancelConfirmation(): void {
    const target = focusBeforeConfirmation.current;
    setPendingAction(null);
    window.requestAnimationFrame(() => {
      if (
        target?.isConnected &&
        !(target as HTMLButtonElement).disabled
      ) {
        target.focus();
      }
    });
  }

  function confirmPendingAction(): void {
    if (pendingAction === null || confirming.current) {
      return;
    }
    confirming.current = true;
    const action = pendingAction;
    setPendingAction(null);
    if (action === "skip") {
      onSkip();
    } else {
      onEnd();
    }
  }

  const confirmationLabel =
    pendingAction === "skip"
      ? "跳过本题确认"
      : pendingAction === "finish"
        ? "结束本轮确认"
        : "";

  return (
    <div className="answer-action-bar">
      <div className="answer-action-bar__navigation">
        {canSkip ? (
          <button
            className="button button--quiet"
            type="button"
            aria-haspopup="dialog"
            aria-expanded={pendingAction === "skip"}
            onPointerDown={rememberFocus}
            onClick={(event) =>
              openConfirmation("skip", event.currentTarget)
            }
            disabled={skipDisabled}
          >
            <SkipForward aria-hidden="true" size={15} />
            <span>{skipDisabled ? "正在跳过…" : "跳过本题"}</span>
          </button>
        ) : null}
        <button
          className="text-button text-button--danger"
          type="button"
          aria-haspopup="dialog"
          aria-expanded={pendingAction === "finish"}
          onPointerDown={rememberFocus}
          onClick={(event) =>
            openConfirmation("finish", event.currentTarget)
          }
          disabled={endDisabled}
        >
          结束本轮
        </button>
      </div>
      {onSubmit ? (
        <div className="answer-action-bar__submit">
          <span className="answer-action-bar__shortcut">Ctrl+Enter 提交</span>
          <button
            className="button button--primary"
            type="button"
            onClick={onSubmit}
            disabled={!canSubmit || submitting}
          >
            <span>{submitting ? "正在提交…" : "提交回答"}</span>
            <ArrowUp aria-hidden="true" size={16} />
          </button>
        </div>
      ) : null}
      {pendingAction !== null ? (
        <div
          className="answer-action-confirmation"
          role="group"
          aria-label={confirmationLabel}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              cancelConfirmation();
            }
          }}
        >
          <p>
            {pendingAction === "skip"
              ? "跳过本题后不能补答，当前草稿和本轮计时会保留。"
              : "结束后将生成本轮复盘，当前草稿会留在本页。"}
          </p>
          <div className="answer-action-confirmation__buttons">
            <button
              className="button button--quiet"
              type="button"
              onClick={cancelConfirmation}
            >
              {pendingAction === "skip" ? "取消跳过本题" : "取消结束本轮"}
            </button>
            <button
              className="button button--danger"
              type="button"
              ref={confirmButton}
              onClick={confirmPendingAction}
            >
              {pendingAction === "skip" ? "确认跳过本题" : "确认结束本轮"}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function formatElapsed(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1_000));
  return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(
    seconds % 60
  ).padStart(2, "0")}`;
}

interface CommittedAnswerItem {
  answer: RoundDetail["answers"][number];
  label: string;
  prompt: RoundDetail["prompts"][number];
}

export function committedAnswerItems(
  round: Pick<RoundDetail, "answers" | "prompts">
): CommittedAnswerItem[] {
  const answersByPrompt = new Map(
    round.answers.map((answer) => [answer.promptId, answer])
  );
  let questionNumber = 0;
  let followUpNumber = 0;
  const items: CommittedAnswerItem[] = [];

  for (const prompt of [...round.prompts].sort(
    (left, right) => left.ordinal - right.ordinal
  )) {
    const answer = answersByPrompt.get(prompt.id);
    if (!answer) {
      continue;
    }
    let label: string;
    if (prompt.kind === "intro") {
      label = "自我介绍";
    } else if (prompt.kind === "follow_up") {
      followUpNumber += 1;
      label = `追问 ${followUpNumber}`;
    } else {
      questionNumber += 1;
      label = `主问题 ${questionNumber}`;
    }
    items.push({ answer, label, prompt });
  }

  return items;
}

interface CommittedAnswerTabsProps {
  answers: RoundDetail["answers"];
  prompts: RoundDetail["prompts"];
}

export const CommittedAnswerTabs = memo(function CommittedAnswerTabs({
  answers,
  prompts
}: CommittedAnswerTabsProps) {
  const items = useMemo(
    () => committedAnswerItems({ answers, prompts }),
    [answers, prompts]
  );
  const [activeAnswerId, setActiveAnswerId] = useState(
    () => items.at(-1)?.answer.id ?? ""
  );
  const previousAnswerCount = useRef(items.length);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    const previousCount = previousAnswerCount.current;
    previousAnswerCount.current = items.length;
    setActiveAnswerId((current) => {
      if (items.some((item) => item.answer.id === current)) {
        return items.length > previousCount
          ? (items.at(-1)?.answer.id ?? current)
          : current;
      }
      return items.at(-1)?.answer.id ?? "";
    });
  }, [items]);

  const activeIndex = Math.max(
    0,
    items.findIndex((item) => item.answer.id === activeAnswerId)
  );
  const activeItem = items[activeIndex];

  function selectTab(index: number): void {
    const item = items[index];
    if (!item) {
      return;
    }
    setActiveAnswerId(item.answer.id);
    tabRefs.current[index]?.focus();
  }

  function handleTabKeyDown(
    event: ReactKeyboardEvent<HTMLButtonElement>,
    index: number
  ): void {
    let nextIndex: number | null = null;
    if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + items.length) % items.length;
    } else if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % items.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = items.length - 1;
    }
    if (nextIndex === null) {
      return;
    }
    event.preventDefault();
    selectTab(nextIndex);
  }

  if (!activeItem) {
    return null;
  }

  const activeTabId = `committed-tab-${activeItem.answer.id}`;
  const activePanelId = "committed-answer-panel";
  const estimateText =
    activeItem.answer.inputMode === "text"
      ? speechEstimateText(activeItem.answer.text)
      : null;

  return (
    <section
      className="committed-answers"
      aria-labelledby="committed-answers-title"
    >
      <div className="committed-answers__heading">
        <div>
          <h3 id="committed-answers-title">已提交问答</h3>
        </div>
        <span>{items.length} 项</span>
      </div>
      <div
        className="committed-answers__tabs"
        role="tablist"
        aria-label="已提交问答"
      >
        {items.map((item, index) => {
          const selected = item.answer.id === activeItem.answer.id;
          return (
            <button
              className={
                selected
                  ? "committed-answers__tab committed-answers__tab--active"
                  : "committed-answers__tab"
              }
              data-index={String(index + 1).padStart(2, "0")}
              type="button"
              role="tab"
              aria-controls={activePanelId}
              aria-selected={selected}
              id={`committed-tab-${item.answer.id}`}
              key={item.answer.id}
              onClick={() => selectTab(index)}
              onKeyDown={(event) => handleTabKeyDown(event, index)}
              ref={(element) => {
                tabRefs.current[index] = element;
              }}
              tabIndex={selected ? 0 : -1}
            >
              <span>{item.label}</span>
              <ChevronDown
                aria-hidden="true"
                className="committed-answers__chevron"
                size={16}
              />
            </button>
          );
        })}
      </div>
      <div
        className="committed-answers__panel"
        id={activePanelId}
        role="tabpanel"
        aria-labelledby={activeTabId}
        tabIndex={0}
      >
        <div className="committed-answers__meta">
          <span>问题</span>
          <span>
            实际用时 {formatElapsed(activeItem.answer.elapsedMs)}
            {estimateText ? ` · ${estimateText}` : null}
          </span>
        </div>
        <p className="committed-answers__question">
          {activeItem.prompt.text}
        </p>
        <p className="committed-answers__answer-label">回答</p>
        <p className="committed-answers__answer">{activeItem.answer.text}</p>
      </div>
    </section>
  );
});

function nextId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

function isPollingGeneration(round: RoundDetail): boolean {
  return (
    round.status === "generating" && round.generation.status === "in_flight"
  );
}

export function isRoundReminderDue(
  timing: RoundTiming,
  displayedElapsedMs: number
): boolean {
  if (timing.startedAt === null || timing.reminderAt === null) {
    return false;
  }
  const targetElapsedMs =
    timing.reminderAt - timing.startedAt - timing.pausedMs;
  return displayedElapsedMs >= targetElapsedMs;
}

function OvertimeDialog({ intro, busy, error, onChoose, onStop }: {
  intro: boolean;
  busy: boolean;
  error: string;
  onChoose: (choice: "all" | "current") => void;
  onStop: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return (
    <dialog ref={dialog} className="overtime-dialog" aria-labelledby="overtime-title"
      onCancel={event => { event.preventDefault(); setConfirm(false); }}>
      <h2 id="overtime-title">{confirm ? "确认强制中断本轮？" : "已面试 60 分钟，接下来怎么安排？"}</h2>
      <p>{confirm ? "当前未提交的内容将丢失，已提交的回答会保留。" : "暂停时间已扣除。复盘只统计已回答的大题，跳过的题目保留补习建议。"}</p>
      {error && <p role="alert">{error}</p>}
      {confirm ? (
        <div className="overtime-confirm">
          <button type="button" disabled={busy} onClick={() => setConfirm(false)}>返回选择</button>
          <button type="button" disabled={busy} className="overtime-stop" onClick={onStop}>确认强制中断</button>
        </div>
      ) : (
        <>
          <button type="button" disabled={busy} onClick={() => onChoose("all")}>
            继续答完所有题目<small>继续当前进度，完成第 6 道大题及其追问后结束。</small>
          </button>
          <button type="button" disabled={busy} onClick={() => onChoose("current")}>
            答完当前题<small>{intro ? "提交自我介绍后结束，不再出题。" : "保留当前大题的追问，答完后不再出新题。"}</small>
          </button>
          <button type="button" disabled={busy} className="overtime-stop" onClick={() => setConfirm(true)}>
            强制中断<small>立即结束，未提交的内容不会计入复盘。</small>
          </button>
        </>
      )}
    </dialog>
  );
}

export function RoundScreen(props: RoundScreenProps) {
  return <RoundSession key={props.roundId} {...props} />;
}

function RoundSession({
  roundId,
  focusTopicId,
  openActions,
  onDeleted,
  onOpenRound,
  onStartNextRound,
  onBack,
  onOpenSettings,
  onReviewChange
}: RoundScreenProps) {
  const [round, setRound] = useState<RoundDetail | null>(null);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [busyAction, setBusyAction] = useState("");
  const [answer, setAnswer] = useState("");
  const [answerMode, setAnswerMode] = useState<"text" | "voice">("text");
  const [settings, setSettings] = useState<ProviderSettings | null>(null);
  const [switchRoute, setSwitchRoute] = useState<Route | null>(null);
  const [clock, setClock] = useState(Date.now());
  const [showError, setShowError] = useState("");
  const [showRetryKey, setShowRetryKey] = useState(0);
  const [autoReadEnabled, setAutoReadEnabled] = useState(() =>
    readAutoReadPreference()
  );
  const [speechAvailable, setSpeechAvailable] = useState(false);
  const [speechProfileKey, setSpeechProfileKey] = useState("");
  const [recordingActive, setRecordingActive] = useState(false);
  const [readingState, setReadingState] = useState<
    "idle" | "loading" | "playing"
  >("idle");
  const [readingError, setReadingError] = useState("");
  const [deleteConfirmationOpen, setDeleteConfirmationOpen] =
    useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [deletingRound, setDeletingRound] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const actionInFlight = useRef(false);
  const deleteInFlight = useRef(false);
  const deleteRequestId = useRef<string | null>(null);
  const deleteConfirmButton = useRef<HTMLButtonElement | null>(null);
  const deleteTrigger = useRef<HTMLButtonElement | null>(null);
  const roundTransition = useRef(0);
  const requestIds = useRef(new Map<string, string>());
  const anchor = useRef({ elapsedMs: 0, at: Date.now() });
  const autoReadPromptId = useRef<string | null>(null);
  const questionAudio = useRef<QuestionAudioController | null>(null);
  const readingRequest = useRef(0);
  if (questionAudio.current === null) {
    questionAudio.current = new QuestionAudioController({
      onEnded: () => setReadingState("idle")
    });
  }

  useEffect(() => {
    onReviewChange?.(round?.status === "ended");
  }, [onReviewChange, round?.status]);

  useEffect(() => {
    if (deleteConfirmationOpen) {
      deleteConfirmButton.current?.focus();
    }
  }, [deleteConfirmationOpen, deletingRound]);

  function stableRequestId(key: string, prefix: string): string {
    const existing = requestIds.current.get(key);
    if (existing) {
      return existing;
    }
    const created = nextId(prefix);
    requestIds.current.set(key, created);
    return created;
  }

  function applyRound(detail: RoundDetail): void {
    setRound(detail);
    anchor.current = {
      at: Date.now(),
      elapsedMs: detail.timing.roundElapsedMs
    };
    setClock(Date.now());
  }

  useEffect(() => {
    const controller = new AbortController();
    void readRound(roundId)
      .then((detail) => {
        if (!controller.signal.aborted) {
          applyRound(detail);
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setLoadError(
            error instanceof Error ? error.message : "无法读取本轮面试。"
          );
        }
      });
    void readSettings()
      .then((value) => {
        if (!controller.signal.aborted) {
          setSettings(value);
          setSwitchRoute(value.defaultRoute);
        }
      })
      .catch(() => undefined);
    return () => {
      controller.abort();
      roundTransition.current += 1;
    };
  }, [roundId]);

  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/speech/settings", { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error("无法读取朗读设置。");
        }
        return (await response.json()) as unknown;
      })
      .then((speechSettings) => {
        if (!controller.signal.aborted) {
          setSpeechAvailable(
            isSpeechSynthesisConfigured(speechSettings)
          );
          setSpeechProfileKey(
            speechSynthesisCacheKey(speechSettings)
          );
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setSpeechAvailable(false);
        }
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (round === null || round.status === "ended") {
      return;
    }
    const timer = window.setInterval(() => setClock(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [round?.status]);

  const promptToShow =
    round?.currentPrompt?.status === "awaiting" &&
    round.currentPrompt.shownAt === null &&
    (round.status === "awaiting_intro" ||
      round.status === "awaiting_answer" || round.status === "paused")
      ? round.currentPrompt.id
      : null;

  useEffect(() => {
    if (promptToShow === null || busyAction !== "") {
      return;
    }
    const requestTransition = roundTransition.current;
    let active = true;
    setShowError("");
    void showPrompt(roundId, promptToShow)
      .then((detail) => {
        if (active && requestTransition === roundTransition.current) {
          applyRound(detail);
        }
      })
      .catch((error: unknown) => {
        if (active && requestTransition === roundTransition.current) {
          setShowError(
            error instanceof Error ? error.message : "无法记录题目展示时间。"
          );
        }
      });
    return () => {
      active = false;
    };
  }, [roundId, promptToShow, busyAction, showRetryKey]);

  useEffect(() => {
    setAnswer("");
    setAnswerMode("text");
    setShowError("");
  }, [round?.currentPrompt?.id]);

  useEffect(
    () => () => {
      questionAudio.current?.dispose();
    },
    []
  );

  const promptForReading = questionPromptForReading(round);
  const isOpeningGeneration =
    round?.status === "generating" &&
    round.plan === null &&
    round.currentPrompt === null;
  const readingPaused =
    round?.status === "paused" || round?.timing.pausedAt !== null;

  useEffect(() => {
    setRecordingActive(false);
    stopQuestionReading();
  }, [promptForReading?.id]);

  useEffect(() => {
    if (recordingActive) {
      stopQuestionReading();
    }
  }, [recordingActive]);

  useEffect(() => {
    if (!autoReadEnabled) {
      autoReadPromptId.current = null;
      return;
    }
    if (
      promptForReading === null ||
      readingPaused ||
      autoReadPromptId.current === promptForReading.id ||
      !shouldAutoReadPrompt({
        available: speechAvailable,
        enabled: autoReadEnabled,
        recordingActive,
        text: promptForReading.text
      })
    ) {
      return;
    }
    autoReadPromptId.current = promptForReading.id;
    void playQuestion(promptForReading.text, promptForReading.id);
  }, [
    autoReadEnabled,
    promptForReading?.id,
    readingPaused,
    recordingActive,
    speechAvailable
  ]);

  const pollingGeneration = round !== null && isPollingGeneration(round);
  useEffect(() => {
    if (!pollingGeneration || busyAction !== "") {
      return;
    }
    const requestTransition = roundTransition.current;
    let active = true;
    let nextRead = 0;
    let lastApplied = 0;
    const timer = window.setInterval(() => {
      const read = ++nextRead;
      void readRound(roundId)
        .then((detail) => {
          if (
            !active ||
            requestTransition !== roundTransition.current ||
            read <= lastApplied
          ) {
            return;
          }
          lastApplied = read;
          if (!isPollingGeneration(detail)) {
            // A poll that leaves generation supersedes all outstanding reads.
            active = false;
            window.clearInterval(timer);
          }
          applyRound(detail);
        })
        .catch(() => undefined);
    }, 1_500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [roundId, pollingGeneration, busyAction]);

  const routeChoices = useMemo(
    () =>
      settings?.connections.flatMap((connection) =>
        connection.models.map((model) => ({
          connection,
          model
        }))
      ) ?? [],
    [settings]
  );

  async function runAction(
    key: string,
    label: string,
    operation: () => Promise<RoundDetail>
  ): Promise<boolean> {
    if (round === null || busyAction !== "" || actionInFlight.current) {
      return false;
    }
    actionInFlight.current = true;
    const transition = ++roundTransition.current;
    setBusyAction(key);
    setActionError("");
    let mutationError: string | undefined;
    let uncertainAnswerDelivery = false;
    try {
      try {
        await operation();
      } catch (error) {
        mutationError = error instanceof Error ? error.message : `${label}失败。`;
        uncertainAnswerDelivery =
          key.startsWith("answer:") && !(error instanceof WorkspaceApiError);
      }
      if (transition !== roundTransition.current) {
        return false;
      }
      if (mutationError !== undefined) {
        setActionError(mutationError);
      }
      if (uncertainAnswerDelivery) {
        return false;
      }
      const detail = await readRound(round.id);
      if (transition !== roundTransition.current) {
        return false;
      }
      applyRound(detail);
      if (mutationError !== undefined) {
        return false;
      }
      requestIds.current.delete(key);
      return true;
    } catch (error) {
      if (transition === roundTransition.current && mutationError === undefined) {
        setActionError(
          error instanceof Error ? error.message : `${label}失败。`
        );
      }
      return false;
    } finally {
      actionInFlight.current = false;
      if (transition === roundTransition.current) {
        setBusyAction("");
      }
    }
  }

  async function submitAnswer(): Promise<void> {
    if (!round?.currentPrompt || !answer.trim()) {
      return;
    }
    const promptId = round.currentPrompt.id;
    const text = answer.trim();
    const submitted = await runAction(
      `answer:${promptId}:${text}`,
      "提交回答",
      () =>
        answerPrompt(round.id, promptId, {
          input: { mode: "text" },
          requestId: stableRequestId(
            `answer:${promptId}:${text}`,
            "answer"
          ),
          text
        })
    );
    if (submitted) {
      setAnswer("");
    }
  }

  function stopQuestionReading(): void {
    readingRequest.current += 1;
    questionAudio.current?.stop();
    setReadingState("idle");
  }

  async function playQuestion(
    text: string,
    promptId: string
  ): Promise<void> {
    if (!text.trim() || !speechAvailable || recordingActive) {
      return;
    }
    const request = ++readingRequest.current;
    setReadingError("");
    setReadingState("loading");
    try {
      const result = await questionAudio.current?.play({
        cacheKey: `${promptId}:${speechProfileKey}`,
        text
      });
      if (readingRequest.current !== request) {
        return;
      }
      if (result === "played") {
        setSpeechAvailable(true);
        setReadingState("playing");
      } else if (result === "cancelled") {
        setReadingState("idle");
      }
    } catch (error) {
      if (readingRequest.current !== request) {
        return;
      }
      setSpeechAvailable(false);
      setReadingState("idle");
      setReadingError(
        error instanceof Error
          ? error.message
          : "题目朗读暂不可用，可以继续阅读文字并作答。"
      );
    }
  }

  function changeAutoRead(enabled: boolean): void {
    writeAutoReadPreference(window.localStorage, enabled);
    setAutoReadEnabled(enabled);
    autoReadPromptId.current = null;
    if (!enabled) {
      stopQuestionReading();
    }
  }

  function finishRound(): void {
    if (round === null) {
      return;
    }
    void runAction("finish", "结束本轮", () =>
      controlRound(round.id, "finish", {
        requestId: stableRequestId("finish", "finish-round")
      })
    );
  }

  function openDeleteConfirmation(
    trigger: HTMLButtonElement
  ): void {
    deleteTrigger.current = trigger;
    if (deleteError) {
      setDeleteError("");
    }
    deleteInFlight.current = false;
    deleteRequestId.current ??= nextId("delete-round");
    setDeleteConfirmationOpen(true);
  }

  function cancelDeleteConfirmation(): void {
    const trigger = deleteTrigger.current;
    setDeleteConfirmationOpen(false);
    setDeleteError("");
    window.requestAnimationFrame(() => {
      if (trigger?.isConnected) {
        trigger.focus();
      }
    });
  }

  async function confirmDeleteRound(): Promise<void> {
    if (
      round === null ||
      deletingRound ||
      deleteInFlight.current
    ) {
      return;
    }
    deleteInFlight.current = true;
    setDeletingRound(true);
    setDeleteError("");
    try {
      await deleteRound(
        round.id,
        {
          requestId:
            deleteRequestId.current ?? nextId("delete-round")
        }
      );
      onDeleted(round.parentRoundId);
    } catch (error) {
      setDeleteError(
        `删除本轮失败：` +
          (error instanceof Error
            ? error.message
            : "未知错误") +
          "。当前轮次和记录未改变，请稍后重试。"
      );
    } finally {
      deleteInFlight.current = false;
      setDeletingRound(false);
    }
  }

  if (round === null) {
    return (
      <section className="round-page">
        {loadError ? (
          <p className="notice notice--error" role="alert">{loadError}</p>
        ) : (
          <p className="loading-note" role="status">正在读取本轮面试…</p>
        )}
        <button className="button button--quiet" type="button" onClick={onBack}>
          返回面试列表
        </button>
      </section>
    );
  }

  const paused = round.status === "paused" || round.timing.pausedAt !== null;
  const elapsed = paused
    ? round.timing.roundElapsedMs
    : round.status === "ended"
      ? round.timing.roundElapsedMs
      : round.timing.roundElapsedMs + (clock - anchor.current.at);
  const reminderDue = isRoundReminderDue(round.timing, elapsed);
  const currentPrompt = round.currentPrompt;
  const isIntro =
    currentPrompt?.kind === "intro" || isOpeningGeneration;
  const canRespond =
    currentPrompt !== null &&
    currentPrompt.status === "awaiting" &&
    !paused &&
    round.status !== "generating" &&
    round.status !== "needs_retry" &&
    round.status !== "ended";
  const canRecord = canRespond && currentPrompt.shownAt !== null;
  const recorderTransition = roundTransition.current;
  const topics = round.plan?.topics ?? [];
  const currentTopicId = currentPrompt?.topicId ?? null;
  const activeTopicIndex =
    currentTopicId
      ? topics.findIndex((topic) => topic.id === currentTopicId)
      : -1;
  const activeTopicTitle =
    activeTopicIndex >= 0 ? topics[activeTopicIndex]?.title ?? null : null;
  const currentPosition =
    activeTopicIndex >= 0
      ? activeTopicIndex + 1
      : topics.length > 0
        ? Math.min(topics.length, Math.max(1, round.answers.length + 1))
        : null;
  const kindLabel = isIntro
    ? "自我介绍"
    : currentPrompt?.kind === "follow_up"
      ? `追问 ${currentPrompt.ordinal - 1}`
      : "主问题";
  const showTopicLabel =
    activeTopicTitle !== null && activeTopicTitle !== kindLabel;
  const currentHistoryLabel =
    activeTopicTitle !== null && activeTopicTitle !== kindLabel
      ? activeTopicTitle
      : isIntro
        ? "开场"
        : "当前题目";
  const roundTag =
    round.roundKind === "retest"
      ? `第 ${round.formalNumber} 轮重练`
      : `第 ${round.formalNumber} 轮`;

  const deleteConfirmationPanel = deleteConfirmationOpen ? (
    <section
      className="destructive-confirmation"
      role="group"
      aria-label="删除本轮确认"
    >
      <div>
        <strong>
          {round.roundKind === "retest"
            ? "删除本次重练？"
            : `删除第 ${round.formalNumber} 轮？`}
        </strong>
        <p>
          正式轮会同时删除它的重练；重练只删除自己，正式轮会保留。已经保存的简历版本会保留，此操作不能撤销。
        </p>
        {deleteError ? (
          <p className="destructive-confirmation__error" role="alert">
            {deleteError}
          </p>
        ) : null}
      </div>
      <div className="destructive-confirmation__actions">
        <button
          className="button button--quiet"
          type="button"
          onClick={cancelDeleteConfirmation}
          disabled={deletingRound}
        >
          取消删除本轮
        </button>
        <button
          className="button button--danger"
          type="button"
          ref={deleteConfirmButton}
          onClick={() => void confirmDeleteRound()}
          disabled={deletingRound}
        >
          {deletingRound ? "正在删除…" : "确认删除本轮"}
        </button>
      </div>
    </section>
  ) : null;

  const versionNotice = roundVersionNoticeText(round) !== null ? (
    <p className="round-version-note" role="status">
      {roundVersionNoticeText(round)}
    </p>
  ) : null;

  const actionErrorNotice = actionError ? (
    <p className="notice notice--error" role="alert">{actionError}</p>
  ) : null;

  if (round.status === "ended") {
    return (
      <section
        className="round-page round-page--report"
        aria-labelledby="round-report-shell-title"
      >
        <header className="round-report-header">
          <div className="round-report-header__title">
            <button
              className="round-back"
              type="button"
              aria-label="返回"
              title="返回"
              onClick={onBack}
            >
              <ArrowLeft aria-hidden="true" size={18} />
              <span className="round-icon-label">返回</span>
            </button>
            <h1 id="round-report-shell-title">复盘报告</h1>
          </div>
          <button
            className="text-button text-button--danger round-delete"
            type="button"
            aria-label="删除本轮"
            title="删除本轮"
            aria-expanded={deleteConfirmationOpen}
            onClick={(event) =>
              openDeleteConfirmation(event.currentTarget)
            }
          >
            <Trash2 aria-hidden="true" size={16} />
            <span className="round-icon-label">删除本轮</span>
          </button>
        </header>
        {deleteConfirmationPanel}
        {versionNotice}
        {actionErrorNotice}
        <ReportPanel
          focusTopicId={focusTopicId}
          openActions={openActions}
          round={round}
          onOpenRound={onOpenRound}
          onOpenSettings={onOpenSettings}
          onStartNextRound={onStartNextRound}
        />
      </section>
    );
  }

  return (
    <section
      className="round-page round-page--session"
      aria-labelledby="round-title"
    >
      <header className="round-header">
        <div className="round-header__title">
          <button
            className="round-back"
            type="button"
            aria-label="返回"
            title="返回"
            onClick={onBack}
          >
            <ArrowLeft aria-hidden="true" size={18} />
            <span className="round-icon-label">返回</span>
          </button>
          <h2 id="round-title">
            {activeTopicTitle ?? "面试进行中"}
          </h2>
          <span className="tag round-round-tag">{roundTag} · {round.resumeVersion.versionNumber} 版简历</span>
        </div>
        <div className="round-controls">
          <span className="round-timer">
            <Clock3 aria-hidden="true" size={17} />
            <time
              className="round-clock"
              dateTime={`PT${Math.floor(elapsed / 1_000)}S`}
            >
              {formatElapsed(elapsed)}
            </time>
          </span>
          <button
            className="button button--quiet round-pause"
            type="button"
            aria-label={paused ? "继续计时" : "暂停计时"}
            onClick={() =>
              void runAction(
                paused ? "resume" : "pause",
                paused ? "继续计时" : "暂停计时",
                () =>
                  controlRound(
                    round.id,
                    paused ? "resume" : "pause",
                    {
                      requestId: stableRequestId(
                        paused ? "resume" : "pause",
                        paused ? "resume-round" : "pause-round"
                      )
                    }
                  )
              )
            }
            disabled={busyAction !== ""}
          >
            {paused ? (
              <Play aria-hidden="true" size={15} />
            ) : (
              <Pause aria-hidden="true" size={15} />
            )}
            <span>
              {busyAction === "pause" || busyAction === "resume"
                ? "处理中…"
                : paused
                  ? "继续计时"
                  : "暂停计时"}
            </span>
          </button>
          <button
            className="text-button text-button--danger round-delete"
            type="button"
            aria-label="删除本轮"
            title="删除本轮"
            aria-expanded={deleteConfirmationOpen}
            onClick={(event) =>
              openDeleteConfirmation(event.currentTarget)
            }
          >
            <Trash2 aria-hidden="true" size={16} />
            <span className="round-icon-label">删除本轮</span>
          </button>
        </div>
      </header>

      {deleteConfirmationPanel}
      {versionNotice}
      {reminderDue && round.roundKind === "formal" && !paused && (
        round.overtimeChoice ? (
          <p className="round-reminder" role="status">
            {round.overtimeChoice === "current" ? "答完当前题后结束本轮。" : "继续作答，完成第 6 道大题后结束本轮。"}
          </p>
        ) : recordingActive ? (
          <p className="round-reminder" role="status">已满 60 分钟，停止录音后可选择如何结束本轮。</p>
        ) : canRespond && currentPrompt && currentPrompt.shownAt !== null && (!busyAction || busyAction.startsWith("overtime:") || busyAction === "finish") ? (
          <OvertimeDialog
            key={currentPrompt.id}
            intro={isIntro}
            busy={!!busyAction}
            error={actionError}
            onStop={finishRound}
            onChoose={choice => {
              const key = `overtime:${currentPrompt.id}:${choice}`;
              void runAction(key, "保存收尾选择", () => chooseOvertime(round.id, {
                requestId: stableRequestId(key, "overtime"), promptId: currentPrompt.id, choice
              }));
            }}
          />
        ) : null
      )}
      {actionErrorNotice}
      {showError && currentPrompt?.shownAt === null ? (
        <section className="notice notice--error" role="alert">
          <p>{showError} 可以继续用文字回答，或重试记录展示时间。</p>
          <button
            className="button button--quiet"
            type="button"
            onClick={() => setShowRetryKey((current) => current + 1)}
            disabled={paused || busyAction !== ""}
          >
            重试记录题目展示
          </button>
        </section>
      ) : null}

      <div className="round-session">
        <section className="round-focus panel" aria-label="作答区">
          <div className="round-focus__intro">
            <div className="round-focus__progress">
              <div className="round-focus__status">
                <span
                  className={
                    paused
                      ? "round-live round-live--paused"
                      : "round-live"
                  }
                >
                  <i aria-hidden="true" />
                  {paused ? "已暂停" : round.status === "needs_retry" ? "等待重试" : "面试中"}
                </span>
                <span className="round-progress-label">
                  <span className="round-progress-label__copy">
                    {currentPosition !== null
                      ? `第 ${currentPosition} / ${topics.length} 题`
                      : "准备题目"}
                  </span>
                  <span
                    className="round-progress-label__index"
                    aria-hidden="true"
                  >
                    {currentPosition !== null
                      ? String(currentPosition).padStart(2, "0")
                      : "--"}
                  </span>
                  <span
                    className="round-progress-label__total"
                    aria-hidden="true"
                  >
                    /{" "}
                    {topics.length > 0
                      ? String(topics.length).padStart(2, "0")
                      : "--"}
                  </span>
                </span>
              </div>
              <div className="round-steps" aria-hidden="true">
                {topics.length > 0 ? (
                  topics.map((topic, index) => {
                    const done =
                      topic.status === "answered" ||
                      topic.status === "skipped" ||
                      topic.status === "unanswered" ||
                      (activeTopicIndex >= 0 && index < activeTopicIndex);
                    const current =
                      topic.id === currentPrompt?.topicId;
                    return (
                      <i
                        className={
                          done
                            ? "round-step round-step--done"
                            : current
                              ? "round-step round-step--current"
                              : "round-step"
                        }
                        key={topic.id}
                      />
                    );
                  })
                ) : (
                  <i className="round-step round-step--current" />
                )}
              </div>
              <button
                className="round-history-trigger round-history-trigger--stage"
                type="button"
                aria-label="历史问答"
                aria-expanded={historyOpen}
                aria-controls="round-history-body"
                onClick={() => setHistoryOpen((current) => !current)}
              >
                <History aria-hidden="true" size={16} />
                <span>历史问答</span>
              </button>
            </div>
            {round.status === "needs_retry" ? null : (
              <SoundWave className="round-stage-wave" />
            )}


            {round.status === "needs_retry" ? (
            <section className="retry-panel" aria-labelledby="retry-title">
              <div>
                <p className="section-kicker">生成未完成</p>
                <h3 id="retry-title">{round.roundKind === "formal" && !round.plan && !round.answers.length
                  ? "面试开场生成失败，尚未开始计时"
                  : "已提交的回答仍然保留"}</h3>
                <FailureHint error={round.generation.lastError} />
                <p>可以重试当前连接，或明确切换到其他模型后继续。</p>
              </div>
              <div className="retry-actions">
                <button
                  className="button button--primary"
                  type="button"
                  onClick={() =>
                    void runAction("advance", "重试生成", () =>
                      advanceRound(round.id)
                    )
                  }
                  disabled={busyAction !== ""}
                >
                  {busyAction === "advance" ? "正在重试…" : "重试生成"}
                </button>
                {routeChoices.length > 0 ? (
                  <>
                    <select
                      aria-label="切换模型"
                      value={
                        switchRoute
                          ? `${switchRoute.connectionId}\n${switchRoute.model}`
                          : ""
                      }
                      onChange={(event) => {
                        const [connectionId, model] =
                          event.target.value.split("\n");
                        if (connectionId && model) {
                          setSwitchRoute({ connectionId, model });
                        }
                      }}
                    >
                      {routeChoices.map((choice) => (
                        <option
                          value={`${choice.connection.id}\n${choice.model}`}
                          key={`${choice.connection.id}:${choice.model}`}
                        >
                          {choice.connection.name} · {choice.model}
                        </option>
                      ))}
                    </select>
                    <button
                      className="button button--quiet"
                      type="button"
                      disabled={switchRoute === null || busyAction !== ""}
                      onClick={() => {
                        if (switchRoute === null) {
                          return;
                        }
                        void runAction(
                          "switch-route",
                          "切换模型",
                          async () => {
                            const routeKey =
                              `switch-round-route:${switchRoute.connectionId}:` +
                              switchRoute.model;
                            await switchRoundRoute(round.id, {
                              requestId: stableRequestId(
                                routeKey,
                                "switch-route"
                              ),
                              route: switchRoute
                            });
                            const refreshed = await readRound(round.id);
                            return advanceRound(refreshed.id);
                          }
                        );
                      }}
                    >
                      {busyAction === "switch-route"
                        ? "正在切换…"
                        : "切换并继续"}
                    </button>
                  </>
                ) : null}
                <button
                  className="text-button"
                  type="button"
                  onClick={onOpenSettings}
                >
                  连接设置
                </button>
              </div>
            </section>
            ) : (
              <article className="prompt-panel">
                <div className="prompt-meta">
                  <div className="prompt-meta__context">
                    <span
                      className={
                        showTopicLabel
                          ? "prompt-kind-tag prompt-kind-tag--secondary"
                          : "prompt-kind-tag"
                      }
                    >
                      {kindLabel}
                    </span>
                    {showTopicLabel ? (
                      <span className="prompt-topic-label">
                        {activeTopicTitle}
                      </span>
                    ) : null}
                  </div>
                  <span className="prompt-model">{effectiveRoundRoute(round, settings?.roundOverride).model}</span>
                </div>
                {promptForReading !== null ? (
                  <QuestionReadingControls
                    autoReadEnabled={autoReadEnabled}
                    canRespond={canRespond && currentPrompt !== null}
                    onChangeAutoRead={changeAutoRead}
                    onReplay={() => {
                      void playQuestion(
                        promptForReading.text,
                        promptForReading.id
                      );
                    }}
                    onStop={stopQuestionReading}
                    readingError={readingError}
                    readingState={readingState}
                    recordingActive={recordingActive}
                    speechAvailable={speechAvailable}
                  />
                ) : null}
                {round.status === "generating" ? (
                  <p className="generation-note" role="status">
                    {roundGenerationNote(round)}
                  </p>
                ) : (
                  <h3 data-testid={isIntro ? undefined : "interview-question"}>
                    {currentPrompt?.text}
                  </h3>
                )}
                {currentPrompt?.answer ? (
                  <p className="submitted-answer">
                    {currentPrompt.answer.text}
                  </p>
                ) : null}
              </article>
            )}
          </div>

          {round.status === "needs_retry" ? null : (
            <div className="answer-panel">
                <div className="round-answer-editor">
                  <div className="round-answer-heading">
                    <span className="round-answer-heading__title">
                      <Feather aria-hidden="true" size={19} />
                      <span>我的回答</span>
                    </span>
                    {answerMode === "text" ? (
                      <span className="round-answer-heading__count">
                        {answer.length} 字
                      </span>
                    ) : null}
                  </div>
                  {answerMode === "text" ? (
                    <label className="field round-answer-field">
                      <span className="round-answer-label">回答</span>
                      <textarea
                        aria-label="回答"
                        value={answer}
                        onChange={(event) => setAnswer(event.target.value)}
                        onKeyDown={(
                          event: ReactKeyboardEvent<HTMLTextAreaElement>
                        ) => {
                          if (
                            shouldSubmitAnswerOnKeyDown({
                              ctrlKey: event.ctrlKey,
                              isComposing: event.nativeEvent.isComposing,
                              key: event.key,
                              keyCode: event.nativeEvent.keyCode
                            })
                          ) {
                            event.preventDefault();
                            if (
                              canRespond &&
                              answer.trim() &&
                              busyAction === ""
                            ) {
                              void submitAnswer();
                            }
                          }
                        }}
                        placeholder="按真实经历作答，提交后原文会保留。"
                        disabled={!canRespond}
                        rows={8}
                      />
                    </label>
                  ) : currentPrompt ? (
                    <Recorder
                      key={currentPrompt.id}
                      roundId={round.id}
                      promptId={currentPrompt.id}
                      disabled={!canRecord || busyAction !== ""}
                      onAnswered={(detail) => {
                        if (
                          recorderTransition !== roundTransition.current
                        ) {
                          return false;
                        }
                        roundTransition.current += 1;
                        applyRound(detail);
                        return true;
                      }}
                      onSwitchToText={() => {
                        if (
                          recorderTransition === roundTransition.current
                        ) {
                          setAnswerMode("text");
                        }
                      }}
                      onRecordingActiveChange={setRecordingActive}
                      onRecordingStart={() => {
                        setRecordingActive(true);
                        stopQuestionReading();
                      }}
                      onOpenSettings={onOpenSettings}
                    />
                  ) : null}
                  <div className="round-answer-editor__footer">
                    <div
                      className="answer-mode-switch"
                      role="group"
                      aria-label="输入方式"
                    >
                      <button
                        className={
                          answerMode === "text"
                            ? "answer-mode answer-mode--active"
                            : "answer-mode"
                        }
                        type="button"
                        aria-pressed={answerMode === "text"}
                        onClick={() => setAnswerMode("text")}
                      >
                        文字回答
                      </button>
                      <button
                        className={
                          answerMode === "voice"
                            ? "answer-mode answer-mode--active"
                            : "answer-mode"
                        }
                        type="button"
                        aria-pressed={answerMode === "voice"}
                        onClick={() => setAnswerMode("voice")}
                        disabled={!canRecord}
                      >
                        <Mic
                          aria-hidden="true"
                          className="answer-mode__icon"
                          size={17}
                        />
                        语音回答
                      </button>
                    </div>
                    {answerMode === "text" ? (
                      <span className="round-answer-count">
                        {answer.length} 字
                      </span>
                    ) : null}
                  </div>
                </div>
                <RoundAnswerActions
                  key={"actions-" + (currentPrompt?.id ?? round.id)}
                  canSubmit={
                    answerMode === "text" &&
                    canRespond &&
                    answer.trim().length > 0
                  }
                  canSkip={currentPrompt !== null && !isIntro}
                  endDisabled={busyAction !== ""}
                  onEnd={finishRound}
                  onSkip={() => {
                    if (currentPrompt) {
                      void runAction("skip", "跳过本题", () =>
                        skipPrompt(round.id, currentPrompt.id, {
                          requestId: stableRequestId("skip", "skip-prompt")
                        })
                      );
                    }
                  }}
                  onSubmit={
                    answerMode === "text"
                      ? () => void submitAnswer()
                      : undefined
                  }
                  skipDisabled={busyAction !== ""}
                  submitting={busyAction.startsWith("answer:")}
                />
              </div>
            )}
        </section>

        <aside
          className={
            historyOpen
              ? "round-history panel round-history--open"
              : "round-history panel"
          }
          aria-label="历史问答"
        >
          <div className="round-history__header">
            <h2>历史问答</h2>
            <span>已答 {round.answers.length} 题</span>
            <button
              className="round-history-trigger round-history-trigger--aside"
              type="button"
              aria-expanded={historyOpen}
              aria-controls="round-history-body"
              onClick={() => setHistoryOpen((current) => !current)}
            >
              <History aria-hidden="true" size={18} />
              <span>历史问答</span>
              <small>已答 {round.answers.length} 题</small>
              <ChevronDown
                aria-hidden="true"
                className="round-history-trigger__chevron"
                size={18}
              />
            </button>
          </div>
          <div className="round-history__body" id="round-history-body">
            {round.answers.length > 0 ? (
              <CommittedAnswerTabs
                answers={round.answers}
                prompts={round.prompts}
              />
            ) : (
              <p className="round-history__empty">
                提交后可在这里回看回答
              </p>
            )}
          </div>
          <div className="round-current-topic">
            <AudioLines aria-hidden="true" size={16} />
            <span>当前 · {currentHistoryLabel}</span>
          </div>
          <div className="round-resume-note">
            <FileText aria-hidden="true" size={16} />
            <span>简历 v{round.resumeVersion.versionNumber}</span>
          </div>
        </aside>
      </div>
    </section>
  );
}
