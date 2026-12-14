/**
 * Coverage-gate contracts: controlled process/report failures plus a real c8
 * fixture proving that newly authored, unimported modules cannot disappear from
 * the measured denominator. Fixture reports never represent release coverage.
 */
import { scratchRemovalOptions, waitForScratchChildren } from "./support/scratch.ts";
import assert from "node:assert/strict";
import { spawn, type SpawnSyncReturns } from "node:child_process";
import { spawnSync } from "../subprocess.ts";
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import test, { after, before } from "node:test";

import { runCoverageGate } from "../scripts/coverage-gate.ts";
import { QUALITY_PROVIDER_ID, qualityMeasurementProvider } from "../assurance.ts";

let root: string;

before(() => {
  root = mkdtempSync(join(tmpdir(), "pm-ops-coverage-gate-"));
});

after(() => {
  rmSync(root, scratchRemovalOptions);
});

/** Exit sentinel used to assert fail-closed paths without terminating the suite. */
class GateExit extends Error {
  /** Process status the gate requested. */
  readonly code: number;

  /** Preserve the requested exit status for assertions. */
  constructor(code: number) {
    super(`coverage gate exited ${code}`);
    this.code = code;
  }
}

/** Construct one isolated package fixture with the requested coverage configuration. */
function fixture(name: string, coverageGate: Record<string, unknown> | null = {
  sources: ["src"],
  tests: ["test/*.test.ts"],
  thresholds: { statements: 100, lines: 100, branches: 100, functions: 100 },
  ignore: [],
}): string {
  const directory = join(root, name);
  mkdirSync(join(directory, "src", "nested"), { recursive: true });
  writeFileSync(
    join(directory, "src", "index.ts"),
    "export const value = 1;\n",
  );
  writeFileSync(
    join(directory, "src", "nested", "worker.ts"),
    "export const worker = 2;\n",
  );
  writeFileSync(
    join(directory, "src", "types.d.ts"),
    "export interface Value {}\n",
  );
  writeFileSync(
    join(directory, "package.json"),
    `${JSON.stringify(coverageGate === null ? {} : { coverageGate })}\n`,
  );
  return directory;
}

/** Build a deterministic spawn result matching Node's synchronous child contract. */
function spawnResult(
  overrides: Partial<SpawnSyncReturns<string>> = {},
): SpawnSyncReturns<string> {
  return {
    pid: 1,
    output: [null, "", ""],
    stdout: "",
    stderr: "",
    status: 0,
    signal: null,
    ...overrides,
  };
}

/** Turn the gate's process boundary into a catchable exception. */
function exit(code: number): never {
  throw new GateExit(code);
}

/** Read every c8 include argument in order, without consulting coverage reports. */
function includedSources(args: readonly string[]): string[] {
  return args.flatMap((arg, index) => arg === "--include" ? [args[index + 1]] : []);
}

/**
 * Independently discover every authored TypeScript source under a package
 * root, including hidden files and files inside hidden directories.
 *
 * Node's built-in glob skips dot entries during `**` traversal and offers no
 * opt-out, while the gate's collector reads directories directly and keeps
 * hidden `.ts` sources; the inventory therefore walks the tree with
 * `readdirSync` instead of globbing — still a separate implementation that
 * neither reads `coverageGate.sources` nor reuses the gate's collector —
 * pruning the same documented non-source directories and declaration files
 * so the two lists stay comparable.
 */
function independentInventory(packageRoot: string): string[] {
  const skipDirs = new Set([
    "node_modules", "dist", "dist-test", "coverage", "test", "tests",
    "public", ".agents", ".git", ".github",
  ]);
  const found: string[] = [];
  const walk = (target: string): void => {
    for (const entry of readdirSync(target, { withFileTypes: true })) {
      const path = join(target, entry.name);
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name)) walk(path);
      } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
        found.push(relative(packageRoot, path).split(sep).join("/"));
      }
    }
  };
  walk(packageRoot);
  return [...new Set(found)].sort();
}

/** Write an lcov source-file list for the fixture package. */
function writeLcov(directory: string, files: readonly string[], args?: readonly string[]): void {
  const reportDirectory = args === undefined
    ? join(directory, "coverage")
    : args[args.indexOf("--reports-dir") + 1];
  mkdirSync(reportDirectory, { recursive: true });
  writeFileSync(
    join(reportDirectory, "lcov.info"),
    `${files.map((file) => `SF:${file}\nend_of_record`).join("\n")}\n`,
  );
}

/** Assert that one failing fixture appended exactly its expected diagnostic. */
function assertSingleDiagnostic(messages: readonly string[], before: number, expected: RegExp): void {
  assert.strictEqual(messages.length, before + 1);
  assert.match(messages[before], expected);
}

