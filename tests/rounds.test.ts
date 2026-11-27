import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  type AnswerRequest,
  type CreateInterviewRequest,
  type CreateResumeRequest,
  type Interview,
  type ModelCompletionRequest,
  type ModelGateway,
  type ResumeDetail,
  type RoundControlRequest,
  type RoundDetail,
  type RoundListResponse,
  type SkipRequest,
  type StartRoundRequest
} from "../packages/contracts/src/index.js";
import { startServer, type LocalServer } from "../apps/service/src/server.js";

interface HttpResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

const FIXED_INTRO =
  "请先用一到两分钟做个自我介绍，重点说明与该岗位相关的经历、职责和代表性成果。";
const GENERATED_INTRO =
  "请用一分钟介绍你最相关的项目，重点说明你的职责和结果。";
const PERSONA_MARKER = "每次只聚焦当前一个考察点";

let requestSequence = 0;

function nextRequestId(prefix: string): string {
  requestSequence += 1;
  return `${prefix}-${requestSequence}`;
}

class DeterministicModel implements ModelGateway {
  readonly calls: ModelCompletionRequest[] = [];
  readonly questionCounts = new Map<string, number>();
  openingCalls = 0;
  planCalls = 0;
  questionCalls = 0;

  constructor(
    private readonly options: {
      failPlans?: number;
      failQuestions?: number;
      failQuestionNumbers?: number[];
      blockFirstPlan?: boolean;
      blockQuestionAt?: number;
      malformedQuestionAfterAbort?: boolean;
      completeFirstQuestionOnce?: boolean;
    } = {}
  ) {
    if (options.blockFirstPlan) {
      this.planStarted = new Promise((resolve) => {
        this.signalPlanStarted = resolve;
      });
    }
    if (options.blockQuestionAt !== undefined) {
      this.questionStarted = new Promise((resolve) => {
        this.signalQuestionStarted = resolve;
      });
    }
  }

  planStarted: Promise<void> = Promise.resolve();
  questionStarted: Promise<void> = Promise.resolve();
  private signalPlanStarted: (() => void) | undefined;
  private signalQuestionStarted: (() => void) | undefined;
  private releaseBlockedPlan: (() => void) | undefined;
  private releaseBlockedQuestion: (() => void) | undefined;
  private completeUntouchedQuestion: boolean | undefined;

  async complete(
    input: ModelCompletionRequest,
    signal: AbortSignal
  ): Promise<string> {
    this.calls.push(input);
    const context = JSON.parse(
      input.messages[1]?.content ?? "{}"
    ) as Record<string, any>;

    if (
      input.purpose === "intro" &&
      context.task === "interview_intro"
    ) {
      this.openingCalls += 1;
      return JSON.stringify({
        text: GENERATED_INTRO,
        version: 1
      });
    }

    if (input.purpose === "plan") {
      this.planCalls += 1;
      if (this.options.blockFirstPlan && this.planCalls === 1) {
        this.signalPlanStarted!();
        await new Promise<void>((resolve, reject) => {
          this.releaseBlockedPlan = resolve;
          signal.addEventListener(
            "abort",
            () => reject(new Error("synthetic plan aborted")),
            { once: true }
          );
        });
      }
      if (this.planCalls <= (this.options.failPlans ?? 0)) {
        throw new Error("synthetic plan failure");
      }
      return JSON.stringify({
        version: 1,
        topics: [
          {
            id: "topic_1",
            title: "故障处置",
            objective: "说明定位、取舍和结果"
          },
          {
            id: "topic_2",
            title: "协作推进",
            objective: "说明跨团队协调和影响"
          }
        ]
      });
    }

    if (input.purpose === "question") {
      this.questionCalls += 1;
      if (this.options.blockQuestionAt === this.questionCalls) {
        this.signalQuestionStarted!();
        let aborted = false;
        await new Promise<void>((resolve, reject) => {
          this.releaseBlockedQuestion = resolve;
          signal.addEventListener(
            "abort",
            () => {
              if (this.options.malformedQuestionAfterAbort) {
                aborted = true;
                resolve();
                return;
              }
              reject(new Error("synthetic question aborted"));
            },
            { once: true }
          );
        });
        if (aborted) {
          return '{"version":1,"action":"ask"}';
        }
      }
      if (this.questionCalls <= (this.options.failQuestions ?? 0)) {
        throw new Error("synthetic question failure");
      }
      if (
        this.options.failQuestionNumbers?.includes(this.questionCalls)
      ) {
        throw new Error("synthetic numbered question failure");
      }
      if (
        this.options.completeFirstQuestionOnce &&
        this.completeUntouchedQuestion === undefined
      ) {
        this.completeUntouchedQuestion = true;
      }
      if (this.completeUntouchedQuestion) {
        this.completeUntouchedQuestion = false;
        return JSON.stringify({ version: 1, action: "complete" });
      }
      const currentCount =
        (this.questionCounts.get(input.conversationId) ?? 0) + 1;
      this.questionCounts.set(input.conversationId, currentCount);
      const promptContext = JSON.parse(
        input.messages[1]?.content ?? "{}"
      ) as {
        currentTopicId?: string;
        prompts?: Array<{
          topicId: string | null;
          kind: string;
          status: string;
        }>;
      };
      const topicPrompts = (promptContext.prompts ?? []).filter(
        (prompt) => prompt.topicId === promptContext.currentTopicId
      );

      if (topicPrompts.length === 0) {
        return JSON.stringify({
          version: 1,
          action: "ask",
          topicId: promptContext.currentTopicId,
          kind: "question",
          followUpNumber: 0,
          text:
            promptContext.currentTopicId === "topic_2"
              ? "请讲一次跨团队推进合成容量项目的经历。"
              : "请讲一次你主导的线上故障处置。"
        });
      }

      if (!topicPrompts.some((prompt) => prompt.kind === "follow_up")) {
        return JSON.stringify({
          version: 1,
          action: "ask",
          topicId: promptContext.currentTopicId,
          kind: "follow_up",
          followUpNumber: 1,
          text: "你如何确认恢复完成，而不只是告警消失？"
        });
      }

      return JSON.stringify({ version: 1, action: "complete" });
    }

    throw new Error(`unexpected purpose: ${input.purpose}`);
  }

