/** Exercise the post-install verifier with local Bun installs and a real PM CLI. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { spawnSync } from "../subprocess.ts";
import { testTime } from "./support/time.ts";

const verifier = resolve(import.meta.dirname, "../scripts/verify-bun-install.ts");
const pinnedCli = resolve(import.meta.dirname, "../node_modules/@unbrained/pm-cli");
const name = "@fixture/release-artifact";
const version = "1.2.3";
const module = 'console.log("library entry ran"); export const value = 42;';

/** Install a synthetic package with Bun in a separate, non-git consumer. */
function fixture(t: TestContext, manifest: object, files: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "pm-ops-bun-verifier-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pkg = join(root, "artifact");
  const cwd = join(root, "consumer");
  const home = join(root, "home");
  for (const dir of [pkg, cwd, home]) mkdirSync(dir);
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name, version, type: "module", ...manifest }));
  writeFileSync(join(cwd, "package.json"), '{"name":"fixture-consumer","private":true}');
  for (const [file, contents] of Object.entries(files)) {
    const path = join(pkg, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents, { mode: 0o755 });
  }
  const env = {
    PATH: process.env.PATH,
    NODE_OPTIONS: process.env.NODE_OPTIONS,
    NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
    HOME: home,
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    NPM_CONFIG_USERCONFIG: devNull,
    BUN_INSTALL_CACHE_DIR: join(root, "bun-cache"),
    PM_TELEMETRY_DISABLED: "1",
    PM_SENTRY_DISABLED: "1",
  };
  const packed = spawnSync("bun", ["pm", "pack", "--ignore-scripts", "--filename", "artifact.tgz"], {
    cwd: pkg, env, encoding: "utf8", timeout: 30_000,
  });
  assert.equal(packed.status, 0, packed.stderr);
  const installed = spawnSync("bun", ["add", "--ignore-scripts", "../artifact/artifact.tgz"], { cwd, env, encoding: "utf8", timeout: 30_000 });
  assert.equal(installed.status, 0, installed.stderr);
  const tracker = join(cwd, ".agents", "pm");
  return {
    tracker,
    packageDir: join(cwd, "node_modules", ...name.split("/")),
    /** Expose the repository's exact PM pin as the fixture's consumer CLI. */
    usePm() {
      const scope = join(cwd, "node_modules", "@unbrained");
      mkdirSync(scope, { recursive: true });
      symlinkSync(pinnedCli, join(scope, "pm-cli"), "junction");
    },
    /** Execute the real verifier from the installed consumer. */
    verify(...args: string[]) {
      return spawnSync(process.execPath, [verifier, ...args], { cwd, env, encoding: "utf8", timeout: testTime(120_000) });
    },
  };
}

test("Bun loads the exact library export with no project PM CLI or tracker", (t) => {
  const lib = fixture(t, { exports: "./index.js", pm: { docs: ["README.md"] } }, { "index.js": module });
  const result = lib.verify(name, version);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /library entry ran/);
  assert.match(result.stdout, /1\.2\.3 with a Bun library smoke check/);
  assert.equal(existsSync(lib.tracker), false);
});

test("Bun-loaded standalone artifacts can smoke-test a JavaScript bin without a shebang or shim", (t) => {
  const cli = fixture(t, { bin: "./cli.js" }, {
    "cli.js": 'if (process.argv[2] !== "--help") process.exit(1); console.log("standalone help ran");',
  });
  const result = cli.verify(name, version, "--bin", "release-artifact");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /standalone help ran/);
  assert.equal(existsSync(cli.tracker), false);
  const missing = cli.verify(name, version, "--bin", "other");
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /^bun-library-smoke: Error: No bin entry declared for other/m);
});

test("standalone smoke uses Bun for an extensionless Node script and preserves direct executable launch", (t) => {
  const cli = fixture(t, { bin: { script: "./script", direct: "./direct" } }, {
    script: '#!/usr/bin/env node\nif (!globalThis.Bun || process.argv[2] !== "--help") process.exit(1); console.log("extensionless help ran");',
    direct: '#!/bin/sh\n[ "$1" = "--help" ] || exit 1\nprintf "direct executable ran\\n"\n',
  });
  for (const [binary, marker] of [["script", /extensionless help ran/], ["direct", /direct executable ran/]] as const) {
    const result = cli.verify(name, version, "--bin", binary);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, marker);
  }
});