test("coverage gate accepts a complete report and forwards all four exact thresholds", () => {
  const directory = fixture("complete");
  const calls: Array<{ command: string; args: readonly string[] }> = [];
  const spawn = ((command: string, args: readonly string[]) => {
    calls.push({ command, args });
    writeLcov(directory, [
      "src/index.ts",
      resolve(directory, "src/nested/worker.ts"),
    ], args);
    return spawnResult();
  }) as unknown as typeof spawnSync;

  runCoverageGate({ repoRoot: directory, spawn, exit });
  assert.strictEqual(calls.length, 1);
  for (const flag of ["--statements", "--branches", "--functions", "--lines"]) {
    const index = calls[0].args.indexOf(flag);
    assert.notStrictEqual(index, -1);
    assert.strictEqual(calls[0].args[index + 1], "100");
  }
  assert.ok(calls[0].args.includes("--per-file"));
  assert.ok(calls[0].args.includes("--test-concurrency=2"));
  const reportDirectory = calls[0].args[calls[0].args.indexOf("--reports-dir") + 1];
  assert.strictEqual(dirname(reportDirectory), join(directory, "coverage"));
  assert.match(basename(reportDirectory), /^run-/);
  assert.strictEqual(
    calls[0].args[calls[0].args.indexOf("--temp-directory") + 1],
    join(reportDirectory, "tmp"),
    "nested c8 must not clean the parent run's inherited raw-counter directory",
  );
  assert.deepStrictEqual(
    calls[0].args.filter((arg) => arg === "--include").length,
    2,
  );
});

test("overlapping source roots produce one sorted include per source file", () => {
  const directory = fixture("overlapping-sources", {
    sources: ["src/nested", "src", "src/index.ts"],
    tests: [],
    thresholds: { statements: 100, lines: 100, branches: 100, functions: 100 },
  });
  const spawn = ((_command: string, args: readonly string[]) => {
    const included = includedSources(args);
    assert.deepStrictEqual(included, ["src/index.ts", "src/nested/worker.ts"]);
    writeLcov(directory, included, args);
    return spawnResult();
  }) as unknown as typeof spawnSync;
  runCoverageGate({ repoRoot: directory, spawn, exit });
});

test("real c8 discovers newly tested modules and rejects an unimported module by filename", async () => {
  const directory = fixture("real-c8", {
    sources: ["src", "src/nested"],
    tests: ["test/complete.test.ts"],
    thresholds: { statements: 100, lines: 100, branches: 100, functions: 100 },
  });
  const packageRoot = resolve(import.meta.dirname, "..");
  symlinkSync(join(packageRoot, "node_modules"), join(directory, "node_modules"), "junction");
  mkdirSync(join(directory, "test"));
  writeFileSync(join(directory, "src", "new-file.ts"), "export const added = 3;\n");
  writeFileSync(join(directory, "test", "complete.test.ts"), [
    'import assert from "node:assert/strict";',
    'import test from "node:test";',
    'import { value } from "../src/index.ts";',
    'import { worker } from "../src/nested/worker.ts";',
    'import { added } from "../src/new-file.ts";',
    'test("executes every module", () => assert.equal(value + worker + added, 6));',
    "",
  ].join("\n"));
  const script = resolve(packageRoot, "scripts/coverage-gate.ts");
  const env = { ...process.env };
  // This is a separate test run. Node otherwise treats its inherited test-worker
  // marker as recursive node:test invocation and silently refuses to run files.
  delete env.NODE_TEST_CONTEXT;
  const parentCounters = join(directory, "coverage", "tmp");
  mkdirSync(parentCounters, { recursive: true });
  const sentinel = join(parentCounters, "parent-owned.txt");
  writeFileSync(sentinel, "preserve parent counters");
  env.NODE_V8_COVERAGE = parentCounters;
  /** Execute a standalone real c8 gate with the same isolated consumer context. */
  function runFixture(): SpawnSyncReturns<string> {
    return spawnSync(process.execPath, [script, directory], {
      cwd: directory,
      encoding: "utf8",
      timeout: 120_000,
      env,
    });
  }
  const complete = runFixture();
  assert.strictEqual(complete.status, 0, `${complete.stdout}\n${complete.stderr}`);
  assert.match(complete.stdout, /3 source file\(s\) reported/);
  assert.strictEqual(readFileSync(sentinel, "utf8"), "preserve parent counters");

  const concurrent = await waitForScratchChildren([0, 1].map(() => new Promise<{
    status: number | null; stdout: string; stderr: string;
  }>((resolveResult, reject) => {
    const child = spawn(process.execPath, [script, directory], { cwd: directory, env, timeout: 120_000 });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (data: string) => { stdout += data; });
    child.stderr.setEncoding("utf8").on("data", (data: string) => { stderr += data; });
    child.once("error", reject);
    child.once("close", (status) => resolveResult({ status, stdout, stderr }));
  })));
  for (const result of concurrent) {
    assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /3 source file\(s\) reported/);
  }
  assert.deepStrictEqual(readdirSync(join(directory, "coverage")).sort(), ["lcov.info", "tmp"]);

  const measurementContext = {
    provider: QUALITY_PROVIDER_ID,
    key: "coverage-percent",
    parameters: { dimension: "lines" },
    trigger: "ci",
    pm_root: join(directory, ".agents", "pm"),
    repo_root: directory,
  };
  const passingMeasurement = await qualityMeasurementProvider.resolve(measurementContext);
  assert.strictEqual(passingMeasurement.value, 100);
  const testPath = join(directory, "test", "complete.test.ts");
  const passingTests = readFileSync(testPath, "utf8");
  writeFileSync(testPath, `${passingTests}\ntest("changed test fails", () => assert.fail("synthetic test failure"));\n`);
  const failedTests = runFixture();
  assert.strictEqual(failedTests.status, 1, `${failedTests.stdout}\n${failedTests.stderr}`);
  assert.match(failedTests.stdout, /synthetic test failure/);
  assert.throws(() => qualityMeasurementProvider.resolve(measurementContext), /coverage report not found/);
  assert.deepStrictEqual(readdirSync(join(directory, "coverage")).sort(), ["tmp"]);
  writeFileSync(testPath, passingTests);

  writeFileSync(join(directory, "src", "unimported.ts"), "export const omitted = 4;\n");
  const incomplete = runFixture();
  assert.strictEqual(incomplete.status, 1, `${incomplete.stdout}\n${incomplete.stderr}`);
  assert.match(`${incomplete.stdout}\n${incomplete.stderr}`, /unimported\.ts/);
  assert.match(incomplete.stderr, /does not meet threshold \(100%\) for src\/unimported\.ts/);
  assert.strictEqual(readFileSync(sentinel, "utf8"), "preserve parent counters");
  assert.deepStrictEqual(readdirSync(join(directory, "coverage")).sort(), ["tmp"]);
});

