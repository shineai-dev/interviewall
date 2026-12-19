import { summarizeInputTimings } from "../apps/service/src/reports.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type {
  ReportQuestion,
  RoundAnswer,
  RoundPrompt
} from "../packages/contracts/src/index.js";
import {
  estimateSpeechDurationMs,
  SPEECH_ESTIMATE_BASIS,
  speechEstimateText,
  summarizeTextSpeechEstimates
} from "../apps/web/src/reports/speechEstimate.js";
import { ComparisonInputTimings } from "../apps/web/src/reports/ComparisonDetails.js";
import { QuestionReport } from "../apps/web/src/reports/ReportPanel.js";
import { CommittedAnswerTabs } from "../apps/web/src/rounds/RoundScreen.js";

const fullChineseAnswer = "汉".repeat(240);
const fullEnglishAnswer = Array.from({ length: 150 }, () => "word").join(" ");

function makePrompt(text: string, answer: RoundAnswer): RoundPrompt {
  return {
    answer,
    id: answer.promptId,
    kind: "question",
    ordinal: 1,
    shownAt: answer.shownAt,
    source: "model",
    status: "answered",
    submittedAt: answer.submittedAt,
    text,
    topicId: answer.topicId
  };
}

function makeAnswer(
  text: string,
  overrides: Partial<RoundAnswer> = {}
): RoundAnswer {
  return {
    elapsedMs: 17_000,
    id: "answer_1",
    inputMode: "text",
    promptId: "prompt_1",
    shownAt: 1_000,
    submittedAt: 18_000,
    text,
    timing: { mode: "text", pausedMs: 0, totalMs: 17_000 },
    topicId: "topic_1",
    voiceDraftId: null,
    ...overrides
  };
}

function makeQuestion(answer: RoundAnswer): ReportQuestion {
  return {
    answerId: answer.id,
    answerText: answer.text,
    dimensions: [],
    evidence: [],
    gaps: [],
    improvements: [],
    notes: [],
    objective: "说明故障处置与验证。",
    prompts: [
      {
        answerId: answer.id,
        answerText: answer.text,
        elapsedMs: answer.elapsedMs,
        id: answer.promptId,
        kind: "question",
        shownAt: answer.shownAt,
        status: "answered",
        submittedAt: answer.submittedAt,
        text: "请说明一次故障处置。"
      }
    ],
    referenceAnswer: null,
    score: 4,
    status: "answered",
    strengths: [],
    title: "故障处置",
    topicId: "topic_1"
  };
}

describe("spoken-duration estimation", () => {
  it("uses 240 Chinese characters or 150 English words per minute", () => {
    expect(estimateSpeechDurationMs(fullChineseAnswer)).toBe(60_000);
    expect(estimateSpeechDurationMs(fullEnglishAnswer)).toBe(60_000);
    expect(
      estimateSpeechDurationMs(
        `${"汉".repeat(120)} ${Array.from({ length: 75 }, () => "word").join(" ")}`
      )
    ).toBe(60_000);
  });

  it("ignores punctuation and has no estimate without Chinese or English content", () => {
    expect(estimateSpeechDurationMs("  12345 …… !!! ")).toBeNull();
    expect(estimateSpeechDurationMs("")).toBeNull();
    expect(estimateSpeechDurationMs("don't state-of-the-art")).toBe(800);
  });

  it("labels the estimate and its basis", () => {
    const label = speechEstimateText(fullChineseAnswer);
    expect(label).toContain("口述估算约 01:00");
    expect(label).toContain(SPEECH_ESTIMATE_BASIS);
    expect(SPEECH_ESTIMATE_BASIS).toContain("240 个汉字");
    expect(SPEECH_ESTIMATE_BASIS).toContain("150 个英文单词");
    expect(speechEstimateText("12345")).toBeNull();
  });

  it("summarizes text answers without inventing estimates for voice answers", () => {
    expect(
      summarizeTextSpeechEstimates([
        { inputMode: "text", text: "汉".repeat(120) },
        { inputMode: "voice", text: fullChineseAnswer },
        {
          inputMode: "text",
          text: Array.from({ length: 75 }, () => "word").join(" ")
        }
      ])
    ).toEqual({
      answerCount: 2,
      averageMs: 30_000,
      elapsedMs: 60_000
    });
    expect(
      summarizeTextSpeechEstimates([
        { inputMode: "text", text: "..." },
        { inputMode: "voice", text: fullChineseAnswer }
      ])
    ).toBeNull();
  });
});

