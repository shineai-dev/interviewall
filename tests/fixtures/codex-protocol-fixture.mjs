import { appendFileSync, existsSync, readFileSync } from "node:fs";

const logPath = process.argv[2];
let buffer = "";
let threadStarts = 0;
let resumedThread = false;

function send(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function log(entry) {
  if (logPath) {
    appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
  }
}

function responseText(params) {
  const material = JSON.stringify(params);
  if (material.includes("provider_stage_report")) {
    return "REPORT";
  }
  if (material.includes("provider_stage_resume")) {
    return "RESUME";
  }
  if (material.includes("interview_intro")) {
    return JSON.stringify({
      text: "请用一分钟介绍最相关的项目、职责和结果。",
      version: 1
    });
  }
  if (material.includes("interview_plan")) {
    const priorPlanTurns = existsSync(logPath)
      ? readFileSync(logPath, "utf8")
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => JSON.parse(line))
          .filter(
            (entry) =>
              entry.method === "turn/start" &&
              JSON.stringify(entry.params).includes("interview_plan")
          ).length
      : 0;
    if (resumedThread || priorPlanTurns <= 1) {
      return "not-json";
    }
    return JSON.stringify({
      topics: Array.from({ length: 6 }, (_, index) => ({
        id: `topic_${index + 1}`,
        objective: `说明合成主题 ${index + 1} 的取舍和结果`,
        title: `合成主题 ${index + 1}`
      })),
      version: 1
    });
  }
  if (material.includes("interview_question")) {
    if (resumedThread) {
      return "leaked-session-output";
    }
    return JSON.stringify({
      action: "ask",
      followUpNumber: 0,
      kind: "question",
      text: "请说明一次可验证的容量治理结果。",
      topicId: "topic_1",
      version: 1
    });
  }
  return "CODEX";
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (;;) {
    const newline = buffer.indexOf("\n");
    if (newline < 0) {
      break;
    }
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (!line.trim()) {
      continue;
    }
    const message = JSON.parse(line);
    log({ method: message.method, params: message.params });
    if (message.method === "initialize") {
      send({
        id: message.id,
        jsonrpc: "2.0",
        result: { userAgent: "InterviewAll Codex fixture/1.0" }
      });
    } else if (message.method === "model/list") {
      send({
        id: message.id,
        jsonrpc: "2.0",
        result: { data: [{ id: "fixture-codex", displayName: "Fixture Codex" }] }
      });
    } else if (message.method === "thread/start") {
      threadStarts += 1;
      resumedThread = false;
      send({
        id: message.id,
        jsonrpc: "2.0",
        result: {
          model: message.params.model,
          thread: { id: `fixture-thread-${threadStarts}` }
        }
      });
    } else if (message.method === "thread/resume") {
      resumedThread = true;
      send({
        id: message.id,
        jsonrpc: "2.0",
        result: {
          model: message.params.model,
          thread: { id: message.params.threadId }
        }
      });
    } else if (message.method === "turn/start") {
      send({
        id: message.id,
        jsonrpc: "2.0",
        result: { turn: { id: "fixture-turn", status: "inProgress" } }
      });
      const content = responseText(message.params);
      send({
        jsonrpc: "2.0",
        method: "item/agentMessage/delta",
        params: {
          delta: content,
          threadId: message.params.threadId,
          turnId: "fixture-turn"
        }
      });
      send({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: {
          threadId: message.params.threadId,
          turn: { id: "fixture-turn", status: "completed" }
        }
      });
    } else if (message.id !== undefined) {
      send({ id: message.id, jsonrpc: "2.0", result: {} });
    }
  }
});
