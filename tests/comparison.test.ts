import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type {
  AnswerRequest,
  CreateInterviewRequest,
  CreateResumeRequest,
  Interview,
  ModelCompletionRequest,
  ModelGateway,
  ResumeDetail,
  ResumeVersion,
  RoundControlRequest,
  RoundDetail,
  StartRetestRequest,
  StartRoundRequest
} from "../packages/contracts/src/index.js";
import { summarizeInputTimings } from "../apps/service/src/reports.js";
import { startServer, type LocalServer } from "../apps/service/src/server.js";

interface ComparisonResponse {
  interviewId: string;
  formalRounds: Array<Record<string, any>>;
  commonDimensions: Array<Record<string, any>>;
  recurringGaps: Array<Record<string, any>>;
}

interface ReportContext {
  answers: Array<{
    id: string;
    topicId: string | null;
    text: string;
  }>;
  formalNumber: number;
  reportTopicStates: Array<{
    id: string;
    objective: string;
    status: string;
    title: string;
  }>;
  role: string;
  roundId: string;
  roundKind: "formal" | "retest";
}

class ComparisonModel implements ModelGateway {
  holdRole: string | null = null;
  reportStarted!: Promise<void>;
  private readonly formalNumbers = new Map<string, number>();
  private signalReportStarted: (() => void) | undefined;

  constructor(
    private readonly topics = [
      {
        id: "topic_1",
        title: "容量治理",
        objective: "说明容量模型、取舍和结果"
      },
      {
        id: "topic_2",
        title: "故障处置",
        objective: "说明定位、协作和恢复验证"
      },
      {
        id: "topic_3",
        title: "跨团队推进",
        objective: "说明协调、影响和验证"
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
  }

  async complete(
    input: ModelCompletionRequest,
    signal: AbortSignal
  ): Promise<string> {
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
      return JSON.stringify({ topics: this.topics, version: 1 });
    }
    if (input.purpose === "question") {
      const prompts = (context.prompts ?? []) as Array<{
        kind: string;
        topicId: string | null;
      }>;
      const topicPrompts = prompts.filter(
        (prompt) => prompt.topicId === context.currentTopicId
      );
      if (topicPrompts.length === 0) {
        const topic = (context.plan ?? []).find(
          (item: { id: string }) => item.id === context.currentTopicId
        );
        return JSON.stringify({
          action: "ask",
          followUpNumber: 0,
          kind: "question",
          text: `请说明${topic?.title ?? "该主题"}中的取舍和结果。`,
          topicId: context.currentTopicId,
          version: 1
        });
      }
      if (!topicPrompts.some((prompt) => prompt.kind === "follow_up")) {
        return JSON.stringify({
          action: "ask",
          followUpNumber: 1,
          kind: "follow_up",
          text: "你如何验证结果？",
          topicId: context.currentTopicId,
          version: 1
        });
      }
      return JSON.stringify({ action: "complete", version: 1 });
    }
    if (input.purpose !== "report") {
      throw new Error(`Unexpected model purpose: ${input.purpose}`);
    }

    const reportContext = context as unknown as ReportContext;
    if (this.holdRole === reportContext.role) {
      this.signalReportStarted?.();
      await new Promise<void>((resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => reject(new Error("Synthetic comparison report aborted")),
          { once: true }
        );
      });
    }
    if (
      reportContext.roundKind === "formal" &&
      !this.formalNumbers.has(reportContext.roundId)
    ) {
      this.formalNumbers.set(
        reportContext.roundId,
        this.formalNumbers.size + 1
      );
    }
    return JSON.stringify(
      this.report(
        reportContext,
        this.formalNumbers.get(reportContext.roundId) ?? 0
      )
    );
  }

