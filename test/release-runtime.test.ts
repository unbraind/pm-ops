/** Bootstrap exact source tools without relying on publication of their declared package version. */
import { scratchRemovalOptions } from "./support/scratch.ts";
import assert from "node:assert/strict";
import test from "node:test";
import fs, { cpSync, chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { execFileSync, spawnSync } from "../subprocess.ts";
import { devNull, tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { npmLifecycleFallbackEnvironment } from "../scripts/project-npm-lifecycle.ts";
import { ensureReleaseRuntime, installReleaseTools, npmCli, npmLauncherRuntime, workflowToolsRoot } from "../scripts/release-runtime.ts";
import { interceptRuntimeNpm } from "./runtime-npm-fixture.ts";
import { runReleaseContinuation } from "../scripts/release-continuation.ts";

/** A source checkout whose intentionally unpublished version must never be requested from npm. */
function sourceFixture(root: string, name = "pm-ops", version = "9999.1.1"): string {
  const source = join(root, "source"); mkdirSync(source);
  writeFileSync(join(source, "package.json"), JSON.stringify({ name, version, type: "module" }));
  symlinkSync(join(workflowToolsRoot, "node_modules"), join(source, "node_modules"), "junction");
  symlinkSync(join(workflowToolsRoot, "dist"), join(source, "dist"), "junction");
  return source;
}

/** Remove a test-owned npm fixture after Windows releases its temporary Node executable. */
function removeRuntimeFixture(root: string): void {
  // Node's own maxRetries covers per-entry unlink errors, but Node 22.18.0 throws EBUSY/EPERM from the
  // first directory removal without entering that loop, so the whole operation is retried here as well:
  // linear backoff, about 10.5 seconds in total, after which a persistent lock still fails the test.
  const transient = new Set(["EBUSY", "EPERM", "ENOTEMPTY"]);
  for (let attempt = 0; ; attempt += 1) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 14, retryDelay: 100 });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (!transient.has(code) || attempt >= 13) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * (attempt + 1));
    }
  }
}

/** Restore synthetic runtime identity and remove its disposable source checkout. */
function restoreRuntimeProcess(root: string, platform: PropertyDescriptor, executable: PropertyDescriptor, restoreNpm: () => void): void {
  Object.defineProperty(process, "platform", platform);
  restoreNpm();
  Object.defineProperty(process, "execPath", executable);
  removeRuntimeFixture(root);
}

test("unpublished trusted source version bootstraps from exact committed planner bytes", async () => {
  const root = mkdtempSync(join(tmpdir(), "release-source-tools-"));
  const keys = ["RUNNER_TEMP", "PM_OPS_VERSION", "RELEASE_TOOLS_ROOT", "GITHUB_ENV", "PATH"];
  const saved = new Map(keys.map(key => [key, process.env[key]]));
  const restoreNpm = interceptRuntimeNpm(root, 'if (process.argv[2] === "--version") console.log("11.21.0"); else { require("node:fs").writeFileSync("unpublished-lookup", process.argv.slice(2).join(" ")); process.exit(7); }');
  try {
    const source = sourceFixture(root);
    const module = installReleaseTools(source, join(root, "prefix"), "9999.1.1");
    assert.equal(existsSync(join(source, "unpublished-lookup")), false);
    assert.equal(readFileSync(module, "utf8"), readFileSync(join(workflowToolsRoot, "dist/daily-release.js"), "utf8"));
    assert.throws(() => installReleaseTools(source, join(root, "wrong"), "9999.1.2"), /identity/);
    writeFileSync(join(source, "package.json"), '{"name":"foreign","version":"9999.1.1","type":"module"}');
    assert.throws(() => installReleaseTools(source, join(root, "foreign"), "9999.1.1"), /identity/);
    writeFileSync(join(source, "package.json"), '{"name":"pm-ops","version":"9999.1.1","type":"module"}');
    Object.assign(process.env, { RUNNER_TEMP: root, PM_OPS_VERSION: "9999.1.1", RELEASE_TOOLS_ROOT: source, GITHUB_ENV: join(root, "env") });
    await runReleaseContinuation("tools");
    assert.match(readFileSync(join(root, "env"), "utf8"), /PM_OPS_MODULE=.*daily-release.js\nPM_OPS_TOOLS=/);
    delete process.env.RELEASE_TOOLS_ROOT; process.env.PM_OPS_VERSION = JSON.parse(readFileSync(join(workflowToolsRoot, "package.json"), "utf8")).version;
    await runReleaseContinuation("tools");
    const incompatible = join(root, "incompatible"); mkdirSync(join(incompatible, "dist"), { recursive: true });
    writeFileSync(join(incompatible, "package.json"), '{"name":"pm-ops","version":"9999.1.1","type":"module"}');
    writeFileSync(join(incompatible, "dist/daily-release.js"), 'export const decideDailyRelease = 1;\n');
    symlinkSync(join(workflowToolsRoot, "node_modules"), join(incompatible, "node_modules"), "junction");
    assert.throws(() => installReleaseTools(incompatible, join(root, "bad"), "9999.1.1"), /incompatible/);
    const uninstalled = join(root, "uninstalled"); mkdirSync(join(uninstalled, "dist"), { recursive: true });
    writeFileSync(join(uninstalled, "package.json"), '{"name":"pm-ops","version":"9999.1.1","type":"module"}');
    cpSync(join(workflowToolsRoot, "dist/daily-release.js"), join(uninstalled, "dist/daily-release.js"));
    assert.throws(() => installReleaseTools(uninstalled, join(root, "missing"), "9999.1.1"), /Command failed/);
    assert.match(readFileSync(join(uninstalled, "unpublished-lookup"), "utf8"), /^ci --omit=dev --ignore-scripts/);
  } finally {
    restoreNpm();
    for (const key of keys) { const prior = saved.get(key); if (prior === undefined) Reflect.deleteProperty(process.env, key); else process.env[key] = prior; }
    removeRuntimeFixture(root);
  }
});

