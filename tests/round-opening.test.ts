import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type {
  ModelCompletionRequest,
  ModelGateway,
  RoundDetail
} from "../packages/contracts/src/index.js";
import {
  LOCAL_OWNER_ID,
  openLocalDatabase,
  type LocalDatabase
} from "../apps/service/src/db.js";
import { createInterviewStore } from "../apps/service/src/interviews.js";
import { FIXED_INTRO } from "../apps/service/src/interviewer.js";
import { createRoundStore, type RoundStore } from "../apps/service/src/rounds.js";
import { createResumeStore } from "../apps/service/src/resumes.js";
import { resolveWorkspaceIdentity } from "../apps/service/src/workspace.js";

const GENERATED_INTRO =
  "请用一分钟介绍你最相关的项目，重点说明你的职责和结果。";
const PERSONA_MARKER = "每次只聚焦当前一个考察点";

class OpeningModel implements ModelGateway {
  readonly calls: ModelCompletionRequest[] = [];
  openingCalls = 0;

  constructor(
    private readonly legacyPlanOpening = false,
    private readonly malformedOpenings = 0,
    private readonly openingGate: Promise<void> | null = null
  ) {}

  async complete(input: ModelCompletionRequest): Promise<string> {
    this.calls.push(input);
    const context = JSON.parse(
      input.messages[1]?.content ?? "{}"
    ) as Record<string, unknown>;
    if (
      input.purpose === "intro" &&
      context.task === "interview_intro"
    ) {
      await this.openingGate;
      this.openingCalls += 1;
      if (this.openingCalls <= this.malformedOpenings) {
        return JSON.stringify({ text: "", version: 1 });
      }
      if (this.legacyPlanOpening) {
        return JSON.stringify({
          topics: [
            {
              id: "legacy_topic",
              objective: "旧客户端输出的主题",
              title: "旧客户端主题"
            }
          ],
          version: 1
        });
      }
      return JSON.stringify({ text: GENERATED_INTRO, version: 1 });
    }
    if (input.purpose === "plan") {
      return JSON.stringify({
        topics: [
          {
            id: "topic_1",
            objective: "说明个人动作和结果",
            title: "故障处置"
          }
        ],
        version: 1
      });
    }
    if (input.purpose === "question") {
      return JSON.stringify({
        action: "ask",
        followUpNumber: 0,
        kind: "question",
        text: "请说明一次实际的故障处置。",
        topicId: "topic_1",
        version: 1
      });
    }
    throw new Error(`Unexpected purpose: ${input.purpose}`);
  }
}

const databases: LocalDatabase[] = [];
const directories: string[] = [];
const stores: RoundStore[] = [];

async function createFixture(model = new OpeningModel()) {
  const directory = await mkdtemp(join(tmpdir(), "interviewall-opening-"));
  directories.push(directory);
  const database = await openLocalDatabase({
    workspace: await resolveWorkspaceIdentity(directory),
    now: 1_000
  });
  databases.push(database);
  const resumes = createResumeStore(database, { ownerId: LOCAL_OWNER_ID });
  const interviews = createInterviewStore(database, { ownerId: LOCAL_OWNER_ID });
  const rounds = createRoundStore(database, {
    ownerId: LOCAL_OWNER_ID,
    modelGateway: model
  });
  stores.push(rounds);

  const resume = resumes.createResume({
    markdown: "# 合成候选人\n\n- 负责交易系统稳定性",
    name: "合成简历",
    requestId: "create-opening-resume"
  });
  const interview = interviews.createInterview({
    requestId: "create-opening-interview",
    resumeId: resume.id,
    role: "高级 SRE"
  });
  return { interview, model, rounds };
}

async function waitFor<T>(
  operation: () => T,
  predicate: (value: T) => boolean,
  label: string
): Promise<T> {
  const deadline = Date.now() + 3_000;
  let lastValue: T | undefined;
  while (Date.now() < deadline) {
    lastValue = operation();
    if (predicate(lastValue)) {
      return lastValue;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(
    `${label} timed out; last value: ${JSON.stringify(lastValue)}`
  );
}

afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.close()));
  databases.splice(0).forEach((database) => database.close());
  await Promise.all(
    directories.splice(0).map((directory) =>
      rm(directory, { force: true, maxRetries: 3, recursive: true, retryDelay: 50 })
    )
  );
});