test("real c8 reports split process coverage within a constrained heap", () => {
  const directory = fixture("bounded-c8-merge", {
    sources: ["src"],
    tests: ["test/left.test.ts", "test/right.test.ts"],
    thresholds: { statements: 100, lines: 100, branches: 100, functions: 100 },
  });
  const testDirectory = join(directory, "test");
  mkdirSync(testDirectory);
  writeFileSync(join(directory, "src", "index.ts"),
    "export const choose = (left: boolean): number => left ? 1 : 2;\n");

  // Model the dependency counters that V8 emits before c8 applies the source
  // filter. Linking one report keeps the disk footprint independent of fanout.
  const ranges = Array.from({ length: 80_000 }, (_, offset) => ({
    startOffset: offset, endOffset: offset + 1, count: offset % 2,
  }));
  writeFileSync(join(directory, "unmeasured.json"), JSON.stringify({
    result: [{
      scriptId: "1",
      url: "node:coverage-fixture-unmeasured",
      functions: [{
        functionName: "unmeasured",
        isBlockCoverage: true,
        ranges: [{ startOffset: 0, endOffset: ranges.length, count: 1 }, ...ranges],
      }],
    }],
  }));
  writeFileSync(join(testDirectory, "left.test.ts"), [
    'import assert from "node:assert/strict";',
    'import { linkSync } from "node:fs";',
    'import { join } from "node:path";',
    'import { choose } from "../src/index.ts";',
    'assert.equal(choose(true), 1);',
    'const counters = process.env.NODE_V8_COVERAGE;',
    'assert.ok(counters);',
    'const report = new URL("../unmeasured.json", import.meta.url);',
    'for (let index = 0; index < 24; index++) {',
    '  linkSync(report, join(counters, "noise-" + index + ".json"));',
    '}',
    "",
  ].join("\n"));
  writeFileSync(join(testDirectory, "right.test.ts"), [
    'import assert from "node:assert/strict";',
    'import { choose } from "../src/index.ts";',
    'import { worker } from "../src/nested/worker.ts";',
    'assert.equal(choose(false) + worker, 4);',
    "",
  ].join("\n"));

  const c8 = resolve(import.meta.dirname, "../node_modules/c8/bin/c8.js");
  const spawnGate = ((_command: string, args: readonly string[], options: { env: NodeJS.ProcessEnv }) => {
    const env = { ...options.env };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, ["--max-old-space-size=64", c8, ...args.slice(1)], {
      cwd: directory, encoding: "utf8", timeout: 60_000, env,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, [result.stdout, result.stderr].join("\n"));
    return result;
  }) as typeof spawnSync;

  runCoverageGate({ repoRoot: directory, spawn: spawnGate, exit });
  const report = readFileSync(join(directory, "coverage", "lcov.info"), "utf8");
  assert.match(report, /^SF:.*index\.ts$/m);
  assert.match(report, /^SF:.*worker\.ts$/m);
});

