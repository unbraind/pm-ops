/** Root development lock and audit contract, isolated from live registry responses. */
import { scratchRemovalOptions } from "./support/scratch.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { satisfies } from "semver";
import { spawnSync } from "../subprocess.ts";
import { evaluateDevAudit } from "../scripts/audit-dev.ts";

const root = resolve(import.meta.dirname, "..");
const today = "2026-12-05";
const first = "https://example.invalid/advisories/first";
const second = "https://example.invalid/advisories/second";
const exception = { package: "fixture", url: first, expires: "2026-12-06", reason: "Upgrade tracked in fixture issue" };

/** Build a v2 report with npm's per-package vulnerability totals. */
function report(vulnerabilities: Record<string, { severity: string; via: unknown[] }>) {
  const values = Object.values(vulnerabilities);
  return {
    auditReportVersion: 2,
    vulnerabilities,
    metadata: {
      vulnerabilities: {
        info: 0,
        low: 0,
        moderate: values.filter((x) => x.severity === "moderate").length,
        high: values.filter((x) => x.severity === "high").length,
        critical: values.filter((x) => x.severity === "critical").length,
        total: values.length,
      },
    },
  };
}

const highFinding = report({
  fixture: { severity: "high", via: [{ url: first, severity: "high" }, "parent"] },
  parent: { severity: "high", via: ["fixture"] },
});

test("root development lock resolves every glob and minimatch above the advisory floors", () => {
  const { packages } = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")) as {
    packages: Record<string, { version: string; dev?: boolean }>;
  };
  for (const [name, floor] of [["glob", "15.0.14"], ["minimatch", "11.0.25"]] as const) {
    const matches = Object.entries(packages).filter(([path]) => path.endsWith(`node_modules/${name}`));
    assert.ok(matches.length > 0, `missing ${name} resolutions`);
    for (const [path, entry] of matches) {
      assert.ok(entry.dev, `${path} should remain development-only`);
      assert.ok(satisfies(entry.version, `>=${floor}`), `${path}@${entry.version} must clear ${floor}`);
    }
  }
});

test("root overrides apply to the whole tree, so npm 10 and npm 11 accept the same lock", () => {
  const { overrides } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { overrides: Record<string, unknown> };
  // npm 11 hoists an override below a single package; npm ci of npm 10 (Node 22.18.0) then misses the nested copy.
  assert.deepEqual(Object.entries(overrides).filter(([, target]) => typeof target !== "string"), []);
});

test("the dev audit reports moderate findings and blocks high and critical advisory sources", () => {
  const moderate = report({ fixture: { severity: "moderate", via: [{ url: first, severity: "moderate" }] } });
  assert.deepEqual(evaluateDevAudit(moderate, [], 0, today), {
    summary: moderate.metadata.vulnerabilities, messages: [], blocked: false,
  });
  assert.deepEqual(evaluateDevAudit(highFinding, [], 1, today).messages, [`Blocked: high fixture ${first}`]);
  assert.deepEqual(evaluateDevAudit(highFinding, [exception], 1, today), {
    summary: highFinding.metadata.vulnerabilities,
    messages: [`Excepted until 2026-12-06 UTC: high fixture ${first} (Upgrade tracked in fixture issue)`],
    blocked: false,
  });
  const bundled = report({
    fixture: { severity: "critical", via: [{ url: first, severity: "high" }, { url: second, severity: "critical" }] },
    sibling: { severity: "high", via: [{ url: first, severity: "high" }] },
  });
  const outcome = evaluateDevAudit(bundled, [exception], 1, today);
  assert.equal(outcome.blocked, true);
  assert.deepEqual(outcome.messages.slice(1), [`Blocked: critical fixture ${second}`, `Blocked: high sibling ${first}`]);
});

test("audit exceptions require an exact package, advisory, valid future UTC date and reason", () => {
  for (const invalid of [
    { ...exception, package: null }, { ...exception, package: " " },
    { ...exception, url: 1 }, { ...exception, url: "GHSA-example" },
    { ...exception, expires: null }, { ...exception, expires: "tomorrow" },
    { ...exception, reason: undefined }, { ...exception, reason: " " },
  ]) assert.throws(() => evaluateDevAudit(highFinding, [invalid], 1, today), /requires package/);
  for (const expires of ["2026-02-30", "2026-13-01"]) {
    assert.throws(() => evaluateDevAudit(report({}), [{ ...exception, expires }], 0, today), /invalid allowlist date/);
  }
  assert.throws(() => evaluateDevAudit(report({}), [exception], 0, exception.expires), /expired allowlist/);
  assert.throws(() => evaluateDevAudit(highFinding, [exception, exception], 1, today), /duplicate allowlist/);
  assert.throws(() => evaluateDevAudit(highFinding, {}, 1, today), /allowlist must be an array/);
});

