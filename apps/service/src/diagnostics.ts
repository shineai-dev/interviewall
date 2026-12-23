import type { DatabaseSync } from "node:sqlite";
import type { CallDiagnostic } from "../../../packages/contracts/src/index.js";
import { LOCAL_OWNER_ID } from "./db.js";
import { ModelDeadlineError } from "./model-deadlines.js";

const reasons: Record<string, string> = {
  BILLING: "余额不足或尚未开通计费，请检查对应项目的账单和预付余额。",
  AUTHENTICATION: "鉴权失败，请检查密钥、客户端登录状态和模型权限。",
  RATE_LIMIT: "请求过于频繁或额度已用完，请检查配额或稍后重试。",
  TIMEOUT: "请求超时，请检查网络或切换连接。",
  NETWORK: "无法连接服务，请检查网络和接口地址。",
  NOT_FOUND: "接口或模型不存在，请核对地址并刷新模型列表。",
  CONFIGURATION: "连接配置无效，请检查客户端安装、接口和模型设置。",
  MALFORMED_RESPONSE: "服务返回格式异常，请重试或切换模型。",
  TOPIC_MISMATCH: "模型已返回内容，但题目不属于当前主题。请重试生成。",
  QUESTION_SEQUENCE: "模型已返回内容，但主问题或追问顺序与当前进度不符。请重试生成。",
  REPEATED_QUESTION: "模型返回的题目与本轮已有问题重复。请重试生成。",
  REPORT_TOOL_INTERRUPTED: "Agent 在生成复盘时尝试执行命令，调用中断，未返回报告。请重试报告，无需开放命令执行权限。",
  INVALID_AUDIO: "录音格式无效，请重新录制。",
  NO_SPEECH: "未识别到语音，请检查麦克风并重新录制。",
  CANCELLED: "请求已取消。",
  SERVER: "上游服务暂时不可用，请稍后重试或切换连接。",
  UPSTREAM: "调用失败，请检查连接设置和服务可用性。"
};

const codes: Record<number,string> = {
  400:"CONFIGURATION",401:"AUTHENTICATION",402:"BILLING",403:"AUTHENTICATION",
  404:"NOT_FOUND",408:"TIMEOUT",429:"RATE_LIMIT",504:"TIMEOUT"
};

// Never copy arbitrary provider messages, request bodies or stderr into logs.
export function describeFailure(error: unknown) {
  if (error instanceof ModelDeadlineError) {
    return {
      httpStatus: null, errorCode: "TIMEOUT",
      message: `InterviewAll 等待模型响应超时，已达到本地 ${error.timeoutMs / 1000} 秒上限。可重试或切换模型。`
    };
  }
  let httpStatus: number | null = null;
  let code = "UPSTREAM";
  for (let depth = 0; depth < 5 && error instanceof Error; depth++) {
    const item = error as Error & { statusCode?:number; status?:number; code?:string };
    const status = item.statusCode ?? item.status;
    if (typeof status === "number" && Number.isInteger(status) && status >= 400 && status < 600) httpStatus = status;
    const key = String(item.code ?? item.message).toUpperCase().replace(/^MODEL_/, "");
    if (code === "UPSTREAM") {
      if (Object.hasOwn(reasons,key)) code = key;
      else if (item.name === "AbortError") code = "CANCELLED";
      else if (/TimeoutError$/.test(item.name) || key.endsWith("_TIMEOUT")) code = "TIMEOUT";
      else if (key === "ENOENT" || key === "INVALID_CONFIG") code = "CONFIGURATION";
      else if (key === "EMPTY_RESPONSE" || key === "INVALID_RESPONSE") code = "MALFORMED_RESPONSE";
      else if (key === "UNAUTHORIZED") code = "AUTHENTICATION";
      else if (key === "RATE_LIMITED") code = "RATE_LIMIT";
      else if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET/.test(key)) code = "NETWORK";
    }
    error = item.cause;
  }
  if (httpStatus && code !== "CANCELLED" && code !== "TIMEOUT" && code !== "INVALID_AUDIO") {
    code = codes[httpStatus] ?? (httpStatus >= 500 ? "SERVER" : code);
  }
  return { httpStatus, errorCode: code, message: reasons[code] + (httpStatus ? "（HTTP " + httpStatus + "）" : "") };
}