test("coverage rewalks its own counters after a detached descendant flushes during removal", (context) => {
  const directory = fixture("late-counter", {
    sources: ["src"], tests: ["test/late.test.mjs"], ignore: [],
    thresholds: { statements: 100, lines: 100, branches: 100, functions: 100 },
  });
  symlinkSync(resolve(import.meta.dirname, "../node_modules"), join(directory, "node_modules"), "junction");
  mkdirSync(join(directory, "test"));
  const trigger = join(directory, "flush");
  const done = join(directory, "flushed");
  const writer = `
    const fs = require("node:fs"), v8 = require("node:v8");
    const poll = setInterval(() => {
      if (!fs.existsSync(process.argv[1])) return;
      clearInterval(poll);
      v8.takeCoverage();
      v8.stopCoverage();
      fs.writeFileSync(process.argv[2], "flushed");
    }, 5);
    setTimeout(() => process.exit(2), 15000).unref();
  `;
  writeFileSync(join(directory, "test", "late.test.mjs"), `
    import { spawn } from "node:child_process";
    import { value } from "../src/index.ts";
    import { worker } from "../src/nested/worker.ts";
    if (value + worker !== 3) throw new Error("fixture sources unavailable");
    spawn(process.execPath, ["-e", ${JSON.stringify(writer)}, ${JSON.stringify(trigger)}, ${JSON.stringify(done)}],
      { detached: true, stdio: "ignore" }).unref();
  `);
  const peer = join(directory, "coverage", "run-peer");
  mkdirSync(peer, { recursive: true });
  writeFileSync(join(peer, "counter"), "peer");
  let owned = "";
  const spawnGate = ((_command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
    owned = args[args.indexOf("--reports-dir") + 1];
    const env = { ...options.env };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, [join(directory, "node_modules/c8/bin/c8.js"), ...args.slice(1)], {
      cwd: directory, env, encoding: "utf8", timeout: 30_000,
    });
    assert.equal(result.status, 0, result.stderr);
    return result;
  }) as typeof spawnSync;
  let raced = false;
  const remove = fs.rmSync;
  context.mock.method(fs, "rmSync", (path: fs.PathLike, options?: fs.RmOptions) => {
    if (path === owned && !raced) {
      raced = true;
      const counters = join(owned, "tmp");
      assert.equal(existsSync(done), false, "direct c8 command already exited");
      // Stop at the last rmdir of the recursive walk, independent of Node's
      // JavaScript or native rmSync implementation.
      for (const file of readdirSync(counters)) unlinkSync(join(counters, file));
      writeFileSync(trigger, "");
      const timer = new Int32Array(new SharedArrayBuffer(4));
      const deadline = Date.now() + 10_000;
      while (!existsSync(done) && Date.now() < deadline) Atomics.wait(timer, 0, 0, 5);
      assert.ok(existsSync(done), "detached writer flushed");
      assert.ok(readdirSync(counters).some(file => file.endsWith(".json")), "real late V8 counters");
      try { fs.rmdirSync(counters); } catch (error) {
        assert.equal((error as NodeJS.ErrnoException).code, "ENOTEMPTY");
        throw error;
      }
    }
    return remove(path, options);
  });
  syncBuiltinESMExports();
  try {
    runCoverageGate({ repoRoot: directory, spawn: spawnGate, exit });
    assert.equal(raced, true);
    assert.equal(existsSync(owned), false);
    assert.equal(readFileSync(join(peer, "counter"), "utf8"), "peer");
    assert.ok(existsSync(join(directory, "coverage", "lcov.info")));
  } finally { context.mock.restoreAll(); syncBuiltinESMExports(); }
});

