/** The committed private release runtime lock must stay above every advisory range the release audit gates on. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { satisfies, valid } from "semver";

const repoRoot = resolve(import.meta.dirname, "..");
const runtimeRoot = resolve(repoRoot, ".github/release-runtime");

interface RuntimeManifest {
  readonly engines: { readonly node: string };
  readonly overrides: Record<string, string>;
}

interface LockedPackage {
  readonly version?: string;
  readonly engines?: { readonly node?: string };
}

interface RuntimeLock {
  readonly packages: Record<string, LockedPackage>;
}

/** Read the committed private runtime manifest and lock, the exact bytes CI installs and audits. */
function readRuntimeContract(): { manifest: RuntimeManifest; lock: RuntimeLock } {
  return {
    manifest: JSON.parse(readFileSync(resolve(runtimeRoot, "package.json"), "utf8")) as RuntimeManifest,
    lock: JSON.parse(readFileSync(resolve(runtimeRoot, "package-lock.json"), "utf8")) as RuntimeLock,
  };
}

test("the private release runtime lock resolves above every advisory range the release audit gates on", () => {
  const { manifest, lock } = readRuntimeContract();
  const floors = { glob: "14.0.6", minimatch: "11.0.8" } as const;
  for (const [name, floor] of Object.entries(floors)) {
    const locked = lock.packages[`node_modules/${name}`]?.version ?? "";
    assert.ok(valid(locked) !== null, `${name} must resolve to an exact version in the committed lock`);
    assert.ok(satisfies(locked, `>=${floor}`), `${name}@${locked} stays inside the advisory range at or below ${floor}`);
  }
  // cacache declares glob ^13.0.0, whose whole 13.0.5+ line is vulnerable; the exact
  // override is the mechanism that lifts the private graph onto the fixed 14.x line.
  assert.ok(valid(manifest.overrides.glob ?? "") !== null, "the glob override must stay an exact pinned version");
  assert.equal(lock.packages["node_modules/glob"]?.version, manifest.overrides.glob, "the locked glob must match the override pin");
  assert.ok(
    satisfies(lock.packages["node_modules/minimatch"]?.version ?? "", manifest.overrides.minimatch ?? ""),
    "the locked minimatch must satisfy the manifest override range",
  );
});

test("every private runtime dependency still accepts the supported Node floor", () => {
  const { manifest, lock } = readRuntimeContract();
  const floor = manifest.engines.node.replace(/^>=/, "");
  assert.ok(valid(floor) !== null, `the private runtime must declare a concrete Node floor, got ${manifest.engines.node}`);
  for (const [path, entry] of Object.entries(lock.packages)) {
    const engines = entry.engines?.node;
    if (engines === undefined) continue;
    assert.ok(satisfies(floor, engines), `${path || "the runtime manifest"} requires ${engines}, which excludes the supported Node ${floor}`);
  }
});

test("the release tools audit keeps its committed threshold", () => {
  const scripts = (JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts;
  assert.equal(
    scripts["audit:release-tools"],
    "npm --prefix .github/release-runtime audit --package-lock-only --omit=dev --ignore-scripts",
    "the audit must keep auditing the committed private lock at its unchanged threshold",
  );
});