test("the executable must be declared by and contained in the installed artifact", (t) => {
  const cli = fixture(t, {}, { "index.js": module });
  const manifest = join(cli.packageDir, "package.json");
  const missing = cli.verify(name, version, "--bin", "toString");
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /No bin entry declared/);
  writeFileSync(manifest, JSON.stringify({ name, version, bin: 42 }));
  const invalid = cli.verify(name, version, "--bin", "other");
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /No bin entry declared/);
  writeFileSync(manifest, JSON.stringify({ name, version, bin: { unsafe: "../../.." } }));
  const result = cli.verify(name, version, "--bin", "unsafe");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^bun-library-smoke: Error: Bin entry unsafe must resolve to a file inside/m);
});

test("a valid PM extension activates and passes strict health in a plain directory", (t) => {
  const extension = fixture(t, { pm: { extensions: ["."] } }, {
    "manifest.json": JSON.stringify({ name, version, entry: "./extension.js", capabilities: [], pm_min_version: "2026.11.24" }),
    "extension.js": "export default { name: 'fixture-extension', activate() {} };",
  });
  extension.usePm();
  const result = extension.verify(name, version);
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
  assert.match(result.stdout, /"ok": true[\s\S]*1\.2\.3 with PM activation/);
  assert.ok(existsSync(join(extension.tracker, "extensions", ".managed-extensions.json")));
});

test("a conventional extension reaches activation without package.json PM metadata", (t) => {
  const extension = fixture(t, { main: "./index.js" }, {
    "index.js": module,
    "extensions/conventional/manifest.json": JSON.stringify({ name: "conventional", version, entry: "./missing.js" }),
  });
  extension.usePm();
  const result = extension.verify(name, version);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^pm-activation:/m);
  assert.ok(existsSync(extension.tracker));
  assert.doesNotMatch(result.stdout, /library entry ran/);
});

test("a declared extension retains the missing-manifest error even with a working library export", (t) => {
  const broken = fixture(t, { exports: "./index.js", pm: { extensions: ["."] } }, { "index.js": module });
  broken.usePm();
  const result = broken.verify(name, version);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unable to locate a pm extension manifest/);
  assert.match(result.stderr, /^pm-activation: Error: Command failed: bun/m);
  assert.doesNotMatch(result.stdout, /library entry ran/);
});

test("a failed import after a successful install reports a library smoke failure", (t) => {
  const broken = fixture(t, { main: "./index.js" }, { "index.js": 'throw new Error("fixture import failed");' });
  const result = broken.verify(name, version);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /fixture import failed/);
  assert.match(result.stderr, /^bun-library-smoke: Error: Command failed: bun/m);
  assert.equal(existsSync(broken.tracker), false);
});

test("missing installs, wrong versions and ranges are refused before the library runs", (t) => {
  const lib = fixture(t, { main: "./index.js" }, { "index.js": module });
  for (const [args, diagnostic] of [
    [["not-installed", version], /ENOENT/],
    [[name, "1.2.4"], /Installed manifest does not match/],
    [[name, "^1.2.3"], /Usage/],
    [[], /Usage/],
    [["../invalid", version], /Usage/],
    [[name], /Usage/],
    [[name, version, "--unknown"], /Usage/],
    [[name, version, "--bin"], /Usage/],
    [[name, version, "--bin", "cli", "extra"], /Usage/],
  ] as const) {
    const result = lib.verify(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^bun-install:/m);
    assert.match(result.stderr, diagnostic);
    assert.doesNotMatch(result.stdout, /library entry ran/);
  }
  for (const badManifest of ["null", JSON.stringify({ name: "wrong", version })]) {
    writeFileSync(join(lib.packageDir, "package.json"), badManifest);
    const result = lib.verify(name, version);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^bun-install: Error: Installed manifest does not match/m);
  }
});