test("coverage reports persistent cleanup failure once and preserves the runner result", (context) => {
  const messages: string[] = [];
  context.mock.method(console, "error", (message: string) => messages.push(message));
  const delays: number[] = [];
  context.mock.method(Atomics, "wait", (_timer: Int32Array, _index: number, _value: number, delay: number) => {
    delays.push(delay);
    return "timed-out";
  });
  const remove = fs.rmSync;
  const launchFailure = new Error("original runner diagnostic");
  for (const [mode, code, attempts] of [["runner", "ENOTEMPTY", 4], ["success", "EACCES", 1], ["exception", undefined, 1]] as const) {
    const directory = fixture(`cleanup-${mode}`);
    const canonical = join(directory, "coverage", "lcov.info");
    const peer = join(directory, "coverage", "run-peer");
    mkdirSync(peer, { recursive: true });
    writeFileSync(join(peer, "counter"), "peer");
    let owned = "";
    let removals = 0;
    const removal = context.mock.method(fs, "rmSync", (path: fs.PathLike, options?: fs.RmOptions) => {
      if (path === owned) {
        removals++;
        throw Object.assign(new Error("synthetic scratch removal failure"), { code });
      }
      if (mode === "runner" && owned && path === canonical) throw new Error("synthetic report invalidation failure");
      return remove(path, options);
    });
    syncBuiltinESMExports();
    const spawnGate = ((_command: string, args: string[]) => {
      owned = args[args.indexOf("--reports-dir") + 1];
      if (mode === "exception") throw launchFailure;
      if (mode === "runner") {
        console.error("runner failed before cleanup");
        return spawnResult({ status: 23 });
      }
      writeLcov(directory, includedSources(args), args);
      return spawnResult();
    }) as typeof spawnSync;
    const start = messages.length;
    const firstDelay = delays.length;
    try {
      assert.throws(() => runCoverageGate({ repoRoot: directory, spawn: spawnGate, exit }), (error: unknown) =>
        mode === "exception" ? error === launchFailure : error instanceof GateExit && error.code === (mode === "runner" ? 23 : 1));
      assert.equal(removals, attempts);
      assert.deepEqual(delays.slice(firstDelay), mode === "runner" ? [100, 200, 300] : []);
      assert.equal(existsSync(canonical), false);
      assert.equal(readFileSync(join(peer, "counter"), "utf8"), "peer");
      assert.deepEqual(messages.slice(start), [
        ...(mode === "runner" ? ["runner failed before cleanup"] : []),
        "coverage-gate: could not remove this run's scratch directory: Error: synthetic scratch removal failure",
        ...(mode === "runner" ? ["coverage-gate: could not invalidate the failed report: Error: synthetic report invalidation failure"] : []),
      ]);
    } finally { removal.mock.restore(); syncBuiltinESMExports(); }
  }
});

test("coverage gate defaults to its package root and includes the independent package inventory", () => {
  const packageRoot = resolve(import.meta.dirname, "..");
  // The package denominator comes from a separate implementation that neither
  // reads coverageGate.sources nor reuses the gate's recursive collector. This
  // covers runtime code, release tooling, and shipped TypeScript templates,
  // while excluding tests, declarations, dependencies, generated output, and
  // metadata.
  const inventory = independentInventory(packageRoot);
  assert.ok(inventory.length > 0, "the independent source inventory must be nonempty");
  const spawn = ((_command: string, args: readonly string[]) => {
    const included = includedSources(args);
    assert.deepStrictEqual(included, inventory,
      "every independently discovered authored source must enter c8's denominator");
    writeLcov(packageRoot, included, args);
    return spawnResult();
  }) as unknown as typeof spawnSync;
  try {
    runCoverageGate({ spawn, exit });
  } finally {
    rmSync(join(packageRoot, "coverage", "lcov.info"), { force: true });
  }
});

test("coverage gate includes hidden TypeScript sources in its independent inventory", () => {
  const directory = fixture("hidden-inventory", {
    sources: ["."],
    tests: [],
    thresholds: { statements: 100, lines: 100, branches: 100, functions: 100 },
  });
  mkdirSync(join(directory, ".tooling"), { recursive: true });
  writeFileSync(join(directory, ".hidden.ts"), "export const hidden = 1;\n");
  writeFileSync(join(directory, ".tooling", "helper.ts"), "export const helper = 2;\n");
  writeFileSync(join(directory, "src", ".secret.ts"), "export const secret = 3;\n");
  const inventory = independentInventory(directory);
  assert.deepStrictEqual(inventory, [
    ".hidden.ts",
    ".tooling/helper.ts",
    "src/.secret.ts",
    "src/index.ts",
    "src/nested/worker.ts",
  ]);
  const spawn = ((_command: string, args: readonly string[]) => {
    const included = includedSources(args);
    assert.deepStrictEqual(included, inventory,
      "hidden authored sources must enter c8's denominator like the walk does");
    writeLcov(directory, included, args);
    return spawnResult();
  }) as unknown as typeof spawnSync;
  try {
    runCoverageGate({ repoRoot: directory, spawn, exit });
  } finally {
    rmSync(join(directory, "coverage", "lcov.info"), { force: true });
  }
});

