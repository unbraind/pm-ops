/** Exercise the reusable workflow's publication-specific changelog validation. */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { parse } from "yaml";
import { runBashFixture } from "./bash-fixture.ts";

type ReleaseStep = { name?: string; run?: string; if?: string; "working-directory"?: string };

/** Extract the actual prepare-job steps so removing the guard fails the integration test. */
const steps: ReleaseStep[] = parse(readFileSync(".github/workflows/daily-release.yml", "utf8")).jobs.prepare.steps;
const guard = steps.find(step => step.name === "Validate npm publication changelog check");

/** Exercise the check from a temporary package outside Git, before any hook can run. */
function validate(t: TestContext, scripts: Record<string, unknown> | undefined, hook: string | null = "changelog:check", ignoreScripts = false, name = "fixture") {
  assert.ok(guard?.run, "Daily Release must validate its check hook");
  const root = mkdtempSync(join(tmpdir(), "publication-changelog-check-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifest = join(root, "package.json");
  const contents = JSON.stringify({ name, scripts });
  writeFileSync(manifest, contents);
  const result = runBashFixture(guard.run, {
    cwd: root, encoding: "utf8",
    env: { ...process.env, CONTINUATION_SCRIPT: resolve("scripts/release-continuation.ts"), CHANGELOG_CHECK_SCRIPT: hook ?? undefined,
      npm_config_ignore_scripts: String(ignoreScripts), npm_config_userconfig: devNull,
      PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1" },
  });
  assert.equal(readFileSync(manifest, "utf8"), contents);
  assert.equal(existsSync(join(root, "CHANGELOG.md")), false);
  return result;
}

test("Daily Release validates the selected hook before preparing or running npm changelog hooks", () => {
  const preparation = steps.find(step => step.name === "Prepare npm changelog hooks");
  const generation = steps.find(step => step.name === "Generate changelog and release notes");
  assert.ok(guard && preparation && generation);
  assert.ok(steps.indexOf(guard) < steps.indexOf(preparation) && steps.indexOf(preparation) < steps.indexOf(generation));
  assert.equal(guard.if, preparation.if);
  assert.equal(guard["working-directory"], preparation["working-directory"]);
  assert.match(generation.run ?? "", /npm run "\$CHANGELOG_CHECK_SCRIPT" -- --check-pending/);
});

const direct = "pm-changelog --check";
const refusals = [
  ["trailing success that masks stale notes", direct + " && true"],
  ["trailing file test that receives an extra operand", direct + " && test -f CHANGELOG.md"],
  ["fallback", direct + " || true"],
  ["semicolon list", direct + "; true"],
  ["trailing semicolon", direct + ";"],
  ["multiline list", direct + "\ntrue"],
  ["pipeline", direct + " | sed -n 1p"],
  ["subshell", "(" + direct + ")"],
  ["shell negation", "! " + direct],
  ["trailing comment that absorbs the argument", direct + " # comment"],
  ["comment-only script", "# no check"],
  ["a command other than pm-changelog", "true"],
  ["unknown Node wrapper", "node scripts/other.ts --check"],
  ["unrelated dist CLI", "node dist/cli.js --check"],
  ["incomplete Node invocation", "node"],
  ["dynamic Node entry", 'node "$GENERATOR" --check'],
  ["redirection without an executable", ">"],
  ["redirection that takes the appended argument", direct + " >"],
  ["a generator after an option terminator", direct + " --"],
  ["Bun package-script delegation", "bun run generator -- --check"],
  ["missing optional npm script", "npm run --if-present absent -- --check"],
  ["dynamic npm target", 'npm run "$GENERATOR" -- --check'],
  ["unsupported npm option before the separator", "npm run generator --unsupported -- --check"],
  ["forwarded flag consumed as an operand", direct + " --pm-arg"],
  ["delegate missing npm's forwarding separator", "npm run generator"],
] as const;

for (const [label, command] of refusals) {
  test("Daily Release refuses " + label, t => {
    const result = validate(t, { "check:release": command, generator: direct }, "check:release");
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /changelog-check-script hook "check:release" must resolve to a single pm-changelog invocation.*pm-changelog directly.*npm run .*argv-forwarding Node wrapper/);
  });
}

test("Daily Release refuses compound commands inside npm delegation", t => {
  const result = validate(t, { "changelog:check": "npm run generator -- --check", generator: "pm-changelog && true" });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /"changelog:check".*Script "generator".*Compound lists/);
});

test("Daily Release refuses a second command in an enabled npm lifecycle sibling", t => {
  const scripts = { "changelog:check": "npm run generator -- --check", generator: "pm-changelog", postgenerator: "true" };
  const enabled = validate(t, scripts);
  assert.equal(enabled.status, 1, enabled.stdout + enabled.stderr);
  assert.match(enabled.stderr, /"changelog:check".*Script "postgenerator"/);
  const disabled = validate(t, scripts, "changelog:check", true);
  assert.equal(disabled.status, 0, disabled.stdout + disabled.stderr);
});

for (const [label, command] of [
  ["direct generator", direct],
  ["the installed generator CLI", "node node_modules/pm-changelog/dist/cli.js --check"],
  ["quoted shell punctuation as argument data", direct + " --title 'text && || ; | (note)'"],
  ["strict generator with a repeated flag", "pm-changelog --check-pending"],
  ["direct npm delegation", "npm run generator -- --check"],
  ["nested npm delegation", "npm run second -- --check"],
  ["pm-review Node wrapper", "node scripts/changelog.ts --check"],
  ["pm-slack and pm-gantt-chart Node wrapper", "node scripts/pm-changelog.ts --check"],
  ["pm-github delegated Node wrapper", "npm run github-generator -- --check"],
  ["pm-changelog self-hosted Node wrapper", "npm run project-generator -- --check"],
] as const) {
  test("Daily Release accepts " + label, t => {
    const result = validate(t, {
      "changelog:check": command, generator: "pm-changelog",
      second: "npm run generator --", "github-generator": "node scripts/generate-changelog.ts --include-empty",
      "project-generator": "node scripts/project-changelog.ts --include-empty",
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });
}

test("Daily Release accepts the self-hosted pm-changelog CLI", t => {
  const result = validate(t, { "changelog:check": "node ./dist/cli.js --check" }, "changelog:check", false, "pm-changelog");
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("Daily Release refuses a missing or unconfigured check hook", t => {
  for (const [scripts, hook] of [[undefined, "missing"], [{ missing: false }, "missing"], [{}, null]] as const) {
    const result = validate(t, scripts, hook);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.ok(result.stderr.includes(`changelog-check-script hook ${JSON.stringify(hook ?? "")}`));
    assert.match(result.stderr, /Missing changelog hook/);
  }
});

test("Daily Release documents the single-command check contract in both guides", () => {
  for (const path of ["README.md", "docs/reusable-release.md"]) {
    const source = readFileSync(path, "utf8").replace(/\s+/g, " ");
    assert.match(source, /changelog-check-script` must resolve to (?:a single|one) direct `pm-changelog`/);
    assert.match(source, /forwards argv.*?refuses compound lists.*?pipelines, subshells, and trailing commands/);
  }
});
