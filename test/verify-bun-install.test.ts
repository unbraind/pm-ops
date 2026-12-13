/** Exercise the post-install verifier with local Bun installs and a real PM CLI. */
import { scratchFaultEnv, scratchFaultPreload, scratchWriterModule } from "./support/release-scratch.ts";
import { scratchRemovalOptions } from "./support/scratch.ts";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  t.after(() => rmSync(root, scratchRemovalOptions));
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
    ...(process.platform === "win32" ? {
      SystemRoot: process.env.SystemRoot,
      ComSpec: process.env.ComSpec,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      USERPROFILE: home,
    } : {}),
  };
  const packed = spawnSync("bun", ["pm", "pack", "--ignore-scripts", "--filename", "artifact.tgz"], {
    cwd: pkg, env, encoding: "utf8", timeout: 30_000,
  });
  assert.equal(packed.status, 0, packed.stderr);
  const installed = spawnSync("bun", ["add", "--ignore-scripts", "../artifact/artifact.tgz"], { cwd, env, encoding: "utf8", timeout: 30_000 });
  assert.equal(installed.status, 0, installed.stderr);
  const tracker = join(cwd, ".agents", "pm");
  return {
    cwd,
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
    /** Fault only this verifier's owned probe, while using the actual installed entry point. */
    verifyWithScratchFault(mode: string, status: number) {
      const scratch = mkdirSync(join(root, `scratch-${mode}-${status}`), { recursive: true })!;
      writeFileSync(join(scratch, "peer"), "unrelated");
      const result = spawnSync(process.execPath, ["--import", scratchFaultPreload, verifier, name, version], {
        cwd, encoding: "utf8", timeout: testTime(30_000),
        env: {
          ...env, ...scratchFaultEnv("pm-ops-bun-smoke-", mode, scratch),
          TMPDIR: scratch, TMP: scratch, TEMP: scratch, SMOKE_STATUS: String(status),
        },
      });
      return { result, scratch };
    },
  };
}

/** Execute the installed PM CLI activation path with the pinned fixture host. */
function verifyActivation(extension: ReturnType<typeof fixture>) {
  extension.usePm();
  return extension.verify(name, version);
}

/** Confirm discovery reaches the failing extension after initializing its tracker. */
function assertActivationFailsAfterInit(extension: ReturnType<typeof fixture>): void {
  const result = verifyActivation(extension);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^pm-activation:/m);
  assert.ok(existsSync(extension.tracker));
  assert.doesNotMatch(result.stdout, /library entry ran/);
}

test("Bun loads the exact library export with no project PM CLI or tracker", (t) => {
  const lib = fixture(t, { exports: "./index.js", pm: { docs: ["README.md"] } }, { "index.js": module });
  const result = lib.verify(name, version);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /library entry ran/);
  assert.match(result.stdout, /1\.2\.3 with a Bun library smoke check/);
  assert.equal(existsSync(lib.tracker), false);
});

test("ordinary root and convention-directory asset manifests stay on the library path", (t) => {
  const lib = fixture(t, { exports: "./index.js" }, {
    "index.js": module,
    "manifest.json": JSON.stringify({ name: "Web app", version, manifest_version: 3, permissions: [], icons: [] }),
    "extensions/assets/manifest.json": JSON.stringify({ name: "Assets", entry: "icons.svg" }),
    "extensions/opaque/manifest.json": "asset compiler metadata",
    "extensions/null/manifest.json": "null",
    "extensions/string/manifest.json": '"asset metadata"',
    "extensions/NOTICE": "This directory contains library assets.",
    "extensions/plain/README.txt": "No manifest here.",
    ".custom/pm-extensions": "An ordinary file at a conventional directory path.",
  });
  const result = lib.verify(name, version);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /library entry ran/);
  assert.equal(existsSync(lib.tracker), false);
});