test("coverage gate direct entrypoint executes against an explicit package root", () => {
  const directory = fixture("direct-entry", {
    sources: ["src/index.ts"],
    tests: [],
    thresholds: { statements: 100, lines: 100, branches: 100, functions: 100 },
  });
  const bin = join(directory, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "report.ts"), [
    'import { mkdirSync, writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'const args = process.argv.slice(2);',
    'const files = args.flatMap((arg, index) => arg === "--include" ? [args[index + 1]] : []);',
    'const directory = args[args.indexOf("--reports-dir") + 1];',
    'mkdirSync(directory, { recursive: true });',
    'writeFileSync(join(directory, "lcov.info"), files.map((file) => `SF:${file}\\nend_of_record`).join("\\n") + "\\n");',
    "",
  ].join("\n"));
  if (process.platform === "win32") {
    writeFileSync(join(bin, "npx.cmd"),
      `@"${process.execPath}" "%~dp0report.ts" %*\r\n`);
  } else {
    writeFileSync(join(bin, "npx"),
      `#!/usr/bin/env sh\n"${process.execPath}" "${join(bin, "report.ts")}" "$@"\n`);
    chmodSync(join(bin, "npx"), 0o755);
  }
  const result = spawnSync(process.execPath, [
    resolve(import.meta.dirname, "../scripts/coverage-gate.ts"),
    directory,
  ], {
    cwd: directory,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}${process.platform === "win32" ? ";" : ":"}${
        process.env.PATH ?? ""
      }`,
    },
  });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.match(result.stdout, /1 source file\(s\) reported/);

  const packageRoot = resolve(import.meta.dirname, "..");
  try {
    const defaultRoot = spawnSync(process.execPath, [
      resolve(import.meta.dirname, "../scripts/coverage-gate.ts"),
    ], {
      cwd: packageRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}${process.platform === "win32" ? ";" : ":"}${
          process.env.PATH ?? ""
        }`,
      },
    });
    assert.strictEqual(defaultRoot.status, 0, defaultRoot.stderr);
  } finally {
    rmSync(join(packageRoot, "coverage", "lcov.info"), { force: true });
  }
});

test("coverage gate rejects missing configuration and invalid or empty source declarations", (context) => {
  const messages: string[] = [];
  context.mock.method(
    console,
    "error",
    (...args: unknown[]) => messages.push(args.join(" ")),
  );

  let before = messages.length;
  assert.throws(
    () => runCoverageGate({ repoRoot: fixture("no-config", null), exit }),
    GateExit,
  );
  assertSingleDiagnostic(messages, before, /no `coverageGate` block/);

  const missing = fixture("missing-source", {
    sources: ["missing"],
    tests: [],
    thresholds: { statements: 100, lines: 100, branches: 100, functions: 100 },
  });
  before = messages.length;
  assert.throws(() => runCoverageGate({ repoRoot: missing, exit }), GateExit);
  assertSingleDiagnostic(messages, before, /does not exist/);

  const invalid = fixture("invalid-source", {
    sources: ["package.json"],
    tests: [],
    thresholds: { statements: 100, lines: 100, branches: 100, functions: 100 },
  });
  before = messages.length;
  assert.throws(() => runCoverageGate({ repoRoot: invalid, exit }), GateExit);
  assertSingleDiagnostic(messages, before, /not a TypeScript source/);

  const declaration = fixture("declaration-source", {
    sources: ["src/types.d.ts"],
    tests: [],
    thresholds: { statements: 100, lines: 100, branches: 100, functions: 100 },
  });
  before = messages.length;
  assert.throws(
    () => runCoverageGate({ repoRoot: declaration, exit }),
    GateExit,
  );
  assertSingleDiagnostic(messages, before, /not a TypeScript source/);

  const empty = fixture("empty-source", {
    sources: [],
    tests: [],
    thresholds: { statements: 100, lines: 100, branches: 100, functions: 100 },
  });
  before = messages.length;
  assert.throws(() => runCoverageGate({ repoRoot: empty, exit }), GateExit);
  assertSingleDiagnostic(messages, before, /source walk found no files/);
});

test("coverage gate diagnoses unreadable and malformed package manifests", (context) => {
  const messages: string[] = [];
  context.mock.method(console, "error", (...args: unknown[]) => messages.push(args.join(" ")));
  const missing = join(root, "missing-manifest");
  mkdirSync(missing);
  let before = messages.length;
  assert.throws(() => runCoverageGate({ repoRoot: missing, exit }), GateExit);
  assertSingleDiagnostic(messages, before, /could not read package\.json/);

  const malformed = join(root, "malformed-manifest");
  mkdirSync(malformed);
  writeFileSync(join(malformed, "package.json"), "not-json\n");
  before = messages.length;
  assert.throws(() => runCoverageGate({ repoRoot: malformed, exit }), GateExit);
  assertSingleDiagnostic(messages, before, /could not read package\.json/);
});