test("runtime installs only locked production dependencies without lifecycle scripts", () => {
  const root = mkdtempSync(join(tmpdir(), "release-runtime-"));
  const restoreNpm = interceptRuntimeNpm(root, 'if (process.argv[2] === "--version") console.log("11.21.0"); else require("node:fs").writeFileSync("install-args", process.argv.slice(2).join(" "));');
  try {
    let calls = 0;
    const privateRoot = join(root, ".github/release-runtime"); mkdirSync(privateRoot, { recursive: true });
    ensureReleaseRuntime(root, (args, cwd) => { calls++; assert.equal(cwd, privateRoot); assert.deepEqual(args, ["ci", "--omit=dev", "--ignore-scripts", "--legacy-peer-deps", "--no-audit", "--no-fund"]); });
    assert.equal(calls, 1);
    ensureReleaseRuntime(undefined, () => {});
    ensureReleaseRuntime(root);
    assert.match(readFileSync(join(privateRoot, "install-args"), "utf8"), /^ci --omit=dev --ignore-scripts/);
    assert.doesNotMatch(readFileSync(join(privateRoot, "install-args"), "utf8"), /pm-ops@/);
    mkdirSync(join(privateRoot, "node_modules/sigstore"), { recursive: true }); writeFileSync(join(privateRoot, "node_modules/sigstore/package.json"), "{}");
    ensureReleaseRuntime(root, () => { throw new Error("already installed"); });
    assert.equal(existsSync(join(root, "node_modules")), false);
  } finally { restoreNpm(); removeRuntimeFixture(root); }
});

test("runtime keeps the npm failure and cleans both owned paths after npm exits", (t) => {
  const root = mkdtempSync(join(tmpdir(), "release-runtime-teardown-"));
  const environment = new Map(["TMPDIR", "TMP", "TEMP"].map(key => [key, process.env[key]]));
  const restoreNpm = interceptRuntimeNpm(root, `
    const fs = require("node:fs"), path = require("node:path");
    const args = process.argv.slice(2);
    if (args[0] === "--version") {
      console.log(fs.readFileSync("version", "utf8"));
    } else {
      process.once("exit", () => {
        fs.writeFileSync(path.join(process.env.NPM_CONFIG_CACHE, "child-exited"), "done");
        if (args[0] === "install") fs.writeFileSync("child-exited", "done");
      });
      if (args[0] === "install") {
        console.error("synthetic npm bootstrap diagnostic");
        process.exitCode = 27;
      }
    }
  `);
  const privateRoot = join(root, ".github/release-runtime");
  mkdirSync(privateRoot, { recursive: true });
  const peer = mkdtempSync(join(root, "pm-ops-npm-"));
  writeFileSync(join(peer, "peer"), "preserve");
  const failure = new Error("synthetic npm cleanup failure");
  const remove = fs.rmSync;
  try {
    for (const key of environment.keys()) process.env[key] = root;
    for (const mode of ["prefix", "prefix and cache", "cache after success"] as const) {
      const npmSucceeded = mode === "cache after success";
      writeFileSync(join(privateRoot, "version"), npmSucceeded ? "11.21.0" : "10.9.3");
      const removals: string[] = [];
      const errors = t.mock.method(console, "error", () => {});
      const removal = t.mock.method(fs, "rmSync", (path: fs.PathLike, options?: fs.RmOptions) => {
        const directory = String(path);
        assert.equal(dirname(directory), root);
        assert.notEqual(directory, peer);
        assert.equal(readFileSync(join(directory, "child-exited"), "utf8"), "done");
        removals.push(directory);
        if (mode !== "prefix" || !directory.includes("pm-ops-npm-cache-")) throw failure;
        return remove(path, options);
      });
      syncBuiltinESMExports();
      try {
        assert.throws(() => ensureReleaseRuntime(root), (error: unknown) =>
          npmSucceeded ? error === failure : error instanceof Error && "status" in error && error.status === 27);
        assert.equal(removals.length, npmSucceeded ? 1 : 2);
        assert.match(removals.at(-1)!, /pm-ops-npm-cache-/);
        assert.equal(existsSync(removals.at(-1)!), mode !== "prefix");
        assert.equal(readFileSync(join(peer, "peer"), "utf8"), "preserve");
        assert.equal(errors.mock.callCount(), mode === "prefix and cache" ? 2 : 1);
      } finally { errors.mock.restore(); removal.mock.restore(); syncBuiltinESMExports(); }
    }
  } finally {
    restoreNpm();
    for (const [key, prior] of environment) { if (prior === undefined) delete process.env[key]; else process.env[key] = prior; }
    removeRuntimeFixture(root);
  }
});