test("the dev audit refuses partial reports and unexplained indirect findings", () => {
  for (const invalid of [null, [], 1]) {
    assert.throws(() => evaluateDevAudit(invalid, [], 0, today), /expected a JSON object/);
  }
  for (const invalid of [{}, { ...report({}), error: { code: "E503" } }]) {
    assert.throws(() => evaluateDevAudit(invalid, [], 0, today), /did not return a v2 audit report/);
  }
  assert.throws(() => evaluateDevAudit(highFinding, [], 0, today), /status or totals/);
  const mismatch = structuredClone(highFinding);
  mismatch.metadata.vulnerabilities.high = 0;
  assert.throws(() => evaluateDevAudit(mismatch, [], 1, today), /status or totals/);
  mismatch.metadata.vulnerabilities.total = 0;
  assert.throws(() => evaluateDevAudit(mismatch, [], 1, today), /status or totals/);
  const incomplete: [string, unknown, RegExp][] = [
    ["high", undefined, /missing advisory causes/],
    ["high", [], /missing advisory causes/],
    ["unknown", [{ url: first, severity: "high" }], /invalid audit severity/],
    ["high", [{}], /missing advisory URL/],
    ["high", ["missing"], /missing advisory dependency/],
    ["high", ["fixture"], /no matching advisory/],
  ];
  for (const [severity, via, diagnostic] of incomplete) {
    const input = report({ fixture: { severity, via: via as unknown[] } });
    assert.throws(() => evaluateDevAudit(input, [], 1, today), diagnostic);
  }
});

test("the npm script audits the root lock and fails on blocked findings and unavailable results", () => {
  const fixture = mkdtempSync(join(tmpdir(), "pm-ops-audit-"));
  const npm = join(fixture, "npm-fixture.cjs");
  const script = join(root, "scripts/audit-dev.ts");
  /** Run the actual launcher with only the npm subprocess replaced by a deterministic fixture. */
  function run(env: NodeJS.ProcessEnv, npmBody = "") {
    writeFileSync(npm, npmBody);
    return spawnSync(process.execPath, [script], { env, cwd: fixture, encoding: "utf8" });
  }
  try {
    const env = { ...process.env, npm_execpath: npm, NPM_CONFIG_ALLOW_SCRIPTS: "fixture-policy" };
    const clean = run(env, `
      const assert = require("node:assert/strict");
      assert.deepEqual(process.argv.slice(2), ["audit", "--package-lock-only", "--include=dev",
        "--include=optional", "--include=peer", "--ignore-scripts", "--audit-level=high", "--json"]);
      assert.equal(process.cwd(), ${JSON.stringify(root)});
      assert.equal(process.env.NPM_CONFIG_ALLOW_SCRIPTS, undefined);
      console.log(${JSON.stringify(JSON.stringify(report({})))});
    `);
    assert.equal(clean.status, 0, clean.stderr);
    assert.match(clean.stdout, /"total":0/);
    const blocked = run(env, `console.log(${JSON.stringify(JSON.stringify(highFinding))}); process.exitCode = 1;`);
    assert.equal(blocked.status, 1, blocked.stderr);
    assert.match(blocked.stdout, /Blocked: high fixture/);
    const unavailable = run(env, 'console.error("registry unavailable"); process.exitCode = 2;');
    assert.equal(unavailable.status, 1);
    assert.match(unavailable.stderr, /registry unavailable[\s\S]*npm audit did not complete/);
    const invalid = run(env, 'console.log("not JSON"); process.exitCode = 1;');
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /SyntaxError/);
    const oversized = run(env, 'console.log("x".repeat(17 * 1024 * 1024));');
    assert.equal(oversized.status, 1);
    assert.match(oversized.stderr, /output_limit/);
    const noNpm: NodeJS.ProcessEnv = { ...process.env };
    delete noNpm.npm_execpath;
    const unconfigured = run(noNpm);
    assert.equal(unconfigured.status, 1);
    assert.match(unconfigured.stderr, /use npm run audit:dev/);
  } finally {
    rmSync(fixture, scratchRemovalOptions);
  }
});