  releasePlan(): void {
    this.releaseBlockedPlan?.();
  }

  releaseQuestion(): void {
    this.releaseBlockedQuestion?.();
  }
}

class AdvancingModel extends DeterministicModel {
  constructor(
    private readonly advanceBy: number,
    private readonly clock: { value: number }
  ) {
    super();
  }

  override async complete(
    input: ModelCompletionRequest,
    signal: AbortSignal
  ): Promise<string> {
    const previous = this.clock.value;
    const context = JSON.parse(
      input.messages[1]?.content ?? "{}"
    ) as { task?: string };
    if (
      input.purpose === "plan" &&
      context.task === "interview_plan"
    ) {
      this.clock.value += this.advanceBy;
    }
    try {
      return await super.complete(input, signal);
    } finally {
      if (this.clock.value < previous) {
        this.clock.value = previous;
      }
    }
  }
}

const servers = new Set<LocalServer>();
const directories: string[] = [];

async function createWorkspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "interviewall-rounds-"));
  directories.push(directory);
  return directory;
}

async function startWorkspace(
  dataDir: string,
  options: {
    modelGateway?: ModelGateway;
    now?: () => number;
  } = {}
): Promise<LocalServer> {
  const server = await startServer({
    dataDir,
    port: 0,
    modelGateway: options.modelGateway ?? new DeterministicModel(),
    now: options.now
  });
  servers.add(server);
  return server;
}

async function stopWorkspace(server: LocalServer): Promise<void> {
  await server.close();
  servers.delete(server);
}

function call(
  port: number,
  options: {
    method?: string;
    path: string;
    body?: unknown;
    headers?: Record<string, string>;
  }
): Promise<HttpResponse> {
  const body =
    options.body === undefined ? undefined : JSON.stringify(options.body);

  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? (body === undefined ? "GET" : "POST"),
        path: options.path,
        headers: {
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...options.headers
        }
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString("utf8")
          });
        });
      }
    );
    request.once("error", reject);
    request.end(body);
  });
}

async function callJson<T>(
  port: number,
  options: {
    method?: string;
    path: string;
    body?: unknown;
    headers?: Record<string, string>;
  }
): Promise<{ status: number; data: T }> {
  const response = await call(port, options);
  return {
    status: response.status,
    data: JSON.parse(response.body) as T
  };
}

