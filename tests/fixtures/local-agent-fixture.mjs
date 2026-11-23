let buffer = "";

function send(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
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
      send({
        id: message.id,
        jsonrpc: "2.0",
        result: { data: [{ id: "fixture-agent", displayName: "Fixture Agent" }] }
      });
    } else if (message.method === "session/new") {
      send({
        id: message.id,
        jsonrpc: "2.0",
        result: {
          configOptions: [
            {
              currentValue: "fixture-agent",
              id: "model",
              name: "Model",
              options: [{ name: "Fixture Agent", value: "fixture-agent" }]
            }
          ],
          models: { currentModelId: "fixture-agent" },
          sessionId: "fixture-session"
        }
      });
    } else if (message.method === "session/set_config_option") {
      send({
        id: message.id,
        jsonrpc: "2.0",
        result: {
          configOptions: [
            { currentValue: message.params.value, id: "model" }
          ]
        }
      });
    } else if (message.method === "session/prompt") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "fixture-session",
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
