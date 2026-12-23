import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync
} from "node:fs";

// The SDK appends its DSH isolation patch after the fixture arguments.
const args = process.argv.slice(3);
const [modelFile, requestLog] = args.slice(0, args.includes("--patch") ? args.indexOf("--patch") : args.length);
const statePath = requestLog ? `${requestLog}.state.json` : undefined;
let buffer = "";
let nextSession = 1;
let nextServerRequest = 1;
const sessions = new Map();
const pendingPermissions = new Map();

function send(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function log(entry) {
  if (requestLog) {
    appendFileSync(requestLog, `${JSON.stringify(entry)}\n`);
  }
}

function loadState() {
  if (!statePath || !existsSync(statePath)) {
    return;
  }
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  nextSession = Number.isInteger(state.nextSession) ? state.nextSession : 1;
  for (const [id, value] of Object.entries(state.sessions ?? {})) {
    sessions.set(id, value);
  }
}

function saveState() {
  if (!statePath) {
    return;
  }
  writeFileSync(
    statePath,
    JSON.stringify({
      nextSession,
      sessions: Object.fromEntries(sessions)
    })
  );
}

function currentModels() {
  if (modelFile) {
    const value = JSON.parse(readFileSync(modelFile, "utf8"));
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Array.isArray(value.models) &&
      value.models.length > 0
    ) {
      const models = value.models.map((model) =>
        typeof model === "string"
          ? { id: model, label: `Fixture ${model}` }
          : {
              id: model.id,
              label: model.label ?? model.name ?? `Fixture ${model.id}`
            }
      );
      const currentModelId =
        typeof value.currentModelId === "string"
          ? value.currentModelId
          : models[0].id;
      return {
        currentModelId,
        modelOptionId:
          typeof value.modelOptionId === "string"
            ? value.modelOptionId
            : "model",
        models
      };
    }
    if (Array.isArray(value) && value.length > 0) {
      return {
        currentModelId: value[0],
        modelOptionId: "model",
        models: value.map((id) => ({
          id,
          label: `Fixture ${id}`
        }))
      };
    }
  }
  return {
    currentModelId: "fixture-agent",
    modelOptionId: "model",
    models: [{ id: "fixture-agent", label: "Fixture Agent" }]
  };
}

function configOptions(available, currentModelId, optionId = available.modelOptionId) {
  return [
    {
      category: "model",
      currentValue: currentModelId,
      id: optionId,
      name: "Model",
      options: available.models.map((model) => ({
        name: model.label,
        value: model.id
      }))
    }
  ];
}

function promptText(params) {
  const parts = Array.isArray(params?.prompt) ? params.prompt : [];
  return parts
    .map((part) => (typeof part?.text === "string" ? part.text : ""))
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

function responseText(session, prompt) {
  if (prompt.includes("provider_context_probe")) {
    const combined = [
      ...session.history.map((entry) => entry.text),
      prompt
    ].join("\n");
    const remembered = findRememberedValue(combined);
    return remembered ? `CONTEXT:${remembered}` : "CONTEXT:MISSING";
  }
  return "CERULEAN";
}

function messageChunk(sessionId, text) {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: {
        content: { text, type: "text" },
        sessionUpdate: "agent_message_chunk"
      }
    }
  });
}

function finishPrompt(session, promptId, text) {
  if (text !== undefined) {
    messageChunk(session.id, text);
    session.history.push({ role: "assistant", text });
  }
  session.pendingPromptId = undefined;
  session.held = false;
  saveState();
  send({
    id: promptId,
    jsonrpc: "2.0",
    result: { stopReason: "end_turn" }
  });
}

