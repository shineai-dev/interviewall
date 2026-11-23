import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startServer } from "../../dist/service/apps/service/src/server.js";

const dataDir = await mkdtemp(join(tmpdir(), "interviewall-e2e-"));
const topics = Array.from({ length: 6 }, (_, index) => ({
  id: `topic_${index + 1}`,
  objective: `说明主题 ${index + 1} 的背景、取舍和结果`,
  title: ["容量治理", "故障处置", "跨团队推进", "变更管理", "成本优化", "复盘改进"][
    index
  ]
}));

const modelGateway = {
  async complete(input) {
    if (input.purpose === "plan") {
      return JSON.stringify({ topics, version: 1 });
    }
    const payload = JSON.parse(input.messages[1].content);
    if (
      input.purpose === "question" &&
      input.route.connectionId !== "e2e-backup" &&
      payload.resume.includes("E2E_ROUTE_FAILURE")
    ) {
      throw new Error("Synthetic route failure");
    }
    const prompts = payload.prompts.filter(
      (prompt) => prompt.topicId === payload.currentTopicId
    );
    if (prompts.length === 0) {
      return JSON.stringify({
        action: "ask",
        followUpNumber: 0,
        kind: "question",
        text: `请讲一次你主导的${payload.plan.find((topic) => topic.id === payload.currentTopicId)?.title ?? "项目"}，关键取舍是什么？`,
        topicId: payload.currentTopicId,
        version: 1
      });
    }
    if (!prompts.some((prompt) => prompt.kind === "follow_up")) {
      return JSON.stringify({
        action: "ask",
        followUpNumber: 1,
        kind: "follow_up",
        text: "你如何验证结果，而不只是完成动作？",
        topicId: payload.currentTopicId,
        version: 1
      });
    }
    return JSON.stringify({ action: "complete", version: 1 });
  }
};

const server = await startServer({
  dataDir,
  modelGateway,
  port: 4199
});

let stopping = false;
async function stop() {
  if (stopping) {
    return;
  }
  stopping = true;
  await server.close();
  await rm(dataDir, { force: true, recursive: true });
}

process.once("SIGINT", () => void stop());
process.once("SIGTERM", () => void stop());
console.info(`InterviewAll E2E fixture listening at ${server.origin}`);
