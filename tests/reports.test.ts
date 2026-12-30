import { polishConversation } from "@interviewall/contracts";
import { ModelDeadlineError } from "../apps/service/src/model-deadlines.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  AnswerRequest,
  CreateInterviewRequest,
  CreateResumeRequest,
  DeleteRoundResponse,
  Interview,
  ModelCompletionRequest,
  ModelGateway,
  ResumeDetail,
  RoundControlRequest,
  RoundDetail,
  StartRoundRequest
} from "@interviewall/contracts";
import { startServer, type LocalServer } from "../apps/service/src/server.js";

interface ReportStateResponse {
  roundId: string;
  status: "pending" | "generating" | "ready" | "failed";
  attempt: number;
  lastError: string | null;
  report: Record<string, any> | null;
}

interface ReportContext {
  answers: Array<{
    id: string;
    promptId: string;
    topicId: string | null;
    text: string;
  }>;
  prompts: Array<{
    answer?: { id: string; text: string } | null;
    id: string;
    kind: string;
    status: string;
    text: string;
    topicId: string | null;
  }>;
  reportTopicStates: Array<{
    id: string;
    objective: string;
    status: string;
    title: string;
  }>;
}

class ScenarioModel implements ModelGateway {
  readonly calls: ModelCompletionRequest[] = [];
  readonly planContexts: Array<Record<string, any>> = [];
  wrongPolishId = false;
  holdPolish = false;
  reportCalls = 0;
  askFollowUp = false;
  failReportAttempts = 0;
  reportStarted!: Promise<void>;
  reportAborted!: Promise<void>;
  releaseReport: (() => void) | undefined;
  holdReport = false;
  reportResolver:
    | ((context: ReportContext) => unknown)
    | undefined;
  private signalReportStarted: (() => void) | undefined;
  private signalReportAborted: (() => void) | undefined;

  constructor(
    private readonly topics = [
      {
        id: "topic_1",
        title: "故障处置",
        objective: "说明定位、取舍和结果"
      },
      {
        id: "topic_2",
        title: "跨团队推进",
        objective: "说明协调、影响和验证"
      },
      {
        id: "topic_3",
        title: "容量治理",
        objective: "说明容量模型、取舍和结果"
      },
      {
        id: "topic_4",
        title: "变更管理",
        objective: "说明风险控制和回滚设计"
      },
      {
        id: "topic_5",
        title: "成本优化",
        objective: "说明成本与可靠性的取舍"
      },
      {
        id: "topic_6",
        title: "复盘改进",
        objective: "说明根因、改进和验证"
      }
    ]
  ) {
    this.reportStarted = new Promise((resolve) => {
      this.signalReportStarted = resolve;
    });
    this.reportAborted = new Promise((resolve) => {
      this.signalReportAborted = resolve;
    });
  }

  async complete(
    input: ModelCompletionRequest,
    signal: AbortSignal
  ): Promise<string> {
    this.calls.push(input);
    const context = JSON.parse(
      input.messages[1]?.content ?? "{}"
    ) as Record<string, any>;

    if (input.purpose === "intro") {
      return JSON.stringify({
        text: "请用一分钟介绍最相关的项目、职责和结果。",
        version: 1
      });
    }
    if (input.purpose === "plan") {
      this.planContexts.push(context);
      return JSON.stringify({ topics: this.topics, version: 1 });
    }

    if (input.purpose === "question") {
      const prompts = (context.prompts ?? []) as Array<{
        topicId: string | null;
      }>;
      const topicPrompts = prompts.filter(
        (prompt) => prompt.topicId === context.currentTopicId
      );
      if (this.askFollowUp && context.currentTopicId === "topic_1" && topicPrompts.length === 1) {
        return JSON.stringify({ action: "ask", followUpNumber: 1, kind: "follow_up",
          text: "如何验证恢复结果？", topicId: context.currentTopicId, version: 1 });
      }
      if (topicPrompts.length > 0) {
        return JSON.stringify({ action: "complete", version: 1 });
      }
      const topic = (context.plan ?? []).find(
        (item: { id: string }) => item.id === context.currentTopicId
      );
      return JSON.stringify({
        action: "ask",
        followUpNumber: 0,
        kind: "question",
        text: `请说明${topic?.title ?? "该主题"}中的实际决策和结果。`,
        topicId: context.currentTopicId,
        version: 1
      });
    }

    if (input.purpose === "practice") {
      if (this.holdPolish) {
        await new Promise<void>((_, reject) => signal.addEventListener("abort", () =>
          reject(new Error("cancelled")), {once:true}));
      }
      return JSON.stringify({
        requestId: context.requestId, answerId: context.answerId,
        dimensions: [{id:context.kind === "intro" ? "intro_fit" : "communication",
          score:4, reason:"职责明确", quote:"容量验证"}],
        strengths:["表述明确"], improvements:["补充结果"], gaps:["观察窗口"]
      });
    }
    if (input.purpose === "polish") {
      if (this.holdPolish) {
        await new Promise<void>((_, reject) => signal.addEventListener("abort", () =>
          reject(new Error("cancelled")), {once:true}));
      }
      return JSON.stringify({
        answerId: this.wrongPolishId ? "other" : context.answerId,
        answer: context.baseVersion ? "我会先看最近变更，再确认错误率。" : "我会核查最近一次变更。",
        analysis: { strengths: [context.baseVersion ? "验证路径清楚" : "定位清楚"], improvements: ["补充结果"], gaps: [] },
        reply: context.baseVersion ? "已补充验证方法。" : "先确认你的实际做法。",
        questions: context.baseVersion ? [] : ["如何判断恢复？"]
      });
    }
    if (input.purpose !== "report") {
      throw new Error(`Unexpected model purpose: ${input.purpose}`);
    }

    this.reportCalls += 1;
    this.signalReportStarted?.();
    if (this.reportCalls <= this.failReportAttempts) {
      throw new Error("Synthetic report failure");
    }
    if (this.holdReport && this.reportCalls === 1) {
      await new Promise<void>((resolve, reject) => {
        this.releaseReport = resolve;
        signal.addEventListener(
          "abort",
          () => {
            this.signalReportAborted?.();
            reject(new Error("Synthetic report aborted"));
          },
          { once: true }
        );
      });
    }

    const reportContext = context as unknown as ReportContext;
    return JSON.stringify(
      this.reportResolver
        ? this.reportResolver(reportContext)
        : defaultReport(reportContext)
    );
  }
}

let requestSequence = 0;
const servers = new Set<LocalServer>();
const directories: string[] = [];

function nextRequestId(prefix: string): string {
  requestSequence += 1;
  return `${prefix}-${requestSequence}`;
}

async function createWorkspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "interviewall-reports-"));
  directories.push(directory);
  return directory;
}

async function startWorkspace(
  dataDir: string,
  modelGateway: ModelGateway
): Promise<LocalServer> {
  const server = await startServer({
    dataDir,
    modelGateway,
    port: 0
  });
  servers.add(server);
  return server;
}

async function callJson<T>(
  server: LocalServer,
  method: string,
  path: string,
  body?: unknown
): Promise<{ data: T; status: number }> {
  const response = await fetch(`${server.origin}${path}`, {
    body: body === undefined ? undefined : JSON.stringify(body),
    headers:
      body === undefined ? undefined : { "Content-Type": "application/json" },
    method
  });
  return {
    data: (await response.json()) as T,
    status: response.status
  };
}

async function createResume(
  server: LocalServer,
  markdown = "# 合成候选人\n\n- 负责交易系统可靠性"
): Promise<ResumeDetail> {
  const input: CreateResumeRequest = {
    markdown,
    name: "复盘用合成简历",
    requestId: nextRequestId("report-resume")
  };
  const response = await callJson<ResumeDetail>(
    server,
    "POST",
    "/api/resumes",
    input
  );
  expect(response.status).toBe(201);
  return response.data;
}

async function createInterview(
  server: LocalServer,
  resumeId: string
): Promise<Interview> {
  const input: CreateInterviewRequest = {
    jd: "负责合成交易系统的稳定性、容量和故障响应。",
    requestId: nextRequestId("report-interview"),
    resumeId,
    role: "高级 SRE"
  };
  const response = await callJson<Interview>(
    server,
    "POST",
    "/api/interviews",
    input
  );
  expect(response.status).toBe(201);
  return response.data;
}

