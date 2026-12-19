export const SPEECH_ESTIMATE_BASIS =
  "按每分钟 240 个汉字或 150 个英文单词估算";

export interface SpeechEstimateTotal {
  answerCount: number;
  averageMs: number;
  elapsedMs: number;
}

const HAN_CHARACTER_PATTERN = /\p{Script=Han}/gu;
const ENGLISH_WORD_PATTERN =
  /\p{Script=Latin}+(?:['’\-]\p{Script=Latin}+)*/gu;

export function estimateSpeechDurationMs(text: string): number | null {
  const hanCharacters = text.match(HAN_CHARACTER_PATTERN)?.length ?? 0;
  const englishWords = text.match(ENGLISH_WORD_PATTERN)?.length ?? 0;
  if (hanCharacters === 0 && englishWords === 0) {
    return null;
  }
  return Math.round(
    (hanCharacters / 240 + englishWords / 150) * 60_000
  );
}

export function summarizeTextSpeechEstimates(
  answers: readonly {
    inputMode: "text" | "voice";
    text: string;
  }[]
): SpeechEstimateTotal | null {
  const textAnswers = answers.filter(
    (answer) => answer.inputMode === "text"
  );
  if (textAnswers.length === 0) {
    return null;
  }
  let elapsedMs = 0;
  for (const answer of textAnswers) {
    const estimateMs = estimateSpeechDurationMs(answer.text);
    if (estimateMs === null) {
      return null;
    }
    elapsedMs += estimateMs;
  }
  return {
    answerCount: textAnswers.length,
    averageMs: elapsedMs / textAnswers.length,
    elapsedMs
  };
}
