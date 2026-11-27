import { appendFileSync, readFileSync } from "node:fs";

let buffer = "";
let nextSession = 1;
const sessionModels = new Map();

function send(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function logRequest(payload) {
  const logFile = process.argv[4];
  if (logFile) {
    appendFileSync(logFile, `${JSON.stringify(payload)}\n`);
  }
}

function currentModels() {
  const requested = process.argv[3];
  if (requested) {
    const value = JSON.parse(readFileSync(requested, "utf8"));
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
              label: model.label ?? `Fixture ${model.id}`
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
    if (message.method === "initialize") {
      send({
        id: message.id,
        jsonrpc: "2.0",
        result: {
          agentInfo: { name: "InterviewAll ACP fixture", version: "1.0" },
          protocolVersion: 1
        }
      });
    } else if (message.method === "model/list") {
      const available = currentModels();
      send({
        id: message.id,
        jsonrpc: "2.0",
        result: {
          data: available.models.map((model) => ({
            displayName: model.label,
            id: model.id
          }))
        }
      });
    } else if (message.method === "session/new") {
      const available = currentModels();
      const sessionId = `fixture-session-${nextSession++}`;
      sessionModels.set(sessionId, available.currentModelId);
      logRequest({
        method: "session/new",
        model: available.currentModelId,
        optionId: available.modelOptionId
      });
      send({
        id: message.id,
        jsonrpc: "2.0",
        result: {
          configOptions: [
            {
              currentValue: available.currentModelId,
              id: available.modelOptionId,
              name: "Model",
              options: available.models.map((model) => ({
                name: model.label,
                value: model.id
              }))
            }
          ],
          models: { currentModelId: available.currentModelId },
          sessionId
        }
      });
    } else if (message.method === "session/set_config_option") {
      const model =
        typeof message.params.value === "string"
          ? message.params.value
          : null;
      if (model) {
        sessionModels.set(message.params.sessionId, model);
      }
      logRequest({
        method: "session/set_config_option",
        model,
        optionId: message.params.configId
      });
      send({
        id: message.id,
        jsonrpc: "2.0",
        result: {
          configOptions: [
            {
              currentValue: message.params.value,
              id: message.params.configId
            }
          ]
        }
      });
    } else if (message.method === "session/prompt") {
      logRequest({
        method: "session/prompt",
        model: sessionModels.get(message.params.sessionId) ?? null
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: message.params.sessionId,
          update: {
            content: { text: "CERULEAN", type: "text" },
            sessionUpdate: "agent_message_chunk"
          }
        }
      });
      send({
        id: message.id,
        jsonrpc: "2.0",
        result: { stopReason: "end_turn" }
      });
    } else if (message.method === "session/cancel") {
      return;
    } else if (message.id !== undefined) {
      send({ id: message.id, jsonrpc: "2.0", result: {} });
    }
  }
});