test("an empty native probe works with no installed runtime dependencies and never invokes npm", () => {
  const root = mkdtempSync(join(tmpdir(), "release-empty-source-"));
  try {
    mkdirSync(join(root, "scripts"));
    for (const path of [
      "release-continuation.ts", "release-changelog-options.ts", "release-hook-grammar.ts", "release-shell-constructs.ts",
      "shell-scan.ts", "release-provenance.ts", "release-prepare-restart.ts", "subprocess.ts", "merge-driver.ts",
      "scripts/release-continuation.ts", "scripts/release-prepare-restart.ts", "scripts/resume-merged-release.ts", "scripts/release-runtime.ts", "scripts/project-npm-lifecycle.ts", "scripts/main-invocation.ts",
    ]) {
      cpSync(new URL("../" + path, import.meta.url), join(root, path));
    }
    writeFileSync(join(root, "package.json"), '{"type":"module"}');
    writeFileSync(join(root, "read-only-fixture.mjs"), 'globalThis.fetch = async () => new Response("[]");\n');
    writeFileSync(join(root, "npm"), '#!/bin/sh\necho unexpected > "$PWD/npm-invoked"\nexit 7\n'); chmodSync(join(root, "npm"), 0o755);
    const result = spawnSync(process.execPath, ["--import", pathToFileURL(join(root, "read-only-fixture.mjs")).href, join(root, "scripts/release-continuation.ts"), "probe"], { cwd: root, encoding: "utf8", timeout: 30_000, env: {
      PATH: root + ":" + process.env.PATH, GITHUB_REPOSITORY: "example/package", GH_TOKEN: "synthetic-token", RELEASE_CONFIG: "{}",
      CALLER_WORKFLOW: "example/package/.github/workflows/release.yml@refs/heads/main", RUNNER_TEMP: root, GITHUB_OUTPUT: join(root, "output"),
      TRIGGER_SHA: "a".repeat(40), RELEASE_TIMEZONE: "UTC",
    } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(root, "output"), "utf8"), "pending=false\n");
    assert.equal(existsSync(join(root, "npm-invoked")), false);
    assert.equal(existsSync(join(root, "node_modules")), false);
  } finally { rmSync(root, scratchRemovalOptions); }
});