test("library verification ignores unrelated PM metadata without an extension declaration", (t) => {
  const lib = fixture(t, { pm: "library build label", exports: "./index.js" }, { "index.js": module });
  for (const pm of ["library build label", false, null, [], { docs: false }, { extensions: null }, { extensions: [] }]) {
    writeFileSync(join(lib.packageDir, "package.json"), JSON.stringify({ name, version, pm, exports: "./index.js", type: "module" }));
    const smoke = lib.verify(name, version);
    assert.equal(smoke.status, 0, smoke.stderr);
    assert.match(smoke.stdout, /library entry ran/);
    assert.equal(existsSync(lib.tracker), false);
  }
});

test("broken manifests with PM intent fail activation despite a working library export", (t) => {
  for (const [path, fields] of [
    ["manifest.json", { name, version, pm_min_version: "2026.11.24" }],
    ["extensions/broken/manifest.json", { name, entry: "./index.js", pm_max_version: null }],
    ["extensions/broken/manifest.json", { name, version, entry: false }],
  ] as const) {
    const extension = fixture(t, { exports: "./index.js" }, { [path]: JSON.stringify(fields), "index.js": module });
    assertActivationFailsAfterInit(extension);
  }
});

test("extension discovery rejects ambiguous or escaping sources and preserves explicit activation", (t) => {
  const ambiguous = fixture(t, { main: "./index.js" }, {
    "index.js": module,
    "extensions/one/manifest.json": JSON.stringify({ name: "one", version, entry: "./one.js" }),
    "extensions/two/manifest.json": JSON.stringify({ name: "two", version, entry: "./two.js" }),
  });
  const multiple = ambiguous.verify(name, version);
  assert.equal(multiple.status, 1);
  assert.match(multiple.stderr, /^pm-activation:.*multiple PM extension manifests/m);
  assert.equal(existsSync(ambiguous.tracker), false);

  const files = { "manifest.json": '{"icons":[]}', "index.js": module };
  const escaped = fixture(t, { pm: { extensions: ["../sibling"] } }, files);
  const invalid = escaped.verify(name, version);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /^pm-activation:.*outside the installed package/m);

  const declared = fixture(t, { pm: { extensions: ["."] } }, files);
  declared.usePm();
  const activated = declared.verify(name, version);
  assert.equal(activated.status, 1);
  assert.match(activated.stderr, /Extension manifest .* is invalid/);
  assert.ok(existsSync(declared.tracker));
  assert.doesNotMatch(activated.stdout, /library entry ran/);

  for (const [path, assets] of [
    ["missing", files], ["extensions", { "extensions/assets/manifest.json": '{"icons":[]}', "index.js": module }],
  ] as const) {
    const missing = fixture(t, { pm: { extensions: [path] } }, assets);
    const absent = missing.verify(name, version);
    assert.equal(absent.status, 1);
    assert.match(absent.stderr, /^pm-activation:.*Unable to locate a pm extension manifest/m);
    assert.equal(existsSync(missing.tracker), false);
  }

  for (const extensions of [false, ["  "], ["extensions/*"], ["!extensions"]]) {
    const invalidDeclaration = fixture(t, { pm: { extensions }, main: "./index.js" }, { "index.js": module });
    const result = invalidDeclaration.verify(name, version);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^pm-activation:.*(?:string paths|concrete extension paths)/m);
    assert.equal(existsSync(invalidDeclaration.tracker), false);
  }
});

test("a root asset manifest cannot hide a real conventional or declared extension", (t) => {
  for (const [metadata, rootAsset] of [
    [{}, true], [{ pm: { extensions: ["extensions/real"] } }, true],
    [{ pm: { extensions: ["extensions"] } }, true], [{ pm: { extensions: ["extensions/real"] } }, false],
    [{ pm: { extensions: " extensions " } }, false],
  ] as const) {
    const extension = fixture(t, metadata, {
      ...(rootAsset ? { "manifest.json": JSON.stringify({ name: "Web app", start_url: "/" }) } : {}),
      "extensions/assets/manifest.json": JSON.stringify({ icons: [] }),
      "extensions/real/manifest.json": JSON.stringify({ name: "nested-extension", version, entry: "./extension.js", pm_min_version: "2026.11.24" }),
      "extensions/real/extension.js": "export default { name: 'nested-extension', activate() {} };",
    });
    const result = verifyActivation(extension);
    assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
    assert.match(result.stdout, /1\.2\.3 with PM activation/);
    assert.ok(existsSync(join(extension.tracker, "extensions", "nested-extension", "manifest.json")));
  }
});

