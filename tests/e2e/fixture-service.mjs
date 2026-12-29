import {
  cleanupE2eDataDirectory,
  resolveE2eDataDirectory
} from "./data-directory.mjs";

const dataDirectory = resolveE2eDataDirectory();
if (dataDirectory.owned) {
  process.once("exit", () => cleanupE2eDataDirectory(dataDirectory));
}
const { startServer } = await import("../../dist/service/apps/service/src/server.js");
const dataDir = dataDirectory.path;
const port = Number(process.env.INTERVIEWALL_E2E_PORT ?? 4199);
const topics = Array.from({ length: 6 }, (_, index) => ({
  id: `topic_${index + 1}`,
  objective: `说明主题 ${index + 1} 的背景、取舍和结果`,
  title: ["容量治理", "故障处置", "跨团队推进", "变更管理", "成本优化", "复盘改进"][
    index
  ]
}));
const failedReportRounds = new Set();
const failedOptimizationResumes = new Set();

const failedOpenings = new Map();
const modelGateway = {
  async complete(input) {
    if (input.purpose === "intro") {
      if (JSON.parse(input.messages[1].content).resume.includes("E2E_ROUTE_FAILURE")) {
        const count = failedOpenings.get(input.conversationId) ?? 0;
        failedOpenings.set(input.conversationId, count + 1);
        if (count < 2) throw Object.assign(new Error("Synthetic opening failure"), { status: 401 });
      }
      return JSON.stringify({
        text: "请用一分钟介绍最相关的项目、职责和结果。",
        version: 1
      });
    }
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
    if (input.purpose === "practice") {
      return JSON.stringify({
        requestId:payload.requestId, answerId:payload.answerId,
        dimensions:[{id:payload.kind==="intro"?"intro_structure":"communication",
          score:payload.inputMode==="voice"?4.5:4,reason:"能说明验证方法",quote:payload.text.slice(0,4)}],
        strengths:["明确了核验步骤"],improvements:["解释观察窗口的选择"],gaps:["回滚阈值"]
      });
    }
    if (input.purpose === "polish") {
      if (payload.task === "coach_question") {
        return JSON.stringify({ answerId: payload.answerId, reply: "观察窗口需要覆盖完整的流量波动周期。" });
      }
      const initial = payload.task === "start_answer";
      if (!payload.requestId || !payload.topicId || !payload.promptId || !payload.roundId || !payload.answerId) {
        throw new Error("Missing polish identifiers");
      }
      return JSON.stringify({
        answerId: payload.answerId,
        analysis: { strengths: [initial ? "定位变更清楚" : "验证时长清楚"], improvements: ["补充结果"], gaps: ["回滚阈值"] },
        reply: initial ? "先确认你的恢复验证方法。" : "请检查观察时间是否合适。",
        questions: initial ? ["恢复指标观察多久？"] : []
      });
    }
    if (payload.task === "answer_scores") {
      return JSON.stringify({
        answerScores: payload.prompts.filter(p => p.answerId).map(p => ({
          answerId: p.answerId,
          dimensions: p.kind === "question" ? [
            { id: "technical_accuracy", reason: "结合最近变更定位", score: 4, quote: "最近一次变更" },
            { id: "communication", reason: "定位步骤明确", score: 3, quote: "一次变更，再核对" }
          ] : [
            { id: "technical_accuracy", reason: "说明回滚边界", score: 5, quote: "回滚验证边界" },
            { id: "communication", reason: "交代了观测窗口", score: 4, quote: "恢复指标" }
          ]
        }))
      });
    }
    if (input.conversationId.startsWith("recommendation_")) {
      const answers = payload.prompts.filter(p => p.answerId);
      return JSON.stringify({
        recommendations: Object.fromEntries(answers.map(p => [p.answerId,
          p.kind === "follow_up" ? "我会对比回滚前后的错误率，再观察十分钟。" : "我会先核对最近变更，再用错误率验证恢复情况。"
        ])),
        analyses: Object.fromEntries(answers.map(p => [p.answerId, p.kind === "follow_up" ? {
          strengths: ["明确了观察时长"], improvements: [{ text: "说明为何选十分钟", quote: "连续观察十分钟" }],
          gaps: ["恢复阈值", "回滚验证方法"]
        } : {
          strengths: ["主动排查变更"], improvements: [{ text: "给出延迟阈值", quote: "错误率和延迟" }],
          gaps: ["恢复阈值"]
        }]))
      });
    }
    if (input.purpose === "report") {
      if (payload.role.includes("E2E_REPORT_POLLING")) {
        await new Promise((resolve) => setTimeout(resolve, 1_800));
      }
      if (
        payload.role.includes("E2E_REPORT_FAILURE") &&
        !failedReportRounds.has(payload.roundId)
      ) {
        failedReportRounds.add(payload.roundId);
        throw new Error("Synthetic report failure");
      }
      const questions = payload.reportTopicStates.map((topic) => {
        const answers = payload.answers.filter(
          (answer) => answer.topicId === topic.id
        );
        if (topic.status === "answered" && answers[0]) {
          const answer = answers[0];
          const start = answer.text.indexOf("最近一次变更");
          const end =
            start >= 0 ? start + "最近一次变更".length : answer.text.length;
          const overlapStart = answer.text.indexOf("一次变更，再核对");
          const overlapEnd =
            overlapStart >= 0
              ? overlapStart + "一次变更，再核对".length
              : end;
          const evidence = [
            {
              answerId: answer.id,
              end,
              quote: answer.text.slice(start >= 0 ? start : 0, end),
              start: start >= 0 ? start : 0
            },
            {
              answerId: answer.id,
              end: overlapEnd,
              quote: answer.text.slice(
                overlapStart >= 0 ? overlapStart : 0,
                overlapEnd
              ),
              start: overlapStart >= 0 ? overlapStart : 0
            }
          ];
          return {
            dimensions: [
              {
                evidence,
                id: "technical_accuracy",
                reason: "回答给出了定位和验证步骤。",
                score: payload.roundKind === "retest" ? 3 : 4
              },
              {
                evidence,
                id: "communication",
                reason: "表达清楚。",
                score: 4
              }
            ],
            evidence,
            gaps: [],
            improvements: ["补上恢复指标和停止条件。"],
            referenceAnswer:
              "我会先确认影响面和最近变更，再说明恢复指标与停止条件。",
            score: payload.roundKind === "retest" ? 3 : 4,
            strengths: ["说明了个人的定位动作。"],
            topicId: topic.id
          };
        }
        if (topic.status === "skipped") {
          return {
            dimensions: [],
            evidence: answers[0]
              ? [
                  {
                    answerId: answers[0].id,
                    end: answers[0].text.length,
                    quote: answers[0].text,
                    start: 0
                  }
                ]
              : [],
            gaps: ["缺少共同目标和结果验证"],
            improvements: ["按目标、分歧、决策、验证重讲。"],
            referenceAnswer:
              "我先对齐共同目标，再说明分歧和决策，最后用共同指标验证结果。",
            score: null,
            strengths: [],
            topicId: topic.id
          };
        }
        return {
          dimensions: [],
          evidence: [],
          gaps: [],
          improvements: [],
          referenceAnswer: null,
          score: null,
          strengths: [],
          topicId: topic.id
        };
      });
      const opening = payload.answers.find(answer => answer.topicId === null);
      return JSON.stringify({
        introduction: opening ? {
          strengths: ["开场明确了个人职责"],
          improvements: ["突出个人贡献"],
          gaps: ["补充量化结果"],
          answerScores: [{answerId: opening.id, dimensions: [
            { id:"intro_structure", score:4, reason:"结构清晰", quote:opening.text }
          ]}]
        } : undefined,
        learningPlan: [
          {
            id: "practice_evidence",
            lookAt: "复盘定位和恢复验证的原始回答",
            practice: "用两分钟重讲一次故障处置",
            priority: 1,
            title: "补齐验证闭环",
            verify: "能说清恢复指标、观测窗口和回滚边界",
            wording: "我先用错误率和延迟确认恢复，再观察十分钟。"
          }
        ],
        questions,
        version: 1
      });
    }
    if (input.purpose === "resume") {
      if (
        payload.baseResume.markdown.includes("E2E_OPTIMIZATION_RETRY") &&
        !failedOptimizationResumes.has(payload.baseResume.versionId)
      ) {
        failedOptimizationResumes.add(payload.baseResume.versionId);
        throw new Error("Synthetic optimization failure");
      }
      return JSON.stringify({
        citedAnswerIds: (payload.evidence ?? []).map((item) => item.answerId),
        markdown:
          `${payload.baseResume.markdown}\n` +
          "- 优化表述：负责交易系统的可靠性与容量治理。"
      });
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
  discoverAgents: async () => ({ agents: [{ kind: "dsh", displayName: "DeepSeek Harness", available: true }] }),
  dataDir,
  modelGateway,
  port
});

let stopping = false;
async function stop() {
  if (stopping) {
    return;
  }
  stopping = true;
  try {
    await server.close();
  } finally {
    cleanupE2eDataDirectory(dataDirectory);
  }
}

process.once("SIGINT", () => void stop());
process.once("SIGTERM", () => void stop());
console.info(`InterviewAll E2E fixture listening at ${server.origin}`);
