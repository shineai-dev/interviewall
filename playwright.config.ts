import { defineConfig } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function createSyntheticAudioFixture(): string {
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
  const path = join(tmpdir(), "interviewall-e2e-synthetic-microphone.wav");
  writeFileSync(path, buffer);
  return path;
}

const syntheticAudioFile = createSyntheticAudioFixture();

export default defineConfig({
  expect: {
    timeout: 8_000
  },
  fullyParallel: false,
  projects: [
    {
      name: "edge",
      use: {
        channel: "msedge",
        headless: true,
        launchOptions: {
          args: [
            "--use-fake-device-for-media-stream",
            "--use-fake-ui-for-media-stream",
            `--use-file-for-fake-audio-capture=${syntheticAudioFile}`
          ]
        }
      }
    }
  ],
  reporter: [["list"]],
  testDir: "tests/e2e",
  timeout: 45_000,
  use: {
    baseURL: "http://127.0.0.1:4199",
    trace: "retain-on-failure"
  },
  webServer: {
    command: "npm run build && node tests/e2e/fixture-service.mjs",
    reuseExistingServer: false,
    timeout: 120_000,
    url: "http://127.0.0.1:4199/api/health"
  },
  workers: 1
});
