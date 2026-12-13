import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs, { type PathLike, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { spawnSync } from "../subprocess.ts";
import { scratchRemovalOptions, scratchTelemetryOff, waitForScratchChildren } from "./support/scratch.ts";

test("packed acceptance disables telemetry and drains its child before teardown", () => {
  const parent = mkdtempSync(join(tmpdir(), "packed-teardown-test-"));
  try {
    const result = spawnSync(process.execPath, [
      "--import", new URL("fixtures/packed-teardown-race.ts", import.meta.url).href,
      "test/compatibility-packed.acceptance.ts",
    ], {
      env: { ...process.env, TMPDIR: parent, TMP: parent, TEMP: parent, PM_TELEMETRY_DISABLED: "0", PM_SENTRY_DISABLED: "0" },
      encoding: "utf8", timeout: 30_000,
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /actual: 23/);
    assert.match(result.stderr, /fixture pack failure after child exit work/);
    assert.match(result.stdout, /real late write caused ENOTEMPTY/);
    assert.deepEqual(readdirSync(parent), []);
  } finally { rmSync(parent, scratchRemovalOptions); }
});

test("the other packed consumers use the shared bounded cleanup", () => {
  assert.ok(scratchRemovalOptions.maxRetries > 0);
  assert.ok(scratchRemovalOptions.retryDelay > 0);
  for (const script of ["continuation-selection", "duplication-packed", "packed-consumer"]) {
    const source = readFileSync(new URL(`${script}.acceptance.ts`, import.meta.url), "utf8");
    assert.ok(/finally\s*\{\s*(?:fs\.)?rmSync\(\w+, scratchRemovalOptions\);/.test(source),
      `${script} must pass scratchRemovalOptions to its final removal`);
  }
});

test("a failed fixture child cannot race a sibling that still owns the scratch tree", async () => {
  const parent = mkdtempSync(join(tmpdir(), "packed-child-drain-test-"));
  const marker = join(parent, "done");
  const child = spawn(process.execPath, ["-e", `
    process.stdin.resume();
    process.stdin.on("end", () => require("node:fs").writeFileSync(process.argv[1], "complete"));
  `, marker], { env: { ...process.env, ...scratchTelemetryOff }, timeout: 10_000 });
  const closed = once(child, "close");
  try {
    const failure = new Error("sibling failed");
    const result = waitForScratchChildren([Promise.reject(failure), closed]).then(
      () => assert.fail("expected the sibling failure"),
      error => ({ error, writerFinished: existsSync(marker) }),
    );
    // Let the first failure propagate before allowing the writer to finish.
    await setImmediate();
    child.stdin.end();
    assert.deepEqual(await result, { error: failure, writerFinished: true });
    assert.deepEqual(await closed, [0, null]);
  } finally {
    child.stdin.end();
    try { await closed; } finally { rmSync(parent, scratchRemovalOptions); }
  }
});

test("the documented scratch backstop relies on drained writers with synchronous Node 22 removal", (t) => {
  const support = readFileSync(new URL("support/scratch.ts", import.meta.url), "utf8");
  assert.match(support, /Backstop after fixtures disable background telemetry and await their writers/);
  assert.match(support, /synchronous retries repeat the final rmdir without rewalking the tree/);
  const root = mkdtempSync(join(tmpdir(), "scratch-backstop-"));
  const seed = join(root, "seed");
  const late = join(root, "late");
  writeFileSync(seed, "");
  const rmdir = fs.rmdirSync;
  // Node 22 has a JS rimraf with an interceptable final rmdir. Later Node
  // versions may implement the walk natively, so keep the proof on Node 22.
  if (process.versions.node.startsWith("22.")) {
    t.mock.method(fs, "rmdirSync", (path: PathLike) => {
      if (String(path) === root && !existsSync(seed) && !existsSync(late)) writeFileSync(late, "");
      return rmdir(path);
    });
    try {
      assert.throws(() => rmSync(root, scratchRemovalOptions), { code: "ENOTEMPTY" });
      assert.deepEqual(readdirSync(root), ["late"]);
    } finally { t.mock.restoreAll(); rmSync(root, scratchRemovalOptions); }
  } else rmSync(root, scratchRemovalOptions);
  assert.equal(existsSync(root), false);
});