async function waitFor<T>(
  operation: () => Promise<T>,
  predicate: (value: T) => boolean,
  label: string
): Promise<T> {
  const deadline = Date.now() + 3_000;
  let lastValue: T | undefined;
  while (Date.now() < deadline) {
    lastValue = await operation();
    if (predicate(lastValue)) {
      return lastValue;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(
    `${label} timed out; last value: ${JSON.stringify(lastValue)}`
  );
}

async function createResume(
  port: number,
  markdown = "# 合成简历\n\n负责合成系统的稳定性和容量规划。"
): Promise<ResumeDetail> {
  const input: CreateResumeRequest = {
    name: "SRE 合成简历",
    markdown,
    requestId: nextRequestId("create-resume")
  };
  const response = await callJson<ResumeDetail>(port, {
    path: "/api/resumes",
    body: input
  });
  expect(response.status).toBe(201);
  return response.data;
}

async function createInterview(
  port: number,
  resumeId: string
): Promise<Interview> {
  const input: CreateInterviewRequest = {
    resumeId,
    role: "高级 SRE",
    requestId: nextRequestId("create-interview")
  };
  const response = await callJson<Interview>(port, {
    path: "/api/interviews",
    body: input
  });
  expect(response.status).toBe(201);
  return response.data;
}

async function startRound(
  port: number,
  interviewId: string,
  requestId = nextRequestId("start-round")
): Promise<RoundDetail> {
  const input: StartRoundRequest = {
    route: {
      connectionId: "connection_synthetic",
      model: "model_synthetic"
    },
    ignoreHistory: false,
    requestId
  };
  const response = await callJson<RoundDetail>(port, {
    path: `/api/interviews/${interviewId}/rounds`,
    body: input
  });
  expect(response.status).toBe(201);
  return waitFor(
    () => readRound(port, response.data.id),
    (detail) =>
      detail.status === "awaiting_intro" &&
      detail.currentPrompt?.kind === "intro",
    "model-generated intro"
  );
}

async function readRound(port: number, roundId: string): Promise<RoundDetail> {
  const response = await callJson<RoundDetail>(port, {
    path: `/api/rounds/${roundId}`
  });
  expect(response.status).toBe(200);
  return response.data;
}

async function answerPrompt(
  port: number,
  round: RoundDetail,
  text: string,
  requestId = nextRequestId("answer")
): Promise<HttpResponse> {
  const promptId = round.currentPrompt?.id;
  if (!promptId) {
    throw new Error("round has no current prompt");
  }
  const input: AnswerRequest = {
    text,
    input: { mode: "text" },
    requestId
  };
  return call(port, {
    path: `/api/rounds/${round.id}/prompts/${promptId}/answer`,
    body: input
  });
}

async function showCurrentPrompt(
  port: number,
  round: RoundDetail
): Promise<RoundDetail> {
  const promptId = round.currentPrompt?.id;
  if (!promptId) {
    throw new Error("round has no current prompt");
  }
  const response = await callJson<RoundDetail>(port, {
    method: "POST",
    path: `/api/rounds/${round.id}/prompts/${promptId}/show`
  });
  expect(response.status).toBe(200);
  return response.data;
}

afterEach(async () => {
  await Promise.all([...servers].map((server) => server.close()));
  servers.clear();

  await Promise.all(
    directories.splice(0).map((directory) =>
      rm(directory, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 50
      })
    )
  );
});

describe("interviews and recoverable rounds", () => {
  it("rejects a blank role and allows an interview with only role and resume", async () => {
    const server = await startWorkspace(await createWorkspace());
    const port = Number(new URL(server.origin).port);
    const resume = await createResume(port);

    const invalid = await callJson<{
      error: { code: string };
    }>(port, {
      path: "/api/interviews",
      body: {
        resumeId: resume.id,
        role: "   ",
        requestId: "create-interview-blank"
      }
    });

    expect(invalid.status).toBe(400);
    expect(invalid.data.error.code).toBe("INVALID_INTERVIEW_INPUT");

    const valid = await callJson<Interview>(port, {
      path: "/api/interviews",
      body: {
        resumeId: resume.id,
        role: "高级 SRE",
        requestId: "create-interview-valid"
      }
    });

    expect(valid.status).toBe(201);
    expect(valid.data).toMatchObject({
      resumeId: resume.id,
      role: "高级 SRE",
      company: null,
      jd: null,
      compensation: null,
      initialResumeVersionId: resume.latestVersionId,
      defaultResumeVersionId: resume.latestVersionId
    });
  });

  it("generates one focused intro, then persists a plan and one prompt at a time", async () => {
    const model = new DeterministicModel();
    const restarted = await startWorkspace(await createWorkspace(), {
      modelGateway: model
    });
    const port = Number(new URL(restarted.origin).port);
    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    const round = await startRound(port, interview.id);

    expect(round.status).toBe("awaiting_intro");
    expect(round.plan).toBeNull();
    expect(round.currentPrompt).toMatchObject({
      kind: "intro",
      source: "model",
      text: GENERATED_INTRO,
      status: "awaiting"
    });
    expect(round.prompts).toHaveLength(1);
    expect(round.answers).toHaveLength(0);
    expect(model.calls.map((entry) => entry.purpose)).toEqual(["intro"]);
    expect(model.openingCalls).toBe(1);
    const openingContext = JSON.parse(
      model.calls[0]!.messages[1]!.content
    ) as Record<string, unknown>;
    expect(openingContext).toMatchObject({
      role: "高级 SRE",
      task: "interview_intro"
    });

    const roundsResponse = await callJson<RoundListResponse>(port, {
      path: `/api/interviews/${interview.id}/rounds`
    });
    expect(roundsResponse.status).toBe(200);
    expect(roundsResponse.data.rounds.map((entry) => entry.id)).toEqual([
      round.id
    ]);

    const answerResponse = await answerPrompt(
      port,
      round,
      "我有八年 SRE 经验，负责过合成交易系统的稳定性和容量治理。"
    );
    expect(answerResponse.status).toBe(200);
    const afterIntro = JSON.parse(answerResponse.body) as RoundDetail;

    expect(model.calls.map((entry) => entry.purpose)).toEqual([
      "intro",
      "plan",
      "question"
    ]);
    const [openingCall, planCall, questionCall] = model.calls;
    expect(openingCall!.messages[0]?.content).toContain(
      "提问通常一到两句，最多三句"
    );
    expect(questionCall!.messages[0]?.content).toContain(
      "提问通常一到两句，最多三句"
    );
    expect(planCall!.messages[0]?.content).not.toContain(PERSONA_MARKER);
    expect(afterIntro.status).toBe("awaiting_answer");
    expect(afterIntro.plan?.topics).toHaveLength(2);
    expect(afterIntro.currentPrompt).toMatchObject({
      kind: "question",
      topicId: "topic_1",
      status: "awaiting"
    });
    expect(afterIntro.prompts.filter((prompt) => prompt.status === "awaiting")).toHaveLength(1);
    expect(afterIntro.answers).toHaveLength(1);

    const followUpResponse = await answerPrompt(
      port,
      afterIntro,
      "我先隔离合成依赖，再用黄金指标确认误差回到阈值内。"
    );
    expect(followUpResponse.status).toBe(200);
    const withFollowUp = JSON.parse(followUpResponse.body) as RoundDetail;

    expect(withFollowUp.currentPrompt).toMatchObject({
      kind: "follow_up",
      topicId: "topic_1",
      status: "awaiting"
    });
    expect(withFollowUp.prompts.filter((prompt) => prompt.status === "awaiting")).toHaveLength(1);
    expect(withFollowUp.answers).toHaveLength(2);

    const advanced = await callJson<RoundDetail>(port, {
      method: "POST",
      path: `/api/rounds/${round.id}/advance`
    });
    expect(advanced.status).toBe(200);
    expect(advanced.data.status).toBe("awaiting_answer");
  });

  it("keeps an existing round on v1 and starts the next formal round from archived v2", async () => {
    const server = await startWorkspace(await createWorkspace());
    const port = Number(new URL(server.origin).port);
    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    const firstRound = await startRound(port, interview.id);

    const v2Response = await callJson<{ id: string; versionNumber: number }>(
      port,
      {
        path: `/api/resumes/${resume.id}/versions`,
        body: {
          baseVersionId: resume.latestVersionId,
          markdown: `${resume.versions[0]!.markdown}\n\n新增合成容量项目。`,
          requestId: "save-v2-during-round"
        }
      }
    );
    expect(v2Response.status).toBe(200);
    expect(v2Response.data.versionNumber).toBe(2);

    const archiveResponse = await callJson<ResumeDetail>(port, {
      path: `/api/resumes/${resume.id}/archive`,
      body: { requestId: "archive-after-round-started" }
    });
    expect(archiveResponse.status).toBe(200);

    const firstAnswer = await answerPrompt(
      port,
      firstRound,
      "我负责过合成系统的容量规划。"
    );
    expect(firstAnswer.status).toBe(200);
    const firstContinued = JSON.parse(firstAnswer.body) as RoundDetail;
    expect(firstContinued.resumeVersion).toMatchObject({
      id: resume.latestVersionId,
      versionNumber: 1
    });

    const secondRound = await startRound(port, interview.id);
    expect(secondRound.formalNumber).toBe(2);
    expect(secondRound.resumeVersion).toMatchObject({
      id: v2Response.data.id,
      versionNumber: 2
    });
    expect(secondRound.versionNotice).toMatchObject({
      previousVersionId: resume.latestVersionId,
      currentVersionId: v2Response.data.id,
      updated: true
    });

    const resumed = await readRound(port, firstRound.id);
    expect(resumed.resumeVersion.id).toBe(resume.latestVersionId);
    expect(resumed.versionNotice.previousVersionId).toBe(
      resume.latestVersionId
    );
  });

  it("recovers a saved intro after restart and retries only the pending plan", async () => {
    const dataDir = await createWorkspace();
    const failingModel = new DeterministicModel({ failPlans: 1 });
    const firstServer = await startWorkspace(dataDir, {
      modelGateway: failingModel
    });
    const firstPort = Number(new URL(firstServer.origin).port);
    const resume = await createResume(firstPort);
    const interview = await createInterview(firstPort, resume.id);
    const round = await startRound(firstPort, interview.id);

    const failedAnswer = await answerPrompt(
      firstPort,
      round,
      "这是已提交的自我介绍，必须先持久化。"
    );
    expect(failedAnswer.status).toBe(200);
    const needsRetry = JSON.parse(failedAnswer.body) as RoundDetail;
    expect(needsRetry.status).toBe("needs_retry");
    expect(needsRetry.answers).toHaveLength(1);
    expect(needsRetry.answers[0]?.text).toBe(
      "这是已提交的自我介绍，必须先持久化。"
    );
    expect(needsRetry.plan).toBeNull();

    await stopWorkspace(firstServer);

    const recoveryModel = new DeterministicModel();
    const secondServer = await startWorkspace(dataDir, {
      modelGateway: recoveryModel
    });
    const secondPort = Number(new URL(secondServer.origin).port);
    const recovered = await waitFor(
      () => readRound(secondPort, round.id),
      (detail) =>
        detail.status === "awaiting_answer" &&
        detail.plan !== null &&
        detail.currentPrompt?.kind === "question",
      "restart recovery"
    );

    expect(recovered.answers).toHaveLength(1);
    expect(recovered.prompts).toHaveLength(2);
    expect(recoveryModel.calls.map((entry) => entry.purpose)).toEqual([
      "plan",
      "question"
    ]);
    expect(JSON.stringify(recovered)).not.toContain(
      "synthetic plan failure"
    );
  });

  it("does not allow two clients to answer the same prompt", async () => {
    const model = new DeterministicModel({ blockFirstPlan: true });
    const server = await startWorkspace(await createWorkspace(), {
      modelGateway: model
    });
    const port = Number(new URL(server.origin).port);
    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    const round = await startRound(port, interview.id);

    const firstAnswer = answerPrompt(
      port,
      round,
      "客户端甲提交的自我介绍。",
      "answer-client-a"
    );
    await model.planStarted;

    const secondResponse = await call(port, {
      path: `/api/rounds/${round.id}/prompts/${round.currentPrompt!.id}/answer`,
      body: {
        text: "客户端乙提交的自我介绍。",
        input: { mode: "text" },
        requestId: "answer-client-b"
      } satisfies AnswerRequest
    });
    expect(secondResponse.status).toBe(409);
    expect(JSON.parse(secondResponse.body)).toMatchObject({
      error: { code: "PROMPT_ALREADY_ANSWERED" }
    });

    const pendingReplay = answerPrompt(
      port,
      round,
      "客户端甲提交的自我介绍。",
      "answer-client-a"
    );
    model.releasePlan();
    const [firstResult, pendingReplayResult] = await Promise.all([
      firstAnswer,
      pendingReplay
    ]);
    expect(firstResult.status).toBe(200);
    expect(pendingReplayResult.status).toBe(200);
    expect(
      (JSON.parse(pendingReplayResult.body) as RoundDetail).status
    ).toBe("generating");

    const advancedAfterReplay = await callJson<RoundDetail>(port, {
      method: "POST",
      path: `/api/rounds/${round.id}/advance`
    });
    expect(advancedAfterReplay.status).toBe(200);
    expect(advancedAfterReplay.data.status).toBe("awaiting_answer");

    const detail = await readRound(port, round.id);
    expect(detail.answers).toHaveLength(1);
    expect(detail.answers[0]?.text).toBe("客户端甲提交的自我介绍。");

    const replay = await call(port, {
      path: `/api/rounds/${round.id}/prompts/${round.currentPrompt!.id}/answer`,
      body: {
        text: "客户端甲提交的自我介绍。",
        input: { mode: "text" },
        requestId: "answer-client-a"
      } satisfies AnswerRequest
    });
    expect(replay.status).toBe(200);
    expect((JSON.parse(replay.body) as RoundDetail).status).toBe(
      "generating"
    );
    expect((JSON.parse(replay.body) as RoundDetail).answers).toHaveLength(1);
    expect(model.planCalls).toBe(1);
  });

  it("retries only the next model action after a committed plan", async () => {
    const model = new DeterministicModel({ failQuestions: 1 });
    const server = await startWorkspace(await createWorkspace(), {
      modelGateway: model
    });
    const port = Number(new URL(server.origin).port);
    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    const round = await startRound(port, interview.id);

    const afterIntro = JSON.parse(
      (await answerPrompt(port, round, "岗位和经历介绍。")).body
    ) as RoundDetail;
    expect(afterIntro.status).toBe("needs_retry");
    expect(afterIntro.answers).toHaveLength(1);
    expect(afterIntro.plan?.topics).toHaveLength(2);
    expect(model.calls.map((entry) => entry.purpose)).toEqual([
      "intro",
      "plan",
      "question"
    ]);

    const advanced = await callJson<RoundDetail>(port, {
      method: "POST",
      path: `/api/rounds/${round.id}/advance`
    });
    expect(advanced.status).toBe(200);
    expect(advanced.data.status).toBe("awaiting_answer");
    expect(advanced.data.answers).toHaveLength(1);
    expect(advanced.data.plan?.topics).toHaveLength(2);
    expect(model.calls.map((entry) => entry.purpose)).toEqual([
      "intro",
      "plan",
      "question",
      "question"
    ]);
  });

  it("uses server time, excludes explicit pauses, and separates model wait from prompt time", async () => {
    const clock = { value: 0 };
    const model = new AdvancingModel(5_000, clock);
    const server = await startWorkspace(await createWorkspace(), {
      modelGateway: model,
      now: () => clock.value
    });
    const port = Number(new URL(server.origin).port);
    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    const round = await startRound(port, interview.id);

    expect(round.currentPrompt?.shownAt).toBeNull();
    expect(round.timing.startedAt).toBeNull();
    expect(round.timing.roundElapsedMs).toBe(0);

    clock.value = 5_000;
    const shownAgain = await callJson<RoundDetail>(port, {
      method: "POST",
      path: `/api/rounds/${round.id}/prompts/${round.currentPrompt!.id}/show`,
    });
    expect(shownAgain.status).toBe(200);
    expect(shownAgain.data.currentPrompt?.shownAt).toBe(5_000);
    expect(shownAgain.data.timing.startedAt).toBe(5_000);

    clock.value = 10_000;
    const paused = await callJson<RoundDetail>(port, {
      path: `/api/rounds/${round.id}/pause`,
      body: { requestId: "pause-round" } satisfies RoundControlRequest
    });
    expect(paused.status).toBe(200);
    expect(paused.data.status).toBe("paused");

    clock.value = 40_000;
    const resumed = await callJson<RoundDetail>(port, {
      path: `/api/rounds/${round.id}/resume`,
      body: { requestId: "resume-round" } satisfies RoundControlRequest
    });
    expect(resumed.status).toBe(200);
    expect(resumed.data.status).toBe("awaiting_intro");

    clock.value = 60_000;
    const answered = await answerPrompt(
      port,
      resumed.data,
      "自我介绍用时按服务端时钟计算。"
    );
    expect(answered.status).toBe(200);
    const afterAnswer = JSON.parse(answered.body) as RoundDetail;

    expect(afterAnswer.timing.roundElapsedMs).toBe(30_000);
    expect(afterAnswer.timing.pausedMs).toBe(30_000);
    expect(afterAnswer.answers[0]).toMatchObject({
      shownAt: 5_000,
      submittedAt: 60_000,
      elapsedMs: 25_000
    });
    expect(afterAnswer.currentPrompt?.shownAt).toBeNull();
    expect(afterAnswer.timing.promptElapsedMs).toBeNull();
    expect(afterAnswer.timing.reminderDue).toBe(false);

    clock.value = 65_000;
    const shownQuestion = await showCurrentPrompt(port, afterAnswer);
    expect(shownQuestion.currentPrompt?.shownAt).toBe(65_000);
    expect(shownQuestion.timing.promptElapsedMs).toBe(0);

    clock.value = 3_635_000;
    const reminder = await readRound(port, round.id);
    expect(reminder.timing.roundElapsedMs).toBe(3_600_000);
    expect(reminder.timing.reminderAt).toBe(3_635_000);
    expect(reminder.timing.reminderDue).toBe(true);
  });

  it("counts only pause time after the first actual exposure", async () => {
    const clock = { value: 1_000 };
    const server = await startWorkspace(await createWorkspace(), {
      modelGateway: new DeterministicModel(),
      now: () => clock.value
    });
    const port = Number(new URL(server.origin).port);
    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    const round = await startRound(port, interview.id);

    clock.value = 2_000;
    const paused = await callJson<RoundDetail>(port, {
      path: `/api/rounds/${round.id}/pause`,
      body: { requestId: "pause-before-show" } satisfies RoundControlRequest
    });
    expect(paused.status).toBe(200);
    expect(paused.data.timing.startedAt).toBeNull();
    expect(paused.data.timing.pausedMs).toBe(0);

    clock.value = 3_000;
    const shownWhilePaused = await showCurrentPrompt(port, paused.data);
    expect(shownWhilePaused.currentPrompt?.shownAt).toBe(3_000);
    expect(shownWhilePaused.timing.startedAt).toBe(3_000);
    expect(shownWhilePaused.timing.roundElapsedMs).toBe(0);
    expect(shownWhilePaused.timing.pausedMs).toBe(0);
    expect(shownWhilePaused.timing.reminderAt).toBe(3_603_000);

    clock.value = 8_000;
    const resumed = await callJson<RoundDetail>(port, {
      path: `/api/rounds/${round.id}/resume`,
      body: { requestId: "resume-after-paused-show" } satisfies RoundControlRequest
    });
    expect(resumed.status).toBe(200);
    expect(resumed.data.timing.pausedMs).toBe(5_000);
    expect(resumed.data.timing.roundElapsedMs).toBe(0);

    clock.value = 10_000;
    const later = await readRound(port, round.id);
    expect(later.timing.pausedMs).toBe(5_000);
    expect(later.timing.roundElapsedMs).toBe(2_000);
    expect(later.timing.promptElapsedMs).toBe(2_000);
  });

  it("finishes generated but unshown topics as unasked", async () => {
    const server = await startWorkspace(await createWorkspace());
    const port = Number(new URL(server.origin).port);
    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    const round = await startRound(port, interview.id);
    const afterIntro = await answerPrompt(
      port,
      round,
      "先提交介绍，再在首题展示前结束。"
    );
    expect(afterIntro.status).toBe(200);
    const active = JSON.parse(afterIntro.body) as RoundDetail;

    const finished = await callJson<RoundDetail>(port, {
      path: `/api/rounds/${round.id}/finish`,
      body: { requestId: "finish-early" } satisfies RoundControlRequest
    });
    expect(finished.status).toBe(200);

    expect(finished.data.status).toBe("ended");
    expect(finished.data.currentPrompt).toBeNull();
    expect(
      finished.data.plan?.topics.map((topic) => topic.status)
    ).toEqual(["unasked", "unasked"]);
    expect(finished.data.answers).toHaveLength(1);
    expect(active.answers).toHaveLength(1);
  });

  it("keeps a recovered generated-but-unshown prompt unasked when finished immediately", async () => {
    const dataDir = await createWorkspace();
    const first = await startWorkspace(dataDir, {
      modelGateway: new DeterministicModel()
    });
    const firstPort = Number(new URL(first.origin).port);
    const resume = await createResume(firstPort);
    const interview = await createInterview(firstPort, resume.id);
    const round = await startRound(firstPort, interview.id);
    const generated = JSON.parse(
      (await answerPrompt(firstPort, round, "重启后首题尚未展示。")).body
    ) as RoundDetail;
    expect(generated.currentPrompt?.shownAt).toBeNull();
    await stopWorkspace(first);

    const recoveryModel = new DeterministicModel();
    const second = await startWorkspace(dataDir, {
      modelGateway: recoveryModel
    });
    const secondPort = Number(new URL(second.origin).port);
    const recovered = await readRound(secondPort, round.id);
    expect(recovered.currentPrompt?.shownAt).toBeNull();

    const finished = await callJson<RoundDetail>(secondPort, {
      path: `/api/rounds/${round.id}/finish`,
      body: { requestId: "finish-recovered-hidden-prompt" } satisfies RoundControlRequest
    });
    expect(finished.status).toBe(200);
    expect(
      finished.data.plan?.topics.map((topic) => topic.status)
    ).toEqual(["unasked", "unasked"]);
    expect(recoveryModel.questionCalls).toBe(0);
    expect(recoveryModel.calls.map((call) => call.purpose)).toEqual([
      "report"
    ]);
  });

  it("ignores a late model result after the round is finished", async () => {
    const model = new DeterministicModel({ blockFirstPlan: true });
    const server = await startWorkspace(await createWorkspace(), {
      modelGateway: model
    });
    const port = Number(new URL(server.origin).port);
    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    const round = await startRound(port, interview.id);

    const pendingAnswer = answerPrompt(
      port,
      round,
      "此回答在结束前已经提交。"
    );
    await model.planStarted;

    const finished = await call(
      port,
      {
        path: `/api/rounds/${round.id}/finish`,
        body: { requestId: "finish-during-generation" } satisfies RoundControlRequest
      }
    );
    expect(finished.status).toBe(200);

    model.releasePlan();
    expect((await pendingAnswer).status).toBe(200);

    const detail = await readRound(port, round.id);
    expect(detail.status).toBe("ended");
    expect(detail.plan).toBeNull();
    expect(detail.prompts).toHaveLength(1);
    expect(detail.answers).toHaveLength(1);
  });

  it("skips a topic without duplicating its saved answers", async () => {
    const server = await startWorkspace(await createWorkspace());
    const port = Number(new URL(server.origin).port);
    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    const round = await startRound(port, interview.id);
    const afterIntro = JSON.parse(
      (await answerPrompt(port, round, "跳过测试介绍。")).body
    ) as RoundDetail;

    const skipped = await callJson<RoundDetail>(port, {
      path: `/api/rounds/${round.id}/prompts/${afterIntro.currentPrompt!.id}/skip`,
      body: {
        requestId: "skip-current-topic"
      } satisfies SkipRequest
    });

    expect(skipped.status).toBe(200);
    expect(skipped.data.answers).toHaveLength(1);
    expect(skipped.data.plan?.topics[0]?.status).toBe("skipped");
    expect(skipped.data.currentPrompt?.topicId).toBe("topic_2");
    expect(skipped.data.prompts.filter((prompt) => prompt.status === "awaiting")).toHaveLength(1);
  });

  it("continues after a malformed obsolete result and preserves skipped answer timing", async () => {
    const model = new DeterministicModel({
      blockQuestionAt: 2,
      malformedQuestionAfterAbort: true
    });
    const server = await startWorkspace(await createWorkspace(), {
      modelGateway: model
    });
    const port = Number(new URL(server.origin).port);
    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    const round = await startRound(port, interview.id);
    const afterIntro = JSON.parse(
      (await answerPrompt(port, round, "跳过生成中的追问介绍。")).body
    ) as RoundDetail;
    const answeredRoot = afterIntro.currentPrompt!;

    const delayedFollowUp = answerPrompt(
      port,
      afterIntro,
      "该主题已有一条提交回答。"
    );
    await model.questionStarted;

    const skipRequest = call(port, {
      path: `/api/rounds/${round.id}/prompts/${answeredRoot.id}/skip`,
      body: {
        requestId: "skip-while-follow-up-generates"
      } satisfies SkipRequest
    });
    await waitFor(
      () => readRound(port, round.id),
      (detail) => detail.plan?.topics[0]?.status === "skipped",
      "skip while follow-up generation is blocked"
    );
    const [answerResult, skipResult] = await Promise.all([
      delayedFollowUp,
      skipRequest
    ]);
    expect(answerResult.status, answerResult.body).toBe(200);
    expect(skipResult.status).toBe(200);
    const afterAnswer = JSON.parse(answerResult.body) as RoundDetail;
    const skipped = JSON.parse(skipResult.body) as RoundDetail;

    expect(skipped.plan?.topics[0]?.status).toBe("skipped");
    expect(skipped.currentPrompt).toMatchObject({
      kind: "question",
      topicId: "topic_2",
      shownAt: null
    });
    expect(skipped.answers).toHaveLength(2);
    expect(
      skipped.prompts.some(
        (prompt) =>
          prompt.topicId === "topic_1" &&
          prompt.kind === "follow_up"
      )
    ).toBe(false);
    const answeredPrompt = afterAnswer.prompts.find(
      (prompt) => prompt.id === answeredRoot.id
    );
    const skippedPrompt = skipped.prompts.find(
      (prompt) => prompt.id === answeredRoot.id
    );
    expect(answeredPrompt?.submittedAt).toEqual(expect.any(Number));
    expect(skippedPrompt?.submittedAt).toBe(answeredPrompt?.submittedAt);
  });

  it("returns the stored result for an old answer without advancing a newer job", async () => {
    const model = new DeterministicModel({
      failPlans: 1,
      failQuestionNumbers: [4]
    });
    const server = await startWorkspace(await createWorkspace(), {
      modelGateway: model
    });
    const port = Number(new URL(server.origin).port);
    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    const round = await startRound(port, interview.id);
    const introText = "重放时只能返回第一次提交结果。";
    const introRequestId = "answer-intro-stable-replay";

    const needsPlanRetry = JSON.parse(
      (await answerPrompt(port, round, introText, introRequestId)).body
    ) as RoundDetail;
    expect(needsPlanRetry.status).toBe("needs_retry");

    const afterPlanRetry = await callJson<RoundDetail>(port, {
      method: "POST",
      path: `/api/rounds/${round.id}/advance`
    });
    expect(afterPlanRetry.status).toBe(200);

    const afterRoot = JSON.parse(
      (await answerPrompt(port, afterPlanRetry.data, "第一条主题回答。")).body
    ) as RoundDetail;
    const afterFollowUp = JSON.parse(
      (await answerPrompt(port, afterRoot, "追问回答。")).body
    ) as RoundDetail;
    expect(afterFollowUp.status).toBe("needs_retry");
    const callsBeforeReplay = model.calls.length;

    const replay = await callJson<RoundDetail>(port, {
      path: `/api/rounds/${round.id}/prompts/${round.currentPrompt!.id}/answer`,
      body: {
        text: introText,
        input: { mode: "text" },
        requestId: introRequestId
      } satisfies AnswerRequest
    });
    expect(replay.status).toBe(200);
    expect(replay.data.status).toBe("generating");
    expect(replay.data.plan).toBeNull();
    expect(replay.data.answers).toHaveLength(1);
    expect(model.calls).toHaveLength(callsBeforeReplay);

    const explicitAdvance = await callJson<RoundDetail>(port, {
      method: "POST",
      path: `/api/rounds/${round.id}/advance`
    });
    expect(explicitAdvance.status).toBe(200);
    expect(model.calls).toHaveLength(callsBeforeReplay + 1);
  });

  it("starts clocks on first exposure and keeps generated prompts hidden until shown", async () => {
    const clock = { value: 1_000 };
    const model = new AdvancingModel(5_000, clock);
    const server = await startWorkspace(await createWorkspace(), {
      modelGateway: model,
      now: () => clock.value
    });
    const port = Number(new URL(server.origin).port);
    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    const round = await startRound(port, interview.id);

    expect(round.currentPrompt?.shownAt).toBeNull();
    expect(round.timing.startedAt).toBeNull();
    expect(round.timing.roundElapsedMs).toBe(0);

    clock.value = 5_000;
    const [firstShow, secondShow] = await Promise.all([
      showCurrentPrompt(port, round),
      showCurrentPrompt(port, round)
    ]);
    expect(firstShow.currentPrompt?.shownAt).toBe(5_000);
    expect(secondShow.currentPrompt?.shownAt).toBe(5_000);
    expect(firstShow.timing.startedAt).toBe(5_000);
    expect(secondShow.timing.startedAt).toBe(5_000);

    clock.value = 6_000;
    const afterIntro = JSON.parse(
      (await answerPrompt(port, firstShow, "按首次展示开始计时。")).body
    ) as RoundDetail;
    expect(afterIntro.currentPrompt?.shownAt).toBeNull();
    expect(afterIntro.timing.promptElapsedMs).toBeNull();
    expect(afterIntro.timing.roundElapsedMs).toBe(6_000);

    clock.value = 20_000;
    const shownQuestion = await showCurrentPrompt(port, afterIntro);
    expect(shownQuestion.currentPrompt?.shownAt).toBe(20_000);
    expect(shownQuestion.timing.promptElapsedMs).toBe(0);
    expect(shownQuestion.timing.roundElapsedMs).toBe(15_000);
  });

  it("rejects complete for a topic that has no main prompt", async () => {
    const model = new DeterministicModel({
      completeFirstQuestionOnce: true
    });
    const server = await startWorkspace(await createWorkspace(), {
      modelGateway: model
    });
    const port = Number(new URL(server.origin).port);
    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    const round = await startRound(port, interview.id);
    const afterIntro = JSON.parse(
      (await answerPrompt(port, round, "先验证题目必须存在。")).body
    ) as RoundDetail;

    expect(afterIntro.status).toBe("needs_retry");
    expect(afterIntro.plan?.topics).toHaveLength(2);
    expect(afterIntro.prompts).toHaveLength(1);

    const retried = await callJson<RoundDetail>(port, {
      method: "POST",
      path: `/api/rounds/${round.id}/advance`
    });
    expect(retried.status).toBe(200);
    expect(retried.data.status).toBe("awaiting_answer");
    expect(retried.data.currentPrompt?.topicId).toBe("topic_1");
  });

  it("does not steal a live generation claim from another service", async () => {
    const dataDir = await createWorkspace();
    const modelA = new DeterministicModel({ blockQuestionAt: 1 });
    const first = await startWorkspace(dataDir, {
      modelGateway: modelA
    });
    const firstPort = Number(new URL(first.origin).port);
    const resume = await createResume(firstPort);
    const interview = await createInterview(firstPort, resume.id);
    const round = await startRound(firstPort, interview.id);
    const pendingAnswer = answerPrompt(
      firstPort,
      round,
      "两个服务共享数据时只允许一个占用生成。"
    );
    await modelA.questionStarted;

    const modelB = new DeterministicModel();
    const second = await startWorkspace(dataDir, {
      modelGateway: modelB
    });
    const secondPort = Number(new URL(second.origin).port);
    try {
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(modelB.calls).toHaveLength(0);
      const live = await readRound(secondPort, round.id);
      expect(live.generation).toMatchObject({
        stage: "question",
        status: "in_flight"
      });
    } finally {
      modelA.releaseQuestion();
      await Promise.allSettled([pendingAnswer]);
      await stopWorkspace(first);
      await stopWorkspace(second);
    }
  });

  it("reclaims an expired claim through advance but never an unexpired claim", async () => {
    const dataDir = await createWorkspace();
    const clock = { value: 1_000 };
    const modelA = new DeterministicModel({ blockQuestionAt: 1 });
    const first = await startWorkspace(dataDir, {
      modelGateway: modelA,
      now: () => clock.value
    });
    const firstPort = Number(new URL(first.origin).port);
    const resume = await createResume(firstPort);
    const interview = await createInterview(firstPort, resume.id);
    const round = await startRound(firstPort, interview.id);
    const pendingAnswer = answerPrompt(
      firstPort,
      round,
      "租约过期后由显式推进接管。"
    );
    await modelA.questionStarted;

    const modelB = new DeterministicModel();
    const second = await startWorkspace(dataDir, {
      modelGateway: modelB,
      now: () => clock.value
    });
    const secondPort = Number(new URL(second.origin).port);
    try {
      clock.value = 120_999;
      const beforeExpiry = await callJson<RoundDetail>(secondPort, {
        method: "POST",
        path: `/api/rounds/${round.id}/advance`
      });
      expect(beforeExpiry.status).toBe(200);
      expect(beforeExpiry.data.generation.status).toBe("in_flight");
      expect(modelB.calls).toHaveLength(0);

      clock.value = 121_001;
      const reclaimed = await callJson<RoundDetail>(secondPort, {
        method: "POST",
        path: `/api/rounds/${round.id}/advance`
      });
      expect(reclaimed.status).toBe(200);
      expect(reclaimed.data.status).toBe("awaiting_answer");
      expect(reclaimed.data.currentPrompt?.topicId).toBe("topic_1");
      expect(modelB.calls.map((entry) => entry.purpose)).toEqual([
        "question"
      ]);
    } finally {
      modelA.releaseQuestion();
      await Promise.allSettled([pendingAnswer]);
      await stopWorkspace(first);
      await stopWorkspace(second);
    }
  });

  it("surfaces an expired claim as retryable after an early restart and advances once", async () => {
    const dataDir = await createWorkspace();
    const clock = { value: 1_000 };
    const modelA = new DeterministicModel({ blockQuestionAt: 1 });
    const first = await startWorkspace(dataDir, {
      modelGateway: modelA,
      now: () => clock.value
    });
    const firstPort = Number(new URL(first.origin).port);
    const resume = await createResume(firstPort);
    const interview = await createInterview(firstPort, resume.id);
    const round = await startRound(firstPort, interview.id);
    const introText = "提前重启后仍必须保留的合成自我介绍。";
    const pendingAnswer = answerPrompt(firstPort, round, introText);
    await modelA.questionStarted;

    const modelB = new DeterministicModel();
    const second = await startWorkspace(dataDir, {
      modelGateway: modelB,
      now: () => clock.value
    });
    const secondPort = Number(new URL(second.origin).port);
    try {
      clock.value = 120_999;
      const beforeExpiry = await readRound(secondPort, round.id);
      expect(beforeExpiry.status).toBe("generating");
      expect(beforeExpiry.generation.status).toBe("in_flight");
      expect(modelB.calls).toHaveLength(0);
      const liveSwitch = await callJson<Record<string, unknown>>(secondPort, {
        body: {
          requestId: nextRequestId("switch-live-claim"),
          route: {
            connectionId: "connection_backup",
            model: "model_backup"
          }
        },
        method: "POST",
        path: `/api/rounds/${round.id}/route`
      });
      expect(liveSwitch.status).toBe(409);

      clock.value = 121_001;
      const expired = await readRound(secondPort, round.id);
      expect(expired.status).toBe("needs_retry");
      expect(expired.generation.status).toBe("in_flight");

      const switched = await callJson<RoundDetail>(secondPort, {
        body: {
          requestId: nextRequestId("switch-expired-claim"),
          route: {
            connectionId: "connection_backup",
            model: "model_backup"
          }
        },
        method: "POST",
        path: `/api/rounds/${round.id}/route`
      });
      expect(switched.status).toBe(200);
      expect(switched.data.route).toEqual({
        connectionId: "connection_backup",
        model: "model_backup"
      });
      expect(switched.data.status).toBe("needs_retry");
      expect(switched.data.answers).toHaveLength(1);

      const advanced = await callJson<RoundDetail>(secondPort, {
        method: "POST",
        path: `/api/rounds/${round.id}/advance`
      });
      expect(advanced.status).toBe(200);
      expect(advanced.data.status).toBe("awaiting_answer");
      expect(advanced.data.answers).toHaveLength(1);
      expect(advanced.data.answers[0]?.text).toBe(introText);
      expect(modelB.calls.map((entry) => entry.purpose)).toEqual(["question"]);
    } finally {
      modelA.releaseQuestion();
      await Promise.allSettled([pendingAnswer]);
      await stopWorkspace(first);
      await stopWorkspace(second);
    }
  });

  it("stops local generation on close and recovers it from a restarted service", async () => {
    const dataDir = await createWorkspace();
    const modelA = new DeterministicModel({ blockQuestionAt: 1 });
    const first = await startWorkspace(dataDir, {
      modelGateway: modelA
    });
    const firstPort = Number(new URL(first.origin).port);
    const resume = await createResume(firstPort);
    const interview = await createInterview(firstPort, resume.id);
    const round = await startRound(firstPort, interview.id);
    const pendingAnswer = answerPrompt(
      firstPort,
      round,
      "关闭服务时必须中止旧任务。"
    );
    await modelA.questionStarted;

    const closeResult = await Promise.race([
      first.close().then(() => ({ completed: true })),
      new Promise<{ completed: boolean }>((resolve) => {
        setTimeout(() => resolve({ completed: false }), 500);
      })
    ]);
    if (!closeResult.completed) {
      modelA.releaseQuestion();
      await Promise.allSettled([pendingAnswer]);
      await first.close();
    } else {
      servers.delete(first);
      await Promise.allSettled([pendingAnswer]);
    }
    expect(closeResult.completed).toBe(true);

    const modelB = new DeterministicModel();
    const second = await startWorkspace(dataDir, {
      modelGateway: modelB
    });
    const secondPort = Number(new URL(second.origin).port);
    const recovered = await waitFor(
      () => readRound(secondPort, round.id),
      (detail) =>
        detail.status === "awaiting_answer" &&
        detail.currentPrompt?.topicId === "topic_1",
      "close and restart recovery"
    );
    expect(modelB.calls.map((entry) => entry.purpose)).toEqual([
      "question"
    ]);
    expect(recovered.answers).toHaveLength(1);
  });

  it("limits planning history to formal rounds before the current round", async () => {
    const model = new DeterministicModel();
    const server = await startWorkspace(await createWorkspace(), {
      modelGateway: model
    });
    const port = Number(new URL(server.origin).port);
    const resume = await createResume(port);
    const interview = await createInterview(port, resume.id);
    const firstRound = await startRound(port, interview.id);
    const secondRound = await startRound(port, interview.id);

    await answerPrompt(port, secondRound, "后开轮次先提交的回答。");
    await answerPrompt(port, firstRound, "先开轮次后提交的回答。");

    const firstPlanCall = model.calls.find(
      (entry) =>
        entry.purpose === "plan" &&
        entry.conversationId === firstRound.conversationId
    );
    expect(firstPlanCall).toBeDefined();
    const planInput = JSON.parse(
      firstPlanCall!.messages[1]!.content
    ) as { history: unknown[] };
    expect(planInput.history).toEqual([]);
  });
});
