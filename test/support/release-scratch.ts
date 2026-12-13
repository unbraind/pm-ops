/** Shared fixtures for the owned-scratch subprocess tests. */
import assert from "node:assert/strict";
import type { SpawnSyncReturns } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const scratchFaultPreload = new URL("../fixtures/release-scratch-fault.ts", import.meta.url).href;
export const scratchWriterModule = new URL("../fixtures/release-scratch-writer.ts", import.meta.url).href;

/** Restrict the fault to the selected invocation directory prefix. */
export function scratchFaultEnv(prefix: string, mode: string, markers: string): NodeJS.ProcessEnv {
  return {
    PM_TEST_SCRATCH_PREFIX: prefix,
    PM_TEST_SCRATCH_MODE: mode,
    PM_TEST_SCRATCH_MARKERS: markers,
  };
}

/** Write a real package script that can leave a descendant using runner temp. */
export function setupScratchGate(root: string, diagnostic: string): string {
  const runner = join(root, "runner");
  mkdirSync(runner);
  writeFileSync(join(runner, "peer"), "unrelated");
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { proof: "node gate.mjs" } }));
  writeFileSync(join(root, "gate.mjs"), `
    import { startScratchWriter } from ${JSON.stringify(scratchWriterModule)};
    if (process.env.PM_TEST_SCRATCH_MODE === "late") startScratchWriter(process.env.TMPDIR);
    if (process.env.GATE_STATUS !== "0") console.error(${JSON.stringify(diagnostic)});
    process.exitCode = Number(process.env.GATE_STATUS);
  `);
  return runner;
}

/** Make sure cleanup attempts are observed without losing the wrapper's exit status. */
export function assertScratchGateResult(result: SpawnSyncReturns<string>, expected: number, attempts: number): void {
  assert.ifError(result.error);
  assert.equal(result.status, expected, result.stderr);
  assert.equal(result.stderr.match(/owned scratch removal attempt/g)?.length, attempts);
}

/** Require a real raced removal and confirm that the next walk reclaimed only owned scratch. */
export function assertLateScratchReclaimed(stderr: string, runner: string): void {
  assert.match(stderr, /real late write caused ENOTEMPTY/);
  assert.deepEqual(readdirSync(runner), ["peer"]);
}
