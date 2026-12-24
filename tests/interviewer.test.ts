import { describe, expect, it } from "vitest";

import type { RoundDetail } from "../packages/contracts/src/index.js";
import {
  INTERVIEWER_PERSONA,
  buildInterviewIntroMessages,
  buildInterviewPlanMessages,
  buildInterviewQuestionMessages,
  buildInterviewReportMessages
} from "../apps/service/src/interviewer.js";

const CANDIDATE_GUIDANCE = "提问通常一到两句，最多三句";

function reportRound(): RoundDetail {
  return {
    id: "round_1",
    interviewId: "interview_1",
    roundKind: "formal",
    parentRoundId: null,
    status: "ended",
    formalNumber: 1,
    route: {
      connectionId: "connection_1",
      model: "model_1"
    },
    conversationId: "conversation_1",
    ignoreHistory: false,
    resumeVersion: {
      id: "version_1",
      resumeId: "resume_1",
      versionNumber: 1,
      baseVersionId: null,
      markdown: "# 合成候选人",
      source: "manual",
      createdAt: 1
    },
    versionNotice: {
      previousVersionId: "version_1",
      previousVersionNumber: 1,
      currentVersionId: "version_1",
      currentVersionNumber: 1,
      updated: false
    },
    plan: {
      version: 1,
      generatedAt: 1,
      topics: []
    },
    currentPrompt: null,
    prompts: [],
    answers: [],
    timing: {
      startedAt: 1,
      endedAt: 2,
      pausedAt: null,
      pausedMs: 0,
      roundElapsedMs: 1_000,
      promptElapsedMs: null,
      reminderAt: null,
      reminderDue: false
    },
    generation: {
      stage: null,
      status: "idle",
      attempt: 0,
      lastError: null
    },
    routeHistory: [],
    createdAt: 1,
    updatedAt: 2,
    endedAt: 2
  };
}

describe("interviewer system guidance", () => {
  it("caps candidate-facing questions without constraining plan or report output", () => {
    const round = reportRound();
    const intro = buildInterviewIntroMessages({
      company: null,
      compensation: null,
      jd: null,
      resume: "# 合成候选人",
      resumeVersion: 1,
      role: "高级 SRE"
    });
    const question = buildInterviewQuestionMessages(round, "topic_1");
    const plan = buildInterviewPlanMessages({
      company: null,
      compensation: null,
      history: [],
      introAnswer: "合成自我介绍",
      jd: null,
      reportSummaries: [],
      resume: "# 合成候选人",
      resumeVersion: 1,
      role: "高级 SRE"
    });
    const report = buildInterviewReportMessages({
      company: null,
      jd: null,
      questions: [],
      reportTopicStates: [],
      role: "高级 SRE",
      round,
      rubricVersion: 1
    });

    expect(INTERVIEWER_PERSONA).toContain(CANDIDATE_GUIDANCE);
    expect(INTERVIEWER_PERSONA).not.toContain("三段");
    expect(intro[0]?.content).toContain(CANDIDATE_GUIDANCE);
    expect(question[0]?.content).toContain(CANDIDATE_GUIDANCE);
    expect(intro[0]?.content).toContain("不拆分或捆绑子问题");
    expect(question[0]?.content).toContain("不拆分或捆绑子问题");
    expect(question[0]?.content).toContain(
      "不要重复或轻微改写本轮已有问题"
    );
    expect(question[0]?.content).toContain("每个主题最多追问三次");
    expect(plan[0]?.content).not.toContain(CANDIDATE_GUIDANCE);
    expect(report[0]?.content).not.toContain(CANDIDATE_GUIDANCE);
    expect(plan[0]?.content).not.toContain(INTERVIEWER_PERSONA);
    expect(report[0]?.content).not.toContain(INTERVIEWER_PERSONA);
    const instructions = report[0]!.content;
    expect(instructions).toContain("Do not use tools");
    expect(instructions).toContain("occurs exactly once");
    expect(instructions).toContain("answerScores");
    expect(instructions).toContain("each follow-up");
    expect(instructions).not.toMatch(/"start"|"end"|UTF-16/);
  });
});
