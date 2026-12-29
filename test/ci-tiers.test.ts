/** Assert the intentional hosted PR / local deep workflow contract. */
import { assertLateScratchReclaimed, assertScratchGateResult, scratchFaultEnv, scratchFaultPreload, setupScratchGate } from "./support/release-scratch.ts";
import { scratchRemovalOptions } from "./support/scratch.ts";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { runInNewContext } from "node:vm";
import { runBashFixture } from "./bash-fixture.ts";
import { testTime } from "./support/time.ts";

const actionDirectory = ".github/actions/release-gate";
const localAction = `./${actionDirectory}`;
const action = parse(readFileSync(join(actionDirectory, "action.yml"), "utf8")) as {
  inputs: Record<string, { required?: boolean; default?: string }>;
  runs: { using: string; steps: { shell: string; "working-directory": string; env: Record<string, string>; run: string }[] };
};

/** Step metadata needed to exercise a workflow action and its setup order. */
interface WorkflowStep {
  /** Step name used to select the actual workflow call. */
  name?: string;
  /** GitHub action reference. */
  uses?: string;
  /** Execution guard on a matrix leg. */
  if?: string;
  /** Composite-action inputs passed by the workflow. */
  with?: Record<string, string>;
}

/** Confirm each caller sets up Node before running the native TypeScript launcher. */
function assertActionSetup(steps: WorkflowStep[], gate: WorkflowStep): void {
  const setup = steps.findIndex(step => step.uses?.startsWith("actions/setup-node@"));
  assert.ok(setup >= 0 && setup < steps.indexOf(gate), "setup-node must precede the release gate");
  const setupCondition = steps[setup].if;
  if (setupCondition) assert.equal(setupCondition, gate.if, "conditional setup-node must run whenever the gate runs");
  assert.equal(gate.uses, localAction);
}

/** Execute the actual composite step with its script installed outside the caller checkout. */
function runReleaseStep(inputs: Record<string, string>, root: string, runner: string, actionPath: string, env: NodeJS.ProcessEnv) {
  assert.equal(action.runs.using, "composite");
  assert.equal(action.runs.steps.length, 1);
  const [step] = action.runs.steps;
  assert.equal(step.shell, "bash");
  assert.equal(step["working-directory"], "${{ github.workspace }}");
  const inputEnv = Object.fromEntries(Object.entries(step.env).map(([key, expression]) => {
    const binding = /^\$\{\{ inputs\.(\w+) \}\}$/.exec(expression);
    assert.ok(binding, expression);
    const [, name] = binding;
    assert.ok(Object.hasOwn(action.inputs, name), name);
    return [key, inputs[name] ?? action.inputs[name].default ?? ""];
  }));
  return runBashFixture(step.run, {
    cwd: root, encoding: "utf8", timeout: testTime(30_000),
    env: {
      PATH: process.env.PATH, NODE_OPTIONS: process.env.NODE_OPTIONS,
      RUNNER_TEMP: runner, GITHUB_ACTION_PATH: actionPath, NPM_CONFIG_USERCONFIG: devNull,
      PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1", ...inputEnv, ...env,
    },
  }, ["-e", "-o", "pipefail"]);
}

/** Install the dependency-free runner into a path like a downloaded remote action. */
function installAction(root: string): string {
  const actionRoot = join(root, "downloaded action");
  const actionPath = join(actionRoot, actionDirectory);
  mkdirSync(actionPath, { recursive: true });
  copyFileSync(join(actionDirectory, "ci-release-gate.ts"), join(actionPath, "ci-release-gate.ts"));
  copyFileSync("scratch-cleanup.ts", join(actionRoot, "scratch-cleanup.ts"));
  return actionPath;
}

