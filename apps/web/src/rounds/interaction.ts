export interface AnswerShortcutEvent {
  ctrlKey: boolean;
  isComposing: boolean;
  key: string;
  keyCode: number;
}

export function shouldSubmitAnswerOnKeyDown(
  event: AnswerShortcutEvent
): boolean {
  return (
    event.ctrlKey &&
    event.key === "Enter" &&
    !event.isComposing &&
    event.keyCode !== 229
  );
}