describe("model-generated interview opening", () => {
  it("prepares a concise focused intro before enabling the first answer", async () => {
    const { interview, model, rounds } = await createFixture();
    const started = rounds.startRound(interview.id, {
      ignoreHistory: false,
      requestId: "start-opening-round",
      route: { connectionId: "synthetic", model: "opening-model" }
    });
    expect(started.status).toBe("generating");

    const ready = await waitFor(
      () => rounds.readRound(started.id),
      (detail: RoundDetail) =>
        detail.status === "awaiting_intro" &&
        detail.currentPrompt?.source === "model",
      "generated opening"
    );
    expect(ready.currentPrompt).toMatchObject({
      kind: "intro",
      source: "model",
      status: "awaiting",
      text: GENERATED_INTRO
    });
    expect(model.calls).toHaveLength(1);
    expect(model.calls[0]!.purpose).toBe("intro");
    expect(model.calls[0]!.messages[0]?.content).toContain(PERSONA_MARKER);
    expect(model.calls[0]!.messages[0]?.content).toContain(
      "提问通常一到两句，最多三句"
    );
    expect(model.calls[0]!.messages[0]?.content).not.toContain("三段");
    expect(model.calls[0]!.messages[0]?.content).toContain(
      "不拆分或捆绑子问题"
    );
    expect(
      JSON.parse(model.calls[0]!.messages[1]!.content)
    ).toMatchObject({
      role: "高级 SRE",
      task: "interview_intro"
    });
  });

  it("does not expose the fixed intro while the model opening is pending", async () => {
    let releaseOpening!: () => void;
    const openingGate = new Promise<void>((resolve) => {
      releaseOpening = resolve;
    });
    const model = new OpeningModel(false, 0, openingGate);
    const { interview, rounds } = await createFixture(model);

    const started = rounds.startRound(interview.id, {
      ignoreHistory: false,
      requestId: "start-blocked-opening-round",
      route: { connectionId: "synthetic", model: "blocked-opening-model" }
    });

    try {
      expect(started.status).toBe("generating");
      expect(started.currentPrompt).toBeNull();
      expect(started.prompts).toEqual([]);
      expect(JSON.stringify(started)).not.toContain(FIXED_INTRO);
    } finally {
      releaseOpening();
    }
    const ready = await waitFor(
      () => rounds.readRound(started.id),
      (detail: RoundDetail) =>
        detail.status === "awaiting_intro" &&
        detail.currentPrompt?.text === GENERATED_INTRO,
      "released opening"
    );
    expect(ready.currentPrompt?.kind).toBe("intro");
  });

  it("falls back to the fixed intro once for legacy plan-shaped output", async () => {
    const directory = await mkdtemp(join(tmpdir(), "interviewall-opening-legacy-"));
    directories.push(directory);
    const database = await openLocalDatabase({
      workspace: await resolveWorkspaceIdentity(directory),
      now: 1_000
    });
    databases.push(database);
    const resumes = createResumeStore(database, { ownerId: LOCAL_OWNER_ID });
    const interviews = createInterviewStore(database, { ownerId: LOCAL_OWNER_ID });
    const model = new OpeningModel(true);
    const rounds = createRoundStore(database, {
      ownerId: LOCAL_OWNER_ID,
      modelGateway: model
    });
    stores.push(rounds);
    const resume = resumes.createResume({
      markdown: "# 合成候选人",
      name: "兼容简历",
      requestId: "create-legacy-resume"
    });
    const interview = interviews.createInterview({
      requestId: "create-legacy-interview",
      resumeId: resume.id,
      role: "兼容 SRE"
    });

    const started = rounds.startRound(interview.id, {
      ignoreHistory: false,
      requestId: "start-legacy-round",
      route: { connectionId: "synthetic", model: "legacy-model" }
    });
    const fallback = await waitFor(
      () => rounds.readRound(started.id),
      (detail: RoundDetail) =>
        detail.status === "awaiting_intro" &&
        detail.currentPrompt?.source === "fixed",
      "legacy opening fallback"
    );

    expect(model.openingCalls).toBe(1);
    expect(fallback.currentPrompt).toMatchObject({
      kind: "intro",
      source: "fixed",
      status: "awaiting"
    });
    const answered = await rounds.answer(
      started.id,
      fallback.currentPrompt!.id,
      {
        input: { mode: "text" },
        requestId: "answer-legacy-intro",
        text: "我负责过稳定的交易系统。"
      }
    );
    expect(answered.status).toBe("awaiting_answer");
    expect(answered.currentPrompt?.kind).toBe("question");
  });

  it("retries a malformed opening only up to the bounded limit", async () => {
    const directory = await mkdtemp(join(tmpdir(), "interviewall-opening-retry-"));
    directories.push(directory);
    const database = await openLocalDatabase({
      workspace: await resolveWorkspaceIdentity(directory),
      now: 1_000
    });
    databases.push(database);
    const resumes = createResumeStore(database, { ownerId: LOCAL_OWNER_ID });
    const interviews = createInterviewStore(database, { ownerId: LOCAL_OWNER_ID });
    const model = new OpeningModel(false, 2);
    const rounds = createRoundStore(database, {
      ownerId: LOCAL_OWNER_ID,
      modelGateway: model
    });
    stores.push(rounds);
    const resume = resumes.createResume({
      markdown: "# 合成候选人",
      name: "重试简历",
      requestId: "create-retry-resume"
    });
    const interview = interviews.createInterview({
      requestId: "create-retry-interview",
      resumeId: resume.id,
      role: "重试 SRE"
    });

    const started = rounds.startRound(interview.id, {
      ignoreHistory: false,
      requestId: "start-retry-round",
      route: { connectionId: "synthetic", model: "retry-model" }
    });
    const fallback = await waitFor(
      () => rounds.readRound(started.id),
      (detail: RoundDetail) =>
        detail.status === "awaiting_intro" &&
        detail.currentPrompt?.source === "fixed",
      "bounded opening fallback"
    );

    expect(model.openingCalls).toBe(2);
    expect(fallback.generation).toMatchObject({
      attempt: 2,
      stage: null,
      status: "idle"
    });
    expect(fallback.currentPrompt?.source).toBe("fixed");
  });
});
