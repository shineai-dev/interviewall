import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import type {
  Interview,
  InterviewReport,
  ModelCompletionRequest,
  ModelGateway,
  ResumeDetail,
  ResumeVersion,
  RoundDetail
} from "../packages/contracts/src/index.js";
import { startServer, type LocalServer } from "../apps/service/src/server.js";

interface OptimizationEvidence {
  answerId: string;
  promptId: string;
  topicId: string | null;
  questionTitle: string;
  text: string;
  quote: string;
  start: number;
  end: number;
  kind: "introduction" | "question";
}

interface OptimizationDraft {
  id: string;
  resumeId: string;
  roundId: string | null;
  interviewId: string | null;
  status: "generating" | "ready" | "failed" | "committed" | "discarded";
  revision: number;
  baseVersion: ResumeVersion;
  sourceVersion: ResumeVersion | null;
  generatedMarkdown: string;
  markdown: string;
  evidence: OptimizationEvidence[];
  report: InterviewReport | null;
  committedVersionId: string | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

interface ReportState {
  roundId: string;
  status: "pending" | "generating" | "ready" | "failed";
  report: InterviewReport | null;
}

interface ResumeVersionResponse {
  error?: {
    code: string;
    message: string;
    currentVersion?: ResumeVersion;
    draft?: OptimizationDraft;
  };
}

const FIRST_ANSWER =
  "我主导了交易系统的容量治理，把峰值错误率从 2% 降到 0.3%，并将延迟降低 20%，连续观察十分钟。Led a migration and reduced latency by 20%. 20% reduction in latency.";
const SECOND_REFERENCE =
  "HYPOTHETICAL_SHOULD_NOT_APPEAR 我曾虚构完成一次跨洲迁移。";

const topics = [
  {
    id: "topic_1",
    title: "容量治理",
    objective: "说明个人动作、取舍和实际结果"
  },
  {
    id: "topic_2",
    title: "跨团队推进",
    objective: "说明协调和验证"
  }
] as const;

class OptimizationModel implements ModelGateway {
  readonly calls: ModelCompletionRequest[] = [];
  failResumeAttempts = 0;
  resumeAttempts = 0;
  reportEvidenceQuote?: string;
  generatedCitations:
    | ((context: Record<string, any>, attempt: number) => string[])
    | undefined;
  generatedMarkdown:
    | ((context: Record<string, any>, attempt: number) => string)
    | undefined;

  async complete(input: ModelCompletionRequest): Promise<string> {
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
      return JSON.stringify({ topics, version: 1 });
    }

    if (input.purpose === "question") {
      const prompts = (context.prompts ?? []) as Array<{
        topicId: string | null;
      }>;
      if (
        prompts.some((prompt) => prompt.topicId === context.currentTopicId)
      ) {
        return JSON.stringify({ action: "complete", version: 1 });
      }
      const topic = topics.find(
        (item) => item.id === context.currentTopicId
      );
      return JSON.stringify({
        action: "ask",
        followUpNumber: 0,
        kind: "question",
        text: `请说明${topic?.title ?? "该主题"}中的个人动作、取舍和结果。`,
        topicId: context.currentTopicId,
        version: 1
      });
    }

    if (input.purpose === "report") {
      return JSON.stringify({
        learningPlan: [
          {
            id: "practice_1",
            lookAt: "容量治理的原始回答",
            practice: "重讲容量治理决策",
            priority: 1,
            title: "补齐验证闭环",
            verify: "说明错误率、观测窗口和停止条件",
            wording: "我先确认容量瓶颈，再用错误率验证恢复。"
          }
        ],
        questions: (context.reportTopicStates as Array<{
          id: string;
          status: string;
        }>).map((topic) => {
          const answer = (
            context.answers as Array<{
              id: string;
              text: string;
              topicId: string | null;
            }>
          ).find((item) => item.topicId === topic.id);
          const quote = this.reportEvidenceQuote ?? answer?.text ?? "";
          const start = answer?.text.indexOf(quote) ?? 0;
          const evidence =
            topic.status === "answered" && answer
              ? [
                  {
                    answerId: answer.id,
                    end: start + quote.length,
                    quote,
                    start
                  }
                ]
              : [];
          return {
            dimensions:
              topic.status === "answered"
                ? [
                    {
                      evidence,
                      id: "technical_accuracy",
                      reason: "回答包含可核验的个人动作和结果。",
                      score: 4
                    }
                  ]
                : [],
            evidence,
            gaps:
              topic.status === "skipped"
                ? ["缺少跨团队结果验证"]
                : [],
            improvements:
              topic.status === "skipped"
                ? ["按目标、分歧、决策和验证重讲。"]
                : ["补上停止条件。"],
            referenceAnswer:
              topic.status === "skipped" ? SECOND_REFERENCE : null,
            score: topic.status === "answered" ? 4 : null,
            strengths:
              topic.status === "answered"
                ? ["给出了可核验的个人动作。"]
                : [],
            topicId: topic.id
          };
        }),
        version: 1
      });
    }

    if (input.purpose !== "resume") {
      throw new Error(`Unexpected purpose: ${input.purpose}`);
    }

