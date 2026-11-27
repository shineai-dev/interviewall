import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  SpeechSettings,
  moveSpeechConnection,
  reorderSpeechConnection,
  type SpeechSettingsData
} from "../apps/web/src/settings/SpeechSettings.js";

const emptySettings: SpeechSettingsData = {
  asr: {
    connections: [],
    fallback: false
  },
  tts: {
    connections: [],
    fallback: false
  }
};

describe("SpeechSettings", () => {
  it("preserves server speech state and keeps local ASR active without cloud connections", () => {
    const markup = renderToStaticMarkup(
      createElement(SpeechSettings, { initialSettings: emptySettings })
    );

    expect(markup).toContain("自动朗读默认关闭");
    expect(markup).toContain("当前没有启用的云端转写");
    expect(markup).toContain("本地转写设置保持生效");
    expect(markup).not.toContain("Edge TTS");
  });

  it("moves connections with keyboard offsets and target-position ordering", () => {
    const settings: SpeechSettingsData = {
      ...emptySettings,
      tts: {
        connections: [
          {
            enabled: true,
            hasCredentials: false,
            id: "edge-default",
            kind: "edge",
            name: "Edge"
          },
          {
            enabled: false,
            hasCredentials: true,
            id: "google",
            kind: "google",
            name: "Google"
          },
          {
            enabled: false,
            hasCredentials: false,
            id: "other-edge",
            kind: "edge",
            name: "Other Edge"
          }
        ],
        fallback: true
      }
    };

    const afterKeyboardMove = moveSpeechConnection(
      settings,
      "tts",
      "google",
      -1
    );
    const afterDrop = reorderSpeechConnection(
      afterKeyboardMove,
      "tts",
      "other-edge",
      "google"
    );

    expect(afterKeyboardMove.tts.connections.map(({ id }) => id)).toEqual([
      "google",
      "edge-default",
      "other-edge"
    ]);
    expect(afterKeyboardMove.tts.fallback).toBe(true);
    expect(afterDrop.tts.connections.map(({ id }) => id)).toEqual([
      "other-edge",
      "google",
      "edge-default"
    ]);

    const firstToLast = reorderSpeechConnection(
      settings,
      "tts",
      "edge-default",
      "other-edge"
    );
    expect(firstToLast.tts.connections.map(({ id }) => id)).toEqual([
      "google",
      "other-edge",
      "edge-default"
    ]);

    const lastToFirst = reorderSpeechConnection(
      settings,
      "tts",
      "other-edge",
      "edge-default"
    );
    expect(lastToFirst.tts.connections.map(({ id }) => id)).toEqual([
      "other-edge",
      "edge-default",
      "google"
    ]);
  });

  it("renders accessible connection controls, fallback switches, and credential reuse", () => {
    const settings: SpeechSettingsData = {
      asr: {
        connections: [
          {
            enabled: true,
            hasCredentials: true,
            id: "google-asr",
            kind: "google",
            name: "Google 转写"
          }
        ],
        fallback: false
      },
      tts: {
        connections: [
          {
            enabled: true,
            hasCredentials: false,
            id: "edge-default",
            kind: "edge",
            name: "Edge TTS"
          },
          {
            credentialSourceId: "google-asr",
            enabled: true,
            hasCredentials: false,
            id: "google-tts",
            kind: "google",
            name: "Google 朗读",
            voice: "zh-CN-Chirp3-HD-Aoede"
          }
        ],
        fallback: true
      }
    };
    const markup = renderToStaticMarkup(
      createElement(SpeechSettings, { initialSettings: settings })
    );

    expect(markup).toContain("添加转写连接");
    expect(markup).toContain("添加朗读连接");
    expect(markup).toContain('aria-label="启用 Google 转写"');
    expect(markup).toContain('aria-label="测试 Google 转写"');
    expect(markup).toContain('aria-label="编辑 Google 转写"');
    expect(markup).toContain('aria-label="删除 Google 转写"');
    expect(markup).toContain('aria-label="上移 Google 朗读"');
    expect(markup).toContain('aria-label="下移 Google 朗读"');
    expect(markup).toContain('draggable="true"');
    expect(markup).toContain("复用 ASR 凭据（Google 转写）");
    expect(markup).toContain('aria-label="朗读自动降级"');
  });

  it("marks the first enabled connection as preferred", () => {
    const settings: SpeechSettingsData = {
      asr: {
        connections: [
          {
            enabled: false,
            hasCredentials: true,
            id: "google-asr",
            kind: "google",
            name: "Google 转写"
          },
          {
            enabled: true,
            hasCredentials: true,
            id: "groq-asr",
            kind: "groq",
            name: "Groq 转写"
          }
        ],
        fallback: false
      },
      tts: {
        connections: [],
        fallback: false
      }
    };
    const markup = renderToStaticMarkup(
      createElement(SpeechSettings, { initialSettings: settings })
    );

    expect(markup).toMatch(
      /<strong>Groq 转写<\/strong><span class="badge">首选<\/span>/
    );
    expect(markup).not.toMatch(
      /<strong>Google 转写<\/strong><span class="badge">首选<\/span>/
    );
  });
});