test("required jobs remain hosted and exhaustive jobs use a four-leg local matrix", () => {
  const ci = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
  const deep = parse(readFileSync(".github/workflows/ci-deep.yml", "utf8"));
  assert.equal(ci.on.push, undefined);
  assert.deepEqual(ci.jobs.test.strategy.matrix["node-version"], [22, 26]);
  assert.equal(ci.jobs.test["runs-on"], "ubuntu-latest");
  assert.equal(ci.jobs.test.if, "${{ !cancelled() }}", "reports a failed release-lock, but ends with an outdated run");
  const coverage = parse(readFileSync(".github/workflows/release-coverage.yml", "utf8"));
  for (const [name, job] of Object.entries(ci.jobs) as [string, { uses?: string; with?: Record<string, unknown>; "timeout-minutes"?: number }][]) {
    const timeout = job.uses === "./.github/workflows/release-coverage.yml" ? job.with?.["timeout-minutes"] : job["timeout-minutes"];
    assert.ok(typeof timeout === "number" && timeout > 0 && timeout <= 30, name);
  }
  assert.equal(coverage.on.workflow_call.inputs["timeout-minutes"].default, 90);
  assert.equal(coverage.on.workflow_call.inputs["timeout-minutes"].type, "number");
  assert.equal(coverage.jobs.coverage["timeout-minutes"], "${{ inputs.timeout-minutes }}");
  for (const name of ["coverage_fixture_shard", "coverage_fixture_report"]) assert.equal(ci.jobs[name].with["timeout-minutes"], 3);
  assert.equal(ci.jobs["windows-consumers"]["runs-on"], "windows-2025");
  assert.equal(ci.jobs["release-lock"]["runs-on"], "ubuntu-latest");
  assert.match(deep.jobs.deep["runs-on"], /PM_LOCAL_DEEP.*self-hosted.*pm-local.*ubuntu-latest/);
  assert.equal(deep.jobs.deep["timeout-minutes"], 120);
  assert.deepEqual(deep.jobs.deep.strategy.matrix, { "node-version": [22, 26], "package-manager": ["npm", "bun"] });
  const gates = (deep.jobs.deep.steps as WorkflowStep[]).filter(step => step.uses === localAction);
  assert.deepEqual(gates.map(step => [step.with?.command, step.if]), [
    ["npm run release:check", "matrix.package-manager == 'npm'"],
    ["bun run release:check", "matrix.package-manager == 'bun'"],
  ]);
  // Bun starts the same Node as npm, so only the npm legs run the long random series.
  assert.equal(deep.jobs.deep.env.PM_TEST_DEPTH, "${{ matrix.package-manager == 'bun' && 'quick' || 'full' }}");
  assert.equal(deep.jobs.deep.env.PM_TEST_TIME_SCALE, 3);
  assert.ok(Number.isInteger(testTime(1.1)));
});

/** One CI Deep workflow run competing for the concurrency group. */
interface DeepRun {
  /** Trigger that started the run. */
  event: "push" | "schedule" | "workflow_dispatch";
  /** Commit the run validates. */
  sha: string;
}

/** Render a workflow expression for one trigger the way GitHub evaluates it. */
function deepExpression(value: unknown, run: DeepRun): string {
  const context = { github: { event_name: run.event, ref: "refs/heads/main", sha: run.sha } };
  return String(value).replace(/\$\{\{ (.*?) \}\}/g, (_match, expression: string) => String(runInNewContext(expression, context)));
}

/** Apply GitHub's documented rule: one running and one pending run per group, and a newer pending run replaces an older one. */
function admitDeepRun(group: { running?: DeepRun; pending?: DeepRun }, incoming: DeepRun, cancel: (event: DeepRun["event"]) => boolean): "running" | "pending" | "replaced" | "cancelled" {
  if (!group.running) {
    group.running = incoming;
    return "running";
  }
  if (cancel(incoming.event)) {
    group.running = incoming;
    group.pending = undefined;
    return "cancelled";
  }
  const outcome = group.pending ? "replaced" : "pending";
  group.pending = incoming;
  return outcome;
}

test("a same-SHA scheduled wake waits behind an admitted Deep matrix instead of cancelling it", () => {
  const deep = parse(readFileSync(".github/workflows/ci-deep.yml", "utf8")) as {
    on: Record<string, unknown>; concurrency: { group: string; "cancel-in-progress": boolean | string };
    jobs: { deep: { strategy: { matrix: Record<string, string[]> } } };
  };
  const events: DeepRun["event"][] = ["push", "schedule", "workflow_dispatch"];
  assert.deepEqual(Object.keys(deep.on).sort(), [...events].sort(), "all three triggers stay");
  // Every trigger shares one group: a scheduled wake can neither cancel nor run beside the push matrix at the same SHA.
  assert.equal(new Set(events.map(event => deepExpression(deep.concurrency.group, { event, sha: "a".repeat(40) }))).size, 1);
  const cancel = (event: DeepRun["event"]) => deepExpression(deep.concurrency["cancel-in-progress"], { event, sha: "a".repeat(40) }) === "true";
  const lanes = deep.jobs.deep.strategy.matrix["node-version"].length * deep.jobs.deep.strategy.matrix["package-manager"].length;
  assert.equal(lanes, 4, "the four compatibility lanes stay");

  const sha = "b".repeat(40);
  const group: { running?: DeepRun; pending?: DeepRun } = {};
  assert.equal(admitDeepRun(group, { event: "push", sha }, cancel), "running");
  assert.equal(admitDeepRun(group, { event: "schedule", sha }, cancel), "pending", "a scheduled wake for the admitted SHA must wait");
  assert.equal(group.running?.event, "push", "the admitted matrix keeps its lanes");
  assert.equal(admitDeepRun(group, { event: "schedule", sha }, cancel), "replaced", "a second wake replaces the pending one");
  assert.equal(group.pending?.event, "schedule");
  assert.equal(admitDeepRun(group, { event: "push", sha: "c".repeat(40) }, cancel), "cancelled", "a newer commit still supersedes the waiting wake");
  assert.equal(group.pending, undefined, "no backlog survives the superseding push");
});

