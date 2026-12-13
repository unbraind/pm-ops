/** Verify the Bun adapter against real npm scripts, without simulating process success. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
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
