import {
  Check,
  CircleCheck,
  Clock3,
  GitCompareArrows,
  History,
  LoaderCircle,
  RotateCcw,
  Save,
  Send,
  Sparkles
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { polishConversation } from "@interviewall/contracts";
import type {
  ReportAnswerAnalysis,
  AnswerPolish,
  PolishMessage,
  PolishRequest,
  PolishResult,
  PolishVersion,
  ReportPrompt
} from "@interviewall/contracts";
import { DiffView } from "../resumes/DiffView.js";
import { polishReportAnswer } from "./api.js";
import { PolishVoiceButton } from "./PolishVoiceButton.js";
import "./polish.css";

export interface AnswerPolishWorkspace {
  selectedVersion: number;
  editorTexts: Record<number, string>;
  compareVersion: number | null;
  replies: Record<number, string>;
}

interface AnswerPolishPanelProps {
  answerId: string;
  disabled?: boolean;
  draft?: AnswerPolishWorkspace;
  onDraftChange: (draft: AnswerPolishWorkspace) => void;
  onPolishResult: (result: PolishResult) => void;
  polish?: AnswerPolish;
  prompt: ReportPrompt;
  questionTitle: string;
  roundId: string;
  topicId: string;
}

type BusyAction = PolishRequest["action"] | null;

interface FailedPolishRequest {
  message: string;
  request: PolishRequest;
}

const VERSION_SOURCE_LABEL: Record<PolishVersion["source"], string> = {
  initial: "初版",
  ai: "AI 打磨",
  manual: "手动修改"
};

function sortVersions(
  polish: AnswerPolish | undefined
): PolishVersion[] {
  return polish
    ? [...polish.versions].sort(
        (left, right) => left.version - right.version
      )
    : [];
}

function chooseCompareVersion(
  versions: readonly PolishVersion[],
  selectedVersion: number
): number | null {
  if (versions.length < 2) {
    return null;
  }
  const selectedIndex = versions.findIndex(
    (version) => version.version === selectedVersion
  );
  const adjacent =
    versions[selectedIndex - 1] ?? versions[selectedIndex + 1] ??
    versions.find((version) => version.version !== selectedVersion);
  return adjacent?.version ?? null;
}

function resolveWorkspace(
  polish: AnswerPolish | undefined,
  draft: AnswerPolishWorkspace | undefined
): AnswerPolishWorkspace | null {
  const versions = sortVersions(polish);
  const latest = versions[versions.length - 1];
  if (!latest) {
    return null;
  }
  const selectedVersion = versions.some(
    (version) => version.version === draft?.selectedVersion
  )
    ? draft!.selectedVersion
    : versions.some(
          (version) => version.version === polish?.adoptedVersion
        )
      ? polish!.adoptedVersion!
      : latest.version;
  const requestedCompare = draft?.compareVersion;
  const compareVersion =
    typeof requestedCompare === "number" &&
    requestedCompare !== selectedVersion &&
    versions.some((version) => version.version === requestedCompare)
      ? requestedCompare
      : chooseCompareVersion(versions, selectedVersion);
  return {
    selectedVersion,
    editorTexts: draft?.editorTexts ?? {},
    compareVersion,
    replies: draft?.replies ?? {}
  };
}

function appendTranscript(current: string, transcript: string): string {
  if (transcript === "") {
    return current;
  }
  if (current === "") {
    return transcript;
  }
  const needsSeparator =
    !/\s$/.test(current) &&
    !/^[\s，。！？；：、,.!?;:]/.test(transcript) &&
    !/[，。！？；：、,.!?;:\n]$/.test(current);
  return `${current}${needsSeparator ? " " : ""}${transcript}`;
}

function formatMessageTime(createdAt: number): string {
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  return `${String(date.getHours()).padStart(2, "0")}:${String(
    date.getMinutes()
  ).padStart(2, "0")}`;
}

function createRequestId(action: PolishRequest["action"]): string {
  const random =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `polish-ui-${action}-${random}`;
}

function versionLabel(version: PolishVersion): string {
  return `V${version.version}`;
}

function AnalysisBody({ title, analysis }: { title: string; analysis: ReportAnswerAnalysis }) {
  const groups = [
    { title: "亮点", items: analysis.strengths },
    { title: "改进点", items: analysis.improvements.map(item => item.text) },
    { title: "待补内容", items: analysis.gaps }
  ];
  return (
    <section>
      <h5>{title}</h5>
      {groups.map(group => (
        <div key={group.title}>
          <h6>{group.title}</h6>
          {group.items.length ? (
            <ul>{group.items.map((item, i) => <li key={i}>{item}</li>)}</ul>
          ) : <p>暂无</p>}
        </div>
      ))}
    </section>
  );
}

function buildMessageQuestions(
  messages: readonly PolishMessage[],
  activeQuestions: readonly string[]
): string[][] {
  const visibleQuestions = new Set(activeQuestions);
  const result = messages.map(() => [] as string[]);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    for (const rawQuestion of messages[index]?.questions ?? []) {
      const question = rawQuestion.trim();
      if (question === "" || visibleQuestions.has(question)) {
        continue;
      }
      visibleQuestions.add(question);
      result[index]!.push(question);
    }
  }
  return result;
}