export function generationFailure(error: unknown, fallback: string) {
  const issue = describeFailure(error);
  return issue.errorCode === "UPSTREAM" && !issue.httpStatus ? fallback : issue.message;
}

type CallInfo = Pick<CallDiagnostic,"category"|"purpose"|"requestId"> &
  Partial<Pick<CallDiagnostic,"provider"|"connectionId"|"connectionName"|"model"|"sessionId"|"attempt">>;

function label(value = "") {
  return value.replace(/https?:\/\/\S+|Bearer\s+\S+|(?:sk-|AIza)[\w.-]{8,}/gi, "[已隐藏]").slice(0,240);
}

export class CallLog {
  constructor(private readonly db: DatabaseSync) {}

  start(info: CallInfo) {
    const startedAt = Date.now();
    let inputTokens: number | null = null;
    let outputTokens: number | null = null;
    return {
      info,
      usage(input: unknown, output: unknown) {
        if (typeof input === "number" && Number.isSafeInteger(input) && input >= 0) inputTokens = input;
        if (typeof output === "number" && Number.isSafeInteger(output) && output >= 0) outputTokens = output;
      },
      finish: (error?: unknown) => {
        try {
          const issue = error === undefined ? null : describeFailure(error);
          const entry: Omit<CallDiagnostic,"id"> = {
            startedAt, durationMs: Math.max(0,Date.now()-startedAt), inputTokens, outputTokens,
            category: info.category, purpose: label(info.purpose), provider: label(info.provider),
            connectionId: label(info.connectionId), connectionName: label(info.connectionName),
            model: label(info.model), sessionId: label(info.sessionId), requestId: label(info.requestId),
            attempt: info.attempt ?? 1,
            status: !issue ? "success" : issue.errorCode === "CANCELLED" ? "cancelled" : "failed",
            httpStatus: issue?.httpStatus ?? null, errorCode: issue?.errorCode ?? "", message: issue?.message ?? ""
          };
          this.db.prepare("INSERT INTO call_diagnostics(owner_id,metadata) VALUES (?,?)")
            .run(LOCAL_OWNER_ID, JSON.stringify(entry));
          this.db.prepare(`DELETE FROM call_diagnostics WHERE owner_id = ? AND id <=
            (SELECT id FROM call_diagnostics WHERE owner_id = ? ORDER BY id DESC LIMIT 1 OFFSET 500)`)
            .run(LOCAL_OWNER_ID,LOCAL_OWNER_ID);
        } catch {
          // Diagnostic storage must not cause a second paid request.
          console.warn("调用诊断写入失败。");
        }
      }
    };
  }

  // A successful transport can still return an unusable interview response.
  rejectOutput(requestId: string, error: Error) {
    const issue = describeFailure(error);
    try {
      this.db.prepare(`UPDATE call_diagnostics SET metadata = json_set(metadata,
        '$.status', 'failed', '$.errorCode', ?, '$.message', ?)
        WHERE owner_id = ? AND json_extract(metadata, '$.category') = 'model'
          AND json_extract(metadata, '$.requestId') = ?
          AND json_extract(metadata, '$.status') = 'success'`)
        .run(issue.errorCode, issue.message, LOCAL_OWNER_ID, requestId);
    } catch {
      console.warn("调用诊断更新失败。");
    }
  }

  list(): CallDiagnostic[] {
    return this.db.prepare("SELECT id,metadata FROM call_diagnostics WHERE owner_id=? ORDER BY id DESC LIMIT 500")
      .all(LOCAL_OWNER_ID).map(row => ({...JSON.parse(String(row.metadata)),id:Number(row.id)}));
  }

  clear() {
    this.db.prepare("DELETE FROM call_diagnostics WHERE owner_id=?").run(LOCAL_OWNER_ID);
  }
}
