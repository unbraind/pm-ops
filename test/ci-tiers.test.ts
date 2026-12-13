/** Assert the intentional hosted PR / local deep workflow contract. */
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { runBashFixture } from "./bash-fixture.ts";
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
      jobs: Record<string, { steps: { name?: string; run?: string; if?: string; shell?: string }[] }>;
    };
    const step = jobs[job].steps.find((candidate) => candidate.name === name);
    assert.ok(step);
    assert.equal(step.if, condition);
    assert.equal(step.run, `${manager} run release:check`);
    assert.equal(step.shell, 'node .github/scripts/ci-release-gate.ts "{0}"');

    const root = mkdtempSync(join(tmpdir(), "ci-release-gate-test-"));
    try {
      const runner = join(root, "runner temp");
      const sentinel = join(runner, "unrelated");
      const inherited = join(root, "inherited");
      for (const directory of [sentinel, inherited, join(root, ".github", "scripts")]) mkdirSync(directory, { recursive: true });
      const stepScript = join(runner, "step script");
      writeFileSync(stepScript, step.run + "\n");
      writeFileSync(join(sentinel, "keep"), "runner sentinel");
      writeFileSync(join(inherited, "keep"), "inherited sentinel");
      copyFileSync(".github/scripts/ci-release-gate.ts", join(root, ".github", "scripts", "ci-release-gate.ts"));
      copyFileSync("subprocess.ts", join(root, "subprocess.ts"));
      writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module", scripts: { "release:check": "node gate.mjs" } }));
      writeFileSync(join(root, "gate.mjs"), `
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
        const result = runBashFixture(step.shell.replace("{0}", "$STEP_SCRIPT"), {
          cwd: root, encoding: "utf8", timeout: testTime(30_000),
          env: {
            PATH: process.env.PATH, NODE_OPTIONS: process.env.NODE_OPTIONS,
            RUNNER_TEMP: runner, STEP_SCRIPT: stepScript, GATE_STATUS: String(status),
            TMPDIR: inherited, TMP: inherited, TEMP: inherited,
            NPM_CONFIG_USERCONFIG: devNull, NPM_CONFIG_CACHE: inherited, npm_config_cache: inherited,
            NpM_CoNfIg_CaChE: inherited, BUN_INSTALL_CACHE_DIR: inherited,
          },
        }, ["-e"]);
        assert.ifError(result.error);
        assert.equal(result.status, status, result.stderr);
        const paths = JSON.parse(readFileSync(join(root, "paths.json"), "utf8")) as (string | null)[];
        const [scratch] = paths;
        assert.ok(scratch);
        assert.equal(dirname(scratch), runner);
        assert.notEqual(scratch, previousScratch);
        previousScratch = scratch;
        assert.deepEqual(paths, [scratch, scratch, scratch, join(scratch, "npm-cache"), join(scratch, "npm-cache"), join(scratch, "bun-cache"), null]);
        assert.equal(existsSync(scratch), false, "gate scratch must be reclaimed before returning to the job");
        assert.deepEqual(readdirSync(runner).sort(), ["step script", "unrelated"]);
        assert.deepEqual(readdirSync(inherited), ["keep"]);
        assert.equal(readFileSync(join(sentinel, "keep"), "utf8"), "runner sentinel");
        assert.equal(readFileSync(join(inherited, "keep"), "utf8"), "inherited sentinel");
        assert.equal(readFileSync(join(root, "coverage", "lcov.info"), "utf8"), `coverage ${status}`);
        assert.equal(readFileSync(join(root, "dist", "index.js"), "utf8"), `build ${status}`);

        const summaries = result.stdout.split("\n").filter((line) => line.startsWith("CI release gate storage "));
        assert.equal(summaries.length, 1);
        const summary = /^CI release gate storage (npm|bun) scratch_bytes=(\d{1,20}) scratch_inodes=(\d{1,20}) free_before_bytes=(\d{1,20}) free_before_inodes=(\d{1,20}) free_after_bytes=(\d{1,20}) free_after_inodes=(\d{1,20})$/.exec(summaries[0]);
        assert.ok(summary, summaries[0]);
        assert.equal(summary[1], manager);
        assert.ok(Number(summary[2]) >= 8192, "scratch usage includes the fixture allocations");
        assert.ok(Number(summary[3]) >= 6, "scratch usage includes the fixture inodes");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

for (const [name, invalidProject, status] of [
  ["valid locks", undefined, 0],
  ["invalid root lock", ".", 1],
  ["invalid private runtime lock", ".github/release-runtime", 1],
] as const) {
  test(`release-lock reclaims copied projects and reports storage with ${name}`, { skip: process.platform !== "linux" }, (t) => {
    const ci = parse(readFileSync(".github/workflows/ci.yml", "utf8")) as {
      jobs: Record<string, { steps: { name?: string; run?: string; shell?: string }[] }>;
    };
    const step = ci.jobs["release-lock"].steps.find((candidate) => candidate.name === "Install committed locks exactly as release tools do");
    assert.ok(step?.run);
    assert.equal(step.shell, 'node .github/scripts/ci-release-gate.ts release-lock "{0}"');

    const root = mkdtempSync(join(tmpdir(), "ci-release-lock-test-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const runner = join(root, "runner temp");
    const inherited = join(root, "inherited");
    const cache = join(root, "inherited cache");
    const stepScript = join(runner, "step script");
    for (const directory of [runner, inherited, cache]) {
      mkdirSync(directory);
      writeFileSync(join(directory, "keep"), "sentinel");
    }
    mkdirSync(join(root, ".github", "scripts"), { recursive: true });
    copyFileSync(".github/scripts/ci-release-gate.ts", join(root, ".github", "scripts", "ci-release-gate.ts"));
    copyFileSync("subprocess.ts", join(root, "subprocess.ts"));
    writeFileSync(stepScript, step.run);

    const locks = new Map<string, string>();
    for (const [directory, packageName] of [[".", "root-lock-fixture"], [".github/release-runtime", "runtime-lock-fixture"]]) {
      const project = join(root, directory);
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

    const result = runBashFixture(step.shell.replace("{0}", "$STEP_SCRIPT"), {
      cwd: root, encoding: "utf8", timeout: testTime(30_000),
      env: {
        PATH: process.env.PATH, NODE_OPTIONS: process.env.NODE_OPTIONS, HOME: inherited,
        RUNNER_TEMP: runner, STEP_SCRIPT: stepScript,
        TMPDIR: inherited, TMP: inherited, TEMP: inherited,
        NPM_CONFIG_USERCONFIG: devNull, NPM_CONFIG_OFFLINE: "true",
        NPM_CONFIG_CACHE: cache, npm_config_cache: cache, NpM_CoNfIg_CaChE: cache,
      },
    }, ["-e"]);
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    if (invalidProject) assert.match(result.stderr, /EUSAGE/);
    assert.deepEqual(readdirSync(runner).sort(), ["keep", "step script"], "release-lock scratch must be reclaimed before returning to the job");
    assert.deepEqual(readdirSync(inherited), ["keep"]);
    assert.deepEqual(readdirSync(cache), ["keep"]);
    for (const directory of [runner, inherited, cache]) assert.equal(readFileSync(join(directory, "keep"), "utf8"), "sentinel");
    for (const [path, lock] of locks) assert.equal(readFileSync(path, "utf8"), lock);
    const summaries = result.stdout.split("\n").filter((line) => line.startsWith("CI release gate storage "));
    assert.equal(summaries.length, 1);
    assert.match(summaries[0], /^CI release gate storage release-lock scratch_bytes=[1-9]\d{0,19} scratch_inodes=[1-9]\d{0,19} free_before_bytes=\d{1,20} free_before_inodes=\d{1,20} free_after_bytes=\d{1,20} free_after_inodes=\d{1,20}$/);
  });
}