test("every on-demand locked installer pins npm and refuses bootstrap failures before ci", () => {
  const root = mkdtempSync(join(tmpdir(), "release-lazy-npm-"));
  let restoreNpm = () => {};
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const executable = Object.getOwnPropertyDescriptor(process, "execPath")!;
  try {
    // A Node executable under a path with spaces is the launch condition the
    // fixture must survive; a shebang cannot carry such a path, so the PATH
    // command has to launch the CLI with a quoted interpreter reference.
    const spaced = join(root, "node with space"); mkdirSync(spaced);
    const spacedNode = join(spaced, process.platform === "win32" ? "node.exe" : "node");
    try { linkSync(process.execPath, spacedNode); } catch { cpSync(process.execPath, spacedNode); chmodSync(spacedNode, 0o755); }
    Object.defineProperty(process, "execPath", { ...executable, value: spacedNode });
    const bin = join(root, "bin with space");
    // The inherited npm deliberately refuses every global installation, even as root.
    // Its only successful bootstrap writes a CLI which is absent from PATH.
    restoreNpm = interceptRuntimeNpm(root, `const fs = require("node:fs");
const path = require("node:path");
if (process.env.NPM_CONFIG_CACHE) fs.writeFileSync(path.join(${JSON.stringify(bin)}, "cache-info"), JSON.stringify({ dir: process.env.NPM_CONFIG_CACHE, mode: fs.statSync(process.env.NPM_CONFIG_CACHE).mode & 511 }));
const args = process.argv.slice(2);
const cwd = process.cwd();
if (args[0] === "--version") {
  console.log(fs.readFileSync(path.join(cwd, "before"), "utf8"));
} else if (args[0] === "install") {
  if (args.includes("-g") || args.includes("--global")) process.exit(77);
  const prefix = args[args.indexOf("--prefix") + 1];
  // Bootstrap runs outside the source checkout, so inherit the scenario through a file.
  const scenario = fs.readFileSync(path.join(${JSON.stringify(bin)}, "scenario"), "utf8");
  fs.appendFileSync(path.join(scenario, "calls"), JSON.stringify(args) + "\\n");
  fs.writeFileSync(path.join(scenario, "bootstrap-prefix"), prefix);
  if (fs.readFileSync(path.join(scenario, "cli"), "utf8") === "present") {
    fs.mkdirSync(path.join(prefix, "node_modules/npm/bin"), { recursive: true });
    fs.writeFileSync(path.join(prefix, "node_modules/npm/bin/npm-cli.js"), ${JSON.stringify(`const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (process.env.NPM_CONFIG_CACHE) fs.appendFileSync(path.join(process.cwd(), "cli-caches"), process.env.NPM_CONFIG_CACHE + "\\n");
fs.appendFileSync(path.join(process.cwd(), "cli-nodes"), process.execPath + "\\n");
fs.appendFileSync(path.join(process.cwd(), "calls"), JSON.stringify(args) + "\\n");
if (args[0] === "--version") console.log(fs.readFileSync("after", "utf8"));
else if (args[0] === "ci") {
  if (fs.readFileSync("ci-status", "utf8") !== "0") process.exit(8);
  fs.symlinkSync(${JSON.stringify(join(workflowToolsRoot, "node_modules"))}, "node_modules", "junction");
}`)});
  }
  process.exit(Number(fs.readFileSync(path.join(scenario, "status"), "utf8")));
} else if (args[0] === "ci") {
  fs.appendFileSync(path.join(cwd, "calls"), JSON.stringify(args) + "\\n");
  if (fs.readFileSync("ci-status", "utf8") !== "0") process.exit(8);
  fs.symlinkSync(${JSON.stringify(join(workflowToolsRoot, "node_modules"))}, "node_modules", "junction");
}
`);
    Object.defineProperty(process, "execPath", { ...executable, value: spacedNode });
    process.env.PATH = bin; // No git or pinned npm executable is discoverable through PATH.
    const twin = join(bin, process.platform === "win32" ? "node.exe" : "node");
    const twinRun = spawnSync(twin, ["-e", "process.stdout.write('twin')"], { encoding: "utf8" });
    assert.equal(twinRun.status, 0, twinRun.stderr ?? String(twinRun.error), "the fixture Node twin must be executable without symlink privileges");
    assert.equal(twinRun.stdout, "twin");
    for (const target of ["native", "windows-launch"]) {
      if (target === "windows-launch") {
        Object.defineProperty(process, "platform", { ...platform, value: "win32" });
        rmSync(join(bin, "npm")); // Only Node and its adjacent bundled CLI remain.
      }
      for (const installer of ["private", "tools"]) for (const [before, after, status, ciStatus, success, cli] of [
        ["11.21.0", "11.21.0", "0", "0", true, "present"], ["10.9.3", "11.21.0", "0", "0", true, "present"],
        ["10.9.3", "10.9.3", "0", "0", false, "present"], ["10.9.3", "11.22.0", "0", "0", false, "present"], ["10.9.3", "11.21.0", "7", "0", false, "present"],
        ["10.9.3", "11.21.0", "0", "8", false, "present"],
        ["10.9.3", "11.21.0", "0", "0", false, "missing"],
      ] as const) {
        const source = join(root, `${target}-${installer}-${before}-${after}-${status}-${ciStatus}-${cli}`); mkdirSync(source);
        writeFileSync(join(source, "package.json"), '{"name":"pm-ops","version":"9999.1.1","type":"module"}');
        symlinkSync(join(workflowToolsRoot, "dist"), join(source, "dist"), "junction");
        const cwd = installer === "tools" ? source : join(source, ".github/release-runtime"); mkdirSync(cwd, { recursive: true });
        for (const [file, value] of [["before", before], ["after", after], ["status", status], ["ci-status", ciStatus], ["cli", cli]]) writeFileSync(join(cwd, file), value);
        writeFileSync(join(bin, "scenario"), cwd);
        const run = () => installer === "tools" ? installReleaseTools(source, join(source, "prefix"), "9999.1.1") : ensureReleaseRuntime(source);
        if (success) run(); else assert.throws(run, /Expected npm|Command failed|ENOENT/, `${installer}/${cli}`);
        const cache = JSON.parse(readFileSync(join(bin, "cache-info"), "utf8")) as { dir: string; mode: number };
        assert.match(cache.dir, /pm-ops-npm-cache-/, "install through a fresh private cache, never a shared fixed path");
        if (process.platform !== "win32") assert.equal(cache.mode, 0o700, "private cache permissions");
        assert.equal(existsSync(cache.dir), false, "remove the private cache on every install outcome");
        const cliCaches = existsSync(join(cwd, "cli-caches")) ? readFileSync(join(cwd, "cli-caches"), "utf8").trim().split("\n").filter(Boolean) : [];
        const generatedCliCalls = before === "11.21.0" || status !== "0" || cli !== "present" ? 0 : after === "11.21.0" ? 2 : 1;
        assert.deepEqual(cliCaches, Array.from({ length: generatedCliCalls }, () => cache.dir), "the bootstrapped CLI probe and ci must both use the private cache");
        const cliNodes = existsSync(join(cwd, "cli-nodes")) ? readFileSync(join(cwd, "cli-nodes"), "utf8").trim().split("\n") : [];
        assert.deepEqual(cliNodes, Array.from({ length: generatedCliCalls }, () => spacedNode), "the bootstrapped CLI probe and ci must both use the caller Node");
        const calls = readFileSync(join(cwd, "calls"), "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]);
        assert.equal(calls.some(call => call[0] === "ci"), success || ciStatus !== "0", `${installer}/${before}/${after}/${status}/${ciStatus}`);
        if (before === "11.21.0") assert.equal(calls.length, 1);
        else {
          const prefix = readFileSync(join(cwd, "bootstrap-prefix"), "utf8");
          assert.deepEqual(calls[0], ["install", "--prefix", prefix, "--no-save", "--package-lock=false", "npm@11.21.0", "--ignore-scripts", "--no-audit", "--no-fund"]);
          assert.equal(existsSync(prefix), false, "remove temporary npm after success, bootstrap failure, version mismatch and ci failure");
          if (status === "0" && cli === "present") assert.deepEqual(calls[1], ["--version"], "probe the bootstrapped CLI before ci");
        }
        if (success) assert.deepEqual(calls.at(-1), ["ci", "--omit=dev", "--ignore-scripts", "--legacy-peer-deps", "--no-audit", "--no-fund"]);
      }
    }
  } finally { restoreRuntimeProcess(root, platform, executable, restoreNpm); }
});

test("missing npm CLI refuses clearly and removes the private cache", () => {
  const root = mkdtempSync(join(tmpdir(), "release-windows-missing-"));
  const restoreNpm = interceptRuntimeNpm(root, "process.exit(9);");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const tempKeys = ["TMPDIR", "TMP", "TEMP"];
  const savedTemp = new Map(tempKeys.map(key => [key, process.env[key]]));
  try {
    for (const key of tempKeys) process.env[key] = root;
    rmSync(join(root, "bin with space", "node_modules/npm/bin/npm-cli.js"));
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    for (const path of [join(root, "bin with space"), undefined]) {
      if (path === undefined) delete process.env.PATH; else process.env.PATH = path;
      assert.throws(() => ensureReleaseRuntime(root), /needs an npm CLI/);
      assert.deepEqual(readdirSync(root).filter(name => name.startsWith("pm-ops-npm-cache-")), []);
    }
  } finally {
    for (const key of tempKeys) { const prior = savedTemp.get(key); if (prior === undefined) delete process.env[key]; else process.env[key] = prior; }
    Object.defineProperty(process, "platform", platform);
    restoreNpm();
    removeRuntimeFixture(root);
  }
});

test("matching npm uses the caller Node and resolves non-adjacent relative PATH installations", () => {
  const root = mkdtempSync(join(tmpdir(), "release-npm-discovery-"));
  const executable = Object.getOwnPropertyDescriptor(process, "execPath")!;
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const restoreNpm = interceptRuntimeNpm(root, `
if (process.argv[2] === "--version") console.log("11.21.0");
else require("node:fs").writeFileSync("installed-with-node", process.execPath);
`);
  try {
    const bin = join(root, "bin with space");
    const standalone = join(root, "standalone"); mkdirSync(standalone);
    const node = join(standalone, process.platform === "win32" ? "node.exe" : "node");
    try { linkSync(executable.value, node); } catch { cpSync(executable.value, node); chmodSync(node, 0o755); }
    Object.defineProperty(process, "execPath", { ...executable, value: node });
    const poison = join(root, "poison"); mkdirSync(poison);
    writeFileSync(join(poison, "node"), "#!/bin/sh\nexit 91\n"); chmodSync(join(poison, "node"), 0o755);
    process.env.PATH = ["", poison, relative(process.cwd(), bin)].join(delimiter);
    for (const target of new Set([platform.value, "win32"])) {
      Object.defineProperty(process, "platform", { ...platform, value: target });
      const source = join(root, `source-${target}`); mkdirSync(join(source, ".github/release-runtime"), { recursive: true });
      ensureReleaseRuntime(source);
      const actualNode = readFileSync(join(source, ".github/release-runtime/installed-with-node"), "utf8");
      assert.equal(actualNode, node, "matching npm must run with the explicit caller Node even when PATH has another Node");
    }
  } finally { restoreRuntimeProcess(root, platform, executable, restoreNpm); }
});

test("POSIX npm symlink discovery does not depend on the host Node layout", { skip: process.platform === "win32" }, () => {
  const root = mkdtempSync(join(tmpdir(), "release-npm-symlink-"));
  const restoreNpm = interceptRuntimeNpm(root, 'if (process.argv[2] === "--version") console.log("11.21.0"); else require("node:fs").writeFileSync("installed", "yes");');
  try {
    const bin = join(root, "bin with space");
    const cli = join(root, "npm-cli.js");
    renameSync(join(bin, "node_modules/npm/bin/npm-cli.js"), cli);
    rmSync(join(bin, "npm")); symlinkSync(cli, join(bin, "npm"));
    process.env.PATH = bin;
    mkdirSync(join(root, ".github/release-runtime"), { recursive: true });
    ensureReleaseRuntime(root);
    assert.equal(readFileSync(join(root, ".github/release-runtime/installed"), "utf8"), "yes");
  } finally { restoreNpm(); removeRuntimeFixture(root); }
});

test("lifecycle discovery skips a non-executable npm and stops at an executable shim", { skip: process.platform === "win32" }, t => {
  const root = mkdtempSync(join(tmpdir(), "release-path-policy-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const probe = join(workflowToolsRoot, "scripts/project-npm-lifecycle.ts");
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^npm_config_/i.test(key)));
  const fallback = join(root, "fallback");
  mkdirSync(fallback);
  symlinkSync(npmCli(), join(fallback, "npm"));
  Object.assign(env, { PATH: [root, fallback].join(delimiter), NPM_CONFIG_USERCONFIG: devNull, NPM_CONFIG_GLOBALCONFIG: join(root, "global.npmrc") });
  writeFileSync(join(root, "package.json"), "{}");
  writeFileSync(join(root, ".npmrc"), "ignore-scripts=true\n");
  const launcher = join(root, "npm");
  writeFileSync(launcher, "#!/bin/sh\nexit 9\n", { mode: 0o644 });
  for (const first of [root, ""]) {
    env.PATH = [first, fallback, dirname(process.execPath)].join(delimiter);
    for (const [mode, expected] of [[0o644, "false"], [0o755, "unknown"]] as const) {
      chmodSync(launcher, mode);
      const result = spawnSync(process.execPath, [probe], { cwd: root, env, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, expected, JSON.stringify(env.PATH));
      const policy = spawnSync(process.execPath, [probe, "--policy"], {
        cwd: root, env: { ...env, npm_config_ignore_scripts: "false" }, encoding: "utf8",
      });
      assert.equal(policy.status, 0, policy.stderr);
      assert.equal(policy.stdout, mode === 0o644 ? "true:false" : "unknown:unknown", JSON.stringify(env.PATH));
    }
  }
});


test("lifecycle probing uses the Node interpreter selected by a POSIX npm launcher", { skip: process.platform === "win32" }, t => {
  const root = mkdtempSync(join(tmpdir(), "release-npm-interpreter-"));
  t.after(() => removeRuntimeFixture(root));
  const caller = join(root, "caller/bin"), selected = join(root, "selected/bin"), project = join(root, "project");
  const cli = npmCli();
  for (const [bin, ignore] of [[caller, true], [selected, false]] as const) {
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(bin, "../etc"));
    copyFileSync(process.execPath, join(bin, "node"));
    chmodSync(join(bin, "node"), 0o755);
    writeFileSync(join(bin, "../etc/npmrc"), `ignore-scripts=${ignore}\n`);
    symlinkSync(cli, join(bin, "npm"));
  }
  mkdirSync(project);
  writeFileSync(join(project, "package.json"), JSON.stringify({ name: "fixture", scripts: { prewriter: "echo before", writer: "echo main" } }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^npm_config_/i.test(key) && key !== "PREFIX" && key !== "DESTDIR"));
  const probe = join(workflowToolsRoot, "scripts/project-npm-lifecycle.ts");
  mkdirSync(join(root, "selected/current"));
  symlinkSync(join(root, "selected/current"), join(root, "caller/link"));
  const throughLink = join(root, "caller/link") + "/../bin";
  symlinkSync(join(selected, "npm"), join(project, "npm"));
  symlinkSync(join(selected, "node"), join(project, "node"));
  for (const [bin, enabled] of [[caller, false], [selected, true], [throughLink, true], ["", true]] as const) {
    const options = { cwd: project, env: { ...env, PATH: [bin, env.PATH].join(delimiter), NPM_CONFIG_USERCONFIG: devNull }, encoding: "utf8" as const };
    const output = execFileSync("npm", ["run", "--silent", "writer"], options);
    assert.deepEqual(output.trim().split(/\r?\n/), enabled ? ["before", "main"] : ["main"]);
    assert.equal(execFileSync(join(caller, "node"), [probe, "--policy"], options), `${enabled}:${enabled}`, bin || "<cwd>");
    assert.equal(execFileSync(join(caller, "node"), [probe], options), String(enabled));
  }
  const launcherOnly = join(root, "launcher-only");
  mkdirSync(launcherOnly);
  symlinkSync(cli, join(launcherOnly, "npm"));
  const probePolicy = () => execFileSync(join(caller, "node"), [probe, "--policy"],
    { cwd: project, env: { ...env, PATH: launcherOnly }, encoding: "utf8" });
  assert.equal(probePolicy(), "unknown:unknown", "no Node on PATH");
  writeFileSync(join(launcherOnly, "node"), "#!/bin/sh\nkill -TERM $$\n", { mode: 0o755 });
  assert.equal(probePolicy(), "unknown:unknown", "the selected interpreter terminated without a result");
  const wrapperHome = join(root, "wrapper");
  mkdirSync(wrapperHome);
  const wrapper = join(wrapperHome, "node");
  writeFileSync(wrapper, '#!/bin/sh\nexec "${0%/*}/companion" "$@"\n', { mode: 0o755 });
  rmSync(join(launcherOnly, "node"));
  symlinkSync(wrapper, join(launcherOnly, "node"));
  symlinkSync(join(selected, "node"), join(launcherOnly, "companion"));
  assert.match(execFileSync("npm", ["--version"],
    { cwd: project, env: { ...env, PATH: launcherOnly }, encoding: "utf8" }), /^\d+\.\d+\.\d+/);
  assert.equal(probePolicy(), "unknown:unknown", "a symlink-relative Node wrapper cannot prove a policy through its canonical path");
  const unknown = join(root, "npm-cli.js");
  writeFileSync(unknown, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  rmSync(join(selected, "npm"));
  symlinkSync(unknown, join(selected, "npm"));
  assert.equal(execFileSync(join(caller, "node"), [probe, "--policy"],
    { cwd: project, env: { ...env, PATH: selected }, encoding: "utf8" }), "unknown:unknown");
  // Give each PATH entry a different stock launcher target as well as a different Node.
  for (const bin of [caller, selected]) {
    rmSync(join(bin, "npm"));
    writeFileSync(join(bin, "npm-cli.js"), "#!/usr/bin/env node\n", { mode: 0o755 });
    symlinkSync(join(bin, "npm-cli.js"), join(bin, "npm"));
  }
  const savedPath = process.env.PATH;
  try {
    for (const [entry, actual] of [[caller, caller], [throughLink, selected]] as const) {
      process.env.PATH = entry;
      const canonical = realpathSync(actual);
      assert.deepEqual(npmLauncherRuntime(), { cli: join(canonical, "npm-cli.js"), node: join(canonical, "node") });
    }
  } finally {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  }
});

// A generated Bash shim for a project-local npm package.
const windowsDirectNpm = [
  "#!/bin/sh",
  String.raw`basedir=$(dirname "$(echo "$0" | sed -e 's,\\,/,g')")`,
  "",
  "case `uname` in",
  "    *CYGWIN*|*MINGW*|*MSYS*)",
  "        if command -v cygpath > /dev/null 2>&1; then",
  '            basedir=`cygpath -w "$basedir"`',
  "        fi",
  "    ;;",
  "esac",
  "",
  'if [ -x "$basedir/node" ]; then',
  '  exec "$basedir/node"  "$basedir/../npm/bin/npm-cli.js" "$@"',
  "else",
  '  exec node  "$basedir/../npm/bin/npm-cli.js" "$@"',
  "fi",
  "",
].join("\n");

test("the fallback probe clears the same environment key as npm on each platform", () => {
  const upper = { NPM_CONFIG_IGNORE_SCRIPTS: "true", "npm_config_ignore-scripts": "true", PATH: "fixture" };
  assert.deepEqual(npmLifecycleFallbackEnvironment(upper, "win32"), { "npm_config_ignore-scripts": "true", PATH: "fixture", npm_config_ignore_scripts: "" });
  assert.deepEqual(npmLifecycleFallbackEnvironment(upper, "linux"), { ...upper, npm_config_ignore_scripts: "" });
  assert.deepEqual(npmLifecycleFallbackEnvironment({ npm_config_ignore_scripts: "true", PATH: "fixture" }, "linux"), { PATH: "fixture", npm_config_ignore_scripts: "" });
  assert.equal(upper.NPM_CONFIG_IGNORE_SCRIPTS, "true");
});

test("the npm shell probe resolves empty and relative PATH entries from the project", { skip: process.platform === "win32" }, t => {
  const root = mkdtempSync(join(tmpdir(), "project-npm-path-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const cli = realpathSync(npmCli());
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const directory of [root, bin]) {
    symlinkSync(cli, join(directory, "npm"));
    symlinkSync(process.execPath, join(directory, "node"));
  }
  for (const entry of ["", "bin", "./bin"]) {
    t.mock.method(process, "cwd", () => dirname(root));
    const previous = process.env.PATH;
    try {
      process.env.PATH = entry + delimiter + "/usr/bin";
      assert.deepEqual(npmLauncherRuntime(root), { cli, node: realpathSync(process.execPath) });
    } finally {
      if (previous === undefined) delete process.env.PATH;
      else process.env.PATH = previous;
      t.mock.restoreAll();
    }
  }
});

test("Windows lifecycle discovery follows the stock launcher prefix and refuses an unverified shim", t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "release-win-npm-discovery-")));
  t.after(() => removeRuntimeFixture(root));
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const executable = Object.getOwnPropertyDescriptor(process, "execPath")!;
  const path = process.env.PATH!;
  const { MSYSTEM, PATHEXT } = process.env;
  const bin = join(root, "bin");
  const jobLocal = join(root, "job-local/node_modules/.bin");
  const direct = join(root, "job-local/node_modules/npm/bin/npm-cli.js");
  mkdirSync(dirname(direct), { recursive: true });
  mkdirSync(jobLocal);
  writeFileSync(direct, "#!/usr/bin/env node\n");
  writeFileSync(join(jobLocal, "npm"), windowsDirectNpm);
  const local = join(bin, "node_modules/npm/bin/npm-cli.js");
  const prefix = join(root, "prefix with spaces");
  const selected = join(prefix, "node_modules/npm/bin/npm-cli.js");
  for (const cli of [local, selected]) {
    mkdirSync(dirname(cli), { recursive: true });
    writeFileSync(cli, "");
  }
  const launchers = JSON.parse(readFileSync(new URL("fixtures/launchers/npm-11.21.0/templates.json", import.meta.url), "utf8")) as Record<"npm" | "npm.cmd", string>;
  for (const launcher of ["npm", "npm.cmd"] as const) {
    writeFileSync(join(dirname(local), launcher), launchers[launcher]);
    writeFileSync(join(bin, launcher), launchers[launcher]);
  }
  const prefixScript = join(dirname(local), "npm-prefix.js");
  const setPrefix = (value: string) => writeFileSync(prefixScript, "console.log(" + JSON.stringify(value) + ")");
  setPrefix(prefix);
  try {
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    delete process.env.MSYSTEM;
    process.env.PATHEXT = ".CMD;.EXE";
    process.env.PATH = bin;
    const node = join(bin, "node.exe");
    try { linkSync(process.execPath, node); } catch { cpSync(process.execPath, node); chmodSync(node, 0o755); }
    assert.throws(() => npmCli(true), /needs an npm CLI/, "a launcher with another Node path cannot select the probe runtime");
    Object.defineProperty(process, "execPath", { ...executable, value: node });
    process.env.PATH = ["", bin].join(delimiter);
    assert.equal(npmCli(true), selected);
    const bashLauncher = join(bin, "npm");
    writeFileSync(bashLauncher, "opaque Bash launcher");
    writeFileSync(join(bin, "npm.exe"), "opaque native launcher");
    assert.equal(npmCli(true), selected, "native lookup ignores the Bash launcher and uses PATHEXT order");
    process.env.PATHEXT = ".EXE;.CMD";
    assert.throws(() => npmCli(true), /needs an npm CLI/, "an opaque executable earlier in PATHEXT blocks discovery");
    rmSync(join(bin, "npm.exe"));
    process.env.MSYSTEM = "MINGW64";
    assert.throws(() => npmCli(true), /needs an npm CLI/, "Git Bash uses the extensionless launcher");
    writeFileSync(bashLauncher, launchers.npm);
    assert.equal(npmCli(true), selected);
    rmSync(bashLauncher);
    assert.throws(() => npmCli(true), /needs an npm CLI/, "Git Bash skips directories containing only npm.cmd");
    delete process.env.MSYSTEM;
    assert.equal(npmCli(true), selected, "native lookup still uses the stock npm.cmd");
    process.env.MSYSTEM = "MINGW64";
    const batchOnly = join(root, "batch-only");
    mkdirSync(batchOnly);
    writeFileSync(join(batchOnly, "npm.cmd"), "opaque launcher");
    writeFileSync(bashLauncher, launchers.npm);
    process.env.PATH = [batchOnly, bin].join(delimiter);
    assert.equal(npmCli(true), selected, "Git Bash reaches the extensionless launcher in a later directory");
    const exeOnly = join(batchOnly, "npm.exe");
    writeFileSync(exeOnly, "opaque MSYS executable");
    assert.throws(() => npmCli(true), /needs an npm CLI/, "an earlier npm.exe blocks the later stock launcher");
    process.env.PATH = [bin, batchOnly].join(delimiter);
    writeFileSync(join(bin, "npm.exe"), "opaque MSYS executable");
    assert.equal(npmCli(true), selected, "Git Bash prefers a stock extensionless launcher in the same directory");
    rmSync(exeOnly);
    rmSync(join(bin, "npm.exe"));
    rmSync(bashLauncher);
    delete process.env.MSYSTEM;
    const displaced = join(root, "displaced");
    cpSync(join(bin, "node_modules"), join(displaced, "node_modules"), { recursive: true });
    copyFileSync(join(bin, "npm.cmd"), join(displaced, "npm.cmd"));
    process.env.PATH = displaced;
    assert.throws(() => npmCli(true), /needs an npm CLI/, "a relocated batch launcher cannot select another bundled prefix script");
    const adjacent = join(displaced, "node.exe");
    if (platform.value !== "win32") {
      symlinkSync(node, adjacent);
      assert.throws(() => npmCli(true), /needs an npm CLI/, "the same adjacent Node does not authorize a relocated batch launcher");
    }
    process.env.MSYSTEM = "MINGW64";
    copyFileSync(join(dirname(local), "npm"), join(displaced, "npm"));
    if (platform.value !== "win32") {
      assert.equal(npmCli(true), selected, "a relocated Bash launcher can use a verified adjacent Node");
      rmSync(adjacent);
    }
    const otherNode = join(root, "other-node");
    mkdirSync(otherNode);
    writeFileSync(join(otherNode, "node.exe"), "other installation");
    process.env.PATH = [displaced, otherNode, bin].join(delimiter);
    assert.throws(() => npmCli(true), /needs an npm CLI/, "an unverified Bash PATH fallback cannot select the probe runtime");
    process.env.PATH = displaced;
    assert.throws(() => npmCli(true), /needs an npm CLI/, "a stock launcher needs an identifiable Node");
    process.env.PATH = bin;
    writeFileSync(bashLauncher, launchers.npm);
    for (const invalidPrefix of ["", prefix + "\nrelative"]) {
      setPrefix(invalidPrefix);
      assert.throws(() => npmCli(true), /needs an npm CLI/);
    }
    setPrefix(prefix);
    rmSync(selected);
    assert.equal(npmCli(true), local);
    rmSync(local);
    assert.throws(() => npmCli(true), /needs an npm CLI/);
    delete process.env.MSYSTEM;
    writeFileSync(join(bin, "npm.cmd"), "@echo off\r\nexit /b 0\r\n");
    assert.throws(() => npmCli(true), /needs an npm CLI/);
    rmSync(join(bin, "npm.cmd"));
    assert.throws(() => npmCli(true), /needs an npm CLI/);
    writeFileSync(join(bin, "npm.exe"), "");
    assert.throws(() => npmCli(true), /needs an npm CLI/);
    process.env.MSYSTEM = "MINGW64";
    process.env.PATH = [jobLocal, otherNode, bin].join(delimiter);
    assert.throws(() => npmCli(true), /needs an npm CLI/, "a direct launcher cannot rely on an unverified Bash PATH Node");
    const directNode = join(jobLocal, "node.exe");
    try { linkSync(node, directNode); } catch { cpSync(node, directNode); chmodSync(directNode, 0o755); }
    assert.throws(() => npmCli(true), /needs an npm CLI/, "a direct launcher with a different adjacent Node is ambiguous");
    Object.defineProperty(process, "execPath", { ...executable, value: directNode });
    assert.equal(npmCli(true), direct, "a direct launcher with the probe's adjacent Node remains supported");
    const shim = join(jobLocal, "npm");
    const original = readFileSync(shim, "utf8");
    writeFileSync(shim, original.replace("case", "exit 91\ncase"));
    assert.throws(() => npmCli(true), /needs an npm CLI/);
    writeFileSync(shim, original);
    rmSync(direct);
    assert.throws(() => npmCli(true), /needs an npm CLI/);
  } finally {
    Object.defineProperty(process, "execPath", executable);
    Object.defineProperty(process, "platform", platform);
    process.env.PATH = path;
    if (MSYSTEM === undefined) delete process.env.MSYSTEM;
    else process.env.MSYSTEM = MSYSTEM;
    if (PATHEXT === undefined) delete process.env.PATHEXT;
    else process.env.PATHEXT = PATHEXT;
  }
});

