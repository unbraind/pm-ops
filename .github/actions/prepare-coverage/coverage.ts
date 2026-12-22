/** Run one fixed coverage hook in the package restored by the composite. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";

const mode = process.argv[2];
const { RUNNER_TEMP, LANE, SHARD_COUNT, SHARD_INDEX, COVERAGE_PREFIX, VERIFIED_TREE } = process.env;
assert.ok(mode === "collect" || mode === "report");
assert.ok(RUNNER_TEMP && SHARD_COUNT && (LANE === "npm" || LANE === "bun"));
const count = Number(SHARD_COUNT);
assert.ok(Number.isInteger(count) && count > 0 && count <= 128);
const directory = join(RUNNER_TEMP, "coverage-shards");
const args = [LANE, directory, SHARD_COUNT];
if (mode === "collect") {
  const index = Number(SHARD_INDEX);
  assert.ok(SHARD_INDEX && Number.isInteger(index) && index >= 0 && index < count);
  args.push(SHARD_INDEX);
} else {
  assert.ok(COVERAGE_PREFIX && VERIFIED_TREE);
  mkdirSync(directory);
  const lane = join(directory, LANE);
  mkdirSync(lane);
  // Never overlay downloads. Require one independently named artifact per index.
  for (let index = 0; index < count; index++) {
    const shard = join(RUNNER_TEMP, "coverage-downloads", COVERAGE_PREFIX + index);
    const receipt = JSON.parse(readFileSync(join(shard, "receipt.json"), "utf8"));
    assert.equal(receipt.tree, VERIFIED_TREE);
    assert.equal(receipt.lane, LANE);
    assert.equal(receipt.count, count);
    assert.equal(receipt.index, index);
    const raw = readdirSync(join(shard, "raw"), { withFileTypes: true });
    assert.ok(raw.some(file => file.isFile() && file.name.endsWith(".json")), "Missing raw coverage");
    renameSync(shard, join(lane, String(index)));
  }
}
if (LANE === "npm") args.unshift("--");
execFileSync(LANE, ["run", "coverage:" + mode, ...args], { stdio: "inherit" });
