import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type {
  ModelCompletionRequest,
  ModelGateway,
  RoundDetail
} from "@interviewall/contracts";
import {
  LOCAL_OWNER_ID,
  openLocalDatabase,
  type LocalDatabase
} from "../apps/service/src/db.js";
import { createInterviewStore } from "../apps/service/src/interviews.js";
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
  return { interview, model, rounds, database };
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

  it.each(["plan", "empty", "offline"])("requires a real opening after two %s failures", async (failure) => {
    const model = new OpeningModel(failure === "plan", failure === "empty" ? 2 : 0);
    const complete = model.complete.bind(model);
    let attempts = 0;
    model.complete = async (input) => {
      attempts++;
      if (attempts > 2) return JSON.stringify({ version: 1, text: GENERATED_INTRO });
      if (failure === "offline") throw Object.assign(new Error("offline"), { status: 401 });
      return complete(input);
    };
    const { interview, rounds } = await createFixture(model);
    const started = rounds.startRound(interview.id, {
      ignoreHistory: false, requestId: "failed-opening",
      route: { connectionId: "synthetic", model: "demo" }
    });
    const failed = await waitFor(() => rounds.readRound(started.id),
      detail => detail.status !== "generating", "opening error");
    expect(failed.status).toBe("needs_retry");
    expect(failed.currentPrompt).toBeNull();
    expect(failed.prompts).toEqual([]);
    expect(failed.timing.startedAt).toBeNull();
    expect(failed.generation).toMatchObject({ attempt: 2, status: "failed" });
    expect(failed.generation.lastError).toBeTruthy();
    await rounds.recoverPendingActions();
    expect(attempts).toBe(2);
    if (failure === "plan") {
      rounds.switchRoute(started.id, {
        route: { connectionId: "backup", model: "alternate" }, requestId: "switch-opening"
      });
    }
    const ready = await rounds.advance(started.id);
    expect(ready.status).toBe("awaiting_intro");
    expect(ready.currentPrompt).toMatchObject({ source: "model", text: GENERATED_INTRO });
    expect(ready.timing.startedAt).toBeNull();
    expect(ready.prompts).toHaveLength(1);
  });

  it("returns a paused legacy fallback to explicit retry without counting its old timer", async () => {
    const { interview, rounds, database, model } = await createFixture();
    const started = rounds.startRound(interview.id, {
      ignoreHistory: false, requestId: "legacy",
      route: { connectionId: "synthetic", model: "demo" }
    });
    const ready = await waitFor(() => rounds.readRound(started.id),
      detail => detail.status === "awaiting_intro", "initial intro");
    rounds.showPrompt({ roundId: started.id, promptId: ready.currentPrompt!.id });
    await rounds.pause(started.id, { requestId: "pause" });
    database.connection.exec(`
      UPDATE round_prompts SET source='fixed', text='legacy opening';
      UPDATE round_generation_jobs SET last_error='MODEL_OPENING_FALLBACK', attempt=2;
    `);
    await rounds.recoverPendingActions();
    expect(rounds.readRound(started.id).status).toBe("paused");
    const resumed = await rounds.resume(started.id, { requestId: "resume" });
    expect(resumed.status).toBe("needs_retry");
    expect(resumed.currentPrompt).toBeNull();
    expect(resumed.timing.promptElapsedMs).toBeNull();
    expect(model.openingCalls).toBe(1);
    const retried = await rounds.advance(started.id);
    expect(retried.currentPrompt).toMatchObject({ source: "model", text: GENERATED_INTRO, shownAt: null });
    expect(retried.timing.startedAt).toBeNull();
  });
});