    this.resumeAttempts += 1;
    if (this.resumeAttempts <= this.failResumeAttempts) {
      throw new Error("Synthetic optimization provider failure");
    }
    const markdown =
      this.generatedMarkdown?.(context, this.resumeAttempts) ??
      `${context.baseResume.markdown}\n${
        (context.evidence as Array<unknown> | undefined)?.length
          ? "- 主导容量治理，将峰值错误率从 2% 降到 0.3%。"
          : "- 优化表述：负责交易系统的可靠性。"
      }`;
    return JSON.stringify({
      citedAnswerIds:
        this.generatedCitations?.(context, this.resumeAttempts) ??
        (context.evidence as Array<{ answerId: string }> | undefined)?.map(
          (item) => item.answerId
        ) ?? [],
      markdown
    });
  }
}

class HeldOptimizationModel implements ModelGateway {
  private releasePromise: Promise<void> | undefined;
  private releaseResolve: (() => void) | undefined;
  private startedResolve: (() => void) | undefined;
  private abortedResolve: (() => void) | undefined;
  readonly aborted: Promise<void>;
  readonly started: Promise<void>;
  resumeCalls = 0;

  constructor() {
    this.started = new Promise((resolve) => {
      this.startedResolve = resolve;
    });
    this.aborted = new Promise((resolve) => {
      this.abortedResolve = resolve;
    });
  }

  release(): void {
    this.releaseResolve?.();
  }