test("declared activation sources cannot escape the installed package through links", (t) => {
  for (const [path, rootManifest] of [["external", false], ["manifest.json", false], ["external", true]] as const) {
    const files: Record<string, string> = rootManifest ? {
      "manifest.json": JSON.stringify({ name, version, entry: "./index.js" }),
      "index.js": module,
    } : {};
    const extension = fixture(t, { pm: { extensions: ["external"] } }, files);
    const outside = join(extension.cwd, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "manifest.json"), JSON.stringify({ name: "outside", version, entry: "./index.js" }));
    symlinkSync(outside, join(extension.packageDir, path), "junction");
    const result = extension.verify(name, version);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^pm-activation:.*resolves outside the installed package/m);
    assert.equal(existsSync(extension.tracker), false);
  }
});

test("a root extension still rejects declared paths that escape lexically", (t) => {
  const extension = fixture(t, { pm: { extensions: [".", "../outside"] } }, {
    "manifest.json": JSON.stringify({ name, version, entry: "./index.js" }),
    "index.js": module,
  });
  const invalid = extension.verify(name, version);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /^pm-activation:.*Declared extension path resolves outside the installed package/m);
  assert.equal(existsSync(extension.tracker), false);
});

test("an undeclared root manifest with PM identity and entry still activates", (t) => {
  const extension = fixture(t, { main: "./index.js" }, {
    "index.js": module,
    "manifest.json": JSON.stringify({ name: "root-extension", version, entry: "./missing.js" }),
  });
  assertActivationFailsAfterInit(extension);
});

test("consumer aliases cannot replace the installed Bun export with a successful decoy", (t) => {
  const lib = fixture(t, { exports: { bun: "./index.js", import: "./decoy.js", require: "./decoy.js" } }, {
    "index.js": 'throw new Error("installed Bun export ran");',
    "decoy.js": module,
  });
  writeFileSync(join(lib.cwd, "outside.js"), module);
  for (const alias of ["./outside.js", `./node_modules/${name}/decoy.js`]) {
    writeFileSync(join(lib.cwd, "tsconfig.json"), JSON.stringify({ compilerOptions: { paths: { [name]: [alias] } } }));
    const result = lib.verify(name, version);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /installed Bun export ran/);
    assert.match(result.stderr, /^bun-library-smoke:/m);
    assert.doesNotMatch(result.stdout, /library entry ran|Verified/);
  }
});

test("a canonical Bun entry outside the verified package never runs", (t) => {
  const lib = fixture(t, { exports: "./nested/index.js" });
  const outside = join(lib.cwd, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "index.js"), module);
  symlinkSync(outside, join(lib.packageDir, "nested"), "junction");
  const result = lib.verify(name, version);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^bun-library-smoke:.*resolves outside the installed package/m);
  assert.doesNotMatch(result.stdout, /library entry ran|Verified/);
});

