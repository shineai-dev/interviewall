import {
  createServer,
  type IncomingHttpHeaders,
  type Server,
  type ServerResponse
} from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import {
  completeApi,
  normalizeOpenAIEndpoint
} from "../apps/service/src/passage-api.js";
import type { ModelCompletionRequest } from "../packages/contracts/src/index.js";

interface CapturedRequest {
  body: Record<string, unknown>;
  headers: IncomingHttpHeaders;
  method: string | undefined;
  url: string | undefined;
}

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        })
    )
  );
});

async function startServer(
  handler: (
    request: CapturedRequest,
    response: ServerResponse
  ) => void | Promise<void>
): Promise<{ origin: string; requests: CapturedRequest[] }> {
  const requests: CapturedRequest[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const captured: CapturedRequest = {
      body: rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {},
      headers: request.headers,
      method: request.method,
      url: request.url
    };
    requests.push(captured);
    await handler(captured, response);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return { origin: `http://127.0.0.1:${address.port}`, requests };
}

function messages(): ModelCompletionRequest["messages"] {
  return [
    { content: "你是严谨的面试官。", role: "system" },
    { content: "先确认候选人姓名。", role: "user" },
    { content: "只输出事实，不猜测。", role: "system" },
    { content: "请给出下一题。", role: "user" }
  ];
}

describe("passage API adapter", () => {
  it("normalizes endpoints while preserving credential and query boundaries", () => {
    expect(
      normalizeOpenAIEndpoint("  https://api.example.com/v1///#fragment  ")
    ).toBe("https://api.example.com/v1");
    expect(
      normalizeOpenAIEndpoint("http://localhost:11434/v1/?api-version=1")
    ).toBe("http://localhost:11434/v1?api-version=1");
    expect(
      normalizeOpenAIEndpoint("http://127.0.0.1:8080/v1/", {
        credentialed: true
      })
    ).toBe("http://127.0.0.1:8080/v1");

    expect(() => normalizeOpenAIEndpoint("ftp://example.com/v1")).toThrow(
      "HTTP or HTTPS"
    );
    expect(() =>
      normalizeOpenAIEndpoint("https://user:pass@example.com/v1")
    ).toThrow("userinfo");
    expect(() =>
      normalizeOpenAIEndpoint("https://example.com/v1?api_key=secret")
    ).toThrow("must not contain secrets");
    expect(() =>
      normalizeOpenAIEndpoint("http://example.com/v1", { credentialed: true })
    ).toThrow("must use HTTPS");
  });

  it("preserves ordered multi-message input and parses JSON completions", async () => {
    const inputMessages = messages();
    const upstream = await startServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: { content: "下一题：介绍最近一次性能优化。", role: "assistant" }
            }
          ]
        })
      );
    });

    await expect(
      completeApi({
        apiKey: "  sk-fixture-secret  ",
        endpoint: `${upstream.origin}/v1/`,
        messages: inputMessages,
        model: "fixture-model",
        signal: new AbortController().signal
      })
    ).resolves.toBe("下一题：介绍最近一次性能优化。");

    expect(upstream.requests[0]).toMatchObject({
      body: {
        messages: inputMessages,
        model: "fixture-model",
        stream: true
      },
      headers: {
        accept: "application/json, text/event-stream",
        authorization: "Bearer sk-fixture-secret",
        "content-type": "application/json"
      },
      method: "POST",
      url: "/v1/chat/completions"
    });
  });

  it("omits authorization when no key exists and accepts content arrays", async () => {
    const upstream = await startServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: [
                  { text: "无密钥", type: "text" },
                  { text: "可用", type: "text" }
                ]
              }
            }
          ]
        })
      );
    });

    await expect(
      completeApi({
        apiKey: "   ",
        endpoint: `${upstream.origin}/custom/chat/completions`,
        messages: [{ content: "Reply", role: "user" }],
        model: "fixture-model",
        signal: new AbortController().signal
      })
    ).resolves.toBe("无密钥可用");

    expect(upstream.requests[0]?.url).toBe("/custom/chat/completions");
    expect(upstream.requests[0]?.headers.authorization).toBeUndefined();
  });

  it("reassembles fragmented CRLF SSE frames and UTF-8 content", async () => {
    const firstFrame = Buffer.from(
      `data: {"choices":[\r\ndata: {"delta":{"content":"你"},"finish_reason":null}]}\r\n\r\n`,
      "utf8"
    );
    const secondFrame = Buffer.from(
      `data: ${JSON.stringify({
        choices: [
          {
            delta: { content: [{ text: "好", type: "text" }, { text: "！", type: "text" }] },
            finish_reason: "stop"
          }
        ],
        usage: { completion_tokens: 2, prompt_tokens: 3, total_tokens: 5 }
      })}\r\n\r\n`,
      "utf8"
    );
    const splitIndex = firstFrame.indexOf(Buffer.from("你", "utf8")) + 1;
    const upstream = await startServer(async (_request, response) => {
      response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
      response.write(firstFrame.subarray(0, splitIndex));
      await new Promise((resolve) => setTimeout(resolve, 2));
      response.write(firstFrame.subarray(splitIndex));
      await new Promise((resolve) => setTimeout(resolve, 2));
      response.write(secondFrame);
      response.end("data: [DONE]\r\n\r\n");
    });

    await expect(
      completeApi({
        endpoint: `${upstream.origin}/v1`,
        messages: [{ content: "请回答", role: "user" }],
        model: "fixture-model",
        signal: new AbortController().signal
      })
    ).resolves.toBe("你好！");
  });

  it("maps HTTP and malformed responses without exposing the API key", async () => {
    const apiKey = "sk-sensitive-value-123456";
    const upstream = await startServer((request, response) => {
      if (request.body.model === "unauthorized") {
        response.writeHead(401, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { message: `invalid ${apiKey}` } }));
        return;
      }
      if (request.body.model === "limited") {
        response.writeHead(429, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { message: "slow down" } }));
        return;
      }
      if (request.body.model === "server") {
        response.writeHead(503, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { message: "unavailable" } }));
        return;
      }
      if (request.body.model === "upstream") {
        response.writeHead(400, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { message: "bad request" } }));
        return;
      }
      if (request.body.model === "broken-stream") {
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.end(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "part" } }] })}\n\n`
        );
        return;
      }
      if (request.body.model === "invalid-json") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end("{not valid json");
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ choices: [] }));
    });
    const base = {
      apiKey,
      endpoint: `${upstream.origin}/v1`,
      messages: [{ content: "Reply", role: "user" as const }],
      signal: new AbortController().signal
    };

    await expect(
      completeApi({ ...base, model: "unauthorized" })
    ).rejects.toMatchObject({
      code: "unauthorized",
      message: expect.not.stringContaining(apiKey)
    });
    await expect(
      completeApi({ ...base, model: "limited" })
    ).rejects.toMatchObject({ code: "rate_limited" });
    await expect(
      completeApi({ ...base, model: "server" })
    ).rejects.toMatchObject({ code: "server" });
    await expect(
      completeApi({ ...base, model: "upstream" })
    ).rejects.toMatchObject({ code: "upstream" });
    await expect(
      completeApi({ ...base, model: "broken-stream" })
    ).rejects.toMatchObject({ code: "malformed_response" });
    await expect(
      completeApi({ ...base, model: "invalid-json" })
    ).rejects.toMatchObject({ code: "malformed_response" });
    await expect(
      completeApi({ ...base, model: "empty-choices" })
    ).rejects.toMatchObject({ code: "malformed_response" });
  });

  it("rejects embedded stream errors and cancels in-flight requests", async () => {
    const apiKey = "sk-stream-secret-123456";
    let startedResolve: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    const upstream = await startServer(async (request, response) => {
      if (request.body.model === "error-stream") {
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.end(
          `event: error\ndata: ${JSON.stringify({
            error: { message: `failed with ${apiKey}` }
          })}\n\n`
        );
        return;
      }
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: "partial" } }] })}\n\n`
      );
      startedResolve?.();
    });

    await expect(
      completeApi({
        apiKey,
        endpoint: `${upstream.origin}/v1`,
        messages: [{ content: "Reply", role: "user" }],
        model: "error-stream",
        signal: new AbortController().signal
      })
    ).rejects.toMatchObject({
      code: "upstream",
      message: expect.not.stringContaining(apiKey)
    });

    const controller = new AbortController();
    const pending = completeApi({
      endpoint: `${upstream.origin}/v1`,
      messages: [{ content: "Hold", role: "user" }],
      model: "held",
      signal: controller.signal
    });
    await started;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "cancelled" });

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      completeApi({
        endpoint: `${upstream.origin}/v1`,
        messages: [{ content: "Never sent", role: "user" }],
        model: "never-sent",
        signal: preAborted.signal
      })
    ).rejects.toMatchObject({ code: "cancelled" });
  });
});
