import { useEffect, useState } from "react";
import { Clock3, RotateCcw, Send } from "lucide-react";
import type { PracticeAttempt, PracticeRequest, ReportPrompt } from "../../../../packages/contracts/src/index.js";
import { readPractice, submitPractice } from "./api.js";
import { PolishVoiceButton } from "./PolishVoiceButton.js";
import { PracticeHistory } from "./PracticeHistory.js";
import { WorkspaceApiError } from "../settings/api.js";
import "./practice.css";

interface Draft {
  text: string;
  requestId: string;
  voiceMs: number;
  elapsedMs: number;
  startedAt?: number;
  busy?: boolean;
  error?: string;
  completed?: PracticeAttempt;
}

function emptyDraft(): Draft {
  return { text:"", requestId:crypto.randomUUID(), voiceMs:0, elapsedMs:0 };
}

// Keep pending submissions and drafts tied to the answer even while switching tabs.
export function usePracticeDrafts() {
  const [drafts, setDrafts] = useState<Record<string,Draft>>({});
  return (key:string) => ({
    draft:drafts[key],
    pauseTimer:(at:number) => setDrafts(current => {
      const item = current[key];
      if (!item?.startedAt || item.busy || item.voiceMs) return current;
      return {...current,[key]:{...item,startedAt:undefined,
        elapsedMs:item.elapsedMs + Math.max(0, at - item.startedAt)}};
    }),
    update:(draft:Draft) => setDrafts(current => ({...current, [key]:draft}))
  });
}

function time(ms:number) {
  const seconds = Math.floor(ms/1000);
  return String(Math.floor(seconds/60)).padStart(2,"0") + ":" + String(seconds%60).padStart(2,"0");
}

export function PracticePanel({ roundId, prompt, draft, update, pauseTimer, mainQuestion }: {
  roundId:string; prompt:ReportPrompt; draft?:Draft; update:(draft:Draft)=>void; mainQuestion?:string; pauseTimer:(at:number)=>void;
}) {
  const answerId = prompt.answerId!;
  const [history,setHistory] = useState<PracticeAttempt[]>([]);
  const [reload,setReload] = useState(0);
  const [loadError,setLoadError] = useState(false);
  const [voiceBusy,setVoiceBusy] = useState(false);
  const [now,setNow] = useState(Date.now);
  const [initial] = useState(emptyDraft);
  const state = draft ?? initial;
  const { startedAt, voiceMs, text, busy, completed } = state;
  const [showReference,setShowReference] = useState(false);
  const [voiceKey,setVoiceKey] = useState(0);

  // The panel is keyed by answer. Time spent viewing another turn is excluded.
  useEffect(() => {
    if (state.text && !state.error && !state.voiceMs && !state.busy) {
      update({...state,startedAt:Date.now()});
    }
    return () => pauseTimer(Date.now());
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoadError(false);
    readPractice(roundId, answerId, controller.signal).then(items => {
      if (!controller.signal.aborted) setHistory(items);
    }).catch(() => { if (!controller.signal.aborted) setLoadError(true); });
    return () => controller.abort();
  }, [roundId,answerId,reload,completed]);

  useEffect(() => {
    if (!startedAt || busy || voiceMs) return;
    const id = window.setInterval(() => setNow(Date.now()),500);
    return () => window.clearInterval(id);
  },[startedAt,busy,voiceMs]);

  const attempts = completed && !history.some(h => h.requestId === completed.requestId)
    ? [...history, completed] : history;
  const duration = (at:number) => voiceMs || state.elapsedMs + (startedAt ? Math.max(0,at-startedAt) : 0);
  const reference = prompt.recommendedAnswer;
  const disabled = busy || voiceBusy || !text.trim() || text.length > 20000;

  function change(value:string, recordingMs = 0) {
    if (!value) { update(emptyDraft()); return; }
    update({ ...state, text:value, startedAt:startedAt ?? Date.now(), voiceMs:voiceMs + recordingMs,
      error:undefined, requestId:state.error ? crypto.randomUUID() : state.requestId });
  }

  async function submit() {
    if (disabled) return;
    const elapsedMs = Math.min(86400000, duration(Date.now()));
    const input:PracticeRequest = {
      requestId:state.requestId, answerId, text:text.trim(), inputMode:voiceMs ? "voice" : "text", elapsedMs
    };
    const frozen = {...state, elapsedMs, startedAt:undefined, error:undefined};
    update({...frozen,busy:true});
    try {
      const result = await submitPractice(roundId,input);
      setHistory(previous => previous.some(item => item.requestId === result.requestId)
        ? previous : [...previous, result]);
      update({...emptyDraft(),completed:result});
      setShowReference(false);
    } catch (error) {
      update({...frozen,busy:false,error:error instanceof WorkspaceApiError ? error.message : "提交未确认，请重试。"});
    }
  }

  return (
    <article className="report-question practice" aria-label="单题重练">
      <div className="practice-head">
        <span>{prompt.kind === "intro" ? "自我介绍" : prompt.kind === "follow_up" ? "追问" : "主问题"}</span>
        <small>独立评分 · 不计入正式成绩</small>
      </div>
      {mainQuestion && <p className="practice-context">主问题 · {mainQuestion}</p>}
      <h4>{prompt.text}</h4>
      {completed ? (
        <div className="practice-done">
          <strong role="status">本次得分 {Math.round(completed.score*20)} / 100</strong>
          <button className="practice-submit" type="button" onClick={()=>{
            update(emptyDraft()); setVoiceKey(k=>k+1); setShowReference(false);
          }}><RotateCcw size={15}/>再练一次</button>
        </div>
      ) : (
        <div className="practice-form">
          <div className="practice-meta">
            <span><Clock3 size={14}/>{voiceMs ? "录音" : "文字"} {time(duration(now))}</span>
            {reference && <button type="button" aria-expanded={showReference}
              onClick={()=>setShowReference(show=>!show)}>{showReference ? "收起推荐回答" : "查看推荐回答"}</button>}
          </div>
          {showReference && reference && <p className="practice-reference">{reference}</p>}
          <textarea aria-label="重练回答" placeholder="试着用自己的话再答一遍，也可以录音转写后修改。" rows={6}
            value={text} disabled={busy} onChange={event=>change(event.target.value)}
            onKeyDown={event=>{
              if (event.ctrlKey && event.key==="Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault(); if (!event.repeat) void submit();
              }
            }}/>
          <div className="practice-footer">
            <PolishVoiceButton key={voiceKey} disabled={!!busy} onBusyChange={setVoiceBusy}
              onTranscript={(value,ms)=>change([text.trim(),value].filter(Boolean).join("\n"),ms)}/>
            <button type="button" className="practice-submit" disabled={disabled} onClick={()=>void submit()}>
              <Send size={15}/>{busy ? "正在评分…" : state.error ? "重试评分" : "提交评分"}
              {!busy && <kbd>Ctrl ↵</kbd>}
            </button>
          </div>
          {text.length > 20000 && <p role="alert">回答不能超过 20000 字。</p>}
          {state.error && <p role="alert">{state.error}</p>}
        </div>
      )}
      {loadError && <p role="alert">历史记录加载失败。<button type="button" onClick={()=>setReload(n=>n+1)}>重新加载</button></p>}
      <PracticeHistory key={attempts.at(-1)?.requestId} prompt={prompt} attempts={attempts}/>
    </article>
  );
}