test("exact SemVer build identifiers survive validation and remain part of identity", (t) => {
  const built = "1.2.3-rc.2+001.Build.7";
  const lib = fixture(t, { version: built, exports: "./index.js" }, { "index.js": module });
  const result = lib.verify(name, built);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /1\.2\.3-rc\.2\+001\.Build\.7 with a Bun library smoke check/);
  for (const other of ["1.2.3-rc.2", "1.2.3-rc.2+001.build.7", "1.2.3-rc.2+001.Build.8"]) {
    const mismatch = lib.verify(name, other);
    assert.equal(mismatch.status, 1);
    assert.match(mismatch.stderr, /^bun-install: Error: Installed manifest does not match/m);
    assert.doesNotMatch(mismatch.stdout, /library entry ran/);
  }
  for (const invalid of [`v${built}`, `${built}.`, ` ${built}`]) {
    const rejected = lib.verify(name, invalid);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /^bun-install: Error: Usage/m);
  }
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
  const windows = process.platform === "win32";
  const direct = windows ? "direct.exe" : "direct";
  const cli = fixture(t, { bin: { script: "./script", direct: `./${direct}` } }, {
    script: '#!/usr/bin/env node\nif (!globalThis.Bun || process.argv[2] !== "--help") process.exit(1); console.log("extensionless help ran");',
    [direct]: '#!/bin/sh\n[ "$1" = "--help" ] || exit 1\nprintf "direct executable ran\\n"\n',
  });
  if (windows) copyFileSync(process.execPath, join(cli.packageDir, direct));
  const directMarker = windows ? /Usage: node/ : /direct executable ran/;
  for (const [binary, marker] of [["script", /extensionless help ran/], ["direct", directMarker]] as const) {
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
  const extension = fixture(t, { pm: { extensions: [".", "assets"] } }, {
    "manifest.json": JSON.stringify({ name, version, entry: "./extension.js", capabilities: [], pm_min_version: "2026.11.24" }),
    "extension.js": "export default { name: 'fixture-extension', activate() {} };",
    "assets/README.txt": "A declared container without any manifests.",
  });
  const result = verifyActivation(extension);
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
  assert.match(result.stdout, /"ok": true[\s\S]*1\.2\.3 with PM activation/);
  assert.ok(existsSync(join(extension.tracker, "extensions", ".managed-extensions.json")));
});

test("a conventional extension reaches activation without package.json PM metadata", (t) => {
  const extension = fixture(t, { main: "./index.js" }, {
    "index.js": module,
    "extensions/conventional/manifest.json": JSON.stringify({ name: "conventional", version, entry: "./missing.js" }),
  });
  assertActivationFailsAfterInit(extension);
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

test("Bun smoke rewalks scratch after a detached import writer and preserves the import failure", (t) => {
  const lib = fixture(t, { exports: "./index.js" }, { "index.js": `
    import { startScratchWriter } from ${JSON.stringify(scratchWriterModule)};
    if (process.env.PM_TEST_SCRATCH_MODE === "late") startScratchWriter(process.cwd());
    if (process.env.SMOKE_STATUS !== "0") console.error("original import diagnostic");
    process.exitCode = Number(process.env.SMOKE_STATUS);
  ` });
  for (const [mode, status, expected, attempts] of [
    ["late", 0, 0, 2], ["late", 23, 23, 2], ["EACCES", 23, 23, 1], ["EACCES", 0, 1, 1],
  ] as const) {
    const { result, scratch } = lib.verifyWithScratchFault(mode, status);
    assert.ifError(result.error);
    assert.equal(result.status, expected, result.stderr);
    assert.equal(result.stderr.match(/owned scratch removal attempt/g)?.length, attempts);
    if (status) assert.match(result.stderr, /original import diagnostic[\s\S]*owned scratch removal attempt[\s\S]*bun-library-smoke: Error: Command failed/);
    if (mode === "late") {
      assert.match(result.stderr, /real late write caused ENOTEMPTY/);
      assert.equal(readdirSync(scratch).some(path => /^pm-ops-bun-smoke-\w+$/.test(path)), false);
    } else if (status === 0) {
      assert.match(result.stderr, /bun-library-smoke: Error: fixture scratch removal failed/);
      assert.doesNotMatch(result.stdout, /with a Bun library smoke check/);
    }
    assert.equal(readFileSync(join(scratch, "peer"), "utf8"), "unrelated");
    assert.ok(existsSync(join(lib.packageDir, "index.js")), "cleanup cannot follow the probe's module junction");
  }
});
