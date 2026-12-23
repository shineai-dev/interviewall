import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { RoundDetail } from "../packages/contracts/src/index.js";

interface AudioHandle {
  src: string;
  play(): Promise<void>;
  pause(): void;
  removeAttribute(name: string): void;
  load?(): void;
}

describe("round answer interactions", () => {
  it("hides question reading and labels opening generation explicitly", async () => {
    const module = await import(
      "../apps/web/src/rounds/RoundScreen.js"
    );
    const generating: Pick<
      RoundDetail,
      "currentPrompt" | "plan" | "status"
    > = {
      currentPrompt: null,
      plan: null,
      status: "generating"
    };
    expect(module.questionPromptForReading(generating)).toBeNull();
    expect(module.roundGenerationNote(generating)).toBe(
      "正在准备开场问题…"
    );

    const prompt: NonNullable<RoundDetail["currentPrompt"]> = {
      id: "prompt_1",
      kind: "question",
      ordinal: 1,
      source: "model",
      topicId: "topic_1",
      shownAt: null,
      status: "awaiting",
      submittedAt: null,
      text: "请说明一次故障处置。",
      answer: null
    };
    const plan: NonNullable<RoundDetail["plan"]> = {
      version: 1,
      topics: [],
      generatedAt: 1
    };
    expect(
      module.questionPromptForReading({
        currentPrompt: prompt,
        status: "awaiting_answer"
      })
    ).toBe(prompt);
    expect(
      module.roundGenerationNote({
        ...generating,
        plan
      })
    ).toBe("正在准备下一问…");
  });

  it("submits on Ctrl+Enter but ignores Enter and IME composition", async () => {
    const module = await import(
      "../apps/web/src/rounds/RoundScreen.js"
    );
    const shortcut = module.shouldSubmitAnswerOnKeyDown;
    expect(shortcut).toBeTypeOf("function");

    expect(
      shortcut({
        ctrlKey: true,
        isComposing: false,
        key: "Enter",
        keyCode: 13
      })
    ).toBe(true);
    expect(
      shortcut({
        ctrlKey: false,
        isComposing: false,
        key: "Enter",
        keyCode: 13
      })
    ).toBe(false);
    expect(
      shortcut({
        ctrlKey: true,
        isComposing: true,
        key: "Enter",
        keyCode: 13
      })
    ).toBe(false);
    expect(
      shortcut({
        ctrlKey: true,
        isComposing: false,
        key: "Enter",
        keyCode: 229
      })
    ).toBe(false);
  });

  it("guards voice transcript submission with the same shortcut rules", async () => {
    const module = await import(
      "../apps/web/src/rounds/Recorder.js"
    );
    const shouldSubmit = module.shouldSubmitVoiceTranscriptOnKeyDown;
    expect(shouldSubmit).toBeTypeOf("function");

    const valid = {
      canEdit: true,
      disabled: false,
      event: {
        ctrlKey: true,
        isComposing: false,
        key: "Enter",
        keyCode: 13
      },
      submitting: false,
      transcript: "手工校对后的回答。"
    };
    expect(shouldSubmit(valid)).toBe(true);
    expect(
      shouldSubmit({
        ...valid,
        event: {
          ...valid.event,
          isComposing: true
        }
      })
    ).toBe(false);
    expect(shouldSubmit({ ...valid, transcript: "   " })).toBe(false);
    expect(shouldSubmit({ ...valid, canEdit: false })).toBe(false);
    expect(shouldSubmit({ ...valid, disabled: true })).toBe(false);
    expect(shouldSubmit({ ...valid, submitting: true })).toBe(false);
  });

  it("remembers auto-read as opt-in and requires usable speech settings", async () => {
    const module = await import(
      "../apps/web/src/rounds/RoundScreen.js"
    );
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value)
    };

    expect(module.readAutoReadPreference(storage)).toBe(false);
    module.writeAutoReadPreference(storage, true);
    expect(module.readAutoReadPreference(storage)).toBe(true);
    module.writeAutoReadPreference(storage, false);
    expect(module.readAutoReadPreference(storage)).toBe(false);

    expect(
      module.shouldAutoReadPrompt({
        available: false,
        enabled: true,
        recordingActive: false,
        text: "请先做自我介绍。"
      })
    ).toBe(false);
    expect(
      module.shouldAutoReadPrompt({
        available: true,
        enabled: true,
        recordingActive: false,
        text: "请先做自我介绍。"
      })
    ).toBe(true);
    expect(
      module.shouldAutoReadPrompt({
        available: true,
        enabled: false,
        recordingActive: false,
        text: "请先做自我介绍。"
      })
    ).toBe(false);
    expect(
      module.shouldAutoReadPrompt({
        available: true,
        enabled: true,
        recordingActive: true,
        text: "请先做自我介绍。"
      })
    ).toBe(false);
  });

  it("only enables automatic reading when the server reports an enabled TTS connection", async () => {
    const module = await import(
      "../apps/web/src/rounds/RoundScreen.js"
    );

    expect(
      module.isSpeechSynthesisConfigured({
        tts: {
          connections: [
            { enabled: false, kind: "edge" },
            { enabled: false, kind: "google" }
          ]
        }
      })
    ).toBe(false);
    expect(
      module.isSpeechSynthesisConfigured({
        tts: {
          connections: [
            { enabled: true, kind: "edge" },
            { enabled: false, kind: "google" }
          ]
        }
      })
    ).toBe(true);
    expect(module.isSpeechSynthesisConfigured({})).toBe(false);
    expect(
      module.speechSynthesisCacheKey({
        tts: {
          connections: [
            {
              enabled: true,
              id: "edge-main",
              kind: "edge",
              voice: "zh-CN-XiaoxiaoNeural"
            },
            {
              enabled: false,
              id: "google-backup",
              kind: "google",
              voice: "Kore"
            }
          ]
        }
      })
    ).toBe("edge-main:edge:zh-CN-XiaoxiaoNeural");
  });

  it("places skip and end actions before submit in the shared footer", async () => {
    const module = await import(
      "../apps/web/src/rounds/RoundScreen.js"
    );
    const html = renderToStaticMarkup(
      createElement(module.RoundAnswerActions, {
        canSubmit: true,
        canSkip: true,
        endDisabled: false,
        onEnd: () => undefined,
        onSkip: () => undefined,
        onSubmit: () => undefined,
        skipDisabled: false,
        submitting: false
      })
    );

    expect(html).toContain("跳过本题");
    expect(html).toContain("结束本轮");
    expect(html).toContain("提交回答");
    expect(html.indexOf("跳过本题")).toBeLessThan(html.indexOf("提交回答"));
    expect(html).toContain("answer-action-bar");
    expect(html).toContain("answer-action-bar__submit");
  });

  it("disables manual reading without speech or while the microphone is active", async () => {
    const module = await import(
      "../apps/web/src/rounds/RoundScreen.js"
    );
    const baseProps = {
      autoReadEnabled: false,
      canRespond: true,
      onChangeAutoRead: () => undefined,
      onReplay: () => undefined,
      onStop: () => undefined,
      readingError: "",
      readingState: "idle" as const
    };

    function readingButton(markup: string) {
      const button = markup.match(/<button\b[^>]*>(?:(?!<\/button>)[\s\S])*?朗读题目/);
      expect(button).not.toBeNull();
      return button![0].split(">")[0];
    }

    const unavailable = renderToStaticMarkup(
      createElement(module.QuestionReadingControls, {
        ...baseProps,
        recordingActive: false,
        speechAvailable: false
      })
    );
    expect(readingButton(unavailable)).toContain('disabled=""');
    expect(unavailable).toContain("请先在语音设置中启用朗读连接");

    const recording = renderToStaticMarkup(
      createElement(module.QuestionReadingControls, {
        ...baseProps,
        recordingActive: true,
        speechAvailable: true
      })
    );
    expect(readingButton(recording)).toContain('disabled=""');
    expect(recording).toContain("录音期间暂停题目朗读");

    const available = renderToStaticMarkup(
      createElement(module.QuestionReadingControls, {
        ...baseProps,
        recordingActive: false,
        speechAvailable: true
      })
    );
    expect(readingButton(available)).not.toContain('disabled=""');
  });
});

