import type {
  ModelMessage,
  RoundDetail,
  RoundPrompt
} from "../../../packages/contracts/src/index.js";

export const FIXED_INTRO =
  "请先用一到两分钟做个自我介绍，重点说明与该岗位相关的经历、职责和代表性成果。";

export interface InterviewPlanHistoryEntry {
  prompt_text: string;
  answer_text: string;
}

export interface InterviewPlanContext {
  role: string;
  company: string | null;
  jd: string | null;
  compensation: string | null;
  resumeVersion: number;
  resume: string;
  introAnswer: string | undefined;
  history: readonly InterviewPlanHistoryEntry[];
}

export function buildInterviewPlanMessages(
  context: InterviewPlanContext
): ModelMessage[] {
  return [
    {
      content:
        "Plan one Chinese mock interview. Return only JSON with this shape: " +
        '{"version":1,"topics":[{"id":string,"title":string,"objective":string}]}. ' +
        "Use about six substantive, non-overlapping topics when the role and resume support them; never exceed six. " +
        "Do not generate full questions.",
      role: "system"
    },
    {
      content: JSON.stringify({
        answerLength: context.introAnswer?.length ?? 0,
        company: context.company,
        compensation: context.compensation,
        history: context.history,
        introAnswer: context.introAnswer,
        jd: context.jd,
        resume: context.resume,
        resumeVersion: context.resumeVersion,
        role: context.role,
        task: "interview_plan"
      }),
      role: "user"
    }
  ];
}

export function buildInterviewQuestionMessages(
  detail: RoundDetail,
  currentTopicId: string
): ModelMessage[] {
  const safePrompts: RoundPrompt[] = detail.prompts;
  return [
    {
      content:
        "Ask at most one Chinese interview prompt. Return only JSON. " +
        'To ask use {"version":1,"action":"ask","topicId":string,' +
        '"kind":"question"|"follow_up","followUpNumber":0..3,"text":string}. ' +
        'If the current topic is finished use {"version":1,"action":"complete"}. ' +
        "Use kind question with followUpNumber 0 only for a topic's first prompt. " +
        "Use follow_up with increasing numbers 1 through 3 and keep topicId on the current topic.",
      role: "system"
    },
    {
      content: JSON.stringify({
        answers: detail.answers,
        currentTopicId,
        plan: detail.plan?.topics.map((topic) => ({
          id: topic.id,
          objective: topic.objective,
          title: topic.title
        })),
        prompts: safePrompts,
        resume: detail.resumeVersion.markdown,
        task: "interview_question"
      }),
      role: "user"
    }
  ];
}