describe("spoken-duration display", () => {
  it("shows both real elapsed time and the labeled estimate in committed Q&A", () => {
    const answer = makeAnswer(fullChineseAnswer);
    const markup = renderToStaticMarkup(
      createElement(CommittedAnswerTabs, {
        answers: [answer],
        prompts: [makePrompt("请说明一次故障处置。", answer)]
      })
    );
    expect(markup).toContain("00:17");
    expect(markup).toContain("口述估算约 01:00");
    expect(markup).toContain(SPEECH_ESTIMATE_BASIS);
  });

  it("keeps the raw voice duration without a spoken estimate", () => {
    const answer = makeAnswer(fullChineseAnswer, {
      elapsedMs: 5_000,
      inputMode: "voice",
      timing: {
        calibrationMs: 100,
        confirmationMs: 100,
        mode: "voice",
        pausedMs: 0,
        recordedMs: 4_000,
        recordingStartWaitMs: 1_000,
        totalMs: 5_000,
        transcriptionMs: 100,
        uploadMs: 100
      }
    });
    const markup = renderToStaticMarkup(
      createElement(CommittedAnswerTabs, {
        answers: [answer],
        prompts: [makePrompt("请说明一次故障处置。", answer)]
      })
    );
    expect(markup).toContain("00:05");
    expect(markup).not.toContain("口述估算");
  });

  it("shows real elapsed time and the estimate in per-question review", () => {
    const textAnswer = makeAnswer(fullChineseAnswer);
    const textMarkup = renderToStaticMarkup(
      createElement(QuestionReport, {
        answers: [textAnswer],
        question: makeQuestion(textAnswer)
      })
    );
    expect(textMarkup).toContain("作答用时 00:17");
    expect(textMarkup).toContain("口述估算约 01:00");
    expect(textMarkup).toContain(SPEECH_ESTIMATE_BASIS);

    const voiceAnswer = makeAnswer(fullEnglishAnswer, {
      elapsedMs: 6_000,
      inputMode: "voice",
      timing: {
        calibrationMs: 0,
        confirmationMs: 0,
        mode: "voice",
        pausedMs: 0,
        recordedMs: 5_000,
        recordingStartWaitMs: 1_000,
        totalMs: 6_000,
        transcriptionMs: 0,
        uploadMs: 0
      }
    });
    const voiceMarkup = renderToStaticMarkup(
      createElement(QuestionReport, {
        answers: [voiceAnswer],
        question: makeQuestion(voiceAnswer)
      })
    );
    expect(voiceMarkup).toContain("作答用时 00:06");
    expect(voiceMarkup).not.toContain("口述估算");
  });

  it("includes oral estimates directly in comparison summaries without fetching transcripts", () => {
    const timings = summarizeInputTimings([{ inputMode: "text", elapsedMs: 99_000, text: "测".repeat(240) }]);
    expect(timings[0]).toMatchObject({elapsedMs:99_000, textSpeechEstimate: {elapsedMs:60_000}});
  });

  it("shows text speech estimates alongside actual comparison timings", () => {
    const markup = renderToStaticMarkup(
      createElement(ComparisonInputTimings, {
        timings: [
          {
            textSpeechEstimate: {
          answerCount: 2,
          averageMs: 30_000,
          elapsedMs: 60_000
        },
            answerCount: 2,
            averageMs: 8_500,
            elapsedMs: 17_000,
            inputMode: "text"
          }
        ]
      })
    );
    expect(markup).toMatch(/总 <time[^>]*>00:17<\/time>/);
    expect(markup).toContain("均 00:08");
    expect(markup).toContain("口述估算约 01:00");
    expect(markup).toContain("均 00:30");
    expect(markup).toContain(SPEECH_ESTIMATE_BASIS);
  });

  it("keeps voice comparison timings raw and unestimated", () => {
    const markup = renderToStaticMarkup(
      createElement(ComparisonInputTimings, {
        timings: [
          {
            textSpeechEstimate: {
          answerCount: 1,
          averageMs: 60_000,
          elapsedMs: 60_000
        },
            answerCount: 2,
            averageMs: 5_000,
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
        ]
      })
    );
    expect(markup).toMatch(/总 <time[^>]*>00:10<\/time>/);
    expect(markup).toContain("均 00:05");
    expect(markup).toContain("录音 00:06");
    expect(markup).not.toContain("口述估算");
  });
});