async function startRound(
  server: LocalServer,
  interviewId: string,
  ignoreHistory = false,
  route = {
    connectionId: "synthetic-report-route",
    model: "synthetic-report-model"
  }
): Promise<RoundDetail> {
  const input: StartRoundRequest = {
    ignoreHistory,
    requestId: nextRequestId("report-round"),
    route
  };
  const response = await callJson<RoundDetail>(
    server,
    "POST",
    `/api/interviews/${interviewId}/rounds`,
    input
  );
  expect(response.status).toBe(201);
  const deadline = Date.now() + 3_000;
  let detail = response.data;
  while (Date.now() < deadline) {
    if (
      detail.status === "awaiting_intro" &&
      detail.currentPrompt?.kind === "intro"
    ) {
      return detail;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    detail = await readRound(server, detail.id);
  }
  throw new Error(`generated intro timed out: ${JSON.stringify(detail)}`);
}

async function answerCurrent(
  server: LocalServer,
  round: RoundDetail,
  text: string
): Promise<RoundDetail> {
  const promptId = round.currentPrompt?.id;
  if (!promptId) {
    throw new Error("Round has no current prompt");
  }
  const input: AnswerRequest = {
    input: { mode: "text" },
    requestId: nextRequestId("report-answer"),
    text
  };
  const response = await callJson<RoundDetail>(
    server,
    "POST",
    `/api/rounds/${round.id}/prompts/${promptId}/answer`,
    input
  );
  expect(response.status).toBe(200);
  const deadline = Date.now() + 3_000;
  let detail = response.data;
  while (Date.now() < deadline) {
    if (detail.currentPrompt !== null || detail.status === "ended") {
      return detail;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    detail = await readRound(server, detail.id);
  }
  throw new Error(`next prompt timed out: ${JSON.stringify(detail)}`);
}

async function skipCurrent(
  server: LocalServer,
  round: RoundDetail
): Promise<RoundDetail> {
  const promptId = round.currentPrompt?.id;
  if (!promptId) {
    throw new Error("Round has no current prompt");
  }
  const response = await callJson<RoundDetail>(
    server,
    "POST",
    `/api/rounds/${round.id}/prompts/${promptId}/skip`,
    { requestId: nextRequestId("report-skip") }
  );
  expect(response.status).toBe(200);
  return response.data;
}

async function finishRound(
  server: LocalServer,
  roundId: string
): Promise<RoundDetail> {
  const response = await callJson<RoundDetail>(
    server,
    "POST",
    `/api/rounds/${roundId}/finish`,
    {
      requestId: nextRequestId("report-finish")
    } satisfies RoundControlRequest
  );
  expect(response.status).toBe(200);
  return response.data;
}

async function readRound(
  server: LocalServer,
  roundId: string
): Promise<RoundDetail> {
  const response = await callJson<RoundDetail>(
    server,
    "GET",
    `/api/rounds/${roundId}`
  );
  expect(response.status).toBe(200);
  return response.data;
}

async function readReport(
  server: LocalServer,
  roundId: string
): Promise<ReportStateResponse> {
  const response = await callJson<ReportStateResponse>(
    server,
    "GET",
    `/api/rounds/${roundId}/report`
  );
  expect(response.status).toBe(200);
  return response.data;
}

async function waitForPersistedReport(
  databasePath: string,
  roundId: string
): Promise<{ status: string; report_json: string | null }> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const database = new DatabaseSync(databasePath);
    try {
      const row = database
        .prepare(`
          SELECT status, report_json
          FROM round_reports
          WHERE round_id = ?
        `)
        .get(roundId) as
        | { status: string; report_json: string | null }
        | undefined;
      if (row?.status === "ready") {
        return row;
      }
    } finally {
      database.close();
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for persisted report");
}

async function waitForReport(
  server: LocalServer,
  roundId: string,
  status: ReportStateResponse["status"]
): Promise<ReportStateResponse> {
  const deadline = Date.now() + 4_000;
  let last: ReportStateResponse | undefined;
  while (Date.now() < deadline) {
    last = await readReport(server, roundId);
    if (last.status === status) {
      return last;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(
    `Report did not reach ${status}; last state: ${JSON.stringify(last)}`
  );
}

function defaultReport(context: ReportContext): unknown {
  return {
    learningPlan: [
      {
        id: "plan_1",
        lookAt: "复盘定位和恢复验证的原始回答",
        practice: "用两分钟重讲一次完整故障处置",
        priority: 1,
        title: "补齐验证闭环",
        verify: "能够说清恢复指标、观测窗口和回滚边界",
        wording: "我先用错误率和延迟确认恢复，再观察十分钟。"
      }
    ],
    questions: context.reportTopicStates.map((topic) => {
      const status = topic.status;
      const answer = context.answers.find(
        (item) => item.topicId === topic.id
      );
      if (status === "answered") {
        const evidence = answer
          ? [
              {
                answerId: answer.id,
                end: answer.text.length,
                quote: answer.text,
                start: 0
              }
            ]
          : [];
        return {
          dimensions: [
            {
              evidence,
              id: "technical_accuracy",
              reason: "回答给出了定位步骤。",
              score: 4
            },
            {
              evidence,
              id: "depth_tradeoffs",
              reason: "取舍说明还可以更具体。",
              score: 4
            }
          ],
          evidence,
          gaps: [],
          improvements: ["补充恢复验证的具体指标。"],
          referenceAnswer: null,
          score: 4,
          strengths: ["先定位变更再判断恢复。"],
          topicId: topic.id
        };
      }
      if (status === "skipped") {
        return {
          dimensions: [],
          evidence: answer
            ? [
                {
                  answerId: answer.id,
                  quote: answer.text,
                  start: 0,
                  end: answer.text.length
                }
              ]
            : [],
          gaps: ["缺少跨团队协调和结果验证"],
          improvements: ["按目标、分歧、决策和验证重讲。"],
          referenceAnswer:
            "先说共同目标，再说明分歧、你的决策、对方动作和最终验证。",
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
    }),
    version: 1
  };
}

async function createCoreRound(
  server: LocalServer,
  interviewId: string
): Promise<{
  firstAnswerText: string;
  round: RoundDetail;
}> {
  const round = await startRound(server, interviewId);
  const afterIntro = await answerCurrent(
    server,
    round,
    "八年合成交易系统 SRE 经验，负责容量和故障处置。"
  );
  const firstAnswerText = "😀我会先定位最近一次变更，然后核对恢复指标。";
  const afterFirst = await answerCurrent(server, afterIntro, firstAnswerText);
  const topicTwo = await readRound(server, afterFirst.id);
  const afterSkip = await skipCurrent(server, topicTwo);
  const ended = await finishRound(server, afterSkip.id);
  expect(ended.status).toBe("ended");
  return { firstAnswerText, round: ended };
}

afterEach(async () => {
  await Promise.all([...servers].map((server) => server.close()));
  servers.clear();
  await Promise.all(
    directories.splice(0).map((directory) =>
      rm(directory, { force: true, maxRetries: 3, recursive: true, retryDelay: 50 })
    )
  );
});

describe("round reports", () => {
  it("scores an introduction-only round separately and verifies its evidence", async () => {
    const model = new ScenarioModel();
    model.reportResolver = (context) => ({
      ...(defaultReport(context) as object),
      introduction: {
        strengths: ["职责明确"], improvements: ["补充指标"],
        answerScores: [{answerId:context.answers[0]!.id, dimensions:[
          {id:"intro_fit", score:4, reason:"职责匹配", quote:"容量治理"},
          {id:"intro_structure", score:5, reason:"无效证据", quote:"不存在的文字"},
          {id:"communication", score:1, reason:"正式题维度", quote:"容量治理"}
        ]}],
        evidence: [{ answerId: context.answers[0]!.id, quote: "容量治理" }]
      }
    });
    const workspace = await startWorkspace(await createWorkspace(), model);
    const resume = await createResume(workspace);
    const interview = await createInterview(workspace, resume.id);
    const round = await startRound(workspace, interview.id);
    await answerCurrent(workspace, round, "😀负责容量治理。");
    await finishRound(workspace, round.id);
    const { report } = await waitForReport(workspace, round.id, "ready");
    expect(report!.summary.averageScore).toBeNull();
    expect(report!.introduction.question?.score).toBe(4);
    expect(report!.introduction.question?.dimensions).toHaveLength(1);
    expect(report!.summary.coverage.scoredQuestions).toBe(0);
    expect(report!.introduction.evidence).toEqual([
      expect.objectContaining({ quote: "容量治理", start: 4, end: 8 })
    ]);
  });

  it("scores, recommends and polishes the opening separately on an existing report", async () => {
    const model = new ScenarioModel();
    const server = await startWorkspace(await createWorkspace(), model);
    const resume = await createResume(server);
    const interview = await createInterview(server, resume.id);
    const { round } = await createCoreRound(server, interview.id);
    const { report } = await waitForReport(server, round.id, "ready");
    const { answerId, answerText } = report!.introduction;
    const base = "/api/rounds/" + round.id + "/report/";
    const post = (action: string, body: object = {topicId:"__intro__"}) =>
      callJson<any>(server, "POST", base + action, body);
    expect(report!.introduction.question?.prompts[0]).toMatchObject({answerId, answerText, kind:"intro"});
    model.reportResolver = () => ({answerScores:[{answerId, dimensions:[
      {id:"intro_structure", score:4, reason:"重点明确", quote:answerText}
    ]}]});
    const scored = await post("scores");
    expect(scored.status).toBe(200);
    expect(scored.data.report.introduction.question.score).toBe(4);
    expect(scored.data.report.summary).toEqual(report!.summary);
    model.reportResolver = () => ({
      analyses:{[answerId!]:{strengths:["职责明确"], improvements:[], gaps:["量化成果"]}},
      recommendations:{[answerId!]:"大家好，我主要负责交易系统的稳定性。"}
    });
    expect((await post("recommendations")).status).toBe(200);
    const start = await post("polish", {answerId, action:"start", requestId:"intro-start", revision:0, baseVersion:0});
    expect(start.status).toBe(200);
    expect(start.data.polish.versions[0].text).toContain("大家好");
    const saved = (await readReport(server, round.id)).report!;
    expect(saved.introduction.question?.prompts[0].polish?.revision).toBe(1);
    expect(saved.questions).toEqual(report!.questions);
    expect(saved.summary).toEqual(report!.summary);
  });

  it("aggregates dimensions, answers and topics with equal weight at each level", async () => {
    const model = new ScenarioModel();
    model.askFollowUp = true;
    model.reportResolver = context => {
      const draft = defaultReport(context) as { questions: Record<string, unknown>[] };
      for (const [i, q] of draft.questions.entries()) {
        q.answerScores = context.answers.filter(a => a.topicId === q.topicId).map((a, j) => ({
          answerId: a.id, dimensions: [
            { id: "technical_accuracy", score: i ? 5 : j ? 3 : 2, reason: "技术", quote: a.text },
            { id: "communication", score: i ? 5 : j ? 5 : 2, reason: "表达", quote: a.text }
          ]
        }));
      }
      return draft;
    };
    const workspace = await startWorkspace(await createWorkspace(), model);
    const resume = await createResume(workspace);
    const interview = await createInterview(workspace, resume.id);
    let round = await startRound(workspace, interview.id);
    for (const answer of ["从事运维", "先看变更记录", "检查恢复指标", "确认故障影响"]) {
      round = await answerCurrent(workspace, round, answer);
    }
    await finishRound(workspace, round.id);
    const { report } = await waitForReport(workspace, round.id, "ready");
    const call = model.calls.find(c => c.purpose === "report")!;
    expect(JSON.parse(call.messages[1]!.content).requestId).toBe(call.requestId);
    expect(call.messages[1]!.content.match(/先看变更记录/g)).toHaveLength(1);
    const [first, second] = report!.questions;
    expect(first.prompts.map((p: { score: number }) => p.score)).toEqual([2, 4]);
    expect(first.prompts[1].dimensions[0].evidence[0].quote).toBe("检查恢复指标");
    expect(first.dimensions[0].score).toBe(2.5);
    expect(first.score).toBe(3);
    expect(second.score).toBe(5);
    expect(report!.summary.averageScore).toBe(4);
    expect(report!.summary.coverage.scoredQuestions).toBe(2);
    expect(report!.scores.map((q: { score: number }) => q.score)).toEqual([3, 5]);
  });

  it("backfills legacy scores only on request and rejects mismatched evidence", async () => {
    const model = new ScenarioModel();
    const workspace = await startWorkspace(await createWorkspace(), model);
    const resume = await createResume(workspace);
    const interview = await createInterview(workspace, resume.id);
    const { round, firstAnswerText } = await createCoreRound(workspace, interview.id);
    const { report } = await waitForReport(workspace, round.id, "ready");
    const { topicId, answerId } = report!.questions[0];
    const score = () => callJson<ReportStateResponse>(workspace, "POST",
      "/api/rounds/" + round.id + "/report/scores", { topicId });
    const respond = (quote: string) => ({ answerScores: [{ answerId, dimensions: [
      { id: "communication", score: 4.5, reason: "表达清楚", quote }
    ] }] });
    model.reportResolver = () => respond("八年合成交易系统");
    expect((await score()).status).toBe(502);
    expect((await readReport(workspace, round.id)).report!.summary).toEqual(report!.summary);
    model.reportResolver = () => respond(firstAnswerText);
    const [a,b] = await Promise.all([score(), score()]);
    expect(a.status).toBe(200);
    expect(b.data.report!.questions[0].prompts[0].score).toBe(4.5);
    expect(a.data.report!.summary.averageScore).toBe(4.5);
    expect(a.data.report!.learningPlan).toEqual(report!.learningPlan);
    expect((await score()).status).toBe(200);
    expect(model.reportCalls).toBe(3);
  });

  it("keeps practice isolated by answer and validates evidence before saving or replaying", async () => {
    const model = new ScenarioModel();
    const server = await startWorkspace(await createWorkspace(), model);
    const resume = await createResume(server);
    const interview = await createInterview(server, resume.id);
    const {round} = await createCoreRound(server, interview.id);
    const {report} = await waitForReport(server, round.id, "ready");
    const url = "/api/rounds/" + round.id + "/report/practice";
    const answerId = report!.questions[0].answerId!;
    const input = {answerId,requestId:"practice-1",text:"我做了容量验证",inputMode:"text",elapsedMs:3500};
    const send = (overrides = {}) => callJson<any>(server,"POST",url,{...input,...overrides});
    const read = (id:string) => callJson<any>(server,"GET",url+"?answerId="+id);
    expect((await send({text:"  "})).status).toBe(400);
    expect((await send({answerId:"missing"})).status).toBe(400);
    expect((await send({text:"证据不存在"})).status).toBe(502);
    expect((await read(answerId)).data).toEqual([]);
    const [a,b] = await Promise.all([send(),send()]);
    expect(a.status).toBe(200);
    expect(b.data).toEqual(a.data);
    expect(a.data).toMatchObject({...input,score:4,dimensions:[{evidence:[{start:3,end:7,quote:"容量验证"}]}]});
    expect((await send()).data).toEqual(a.data);
    expect((await send({text:"修改后容量验证"})).status).toBe(409);
    expect((await send({requestId:"practice-2",inputMode:"voice"})).status).toBe(200);
    const intro = report!.introduction.answerId!;
    expect((await read(intro)).data).toEqual([]);
    expect((await send({requestId:"practice-3",answerId:intro})).data.dimensions[0].label).toBe("岗位匹配度");
    expect((await read(answerId)).data).toHaveLength(2);
    expect((await readReport(server,round.id)).report).toEqual(report);
    const calls = model.calls.filter(c=>c.purpose==="practice");
    expect(calls).toHaveLength(4);
    expect(calls[0].conversationId).toBe(model.calls.find(c=>c.purpose==="intro")!.conversationId);
  });

  it("follows the new default on existing rounds and completed reports without rewriting the past", async () => {
    const model = new ScenarioModel();
    const dir = await createWorkspace();
    const server = await startWorkspace(dir, model);
    const interview = await createInterview(server, (await createResume(server)).id);
    const active = await startRound(server, interview.id);
    const select = async (name: string) => {
      const route = {connectionId:"mock-agent", model:name};
      expect((await callJson(server, "PUT", "/api/settings/connections/mock-agent", {
        kind:"dsh", name:"Fixture", defaultModel:name, models:[name]
      })).status).toBe(200);
      expect((await callJson(server, "PUT", "/api/settings/default", {route})).status).toBe(200);
      return route;
    };
    const next = await select("next-model");
    const offset = model.calls.length;
    const topic = await answerCurrent(server, active, "合成候选人负责容量治理。");
    const answered = await answerCurrent(server, topic, "我会先定位最近一次变更，然后核对恢复指标。");
    await finishRound(server, answered.id);
    const { report } = await waitForReport(server, active.id, "ready");
    expect(model.calls.slice(offset).map(call => call.route)).toEqual(model.calls.slice(offset).map(() => next));
    expect(report!.model.assessmentModel).toEqual(next);
    expect((await readRound(server, active.id)).routeHistory.map(change => change.toRoute)).toEqual([next]);
    const latest = await select("latest-model");
    await server.close();
    servers.delete(server);
    const reopened = await startWorkspace(dir, model);
    const answerId = report!.questions[0].answerId;
    const result = await callJson(reopened, "POST", "/api/rounds/"+active.id+"/report/polish", {
      answerId, action:"start", revision:0, baseVersion:0, requestId:"new-default"
    });
    expect(result.status).toBe(200);
    expect(model.calls.at(-1)).toMatchObject({route:latest,conversationId:active.conversationId});
    expect((await readReport(reopened, active.id)).report!.model.assessmentModel).toEqual(next);
  });

  it("polishes in the original session with immutable versions, adoption and persisted history", async () => {
    const model = new ScenarioModel();
    const dir = await createWorkspace();
    const server = await startWorkspace(dir, model);
    const resume = await createResume(server);
    const interview = await createInterview(server, resume.id);
    const { round, firstAnswerText } = await createCoreRound(server, interview.id);
    const { report } = await waitForReport(server, round.id, "ready");
    const { answerId, topicId, prompts } = report!.questions[0];
    const path = "/api/rounds/" + round.id + "/report/polish";
    const send = (action: string, revision: number, baseVersion: number, text = "", requestId = nextRequestId("polish")) =>
      callJson<any>(server, "POST", path, { answerId, action, text, revision, baseVersion, requestId });
    const [a, b] = await Promise.all([send("start",0,0,"","same"), send("start",0,0,"","same")]);
    expect(a.status).toBe(200);
    expect(b.data).toEqual(a.data);
    expect(a.data.polish.questions).toEqual(["如何判断恢复？"]);
    expect(a.data.polish.versions[0].version).toBe(1);
    expect((await send("start",0,0,"","same")).data).toEqual(a.data);
    expect((await send("refine",1,1,"  ")).status).toBe(400);
    const refined = await send("refine",1,1,"以错误率为准");
    expect(refined.status).toBe(200);
    expect(refined.data.polish.versions).toEqual(a.data.polish.versions);
    expect(refined.data.polish.versions[0].text).toBe(firstAnswerText);
    expect(refined.data.polish.messages.map((m: any) => m.role)).toEqual(["assistant","user","assistant"]);
    expect(refined.data.polish.messages.map((m: any) => m.version)).toEqual([1, 1, 1]);
    const legacy = structuredClone(refined.data.polish);
    legacy.messages[2].version = 2;
    expect(polishConversation(legacy).map(m => m.version)).toEqual([1, 2, 2]);
    expect(legacy.messages[1].version).toBe(1);
    expect(refined.data.polish.messages[0].questions).toEqual(["如何判断恢复？"]);
    expect((await send("edit",2,1," " + firstAnswerText + " ")).status).toBe(400);
    const edited = await send("edit",2,1,"手动修改后的回答");
    expect(edited.data.polish.versions[1]).toMatchObject({baseVersion:1,source:"manual"});
    expect((await send("edit",2,1,"过期编辑")).status).toBe(409);
    expect((await send("adopt",3,99)).status).toBe(400);
    expect((await send("adopt",3,2)).data.recommendedAnswer).toBe("手动修改后的回答");
    const calls = model.calls.filter(c => String(c.purpose) === "polish");
    expect(calls).toHaveLength(3);
    expect(calls.every(c => c.conversationId === round.conversationId)).toBe(true);
    expect(JSON.parse(calls[2]!.messages[1]!.content)).toMatchObject({
      task:"analyze_answer", baseVersion:2, baseAnswer:"手动修改后的回答", history:[], questions:[]
    });
    expect(calls[0]!.requestId).not.toBe(calls[1]!.requestId);
    expect(JSON.parse(calls[1]!.messages[1]!.content)).toMatchObject({
      task:"coach_question", requestId:calls[1]!.requestId, roundId:round.id, topicId,
      answerId,promptId:prompts[0].id,baseVersion:1,answerText:firstAnswerText
    });
    expect((await send("analyze",4,2)).status).toBe(409);
    const manual = edited;
    expect(manual.status).toBe(200);
    expect(manual.data.polish.versions).toHaveLength(2);
    expect(manual.data.polish.messages.at(-1)).toMatchObject({ version: 2, role: "assistant" });
    expect(manual.data.polish.versions[1].text).toBe("手动修改后的回答");
    expect(manual.data.polish.versions[1].analysis.strengths).toEqual(["验证路径清楚"]);
    const chat = await send("refine",4,2,"如何验证？");
    expect(chat.data.polish.versions).toEqual(manual.data.polish.versions);
    expect(JSON.parse(model.calls.at(-1)!.messages[1]!.content)).toMatchObject({
      baseAnswer:"手动修改后的回答", baseVersion:2, analysis:{strengths:["验证路径清楚"]},
      history:[{version:2, role:"assistant"}]
    });
    model.wrongPolishId = true;
    expect((await send("edit",5,2,"不应生成新版本")).status).toBe(502);
    model.wrongPolishId = false;
    const branch = await send("refine",5,1,"重新从第一版补充");
    expect(branch.status).toBe(200);
    const context = JSON.parse(model.calls.at(-1)!.messages[1]!.content);
    expect(context.history.map((m: any) => m.version)).toEqual([1,1,1]);
    expect(context.questions).toEqual(["如何判断恢复？"]);
    expect(context.baseAnswer).toBe(a.data.polish.versions[0].text);
    expect(JSON.stringify(context)).not.toContain("手动修改后的回答");
    await server.close();
    servers.delete(server);
    const restarted = await startWorkspace(dir,model);
    const saved = (await readReport(restarted,round.id)).report!;
    expect(saved.questions[0].prompts[0]).toMatchObject({
      answerText:firstAnswerText,recommendedAnswer:"手动修改后的回答",polish:{revision:6,adoptedVersion:2}
    });
    expect(saved.scores).toEqual(report!.scores);
    expect(saved.summary).toEqual(report!.summary);
  });

  it("rejects foreign answer ids and misdirected polish output, preserving per-turn isolation", async () => {
    const model = new ScenarioModel();
    model.askFollowUp = true;
    const server = await startWorkspace(await createWorkspace(),model);
    const resume = await createResume(server);
    const interview = await createInterview(server,resume.id);
    let round = await startRound(server,interview.id);
    for (const text of ["负责稳定性", "先看变更", "观察错误率"]) round = await answerCurrent(server,round,text);
    await finishRound(server,round.id);
    const { report } = await waitForReport(server,round.id,"ready");
    const prompts = report!.questions[0].prompts;
    const send = (answerId:string) => callJson<any>(server,"POST","/api/rounds/"+round.id+"/report/polish",{
      action:"start",requestId:nextRequestId("polish"),answerId,revision:0,baseVersion:0
    });
    expect((await send("foreign")).status).toBe(400);
    model.wrongPolishId = true;
    expect((await send(prompts[0].answerId)).status).toBe(502);
    model.wrongPolishId = false;
    expect((await send(prompts[1].answerId)).status).toBe(200);
    const saved = (await readReport(server,round.id)).report!;
    expect(saved.questions[0].prompts[0].polish).toBeUndefined();
    expect(saved.questions[0].prompts[1].polish.revision).toBe(1);
  });

  it("seeds V1 from a saved recommendation and protects an adopted answer from later analysis", async () => {
    const model = new ScenarioModel();
    const server = await startWorkspace(await createWorkspace(), model);
    const resume = await createResume(server);
    const interview = await createInterview(server, resume.id);
    const { round } = await createCoreRound(server, interview.id);
    const { report } = await waitForReport(server, round.id, "ready");
    const { answerId, topicId } = report!.questions[0];
    const base = "/api/rounds/" + round.id + "/report/";
    model.reportResolver = () => ({
      analyses: { [answerId]: { strengths: ["定位明确"], improvements: [], gaps: [] } },
      recommendations: { [answerId]: "已生成的推荐原稿" }
    });
    const analyze = () => callJson<any>(server, "POST", base + "recommendations", {topicId});
    expect((await analyze()).status).toBe(200);
    const send = (action:string,revision:number,baseVersion:number) => callJson<any>(server,"POST",base+"polish",{
      action, revision, baseVersion, requestId:nextRequestId("polish"), answerId, text:"补充我的验证经验"
    });
    expect((await send("start",0,0)).data.polish.versions[0].text).toBe("已生成的推荐原稿");
    const refined = await send("refine",1,1);
    expect(refined.data.recommendedAnswer).toBe("已生成的推荐原稿");
    expect(refined.data.polish.versions).toHaveLength(1);
    const edited = await send("edit",2,1);
    expect((await send("adopt",3,2)).status).toBe(200);
    expect((await analyze()).data.recommendations[answerId]).toBe(edited.data.polish.versions[1].text);
  });

  it("uses saved analysis after a failed rewrite without repeating analysis", async () => {
    const model = new ScenarioModel();
    const text = "我会先核对最近变更，再用错误率验证恢复情况。";
    const workspace = await startWorkspace(await createWorkspace(), model);
    const resume = await createResume(workspace);
    const interview = await createInterview(workspace, resume.id);
    const { round, firstAnswerText } = await createCoreRound(workspace, interview.id);
    const { report } = await waitForReport(workspace, round.id, "ready");
    const { topicId, answerId } = report!.questions[0];
    const generate = () => callJson(workspace, "POST",
      "/api/rounds/" + round.id + "/report/recommendations", { topicId });
    model.reportResolver = () => { throw new ModelDeadlineError(300_000); };
    const timeout = await generate();
    expect(timeout.status).toBe(502);
    expect(timeout.data).toMatchObject({
      error: { message: expect.stringMatching(/回答分析超时.*300 秒/) }
    });
    model.reportResolver = () => ({
      analyses: { [answerId]: { strengths: ["先查变更"], improvements: [], gaps: ["验证恢复指标"] } }
    });
    expect((await generate()).status).toBe(502);
    expect((await readReport(workspace, round.id)).report!.questions[0].prompts[0].analysis.gaps).toEqual(["验证恢复指标"]);
    model.reportResolver = () => ({ recommendations: { [answerId]: text } });
    expect((await generate()).status).toBe(200);
    expect(model.reportCalls).toBe(5);
    expect(JSON.parse(model.calls.at(-1)!.messages[1]!.content).prompts[0]).toMatchObject({
      answerText: firstAnswerText, analysis: { gaps: ["验证恢复指标"] }
    });
    expect((await readReport(workspace, round.id)).report!.questions[0].prompts[0]).toMatchObject({
      recommendedAnswer: text, analysis: { gaps: ["验证恢复指标"] }
    });
  });

  it("stores only matching recommendations and fills old reports without rescoring", async () => {
    const model = new ScenarioModel();
    const workspace = await startWorkspace(await createWorkspace(), model);
    const resume = await createResume(workspace);
    const interview = await createInterview(workspace, resume.id);
    const { round, firstAnswerText } = await createCoreRound(workspace, interview.id);
    const { report } = await waitForReport(workspace, round.id, "ready");
    const { topicId, answerId } = report!.questions[0];
    const generate = (id = topicId) => callJson(workspace, "POST",
      "/api/rounds/" + round.id + "/report/recommendations", { topicId: id });
    expect((await generate(report!.questions[1].topicId)).status).toBe(400);
    model.reportResolver = () => ({ recommendations: { unrelated: "忽略" } });
    expect((await generate()).status).toBe(502);
    const text = "我会先排查最近变更，再核对关键指标是否恢复。";
    model.reportResolver = () => ({ recommendations: { [answerId]: text } });
    expect((await generate()).status).toBe(502);
    const feedback = {
      strengths: ["能先核对变更"], gaps: ["回滚边界"],
      improvements: [
        { text: "明确恢复指标", quote: "核对恢复指标" },
        { text: "给出停止条件", quote: "未说过这句话" }
      ]
    };
    model.reportResolver = () => ({
      recommendations: { [answerId]: text, unrelated: "忽略" },
      analyses: { [answerId]: feedback, unrelated: feedback }
    });
    const [a, b] = await Promise.all([generate(), generate()]);
    const start = firstAnswerText.indexOf("核对恢复指标");
    const analysis = { ...feedback, improvements: [
      { text: "明确恢复指标", evidence: { answerId, start, end: start + 6, quote: "核对恢复指标" } },
      { text: "给出停止条件", evidence: null }
    ] };
    expect(a.data).toEqual({ recommendations: { [answerId]: text }, analyses: { [answerId]: analysis } });
    expect(b.data).toEqual(a.data);
    expect((await generate()).data).toEqual(a.data);
    expect(model.reportCalls).toBe(5);
    expect(model.calls.at(-1)!.messages[1]!.content).toContain(firstAnswerText);
    const saved = (await readReport(workspace, round.id)).report!;
    expect(saved.questions[0].prompts[0]).toMatchObject({ answerText: firstAnswerText, recommendedAnswer: text, analysis });
    expect(saved.scores).toEqual(report!.scores);
  });

  it("scores only answered main questions and reports skipped gaps without a numeric score", async () => {
    const model = new ScenarioModel();
    const workspace = await startWorkspace(await createWorkspace(), model);
    const resume = await createResume(workspace);
    const interview = await createInterview(workspace, resume.id);
    const { firstAnswerText, round } = await createCoreRound(
      workspace,
      interview.id
    );

    const state = await waitForReport(workspace, round.id, "ready");
    const report = state.report!;
    expect(report.summary).toMatchObject({
      averageScore: 4,
      coverage: {
        plannedTopics: 6,
        ratio: 1 / 6,
        scoredQuestions: 1
      }
    });
    expect(report.scores).toEqual([
      expect.objectContaining({ score: 4, topicId: "topic_1" })
    ]);
    expect(report.questions).toHaveLength(6);
    expect(report.questions[0]).toMatchObject({
      answerText: firstAnswerText,
      score: 4,
      status: "answered",
      topicId: "topic_1"
    });
    expect(report.questions[1]).toMatchObject({
      gaps: ["缺少跨团队协调和结果验证"],
      score: null,
      status: "skipped",
      topicId: "topic_2"
    });
    expect(report.questions[1].referenceAnswer).toContain("共同目标");
    expect(report.questions.slice(2).every((question: any) => question.score === null))
      .toBe(true);
    expect(report.model.assessmentModel).toEqual({
      connectionId: "synthetic-report-route",
      model: "synthetic-report-model"
    });
    expect(report.model.interviewModels).toContainEqual({
      connectionId: "synthetic-report-route",
      model: "synthetic-report-model"
    });
  });

  it("excludes unsupported question scores while retaining valid dimension-backed scores", async () => {
    const model = new ScenarioModel();
    model.reportResolver = (context) => {
      const answerByTopic = new Map(
        context.answers.map((answer) => [answer.topicId, answer] as const)
      );
      const evidence = (topicId: string) => {
        const answer = answerByTopic.get(topicId)!;
        return [
          {
            answerId: answer.id,
            end: answer.text.length,
            quote: answer.text,
            start: 0
          }
        ];
      };
      return {
        learningPlan: [
          {
            id: "plan_1",
            lookAt: "核对可验证引文",
            practice: "重讲有证据的回答",
            priority: 1,
            title: "保留证据边界",
            verify: "每个题分都有同主题引文",
            wording: "这个结论来自我提交的原话。"
          }
        ],
        questions: context.reportTopicStates.map((topic) => {
          if (topic.id === "topic_1") {
            return {
              dimensions: [
                {
                  evidence: evidence(topic.id),
                  id: "technical_accuracy",
                  reason: "有完整的同主题依据。",
                  score: 4
                }
              ],
              evidence: [],
              gaps: [],
              improvements: ["继续量化结果。"],
              referenceAnswer: null,
              score: 4,
              strengths: ["证据完整。"],
              topicId: topic.id
            };
          }
          if (topic.id === "topic_2") {
            return {
              dimensions: [],
              evidence: [
                {
                  answerId: answerByTopic.get(topic.id)!.id,
                  end: 20,
                  quote: "这段文字并不存在于原始回答",
                  start: 0
                }
              ],
              gaps: [],
              improvements: ["保留有价值的改进建议。"],
              referenceAnswer: null,
              score: 5,
              strengths: ["题级反馈仍然可读。"],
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
        }),
        version: 1
      };
    };
    const workspace = await startWorkspace(await createWorkspace(), model);
    const resume = await createResume(workspace);
    const interview = await createInterview(workspace, resume.id);
    let round = await startRound(workspace, interview.id);
    round = await answerCurrent(workspace, round, "用于报告评分的合成自我介绍。");
    round = await readRound(workspace, round.id);
    round = await answerCurrent(workspace, round, "可验证的第一题回答。");
    round = await readRound(workspace, round.id);
    round = await answerCurrent(workspace, round, "只有伪造引文的第二题回答。");
    round = await finishRound(workspace, round.id);

    const state = await waitForReport(workspace, round.id, "ready");
    const report = state.report!;
    expect(report.summary).toMatchObject({
      averageScore: 4,
      coverage: {
        plannedTopics: 6,
        ratio: 1 / 6,
        scoredQuestions: 1
      }
    });
    expect(report.questions.find((item: { topicId: string }) => item.topicId === "topic_2")).toMatchObject({
      evidence: [],
      improvements: ["保留有价值的改进建议。"],
      notes: expect.arrayContaining([expect.stringContaining("可验证证据")]),
      score: null
    });
    expect(report.questions.find((item: { topicId: string }) => item.topicId === "topic_1")).toMatchObject({
      dimensions: [
        expect.objectContaining({
          evidence: [
            expect.objectContaining({ quote: "可验证的第一题回答。" })
          ],
          id: "technical_accuracy"
        })
      ],
      evidence: [],
      score: 4
    });
    expect(report.scores.map((item: { topicId: string }) => item.topicId)).toEqual(["topic_1"]);
  });

  it("orders and truncates six valid learning actions into priorities 1 through 3", async () => {
    const model = new ScenarioModel();
    const actions = Array.from({ length: 6 }, (_, index) => {
      const priority = index + 1;
      return {
        id: `plan_${priority}`,
        lookAt: `观察行动 ${priority}`,
        practice: `练习行动 ${priority}`,
        priority,
        title: `行动 ${priority}`,
        verify: `验证行动 ${priority}`,
        wording: `复述行动 ${priority}`
      };
    });
    model.reportResolver = (context) => {
      const base = defaultReport(context) as {
        learningPlan: unknown[];
      };
      base.learningPlan = [
        actions[5],
        actions[1],
        actions[4],
        actions[0],
        actions[3],
        actions[2]
      ];
      return base;
    };
    const workspace = await startWorkspace(await createWorkspace(), model);
    const resume = await createResume(workspace);
    const interview = await createInterview(workspace, resume.id);
    const { round } = await createCoreRound(workspace, interview.id);

    const state = await waitForReport(workspace, round.id, "ready");
    expect(state.report?.questions).toHaveLength(6);
    expect(state.report?.summary.averageScore).toBe(4);
    expect(state.report?.learningPlan).toHaveLength(3);
    expect(
      state.report?.learningPlan.map(
        (action: { id: string; priority: number; title: string }) => ({
          id: action.id,
          priority: action.priority,
          title: action.title
        })
      )
    ).toEqual([
      { id: "plan_1", priority: 1, title: "行动 1" },
      { id: "plan_2", priority: 2, title: "行动 2" },
      { id: "plan_3", priority: 3, title: "行动 3" }
    ]);
    const reportPrompt = model.calls.find(
      (call) => call.purpose === "report"
    )?.messages[0]?.content;
    expect(reportPrompt).toContain(
      "Return between 1 and 3 learningPlan actions"
    );
    expect(reportPrompt).toContain("keep the output concise");
  });

  it("marks coverage pending when finishing before a topic plan exists", async () => {
    const model = new ScenarioModel();
    model.reportResolver = (context) => {
      expect(context.reportTopicStates).toEqual([]);
      return {
        learningPlan: [
          {
            id: "plan_pending",
            lookAt: "先正常完成自我介绍",
            practice: "提交一段与岗位相关的自我介绍",
            priority: 1,
            title: "先建立题量计划",
            verify: "下一轮能看到六个主题",
            wording: "接下来请允许我用一分钟介绍相关经历。"
          }
        ],
        questions: [],
        version: 1
      };
    };
    const workspace = await startWorkspace(await createWorkspace(), model);
    const resume = await createResume(workspace);
    const interview = await createInterview(workspace, resume.id);
    const round = await startRound(workspace, interview.id);
    await finishRound(workspace, round.id);

    const state = await waitForReport(workspace, round.id, "ready");
    expect(state.report?.summary.coverage).toEqual({
      plannedTopics: null,
      ratio: null,
      scoredQuestions: 0
    });
    expect(state.report?.summary.averageScore).toBeNull();
    expect(state.report?.questions).toEqual([]);
  });

  it("accepts exact UTF-16 evidence spans and downgrades forged, ambiguous, or out-of-topic evidence", async () => {
    const model = new ScenarioModel();
    let firstAnswerId = "";
    let secondAnswerId = "";
    let validStart = 0;
    let validEnd = 0;
    const firstAnswerText = "ababa。前文。重复证据。😀 重复证据。";
    const secondAnswerText = "我用团队目标拆解分歧，并让双方共同验证结果。";

    model.reportResolver = (context) => {
      const firstAnswer = context.answers.find(
        (answer) => answer.topicId === "topic_1"
      )!;
      const secondAnswer = context.answers.find(
        (answer) => answer.topicId === "topic_2"
      )!;
      firstAnswerId = firstAnswer.id;
      secondAnswerId = secondAnswer.id;
      validStart = firstAnswer.text.lastIndexOf("重复证据");
      validEnd = validStart + "重复证据".length;
      const base = defaultReport(context) as {
        learningPlan: unknown[];
        questions: Array<Record<string, any>>;
        version: number;
      };
      const first = base.questions.find(
        (question) => question.topicId === "topic_1"
      )!;
      const second = base.questions.find(
        (question) => question.topicId === "topic_2"
      )!;
      first.score = 4;
      first.evidence = [
        {
          answerId: firstAnswer.id,
          end: validEnd,
          quote: "重复证据",
          start: validStart
        },
        {
          answerId: firstAnswer.id,
          end: 999,
          quote: "重复证据",
          start: 998
        },
        {
          answerId: firstAnswer.id,
          quote: "不存在的引文"
        },
        {
          answerId: "answer_forged",
          quote: "伪造回答"
        },
        {
          answerId: firstAnswer.id,
          quote: "重复证据"
        },
        {
          answerId: secondAnswer.id,
          end: 4,
          quote: secondAnswer.text.slice(0, 4),
          start: 0
        },
        {
          answerId: firstAnswer.id,
          quote: "aba"
        }
      ];
      const validDimensionEvidence = [
        {
          answerId: firstAnswer.id,
          end: validEnd,
          quote: "重复证据",
          start: validStart
        }
      ];
      first.dimensions = [
        {
          evidence: validDimensionEvidence,
          id: "technical_accuracy",
          reason: "事实和步骤准确。",
          score: 5
        },
        {
          evidence: validDimensionEvidence,
          id: "communication",
          reason: "表达清楚。",
          score: 2
        },
        {
          evidence: [
            {
              answerId: firstAnswer.id,
              end: 999,
              quote: "不存在",
              start: 998
            }
          ],
          id: "depth_tradeoffs",
          reason: "证据不存在的取舍判断。",
          score: 5
        }
      ];
      second.score = 2;
      second.evidence = [
        {
          answerId: secondAnswer.id,
          end: secondAnswer.text.length,
          quote: secondAnswer.text,
          start: 0
        }
      ];
      second.dimensions = [
        {
          evidence: [
            {
              answerId: secondAnswer.id,
              end: secondAnswer.text.length,
              quote: secondAnswer.text,
              start: 0
            }
          ],
          id: "technical_accuracy",
          reason: "技术细节有限。",
          score: 3
        },
        {
          evidence: [],
          id: "communication",
          reason: "无效维度分。",
          score: 9
        }
      ];
      const unasked = base.questions.find(
        (question) => question.topicId === "topic_3"
      )!;
      unasked.dimensions = [
        {
          evidence: [],
          id: "communication",
          reason: "未作答题不应保留维度分。",
          score: 5
        }
      ];
      return base;
    };

    const workspace = await startWorkspace(await createWorkspace(), model);
    const resume = await createResume(workspace);
    const interview = await createInterview(workspace, resume.id);
    let round = await startRound(workspace, interview.id);
    round = await answerCurrent(
      workspace,
      round,
      "八年合成交易系统 SRE 经验。"
    );
    round = await answerCurrent(workspace, round, firstAnswerText);
    round = await answerCurrent(workspace, round, secondAnswerText);
    await finishRound(workspace, round.id);

    const state = await waitForReport(workspace, round.id, "ready");
    const report = state.report!;
    expect(firstAnswerId).not.toBe("");
    expect(secondAnswerId).not.toBe("");
    expect(report.summary.averageScore).toBe(3);
    expect(report.summary.coverage).toMatchObject({
      plannedTopics: 6,
      scoredQuestions: 2
    });
    expect(report.summary.dimensions).toEqual([
      {
        averageScore: 4,
        id: "technical_accuracy",
        label: "技术准确性",
        scoredQuestions: 2
      },
      {
        averageScore: 2,
        id: "communication",
        label: "表达",
        scoredQuestions: 1
      }
    ]);
    expect(report.questions[0].evidence).toEqual([
      {
        answerId: firstAnswerId,
        end: validEnd,
        quote: "重复证据",
        start: validStart
      }
    ]);
    expect(report.questions[0].notes.length).toBeGreaterThan(0);
    expect(report.questions[0].notes.join(" ")).toContain("题级");
    expect(report.questions[0].notes.join(" ")).toContain(
      "证据不存在的取舍判断"
    );
    expect(
      report.questions[0].dimensions.some(
        (dimension: { id: string }) => dimension.id === "depth_tradeoffs"
      )
    ).toBe(false);
    expect(report.questions[2].score).toBeNull();
    expect(report.questions[2].dimensions).toEqual([]);
  });

  it("persists failure and retries the same ended round report", async () => {
    const model = new ScenarioModel();
    model.failReportAttempts = 1;
    const workspace = await startWorkspace(await createWorkspace(), model);
    const resume = await createResume(workspace);
    const interview = await createInterview(workspace, resume.id);
    const { round } = await createCoreRound(workspace, interview.id);

    const failed = await waitForReport(workspace, round.id, "failed");
    expect(failed).toMatchObject({
      attempt: 1,
      lastError: "REPORT_GENERATION_FAILED"
    });

    const retried = await callJson<ReportStateResponse>(
      workspace,
      "POST",
      `/api/rounds/${round.id}/report`,
      { requestId: nextRequestId("retry-report") }
    );
    expect(retried.status).toBe(200);
    expect(retried.data).toMatchObject({
      attempt: 2,
      status: "ready"
    });
    const readBack = await readReport(workspace, round.id);
    expect(readBack.status).toBe("ready");
    expect(model.reportCalls).toBe(2);
  });

  it("coalesces concurrent report requests and recovers an interrupted claim after restart", async () => {
    const dataDir = await createWorkspace();
    const firstModel = new ScenarioModel();
    firstModel.holdReport = true;
    const firstServer = await startWorkspace(dataDir, firstModel);
    const resume = await createResume(firstServer);
    const interview = await createInterview(firstServer, resume.id);
    const { round } = await createCoreRound(firstServer, interview.id);
    await firstModel.reportStarted;

    const generating = await waitForReport(
      firstServer,
      round.id,
      "generating"
    );
    expect(generating.attempt).toBe(1);
    const db = new DatabaseSync(join(dataDir, "interviewall.sqlite"), { readOnly: true });
    try {
      const row = db.prepare(
        "SELECT lease_expires_at - updated_at AS lease FROM round_reports WHERE round_id = ?"
      ).get(round.id);
      expect(Number(row?.lease)).toBeGreaterThan(315_000);
    } finally {
      db.close();
    }
    const concurrent = await Promise.all([
      callJson<ReportStateResponse>(
        firstServer,
        "POST",
        `/api/rounds/${round.id}/report`,
        { requestId: nextRequestId("concurrent-report-a") }
      ),
      callJson<ReportStateResponse>(
        firstServer,
        "POST",
        `/api/rounds/${round.id}/report`,
        { requestId: nextRequestId("concurrent-report-b") }
      )
    ]);
    expect(concurrent.every((response) => response.status === 200)).toBe(true);
    expect(firstModel.reportCalls).toBe(1);

    await firstServer.close();
    servers.delete(firstServer);
    const secondModel = new ScenarioModel();
    const secondServer = await startWorkspace(dataDir, secondModel);
    const recovered = await waitForReport(secondServer, round.id, "ready");
    expect(recovered.report?.roundId).toBe(round.id);
    expect(secondModel.reportCalls).toBe(1);
  });

  it.each(["polish", "practice"])("cancels in-flight %s when another instance deletes the round", async (purpose) => {
    const dir = await createWorkspace();
    const model = new ScenarioModel();
    model.holdPolish = true;
    const first = await startWorkspace(dir,model);
    const resume = await createResume(first);
    const interview = await createInterview(first,resume.id);
    const { round } = await createCoreRound(first,interview.id);
    const { report } = await waitForReport(first,round.id,"ready");
    const second = await startWorkspace(dir,new ScenarioModel());
    const path = "/api/rounds/" + round.id;
    const job = callJson(first,"POST",path + "/report/"+purpose, purpose === "practice" ? {
      requestId:"cancel-practice",answerId:report!.questions[0].answerId,text:"容量验证",elapsedMs:1000,inputMode:"text"
    } : {
      requestId:"cancel-polish",answerId:report!.questions[0].answerId,action:"start",revision:0,baseVersion:0
    });
    await vi.waitFor(() => expect(model.calls.at(-1)?.purpose).toBe(purpose));
    expect((await callJson(second,"DELETE",path,{requestId:"remove-polish-round"})).status).toBe(200);
    const status = await Promise.race([job.then(r => r.status),new Promise(resolve => setTimeout(() => resolve(0),2500))]);
    expect(status).toBe(409);
  });

  it("aborts a held report when a second service deletes its round", async () => {
    const dataDir = await createWorkspace();
    const firstModel = new ScenarioModel();
    firstModel.holdReport = true;
    const firstServer = await startWorkspace(dataDir, firstModel);
    const resume = await createResume(firstServer);
    const interview = await createInterview(firstServer, resume.id);
    const { round } = await createCoreRound(firstServer, interview.id);
    await firstModel.reportStarted;
    await waitForReport(firstServer, round.id, "generating");

    const secondServer = await startWorkspace(dataDir, new ScenarioModel());
    const deleted = await callJson<DeleteRoundResponse>(
      secondServer,
      "DELETE",
      `/api/rounds/${round.id}`,
      { requestId: nextRequestId("delete-held-report") }
    );
    expect(deleted.status).toBe(200);
    await firstModel.reportAborted;

    const missing = await callJson<{ error: { code: string } }>(
      secondServer,
      "GET",
      `/api/rounds/${round.id}/report`
    );
    expect(missing.status).toBe(404);
  });

  it("creates durable report state for an ended round missing a report row", async () => {
    const dataDir = await createWorkspace();
    const firstModel = new ScenarioModel();
    const firstServer = await startWorkspace(dataDir, firstModel);
    const resume = await createResume(firstServer);
    const interview = await createInterview(firstServer, resume.id);
    const { round } = await createCoreRound(firstServer, interview.id);
    await waitForReport(firstServer, round.id, "ready");
    await firstServer.close();
    servers.delete(firstServer);

    const database = new DatabaseSync(
      join(dataDir, "interviewall.sqlite")
    );
    database
      .prepare("DELETE FROM round_reports WHERE round_id = ?")
      .run(round.id);
    database.close();

    const secondModel = new ScenarioModel();
    const secondServer = await startWorkspace(dataDir, secondModel);
    const persisted = await waitForPersistedReport(
      join(dataDir, "interviewall.sqlite"),
      round.id
    );
    expect(persisted.status).toBe("ready");
    expect(JSON.parse(persisted.report_json!)).toMatchObject({
      roundId: round.id,
      status: "ready"
    });
    expect(secondModel.reportCalls).toBe(1);
    const state = await readReport(secondServer, round.id);
    expect(state.status).toBe("ready");
  });
});

describe("retests and bounded planning context", () => {
  it("starts a selected child topic without an intro, pins the latest resume, and leaves formal number 2 intact", async () => {
    const model = new ScenarioModel();
    model.reportResolver = (context) => {
      const base = defaultReport(context) as {
        learningPlan: unknown[];
        questions: Array<Record<string, any>>;
        version: number;
      };
      if (context.reportTopicStates.length === 1) {
        const only = base.questions[0]!;
        only.score = 3;
        only.dimensions = [];
      }
      return base;
    };
    const workspace = await startWorkspace(await createWorkspace(), model);
    const resume = await createResume(
      workspace,
      "# 合成候选人\n\n- 交易系统可靠性 v1"
    );
    const interview = await createInterview(workspace, resume.id);
    expect(interview.rubricVersion).toBe(1);
    const { round: parentRound } = await createCoreRound(
      workspace,
      interview.id
    );
    const parentState = await waitForReport(
      workspace,
      parentRound.id,
      "ready"
    );
    expect(parentState.report?.questions[1].status).toBe("skipped");
    expect(parentState.report?.rubricVersion).toBe(1);
    const invalidRetest = await callJson<Record<string, unknown>>(
      workspace,
      "POST",
      `/api/rounds/${parentRound.id}/retest`,
      {
        questionIds: "topic_2",
        requestId: nextRequestId("invalid-retest"),
        route: {
          connectionId: "retest-route",
          model: "retest-model"
        }
      }
    );
    expect(invalidRetest.status).toBe(400);

    const savedResume = await callJson<ResumeDetail>(
      workspace,
      "POST",
      `/api/resumes/${resume.id}/versions`,
      {
        baseVersionId: resume.versions[0]!.id,
        markdown: "# 合成候选人\n\n- 交易系统可靠性 v2",
        requestId: nextRequestId("retest-resume-v2")
      }
    );
    expect(savedResume.status).toBe(200);

    const child = await callJson<RoundDetail>(
      workspace,
      "POST",
      `/api/rounds/${parentRound.id}/retest`,
      {
        questionIds: ["topic_2"],
        requestId: nextRequestId("start-retest"),
        route: {
          connectionId: "retest-route",
          model: "retest-model"
        }
      }
    );
    expect(child.status).toBe(200);
    expect(child.data).toMatchObject({
      formalNumber: parentRound.formalNumber,
      parentRoundId: parentRound.id,
      roundKind: "retest",
      route: {
        connectionId: "retest-route",
        model: "retest-model"
      },
      status: "awaiting_answer"
    });
    expect(child.data.plan?.topics).toEqual([
      expect.objectContaining({
        id: "topic_2",
        objective: "说明协调、影响和验证",
        title: "跨团队推进"
      })
    ]);
    expect(child.data.prompts.some((prompt) => prompt.kind === "intro")).toBe(
      false
    );
    expect(child.data.currentPrompt?.topicId).toBe("topic_2");
    expect(child.data.resumeVersion.versionNumber).toBe(2);
    expect(child.data.versionNotice).toMatchObject({
      currentVersionNumber: 2,
      previousVersionNumber: 1,
      updated: true
    });
    const interviewAfterRetest = await callJson<Interview>(
      workspace,
      "GET",
      `/api/interviews/${interview.id}`
    );
    expect(interviewAfterRetest.status).toBe(200);
    expect(interviewAfterRetest.data.defaultResumeVersionId).toBe(
      child.data.resumeVersion.id
    );
    expect(interviewAfterRetest.data.rubricVersion).toBe(1);

    const savedResumeV3 = await callJson<ResumeDetail>(
      workspace,
      "POST",
      `/api/resumes/${resume.id}/versions`,
      {
        baseVersionId: savedResume.data.id,
        markdown: "# 合成候选人\n\n- 交易系统可靠性 v3",
        requestId: nextRequestId("retest-resume-v3")
      }
    );
    expect(savedResumeV3.status).toBe(200);

    const childAnswerText =
      "重练专用回答 RETEST_ONLY_HISTORY：先对齐共同目标，再拆解分歧并共同验证结果。";
    const answeredChild = await answerCurrent(
      workspace,
      child.data,
      childAnswerText
    );
    const endedChild = await finishRound(workspace, answeredChild.id);
    expect(endedChild.status).toBe("ended");
    const childReport = await waitForReport(workspace, child.data.id, "ready");
    expect(childReport.report).toMatchObject({
      questions: [
        expect.objectContaining({
          score: 3,
          status: "answered",
          topicId: "topic_2"
        })
      ],
      roundId: child.data.id,
      rubricVersion: 1,
      summary: {
        averageScore: 3,
        coverage: {
          plannedTopics: 1,
          ratio: 1,
          scoredQuestions: 1
        }
      }
    });
    const childReportCall = model.calls.find((call) => {
      if (call.purpose !== "report") {
        return false;
      }
      const context = JSON.parse(call.messages[1]!.content) as {
        roundId?: string;
      };
      return context.roundId === child.data.id;
    });
    expect(childReportCall).toBeDefined();
    const childReportContext = JSON.parse(
      childReportCall!.messages[1]!.content
    ) as {
      resume?: string;
      resumeVersion?: number;
      rubricVersion?: number;
    };
    expect(childReportContext.resume).toContain("交易系统可靠性 v2");
    expect(childReportContext.resume).not.toContain("交易系统可靠性 v3");
    expect(childReportContext.resumeVersion).toBe(2);
    expect(childReportContext.rubricVersion).toBe(1);
    expect(childReportCall!.messages[0]!.content).toContain(
      "1 分：缺少关键内容或存在明显错误"
    );
    expect(childReportCall!.messages[0]!.content).toContain(
      "5 分：完整、深入且有可验证结果"
    );

    const formalTwo = await startRound(workspace, interview.id);
    expect(formalTwo.formalNumber).toBe(2);
    expect(formalTwo.roundKind).toBe("formal");
    expect(formalTwo.parentRoundId).toBeNull();
    await answerCurrent(
      workspace,
      formalTwo,
      "第三轮合成自我介绍，只描述正式轮材料。"
    );
    const formalTwoPlanCall = model.calls.filter(
      (call) => call.purpose === "plan"
    ).at(-1)!;
    expect(formalTwoPlanCall.messages[1]!.content).not.toContain(
      "RETEST_ONLY_HISTORY"
    );
  });

  it("gives planning prior report summaries but leaves report scoring isolated to the current round", async () => {
    const model = new ScenarioModel();
    const workspace = await startWorkspace(await createWorkspace(), model);
    const resume = await createResume(workspace);
    const interview = await createInterview(workspace, resume.id);
    const {
      firstAnswerText,
      round: firstRound
    } = await createCoreRound(
      workspace,
      interview.id
    );
    await waitForReport(workspace, firstRound.id, "ready");

    const secondRound = await startRound(workspace, interview.id);
    const secondAfterIntro = await answerCurrent(
      workspace,
      secondRound,
      "第二轮合成自我介绍，只描述本轮材料。"
    );
    expect(model.planContexts).toHaveLength(2);
    const planningContext = model.planContexts[1]!;
    const secondPlanCall = model.calls.filter(
      (call) => call.purpose === "plan"
    )[1]!;
    expect(secondPlanCall.messages[0]!.content).toContain(
      "When prior report summaries mark skipped or weak topics"
    );
    expect(secondPlanCall.messages[0]!.content).toContain(
      "revisit some in a new scenario and vary old question wording"
    );
    expect(secondPlanCall.messages[0]!.content).toContain(
      "Use prior answer text as interview memory"
    );
    expect(planningContext.reportSummaries).toEqual([
      expect.objectContaining({
        roundId: firstRound.id,
        weakTopics: expect.arrayContaining([
          expect.objectContaining({
            status: "skipped",
            title: "跨团队推进"
          })
        ])
      })
    ]);
    expect(secondPlanCall.messages[1]!.content).toContain(firstAnswerText);
    expect(secondPlanCall.messages[1]!.content).toContain("跨团队推进");
    expect(planningContext.history).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          answer_text: firstAnswerText,
          prompt_text: expect.stringContaining("请说明故障处置")
        })
      ])
    );

    const secondQuestion = await readRound(workspace, secondAfterIntro.id);
    const secondAnswered = await answerCurrent(
      workspace,
      secondQuestion,
      "第二轮原文：我用错误率和延迟确认恢复。"
    );
    await finishRound(workspace, secondAnswered.id);
    await waitForReport(workspace, secondRound.id, "ready");
    const reportCall = model.calls.filter(
      (call) => call.purpose === "report"
    )[1]!;
    const reportContext = JSON.parse(
      reportCall.messages[1]!.content
    ) as Record<string, unknown>;
    expect(JSON.stringify(reportContext)).toContain(
      "第二轮原文：我用错误率和延迟确认恢复。"
    );
    expect(JSON.stringify(reportContext)).not.toContain(
      "😀我会先定位最近一次变更"
    );
    expect(reportContext).not.toHaveProperty("reportSummaries");

    const ignoreModel = new ScenarioModel();
    const ignoreServer = await startWorkspace(
      await createWorkspace(),
      ignoreModel
    );
    const ignoreResume = await createResume(
      ignoreServer,
      "# 合成候选人\n\n本轮允许使用的简历材料"
    );
    const ignoreInterview = await createInterview(
      ignoreServer,
      ignoreResume.id
    );
    let ignored = await startRound(ignoreServer, ignoreInterview.id);
    ignored = await answerCurrent(
      ignoreServer,
      ignored,
      "前轮秘密回答 MUST_NOT_ENTER_PLAN"
    );
    await skipCurrent(ignoreServer, ignored);
    const ignoredEnded = await finishRound(ignoreServer, ignored.id);
    const ignoredReport = await waitForReport(
      ignoreServer,
      ignoredEnded.id,
      "ready"
    );
    const oldWeakTitle = ignoredReport.report?.questions.find(
      (question: { status: string; title: string }) =>
        question.status === "skipped"
    )?.title;
    expect(oldWeakTitle).toBeTruthy();

    const cleanRound = await startRound(ignoreServer, ignoreInterview.id, true);
    await answerCurrent(
      ignoreServer,
      cleanRound,
      "清空历史的自我介绍。"
    );
    const cleanPlanContext = ignoreModel.planContexts[1]!;
    const cleanPlanCall = ignoreModel.calls.filter(
      (call) => call.purpose === "plan"
    )[1]!;
    const cleanPlanPrompt = cleanPlanCall.messages[1]!.content;
    expect(cleanPlanContext.history).toEqual([]);
    expect(cleanPlanContext.reportSummaries).toEqual([]);
    expect(cleanPlanPrompt).not.toContain("MUST_NOT_ENTER_PLAN");
    expect(cleanPlanPrompt).not.toContain(oldWeakTitle!);
  });
});
