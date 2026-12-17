import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync
} from "node:fs";

const logPath = process.argv[2];
const releasePath = process.argv[3];
const statePath = logPath ? `${logPath}.state.json` : undefined;
let buffer = "";
let nextThread = 1;
let nextTurn = 1;
let nextServerRequest = 1;
const threads = new Map();
const sections = new Map();
const pendingServerRequests = new Map();
const heldTurns = new Map();
if (logPath) {
  writeFileSync(`${logPath}.started`, "started\n");
}

function send(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function log(entry) {
  if (logPath) {
    appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
  }
}

function loadState() {
  if (!statePath || !existsSync(statePath)) {
    return;
  }
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  nextThread = Number.isInteger(state.nextThread) ? state.nextThread : 1;
  nextTurn = Number.isInteger(state.nextTurn) ? state.nextTurn : 1;
  for (const [id, value] of Object.entries(state.threads ?? {})) {
    threads.set(id, value);
  }
  for (const [id, value] of Object.entries(state.sections ?? {})) {
    sections.set(id, value);
  }
}

function saveState() {
  if (!statePath) {
    return;
  }
  writeFileSync(
    statePath,
    JSON.stringify({
      nextThread,
      nextTurn,
      sections: Object.fromEntries(sections),
      threads: Object.fromEntries(threads)
    })
  );
}

function readLogEntries() {
  if (!logPath || !existsSync(logPath)) {
    return [];
  }
  return readFileSync(logPath, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function promptText(params) {
  const input = Array.isArray(params?.input) ? params.input : [];
  return input
    .map((item) => (typeof item?.text === "string" ? item.text : ""))
    .filter(Boolean)
    .join("\n");
}

function findRememberedValue(text) {
  const match = text.match(
    /\b(?:ORCHID|AMBER|FIRST_SECRET|remember[^A-Za-z0-9]*[A-Z][A-Z_]+)\b/
  );
  if (!match) {
    return undefined;
  }
  return match[0].match(/[A-Z][A-Z_]+$/)?.[0];
}

function responseText(params, historyText = "") {
  const material = JSON.stringify(params);
  if (material.includes("provider_stage_report")) {
    return "REPORT";
  }
  if (material.includes("provider_stage_resume")) {
    return "RESUME";
  }
  if (material.includes("provider_context_probe")) {
    const remembered = findRememberedValue(historyText);
    return remembered ? `CONTEXT:${remembered}` : "CONTEXT:MISSING";
  }
  if (material.includes("interview_intro")) {
    return JSON.stringify({
      text: "请用一分钟介绍最相关的项目、职责和结果。",
      version: 1
    });
  }
  if (material.includes("interview_plan")) {
    const priorPlanTurns = readLogEntries().filter(
      (entry) =>
        entry.method === "turn/start" &&
        JSON.stringify(entry.params).includes("interview_plan")
    ).length;
    if (priorPlanTurns <= 1) {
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

function threadResponse(thread, params) {
  const approvalPolicy = params.approvalPolicy ?? "never";
  return {
    thread: {
      cwd: thread.cwd,
      id: thread.id,
      model: thread.model
    },
    model: thread.model,
    modelProvider: "fixture",
    cwd: thread.cwd,
    approvalPolicy,
    approvalsReviewer: "user",
    sandbox:
      approvalPolicy === "never"
        ? { type: "readOnly", networkAccess: false }
        : {
            type: "workspaceWrite",
            writableRoots: [],
            networkAccess: false
          }
  };
}

function finishTurn(thread, turnId, status, text) {
  if (text !== undefined) {
    send({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: {
        delta: text,
        threadId: thread.id,
        turnId
      }
    });
  }
  send({
    jsonrpc: "2.0",
    method: "turn/completed",
    params: {
      threadId: thread.id,
      turn: { id: turnId, status }
    }
  });
}

function recordAssistant(thread, text) {
  thread.history.push({ role: "assistant", text });
  saveState();
}

loadState();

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
    if (message.id !== undefined && message.method === undefined) {
      log({
        method: "server/response",
        params: {
          id: message.id,
          result: message.result,
          error: message.error
        }
      });
      const pending = pendingServerRequests.get(message.id);
      if (pending) {
        pendingServerRequests.delete(message.id);
        pending(message);
      }
      continue;
    }

    log({
      method: message.method,
      params: message.params
    });

    if (message.method === "initialize") {
      send({
        id: message.id,
        jsonrpc: "2.0",
        result: {
          userAgent: "codex-cli 0.173.0-alpha.4.1 fixture",
          codexHome: process.cwd(),
          platformFamily: process.platform === "win32" ? "windows" : "unix",
          platformOs: process.platform
        }
      });
    } else if (message.method === "initialized") {
      continue;
    } else if (message.method === "model/list") {
      send({
        id: message.id,
        jsonrpc: "2.0",
        result: {
          data: [
            {
              id: "fixture-codex",
              model: "fixture-codex",
              displayName: "Fixture Codex",
              description: "Default synthetic Codex model",
              isDefault: true
            },
            {
              id: "fixture-codex-alt",
              model: "fixture-codex-alt",
              displayName: "Fixture Codex Alt",
              isDefault: false
            }
          ],
          nextCursor: null
        }
      });
    } else if (message.method === "thread/start") {
      const params = message.params ?? {};
      const thread = {
        id: `fixture-thread-${nextThread++}`,
        model: typeof params.model === "string" ? params.model : "fixture-codex",
        cwd: typeof params.cwd === "string" ? params.cwd : process.cwd(),
        approvalPolicy: params.approvalPolicy ?? "never",
        sandbox: params.sandbox ?? "read-only",
        history: []
      };
      threads.set(thread.id, thread);
      saveState();
      log({
        method: "thread/started",
        params: { model: thread.model, threadId: thread.id }
      });
      send({
        id: message.id,
        jsonrpc: "2.0",
        result: threadResponse(thread, params)
      });
    } else if (message.method === "thread/resume") {
      const params = message.params ?? {};
      const requestedId = String(params.threadId);
      let thread = threads.get(requestedId);
      if (!thread) {
        thread = {
          id: requestedId,
          model:
            typeof params.model === "string" ? params.model : "fixture-codex",
          cwd: typeof params.cwd === "string" ? params.cwd : process.cwd(),
          approvalPolicy: params.approvalPolicy ?? "never",
          sandbox: params.sandbox ?? "read-only",
          history: []
        };
        threads.set(requestedId, thread);
      } else {
        if (typeof params.model === "string") {
          thread.model = params.model;
        }
        if (typeof params.cwd === "string") {
          thread.cwd = params.cwd;
        }
      }
      saveState();
      send({
        id: message.id,
        jsonrpc: "2.0",
        result: threadResponse(thread, params)
      });
    } else if (message.method === "thread/unsubscribe") {
      send({ id: message.id, jsonrpc: "2.0", result: {} });
    } else if (message.method === "threadSection/list") {
      send({
        id: message.id,
        jsonrpc: "2.0",
        result: {
          data: [...sections.values()],
          nextCursor: null
        }
      });
    } else if (message.method === "threadSection/create") {
      const section = {
        id: `fixture-section-${sections.size + 1}`,
        name: String(message.params?.name ?? "AgentPassage")
      };
      sections.set(section.id, section);
      saveState();
      send({
        id: message.id,
        jsonrpc: "2.0",
        result: { section }
      });
    } else if (message.method === "thread/section/move") {
      send({ id: message.id, jsonrpc: "2.0", result: {} });
    } else if (message.method === "thread/read") {
      const thread = threads.get(String(message.params?.threadId));
      if (!thread) {
        send({
          error: { code: -32001, message: "Thread not found" },
          id: message.id,
          jsonrpc: "2.0"
        });
      } else {
        const turns = [];
        for (let index = 0; index < thread.history.length; index += 2) {
          const user = thread.history[index];
          const assistant = thread.history[index + 1];
          turns.push({
            id: `turn-${Math.floor(index / 2) + 1}`,
            status: "completed",
            items: [
              ...(user
                ? [
                    {
                      type: "userMessage",
                      content: [{ text: user.text, type: "text" }]
                    }
                  ]
                : []),
              ...(assistant
                ? [{ text: assistant.text, type: "agentMessage" }]
                : [])
            ]
          });
        }
        send({
          id: message.id,
          jsonrpc: "2.0",
          result: {
            thread: {
              cwd: thread.cwd,
              id: thread.id,
              model: thread.model,
              turns
            }
          }
        });
      }
    } else if (message.method === "thread/delete") {
      threads.delete(String(message.params?.threadId));
      saveState();
      send({ id: message.id, jsonrpc: "2.0", result: {} });
    } else if (message.method === "turn/start") {
      const params = message.params ?? {};
      const requestedThreadId = String(params.threadId);
      let thread = threads.get(requestedThreadId);
      if (!thread) {
        thread = {
          id: requestedThreadId,
          model: "fixture-codex",
          cwd: process.cwd(),
          approvalPolicy: "never",
          sandbox: "read-only",
          history: []
        };
        threads.set(requestedThreadId, thread);
      }
      const turnId = `fixture-turn-${nextTurn++}`;
      const text = promptText(params);
      const priorHistory = thread.history
        .map((entry) => `${entry.role}: ${entry.text}`)
        .join("\n");
      thread.history.push({ role: "user", text });
      saveState();
      send({
        id: message.id,
        jsonrpc: "2.0",
        result: { turn: { id: turnId, status: "inProgress" } }
      });

      if (text.includes("__fixture_hold__")) {
        heldTurns.set(thread.id, { turnId });
        if (releasePath) {
          const timer = setInterval(() => {
            if (!existsSync(releasePath)) {
              return;
            }
            if (heldTurns.get(thread.id)?.turnId !== turnId) {
              clearInterval(timer);
              return;
            }
            clearInterval(timer);
            heldTurns.delete(thread.id);
            const output = responseText(params, priorHistory);
            recordAssistant(thread, output);
            finishTurn(thread, turnId, "completed", output);
          }, 20);
          timer.unref();
        }
        continue;
      }

      if (text.includes("__fixture_permission__")) {
        const approvalId = `approval-${nextServerRequest++}`;
        pendingServerRequests.set(approvalId, (response) => {
          const decision = response.result?.decision;
          const output =
            decision === "accept"
              ? "PERMISSION_ACCEPTED"
              : "PERMISSION_DENIED";
          recordAssistant(thread, output);
          finishTurn(thread, turnId, "completed", output);
        });
        send({
          jsonrpc: "2.0",
          id: approvalId,
          method: "item/commandExecution/requestApproval",
          params: {
            itemId: `item-${turnId}`,
            reason: "Synthetic permission check",
            threadId: thread.id,
            turnId
          }
        });
        continue;
      }

      const output = responseText(params, priorHistory);
      recordAssistant(thread, output);
      finishTurn(thread, turnId, "completed", output);
    } else if (message.method === "turn/interrupt") {
      const params = message.params ?? {};
      const threadId = String(params.threadId);
      const held = heldTurns.get(threadId);
      const turnId = String(params.turnId ?? held?.turnId ?? "fixture-turn");
      heldTurns.delete(threadId);
      const thread = threads.get(threadId);
      if (thread) {
        finishTurn(thread, turnId, "interrupted");
      }
      send({ id: message.id, jsonrpc: "2.0", result: {} });
    } else if (message.id !== undefined) {
      send({ id: message.id, jsonrpc: "2.0", result: {} });
    }
  }
});