test("coverage gate routes a failed canonical report publish through the exit boundary", (context) => {
  const directory = fixture("publish-failure");
  const messages: string[] = [];
  context.mock.method(console, "error", (...args: unknown[]) => {
    messages.push(args.map(String).join(" "));
  });
  const spawn = ((_command: string, args: readonly string[]) => {
    writeLcov(directory, ["src/index.ts", "src/nested/worker.ts"], args);
    return spawnResult();
  }) as unknown as typeof spawnSync;
  assert.throws(
    () => runCoverageGate({
      repoRoot: directory,
      spawn,
      exit,
      publishReport: () => {
        throw new Error("EPERM: coverage/lcov.info is locked");
      },
    }),
    (error: unknown) => error instanceof GateExit && error.code === 1,
  );
  assert.match(messages.join("\n"), /failed to publish the coverage report: Error: EPERM: coverage\/lcov.info is locked/);
  assert.strictEqual(existsSync(join(directory, "coverage", "lcov.info")), false);
  assert.deepStrictEqual(
    readdirSync(join(directory, "coverage")).filter((name) => name.startsWith("run-")),
    [],
  );
});

test("coverage gate rejects runner launch failures and non-zero test or threshold results", (context) => {
  context.mock.method(console, "error", () => undefined);
  const directory = fixture("runner-failures");
  const launchFailure = (() =>
    spawnResult({
      error: new Error("cannot launch"),
      status: null,
    })) as unknown as typeof spawnSync;
  assert.throws(
    () => runCoverageGate({ repoRoot: directory, spawn: launchFailure, exit }),
    (error: unknown) => error instanceof GateExit && error.code === 1,
  );

  for (const status of [2, null]) {
    const failed = (() =>
      spawnResult({ status })) as unknown as typeof spawnSync;
    assert.throws(
      () => runCoverageGate({ repoRoot: directory, spawn: failed, exit }),
      (error: unknown) =>
        error instanceof GateExit && error.code === (status ?? 1),
    );
  }
});

test("coverage gate rejects absent and incomplete lcov reports", (context) => {
  const messages: string[] = [];
  context.mock.method(
    console,
    "error",
    (...args: unknown[]) => messages.push(args.join(" ")),
  );

  const absent = fixture("absent-report");
  writeLcov(absent, ["src/index.ts", "src/nested/worker.ts"]);
  const noReport = (() => spawnResult()) as unknown as typeof spawnSync;
  const before = messages.length;
  assert.throws(
    () => runCoverageGate({ repoRoot: absent, spawn: noReport, exit }),
    GateExit,
  );
  assertSingleDiagnostic(messages, before, /no coverage report/);
  assert.deepStrictEqual(readdirSync(join(absent, "coverage")), []);

  const incomplete = fixture("incomplete-report");
  const omitted = ((_command: string, args: readonly string[]) => {
    writeLcov(incomplete, ["src/index.ts"], args);
    return spawnResult();
  }) as unknown as typeof spawnSync;
  const incompleteBefore = messages.length;
  assert.throws(
    () => runCoverageGate({ repoRoot: incomplete, spawn: omitted, exit }),
    GateExit,
  );
  assertSingleDiagnostic(messages, incompleteBefore, /never loaded during the run/);
  assert.deepStrictEqual(readdirSync(join(incomplete, "coverage")), []);
});