test("a newer push SHA and a manual Deep run keep superseding the running matrix", () => {
  const { concurrency } = parse(readFileSync(".github/workflows/ci-deep.yml", "utf8")) as {
    concurrency: { group: string; "cancel-in-progress": boolean | string };
  };
  const cancel = (event: DeepRun["event"]) => deepExpression(concurrency["cancel-in-progress"], { event, sha: "a".repeat(40) }) === "true";
  const group: { running?: DeepRun; pending?: DeepRun } = {};
  assert.equal(admitDeepRun(group, { event: "push", sha: "a".repeat(40) }, cancel), "running");
  assert.equal(admitDeepRun(group, { event: "push", sha: "c".repeat(40) }, cancel), "cancelled", "a newer commit supersedes the older matrix");
  assert.equal(admitDeepRun(group, { event: "workflow_dispatch", sha: "c".repeat(40) }, cancel), "cancelled", "an operator request is explicit");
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

test("standalone release gates still enforce all four coverage thresholds", () => {
  const { coverageGate, scripts } = JSON.parse(readFileSync("package.json", "utf8")) as {
    coverageGate: { thresholds: Record<string, number> };
    scripts: Record<string, string>;
  };
  assert.deepEqual(coverageGate.thresholds, { statements: 100, lines: 100, branches: 100, functions: 100 });
  assert.match(scripts["release:check"], /(?:^| && )npm run coverage(?: && |$)/);
});

for (const [workflow, job, name, manager, condition] of [
  ["ci.yml", "test", "Quick npm release gate", "npm", "steps.changes.outputs.code == 'true' && matrix.node-version == 26"],
  ["ci-deep.yml", "deep", "Full npm release gate", "npm", "matrix.package-manager == 'npm'"],
  ["ci-deep.yml", "deep", "Full Bun release gate", "bun", "matrix.package-manager == 'bun'"],
] as const) {
  test(`${name} owns and reclaims scratch on success and failure`, { skip: process.platform !== "linux" }, () => {
    const { jobs } = parse(readFileSync(join(".github/workflows", workflow), "utf8")) as {
      jobs: Record<string, { steps: WorkflowStep[] }>;
    };
    const steps = jobs[job].steps;
    const step = steps.find((candidate) => candidate.name === name);
    assert.ok(step?.with);
    assertActionSetup(steps, step);
    assert.equal(step.if, condition);
    assert.deepEqual(step.with, { command: `${manager} run release:check` });

    const root = mkdtempSync(join(tmpdir(), "ci-release-gate-test-"));
    try {
      const runner = join(root, "runner temp");
      const sentinel = join(runner, "unrelated");
      const inherited = join(root, "inherited");
      const checkout = join(root, "caller checkout");
      for (const directory of [sentinel, inherited, checkout]) mkdirSync(directory, { recursive: true });
      const actionPath = installAction(root);
      writeFileSync(join(sentinel, "keep"), "runner sentinel");
      writeFileSync(join(inherited, "keep"), "inherited sentinel");
      writeFileSync(join(checkout, "package.json"), JSON.stringify({ type: "module", scripts: { "release:check": "node gate.mjs" } }));
      writeFileSync(join(checkout, "gate.mjs"), `
        import { mkdirSync, writeFileSync } from "node:fs";
        import { join } from "node:path";
        const keys = ["TMPDIR", "TMP", "TEMP", "npm_config_cache", "NPM_CONFIG_CACHE", "BUN_INSTALL_CACHE_DIR", "NpM_CoNfIg_CaChE"];
        const paths = keys.map(key => process.env[key]);
        writeFileSync("paths.json", JSON.stringify(paths));
        for (const [key, path] of keys.map((key, index) => [key, paths[index]])) {
          if (!path) continue;
          mkdirSync(path, { recursive: true });
          writeFileSync(join(path, key), Buffer.alloc(8192, 1));
        }
        mkdirSync("coverage", { recursive: true });
        mkdirSync("dist", { recursive: true });
        writeFileSync("coverage/lcov.info", "coverage " + process.env.GATE_STATUS);
        writeFileSync("dist/index.js", "build " + process.env.GATE_STATUS);
        process.exit(Number(process.env.GATE_STATUS));
      `);

      let previousScratch: string | undefined;
      for (const status of [0, 42]) {
        const result = runReleaseStep(step.with, checkout, runner, actionPath, {
          GATE_STATUS: String(status), TMPDIR: inherited, TMP: inherited, TEMP: inherited,
          NPM_CONFIG_CACHE: inherited, npm_config_cache: inherited,
          NpM_CoNfIg_CaChE: inherited, BUN_INSTALL_CACHE_DIR: inherited,
        });
        assert.ifError(result.error);
        assert.equal(result.status, status, result.stderr);
        const paths = JSON.parse(readFileSync(join(checkout, "paths.json"), "utf8")) as (string | null)[];
        const [scratch] = paths;
        assert.ok(scratch);
        assert.equal(dirname(scratch), runner);
        assert.notEqual(scratch, previousScratch);
        previousScratch = scratch;
        assert.deepEqual(paths, [scratch, scratch, scratch, join(scratch, "npm-cache"), join(scratch, "npm-cache"), join(scratch, "bun-cache"), null]);
        assert.equal(existsSync(scratch), false, "gate scratch must be reclaimed before returning to the job");
        assert.deepEqual(readdirSync(runner), ["unrelated"]);
        assert.deepEqual(readdirSync(inherited), ["keep"]);
        assert.equal(readFileSync(join(sentinel, "keep"), "utf8"), "runner sentinel");
        assert.equal(readFileSync(join(inherited, "keep"), "utf8"), "inherited sentinel");
        assert.equal(readFileSync(join(checkout, "coverage", "lcov.info"), "utf8"), `coverage ${status}`);
        assert.equal(readFileSync(join(checkout, "dist", "index.js"), "utf8"), `build ${status}`);

        const summaries = result.stdout.split("\n").filter((line) => line.startsWith("CI release gate storage "));
        assert.equal(summaries.length, 1);
        const summary = /^CI release gate storage (npm|bun) scratch_bytes=(\d{1,20}) scratch_inodes=(\d{1,20}) free_before_bytes=(\d{1,20}) free_before_inodes=(\d{1,20}) free_after_bytes=(\d{1,20}) free_after_inodes=(\d{1,20})$/.exec(summaries[0]);
        assert.ok(summary, summaries[0]);
        assert.equal(summary[1], manager);
        assert.ok(Number(summary[2]) >= 8192, "scratch usage includes the fixture allocations");
        assert.ok(Number(summary[3]) >= 6, "scratch usage includes the fixture inodes");
      }
    } finally {
      rmSync(root, scratchRemovalOptions);
    }
  });
}

test("the standalone action accepts split package scripts and refuses invalid modes and commands", { skip: process.platform !== "linux" }, (t) => {
  assert.equal(action.inputs.command.required, true);
  assert.equal(action.inputs.mode.default, "release");
  const root = mkdtempSync(join(tmpdir(), "ci-release-gate-inputs-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const actionPath = installAction(root);
  const runner = join(root, "runner temp");
  mkdirSync(runner);
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: {
    "release:check:before-coverage": "printf before > before.txt",
    "release:check:after-coverage": "printf after > after.txt",
  } }));
  for (const phase of ["before", "after"]) {
    const result = runReleaseStep({ command: `npm run release:check:${phase}-coverage` }, root, runner, actionPath, {});
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(root, `${phase}.txt`), "utf8"), phase);
  }
  for (const [inputs, diagnostic] of [
    [{ command: "npm run release:check:after-coverage", mode: "typo" }, /Expected release mode/],
    [{ command: "npm run release:check:after-coverage; touch unexpected" }, /Expected npm or bun/],
  ] as const) {
    const result = runReleaseStep(inputs, root, runner, actionPath, {});
    assert.equal(result.status, 1);
    assert.match(result.stderr, diagnostic);
    assert.doesNotMatch(result.stdout, /CI release gate storage/);
    assert.equal(existsSync(join(root, "unexpected")), false);
  }
  assert.deepEqual(readdirSync(runner), []);
});