test("Round GQ npm's selected interpreter can probe without TypeScript support", { skip: process.platform === "win32" }, t => {
  const root = mkdtempSync(join(tmpdir(), "release-npm-js-probe-"));
  t.after(() => removeRuntimeFixture(root));
  const cli = npmCli();
  const probe = join(workflowToolsRoot, "scripts/project-npm-lifecycle.ts");
  const wrapper = join(root, "node");
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" --no-experimental-strip-types "$@"\n`, { mode: 0o755 });
  symlinkSync(cli, join(root, "npm"));
  writeFileSync(join(root, "package.json"), '{"name":"fixture","workspaces":["child"]}');
  mkdirSync(join(root, "child"));
  writeFileSync(join(root, "child/package.json"), '{"name":"fixture-child"}');
  writeFileSync(join(root, ".npmrc"), "ignore-scripts=true\n");
  const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^npm_config_/i.test(key)));
  const env = { ...base, PATH: [root, base.PATH].join(delimiter), NPM_CONFIG_USERCONFIG: devNull, NPM_CONFIG_GLOBALCONFIG: join(root, "global.npmrc") };
  const run = (extra: NodeJS.ProcessEnv = {}, flags = ["--policy"]) =>
    spawnSync(process.execPath, [probe, ...flags], { cwd: root, env: { ...env, ...extra }, encoding: "utf8" });
  for (const [flags, expected] of [[["--policy"], "false:false"], [[], "false"]] as const) {
    const result = run({}, [...flags]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, expected);
  }
  const direct = run({}, ["--policy", cli]);
  assert.equal(direct.status, 0, direct.stderr);
  assert.equal(direct.stdout, "false:false");
  const override = run({ npm_config_ignore_scripts: "false" });
  assert.equal(override.status, 0, override.stderr);
  assert.equal(override.stdout, "true:false");
  const workspace = run({ npm_config_workspace: "fixture-child" });
  assert.equal(workspace.status, 2, workspace.stderr);
  assert.match(workspace.stderr, /cannot use npm workspace selectors/);
});

test("Round GQ failed npm workers emit the same unknown policy in both probe modes", { skip: process.platform === "win32" }, t => {
  const root = mkdtempSync(join(tmpdir(), "release-npm-failed-probe-"));
  t.after(() => removeRuntimeFixture(root));
  symlinkSync(npmCli(), join(root, "npm"));
  const probe = join(workflowToolsRoot, "scripts/project-npm-lifecycle.ts");
  const options = { cwd: root, env: { ...process.env, PATH: root }, encoding: "utf8" as const };
  for (const body of ["exit 9", "printf 'unexpected policy'"]) {
    writeFileSync(join(root, "node"), "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
    assert.equal(execFileSync(process.execPath, [probe, "--policy"], options), "unknown:unknown");
    assert.equal(execFileSync(process.execPath, [probe], options), "unknown");
  }
});
