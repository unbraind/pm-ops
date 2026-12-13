import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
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