for (const [name, invalidProject, status] of [
  ["valid locks", undefined, 0],
  ["invalid root lock", ".", 1],
  ["invalid private runtime lock", ".github/release-runtime", 1],
] as const) {
  test(`release-lock reclaims copied projects and reports storage with ${name}`, { skip: process.platform !== "linux" }, (t) => {
    const ci = parse(readFileSync(".github/workflows/ci.yml", "utf8")) as {
      jobs: Record<string, { steps: WorkflowStep[] }>;
    };
    const steps = ci.jobs["release-lock"].steps;
    const step = steps.find((candidate) => candidate.name === "Install committed locks exactly as release tools do");
    assert.ok(step?.with?.command);
    assertActionSetup(steps, step);
    assert.equal(step.with.mode, "release-lock");

    const root = mkdtempSync(join(tmpdir(), "ci-release-lock-test-"));
    t.after(() => rmSync(root, scratchRemovalOptions));
    const runner = join(root, "runner temp");
    const inherited = join(root, "inherited");
    const cache = join(root, "inherited cache");
    for (const directory of [runner, inherited, cache]) {
      mkdirSync(directory);
      writeFileSync(join(directory, "keep"), "sentinel");
    }
    const actionPath = installAction(root);
    const checkout = join(root, "caller checkout");

    const locks = new Map<string, string>();
    for (const [directory, packageName] of [[".", "root-lock-fixture"], [".github/release-runtime", "runtime-lock-fixture"]]) {
      const project = join(checkout, directory);
      const manifest = { name: packageName, version: "1.0.0" };
      mkdirSync(project, { recursive: true });
      writeFileSync(join(project, "package.json"), JSON.stringify(manifest));
      const lock = directory === invalidProject
        ? "{ invalid-lock"
        : JSON.stringify({ ...manifest, lockfileVersion: 3, packages: { "": manifest } });
      const lockPath = join(project, "package-lock.json");
      writeFileSync(lockPath, lock);
      locks.set(lockPath, lock);
    }

    const result = runReleaseStep(step.with, checkout, runner, actionPath, {
      HOME: inherited, TMPDIR: inherited, TMP: inherited, TEMP: inherited, NPM_CONFIG_OFFLINE: "true",
      NPM_CONFIG_CACHE: cache, npm_config_cache: cache, NpM_CoNfIg_CaChE: cache,
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    if (invalidProject) assert.match(result.stderr, /EUSAGE/);
    assert.deepEqual(readdirSync(runner), ["keep"], "release-lock scratch must be reclaimed before returning to the job");
    assert.deepEqual(readdirSync(inherited), ["keep"]);
    assert.deepEqual(readdirSync(cache), ["keep"]);
    for (const directory of [runner, inherited, cache]) assert.equal(readFileSync(join(directory, "keep"), "utf8"), "sentinel");
    for (const [path, lock] of locks) assert.equal(readFileSync(path, "utf8"), lock);
    const summaries = result.stdout.split("\n").filter((line) => line.startsWith("CI release gate storage "));
    assert.equal(summaries.length, 1);
    assert.match(summaries[0], /^CI release gate storage release-lock scratch_bytes=[1-9]\d{0,19} scratch_inodes=[1-9]\d{0,19} free_before_bytes=\d{1,20} free_before_inodes=\d{1,20} free_after_bytes=\d{1,20} free_after_inodes=\d{1,20}$/);
  });
}

test("the CI wrapper rewalks after detached writes and preserves a failed script status", { skip: process.platform !== "linux" }, (t) => {
  const root = mkdtempSync(join(tmpdir(), "ci-scratch-race-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const actionPath = installAction(root);
  const runner = setupScratchGate(root, "original CI script diagnostic");
  for (const [inputs, mode, status, expected, attempts] of [
    [{ command: "npm run proof", mode: "release" }, "late", 0, 0, 2],
    [{ command: "bun run proof", mode: "release" }, "late", 42, 42, 2],
    [{ command: "node gate.mjs", mode: "release-lock" }, "late", 0, 0, 2],
    [{ command: "npm run proof", mode: "release" }, "ENOTEMPTY", 42, 42, 4],
    [{ command: "npm run proof", mode: "release" }, "EACCES", 0, 1, 1],
  ] as const) {
    const result = runReleaseStep(inputs, root, runner, actionPath, {
      ...scratchFaultEnv("pm-ci-release-", mode, root),
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${scratchFaultPreload}`.trim(),
      GATE_STATUS: String(status),
    });
    assertScratchGateResult(result, expected, attempts);
    assert.equal(result.stdout.match(/CI release gate storage/g)?.length, 1);
    if (status) assert.match(result.stderr, /original CI script diagnostic[\s\S]*owned scratch removal attempt/);
    if (mode === "late") assertLateScratchReclaimed(result.stderr, runner); else assert.match(result.stderr, /Could not reclaim CI release gate scratch/);
    assert.equal(readFileSync(join(runner, "peer"), "utf8"), "unrelated");
  }
});