export function AnswerPolishPanel({
  answerId,
  disabled = false,
  draft,
  onDraftChange,
  onPolishResult,
  polish,
  prompt,
  questionTitle,
  roundId,
  topicId
}: AnswerPolishPanelProps) {
  const [side, setSide] = useState<"coach" | "analysis">("coach");
  const [busyAction, setBusyAction] = useState<BusyAction>(null);
  const [failedRequest, setFailedRequest] =
    useState<FailedPolishRequest | null>(null);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  const identity = `${roundId}\n${topicId}\n${prompt.id}\n${answerId}`;
  const identityRef = useRef(identity);
  identityRef.current = identity;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      inFlight.current = false;
    };
  }, [identity]);

  const versions = sortVersions(polish);
  const workspace = resolveWorkspace(polish, draft);
  const selectedVersion =
    workspace === null
      ? undefined
      : versions.find(
          (version) => version.version === workspace.selectedVersion
        );
  const editorValue =
    workspace !== null && selectedVersion !== undefined
      ? workspace.editorTexts[selectedVersion.version] ??
        selectedVersion.text
      : "";
  const dirty =
    selectedVersion !== undefined && editorValue !== selectedVersion.text;
  const compareVersion =
    workspace !== null && workspace.compareVersion !== null
      ? versions.find(
          (version) => version.version === workspace.compareVersion
        )
      : undefined;
  const replyText = workspace?.replies[workspace.selectedVersion] ?? "";
  const messages = polish && selectedVersion
    ? polishConversation(polish).filter(m => m.version === selectedVersion.version)
    : [];
  const activeQuestions = (messages.findLast(m => m.role === "assistant")?.questions ?? [])
    .map((question) => question.trim())
    .filter((question) => question !== "");
  const messageQuestions = buildMessageQuestions(
    messages,
    activeQuestions
  );
  const active =
    !disabled && busyAction === null && polish !== undefined && workspace !== null;
  const alreadyAdopted =
    selectedVersion !== undefined &&
    polish?.adoptedVersion === selectedVersion.version;
  const feedbackLabel =
    prompt.kind === "follow_up" ? "追问" : "主问题";

  function updateWorkspace(patch: Partial<AnswerPolishWorkspace>): void {
    if (workspace === null) {
      return;
    }
    onDraftChange({
      ...workspace,
      ...patch
    });
  }

  async function submit(request: PolishRequest): Promise<void> {
    if (inFlight.current) {
      return;
    }
    const requestIdentity = identity;
    const requestWorkspace = workspace;
    inFlight.current = true;
    setBusyAction(request.action);
    setFailedRequest(null);
    try {
      const result = await polishReportAnswer(roundId, request);
      onPolishResult(result);
      if (
        !mounted.current ||
        identityRef.current !== requestIdentity ||
        requestWorkspace === null
      ) {
        return;
      }
      if (request.action !== "adopt" && request.action !== "analyze") {
        const createdVersion =
          result.polish.versions[result.polish.versions.length - 1];
        if (createdVersion) {
          const editorTexts = { ...requestWorkspace.editorTexts };
          if (request.action === "edit") {
            delete editorTexts[request.baseVersion];
          }
          const replies = { ...requestWorkspace.replies };
          if (request.action === "refine") delete replies[request.baseVersion];
          onDraftChange({
            ...requestWorkspace,
            editorTexts,
            selectedVersion: createdVersion.version,
            compareVersion:
              request.action === "start"
                ? requestWorkspace.compareVersion
                : request.baseVersion,
            replies
          });
        }
      }
    } catch (error) {
      if (
        mounted.current &&
        identityRef.current === requestIdentity
      ) {
        setFailedRequest({
          message:
            error instanceof Error && error.message !== ""
              ? error.message
              : "回答打磨失败，请重试。",
          request
        });
      }
    } finally {
      inFlight.current = false;
      if (
        mounted.current &&
        identityRef.current === requestIdentity
      ) {
        setBusyAction(null);
      }
    }
  }

  function startPolish(): void {
    void submit({
      answerId,
      action: "start",
      requestId: createRequestId("start"),
      revision: polish?.revision ?? 0,
      baseVersion: 0
    });
  }

  function refineAnswer(): void {
    if (
      polish === undefined ||
      workspace === null ||
      replyText.trim() === "" ||
      workspace.selectedVersion === 0
    ) {
      return;
    }
    void submit({
      answerId,
      action: "refine",
      requestId: createRequestId("refine"),
      revision: polish.revision,
      baseVersion: workspace.selectedVersion,
      text: replyText.trim()
    });
  }

  function saveManualVersion(): void {
    if (
      polish === undefined ||
      workspace === null ||
      workspace.selectedVersion === 0 ||
      editorValue.trim() === "" ||
      !dirty
    ) {
      return;
    }
    void submit({
      answerId,
      action: "edit",
      requestId: createRequestId("edit"),
      revision: polish.revision,
      baseVersion: workspace.selectedVersion,
      text: editorValue.trim()
    });
  }

  function adoptVersion(): void {
    if (
      polish === undefined ||
      workspace === null ||
      workspace.selectedVersion === 0 ||
      alreadyAdopted
    ) {
      return;
    }
    void submit({
      answerId,
      action: "adopt",
      requestId: createRequestId("adopt"),
      revision: polish.revision,
      baseVersion: workspace.selectedVersion
    });
  }

  function handleTranscript(transcript: string): void {
    if (!active || workspace === null) {
      return;
    }
    updateWorkspace({
      replies: { ...workspace.replies, [workspace.selectedVersion]: appendTranscript(replyText, transcript) }
    });
  }

  return (
    <article
      aria-busy={busyAction !== null}
      aria-label={`${questionTitle} 回答打磨`}
      className="report-question answer-polish"
      data-answer-id={answerId}
      data-topic-id={topicId}
    >
      <header className="answer-polish__heading">
        <div className="answer-polish__heading-main">
          <span className="answer-polish__eyebrow">
            <Sparkles aria-hidden="true" size={14} />
            回答打磨
          </span>
          <h4>{questionTitle}</h4>
          <p>
            <span>{feedbackLabel}</span>
            {prompt.text}
          </p>
        </div>
        <span className="answer-polish__readonly">
          原始回答与评分保持只读
        </span>
      </header>

      {prompt.answerText ? (
        <section className="answer-polish__original" aria-label="原始回答">
          <h5>原始回答</h5>
          <p>{prompt.answerText}</p>
        </section>
      ) : null}

      {failedRequest && failedRequest.request.baseVersion === (selectedVersion?.version ?? 0) ? (
        <div className="answer-polish__error" role="alert">
          <span>{failedRequest.message}</span>
          <button
            aria-label="重试打磨"
            className="answer-polish__retry"
            disabled={busyAction !== null}
            type="button"
            onClick={() => void submit(failedRequest.request)}
          >
            <RotateCcw aria-hidden="true" size={14} />
            {busyAction !== null ? "正在重试…" : "重试打磨"}
          </button>
        </div>
      ) : null}

      {busyAction !== null ? (
        <p className="answer-polish__busy" role="status">
          <LoaderCircle aria-hidden="true" size={14} />
          {busyAction === "start"
            ? "正在生成第一版与澄清问题…"
            : busyAction === "refine"
              ? "正在按补充内容生成新版本…"
              : busyAction === "analyze"
                ? "正在分析当前完整回答…"
              : busyAction === "edit"
                ? "正在保存手动版本…"
                : "正在更新采用的版本…"}
        </p>
      ) : null}

      {polish === undefined ? (
        <section className="answer-polish__start">
          <span className="answer-polish__start-mark" aria-hidden="true">
            <Sparkles size={20} />
          </span>
          <div>
            <h5>从原始回答生成可迭代的版本</h5>
            <p>
              点击开始后才会调用模型。首版会保留你的真实表达，并通过澄清问题继续补全细节。
            </p>
          </div>
          <button
            aria-label="开始打磨"
            className="answer-polish__primary"
            disabled={disabled || busyAction !== null}
            type="button"
            onClick={startPolish}
          >
            <Sparkles aria-hidden="true" size={15} />
            {busyAction === "start" ? "正在开始打磨…" : "开始打磨"}
          </button>
        </section>
      ) : selectedVersion === undefined || workspace === null ? (
        <p className="answer-polish__empty" role="status">
          暂无可用版本，请刷新本轮复盘后重试。
        </p>
      ) : (
        <div className="answer-polish__workbench">
          <section
            aria-label="版本与编辑"
            className="answer-polish__editor-column"
          >
            <div className="answer-polish__version-rail">
              <div className="answer-polish__section-head">
                <div>
                  <span className="answer-polish__section-kicker">
                    <History aria-hidden="true" size={14} />
                    版本
                  </span>
                  <small>
                    当前基准 {versionLabel(selectedVersion)}
                  </small>
                </div>
                <span className="answer-polish__count">
                  {versions.length}
                </span>
              </div>
              <div
                aria-label="打磨版本列表"
                className="answer-polish__versions"
                role="list"
              >
                {[...versions].reverse().map((version) => {
                  const selected =
                    version.version === selectedVersion.version;
                  const adopted =
                    polish.adoptedVersion === version.version;
                  return (
                    <button
                      aria-label={`选择版本 V${version.version}`}
                      aria-pressed={selected}
                      className={
                        selected
                          ? "answer-polish__version answer-polish__version--active"
                          : "answer-polish__version"
                      }
                      disabled={disabled || busyAction !== null}
                      key={version.version}
                      type="button"
                      onClick={() => {
                        updateWorkspace({
                          selectedVersion: version.version,
                          compareVersion: chooseCompareVersion(
                            versions,
                            version.version
                          )
                        });
                      }}
                    >
                      <span className="answer-polish__version-top">
                        <strong>{versionLabel(version)}</strong>
                        {adopted ? (
                          <span className="answer-polish__adopted-badge">
                            <Check aria-hidden="true" size={11} />
                            已采用
                          </span>
                        ) : null}
                      </span>
                      <span className="answer-polish__version-source">
                        {VERSION_SOURCE_LABEL[version.source]}
                        {version.baseVersion === null
                          ? ""
                          : ` · 基于 V${version.baseVersion}`}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="answer-polish__editor">
              <div className="answer-polish__editor-head">
                <div>
                  <label htmlFor="answer-polish-editor">
                    编辑 {versionLabel(selectedVersion)}
                  </label>
                  <small>
                    {dirty
                      ? "有未保存修改"
                      : "选择任意旧版作为继续打磨的基准"}
                  </small>
                </div>
                <div className="answer-polish__editor-actions">
                  <button
                    aria-label="保存修改"
                    className="answer-polish__secondary answer-polish__save"
                    disabled={
                      !active ||
                      !dirty ||
                      editorValue.trim() === ""
                    }
                    type="button"
                    onClick={saveManualVersion}
                  >
                    {busyAction === "edit" ? (
                      <LoaderCircle
                        aria-hidden="true"
                        className="answer-polish__spin"
                        size={14}
                      />
                    ) : (
                      <Save aria-hidden="true" size={14} />
                    )}
                    {busyAction === "edit"
                      ? "正在保存修改…"
                      : "保存修改"}
                  </button>
                  <button
                    aria-label="采用版本"
                    className="answer-polish__primary answer-polish__adopt"
                    disabled={!active || alreadyAdopted || dirty}
                    type="button"
                    onClick={adoptVersion}
                  >
                    {busyAction === "adopt" ? (
                      <LoaderCircle
                        aria-hidden="true"
                        className="answer-polish__spin"
                        size={14}
                      />
                    ) : (
                      <CircleCheck aria-hidden="true" size={14} />
                    )}
                    {alreadyAdopted
                      ? "已采用"
                      : busyAction === "adopt"
                        ? "正在采用…"
                        : "采用版本"}
                  </button>
                </div>
              </div>

              <textarea
                aria-label="打磨版本内容"
                className="answer-polish__textarea answer-polish__textarea--editor"
                disabled={disabled || busyAction !== null}
                id="answer-polish-editor"
                spellCheck
                value={editorValue}
                onChange={(event) =>
                  updateWorkspace({
                    editorTexts: {
                      ...workspace.editorTexts,
                      [selectedVersion.version]: event.target.value
                    }
                  })
                }
              />

              <div className="answer-polish__compare">
                <div className="answer-polish__compare-head">
                  <span>
                    <GitCompareArrows aria-hidden="true" size={14} />
                    版本对比
                  </span>
                  {versions.length > 1 ? (
                    <label className="answer-polish__compare-select">
                      <span>对比基准</span>
                      <select
                        aria-label="对比基准版本"
                        disabled={disabled || busyAction !== null}
                        value={compareVersion?.version ?? ""}
                        onChange={(event) => {
                          const value = Number(event.target.value);
                          updateWorkspace({
                            compareVersion: Number.isInteger(value)
                              ? value
                              : null
                          });
                        }}
                      >
                        {[...versions]
                          .reverse()
                          .filter(
                            (version) =>
                              version.version !== selectedVersion.version
                          )
                          .map((version) => (
                            <option
                              key={version.version}
                              value={version.version}
                            >
                              {versionLabel(version)}
                              {polish.adoptedVersion === version.version
                                ? "（已采用）"
                                : ""}
                            </option>
                          ))}
                      </select>
                    </label>
                  ) : null}
                </div>
                {versions.length > 1 || dirty ? (
                  <DiffView
                    after={editorValue}
                    afterLabel={`${versionLabel(selectedVersion)}${
                      dirty ? "（编辑中）" : ""
                    }`}
                    before={compareVersion?.text ?? selectedVersion.text}
                    beforeLabel={
                      compareVersion
                        ? versionLabel(compareVersion)
                        : versionLabel(selectedVersion)
                    }
                  />
                ) : (
                  <p className="answer-polish__diff-empty">
                    保存修改或继续打磨后，会在这里显示与基准版本的逐行差异。
                  </p>
                )}
              </div>
            </div>
          </section>

          <aside
            aria-label="打磨对话与主动澄清"
            className="answer-polish__conversation"
          >
            <div className="answer-polish__side-nav">
              <div className="report-answer-viewtabs" role="tablist" aria-label="打磨助手">
                {(["coach", "analysis"] as const).map(tab => (
                  <button type="button" role="tab" key={tab}
                    id={`polish-tab-${tab}`} aria-controls={`polish-panel-${tab}`}
                    aria-selected={side === tab} tabIndex={side === tab ? 0 : -1}
                    className={`report-answer-viewtab${side === tab ? " report-answer-viewtab--active" : ""}`}
                    onClick={() => setSide(tab)}
                    onKeyDown={event => {
                      if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
                      event.preventDefault();
                      const next = tab === "coach" ? "analysis" : "coach";
                      setSide(next);
                      document.getElementById("polish-tab-" + next)?.focus();
                    }}>
                    {tab === "coach" ? "教练" : "回答分析"}
                  </button>
                ))}
              </div>
              <span className="answer-polish__count">{versionLabel(selectedVersion)}</span>
            </div>
            <section id="polish-panel-analysis" role="tabpanel" aria-labelledby="polish-tab-analysis"
              hidden={side !== "analysis"} className="answer-polish__analysis">
              {prompt.analysis && selectedVersion.version === 1 && (
                <AnalysisBody title="原始回答复盘" analysis={prompt.analysis} />
              )}
              {selectedVersion.analysis ? (
                <AnalysisBody title={versionLabel(selectedVersion) + " 完整回答分析"} analysis={selectedVersion.analysis} />
              ) : (
                <div>
                  <p>此版本还没有独立分析。分析将使用已保存的完整回答，不会修改正文或评分。</p>
                  <button type="button" className="report-continue-polish" disabled={!active || dirty}
                    onClick={() => void submit({ action: "analyze", baseVersion: selectedVersion.version,
                      requestId: createRequestId("analyze"), answerId, revision: polish.revision })}>
                    分析此版本
                  </button>
                </div>
              )}
              {dirty && <p>当前编辑尚未保存，请保存新版本后再分析。</p>}
              {prompt.analysis && selectedVersion.version !== 1 && (
                <details><summary>对照原始回答复盘</summary>
                  <AnalysisBody title="原始回答复盘" analysis={prompt.analysis} />
                </details>
              )}
            </section>
            <section id="polish-panel-coach" role="tabpanel" aria-labelledby="polish-tab-coach"
              className="answer-polish__coach" hidden={side !== "coach"}>
              {activeQuestions.length > 0 ? (
                <section
                  aria-labelledby="answer-polish-questions-title"
                  className="answer-polish__questions"
                >
                  <h5 id="answer-polish-questions-title">
                    <Sparkles aria-hidden="true" size={14} />
                    主动澄清
                  </h5>
                  <ol>
                    {activeQuestions.map((question) => (
                      <li key={question}>{question}</li>
                    ))}
                  </ol>
                </section>
              ) : null}

              {messages.length > 0 ? (
                <ol
                  aria-label="打磨消息"
                  aria-live="polite"
                  className="answer-polish__messages"
                >
                  {messages.map((message, index) => {
                    const questions = messageQuestions[index] ?? [];
                    return (
                      <li
                        className={`answer-polish__message answer-polish__message--${message.role}`}
                        key={`${message.createdAt}:${message.role}:${index}`}
                      >
                        <div className="answer-polish__message-meta">
                          <span>
                            {message.role === "assistant" ? "教练" : "你"}
                          </span>
                          <span>V{message.version}</span>
                          <time
                            dateTime={new Date(message.createdAt).toISOString()}
                          >
                            <Clock3 aria-hidden="true" size={11} />
                            {formatMessageTime(message.createdAt)}
                          </time>
                        </div>
                        <p>{message.text}</p>
                        {questions.length > 0 ? (
                          <ul
                            aria-label="当时提出的澄清问题"
                            className="answer-polish__message-questions"
                          >
                            {questions.map((question) => (
                              <li key={question}>{question}</li>
                            ))}
                          </ul>
                        ) : null}
                      </li>
                    );
                  })}
                </ol>
              ) : (
                <p className="answer-polish__messages-empty">
                  还没有对话，可在下方补充信息或提出修改要求。
                </p>
              )}

              <div className="answer-polish__composer">
                <label htmlFor="answer-polish-reply">
                  补充说明或修改要求
                </label>
                <textarea
                  aria-label="补充说明或修改要求"
                  className="answer-polish__textarea answer-polish__textarea--reply"
                  disabled={!active}
                  id="answer-polish-reply"
                  placeholder="例如：补充实际指标，或要求压缩到三段…"
                  rows={4}
                  value={replyText}
                  onChange={(event) =>
                    updateWorkspace({ replies: { ...workspace.replies, [selectedVersion.version]: event.target.value } })
                  }
                />
                <div className="answer-polish__composer-actions">
                  <PolishVoiceButton
                    disabled={!active}
                    key={selectedVersion.version}
                    onTranscript={handleTranscript}
                  />
                  <button
                    aria-label="发送补充/要求"
                    className="answer-polish__send"
                    disabled={
                      !active || replyText.trim() === ""
                    }
                    type="button"
                    onClick={refineAnswer}
                  >
                    {busyAction === "refine" ? (
                      <LoaderCircle
                        aria-hidden="true"
                        className="answer-polish__spin"
                        size={14}
                      />
                    ) : (
                      <Send aria-hidden="true" size={14} />
                    )}
                    {busyAction === "refine"
                      ? "正在发送…"
                      : "发送补充/要求"}
                  </button>
                </div>
                <small>
                  {dirty
                    ? `发送会保留当前未保存编辑；新版本基于已保存的 ${versionLabel(selectedVersion)} 生成。`
                    : `新版本会以左侧当前基准 ${versionLabel(selectedVersion)} 为基础生成。`}
                </small>
              </div>
            </section>
          </aside>
        </div>
      )}
    </article>
  );
}