  async complete(
    input: ModelCompletionRequest,
    signal: AbortSignal
  ): Promise<string> {
    if (input.purpose !== "resume") {
      throw new Error(`Unexpected purpose: ${input.purpose}`);
    }
    this.resumeCalls += 1;
    this.startedResolve?.();
    this.releasePromise ??= new Promise((resolve) => {
      this.releaseResolve = resolve;
    });
    await new Promise<void>((resolve, reject) => {
      void this.releasePromise!.then(resolve);
      signal.addEventListener(
        "abort",
        () => {
          this.abortedResolve?.();
          reject(new Error("Synthetic optimization aborted"));
        },
        { once: true }
      );
      if (signal.aborted) {
        this.abortedResolve?.();
        reject(new Error("Synthetic optimization aborted"));
      }
    });
    const context = JSON.parse(
      input.messages[1]?.content ?? "{}"
    ) as Record<string, any>;
    return JSON.stringify({
      citedAnswerIds: [],
      markdown: `${context.baseResume.markdown}\n- Late first-service suggestion`
    });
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
  const directory = await mkdtemp(join(tmpdir(), "interviewall-optimization-"));
  directories.push(directory);
  return directory;
}

async function startWorkspace(
  dataDir: string,
  modelGateway: ModelGateway,
  now?: () => number
): Promise<LocalServer> {
  const server = await startServer({
    dataDir,
    modelGateway,
    port: 0,
    ...(now ? { now } : {})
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
  const response = await callJson<ResumeDetail>(server, "POST", "/api/resumes", {
    markdown,
    name: "优化用合成简历",
    requestId: nextRequestId("optimization-resume")
  });
  expect(response.status).toBe(201);
  return response.data;
}

async function saveResume(
  server: LocalServer,
  resumeId: string,
  baseVersionId: string,
  markdown: string
): Promise<ResumeVersion> {
  const response = await callJson<ResumeVersion>(
    server,
    "POST",
    `/api/resumes/${encodeURIComponent(resumeId)}/versions`,
    {
      baseVersionId,
      markdown,
      requestId: nextRequestId("optimization-save")
    }
  );
  expect(response.status).toBe(200);
  return response.data;
}

async function createInterview(
  server: LocalServer,
  resumeId: string
): Promise<Interview> {
  const response = await callJson<Interview>(
    server,
    "POST",
    "/api/interviews",
    {
      jd: "负责合成交易系统的稳定性与容量治理。",
      requestId: nextRequestId("optimization-interview"),
      resumeId,
      role: "高级 SRE"
    }
  );
  expect(response.status).toBe(201);
  return response.data;
}

async function startRound(
  server: LocalServer,
  interviewId: string
): Promise<RoundDetail> {
  const response = await callJson<RoundDetail>(
    server,
    "POST",
    `/api/interviews/${encodeURIComponent(interviewId)}/rounds`,
    {
      ignoreHistory: false,
      requestId: nextRequestId("optimization-round"),
      route: {
        connectionId: "synthetic-optimization-route",
        model: "synthetic-optimization-model"
      }
    }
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
    `/api/rounds/${encodeURIComponent(round.id)}/prompts/${encodeURIComponent(promptId)}/answer`,
    {
      input: { mode: "text" },
      requestId: nextRequestId("optimization-answer"),
      text
    }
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

async function readRound(
  server: LocalServer,
  roundId: string
): Promise<RoundDetail> {
  const response = await callJson<RoundDetail>(
    server,
    "GET",
    `/api/rounds/${encodeURIComponent(roundId)}`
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
    `/api/rounds/${encodeURIComponent(roundId)}/finish`,
    { requestId: nextRequestId("optimization-finish") }
  );
  expect(response.status).toBe(200);
  return response.data;
}

async function waitForReadyReport(
  server: LocalServer,
  roundId: string
): Promise<InterviewReport> {
  const deadline = Date.now() + 5_000;
  let last: ReportState | undefined;
  while (Date.now() < deadline) {
    const response = await callJson<ReportState>(
      server,
      "GET",
      `/api/rounds/${encodeURIComponent(roundId)}/report`
    );
    expect(response.status).toBe(200);
    last = response.data;
    if (last.status === "ready" && last.report) {
      return last.report;
    }
    if (last.status === "failed") {
      throw new Error(`Synthetic report failed: ${JSON.stringify(last)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Report did not become ready: ${JSON.stringify(last)}`);
}

async function completeRoundWithReport(
  server: LocalServer,
  round: RoundDetail,
  firstAnswer = FIRST_ANSWER
): Promise<RoundDetail> {
  const afterIntro = await answerCurrent(
    server,
    round,
    "八年合成交易系统 SRE 经验，负责容量和故障处置。"
  );
  const afterFirstAnswer = await answerCurrent(server, afterIntro, firstAnswer);
  const secondTopic = await readRound(server, afterFirstAnswer.id);
  const promptId = secondTopic.currentPrompt?.id;
  if (!promptId) {
    throw new Error("Expected the second topic prompt");
  }
  const skipped = await callJson<RoundDetail>(
    server,
    "POST",
    `/api/rounds/${encodeURIComponent(secondTopic.id)}/prompts/${encodeURIComponent(promptId)}/skip`,
    { requestId: nextRequestId("optimization-skip") }
  );
  expect(skipped.status).toBe(200);
  const ended = await finishRound(server, skipped.data.id);
  expect(ended.status).toBe("ended");
  await waitForReadyReport(server, ended.id);
  return ended;
}

async function createDraft(
  server: LocalServer,
  input: {
    resumeId: string;
    roundId?: string;
    requestId: string;
  }
): Promise<OptimizationDraft> {
  const response = await callJson<OptimizationDraft>(
    server,
    "POST",
    "/api/optimization/drafts",
    {
      ...input,
      route: {
        connectionId: "synthetic-optimization-route",
        model: "synthetic-optimization-model"
      }
    }
  );
  expect([200, 201]).toContain(response.status);
  return response.data;
}

async function updateDraft(
  server: LocalServer,
  draft: OptimizationDraft,
  markdown: string
): Promise<OptimizationDraft> {
  const response = await callJson<OptimizationDraft>(
    server,
    "PATCH",
    `/api/optimization/drafts/${encodeURIComponent(draft.id)}`,
    { markdown, revision: draft.revision }
  );
  expect(response.status).toBe(200);
  return response.data;
}

async function commitDraft(
  server: LocalServer,
  draft: OptimizationDraft,
  requestId: string
): Promise<{ data: ResumeVersion; status: number }> {
  return callJson<ResumeVersion>(
    server,
    "POST",
    `/api/optimization/drafts/${encodeURIComponent(draft.id)}/commit`,
    { requestId, revision: draft.revision }
  );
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

describe("resume optimization drafts", () => {
  it.each([
    [
      "20% reduction in latency",
      "20% reduction in latency, verified by the SRE team"
    ],
    [
      "2.5% reduction in latency",
      "２．５％ REDUCTION  IN LATENCY， as confirmed by the SRE team."
    ],
    [
      "20% reduction in latency",
      "20% reduction in latency, verified by Site Reliability Engineering team"
    ],
    [
      "Handled 1,200 events",
      "Handled 1,200 events"
    ]
  ])("accepts leading quantified claim %s with source %s", async (claim, source) => {
    const model = new OptimizationModel();
    const markdown = `# 合成候选人\n\n- ${claim}`;
    model.generatedMarkdown = () => markdown;
    const workspace = await startWorkspace(await createWorkspace(), model);
    const resume = await createResume(
      workspace,
      `# 合成候选人\n\n- ${source}`
    );

    const draft = await createDraft(workspace, {
      requestId: nextRequestId("optimization-leading-quantified-source"),
      resumeId: resume.id
    });

    expect(draft.status).toBe("ready");
    expect(draft.markdown).toBe(markdown);
  });

  it.each([
    ["5% reduction in latency", "25% reduction in latency"],
    ["20% reduction in latency", "20% reduction in latency variance"],
    ["5% reduction in latency", "2.5% reduction in latency"],
    [
      "20% reduction in latency",
      "20% reduction in latency variance, verified by the SRE team"
    ],
    [
      "20% reduction in latency",
      "20% reduction in latency, p99 only, verified by the SRE team"
    ],
    [
      "20% reduction in latency",
      "Observed a 20% reduction in latency, verified by the SRE team"
    ],
    ["500", "500,000 requests, verified by the SRE team"],
    ["Handled 1 events", "Handled 1,200 events"],
    [
      "20% reduction in latency",
      "20% reduction in latency, verified by SRE team, p99 only"
    ],
    [
      "20% reduction in latency",
      "20% reduction in latency, verified by SRE for p99 only"
    ],
    [
      "20% reduction in latency",
      "20% reduction in latency, verified by SRE for p99"
    ],
    [
      "20% reduction in latency",
      "20% reduction in latency, verified by SRE for reads"
    ],
    [
      "Led production rollouts",
      "If asked, I would have led production rollouts."
    ],
    ["主导了生产发布", "如果被问起，我本来会主导生产发布。"]
  ])("rejects quantified claim %s with source %s", async (claim, source) => {
    const model = new OptimizationModel();
    model.generatedMarkdown = () => `# 合成候选人\n\n- ${claim}`;
    const workspace = await startWorkspace(await createWorkspace(), model);
    const resume = await createResume(
      workspace,
      `# 合成候选人\n\n- ${source}`
    );

    const draft = await createDraft(workspace, {
      requestId: nextRequestId("optimization-partial-quantified-source"),
      resumeId: resume.id
    });

    expect(draft.status).toBe("failed");
    expect(draft.lastError).toBe("OPTIMIZATION_GENERATION_FAILED");
  });

  it("keeps exact conditional text already present in the current base", async () => {
    const model = new OptimizationModel();
    const markdown = "# 合成候选人\n\n- 如果告警恢复则保留观察记录";
    model.generatedMarkdown = () => markdown;
    const workspace = await startWorkspace(await createWorkspace(), model);
    const resume = await createResume(workspace, markdown);

    const draft = await createDraft(workspace, {
      requestId: nextRequestId("optimization-exact-base-conditional"),
      resumeId: resume.id
    });

    expect(draft.status).toBe("ready");
    expect(draft.markdown).toBe(markdown);
  });

  it("rejects a quantified claim copied from a clipped report quote", async () => {
    const model = new OptimizationModel();
    model.reportEvidenceQuote = "5% reduction in latency";
    model.generatedMarkdown = () => "# 合成候选人\n\n- 5% reduction in latency";
    model.generatedCitations = (context) =>
      (context.evidence as Array<{ answerId: string; quote: string }>)
        .filter((item) => item.quote === model.reportEvidenceQuote)
        .map((item) => item.answerId);
    const workspace = await startWorkspace(await createWorkspace(), model);
    const resume = await createResume(workspace);
    const interview = await createInterview(workspace, resume.id);
    const round = await startRound(workspace, interview.id);
    const endedRound = await completeRoundWithReport(
      workspace,
      round,
      "25% reduction in latency."
    );

    const draft = await createDraft(workspace, {
      requestId: nextRequestId("optimization-clipped-quantified-quote"),
      resumeId: resume.id,
      roundId: endedRound.id
    });

    expect(draft.evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ quote: "5% reduction in latency", start: 1 })
      ])
    );
    expect(draft.status).toBe("failed");
    expect(draft.lastError).toBe("OPTIMIZATION_GENERATION_FAILED");
  });

  it.each([
    ["If asked, I would have led production rollouts.", "led production rollouts", "failed"],
    ["I led production rollouts for the platform.", "led production rollouts", "ready"]
  ])("checks a clipped report quote against the full answer %s", async (answer, quote, status) => {
    const model = new OptimizationModel();
    model.reportEvidenceQuote = quote;
    model.generatedMarkdown = () => "# 合成候选人\n\n- Led production rollouts";
    model.generatedCitations = (context) =>
      (context.evidence as OptimizationEvidence[])
        .filter((item) => item.quote === quote)
        .map((item) => item.answerId);
    const workspace = await startWorkspace(await createWorkspace(), model);
    const resume = await createResume(workspace);
    const interview = await createInterview(workspace, resume.id);
    const round = await startRound(workspace, interview.id);
    const endedRound = await completeRoundWithReport(workspace, round, answer);

    const draft = await createDraft(workspace, {
      requestId: nextRequestId("optimization-clipped-report-context"),
      resumeId: resume.id,
      roundId: endedRound.id
    });

    const start = answer.indexOf(quote);
    expect(draft.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({ end: start + quote.length, quote, start, text: answer })
    ]));
    expect(draft.status).toBe(status);
    if (status === "failed") {
      expect(draft.lastError).toBe("OPTIMIZATION_GENERATION_FAILED");
    }
  });

  it("uses v2 as the editable base while binding the v1 report and completes v1 through v4", async () => {
    const model = new OptimizationModel();
    const workspace = await startWorkspace(await createWorkspace(), model);
    const resume = await createResume(workspace);
    const interview = await createInterview(workspace, resume.id);
    const round1 = await startRound(workspace, interview.id);
    expect(round1.resumeVersion.versionNumber).toBe(1);

    const v2 = await saveResume(
      workspace,
      resume.id,
      round1.resumeVersion.id,
      "# 合成候选人\n\n- 负责交易系统可靠性和容量治理"
    );
    const endedRound1 = await completeRoundWithReport(workspace, round1);
    expect(endedRound1.resumeVersion.id).toBe(round1.resumeVersion.id);

    const otherResume = await createResume(
      workspace,
      "# 另一份合成简历\n\n- 不应绑定到本轮"
    );
    const wrongBinding = await callJson<ResumeVersionResponse>(
      workspace,
      "POST",
      "/api/optimization/drafts",
      {
        requestId: nextRequestId("optimization-wrong-binding"),
        resumeId: otherResume.id,
        roundId: endedRound1.id,
        route: {
          connectionId: "synthetic-optimization-route",
          model: "synthetic-optimization-model"
        }
      }
    );
    expect(wrongBinding.status).toBe(400);
    expect(wrongBinding.data.error?.code).toBe("INVALID_OPTIMIZATION_INPUT");

    model.generatedCitations = () => [];
    model.generatedMarkdown = () =>
      "# 合成候选人\n\n- Led a migration and reduced costs by 20%.";
    const transplantedClaim = await createDraft(workspace, {
      requestId: nextRequestId("optimization-transplanted-claim"),
      resumeId: resume.id,
      roundId: endedRound1.id
    });
    expect(transplantedClaim.status).toBe("failed");
    expect(transplantedClaim.lastError).toBe(
      "OPTIMIZATION_GENERATION_FAILED"
    );

    model.generatedCitations = (context) =>
      (context.evidence as Array<{ answerId: string }>).map(
        (item) => item.answerId
      );
    const citedTransplantedClaim = await createDraft(workspace, {
      requestId: nextRequestId("optimization-cited-transplanted-claim"),
      resumeId: resume.id,
      roundId: endedRound1.id
    });
    expect(citedTransplantedClaim.status).toBe("failed");

    model.generatedMarkdown = () =>
      "# 合成候选人\n\n- Increased latency by 20%.";
    const changedQuantifiedDirection = await createDraft(workspace, {
      requestId: nextRequestId("optimization-changed-quantified-direction"),
      resumeId: resume.id,
      roundId: endedRound1.id
    });
    expect(changedQuantifiedDirection.status).toBe("failed");

    model.generatedMarkdown = () =>
      "# 合成候选人\n\n## Cut costs by 93%";
    const quantifiedHeading = await createDraft(workspace, {
      requestId: nextRequestId("optimization-quantified-heading"),
      resumeId: resume.id,
      roundId: endedRound1.id
    });
    expect(quantifiedHeading.status).toBe("failed");

    model.generatedMarkdown = (context) =>
      `${context.baseResume.markdown}\n` +
      "1. 主导容量治理，将峰值错误率从 2% 降到 0.3%。";
    const decorativeListCounter = await createDraft(workspace, {
      requestId: nextRequestId("optimization-decorative-list-counter"),
      resumeId: resume.id,
      roundId: endedRound1.id
    });
    expect(decorativeListCounter.status).toBe("ready");

    model.generatedMarkdown = (context) =>
      `${context.baseResume.markdown}\n` +
      "- 主导容量治理，将峰值错误率从 2% 降到 0.3%。";
    const supportedRewrite = await createDraft(workspace, {
      requestId: nextRequestId("optimization-supported-rewrite"),
      resumeId: resume.id,
      roundId: endedRound1.id
    });
    expect(supportedRewrite.status).toBe("ready");
    expect(supportedRewrite.markdown).toContain(
      "主导容量治理，将峰值错误率从 2% 降到 0.3%。"
    );

    model.generatedMarkdown = (context) =>
      `${context.baseResume.markdown}\n` +
      "- 20% reduction in latency";
    const exactQuantityFirstSource = await createDraft(workspace, {
      requestId: nextRequestId("optimization-exact-quantity-first-source"),
      resumeId: resume.id,
      roundId: endedRound1.id
    });
    expect(exactQuantityFirstSource.status).toBe("ready");

    model.generatedMarkdown = () =>
      `# 合成候选人\n\n${SECOND_REFERENCE}`;
    model.generatedCitations = undefined;
    const rejectedHypothetical = await createDraft(workspace, {
      requestId: nextRequestId("optimization-hypothetical"),
      resumeId: resume.id,
      roundId: endedRound1.id
    });
    expect(rejectedHypothetical.status).toBe("failed");
    expect(rejectedHypothetical.lastError).toBe(
      "OPTIMIZATION_GENERATION_FAILED"
    );

    model.generatedMarkdown = (context) => context.baseResume.markdown;
    const noChange = await createDraft(workspace, {
      requestId: nextRequestId("optimization-report-no-op"),
      resumeId: resume.id,
      roundId: endedRound1.id
    });
    const noChangeCommit = await commitDraft(
      workspace,
      noChange,
      nextRequestId("optimization-report-no-op-commit")
    );
    expect(noChangeCommit.status).toBe(200);
    expect(noChangeCommit.data.id).toBe(v2.id);
    const interviewAfterNoOp = await callJson<Interview>(
      workspace,
      "GET",
      `/api/interviews/${encodeURIComponent(interview.id)}`
    );
    expect(interviewAfterNoOp.data.defaultResumeVersionId).toBe(
      round1.resumeVersion.id
    );
    model.generatedMarkdown = undefined;

    const created = await createDraft(workspace, {
      requestId: nextRequestId("optimization-create"),
      resumeId: resume.id,
      roundId: endedRound1.id
    });
    expect(created).toMatchObject({
      interviewId: interview.id,
      resumeId: resume.id,
      roundId: endedRound1.id,
      status: "ready"
    });
    expect(created.baseVersion.id).toBe(v2.id);
    expect(created.baseVersion.versionNumber).toBe(2);
    expect(created.sourceVersion?.id).toBe(round1.resumeVersion.id);
    expect(created.sourceVersion?.versionNumber).toBe(1);
    expect(created.evidence).toContainEqual(
      expect.objectContaining({
        questionTitle: "容量治理",
        text: FIRST_ANSWER
      })
    );
    expect(created.report?.id).toBe(`report_${endedRound1.id}`);

    const optimizationCall = model.calls.find(
      (call) => call.purpose === "resume"
    );
    expect(optimizationCall).toBeDefined();
    const prompt = optimizationCall!.messages
      .map((message) => message.content)
      .join("\n")
      .replace(/\r\n/g, "\n");
    expect(prompt).toContain(
      JSON.stringify(
        round1.resumeVersion.markdown.replace(/\r\n/g, "\n")
      ).slice(1, -1)
    );
    expect(prompt).toContain(FIRST_ANSWER);
    expect(prompt).toContain('"baseResume"');
    expect(prompt).not.toContain("HYPOTHETICAL_SHOULD_NOT_APPEAR");

    const editedMarkdown =
      `${created.generatedMarkdown}\n- 用户补充：负责容量评审和上线检查。`;
    const edited = await updateDraft(workspace, created, editedMarkdown);
    expect(edited.markdown).toBe(editedMarkdown);
    expect(edited.revision).toBe(created.revision + 1);

    const committed = await commitDraft(
      workspace,
      edited,
      nextRequestId("optimization-commit")
    );
    expect(committed.status).toBe(200);
    expect(committed.data).toMatchObject({
      baseVersionId: v2.id,
      markdown: editedMarkdown,
      resumeId: resume.id,
      source: "optimization",
      versionNumber: 3
    });

    const storedResume = await callJson<ResumeDetail>(
      workspace,
      "GET",
      `/api/resumes/${encodeURIComponent(resume.id)}`
    );
    expect(storedResume.status).toBe(200);
    expect(storedResume.data.latestVersionId).toBe(committed.data.id);
    expect(storedResume.data.versions.map((item) => item.versionNumber)).toEqual([
      1, 2, 3
    ]);

    const storedInterview = await callJson<Interview>(
      workspace,
      "GET",
      `/api/interviews/${encodeURIComponent(interview.id)}`
    );
    expect(storedInterview.data.defaultResumeVersionId).toBe(committed.data.id);
    const stableRound1 = await readRound(workspace, round1.id);
    expect(stableRound1.resumeVersion.id).toBe(round1.resumeVersion.id);

    const round2 = await startRound(workspace, interview.id);
    expect(round2.resumeVersion.id).toBe(committed.data.id);
    expect(round2.resumeVersion.versionNumber).toBe(3);

    const v4 = await saveResume(
      workspace,
      resume.id,
      committed.data.id,
      `${editedMarkdown}\n- 新增：主导季度容量复盘。`
    );
    expect(v4.versionNumber).toBe(4);
    const stableRound2 = await readRound(workspace, round2.id);
    expect(stableRound2.resumeVersion.versionNumber).toBe(3);

    const round3 = await startRound(workspace, interview.id);
    expect(round3.resumeVersion.id).toBe(v4.id);
    expect(round3.resumeVersion.versionNumber).toBe(4);
    expect((await readRound(workspace, round1.id)).resumeVersion.id).toBe(
      round1.resumeVersion.id
    );
    expect((await readRound(workspace, round2.id)).resumeVersion.id).toBe(
      round2.resumeVersion.id
    );
  });

  it("keeps a stale draft editable and commits an explicit rebase exactly once", async () => {
    const model = new OptimizationModel();
    const workspace = await startWorkspace(await createWorkspace(), model);
    const resume = await createResume(workspace);
    const base = resume.versions[0]!;
    const first = await createDraft(workspace, {
      requestId: nextRequestId("optimization-concurrent-first"),
      resumeId: resume.id
    });
    const second = await createDraft(workspace, {
      requestId: nextRequestId("optimization-concurrent-second"),
      resumeId: resume.id
    });

    const firstEdited = await updateDraft(
      workspace,
      first,
      "# 合成候选人\n\n- 客户端甲保存的容量治理结果"
    );
    const secondEdited = await updateDraft(
      workspace,
      second,
      "# 合成候选人\n\n- 客户端乙保存的故障处置结果"
    );

    const firstCommit = await commitDraft(
      workspace,
      firstEdited,
      nextRequestId("optimization-concurrent-commit-a")
    );
    expect(firstCommit.status).toBe(200);
    expect(firstCommit.data.versionNumber).toBe(2);

    const staleCommit = await commitDraft(
      workspace,
      secondEdited,
      nextRequestId("optimization-concurrent-commit-b")
    );
    expect(staleCommit.status).toBe(409);
    expect(staleCommit.data).toMatchObject({
      error: {
        code: "OPTIMIZATION_BASE_CONFLICT"
      }
    });
    const conflict = staleCommit.data as unknown as ResumeVersionResponse;
    expect(conflict.error?.currentVersion?.id).toBe(firstCommit.data.id);

    const storedSecond = await callJson<OptimizationDraft>(
      workspace,
      "GET",
      `/api/optimization/drafts/${encodeURIComponent(second.id)}`
    );
    expect(storedSecond.status).toBe(200);
    expect(storedSecond.data.markdown).toBe(secondEdited.markdown);

    const mergedMarkdown =
      "# 合成候选人\n\n- 客户端甲保存的容量治理结果\n- 客户端乙保存的故障处置结果";
    const rebase = await callJson<OptimizationDraft>(
      workspace,
      "PATCH",
      `/api/optimization/drafts/${encodeURIComponent(second.id)}/rebase`,
      {
        baseVersionId: firstCommit.data.id,
        markdown: mergedMarkdown,
        revision: storedSecond.data.revision
      }
    );
    expect(rebase.status).toBe(200);
    expect(rebase.data.baseVersion.id).toBe(firstCommit.data.id);
    expect(rebase.data.baseVersion.id).not.toBe(base.id);

    const commitRequestId = nextRequestId("optimization-concurrent-commit-b2");
    const rebasedCommit = await commitDraft(
      workspace,
      rebase.data,
      commitRequestId
    );
    expect(rebasedCommit.status).toBe(200);
    expect(rebasedCommit.data.versionNumber).toBe(3);

    const replay = await callJson<ResumeVersion>(
      workspace,
      "POST",
      `/api/optimization/drafts/${encodeURIComponent(second.id)}/commit`,
      { requestId: commitRequestId, revision: rebase.data.revision }
    );
    expect(replay.status).toBe(200);
    expect(replay.data.id).toBe(rebasedCommit.data.id);

    const staleNewCommit = await commitDraft(
      workspace,
      rebase.data,
      nextRequestId("optimization-concurrent-stale-new-id")
    );
    expect(staleNewCommit.status).toBe(409);
    expect(
      (staleNewCommit.data as unknown as ResumeVersionResponse).error?.code
    ).toBe("OPTIMIZATION_REVISION_CONFLICT");

    const storedResume = await callJson<ResumeDetail>(
      workspace,
      "GET",
      `/api/resumes/${encodeURIComponent(resume.id)}`
    );
    expect(storedResume.data.versions).toHaveLength(3);
    expect(storedResume.data.versions[2]?.markdown).toBe(mergedMarkdown);
  });

  it("keeps the pointer unchanged for generation failure, retry, no-op, and cancel", async () => {
    const model = new OptimizationModel();
    model.failResumeAttempts = 1;
    const workspace = await startWorkspace(await createWorkspace(), model);
    const resume = await createResume(workspace);
    const createRequestId = nextRequestId("optimization-failure");

    const failed = await createDraft(workspace, {
      requestId: createRequestId,
      resumeId: resume.id
    });
    expect(failed.status).toBe("failed");
    expect(failed.lastError).toBe("OPTIMIZATION_GENERATION_FAILED");
    expect((await callJson<ResumeDetail>(
      workspace,
      "GET",
      `/api/resumes/${encodeURIComponent(resume.id)}`
    )).data.versions).toHaveLength(1);

    const retried = await createDraft(workspace, {
      requestId: createRequestId,
      resumeId: resume.id
    });
    expect(retried.status).toBe("ready");
    expect(model.resumeAttempts).toBe(2);

    const noOp = await updateDraft(
      workspace,
      retried,
      retried.baseVersion.markdown
    );
    const noOpCommit = await commitDraft(
      workspace,
      noOp,
      nextRequestId("optimization-no-op")
    );
    expect(noOpCommit.status).toBe(200);
    expect(noOpCommit.data.id).toBe(resume.versions[0]!.id);
    expect((await callJson<ResumeDetail>(
      workspace,
      "GET",
      `/api/resumes/${encodeURIComponent(resume.id)}`
    )).data.versions).toHaveLength(1);

    const abandoned = await createDraft(workspace, {
      requestId: nextRequestId("optimization-cancel"),
      resumeId: resume.id
    });
    const discard = await callJson<OptimizationDraft>(
      workspace,
      "POST",
      `/api/optimization/drafts/${encodeURIComponent(abandoned.id)}/discard`,
      { revision: abandoned.revision }
    );
    expect(discard.status).toBe(200);
    expect(discard.data.status).toBe("discarded");
    expect((await callJson<ResumeDetail>(
      workspace,
      "GET",
      `/api/resumes/${encodeURIComponent(resume.id)}`
    )).data.versions).toHaveLength(1);
  });

  it("keeps persisted user edits when a failed generation retry produces a suggestion", async () => {
    const model = new OptimizationModel();
    model.failResumeAttempts = 1;
    const workspace = await startWorkspace(await createWorkspace(), model);
    const resume = await createResume(workspace);
    const requestId = nextRequestId("optimization-retry-user-text");
    const failed = await createDraft(workspace, {
      requestId,
      resumeId: resume.id
    });
    expect(failed.status).toBe("failed");

    const userMarkdown =
      "# 合成候选人\n\n- 用户已保存的容量治理复盘，仍在等待 AI 建议。";
    const edited = await updateDraft(workspace, failed, userMarkdown);
    const retried = await createDraft(workspace, {
      requestId,
      resumeId: resume.id
    });

    expect(retried.status).toBe("ready");
    expect(retried.markdown).toBe(userMarkdown);
    expect(retried.generatedMarkdown).toContain("优化表述");
    expect(retried.generatedMarkdown).not.toBe(retried.markdown);
  });

  it("persists an edited draft across restart and rejects a stale revision", async () => {
    const model = new OptimizationModel();
    const dataDir = await createWorkspace();
    let workspace = await startWorkspace(dataDir, model);
    const resume = await createResume(workspace);
    const created = await createDraft(workspace, {
      requestId: nextRequestId("optimization-recovery"),
      resumeId: resume.id
    });
    const edited = await updateDraft(
      workspace,
      created,
      "# 合成候选人\n\n- 重启后仍需恢复的用户编辑"
    );

    await workspace.close();
    servers.delete(workspace);
    workspace = await startWorkspace(dataDir, model);

    const recovered = await callJson<OptimizationDraft>(
      workspace,
      "GET",
      `/api/optimization/drafts/${encodeURIComponent(created.id)}`
    );
    expect(recovered.status).toBe(200);
    expect(recovered.data.markdown).toBe(edited.markdown);
    expect(recovered.data.revision).toBe(edited.revision);

    const staleUpdate = await callJson<ResumeVersionResponse>(
      workspace,
      "PATCH",
      `/api/optimization/drafts/${encodeURIComponent(created.id)}`,
      { markdown: "# 过期客户端覆盖", revision: created.revision }
    );
    expect(staleUpdate.status).toBe(409);
    expect(staleUpdate.data.error?.code).toBe("OPTIMIZATION_REVISION_CONFLICT");

    const afterConflict = await callJson<OptimizationDraft>(
      workspace,
      "GET",
      `/api/optimization/drafts/${encodeURIComponent(created.id)}`
    );
    expect(afterConflict.data.markdown).toBe(edited.markdown);
  });

  it("expires an abandoned generation on read from an already-running second service", async () => {
    let clock = 1_000;
    const now = () => clock;
    const dataDir = await createWorkspace();
    const held = new HeldOptimizationModel();
    const first = await startWorkspace(dataDir, held, now);
    const resume = await createResume(first);
    const requestId = nextRequestId("optimization-live-lease");
    const createBody = {
      requestId,
      resumeId: resume.id,
      route: {
        connectionId: "synthetic-optimization-route",
        model: "synthetic-optimization-model"
      }
    };
    const firstPending = callJson<OptimizationDraft>(
      first,
      "POST",
      "/api/optimization/drafts",
      createBody
    );
    await held.started;

    const secondModel = new OptimizationModel();
    const second = await startWorkspace(dataDir, secondModel, now);
    let recovered:
      | { data: OptimizationDraft; status: number }
      | undefined;
    try {
      const observedLive = await callJson<OptimizationDraft>(
        second,
        "POST",
        "/api/optimization/drafts",
        createBody
      );
      expect(observedLive.status).toBe(201);
      expect(observedLive.data.status).toBe("generating");
      expect(secondModel.resumeAttempts).toBe(0);

      clock += 130_000;
      const expired = await callJson<OptimizationDraft>(
        second,
        "GET",
        `/api/optimization/drafts/${encodeURIComponent(observedLive.data.id)}`
      );
      expect(expired.status).toBe(200);
      expect(expired.data.status).toBe("failed");
      expect(expired.data.lastError).toBe(
        "OPTIMIZATION_GENERATION_INTERRUPTED"
      );

      recovered = await callJson<OptimizationDraft>(
        second,
        "POST",
        "/api/optimization/drafts",
        createBody
      );
      expect(recovered.status).toBe(201);
      expect(recovered.data.status).toBe("ready");
      expect(recovered.data.generatedMarkdown).toContain("优化表述");
    } finally {
      held.release();
    }
    if (!recovered) {
      throw new Error("Expired generation was not recovered");
    }

    const lateFirst = await firstPending;
    expect(lateFirst.status).toBe(201);
    expect(lateFirst.data.status).toBe("ready");
    expect(lateFirst.data.markdown).not.toContain(
      "Late first-service suggestion"
    );
    const stable = await callJson<OptimizationDraft>(
      second,
      "GET",
      `/api/optimization/drafts/${encodeURIComponent(recovered.data.id)}`
    );
    expect(stable.data.markdown).toBe(recovered.data.markdown);
  });

  it("aborts a held optimization when a second connection deletes its row", async () => {
    const dataDir = await createWorkspace();
    const held = new HeldOptimizationModel();
    const first = await startWorkspace(dataDir, held);
    const resume = await createResume(first);
    const requestId = nextRequestId("optimization-external-delete");
    const firstPending = callJson<OptimizationDraft>(
      first,
      "POST",
      "/api/optimization/drafts",
      {
        requestId,
        resumeId: resume.id,
        route: {
          connectionId: "synthetic-optimization-route",
          model: "synthetic-optimization-model"
        }
      }
    );
    await held.started;

    const secondConnection = new DatabaseSync(
      join(dataDir, "interviewall.sqlite")
    );
    let draftId: string;
    try {
      secondConnection.exec("PRAGMA busy_timeout = 5000;");
      draftId = (
        secondConnection
          .prepare(`
            SELECT id
            FROM optimization_drafts
            WHERE request_id = ?
          `)
          .get(requestId) as { id: string }
      ).id;
      secondConnection
        .prepare("DELETE FROM optimization_drafts WHERE id = ?")
        .run(draftId);
    } finally {
      secondConnection.close();
    }

    await held.aborted;
    const lateFirst = await firstPending;
    expect(lateFirst.status).toBe(201);
    expect(lateFirst.data.id).toBe(draftId);
    expect(held.resumeCalls).toBe(1);

    const audit = new DatabaseSync(join(dataDir, "interviewall.sqlite"));
    try {
      const remaining = audit
        .prepare("SELECT COUNT(*) AS count FROM optimization_drafts WHERE id = ?")
        .get(draftId!) as { count: number };
      expect(remaining.count).toBe(0);
    } finally {
      audit.close();
    }
  });
});