function getOrCreateSession(params, method, id) {
  const requestedId =
    typeof params.sessionId === "string" && params.sessionId
      ? params.sessionId
      : `fixture-session-${nextSession++}`;
  let session = sessions.get(requestedId);
  if (!session) {
    const available = currentModels();
    session = {
      id: requestedId,
      model: available.currentModelId,
      optionId: available.modelOptionId,
      history: []
    };
    sessions.set(requestedId, session);
    saveState();
  }
  log({
    method,
    model: session.model,
    optionId: session.optionId,
    sessionId: session.id
  });
  return session;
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
        method: "permission/result",
        result: message.result,
        error: message.error
      });
      const pending = pendingPermissions.get(message.id);
      if (pending) {
        pendingPermissions.delete(message.id);
        pending(message);
      }
      continue;
    }
    if (message.method === undefined) {
      continue;
    }

    if (message.method === "initialize") {
      log({ method: "initialize" });
      send({
        id: message.id,
        jsonrpc: "2.0",
        result: {
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: {
              delete: {},
              list: {},
              resume: {}
            }
          },
          agentInfo: {
            name: "InterviewAll ACP fixture",
            title: "InterviewAll ACP fixture",
            version: "1.0.0"
          },
          authMethods: [],
          protocolVersion: 1
        }
      });
    } else if (message.method === "session/new") {
      const params = message.params ?? {};
      const session = getOrCreateSession(params, "session/new");
      const available = currentModels();
      send({
        id: message.id,
        jsonrpc: "2.0",
        result: {
          configOptions: configOptions(
            available,
            session.model,
            session.optionId
          ),
          models: { currentModelId: session.model },
          sessionId: session.id
        }
      });
    } else if (
      message.method === "session/resume" ||
      message.method === "session/load"
    ) {
      const params = message.params ?? {};
      const session = getOrCreateSession(params, message.method);
      if (message.method === "session/load") {
        for (const entry of session.history) {
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: session.id,
              update: {
                content: { text: entry.text, type: "text" },
                sessionUpdate:
                  entry.role === "user"
                    ? "user_message_chunk"
                    : "agent_message_chunk"
              }
            }
          });
        }
      }
      const available = currentModels();
      send({
        id: message.id,
        jsonrpc: "2.0",
        result: {
          configOptions: configOptions(
            available,
            session.model,
            session.optionId
          ),
          models: { currentModelId: session.model }
        }
      });
    } else if (message.method === "session/set_config_option") {
      const params = message.params ?? {};
      const session = sessions.get(String(params.sessionId));
      const value = typeof params.value === "string" ? params.value : "";
      const available = currentModels();
      if (!session || !available.models.some((model) => model.id === value)) {
        send({
          error: { code: -32602, message: `Model "${value}" is not available.` },
          id: message.id,
          jsonrpc: "2.0"
        });
        continue;
      }
      session.model = value;
      saveState();
      log({
        method: "session/set_config_option",
        model: value,
        optionId: session.optionId
      });
      send({
        id: message.id,
        jsonrpc: "2.0",
        result: {
          configOptions: configOptions(
            available,
            session.model,
            session.optionId
          )
        }
      });
    } else if (message.method === "session/prompt") {
      const params = message.params ?? {};
      const session = sessions.get(String(params.sessionId));
      if (!session) {
        send({
          error: { code: -32002, message: "Session not found" },
          id: message.id,
          jsonrpc: "2.0"
        });
        continue;
      }
      const text = promptText(params);
      const requestId =
        typeof params._meta?.requestId === "string"
          ? params._meta.requestId
          : undefined;
      log({
        method: "session/prompt",
        model: session.model,
        optionId: session.optionId,
        requestId,
        sessionId: session.id,
        text
      });
      session.history.push({ role: "user", text });
      session.pendingPromptId = message.id;
      saveState();

      if (text.includes("__fixture_hold__")) {
        session.held = true;
        continue;
      }

      if (text.includes("__fixture_report_tool__")) {
        send({
          jsonrpc: "2.0", method: "session/update",
          params: { sessionId: session.id, update: {
            sessionUpdate: "tool_call", toolCallId: "offsets", kind: "execute",
            status: "pending", title: "private command"
          }}
        });
        send({ jsonrpc: "2.0", id: message.id,
          error: {code: -32603, message: "private upstream error"} });
        continue;
      }
      if (text.includes("__fixture_permission__")) {
        const permissionId = `permission-${nextServerRequest++}`;
        pendingPermissions.set(permissionId, (response) => {
          const outcome = response.result?.outcome;
          const output =
            outcome?.outcome === "selected" &&
            outcome?.optionId === "allow-once"
              ? "PERMISSION_ACCEPTED"
              : outcome?.outcome === "selected"
                ? "PERMISSION_DENIED"
                : "PERMISSION_CANCELLED";
          finishPrompt(session, message.id, output);
        });
        send({
          jsonrpc: "2.0",
          id: permissionId,
          method: "session/request_permission",
          params: {
            options: [
              {
                kind: "allow_once",
                name: "Allow once",
                optionId: "allow-once"
              },
              {
                kind: "reject_once",
                name: "Reject once",
                optionId: "reject-once"
              }
            ],
            sessionId: session.id,
            toolCall: {
              kind: "execute",
              rawInput: { command: "synthetic" },
              title: "Run synthetic command",
              toolCallId: `tool-${permissionId}`
            }
          }
        });
        continue;
      }

      finishPrompt(session, message.id, responseText(session, text));
    } else if (message.method === "session/cancel") {
      const session = sessions.get(String(message.params?.sessionId));
      log({
        method: "session/cancel",
        sessionId: message.params?.sessionId
      });
      if (session?.pendingPromptId !== undefined) {
        const promptId = session.pendingPromptId;
        session.pendingPromptId = undefined;
        session.held = false;
        saveState();
        send({
          id: promptId,
          jsonrpc: "2.0",
          result: { stopReason: "cancelled" }
        });
      }
    } else if (message.method === "session/delete") {
      log({
        method: "session/delete",
        sessionId: message.params?.sessionId
      });
      sessions.delete(String(message.params?.sessionId));
      saveState();
      send({ id: message.id, jsonrpc: "2.0", result: {} });
    } else if (message.method === "session/close") {
      log({
        method: "session/close",
        sessionId: message.params?.sessionId
      });
      sessions.delete(String(message.params?.sessionId));
      saveState();
      send({ id: message.id, jsonrpc: "2.0", result: {} });
    } else if (message.method === "session/list") {
      log({ method: "session/list" });
      send({
        id: message.id,
        jsonrpc: "2.0",
        result: {
          sessions: [...sessions.values()].map((session) => ({
            cwd: process.cwd(),
            sessionId: session.id,
            title: "Fixture session"
          }))
        }
      });
    } else if (message.id !== undefined) {
      send({ id: message.id, jsonrpc: "2.0", result: {} });
    }
  }
});
