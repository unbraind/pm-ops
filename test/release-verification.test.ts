/** Verify the Bun adapter against real npm scripts, without simulating process success. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { spawnSync } from "../subprocess.ts";
import { scratchTelemetryOff } from "./support/scratch.ts";
import { assertLateScratchReclaimed, assertScratchGateResult, scratchFaultEnv, scratchFaultPreload, setupScratchGate } from "./support/release-scratch.ts";
import { verifyBunScript } from "../release-verification.ts";

test("local npm test and coverage instructions declare the mandatory Bun prerequisite", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  assert.match(readme, /Bun must be installed and available on `PATH` before running `npm test`,\n`npm run coverage`, or `npm run release:check` locally/);
  assert.match(readme, /missing Bun is an error and the tests are never skipped/);
});

test("Bun verification executes one named gate and propagates missing or failing scripts", () => {
  const root = mkdtempSync(join(tmpdir(), "release-bun-"));
  const before = process.cwd();
  const runner = process.env.RUNNER_TEMP;
  try {
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { "verify:release": "node verify.cjs", "verify:failure": "node -e \"process.exit(7)\"" } }));
    writeFileSync(join(root, "verify.cjs"), "require('node:fs').writeFileSync('verified.txt', 'passed');\n");
    process.chdir(root);
    delete process.env.RUNNER_TEMP;
    verifyBunScript("verify:release");
    assert.equal(readFileSync("verified.txt", "utf8"), "passed");
    assert.throws(() => verifyBunScript("verify:failure"), /Command failed/);
    assert.throws(() => verifyBunScript("missing:script"), /Command failed/);
    for (const invalid of ["", "--eval", "../file", "verify;echo", "verify:release\n", "verify\r"]) {
      assert.throws(() => verifyBunScript(invalid), /one npm script name/);
    }
  } finally {
    if (runner !== undefined) process.env.RUNNER_TEMP = runner;
    process.chdir(before);
    rmSync(root, { recursive: true, force: true });
  }
});

test("Bun verification rejects a missing runner scratch parent before running the gate", () => {
  const root = mkdtempSync(join(tmpdir(), "release-bun-parent-"));
  const previous = process.env.RUNNER_TEMP;
  try {
    process.env.RUNNER_TEMP = join(root, "missing");
    assert.throws(() => verifyBunScript("verify"), { code: "ENOENT", syscall: "mkdtemp" });
  } finally {
    if (previous === undefined) delete process.env.RUNNER_TEMP;
    else process.env.RUNNER_TEMP = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test("npm and Bun verification rewalk their scratch and preserve the original exit status", (t) => {
  const root = mkdtempSync(join(tmpdir(), "release-verification-race-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runner = setupScratchGate(root, "original package script diagnostic");
  const adapter = new URL("../dist/release-verification.js", import.meta.url).href;
  for (const [manager, mode, status, expected, attempts] of [
    ["npm and Bun", "late", 0, 0, 4], ["npm and Bun", "late", 23, 23, 2],
    ["npm and Bun", "ENOTEMPTY", 23, 23, 4], ["npm and Bun", "EACCES", 0, 1, 1],
    ["Bun", "EACCES", 23, 23, 1], ["Bun", "EACCES", 0, 1, 1],
  ] as const) {
    const result = spawnSync(process.execPath, ["--import", scratchFaultPreload, "--input-type=module", "-e", `
      import { verifyBunScript, verifyReleaseScripts } from ${JSON.stringify(adapter)};
      try { ${manager === "Bun" ? "verifyBunScript" : "verifyReleaseScripts"}("proof"); }
      catch (error) {
        console.error(error.message);
        process.exitCode = error.status ?? 1;
      }
    `], {
      cwd: root, encoding: "utf8", timeout: 30_000,
      env: {
        ...process.env, ...scratchTelemetryOff, ...scratchFaultEnv("pm-release-", mode, root),
        RUNNER_TEMP: runner, GATE_STATUS: String(status),
      },
    });
    assertScratchGateResult(result, expected, attempts);
    assert.equal(result.stdout.match(/verification storage/g)?.length, attempts === 4 && mode === "late" ? 2 : 1);
    if (status) assert.match(result.stderr, /original package script diagnostic[\s\S]*owned scratch removal attempt[\s\S]*Command failed/);
    else if (expected) assert.match(result.stderr, /fixture scratch removal failed/);
    if (mode === "late") assertLateScratchReclaimed(result.stderr, runner);
    assert.equal(readFileSync(join(runner, "peer"), "utf8"), "unrelated");
  }
});
