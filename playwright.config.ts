import { defineConfig } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  cleanupE2eDataDirectory,
  resolveE2eDataDirectory
} from "./tests/e2e/data-directory.mjs";

function writeSyntheticAudioFixture(path: string): void {
  const sampleRate = 16_000;
  const durationSeconds = 3;
  const sampleCount = sampleRate * durationSeconds;
  const dataSize = sampleCount * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(dataSize, 40);
  for (let index = 0; index < sampleCount; index += 1) {
    const sample = Math.round(
      Math.sin((2 * Math.PI * 440 * index) / sampleRate) * 2_000
    );
    buffer.writeInt16LE(sample, 44 + index * 2);
  }
  writeFileSync(path, buffer);
}

const e2ePort = Number(process.env.INTERVIEWALL_E2E_PORT ?? 4199);
const e2eDataDirectory = resolveE2eDataDirectory();
const syntheticAudioFile = join(e2eDataDirectory.path, "synthetic-microphone.wav");
if (e2eDataDirectory.owned) {
  process.once("exit", () => cleanupE2eDataDirectory(e2eDataDirectory));
  writeSyntheticAudioFixture(syntheticAudioFile);
}
process.env.INTERVIEWALL_E2E_AUDIO_FILE = syntheticAudioFile;
process.env.INTERVIEWALL_E2E_DATA_DIR = e2eDataDirectory.path;
process.env.INTERVIEWALL_E2E_RUN_ID = e2eDataDirectory.runId;

const fakeMediaOptions = {
  args: [
    "--use-fake-device-for-media-stream",
    "--use-fake-ui-for-media-stream",
    `--use-file-for-fake-audio-capture=${syntheticAudioFile}`
  ]
};

export default defineConfig({
  expect: {
    timeout: 8_000
  },
  fullyParallel: false,
  projects: [
    {
      name: "edge",
      testIgnore: "**/desktop.spec.ts",
      use: {
        channel: "msedge",
        headless: true,
        launchOptions: fakeMediaOptions
      }
    },
    {
      name: "desktop",
      testMatch: "**/desktop.spec.ts",
      use: {
        channel: "msedge",
        headless: true,
        launchOptions: fakeMediaOptions
      }
    }
  ],
  reporter: [["list"]],
  testDir: "tests/e2e",
  timeout: 45_000,
  use: {
    baseURL: `http://127.0.0.1:${e2ePort}`,
    trace: "retain-on-failure"
  },
  webServer: {
    command: "node tests/e2e/start-fixture.mjs",
    env: {
      INTERVIEWALL_E2E_DATA_DIR: e2eDataDirectory.path,
      INTERVIEWALL_E2E_RUN_ID: e2eDataDirectory.runId,
      INTERVIEWALL_E2E_PORT: String(e2ePort)
    },
    reuseExistingServer: false,
    timeout: 120_000,
    url: `http://127.0.0.1:${e2ePort}/api/health`
  },
  workers: 1
});
