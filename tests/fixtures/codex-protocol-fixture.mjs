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
        result: { userAgent: "InterviewAll Codex fixture/1.0" }
      });
    } else if (message.method === "model/list") {
      send({
        id: message.id,
        jsonrpc: "2.0",
        result: { data: [{ id: "fixture-codex", displayName: "Fixture Codex" }] }
      });
    } else if (message.method === "thread/start") {
      send({
        id: message.id,
        jsonrpc: "2.0",
        result: {
          model: message.params.model,
          thread: { id: "fixture-thread" }
        }
      });
    } else if (message.method === "thread/resume") {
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
      send({
        jsonrpc: "2.0",
        method: "item/agentMessage/delta",
        params: {
          delta: "CODEX",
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
