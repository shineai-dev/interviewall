import { defineConfig } from "@playwright/test";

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
        headless: true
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
