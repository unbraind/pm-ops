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
  readonly dependencies?: Record<string, string>;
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

/** The last affected version of each package: every resolution in the private release runtime, root or nested, must stay above it. */
const LAST_AFFECTED = { glob: "15.0.13", minimatch: "11.0.24" } as const;

/** Report every glob or minimatch resolution in the lock that stays inside its advisory range, walking every entry so a nested vulnerable copy cannot pass behind a safe root entry. */
function resolutionsBelowFloors(lock: RuntimeLock): string[] {
  const offenders: string[] = [];
  for (const [path, entry] of Object.entries(lock.packages)) {
    for (const [name, floor] of Object.entries(LAST_AFFECTED)) {
      if (path !== `node_modules/${name}` && !path.endsWith(`/node_modules/${name}`)) continue;
      const version = entry.version ?? "";
      if (valid(version) === null) offenders.push(`${path} resolves ${version || "no version"}, not an exact version`);
      else if (!satisfies(version, `>${floor}`)) offenders.push(`${path}@${version} stays inside the advisory range at or below ${floor}`);
    }
  }
  return offenders;
}

test("the private release runtime lock resolves above every advisory range the release audit gates on", () => {
  const { manifest, lock } = readRuntimeContract();
  assert.deepEqual(resolutionsBelowFloors(lock), [], "every glob and minimatch resolution, root or nested, must clear its advisory floor");
  // cacache declares glob ^13.0.0, and every 13.x and 14.x is vulnerable; the exact
  // override is the mechanism that lifts the private graph onto the fixed 15.x line.
  assert.ok(valid(manifest.overrides.glob ?? "") !== null, "the glob override must stay an exact pinned version");
  assert.equal(lock.packages["node_modules/glob"]?.version, manifest.overrides.glob, "the locked glob must match the override pin");
  assert.ok(
    satisfies(lock.packages["node_modules/minimatch"]?.version ?? "", manifest.overrides.minimatch ?? ""),
    "the locked minimatch must satisfy the manifest override range",
  );
  assert.ok(
    satisfies(lock.packages["node_modules/minimatch"]?.version ?? "", lock.packages["node_modules/glob"]?.dependencies?.minimatch ?? ""),
    "the locked minimatch must be one that the locked glob asks for",
  );
});

test("a nested vulnerable resolution is refused even when every root entry clears its floor", () => {
  const lock = {
    packages: {
      "node_modules/glob": { version: "15.0.14" },
      "node_modules/minimatch": { version: "11.0.25" },
      "node_modules/globber": { version: "0.0.1" },
      "node_modules/cacache/node_modules/glob": { version: "14.0.7" },
      "node_modules/tuf-js/node_modules/glob": { version: "15.0.13" },
      "node_modules/sigstore/node_modules/minimatch": { version: "11.0.5" },
    },
  } as const satisfies RuntimeLock;
  assert.deepEqual(resolutionsBelowFloors(lock), [
    "node_modules/cacache/node_modules/glob@14.0.7 stays inside the advisory range at or below 15.0.13",
    "node_modules/tuf-js/node_modules/glob@15.0.13 stays inside the advisory range at or below 15.0.13",
    "node_modules/sigstore/node_modules/minimatch@11.0.5 stays inside the advisory range at or below 11.0.24",
  ], "the walk must name the nested copies while the safe root entries and the differently-named package stay unflagged");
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