describe("question audio controller", () => {
  function audioHandle() {
    return {
      load: vi.fn(),
      pause: vi.fn(),
      play: vi.fn(async () => undefined),
      removeAttribute: vi.fn(),
      src: ""
    } satisfies AudioHandle;
  }

  it("reuses successful audio for the same prompt and sends the speech contract", async () => {
    const module = await import(
      "../apps/web/src/rounds/RoundScreen.js"
    );
    const fetcher = vi.fn(
      async (_path: string, _init?: RequestInit) =>
        new Response(new Blob(["audio"], { type: "audio/mpeg" }), {
          status: 200
        })
    );
    const audio = audioHandle();
    const revoke = vi.fn();
    const controller = new module.QuestionAudioController({
      createAudio: () => audio,
      createObjectURL: () => "blob:question-audio",
      fetcher,
      requestId: () => "speech-request-1",
      revokeObjectURL: revoke
    });

    await expect(
      controller.play({
        cacheKey: "prompt-1",
        text: "你如何验证结果？"
      })
    ).resolves.toBe("played");
    await expect(
      controller.play({
        cacheKey: "prompt-1",
        text: "你如何验证结果？"
      })
    ).resolves.toBe("played");

    expect(fetcher).toHaveBeenCalledTimes(1);
    const [path, init] = fetcher.mock.calls[0]!;
    expect(path).toBe("/api/speech/synthesize");
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe(JSON.stringify({ text: "你如何验证结果？" }));
    expect(init?.headers).toMatchObject({
      "Content-Type": "application/json",
      "X-InterviewAll-Request-Id": "speech-request-1"
    });
    expect((init?.headers as Record<string, string>).Origin).toBeUndefined();
    expect(audio.src).toBe("blob:question-audio");
    expect(audio.play).toHaveBeenCalledTimes(2);

    controller.dispose();
    expect(audio.pause).toHaveBeenCalled();
    expect(audio.removeAttribute).toHaveBeenCalledWith("src");
    expect(audio.load).toHaveBeenCalled();
    expect(revoke).toHaveBeenCalledWith("blob:question-audio");
  });

  it("cancels a pending synthesis request and ignores its late audio", async () => {
    const module = await import(
      "../apps/web/src/rounds/RoundScreen.js"
    );
    let resolveFetch!: (response: Response) => void;
    const fetcher = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        })
    );
    const audio = audioHandle();
    const controller = new module.QuestionAudioController({
      createAudio: () => audio,
      createObjectURL: () => "blob:late-audio",
      fetcher,
      requestId: () => "speech-request-late",
      revokeObjectURL: () => undefined
    });

    const pending = controller.play({
      cacheKey: "prompt-1",
      text: "迟到的问题朗读"
    });
    controller.stop();
    resolveFetch(
      new Response(new Blob(["late"], { type: "audio/mpeg" }), {
        status: 200
      })
    );

    await expect(pending).resolves.toBe("cancelled");
    expect(audio.play).not.toHaveBeenCalled();
  });

  it("cancels the previous prompt before starting a replacement", async () => {
    const module = await import(
      "../apps/web/src/rounds/RoundScreen.js"
    );
    let resolveFirst!: (response: Response) => void;
    const signals: AbortSignal[] = [];
    const fetcher = vi
      .fn()
      .mockImplementationOnce(
        (_path: string, init?: RequestInit) =>
          new Promise<Response>((resolve) => {
            signals.push(init!.signal!);
            resolveFirst = resolve;
          })
      )
      .mockResolvedValueOnce(
        new Response(new Blob(["second"], { type: "audio/mpeg" }), {
          status: 200
        })
      );
    const audio = audioHandle();
    const controller = new module.QuestionAudioController({
      createAudio: () => audio,
      createObjectURL: () => "blob:replacement",
      fetcher,
      requestId: () => crypto.randomUUID(),
      revokeObjectURL: () => undefined
    });

    const first = controller.play({
      cacheKey: "prompt-1",
      text: "第一个问题"
    });
    await expect(
      controller.play({
        cacheKey: "prompt-2",
        text: "第二个问题"
      })
    ).resolves.toBe("played");
    resolveFirst(
      new Response(new Blob(["first"], { type: "audio/mpeg" }), {
        status: 200
      })
    );

    await expect(first).resolves.toBe("cancelled");
    expect(signals[0]?.aborted).toBe(true);
    expect(audio.src).toBe("blob:replacement");
  });
});

describe("transcription provider label", () => {
  it("shows the provider chosen by the server", async () => {
    const module = await import(
      "../apps/web/src/rounds/Recorder.js"
    );
    expect(
      module.transcriptionProviderLabel({
        transcriptionProvider: "Groq Whisper"
      })
    ).toBe("Groq Whisper");
    expect(
      module.transcriptionProviderLabel({
        transcriptionProvider: null
      })
    ).toBe("服务未标注");
  });
});
