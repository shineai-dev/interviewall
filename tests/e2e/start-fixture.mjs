import { spawnSync } from "node:child_process";

const build = spawnSync("npm", ["run", "build"], {
  env: process.env,
  shell: process.platform === "win32",
  stdio: "inherit"
});

if (build.error) {
  throw build.error;
}
if (build.status !== 0) {
  process.exit(build.status ?? 1);
}

await import("./fixture-service.mjs");
