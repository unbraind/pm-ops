import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [mode, lane, directory, count, index] = process.argv.slice(2);
const tree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], { encoding: "utf8" }).trim();
const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const record = path => JSON.parse(readFileSync(path, "utf8"));
const stamp = record(join(root, ".github/pm-release-candidate.json"));
const pkg = record("package.json");
assert.equal(stamp.version, "2099.1.1");
assert.equal(pkg.version, stamp.version);
assert.equal(record("package-lock.json").packages[""].version, stamp.version);
assert.equal(readFileSync("CHANGELOG.md", "utf8"), "# Fixture\n\n## 2099.1.1\n");
assert.equal(stamp.runAttempt, Number(process.env.GITHUB_RUN_ATTEMPT));
assert.equal(stamp.runId, Number(process.env.GITHUB_RUN_ID));
assert.equal(existsSync(join(root, ".pm-ops-release-tools")), false);
if (mode === "build") {
  mkdirSync("node_modules", { recursive: true });
  writeFileSync("node_modules/prepared-tree", tree);
} else {
  assert.equal(readFileSync("node_modules/prepared-tree", "utf8"), tree);
  assert.ok(lane === "npm" || lane === "bun");
  assert.ok(process.env.npm_config_user_agent?.startsWith(lane + "/"), "Wrong package manager");
  assert.equal(count, "2");
  const receipt = index => ({ tree, lane, count: 2, index, root: process.cwd(), node: process.version });
  if (mode === "collect") {
    assert.ok(index === "0" || index === "1");
    const shard = join(directory, lane, index);
    mkdirSync(join(shard, "raw"), { recursive: true });
    writeFileSync(join(shard, "receipt.json"), JSON.stringify(receipt(Number(index))));
    writeFileSync(join(shard, "raw", "coverage-1-2-3.json"), JSON.stringify({ fixture: index }));
  } else {
    assert.equal(mode, "report");
    for (const index of [0, 1]) {
      const shard = join(directory, lane, String(index));
      assert.deepEqual(record(join(shard, "receipt.json")), receipt(index));
      assert.deepEqual(record(join(shard, "raw", "coverage-1-2-3.json")), { fixture: String(index) });
    }
  }
}
