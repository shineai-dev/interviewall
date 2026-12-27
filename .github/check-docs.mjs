import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";

const files = ["README.md", "README.zh-CN.md", "AGENTS.md", "SECURITY.md",
  "CONTRIBUTING.md", "docs/architecture.md", "docs/release.md", "docs/guide.md", "docs/guide.zh-CN.md"];

for (const file of files) {
  const text = readFileSync(file, "utf8");
  const links = [...text.matchAll(/\]\(([^)]+)\)|(?:href|src)="([^"]+)"/g)];
  for (const match of links) {
    const link = match[1] ?? match[2];
    if (/^https?:\/\//.test(link)) continue;
    const [path, anchor] = link.split("#");
    assert(!/^(?:\/|[A-Za-z]:|\\)/.test(path), file + " has a local absolute path");
    const target = path ? posix.join(posix.dirname(file), path) : file;
    assert(!target.startsWith("../"), file + " links outside this repository");
    assert(readdirSync(dirname(target)).includes(posix.basename(target)), file + " missing " + target);
    if (anchor?.startsWith("step-")) {
      assert(readFileSync(resolve(target), "utf8").includes('id="' + anchor + '"'), file + " missing " + link);
    }
  }
  if (file.startsWith("docs/guide")) {
    for (const image of readdirSync("docs/images").filter(name => name.endsWith(".png"))) {
      assert(text.includes("(images/" + image + ")"), file + " missing image " + image);
    }
  }
}
console.log("Checked " + files.length + " documentation files and local image references.");
