/** Assert the intentional hosted PR / local deep workflow contract. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import { testTime } from "./support/time.ts";

test("required jobs remain hosted and exhaustive jobs use a four-leg local matrix", () => {
  const ci = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
  const deep = parse(readFileSync(".github/workflows/ci-deep.yml", "utf8"));
  assert.equal(ci.on.push, undefined);
  assert.deepEqual(ci.jobs.test.strategy.matrix["node-version"], [22, 26]);
  assert.equal(ci.jobs.test["runs-on"], "ubuntu-latest");
  for (const job of Object.values(ci.jobs) as Record<string, unknown>[]) assert.ok(Number(job["timeout-minutes"]) <= 30);
  assert.equal(ci.jobs["windows-consumers"]["runs-on"], "windows-2025");
  assert.equal(ci.jobs["release-lock"]["runs-on"], "ubuntu-latest");
  assert.match(deep.jobs.deep["runs-on"], /PM_LOCAL_DEEP.*self-hosted.*pm-local.*ubuntu-latest/);
  assert.equal(deep.jobs.deep["timeout-minutes"], 120);
  assert.deepEqual(deep.jobs.deep.strategy.matrix, { "node-version": [22, 26], "package-manager": ["npm", "bun"] });
  const gates = deep.jobs.deep.steps.filter((step: { run?: string }) => step.run?.endsWith("run release:check"));
  assert.deepEqual(gates.map((step: { run: string; if: string }) => [step.run, step.if]), [
    ["npm run release:check", "matrix.package-manager == 'npm'"],
    ["bun run release:check", "matrix.package-manager == 'bun'"],
  ]);
  assert.equal(deep.jobs.deep.env.PM_TEST_DEPTH, "full");
  assert.equal(deep.jobs.deep.env.PM_TEST_TIME_SCALE, 3);
  assert.ok(Number.isInteger(testTime(1.1)));
});

test("hosted CI audits the root dev graph once after the locked dependency install", () => {
  const ci = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
  const steps = ci.jobs.test.steps as { name?: string; run?: string; if?: string }[];
  const install = steps.findIndex((step) => step.run === "npm ci");
  assert.ok(install >= 0);
  assert.deepEqual(steps.filter((step) => step.run === "npm run audit:dev"), [{
    name: "Audit root development dependency graph",
    if: "matrix.node-version == 26",
    run: "npm run audit:dev",
  }]);
  assert.ok(steps.findIndex((step) => step.run === "npm run audit:dev") > install);
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> };
  assert.equal(scripts["audit:dev"], "node scripts/audit-dev.ts");
  assert.match(scripts["audit:prod"], /--omit=dev/);
});