test("coverage gate verifies type-only ignores against effective compiler output", (context) => {
  const messages = Array<string>();
  context.mock.method(console, "error", (...args: unknown[]) => {
    messages.push(args.map(String).join(" "));
  });
  const config = {
    sources: ["src"],
    tests: [],
    thresholds: { statements: 100, lines: 100, branches: 100, functions: 100 },
    ignore: ["src/nested/worker.ts"],
  };

  const outside = fixture("ignore-outside", {
    ...config,
    ignore: ["other.ts"],
  });
  const showConfig = (() =>
    spawnResult({
      stdout: JSON.stringify({
        compilerOptions: { outDir: "dist", rootDir: "." },
      }),
    })) as unknown as typeof spawnSync;
  let before = messages.length;
  assert.throws(
    () => runCoverageGate({ repoRoot: outside, spawn: showConfig, exit }),
    GateExit,
  );
  assertSingleDiagnostic(messages, before, /not under `sources`/);

  for (
    const [name, result] of [
      [
        "show-config-stderr",
        spawnResult({ status: 1, stderr: "compiler unavailable" }),
      ],
      ["show-config-silent", spawnResult({ status: 1 })],
    ] as const
  ) {
    const directory = fixture(name, config);
    const failedConfig = (() => result) as unknown as typeof spawnSync;
    before = messages.length;
    assert.throws(
      () => runCoverageGate({ repoRoot: directory, spawn: failedConfig, exit }),
      GateExit,
    );
    assertSingleDiagnostic(messages, before, /could not resolve the effective tsconfig/);
  }

  const invalidConfig = fixture("show-config-invalid-json", config);
  const invalidJson = (() => spawnResult({ stdout: "not-json" })) as unknown as typeof spawnSync;
  before = messages.length;
  assert.throws(
    () => runCoverageGate({ repoRoot: invalidConfig, spawn: invalidJson, exit }),
    GateExit,
  );
  assertSingleDiagnostic(messages, before, /tsc --showConfig returned invalid JSON/);

  const missingEmit = fixture("ignore-missing-emit", config);
  before = messages.length;
  assert.throws(
    () => runCoverageGate({ repoRoot: missingEmit, spawn: showConfig, exit }),
    GateExit,
  );
  assertSingleDiagnostic(messages, before, /no compiled output/);

  const runtimeEmit = fixture("ignore-runtime-emit", config);
  mkdirSync(join(runtimeEmit, "dist", "src", "nested"), { recursive: true });
  writeFileSync(
    join(runtimeEmit, "dist", "src", "nested", "worker.js"),
    "export const worker = 2;\n",
  );
  before = messages.length;
  assert.throws(
    () => runCoverageGate({ repoRoot: runtimeEmit, spawn: showConfig, exit }),
    GateExit,
  );
  assertSingleDiagnostic(messages, before, /emits runtime code/);

  const typeOnly = fixture("ignore-type-only", config);
  mkdirSync(join(typeOnly, "dist", "src", "nested"), { recursive: true });
  writeFileSync(
    join(typeOnly, "dist", "src", "nested", "worker.js"),
    "/** docs */\n// erased\nexport {};\n",
  );
  let calls = 0;
  const complete = ((_command: string, args: readonly string[]) => {
    calls += 1;
    if (calls === 1) {
      return spawnResult({
        stdout: JSON.stringify({
          compilerOptions: { outDir: "dist", rootDir: "." },
        }),
      });
    }
    writeLcov(typeOnly, ["src/index.ts"], args);
    return spawnResult();
  }) as unknown as typeof spawnSync;
  runCoverageGate({ repoRoot: typeOnly, spawn: complete, exit });

  const defaultEmit = fixture("ignore-default-emit", config);
  mkdirSync(join(defaultEmit, "dist", "src", "nested"), { recursive: true });
  writeFileSync(
    join(defaultEmit, "dist", "src", "nested", "worker.js"),
    "export {};\n",
  );
  let defaultCalls = 0;
  const defaultPaths = ((_command: string, args: readonly string[]) => {
    defaultCalls += 1;
    if (defaultCalls === 1) {
      return spawnResult({ stdout: JSON.stringify({ compilerOptions: {} }) });
    }
    writeLcov(defaultEmit, ["src/index.ts"], args);
    return spawnResult();
  }) as unknown as typeof spawnSync;
  runCoverageGate({ repoRoot: defaultEmit, spawn: defaultPaths, exit });
});

test("coverage gate honors custom skipped directories and Windows launcher selection", () => {
  const directory = fixture("custom-skip", {
    sources: ["src", "src/index.ts"],
    skipDirs: ["nested"],
    tests: [],
    thresholds: { statements: 100, lines: 100, branches: 100, functions: 100 },
    ignore: ["src/types-only.ts"],
  });
  writeFileSync(join(directory, "src", "types-only.ts"), "export interface TypeOnly {}\n");
  mkdirSync(join(directory, "dist", "src"), { recursive: true });
  writeFileSync(join(directory, "dist", "src", "types-only.js"), "export {};\n");
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const commands: string[] = [];
  const spawn = ((command: string, args: readonly string[]) => {
    commands.push(command);
    if (commands.length === 1) {
      return spawnResult({ stdout: JSON.stringify({ compilerOptions: { outDir: "dist", rootDir: "." } }) });
    }
    writeLcov(directory, ["src/index.ts"], args);
    return spawnResult();
  }) as unknown as typeof spawnSync;
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  try {
    runCoverageGate({ repoRoot: directory, spawn, exit });
  } finally {
    Object.defineProperty(process, "platform", platform!);
  }
  assert.deepStrictEqual(commands, ["npx.cmd", "npx.cmd"]);
});