  private report(
    context: ReportContext,
    formalNumber: number
  ): unknown {
    return {
      learningPlan: [
        {
          id: "comparison_plan",
          lookAt: "回看本轮原始回答",
          practice: "重新说明取舍和验证",
          priority: 1,
          title: "补齐验证",
          verify: "能说清指标和停止条件",
          wording: "我会先说明指标，再说明停止条件。"
        }
      ],
      questions: context.reportTopicStates.map((topic) => {
        const answer = context.answers.find(
          (item) => item.topicId === topic.id
        );
        if (topic.status === "answered" && answer) {
          const evidence = [
            {
              answerId: answer.id,
              end: answer.text.length,
              quote: answer.text,
              start: 0
            }
          ];
          const childScore = topic.id === "topic_1" ? 5 : 3;
          const formalScore = formalNumber === 1 ? 2 : 4;
          const dimensions =
            context.roundKind === "retest"
              ? [
                  {
                    evidence,
                    id: "technical_accuracy",
                    reason: "重练回答给出了可验证结果。",
                    score: childScore
                  }
                ]
              : formalNumber === 1
                ? [
                    {
                      evidence,
                      id: "technical_accuracy",
                      reason: "技术判断可定位。",
                      score: 2
                    },
                    {
                      evidence,
                      id: "communication",
                      reason: "表达基本清楚。",
                      score: 3
                    },
                    {
                      evidence,
                      id: "depth_tradeoffs",
                      reason: "取舍说明不完整。",
                      score: 2
                    }
                  ]
                : [
                    {
                      evidence,
                      id: "technical_accuracy",
                      reason: "技术判断更完整。",
                      score: 4
                    }
                  ];
          return {
            dimensions,
            evidence,
            gaps: [],
            improvements: ["补充验证指标。"],
            referenceAnswer: null,
            score:
              context.roundKind === "retest" ? childScore : formalScore,
            strengths: ["说明了个人动作。"],
            topicId: topic.id
          };
        }
        if (topic.status === "skipped") {
          return {
            dimensions: [],
            evidence: answer
              ? [
                  {
                    answerId: answer.id,
                    end: answer.text.length,
                    quote: answer.text,
                    start: 0
                  }
                ]
              : [],
            gaps: ["缺少验证结果"],
            improvements: ["补齐验证闭环。"],
            referenceAnswer: "说明指标、观测窗口和停止条件。",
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
}

let requestSequence = 0;
const servers = new Set<LocalServer>();
const directories: string[] = [];

function nextRequestId(prefix: string): string {
  requestSequence += 1;
  return `${prefix}-${requestSequence}`;
}

async function createWorkspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "interviewall-comparison-"));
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
  markdown = "# 合成候选人\n\n- 交易系统容量治理"
): Promise<ResumeDetail> {
  const response = await callJson<ResumeDetail>(
    server,
    "POST",
    "/api/resumes",
    {
      markdown,
      name: "对比合成简历",
      requestId: nextRequestId("comparison-resume")
    } satisfies CreateResumeRequest
  );
  expect(response.status).toBe(201);
  return response.data;
}

async function createInterview(
  server: LocalServer,
  resumeId: string,
  role = "对比 SRE"
): Promise<Interview> {
  const response = await callJson<Interview>(
    server,
    "POST",
    "/api/interviews",
    {
      jd: "负责合成交易系统的稳定性、容量和故障响应。",
      requestId: nextRequestId("comparison-interview"),
      resumeId,
      role
    } satisfies CreateInterviewRequest
  );
  expect(response.status).toBe(201);
  return response.data;
}

async function saveVersion(
  server: LocalServer,
  resume: ResumeDetail,
  baseVersionId: string,
  versionNumber: number
): Promise<ResumeVersion> {
  const response = await callJson<ResumeVersion>(
    server,
    "POST",
    `/api/resumes/${resume.id}/versions`,
    {
      baseVersionId,
      markdown: `# 合成候选人\n\n- 交易系统容量治理 v${versionNumber}`,
      requestId: nextRequestId(`comparison-resume-v${versionNumber}`)
    }
  );
  expect(response.status).toBe(200);
  return response.data;
}

async function startRound(
  server: LocalServer,
  interviewId: string
): Promise<RoundDetail> {
  const response = await callJson<RoundDetail>(
    server,
    "POST",
    `/api/interviews/${interviewId}/rounds`,
    {
      ignoreHistory: false,
      requestId: nextRequestId("comparison-round"),
      route: {
        connectionId: "comparison-route",
        model: "comparison-model"
      }
    } satisfies StartRoundRequest
  );
  expect(response.status).toBe(201);
  const deadline = Date.now() + 4_000;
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

async function waitForCurrentTopic(
  server: LocalServer,
  roundId: string,
  topicId: string
): Promise<RoundDetail> {
  const deadline = Date.now() + 4_000;
  let last: RoundDetail | undefined;
  while (Date.now() < deadline) {
    last = await readRound(server, roundId);
    if (last.currentPrompt?.topicId === topicId) {
      return last;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(
    `Round ${roundId} did not reach ${topicId}; last prompt was ` +
      `${last?.currentPrompt?.topicId ?? "none"}`
  );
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
  const response = await callJson<RoundDetail>(
    server,
    "POST",
    `/api/rounds/${round.id}/prompts/${promptId}/answer`,
    {
      input: { mode: "text" },
      requestId: nextRequestId("comparison-answer"),
      text
    } satisfies AnswerRequest
  );
  expect(response.status).toBe(200);
  const deadline = Date.now() + 4_000;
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
    { requestId: nextRequestId("comparison-skip") }
  );
  expect(response.status).toBe(200);
  const deadline = Date.now() + 4_000;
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

async function finishRound(
  server: LocalServer,
  roundId: string
): Promise<RoundDetail> {
  const response = await callJson<RoundDetail>(
    server,
    "POST",
    `/api/rounds/${roundId}/finish`,
    {
      requestId: nextRequestId("comparison-finish")
    } satisfies RoundControlRequest
  );
  expect(response.status).toBe(200);
  return response.data;
}

async function waitForReportStatus(
  server: LocalServer,
  roundId: string,
  status: string
): Promise<Record<string, any>> {
  const deadline = Date.now() + 4_000;
  let last: Record<string, any> | undefined;
  while (Date.now() < deadline) {
    const response = await callJson<Record<string, any>>(
      server,
      "GET",
      `/api/rounds/${roundId}/report`
    );
    expect(response.status).toBe(200);
    last = response.data;
    if (last.status === status) {
      return last;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(
    `Report ${roundId} did not reach ${status}; last state: ` +
      JSON.stringify(last)
  );
}

async function readComparison(
  server: LocalServer,
  interviewId: string
): Promise<ComparisonResponse> {
  const response = await callJson<ComparisonResponse>(
    server,
    "GET",
    `/api/interviews/${interviewId}/comparison`
  );
  expect(response.status).toBe(200);
  return response.data;
}

async function completeSelectedTopic(
  server: LocalServer,
  round: RoundDetail
): Promise<RoundDetail> {
  const first = await answerCurrent(
    server,
    round,
    "我先说明取舍，再用容量指标验证结果。"
  );
  const followUp = await readRound(server, first.id);
  expect(followUp.currentPrompt?.kind).toBe("follow_up");
  return answerCurrent(
    server,
    followUp,
    "我连续观察十分钟，并以错误率恢复作为停止条件。"
  );
}

afterEach(async () => {
  await Promise.all([...servers].map((server) => server.close()));
  servers.clear();
  await Promise.all(
    directories.splice(0).map((directory) =>
      rm(directory, {
        force: true,
        maxRetries: 3,
        recursive: true,
        retryDelay: 50
      })
    )
  );
});

describe("interview comparisons", () => {
  it("aggregates exact count, total, and average for text and voice timings", () => {
    expect(
      summarizeInputTimings([
        {
          elapsedMs: 1_000,
          inputMode: "text",
          timing: { mode: "text", pausedMs: 0, totalMs: 1_000 }
        },
        {
          elapsedMs: 3_000,
          inputMode: "text",
          timing: { mode: "text", pausedMs: 500, totalMs: 3_000 }
        },
        {
          elapsedMs: 2_000,
          inputMode: "voice",
          timing: {
            calibrationMs: 100,
            confirmationMs: 100,
            mode: "voice",
            pausedMs: 0,
            recordedMs: 1_000,
            recordingStartWaitMs: 500,
            totalMs: 2_000,
            transcriptionMs: 200,
            uploadMs: 100
          }
        },
        {
          elapsedMs: 5_000,
          inputMode: "voice",
          timing: {
            calibrationMs: 300,
            confirmationMs: 200,
            mode: "voice",
            pausedMs: 400,
            recordedMs: 2_000,
            recordingStartWaitMs: 1_500,
            totalMs: 5_000,
            transcriptionMs: 600,
            uploadMs: 200
          }
        },
        {
          elapsedMs: 8_000,
          inputMode: "voice",
          timing: {
            calibrationMs: 500,
            confirmationMs: 300,
            mode: "voice",
            pausedMs: 600,
            recordedMs: 3_000,
            recordingStartWaitMs: 2_500,
            totalMs: 8_000,
            transcriptionMs: 900,
            uploadMs: 300
          }
        }
      ])
    ).toEqual([
      {
        answerCount: 2,
        averageMs: 2_000,
        elapsedMs: 4_000,
        inputMode: "text"
      },
      {
        answerCount: 3,
        averageMs: 3_500,
        elapsedMs: 10_500,
        inputMode: "voice",
        voiceTiming: {
          calibrationMs: 900,
          confirmationMs: 600,
          pausedMs: 1_000,
          recordedMs: 6_000,
          recordingStartWaitMs: 4_500,
          transcriptionMs: 1_700,
          uploadMs: 600
        }
      }
    ]);
  });

  it("derives historical voice comparison time from stored speech phases", () => {
    expect(
      summarizeInputTimings([
        {
          elapsedMs: 4_000,
          inputMode: "text",
          timing: { mode: "text", pausedMs: 0, totalMs: 4_000 }
        },
        {
          elapsedMs: 15_000,
          inputMode: "voice",
          timing: {
            calibrationMs: 3_000,
            confirmationMs: 1_000,
            mode: "voice",
            pausedMs: 0,
            recordedMs: 6_000,
            recordingStartWaitMs: 4_000,
            totalMs: 15_000,
            transcriptionMs: 2_000,
            uploadMs: 1_000
          }
        }
      ])
    ).toEqual([
      {
        answerCount: 1,
        averageMs: 4_000,
        elapsedMs: 4_000,
        inputMode: "text"
      },
      {
        answerCount: 1,
        averageMs: 10_000,
        elapsedMs: 10_000,
        inputMode: "voice",
        voiceTiming: {
          calibrationMs: 3_000,
          confirmationMs: 1_000,
          pausedMs: 0,
          recordedMs: 6_000,
          recordingStartWaitMs: 4_000,
          transcriptionMs: 2_000,
          uploadMs: 1_000
        }
      }
    ]);
  });

  it("keeps formal rounds in sequence and nests child topic comparisons", async () => {
    const model = new ComparisonModel();
    const server = await startWorkspace(await createWorkspace(), model);
    const resume = await createResume(server);
    const interview = await createInterview(server, resume.id);

    let formalOne = await startRound(server, interview.id);
    formalOne = await answerCurrent(
      server,
      formalOne,
      "八年合成交易系统 SRE 经验。"
    );
    formalOne = await waitForCurrentTopic(
      server,
      formalOne.id,
      "topic_1"
    );
    await completeSelectedTopic(server, formalOne);
    formalOne = await waitForCurrentTopic(
      server,
      formalOne.id,
      "topic_2"
    );
    formalOne = await skipCurrent(server, formalOne);
    formalOne = await finishRound(server, formalOne.id);
    await waitForReportStatus(server, formalOne.id, "ready");

    const childOneResponse = await callJson<RoundDetail>(
      server,
      "POST",
      `/api/rounds/${formalOne.id}/retest`,
      {
        parentRoundId: formalOne.id,
        questionIds: ["topic_2"],
        requestId: nextRequestId("comparison-child-1"),
        route: {
          connectionId: "comparison-child-route",
          model: "comparison-child-model"
        }
      } satisfies StartRetestRequest
    );
    expect(childOneResponse.status).toBe(200);
    let childOne = await waitForCurrentTopic(
      server,
      childOneResponse.data.id,
      "topic_2"
    );
    childOne = await completeSelectedTopic(server, childOne);
    childOne = await readRound(server, childOne.id);
    await waitForReportStatus(server, childOne.id, "ready");

    const resumeV2 = await saveVersion(
      server,
      resume,
      resume.versions[0]!.id,
      2
    );
    const childTwoResponse = await callJson<RoundDetail>(
      server,
      "POST",
      `/api/rounds/${formalOne.id}/retest`,
      {
        parentRoundId: formalOne.id,
        questionIds: ["topic_1"],
        requestId: nextRequestId("comparison-child-2"),
        route: {
          connectionId: "comparison-child-route",
          model: "comparison-child-model"
        }
      } satisfies StartRetestRequest
    );
    expect(childTwoResponse.status).toBe(200);
    let childTwo = await waitForCurrentTopic(
      server,
      childTwoResponse.data.id,
      "topic_1"
    );
    childTwo = await completeSelectedTopic(server, childTwo);
    childTwo = await readRound(server, childTwo.id);
    await waitForReportStatus(server, childTwo.id, "ready");

    const resumeV3 = await saveVersion(server, resume, resumeV2.id, 3);
    let formalTwo = await startRound(server, interview.id);
    formalTwo = await answerCurrent(
      server,
      formalTwo,
      "第二轮合成自我介绍。"
    );
    formalTwo = await waitForCurrentTopic(
      server,
      formalTwo.id,
      "topic_1"
    );
    await completeSelectedTopic(server, formalTwo);
    formalTwo = await waitForCurrentTopic(
      server,
      formalTwo.id,
      "topic_2"
    );
    formalTwo = await skipCurrent(server, formalTwo);
    formalTwo = await finishRound(server, formalTwo.id);
    await waitForReportStatus(server, formalTwo.id, "ready");

    const comparison = await readComparison(server, interview.id);
    expect(comparison.formalRounds.map((round) => round.formalNumber)).toEqual([
      1,
      2
    ]);
    expect(
      comparison.formalRounds.map((round) => round.averageScore)
    ).toEqual([2, 4]);
    expect(
      comparison.formalRounds.map((round) => round.reportStatus)
    ).toEqual(["ready", "ready"]);
    expect(
      comparison.formalRounds.map(
        (round) => round.resumeVersion.versionNumber
      )
    ).toEqual([1, 3]);
    expect(
      comparison.formalRounds[0].children.map(
        (child: Record<string, any>) => child.roundId
      )
    ).toEqual([childOne.id, childTwo.id]);
    expect(comparison.formalRounds[1].children).toEqual([]);
    expect(comparison.commonDimensions.map((item) => item.id)).toEqual([
      "technical_accuracy"
    ]);
    expect(comparison.recurringGaps).toEqual([
      expect.objectContaining({
        text: "缺少验证结果",
        occurrences: expect.arrayContaining([
          expect.objectContaining({
            formalNumber: 1,
            roundId: formalOne.id,
            topicId: "topic_2"
          }),
          expect.objectContaining({
            formalNumber: 2,
            roundId: formalTwo.id,
            topicId: "topic_2"
          })
        ])
      })
    ]);

    const childTwoProjection =
      comparison.formalRounds[0].children[1];
    expect(childTwoProjection).toMatchObject({
      parentRoundId: formalOne.id,
      resumeVersion: { versionNumber: 2 },
      roundId: childTwo.id,
      topics: [
        expect.objectContaining({
          childScore: 5,
          parentScore: 2,
          topicId: "topic_1"
        })
      ]
    });
    expect(
      comparison.formalRounds[0].children[0].topics[0]
    ).toMatchObject({
      childScore: 3,
      parentScore: null,
      topicId: "topic_2"
    });
    expect(comparison.formalRounds[0].inputTimings).toEqual([
      expect.objectContaining({
        answerCount: expect.any(Number),
        inputMode: "text"
      })
    ]);
    expect(
      comparison.formalRounds.some(
        (round) =>
          round.roundKind === "retest" ||
          round.inputTimings.some(
            (timing: Record<string, any>) => timing.inputMode === "voice"
          )
      )
    ).toBe(false);
    expect(resumeV3.versionNumber).toBe(3);
  });

  it("does not claim common dimensions while a formal report is incomplete", async () => {
    const model = new ComparisonModel();
    const server = await startWorkspace(await createWorkspace(), model);
    const resume = await createResume(server);
    const interview = await createInterview(server, resume.id);

    let readyRound = await startRound(server, interview.id);
    readyRound = await answerCurrent(
      server,
      readyRound,
      "第一轮合成自我介绍。"
    );
    readyRound = await waitForCurrentTopic(
      server,
      readyRound.id,
      "topic_1"
    );
    await completeSelectedTopic(server, readyRound);
    readyRound = await waitForCurrentTopic(
      server,
      readyRound.id,
      "topic_2"
    );
    readyRound = await skipCurrent(server, readyRound);
    readyRound = await finishRound(server, readyRound.id);
    await waitForReportStatus(server, readyRound.id, "ready");

    model.holdRole = interview.role;
    let partialRound = await startRound(server, interview.id);
    partialRound = await answerCurrent(
      server,
      partialRound,
      "第二轮合成自我介绍。"
    );
    partialRound = await waitForCurrentTopic(
      server,
      partialRound.id,
      "topic_1"
    );
    partialRound = await skipCurrent(server, partialRound);
    partialRound = await finishRound(server, partialRound.id);
    await model.reportStarted;

    const comparison = await readComparison(server, interview.id);
    expect(comparison.formalRounds).toHaveLength(2);
    expect(
      comparison.formalRounds.map((round) => round.reportStatus)
    ).toEqual(["ready", expect.stringMatching(/^(pending|generating)$/)]);
    expect(comparison.formalRounds[0].dimensions.length).toBeGreaterThan(0);
    expect(comparison.formalRounds[1].dimensions).toEqual([]);
    expect(comparison.commonDimensions).toEqual([]);
  });

  it("leaves all-skipped scores empty instead of turning them into zero", async () => {
    const model = new ComparisonModel();
    const server = await startWorkspace(await createWorkspace(), model);
    const resume = await createResume(server);
    const interview = await createInterview(server, resume.id);

    let round = await startRound(server, interview.id);
    round = await answerCurrent(server, round, "合成自我介绍。");
    round = await waitForCurrentTopic(server, round.id, "topic_1");
    round = await skipCurrent(server, round);
    round = await finishRound(server, round.id);
    await waitForReportStatus(server, round.id, "ready");

    const comparison = await readComparison(server, interview.id);
    expect(comparison.formalRounds).toHaveLength(1);
    expect(comparison.formalRounds[0]).toMatchObject({
      averageScore: null,
      coverage: {
        plannedTopics: 6,
        ratio: 0,
        scoredQuestions: 0
      },
      dimensions: [],
      reportStatus: "ready"
    });
    expect(
      comparison.formalRounds[0].topics.every(
        (topic: Record<string, any>) => topic.score === null
      )
    ).toBe(true);
    expect(comparison.commonDimensions).toEqual([]);
    expect(comparison.recurringGaps).toEqual([]);
  });

  it("handles an empty interview and does not invent a partial report", async () => {
    const model = new ComparisonModel();
    const server = await startWorkspace(await createWorkspace(), model);
    const resume = await createResume(server);
    const emptyInterview = await createInterview(
      server,
      resume.id,
      "空对比 SRE"
    );
    expect(await readComparison(server, emptyInterview.id)).toMatchObject({
      commonDimensions: [],
      formalRounds: [],
      recurringGaps: []
    });

    const partialRole = "部分报告 SRE";
    model.holdRole = partialRole;
    const partialInterview = await createInterview(
      server,
      resume.id,
      partialRole
    );
    let partialRound = await startRound(server, partialInterview.id);
    partialRound = await answerCurrent(
      server,
      partialRound,
      "合成自我介绍。"
    );
    partialRound = await waitForCurrentTopic(
      server,
      partialRound.id,
      "topic_1"
    );
    partialRound = await skipCurrent(server, partialRound);
    partialRound = await finishRound(server, partialRound.id);
    await model.reportStarted;

    const comparison = await readComparison(server, partialInterview.id);
    expect(comparison.formalRounds).toHaveLength(1);
    expect(comparison.formalRounds[0]).toMatchObject({
      averageScore: null,
      coverage: null,
      dimensions: [],
      reportStatus: expect.stringMatching(/^(pending|generating)$/),
      topics: []
    });
    expect(comparison.formalRounds[0].averageScore).not.toBe(0);
  });
});
