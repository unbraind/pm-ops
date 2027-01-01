import { scratchRemovalOptions, scratchTelemetryOff } from "./support/scratch.ts";
import assert from "node:assert/strict";
import test, { before, after } from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, readdirSync, chmodSync, symlinkSync } from "node:fs";
import { devNull, homedir, tmpdir } from "node:os";
import { basename, delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "../subprocess.ts";
import { createExtensionTestHarness, type ExtensionTestHarness } from "@unbrained/pm-cli/sdk/testing";
import type { FlagDefinition } from "@unbrained/pm-cli/sdk/authoring";
import { listMergeReceipts, markMergeReceiptReconciled, runMergeReconcile } from "@unbrained/pm-cli/sdk/merge";
import { decode, encode } from "@toon-format/toon";

import { runCmd } from "./command-test-helpers.ts";
import extension, { disambiguateRepoLabels, receiptPreferredSide, renderMergeReceiptsMarkdown } from "../index.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Mirror of the SDK's ExtensionCapability union, defined locally so the
 * manifest can be typed without importing a non-exported internal type. */
type ExtensionCapability = "commands" | "renderers" | "hooks" | "schema" | "importers" | "search" | "parser" | "preflight" | "services";

/** Rendered output marker (json/markdown format without --output). */
interface RenderedResult {
  pmOpsRendered: true;
  output: string;
}

/** Written-to-file result (when --output is used). */
interface WrittenResult {
  written_to: string;
  format: string;
}

// --- Scan ---
interface ScanRepo {
  name: string;
  path: string;
  strict_ts: boolean;
  has_changelog: boolean;
  has_release_workflow: boolean;
  has_ci: boolean;
  has_pm_changelog: boolean;
  self_hosts_pm_changelog: boolean;
  pm_workspace: boolean;
  audit_critical: number | null;
  outdated_count: number | null;
  ready: boolean;
  errors: string[];
  open_prs: number | null;
  open_issues: number | null;
}
interface ScanResult {
  repos: ScanRepo[];
  summary: { total: number; ready: number; not_ready: number };
}

// --- Policy ---
interface PolicyCheck {
  id: string;
  pass: boolean;
  message: string;
  details?: string[];
}
interface PolicyRepo {
  name: string;
  path: string;
  checks: PolicyCheck[];
}
interface PolicyResult {
  repos: PolicyRepo[];
  summary: { total: number; passed: number; failed: number; by_severity: { error: number; warning: number; info: number } };
}

// --- Verify-release ---
interface VerifyCheck {
  name: string;
  pass: boolean;
  duration_ms: number;
  error?: string;
}
interface VerifyRepo {
  name?: string;
  path: string;
  checks: VerifyCheck[];
  failed: number;
}
interface VerifyResult {
  repos: VerifyRepo[];
  summary: { passed: number; failed: number; total: number };
}

// --- Report ---
interface ReportResult {
  scan: ScanResult;
  policy: PolicyResult;
  release?: VerifyResult;
}

// --- Status ---
interface StatusRepo {
  name: string | null;
  ready: boolean;
  issues: string[];
}
interface StatusResult {
  repos: StatusRepo[];
  summary: { total: number; ready: number; not_ready: number; total_issues: number };
}

// --- Outdated ---
interface OutdatedResult {
  repos: Array<{ name: string | null; count: number | null; error?: string; outdated: Array<{ name: string; current: string; wanted: string; latest: string; type: string }> }>;
  summary: { total: number; total_outdated: number; repos_with_outdated: number };
}

// --- Audit ---
interface AuditResult {
  repos: Array<{ path: string; name: string | null; critical: number | null; high: number | null; moderate: number | null; low: number | null; total: number | null; ok: boolean }>;
  summary: { total: number; clean: number; unknown: number; total_critical: number; total_high: number };
}

// --- Metrics ---
interface MetricsRepo {
  path: string;
  available: boolean;
  repo: string;
  status_counts: Record<string, number>;
  blocked: number | null;
  cycle_time_p50_seconds: number | null;
  cycle_time_p90_seconds: number | null;
}
interface MetricsResult {
  repos: MetricsRepo[];
  repos_scanned: number;
  generated_at: string;
}

// --- Merge-receipts ---
interface MergeReceiptDecision {
  field: string;
  retained: unknown;
  discarded: unknown;
}
interface MergeReceiptView {
  id: string;
  item_id: string;
  item_path: string;
  item_path_raw: string;
  state: string;
  preferred: string;
  decisions: MergeReceiptDecision[];
}
interface RepoMergeReceipts {
  path: string;
  name: string | null;
  available: boolean;
  driver: { status: string; missing_keys: string[]; drifted_keys: string[] } | null;
  fence: { status: string; missing_patterns: string[]; stale_patterns: string[] } | null;
  receipts: MergeReceiptView[];
  pending_count: number;
  reconciled_count: number;
}
interface MergeReceiptsResult {
  repos: RepoMergeReceipts[];
  summary: {
    total: number;
    with_pending: number;
    total_pending: number;
    total_reconciled: number;
    missing_driver: number;
    missing_fence: number;
    drifted_driver: number;
    drifted_fence: number;
    unprotected_fence: number;
  };
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf-8")) as {
  capabilities: readonly ExtensionCapability[];
};
const OPS_COMMANDS = ["ops scan", "ops policy", "ops verify-release", "ops report", "ops status", "ops outdated", "ops audit", "ops metrics", "ops merge-receipts", "ops docstrings"] as const;

// Real fleet paths used for local real-data testing. CI and other developers
// can set PM_OPS_TEST_REPOS to opt into the same checks with their own paths.
const REAL_REPOS = (process.env.PM_OPS_TEST_REPOS ?? "")
  .split(/[,:]/)
  .map((entry) => entry.trim())
  .filter(Boolean);
const REAL_REPOS_AVAILABLE = REAL_REPOS.length >= 2 && REAL_REPOS.every((p) => existsSync(join(p, "package.json")));

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

function createAuditFailureBin(name: string, includeGh = false, mode: "json" | "stderr" | "success" = "json"): string {
  const bin = join(tmpRoot, name);
  mkdirSync(bin, { recursive: true });
  if (process.platform === "win32") {
    const auditFailure = mode === "json" ? 'echo {"error":{"code":"EAI_AGAIN","summary":"registry unavailable"}}' : "echo non-JSON audit failure 1>&2";
    const npmBody = mode === "success"
      ? `@echo off
if "%~1"=="outdated" (
  if "%PM_OPS_FAKE_SCENARIO%"=="outdated" (echo {"example":{"current":"1.0.0","wanted":"1.1.0","latest":"2.0.0","type":"dependencies"}} & exit /b 1)
  if "%PM_OPS_FAKE_SCENARIO%"=="outdated-defaults" (echo {"example":{}} & exit /b 1)
  if "%PM_OPS_FAKE_SCENARIO%"=="outdated-error" (echo npm error code EFAIL 1>&2 & echo npm error fleet unavailable 1>&2 & exit /b 2)
  if "%PM_OPS_FAKE_SCENARIO%"=="outdated-code" (echo npm error code ECODE 1>&2 & exit /b 2)
  if "%PM_OPS_FAKE_SCENARIO%"=="outdated-invalid-fail" (echo not-json & exit /b 1)
  echo not-json & exit /b 0
)
  if "%~1"=="audit" (
  if "%PM_OPS_FAKE_SCENARIO%"=="audit-vulns" (echo {"metadata":{"vulnerabilities":{"critical":1,"high":2,"moderate":3,"low":4,"total":10}}} & exit /b 1)
  if "%PM_OPS_FAKE_SCENARIO%"=="audit-empty" (echo {"metadata":{"vulnerabilities":{}}} & exit /b 0)
  if "%PM_OPS_FAKE_SCENARIO%"=="audit-string" (echo {"error":"registry unavailable"} & exit /b 1)
  if "%PM_OPS_FAKE_SCENARIO%"=="audit-object-empty" (echo {"error":{}} & exit /b 1)
  echo {} & exit /b 1
)
exit /b 1
`
      : `@echo off\nif "%~1"=="outdated" (echo {} & exit /b 0)\nif "%~1"=="audit" (${auditFailure} & exit /b 1)\nexit /b 1\n`;
    writeFileSync(join(bin, "npm.cmd"), npmBody);
    if (includeGh) writeFileSync(join(bin, "gh.cmd"), mode === "success"
      ? `@echo off
if "%~1"=="repo" (if "%PM_OPS_FAKE_SCENARIO%"=="gh-fail" exit /b 1)
if "%~1"=="repo" (if "%PM_OPS_FAKE_SCENARIO%"=="gh-invalid" (echo maybe) else (if "%PM_OPS_FAKE_SCENARIO%"=="private" (echo true) else (echo false)))
if "%~1"=="pr" (if "%PM_OPS_FAKE_SCENARIO%"=="gh-fail" (exit /b 1) else (if "%PM_OPS_FAKE_SCENARIO%"=="gh-lists-invalid" (echo {}) else (echo [{"number":1}])))
if "%~1"=="issue" (if "%PM_OPS_FAKE_SCENARIO%"=="gh-fail" (exit /b 1) else (if "%PM_OPS_FAKE_SCENARIO%"=="gh-lists-invalid" (echo {}) else (echo [{"number":1},{"number":2}])))
`
      : "@echo off\necho []\n");
  } else {
    writeFileSync(join(bin, "npm"), mode === "success" ? `#!/usr/bin/env sh
case "$1:$PM_OPS_FAKE_SCENARIO" in
  outdated:outdated) printf '{"example":{"current":"1.0.0","wanted":"1.1.0","latest":"2.0.0","type":"dependencies"}}\\n'; exit 1 ;;
  outdated:outdated-defaults) printf '{"example":{}}\\n'; exit 1 ;;
  outdated:outdated-error) printf 'npm error code EFAIL\\nnpm error fleet unavailable\\n' >&2; exit 2 ;;
  outdated:outdated-code) printf 'npm error code ECODE\\n' >&2; exit 2 ;;
  outdated:outdated-invalid-fail) printf 'not-json\\n'; exit 1 ;;
  outdated:*) printf 'not-json\\n'; exit 0 ;;
  audit:audit-vulns) printf '{"metadata":{"vulnerabilities":{"critical":1,"high":2,"moderate":3,"low":4,"total":10}}}\\n'; exit 1 ;;
  audit:audit-empty) printf '{"metadata":{"vulnerabilities":{}}}\\n'; exit 0 ;;
  audit:audit-string) printf '{"error":"registry unavailable"}\\n'; exit 1 ;;
  audit:audit-object-empty) printf '{"error":{}}\\n'; exit 1 ;;
  audit:*) printf '{}\\n'; exit 1 ;;
esac
exit 1
` : `#!/usr/bin/env sh
case "$1" in
  outdated) printf '{}\\n'; exit 0 ;;
  audit) ${mode === "json" ? `printf '{"error":{"code":"EAI_AGAIN","summary":"registry unavailable"}}\\n'` : `printf 'non-JSON audit failure\\n' >&2`}; exit 1 ;;
esac
exit 1
`);
    chmodSync(join(bin, "npm"), 0o755);
    if (includeGh) {
      writeFileSync(join(bin, "gh"), mode === "success" ? `#!/usr/bin/env sh
case "$1:$PM_OPS_FAKE_SCENARIO" in
  repo:gh-fail) exit 1 ;;
  repo:gh-invalid) printf 'maybe\\n' ;;
  pr:gh-fail|issue:gh-fail) exit 1 ;;
  pr:gh-lists-invalid|issue:gh-lists-invalid) printf '{}\\n' ;;
  repo:private) printf 'true\\n' ;;
  repo:*) printf 'false\\n' ;;
  pr:*) printf '[{"number":1}]\\n' ;;
  issue:*) printf '[{"number":1},{"number":2}]\\n' ;;
esac
` : "#!/usr/bin/env sh\nprintf '[]\\n'\n");
      chmodSync(join(bin, "gh"), 0o755);
    }
  }
  return bin;
}

// Build a deterministic, self-contained pm repo fixture so the integration
// tests run anywhere (CI included) without depending on absolute host paths.
// The fixture's release:check is a trivial no-op so verify-release passes
// without installing toolchain dependencies.
function buildFixture(root: string): string {
  const repo = join(root, "pm-fixture");
  mkdirSync(join(repo, ".github", "workflows"), { recursive: true });
  writeFileSync(join(repo, "package.json"), JSON.stringify({
    name: "pm-fixture",
    version: "2026.7.5",
    description: "fixture repo for pm-ops tests",
    type: "module",
    main: "dist/index.js",
    scripts: {
      typecheck: "node -e \"console.log('typecheck')\"",
      build: "node -e \"console.log('build')\"",
      test: "node -e \"console.log('test')\"",
      "release:check": "node -e \"console.log('release:check ok')\"",
      changelog: "node -e \"console.log('changelog')\"",
      "changelog:check": "node -e \"console.log('changelog:check')\"",
    },
    devDependencies: { "pm-changelog": "^2026.6.13" },
  }, null, 2) + "\n");
  writeFileSync(join(repo, "tsconfig.base.json"), JSON.stringify({ compilerOptions: { strict: true, target: "ES2022", module: "NodeNext" } }, null, 2) + "\n");
  writeFileSync(join(repo, "tsconfig.json"), `{
  // JSONC is valid for tsconfig files and must not disable strict detection.
  /* Block comments and escaped string content must survive normalization. */
  "extends": ["./tsconfig.base.json"],
  "compilerOptions": {
  },
  "fixtureLabel": "quoted ${String.fromCharCode(92)}"value${String.fromCharCode(92)}"",
}
`);
  writeFileSync(join(repo, "CHANGELOG.md"), "# Changelog\n\n## 2026.7.5\n\n- fixture\n");
  writeFileSync(join(repo, ".github", "workflows", "ci.yml"), "name: CI\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n");
  writeFileSync(join(repo, ".github", "workflows", "release.yml"), "name: Daily Release\non: [schedule]\njobs:\n  release:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n");
  const pmCmd = process.execPath;
  const cli = fileURLToPath(new URL("../node_modules/@unbrained/pm-cli/dist/cli.js", import.meta.url));
  const pmContext = { cwd: repo, env: { ...process.env, PM_GLOBAL_PATH: join(repo, "global") }, encoding: "utf-8" as const, timeout: 120_000 };
  const pmInit = spawnSync(pmCmd, [cli, "init", "fixture", "--pm-path", join(repo, ".agents", "pm")], pmContext);
  if (pmInit.status !== 0) {
    throw new Error(`pm init fixture failed (status ${pmInit.status}, signal ${pmInit.signal}): ${pmInit.error?.message ?? pmInit.stderr}`);
  }
  const pmCreate = spawnSync(pmCmd, [cli, "create", "--title", "Fixture task", "--type", "Task", "--pm-path", join(repo, ".agents", "pm")], pmContext);
  if (pmCreate.status !== 0) {
    throw new Error(`pm create failed: ${pmCreate.stderr}`);
  }
  // Fixture ages are relative to the run, not hardcoded calendar dates.
  //
  // These items exist to place one closed item inside the 7-day throughput
  // window and one outside the 30-day window, so both sides of both
  // comparisons in the metrics collector are exercised. A literal date cannot
  // hold that shape: "2026-08-03" sat inside the 7-day window when it was
  // written and silently left it on 2026-08-10, at which point no fixture
  // satisfied `now - closed <= 7d`, the true branch became unreachable, and
  // the release failed on a 0.11% branch-coverage miss with no code change.
  // The gate was right and the fixture had rotted.
  //
  // Expressing the ages as offsets keeps the property the test is asserting —
  // "recently closed" and "closed long ago" — true on every future run.
  const daysAgo = (days: number): string => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const importedItems = [
    { title: "Stale fixture task", type: "Task", status: "open", priority: 1, created_at: daysAgo(70), updated_at: daysAgo(69), tags: ["fixture", "stale"] },
    { title: "Recently closed fixture", type: "Task", status: "closed", priority: 2, created_at: daysAgo(40), updated_at: daysAgo(1), closed_at: daysAgo(1), completed_at: daysAgo(1), close_reason: "Fixture completed" },
    { title: "Older closed fixture", type: "Issue", status: "closed", priority: 3, created_at: daysAgo(101), updated_at: daysAgo(40), closed_at: daysAgo(40), completed_at: daysAgo(40), close_reason: "Fixture resolved" },
  ];
  for (const item of importedItems) {
    const createArgs = ["create", "--stdin-json", "--status", item.status, "--json", "--pm-path", join(repo, ".agents", "pm")];
    if (item.status === "closed" || item.status === "canceled") {
      createArgs.push("--completed-at", item.completed_at!, "--close-reason", item.close_reason!);
    }
    const imported = spawnSync(pmCmd, [cli, ...createArgs], {
      ...pmContext,
      input: JSON.stringify(item),
    });
    if (imported.status !== 0) throw new Error(`pm fixture import failed: ${imported.stderr}`);
    const itemId = parseJson<{ id: string }>(imported.stdout).id;
    const itemPath = join(repo, ".agents", "pm", `${item.type.toLowerCase()}s`, `${itemId}.toon`);
    const stored = decode(readFileSync(itemPath, "utf8")) as Record<string, unknown>;
    stored.created_at = item.created_at;
    stored.updated_at = item.updated_at;
    if ("closed_at" in item) stored.closed_at = item.closed_at;
    writeFileSync(itemPath, `${encode(stored)}\n`);
  }
  return repo;
}

/** A built merge-receipt lab fixture: a real git repo with a pm tracker at
 *  `.agents/pm`, the field-aware merge driver installed in `.git/config`, the
 *  committed `.gitattributes` fence, and (when `withConflict`) a divergent
 *  two-branch merge that records one real pending decision receipt. */
interface MergeReceiptLab {
  path: string;
  itemId: string;
}

// Build a real, self-contained git repo with a pm tracker at `.agents/pm` and
// the field-aware merge driver + committed `.gitattributes` fence installed
// — the exact configuration `ops merge-receipts` audits. When `withConflict`
// is set, diverges the item `description` across two branches and performs a
// merge so the item merge-driver records a real clone-local pending receipt
// under `.git/pm-merge-receipts/`, exactly the shape the gate fails on. Unlike
// mocked receipts, this exercises the real driver, receipt writer, git-config
// audit, and committed-fence audit end-to-end.
function buildMergeReceiptLab(root: string, name: string, withConflict: boolean, trackerDir = ".agents/pm"): MergeReceiptLab {
  const repo = join(root, name);
  const pmRoot = join(repo, ...trackerDir.split("/"));
  // Use the LOCAL pm-cli (the devDependency the test process links against) for
  // every pm call, so the installed merge-driver command references the same
  // `dist/cli.js` the in-process `auditMergeDriverConfiguration` expects —
  // otherwise install (global pm) and audit (local pm) resolve different cli.js
  // paths and the driver audit spuriously reports `drift`. `--pm-path` is the
  // host-owned global that scopes every pm subcommand to the lab's tracker, so
  // the labs never depend on the ambient repo or env PM_PATH.
  // Resolved ABSOLUTELY from this test file: every pm call below runs with
  // `cwd` set to the temp lab repo, so a relative "./node_modules/.bin/pm"
  // would resolve inside the lab (which has no node_modules) and spawn would
  // fail with status null and undefined stdio.
  const pmCmd = fileURLToPath(
    new URL(process.platform === "win32" ? "../node_modules/.bin/pm.cmd" : "../node_modules/.bin/pm", import.meta.url),
  );
  const git = (args: string[]) => spawnSync("git", args, { cwd: repo, encoding: "utf-8", timeout: 120_000 });
  const pm = (args: string[]) => spawnSync(pmCmd, [...args, "--pm-path", pmRoot], { cwd: repo, encoding: "utf-8", timeout: 120_000 });
  const assertOk = (r: { status: number | null; stdout: string; stderr: string }, op: string) => {
    if (r.status !== 0) throw new Error(`${op} failed (exit ${r.status}): ${r.stdout}\n${r.stderr}`);
  };

  mkdirSync(repo, { recursive: true });
  assertOk(git(["init", "-q"]), "git init");
  assertOk(git(["config", "user.email", "test@pm-ops.local"]), "git config email");
  assertOk(git(["config", "user.name", "pm-ops tests"]), "git config name");
  assertOk(pm(["init", name]), "pm init");
  assertOk(pm(["merge", "install"]), "pm merge install");
  const createOut = pm(["create", "--title", "Shared item", "--type", "Task", "--json"]);
  assertOk(createOut, "pm create");
  const itemId = (JSON.parse(createOut.stdout) as { id: string }).id;

  assertOk(git(["add", "-A"]), "git add base");
  assertOk(git(["commit", "-qm", "base"]), "git commit base");
  const baseHead = git(["rev-parse", "HEAD"]);
  assertOk(baseHead, "git rev-parse HEAD");
  const baseSha = baseHead.stdout.trim();

  if (withConflict) {
    assertOk(git(["checkout", "-q", "-b", "agent-a"]), "git branch agent-a");
    assertOk(pm(["update", itemId, "--description", "Agent A description"]), "pm update agent-a");
    assertOk(git(["add", "-A"]), "git add agent-a");
    assertOk(git(["commit", "-qm", "a"]), "git commit agent-a");

    assertOk(git(["checkout", "-q", "-b", "agent-b", baseSha]), "git branch agent-b");
    assertOk(pm(["update", itemId, "--description", "Agent B description"]), "pm update agent-b");
    assertOk(git(["add", "-A"]), "git add agent-b");
    assertOk(git(["commit", "-qm", "b"]), "git commit agent-b");

    const merge = git(["merge", "agent-a", "-m", "merge"]);
    // The field-aware driver records a pending receipt for the scalar conflict
    // (resolved by the stable-value-order contract) and reports `ok: false` — so git marks
    // the item path unmerged and exits 1. A different exit means the fixture no
    // longer reproduces the conflict the gate is built around.
    if (merge.status !== 1) {
      throw new Error(`conflicting merge expected exit 1 but got ${merge.status} (signal ${merge.signal}): ${merge.error?.message ?? ""}\n${merge.stdout}\n${merge.stderr}`);
    }
    if (!existsSync(join(repo, ".git", "pm-merge-receipts"))) {
      throw new Error("conflicting merge did not write a receipt under .git/pm-merge-receipts/");
    }
  }

  return { path: repo, itemId };
}

// ---------------------------------------------------------------------------
// Test harness
// ---------------------------------------------------------------------------

/**
 * Activate pm-ops through pm's real host engine with the manifest's declared
 * capabilities.
 *
 * This replaces the hand-rolled `api` doubles these tests used to build. A
 * double accepts every registration unconditionally, so it cannot observe
 * host-side rejection — which is how `--json` flags that shadow a host-owned
 * global stayed green in CI while every ops command failed to register
 * against a real pm host. The harness runs the same validation the CLI runs,
 * so an invalid registration fails the suite here.
 */
async function harness(): Promise<ExtensionTestHarness> {
  const created = await createExtensionTestHarness(extension, {
    name: "pm-ops",
    capabilities: manifest.capabilities,
  });
  assert.deepEqual(created.activation.failed, [], "activation must not fail");
  return created;
}

/** Typed JSON parse for spawn-based tests. */
function parseJson<T>(text: string): T {
  return JSON.parse(text) as T;
}

let tmpRoot: string;
let fixtureRepo: string;
let cleanMergeLab: MergeReceiptLab;
let conflictingMergeLab: MergeReceiptLab;
let reconciledLab: MergeReceiptLab;
let driverMissingLab: MergeReceiptLab;
let fenceMissingLab: MergeReceiptLab;

before(() => {
  process.env.PM_OPS_OFFLINE = "1";
  Object.assign(process.env, scratchTelemetryOff);
  tmpRoot = mkdtempSync(join(tmpdir(), "pm-ops-test-"));
  fixtureRepo = buildFixture(tmpRoot);
  // Real git + real driver merges are heavier than the package-less scan
  // fixture, so build them once and share across the merge-receipts tests.
  cleanMergeLab = buildMergeReceiptLab(tmpRoot, "pm-merge-clean", false);
  conflictingMergeLab = buildMergeReceiptLab(tmpRoot, "pm-merge-conflict", true);
  reconciledLab = buildMergeReceiptLab(tmpRoot, "pm-merge-reconcile", true);
  driverMissingLab = buildMergeReceiptLab(tmpRoot, "pm-merge-no-driver", false);
  fenceMissingLab = buildMergeReceiptLab(tmpRoot, "pm-merge-no-fence", false);
  rmSync(join(fenceMissingLab.path, ".gitattributes"));
});

after(() => {
  try { rmSync(tmpRoot, scratchRemovalOptions); } catch { /* ignore */ }
});

// ---------------------------------------------------------------------------
// Shape and registration tests
// ---------------------------------------------------------------------------

test("extension has required shape", () => {
  assert.ok(extension, "module should export a default value");
  assert.strictEqual(typeof extension, "object");
  assert.ok("name" in extension);
  assert.ok("activate" in extension);
  assert.strictEqual(typeof extension.activate, "function");
  assert.strictEqual(extension.name, "pm-ops");
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  assert.equal(extension.version, version, "the extension reports the version of its package");
});

test("manifest declares capabilities required by registered command metadata", () => {
  assert.ok(manifest.capabilities.includes("commands"), "commands capability is required");
  assert.ok(manifest.capabilities.includes("renderers"), "renderers capability is required");
  assert.ok(manifest.capabilities.includes("schema"), "schema capability is required for command flags metadata");
});

test("registers the ops commands and renderers", async () => {
  const ext = await harness();

  for (const name of OPS_COMMANDS) {
    ext.assertCommandContract({ command: name });
  }
  ext.assertRendererOverride({ format: "toon" });
  ext.assertRendererOverride({ format: "json" });

  await ext.deactivate();
});

test("pm SDK preserves the typed repeatable --repos contract on every command", async () => {
  const ext = await harness();

  assert.deepStrictEqual(
    ext.assertCapabilityUsage({ declared: manifest.capabilities, extensionName: "pm-ops" }).unused,
    [],
    "manifest capabilities should match the SDK surfaces pm-ops actually uses",
  );

  for (const command of OPS_COMMANDS) {
    const contract = ext.assertCommandContract({ command, flags: ["--repos"], arguments: ["additional-repos"] });
    const reposFlag = contract.flags.find((flag) => flag.long === "--repos");
    assert.ok(reposFlag, `${command} should expose --repos through the real SDK registry`);
    assert.deepStrictEqual(
      { value_type: reposFlag.value_type, list: reposFlag.list },
      { value_type: "string", list: true } satisfies Pick<FlagDefinition, "value_type" | "list">,
      `${command} --repos must expose the installed SDK's canonical string and comma-list metadata`,
    );
    ext.assertParserOverride({ command, extensionName: "pm-ops" });
  }

  const structured = await ext.runParserOverride({
    command: "ops status",
    args: [],
    options: { repos: ["sdk-one", "sdk-two"] },
    global: { json: true, quiet: true, noPager: true },
    pm_root: "",
  });
  assert.deepStrictEqual(
    structured.context.options.repos,
    ["sdk-one", "sdk-two"],
    "the CLI compatibility parser must leave structured SDK and MCP inputs unchanged",
  );

  const originalArgv = process.argv;
  try {
    process.argv = ["node", "pm", "ops", "status", "--repos", "first", "--repos=second", "--repos=", "--", "--repos", "ignored"];
    const restored = await ext.runParserOverride({
      command: "ops status",
      args: [],
      options: { repos: ["second"] },
      global: { json: true, quiet: true, noPager: true },
      pm_root: "",
    });
    assert.deepStrictEqual(restored.context.options.repos, ["first", "second"]);

    process.argv = ["node", "pm", "ops", "status", "--repos", "first", "--repos", "--json"];
    const missingValue = await ext.runParserOverride({
      command: "ops status",
      args: [],
      options: {},
      global: { json: true, quiet: true, noPager: true },
      pm_root: "",
    });
    assert.deepStrictEqual(missingValue.context.options.repos, ["first"]);

    process.argv = ["node", "pm", "ops", "status", "--repos", "first"];
    const alreadyComplete = await ext.runParserOverride({
      command: "ops status",
      args: [],
      options: { repos: ["first"] },
      global: { json: true, quiet: true, noPager: true },
      pm_root: "",
    });
    assert.deepStrictEqual(alreadyComplete.context.options.repos, ["first"]);

    process.argv = ["node", "pm", "ops", "scan", "--repos", "other"];
    const differentCommand = await ext.runParserOverride({
      command: "ops status",
      args: [],
      options: { repos: ["sdk-only"] },
      global: { json: true, quiet: true, noPager: true },
      pm_root: "",
    });
    assert.deepStrictEqual(differentCommand.context.options.repos, ["sdk-only"]);
  } finally {
    process.argv = originalArgv;
  }

  await ext.deactivate();
});

test("installed pm CLI routes --repos values to every fleet command", { timeout: 600_000 }, (t) => {
  const root = mkdtempSync(join(tmpdir(), "pm-ops-install-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  const project = join(root, "project");
  const home = join(root, "home");
  const appData = join(root, "app-data");
  const localAppData = join(root, "local-app-data");
  const xdgConfigHome = join(root, "xdg-config");
  const xdgDataHome = join(root, "xdg-data");
  for (const directory of [project, home, appData, localAppData, xdgConfigHome, xdgDataHome]) {
    mkdirSync(directory, { recursive: true });
  }

  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "ComSpec", "WINDIR", "LANG", "LC_ALL", "LC_CTYPE"] as const) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  Object.assign(env, {
    APPDATA: appData,
    HOME: home,
    LOCALAPPDATA: localAppData,
    NPM_CONFIG_USERCONFIG: devNull,
    // Isolate PM state and credentials while reusing npm's content cache.
    // A fresh HOME otherwise forces a network download of every runtime
    // dependency inside the 30-second routing assertion on every test run.
    NPM_CONFIG_CACHE: process.env.NPM_CONFIG_CACHE ?? process.env.npm_config_cache ?? join(homedir(), ".npm"),
    NPM_CONFIG_PREFER_OFFLINE: "true",
    PM_GLOBAL_PATH: join(root, "global-pm"),
    PM_OPS_OFFLINE: "1",
    PM_PATH: join(project, ".agents", "pm"),
    ...scratchTelemetryOff,
    TEMP: root,
    TMP: root,
    TMPDIR: root,
    USERPROFILE: home,
    XDG_CONFIG_HOME: xdgConfigHome,
    XDG_DATA_HOME: xdgDataHome,
  });

  const pmBin = join(process.cwd(), "node_modules", ".bin", process.platform === "win32" ? "pm.cmd" : "pm");
  const runPm = (args: string[]) => spawnSync(pmBin, args, {
    cwd: project,
    encoding: "utf-8",
    env,
    timeout: 120_000,
  });
  const assertClean = (result: ReturnType<typeof runPm>, operation: string) => {
    assert.strictEqual(result.error, undefined, `${operation} should launch: ${result.error?.message ?? ""}`);
    assert.strictEqual(result.status, 0, `${operation} should pass: ${result.stderr}`);
  };

  assertClean(runPm(["init", "--json"]), "pm init");
  // Exercise the distributed artifact. Installing the whole checkout copies
  // development dependencies and coverage output, whose cost depends on the
  // host's working tree size rather than the package's install contract.
  const packEnv = { ...env };
  // npm 10 can still run prepare during pack; it must resolve the source
  // checkout, not inherit the isolated destination tracker from runPm.
  delete packEnv.PM_PATH;
  const packed = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm",
    ["pack", "--ignore-scripts", "--json", "--pack-destination", root], {
      cwd: process.cwd(), encoding: "utf-8", env: packEnv, timeout: 120_000,
      shell: process.platform === "win32",
    });
  assertClean(packed, "npm pack pm-ops");
  // npm 10 may prepend prepare output even with --json. Discover the one
  // archive in the private output directory instead of parsing mixed stdout.
  const tarballs = readdirSync(root).filter((name) => name.endsWith(".tgz"));
  assert.strictEqual(tarballs.length, 1, "npm pack must produce one installable artifact");

  const consumer = join(root, "runtime-consumer");
  mkdirSync(consumer);
  writeFileSync(join(consumer, "package.json"), '{"name":"runtime-consumer","private":true,"type":"module"}\n');
  const consumerInstall = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", [
    "install", "--omit=dev", "--legacy-peer-deps", "--ignore-scripts", join(root, tarballs[0]!),
  ], { cwd: consumer, encoding: "utf-8", env, timeout: 180_000, shell: process.platform === "win32" });
  assertClean(consumerInstall, "npm install pm-ops runtime dependencies");
  const installedManifest = JSON.parse(readFileSync(join(consumer, "node_modules", "pm-ops", "package.json"), "utf-8")) as {
    dependencies?: Record<string, string>;
  };
  assert.deepEqual(Object.keys(installedManifest.dependencies ?? {}).sort(), ["@toon-format/toon", "semver", "typescript", "yaml"],
    "runtime analyzers require YAML and semver; lint and duplication tooling remain optional peers");
  const auditorProbe = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { auditPublishAttestation } from "pm-ops/attestation";
    const good = { file: "scripts/good.sh", text: "npm publish --provenance" };
    assert.deepEqual(auditPublishAttestation([good]).failures, []);
    for (const body of ['PUB="npm publish"; eval "$PUB --provenance"',
      'PUB=(npm publish --provenance); \${PUB[@]}',
      'ship() { npm "$@"; }; ship publish --provenance']) {
      assert.ok(auditPublishAttestation([good, { file: "scripts/release.sh", text: body }]).failures.length > 0);
    }
    const workflow = "jobs:\\n  release:\\n    steps:\\n      - run: FLAG=--provenance\\n      - run: npm publish $FLAG\\n";
    assert.ok(auditPublishAttestation([good, { file: ".github/workflows/release.yml", text: workflow }]).failures.length > 0);
  `], { cwd: consumer, encoding: "utf-8", env, timeout: 30_000 });
  assertClean(auditorProbe, "packed auditor resolves YAML and refuses indirect or cross-step publishes");
  for (const gateTool of ["eslint", "jscpd", "@babel/eslint-parser", "@babel/plugin-syntax-typescript"]) {
    assert.equal(existsSync(join(consumer, "node_modules", gateTool)), false,
      `${gateTool} must not be installed for the main extension surface`);
  }
  // The host supplies pm-cli as pm-ops's required peer; it is not part of the
  // extension's own runtime dependency set or of this gate-tooling probe.
  const hostPeer = join(consumer, "node_modules", "@unbrained", "pm-cli");
  mkdirSync(join(consumer, "node_modules", "@unbrained"), { recursive: true });
  symlinkSync(join(process.cwd(), "node_modules", "@unbrained", "pm-cli"), hostPeer, "junction");
  const mainImport = spawnSync(process.execPath, ["--input-type=module", "-e", "await import('pm-ops');"], {
    cwd: consumer, encoding: "utf-8", env, timeout: 30_000,
  });
  assertClean(mainImport, "import pm-ops without gate tooling");

  assertClean(runPm(["package", "install", join(root, tarballs[0]!), "--project", "--json"]), "pm package install packed pm-ops");
  const doctor = runPm(["package", "doctor", "--project", "--json", "--detail", "deep"]);
  assertClean(doctor, "pm package doctor");
  interface DoctorPayload {
    details?: { deep?: { installed_extensions?: { name?: string; activation_status?: string; runtime_active?: boolean }[] } };
  }
  const doctorPayload = parseJson<DoctorPayload>(doctor.stdout);
  const installed = doctorPayload.details?.deep?.installed_extensions?.find((entry) => entry.name === "pm-ops");
  assert.ok(installed, "pm-ops should appear in deep package diagnostics");
  assert.strictEqual(installed.activation_status, "ok");
  assert.strictEqual(installed.runtime_active, true);

  const noPmBin = join(root, "no-pm-bin");
  mkdirSync(noPmBin);
  const cliEntry = join(process.cwd(), "node_modules", "@unbrained", "pm-cli", "dist", "cli.js");
  const hostedFallback = spawnSync(process.execPath, [cliEntry, "ops", "metrics", "--repos", project, "--json"], {
    cwd: project,
    encoding: "utf-8",
    env: { ...env, PATH: noPmBin },
    timeout: 30_000,
  });
  assertClean(hostedFallback, "active pm host fallback without a standalone pm executable");
  const hostedMetrics = parseJson<MetricsResult>(hostedFallback.stdout);
  assert.strictEqual(hostedMetrics.repos_scanned, 1);
  assert.strictEqual(hostedMetrics.repos[0].available, true);

  // Explicit format must produce JSON under the default TOON host renderer,
  // including in a plain tracker with no git executable available.
  const explicitJson = spawnSync(process.execPath, [cliEntry, "ops", "metrics", "--repos", project, "--format", "json"], {
    cwd: project,
    encoding: "utf-8",
    env: { ...env, PATH: noPmBin, GIT_CEILING_DIRECTORIES: root },
    timeout: 30_000,
  });
  assertClean(explicitJson, "metrics explicit JSON format without git");
  const explicitMetrics = parseJson<MetricsResult>(explicitJson.stdout);
  assert.strictEqual(explicitMetrics.repos_scanned, 1);
  assert.strictEqual(explicitMetrics.repos[0].available, true);
  assert.strictEqual(explicitMetrics.repos[0].path, project);

  writeFileSync(join(project, "undocumented.ts"), "export function undocumented() {}\n");
  const toonFailure = runPm(["ops", "docstrings", "--repos", project]);
  assert.strictEqual(toonFailure.error, undefined, "pm ops docstrings should launch");
  assert.strictEqual(toonFailure.status, 1, `pm ops docstrings should fail the dirty project: ${toonFailure.stderr}`);
  interface DocstringFailurePayload {
    repos?: Array<{ violations?: Array<{ file?: string }> }>;
    summary?: { total_violations?: number };
  }
  const toonPayload = decode(toonFailure.stdout) as DocstringFailurePayload;
  assert.ok((toonPayload.summary?.total_violations ?? 0) >= 1, "default failure output must remain valid TOON");
  assert.ok(toonPayload.repos?.[0]?.violations?.some(({ file }) => file === "undocumented.ts"), "the routed repo must report its undocumented source");

  const jsonFailure = runPm(["ops", "docstrings", "--repos", project, "--json"]);
  assert.strictEqual(jsonFailure.status, 1, `pm ops docstrings --json should fail the dirty project: ${jsonFailure.stderr}`);
  const jsonPayload = parseJson<DocstringFailurePayload>(jsonFailure.stdout);
  assert.ok((jsonPayload.summary?.total_violations ?? 0) >= 1);
  assert.ok(jsonPayload.repos?.[0]?.violations?.some(({ file }) => file === "undocumented.ts"));

  interface RepoEntry { path?: string; repo?: string }
  interface CmdPayload { repos?: RepoEntry[]; scan?: { repos?: RepoEntry[] } }
  const missing = join(root, "definitely-missing");
  for (const command of OPS_COMMANDS) {
    const result = runPm([...command.split(" "), "--repos", missing, "--json"]);
    const expectsFailure = command === "ops verify-release" || command === "ops docstrings";
    assert.strictEqual(result.error, undefined, `${command} should launch`);
    assert.strictEqual(result.status, expectsFailure ? 1 : 0, `${command} exit status: ${result.stderr}`);
    const payload = parseJson<CmdPayload>(result.stdout);
    const repos = command === "ops report" ? payload.scan?.repos : payload.repos;
    assert.deepStrictEqual(
      repos?.map((entry) => entry.path ?? entry.repo),
      [resolve(missing)],
      `${command} must use --repos instead of silently scanning cwd`,
    );
  }

  const first = join(root, "missing-one");
  const second = join(root, "missing-two");
  for (const reposArgs of [
    ["--repos", first, "--repos", second],
    [`--repos=${first}`, `--repos=${second}`],
    ["--repos", `${first},${second}`],
    ["--repos", first, second],
  ]) {
    const result = runPm(["ops", "status", ...reposArgs, "--json"]);
    assertClean(result, `pm ops status ${reposArgs.join(" ")}`);
    const payload = parseJson<CmdPayload>(result.stdout);
    assert.deepStrictEqual(payload.repos?.map((entry) => entry.path), [resolve(first), resolve(second)]);
  }

  const dashPrefixed = "-missing-repo";
  const dashResult = runPm(["ops", "status", "--repos", dashPrefixed, "--json"]);
  assertClean(dashResult, `pm ops status --repos ${dashPrefixed}`);
  const dashPayload = parseJson<CmdPayload>(dashResult.stdout);
  assert.deepStrictEqual(dashPayload.repos?.map((entry) => entry.path), [resolve(project, dashPrefixed)]);

  const doubleDashPrefixed = "--missing-repo";
  const doubleDashResult = runPm(["ops", "status", `--repos=${doubleDashPrefixed}`, "--json"]);
  assertClean(doubleDashResult, `pm ops status --repos=${doubleDashPrefixed}`);
  const doubleDashPayload = parseJson<CmdPayload>(doubleDashResult.stdout);
  assert.deepStrictEqual(doubleDashPayload.repos?.map((entry) => entry.path), [resolve(project, doubleDashPrefixed)]);

  const missingValueResult = runPm(["ops", "status", "--repos", "--json"]);
  assert.strictEqual(missingValueResult.error, undefined, "pm ops status with a missing --repos value should launch");
  assert.notStrictEqual(missingValueResult.status, 0, "pm ops status with a missing --repos value should fail");
  assert.match(missingValueResult.stderr, /option ['"]--repos <paths>['"] argument missing/);
  assert.doesNotMatch(missingValueResult.stderr, new RegExp(`${resolve(project, "--json").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
});

// ---------------------------------------------------------------------------
// ops scan
// ---------------------------------------------------------------------------

test("ops scan produces a structured readiness snapshot for the fixture", async () => {
  const ext = await harness();
  const result = await runCmd<ScanResult>(ext, "ops scan", { repos: [fixtureRepo] });
  assert.ok(result, "scan should return a result");
  assert.ok(Array.isArray(result.repos), "result.repos should be an array");
  assert.strictEqual(result.repos.length, 1);
  assert.strictEqual(result.summary.total, 1);
  assert.strictEqual(result.summary.ready + result.summary.not_ready, 1);
  const repo = result.repos[0];
  assert.strictEqual(repo.name, "pm-fixture");
  assert.strictEqual(repo.strict_ts, true, "fixture should have strict TS");
  assert.strictEqual(repo.has_changelog, true);
  assert.strictEqual(repo.has_release_workflow, true);
  assert.strictEqual(repo.has_ci, true);
  assert.strictEqual(repo.has_pm_changelog, true);
  assert.strictEqual(repo.pm_workspace, true);
  assert.strictEqual(repo.ready, true, "fixture should be ready");
  await ext.deactivate();
});

test("ops scan honors the host-owned global JSON format", async () => {
  const ext = await harness();
  const rendered = await runCmd<RenderedResult>(ext, "ops scan", { repos: [fixtureRepo] }, [], { json: true });
  const result = parseJson<ScanResult>(rendered.output);
  assert.strictEqual(result.repos[0].path, fixtureRepo);
  await ext.deactivate();
});

test("ops scan --format markdown emits a well-formed table", async () => {
  const ext = await harness();
  const result = await runCmd<RenderedResult>(ext, "ops scan", { repos: [fixtureRepo], format: "markdown" });
  assert.ok(result?.pmOpsRendered === true, "markdown result should be a rendered marker");
  for (const line of result.output.split("\n")) {
    if (line.startsWith("|") && line.includes("---")) continue;
    if (line.startsWith("| repo |")) continue;
    if (line.startsWith("| pm-fixture |")) {
      assert.ok(line.endsWith("|"), "data row should be wrapped in pipes");
    }
  }
  assert.match(result.output, /\| pm-fixture \|/);
  await ext.deactivate();
});

test("ops scan reports a clear error for missing repo paths", async () => {
  await assertMissingRepo(join(tmpRoot, "pm-missing"));
});

test("ops scan does not report ready when an online security audit is unavailable", async () => {
  const ext = await harness();
  const bin = createAuditFailureBin("bin-audit-unavailable", true);
  const stderrBin = createAuditFailureBin("bin-audit-unavailable-stderr", true, "stderr");

  const previousOffline = process.env.PM_OPS_OFFLINE;
  const previousPath = process.env.PATH;
  delete process.env.PM_OPS_OFFLINE;
  process.env.PATH = `${bin}${delimiter}${previousPath ?? ""}`;
  try {
    const result = await runCmd<ScanResult>(ext, "ops scan", { repos: [fixtureRepo] });
    assert.strictEqual(result.repos[0].ready, false);
    assert.match(result.repos[0].errors.join("\n"), /audit unavailable:.*registry unavailable/);
    const markdown = await runCmd<RenderedResult>(ext, "ops scan", { repos: [fixtureRepo], format: "markdown" });
    assert.match(markdown.output, /audit unavailable:.*registry unavailable/);
    process.env.PM_OPS_OFFLINE = "1";
    const offline = await runCmd<ScanResult>(ext, "ops scan", { repos: [fixtureRepo] });
    assert.strictEqual(offline.repos[0].ready, true);
    assert.strictEqual(offline.repos[0].errors.length, 0);
    delete process.env.PM_OPS_OFFLINE;
    process.env.PATH = `${stderrBin}${delimiter}${previousPath ?? ""}`;
    const stderrOnly = await runCmd<ScanResult>(ext, "ops scan", { repos: [fixtureRepo] });
    assert.strictEqual(stderrOnly.repos[0].ready, false);
    assert.match(stderrOnly.repos[0].errors.join("\n"), /audit unavailable:.*non-JSON audit failure/i);
  } finally {
    process.env.PM_OPS_OFFLINE = previousOffline;
    process.env.PATH = previousPath;
  }
  await ext.deactivate();
});

test("ops scan respects later tsconfig array extends overrides", async () => {
  const ext = await harness();
  const repo = join(tmpRoot, "pm-tsconfig-override");
  mkdirSync(join(repo, ".github", "workflows"), { recursive: true });
  writeStandardPackage(repo, "pm-tsconfig-override");
  writeFileSync(join(repo, "tsconfig.strict.json"), JSON.stringify({ compilerOptions: { strict: true } }) + "\n");
  writeFileSync(join(repo, "tsconfig.loose.json"), JSON.stringify({ compilerOptions: { strict: false } }) + "\n");
  writeFileSync(join(repo, "tsconfig.json"), JSON.stringify({ extends: ["./tsconfig.strict.json", "./tsconfig.loose.json"] }) + "\n");
  writeFileSync(join(repo, "CHANGELOG.md"), "# Changelog\n");
  writeFileSync(join(repo, ".github", "workflows", "ci.yml"), "name: CI\n");
  writeFileSync(join(repo, ".github", "workflows", "release.yml"), "name: Release\n");

  const result = await runCmd<ScanResult>(ext, "ops scan", { repos: [repo] });
  assert.strictEqual(result.repos[0].strict_ts, false);
  assert.strictEqual(result.repos[0].ready, false);
  await ext.deactivate();
});

test("ops scan fails closed across malformed, cyclic, and package-style tsconfig inheritance", async () => {
  const ext = await harness();
  const repo = join(tmpRoot, "pm-tsconfig-errors");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "pm-tsconfig-errors" }) + "\n");
  const assertStrictTs = async (expected: boolean): Promise<void> => {
    const result = await runCmd<ScanResult>(ext, "ops scan", { repos: [repo] });
    assert.strictEqual(result.repos[0].strict_ts, expected);
  };

  writeFileSync(join(repo, "tsconfig.json"), "{ invalid jsonc\n");
  await assertStrictTs(false);

  writeFileSync(join(repo, "tsconfig.json"), JSON.stringify({ extends: "./tsconfig" }) + "\n");
  await assertStrictTs(false);

  writeFileSync(join(repo, "tsconfig.json"), JSON.stringify({ extends: "missing-package-config" }) + "\n");
  await assertStrictTs(false);

  writeFileSync(join(repo, "tsconfig.json"), "{}\n");
  await assertStrictTs(false);

  writeFileSync(join(repo, "tsconfig.json"), JSON.stringify({ extends: ["missing-package-config", 42] }) + "\n");
  await assertStrictTs(false);

  writeFileSync(join(repo, "strict.json"), JSON.stringify({ compilerOptions: { strict: true } }) + "\n");
  writeFileSync(join(repo, "tsconfig.json"), JSON.stringify({ extends: ["./strict", "missing-package-config", 42] }) + "\n");
  await assertStrictTs(true);
  await ext.deactivate();
});

test("ops scan expands simple repo globs", async () => {
  const ext = await harness();
  const result = await runCmd<ScanResult>(ext, "ops scan", { repos: [join(tmpRoot, "pm-*")] });
  assert.ok(result.repos.some((repo) => repo.name === "pm-fixture"));
  await ext.deactivate();
});

test("ops scan expands bracket character-class globs", async () => {
  const ext = await harness();
  const repoA = join(tmpRoot, "pm-a");
  const repoB = join(tmpRoot, "pm-b");
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });
  writeFileSync(join(repoA, "package.json"), JSON.stringify({ name: "pm-a", version: "2026.7.6" }) + "\n");
  writeFileSync(join(repoB, "package.json"), JSON.stringify({ name: "pm-b", version: "2026.7.6" }) + "\n");
  const result = await runCmd<ScanResult>(ext, "ops scan", { repos: [join(tmpRoot, "pm-[ab]")] });
  assert.deepStrictEqual(result.repos.map((repo) => repo.name).sort(), ["pm-a", "pm-b"]);
  await ext.deactivate();
});

test("ops scan expands wildcard, home, default, and platform-absolute paths deterministically", async () => {
  const ext = await harness();
  const single = join(tmpRoot, "pm-c");
  const punctuation = join(tmpRoot, "pm-(x)");
  mkdirSync(single, { recursive: true });
  mkdirSync(punctuation, { recursive: true });
  writeFileSync(join(single, "package.json"), JSON.stringify({ name: "pm-c" }) + "\n");
  writeFileSync(join(punctuation, "package.json"), JSON.stringify({ name: "pm-(x)" }) + "\n");

  const question = await runCmd<ScanResult>(ext, "ops scan", { repos: [join(tmpRoot, "pm-?")] });
  assert.ok(question.repos.some((repo) => repo.name === "pm-c"));
  const escaped = await runCmd<ScanResult>(ext, "ops scan", { repos: [join(tmpRoot, "pm-(?)")] });
  assert.deepStrictEqual(escaped.repos.map(({ name }) => name), ["pm-(x)"]);

  const homePaths = await runCmd<ScanResult>(ext, "ops scan", { repos: ["~", "~\\definitely-missing"] });
  assert.deepStrictEqual(homePaths.repos.map(({ path }) => path), [homedir(), join(homedir(), "definitely-missing")]);
  const current = await runCmd<ScanResult>(ext, "ops scan");
  assert.deepStrictEqual(current.repos.map(({ path }) => path), [process.cwd()]);
  const windowsAbsolute = await runCmd<ScanResult>(ext, "ops scan", { repos: ["C:\\definitely-missing"] });
  assert.deepStrictEqual(windowsAbsolute.repos.map(({ path }) => path), ["C:\\definitely-missing"]);
  const windowsGlob = await runCmd<ScanResult>(ext, "ops scan", { repos: ["C:\\definitely-missing\\*"] });
  assert.deepStrictEqual(windowsGlob.repos.map(({ path }) => path), ["C:\\definitely-missing\\*"]);
  const relativeMissing = await runCmd<ScanResult>(ext, "ops scan", { repos: ["definitely-missing-relative"] });
  assert.deepStrictEqual(relativeMissing.repos.map(({ path }) => path), [resolve("definitely-missing-relative")]);
  await ext.deactivate();
});

test("ops scan handles malformed bracket globs without crashing", async () => {
  await assertMissingRepo(join(tmpRoot, "pm-["));
});

test("ops scan selects Windows command shims when the host platform is win32", { skip: process.platform === "win32" }, async () => {
  const ext = await harness();
  const bin = join(tmpRoot, "bin-win32-command-selection");
  const pmMarker = join(tmpRoot, "win32-pm-invoked");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "pm.cmd"), `#!/usr/bin/env sh
: > '${pmMarker}'
printf '{"items":[]}\\n'
`);
  writeFileSync(join(bin, "npm.cmd"), `#!/usr/bin/env sh
if [ "$1" = audit ]; then
  printf '{"metadata":{"vulnerabilities":{}}}\\n'
else
  printf '{}\\n'
fi
`);
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env sh
case "$1" in
  repo) printf 'false\\n' ;;
  *) printf '[]\\n' ;;
esac
`);
  for (const command of ["pm.cmd", "npm.cmd", "gh"]) chmodSync(join(bin, command), 0o755);
  const repo = join(tmpRoot, "pm-win32-command-selection");
  mkdirSync(join(repo, ".agents", "pm"), { recursive: true });
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "pm-win32-command-selection" }) + "\n");

  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const previousOffline = process.env.PM_OPS_OFFLINE;
  const previousPath = process.env.PATH;
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  delete process.env.PM_OPS_OFFLINE;
  process.env.PATH = `${bin}${delimiter}${previousPath ?? ""}`;
  try {
    const result = await runCmd<ScanResult>(ext, "ops scan", { repos: [repo] });
    assert.strictEqual(existsSync(pmMarker), true);
    assert.strictEqual(result.repos[0].audit_critical, 0);
    assert.strictEqual(result.repos[0].outdated_count, 0);
  } finally {
    Object.defineProperty(process, "platform", platform!);
    if (previousOffline === undefined) delete process.env.PM_OPS_OFFLINE;
    else process.env.PM_OPS_OFFLINE = previousOffline;
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await ext.deactivate();
  }
});

// ---------------------------------------------------------------------------
// ops policy
// ---------------------------------------------------------------------------

test("ops policy: naming passes for a valid pm-* repo and fails for pm-ext-foo", async () => {
  const ext = await harness();
  const fakeDir = join(tmpRoot, "pm-ext-foo");
  mkdirSync(fakeDir, { recursive: true });
  writeFileSync(join(fakeDir, "package.json"), JSON.stringify({
    name: "pm-ext-foo", version: "0.0.1",
    scripts: { typecheck: "true", test: "true", build: "true", "release:check": "true", changelog: "true", "changelog:check": "true" },
    devDependencies: { "pm-changelog": "1.0.0" },
  }) + "\n");
  const result = await runCmd<PolicyResult>(ext, "ops policy", { repos: [fixtureRepo, fakeDir] });
  assert.ok(Array.isArray(result.repos));
  const fixturePolicy = result.repos.find((r) => r.name === "pm-fixture");
  assert.ok(fixturePolicy, "fixture policy result should exist");
  const naming = fixturePolicy.checks.find((c) => c.id === "naming");
  assert.ok(naming, "naming check should exist");
  assert.strictEqual(naming.pass, true, "pm-fixture naming should pass");

  const fakePolicy = result.repos.find((r) => r.path === fakeDir);
  assert.ok(fakePolicy, "fake dir policy result should exist");
  const fakeNaming = fakePolicy.checks.find((c) => c.id === "naming");
  assert.ok(fakeNaming, "fake naming check should exist");
  assert.strictEqual(fakeNaming.pass, false, "pm-ext-foo naming should fail");
  assert.match(fakeNaming.message, /pm-ext-/);

  const invalidNameDir = join(tmpRoot, "invalid-package-name");
  mkdirSync(invalidNameDir, { recursive: true });
  writeFileSync(join(invalidNameDir, "package.json"), JSON.stringify({ name: "not-a-pm-package" }) + "\n");
  const invalidName = await runCmd<PolicyResult>(ext, "ops policy", { repos: [invalidNameDir] });
  const invalidNaming = invalidName.repos[0].checks.find((check) => check.id === "naming");
  assert.strictEqual(invalidNaming?.pass, false);
  assert.match(invalidNaming?.message ?? "", /does not match/);
  assert.ok(result.summary.by_severity.error >= 1, "should record at least one error-severity failure");
  await ext.deactivate();
});

test("ops policy accepts pm-changelog in dependencies", async () => {
  const ext = await harness();
  const repo = join(tmpRoot, "pm-changelog-runtime");
  mkdirSync(join(repo, ".github", "workflows"), { recursive: true });
  writeFileSync(join(repo, "package.json"), JSON.stringify({
    name: "pm-changelog-runtime",
    version: "2026.7.6",
    scripts: {
      typecheck: "true",
      test: "true",
      build: "true",
      "release:check": "true",
      changelog: "true",
      "changelog:check": "true",
    },
    dependencies: { "pm-changelog": "^2026.7.6" },
  }) + "\n");
  writeFileSync(join(repo, ".github", "workflows", "ci.yml"), "name: CI\n");
  writeFileSync(join(repo, ".github", "workflows", "release.yml"), "name: Release\n");
  const result = await runCmd<PolicyResult>(ext, "ops policy", { repos: [repo] });
  const wired = result.repos[0].checks.find((check) => check.id === "pm-changelog-wired");
  assert.ok(wired, "pm-changelog-wired check should exist");
  assert.strictEqual(wired.pass, true);

  const scan = await runCmd<ScanResult>(ext, "ops scan", { repos: [repo] });
  assert.strictEqual(scan.repos[0].has_pm_changelog, true);
  await ext.deactivate();
});

test("self-hosted pm-changelog wiring is consistent across scan status and policy", async () => {
  const ext = await harness();
  const repo = join(tmpRoot, "pm-changelog-self-hosted");
  mkdirSync(join(repo, ".github", "workflows"), { recursive: true });
  writeFileSync(join(repo, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true } }));
  writeFileSync(join(repo, "CHANGELOG.md"), "# Changelog\n");
  for (const name of ["ci.yml", "release.yml"]) writeFileSync(join(repo, ".github", "workflows", name), "name: Fixture\n");
  const scripts = {
    typecheck: "true", test: "true", build: "true", "release:check": "true",
    "changelog:full": "node dist/cli.js --mode replace --output CHANGELOG.md",
    "changelog:check": "npm run changelog:full -- --check",
  };
  const pkg = { name: "pm-changelog", bin: { "pm-changelog": "dist/cli.js" }, scripts };
  writeFileSync(join(repo, "package.json"), JSON.stringify(pkg));
  const scan = await runCmd<ScanResult>(ext, "ops scan", { repos: [repo] });
  assert.strictEqual(scan.repos[0].has_pm_changelog, false, "self hosting must not fabricate a dependency");
  assert.strictEqual(scan.repos[0].ready, true);
  assert.strictEqual(scan.repos[0].self_hosts_pm_changelog, true);
  const status = await runCmd<StatusResult>(ext, "ops status", { repos: [repo] });
  assert.strictEqual(status.repos[0].ready, true);
  assert.deepStrictEqual(status.repos[0].issues, []);
  const policy = await runCmd<PolicyResult>(ext, "ops policy", { repos: [repo] });
  assert.strictEqual(policy.summary.failed, 0, JSON.stringify(policy.repos[0].checks));
  assert.match(policy.repos[0].checks.find((check) => check.id === "pm-changelog-wired")!.message, /self-hosted/);
  const markdown = await runCmd<RenderedResult>(ext, "ops scan", { repos: [repo], format: "markdown" });
  assert.match(markdown.output, /\| self \|/);
  const customPolicy = join(repo, "policy.json");
  writeFileSync(customPolicy, JSON.stringify({ checks: [{ id: "required-scripts", severity: "error", params: { scripts: ["changelog"] } }] }));
  const custom = await runCmd<PolicyResult>(ext, "ops policy", { repos: [repo], policy: customPolicy });
  assert.strictEqual(custom.summary.failed, 1, "explicit policy requirements must not be rewritten");

  const incomplete = [
    { ...pkg, name: "pm-other" },
    { ...pkg, bin: undefined },
    { ...pkg, bin: { "pm-changelog": "dist/other.js" } },
    { ...pkg, scripts: undefined },
    { ...pkg, scripts: { ...scripts, "changelog:full": undefined } },
    { ...pkg, scripts: { ...scripts, "changelog:full": "echo node dist/cli.js --output CHANGELOG.md" } },
    { ...pkg, scripts: { ...scripts, "changelog:full": "node dist/cli.js-other --output CHANGELOG.md" } },
    { ...pkg, scripts: { ...scripts, "changelog:check": undefined } },
    { ...pkg, scripts: { ...scripts, "changelog:check": "npm run changelog:full" } },
  ];
  for (const invalid of incomplete) {
    writeFileSync(join(repo, "package.json"), JSON.stringify(invalid));
    const rejected = await runCmd<ScanResult>(ext, "ops scan", { repos: [repo] });
    assert.strictEqual(rejected.repos[0].ready, false, JSON.stringify(invalid));
    assert.strictEqual(rejected.repos[0].self_hosts_pm_changelog, false);
    const rejectedStatus = await runCmd<StatusResult>(ext, "ops status", { repos: [repo] });
    assert.ok(rejectedStatus.repos[0].issues.includes("pm-changelog not wired"));
    const rejectedPolicy = await runCmd<PolicyResult>(ext, "ops policy", { repos: [repo] });
    assert.strictEqual(rejectedPolicy.repos[0].checks.find((check) => check.id === "pm-changelog-wired")!.pass, false);
  }
  await ext.deactivate();
});

function writeStandardPackage(repo: string, name: string): void {
  writeFileSync(join(repo, "package.json"), JSON.stringify({
    name,
    version: "2026.7.6",
    scripts: {
      typecheck: "true",
      test: "true",
      build: "true",
      "release:check": "true",
      changelog: "true",
      "changelog:check": "true",
    },
    devDependencies: { "pm-changelog": "^2026.7.6" },
  }) + "\n");
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

async function withPath<T>(path: string, callback: () => Promise<T>): Promise<T> {
  const previousPath = process.env.PATH;
  process.env.PATH = path;
  try {
    return await callback();
  } finally {
    restoreEnv("PATH", previousPath);
  }
}

async function assertMetricsUnavailable(ext: ExtensionTestHarness, path: string): Promise<void> {
  await withPath(path, async () => {
    const payload = await runCmd<MetricsResult>(ext, "ops metrics", { repos: [fixtureRepo] }, [], { json: true });
    assert.strictEqual(payload.repos[0].available, false);
  });
}

async function withAuditEnv<T>(bin: string, callback: () => Promise<T>): Promise<T> {
  const previousOffline = process.env.PM_OPS_OFFLINE;
  const previousPath = process.env.PATH;
  delete process.env.PM_OPS_OFFLINE;
  process.env.PATH = `${bin}${delimiter}${previousPath ?? ""}`;
  try {
    return await callback();
  } finally {
    restoreEnv("PM_OPS_OFFLINE", previousOffline);
    restoreEnv("PATH", previousPath);
  }
}

async function withAuditFailureBin<T>(name: string, callback: (bin: string) => Promise<T>): Promise<T> {
  const bin = createAuditFailureBin(name, true);
  return withAuditEnv(bin, () => callback(bin));
}

async function withScenarioBin<T>(name: string, callback: (bin: string) => Promise<T>): Promise<T> {
  const bin = createAuditFailureBin(name, true, "success");
  const previousOffline = process.env.PM_OPS_OFFLINE;
  const previousPath = process.env.PATH;
  const previousScenario = process.env.PM_OPS_FAKE_SCENARIO;
  delete process.env.PM_OPS_OFFLINE;
  process.env.PATH = `${bin}${delimiter}${previousPath ?? ""}`;
  try {
    return await callback(bin);
  } finally {
    restoreEnv("PM_OPS_OFFLINE", previousOffline);
    restoreEnv("PATH", previousPath);
    restoreEnv("PM_OPS_FAKE_SCENARIO", previousScenario);
  }
}

type ScenarioEnvironment = { bin: string; offline?: string; path?: string; scenario?: string };

function installScenarioBin(name: string): ScenarioEnvironment {
  const environment: ScenarioEnvironment = {
    bin: createAuditFailureBin(name, true, "success"),
    offline: process.env.PM_OPS_OFFLINE,
    path: process.env.PATH,
    scenario: process.env.PM_OPS_FAKE_SCENARIO,
  };
  delete process.env.PM_OPS_OFFLINE;
  process.env.PATH = `${environment.bin}${delimiter}${environment.path ?? ""}`;
  return environment;
}

function restoreScenarioBin(environment: ScenarioEnvironment): void {
  restoreEnv("PM_OPS_OFFLINE", environment.offline);
  restoreEnv("PATH", environment.path);
  restoreEnv("PM_OPS_FAKE_SCENARIO", environment.scenario);
}

function assertReportSummary(result: { repos: unknown[]; summary: object }, key: string): void {
  assert.ok(result, "report should return a result");
  assert.ok(Array.isArray(result.repos));
  assert.strictEqual(result.repos.length, 1);
  assert.ok(typeof (result.summary as Record<string, unknown>)[key] === "number");
}

function assertWrittenOutput(result: WrittenResult, outFile: string, patterns: RegExp[]): void {
  assert.ok(result?.written_to, "should return a written_to summary");
  assert.strictEqual(result.written_to, outFile);
  const body = readFileSync(outFile, "utf-8");
  for (const pattern of patterns) assert.match(body, pattern);
}

async function assertMissingRepo(repoPath: string): Promise<void> {
  const ext = await harness();
  const result = await runCmd<ScanResult>(ext, "ops scan", { repos: [repoPath] });
  assert.strictEqual(result.repos.length, 1);
  assert.strictEqual(result.repos[0].ready, false);
  assert.deepStrictEqual(result.repos[0].errors, ["repository directory does not exist"]);
  await ext.deactivate();
}

async function assertPrivateRunnerPolicy(
  name: string,
  ciWorkflow: string,
  expectedPass: boolean,
  expectedMessage?: RegExp,
  additionalFiles: Record<string, string> = {},
): Promise<void> {
  const ext = await harness();
  const repo = join(tmpRoot, name);
  const bin = join(tmpRoot, `${name}-bin`);
  mkdirSync(join(repo, ".github", "workflows"), { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeStandardPackage(repo, name);
  writeFileSync(join(repo, ".github", "workflows", "ci.yml"), ciWorkflow);
  writeFileSync(join(repo, ".github", "workflows", "release.yml"), "name: Release\n");
  for (const [file, contents] of Object.entries(additionalFiles)) {
    writeFileSync(join(repo, ".github", "workflows", file), contents);
  }
  writeFileSync(join(bin, "gh"), "#!/usr/bin/env sh\nprintf 'true\\n'\n");
  chmodSync(join(bin, "gh"), 0o755);

  try {
    await withAuditEnv(bin, async () => {
      const result = await runCmd<PolicyResult>(ext, "ops policy", { repos: [repo] });
      const check = result.repos[0].checks.find((entry) => entry.id === "private-no-runners");
      assert.ok(check, "private-no-runners check should exist");
      assert.strictEqual(check.pass, expectedPass);
      if (expectedMessage) assert.match(check.message, expectedMessage);
    });
  } finally {
    await ext.deactivate();
  }
}

test("ops policy private runner check only scans the runs-on value block", async () => {
  await assertPrivateRunnerPolicy(
    "pm-private-self-hosted",
    `name: CI
on: [push]
jobs:
  test:
    runs-on:
      group: ubuntu-self-hosted
      labels:
        - self-hosted
        - ubuntu-latest
    strategy:
      matrix:
        os: [ubuntu-latest]
    steps:
      - run: echo hi
`,
    true,
  );
});

test("ops policy private runner check flags direct GitHub-hosted runners", async () => {
  await assertPrivateRunnerPolicy(
    "pm-private-github-hosted",
    `name: CI
on: [push]
jobs:
  test:
    runs-on:
      - ubuntu-latest
    steps:
      - run: echo hi
`,
    false,
    /GitHub-hosted/,
  );
});

test("ops policy private runner check flags object labels using GitHub-hosted runners", async () => {
  await assertPrivateRunnerPolicy(
    "pm-private-github-hosted-labels",
    `name: CI
on: [push]
jobs:
  test:
    runs-on: { labels: [ubuntu-latest] }
    steps:
      - run: echo hi
  grouped:
    runs-on: { group: private-runners }
    steps:
      - run: echo grouped
  scalar-label:
    runs-on:

      labels: ubuntu-latest
    steps:
      - run: echo scalar
`,
    false,
    /GitHub-hosted/,
    { "README.txt": "not a workflow\n" },
  );
});

test("ops policy private runner check accepts flow labels with self-hosted", async () => {
  await assertPrivateRunnerPolicy(
    "pm-private-flow-self-hosted",
    `name: CI
on: [push]
jobs:
  test:
    runs-on: { labels: [self-hosted, ubuntu-latest] }
    steps:
      - run: echo hi
`,
    true,
  );
});

test("ops policy reports unreadable private workflow entries", { skip: process.platform === "win32" }, async () => {
  const ext = await harness();
  const repo = join(tmpRoot, "pm-private-broken-workflow");
  mkdirSync(join(repo, ".github", "workflows"), { recursive: true });
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "pm-private-broken-workflow" }) + "\n");
  symlinkSync(join(repo, "missing-workflow-target"), join(repo, ".github", "workflows", "broken.yml"));
  try {
    await withScenarioBin("bin-private-broken-workflow", async () => {
      process.env.PM_OPS_FAKE_SCENARIO = "private";
      const result = await runCmd<PolicyResult>(ext, "ops policy", { repos: [repo] });
      const runner = result.repos[0].checks.find(({ id }) => id === "private-no-runners");
      assert.strictEqual(runner?.pass, false);
      assert.match(runner?.message ?? "", /private repo uses GitHub-hosted runners/);
      assert.match(runner?.details?.join("\n") ?? "", /broken\.yml: unable to read workflow/);
    });
  } finally {
    await ext.deactivate();
  }
});

test("ops policy accepts additional repo paths after --repos", async () => {
  const ext = await harness();
  const otherRepo = join(tmpRoot, "pm-other");
  mkdirSync(join(otherRepo, ".github", "workflows"), { recursive: true });
  writeFileSync(join(otherRepo, "package.json"), JSON.stringify({
    name: "pm-other",
    version: "2026.7.6",
    type: "module",
    scripts: {
      typecheck: "true",
      test: "true",
      build: "true",
      "release:check": "true",
      changelog: "true",
      "changelog:check": "true",
    },
    devDependencies: { "pm-changelog": "^2026.7.6" },
  }) + "\n");
  const result = await runCmd<PolicyResult>(ext, "ops policy", { repos: [fixtureRepo] }, [otherRepo]);
  assert.strictEqual(result.summary.total, 2);
  assert.deepStrictEqual(result.repos.map((r) => r.name), ["pm-fixture", "pm-other"]);
  await ext.deactivate();
});

/** A structurally valid release caller whose pin matches the bundled v2026.10.21 snapshot entry. */
const RELEASE_CALLER_PINNED_TO_SNAPSHOT = `name: Release
on:
  schedule:
    - cron: "0 9 * * *"
  workflow_dispatch:
permissions: {}
jobs:
  release:
    uses: unbraind/pm-ops/.github/workflows/daily-release.yml@eba7d5262fd75e67afce0caad29dae7dc7dfbaeb # v2026.10.21
    permissions:
      contents: write
      pull-requests: write
      actions: write
      id-token: write
      issues: write
`;

/** Write one repository with a valid release caller and standard package metadata. */
function writeReleaseCallerRepo(name: string, root: string): string {
  const repo = join(root, name);
  mkdirSync(join(repo, ".github", "workflows"), { recursive: true });
  writeStandardPackage(repo, name);
  writeFileSync(join(repo, ".github", "workflows", "release.yml"), RELEASE_CALLER_PINNED_TO_SNAPSHOT);
  return repo;
}

/** List every tool invocation logged by a counting canonical tag bin. */
function readToolCalls(log: string): string[] {
  return existsSync(log) ? readFileSync(log, "utf-8").split("\n").filter((line) => line.trim() !== "") : [];
}

/** Install counting gh/curl stubs serving canned canonical tag refs, logging each call. */
async function withCanonicalTagBin<T>(
  name: string,
  refs: string,
  offline: string | undefined,
  callback: (log: string) => Promise<T>,
): Promise<T> {
  const root = join(tmpRoot, name);
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const log = join(root, "tag-calls.log");
  const fixture = join(root, "refs");
  writeFileSync(fixture, refs);
  const stubs: Record<string, string> = {
    gh: "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$CANONICAL_TAG_CALL_LOG\"\ncat \"$CANONICAL_TAG_FIXTURE\"\n",
    curl: "#!/bin/sh\nprintf '%s\\n' curl >> \"$CANONICAL_TAG_CALL_LOG\"\nexit 7\n",
  };
  for (const [tool, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, tool), body);
    chmodSync(join(bin, tool), 0o755);
  }
  const previous = {
    PATH: process.env.PATH,
    PM_OPS_OFFLINE: process.env.PM_OPS_OFFLINE,
    CANONICAL_TAG_FIXTURE: process.env.CANONICAL_TAG_FIXTURE,
    CANONICAL_TAG_CALL_LOG: process.env.CANONICAL_TAG_CALL_LOG,
  };
  if (offline === undefined) delete process.env.PM_OPS_OFFLINE;
  else process.env.PM_OPS_OFFLINE = offline;
  process.env.PATH = `${bin}${delimiter}${previous.PATH ?? ""}`;
  process.env.CANONICAL_TAG_FIXTURE = fixture;
  process.env.CANONICAL_TAG_CALL_LOG = log;
  try {
    return await callback(log);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** Write a release-caller-only policy bundle and return its path. */
function writeReleaseCallerPolicy(root: string, name: string): string {
  const policyFile = join(root, name);
  writeFileSync(policyFile, JSON.stringify({ checks: [{ id: "release-caller", severity: "error" }] }));
  return policyFile;
}

test("ops policy resolves canonical release tags once per policy run", async () => {
  const ext = await harness();
  const repos = ["pm-caller-a", "pm-caller-b", "pm-caller-c"].map((name) => writeReleaseCallerRepo(name, tmpRoot));
  const different = join(repos[2], ".github/workflows/release.yml");
  writeFileSync(different, readFileSync(different, "utf8").replace("v2026.10.21", "v2026.07.06-2"));
  const policyFile = writeReleaseCallerPolicy(tmpRoot, "release-caller-policy.json");
  const refs = "refs/tags/v2026.10.21\tcommit\teba7d5262fd75e67afce0caad29dae7dc7dfbaeb\n";
  const allRefs = refs + "refs/tags/v2026.07.06-2\tcommit\teba7d5262fd75e67afce0caad29dae7dc7dfbaeb\nrefs/tags/v2026.07.06-20\ttag\tinvalid\n";
  await withCanonicalTagBin("release-caller-policy-bin", allRefs, undefined, async (log) => {
    const result = await runCmd<PolicyResult>(ext, "ops policy", { repos, policy: policyFile });
    for (const repo of result.repos) {
      const check = repo.checks.find((entry) => entry.id === "release-caller");
      assert.ok(check, "release-caller check should exist");
      assert.strictEqual(check.pass, true, check.message);
    }
    assert.deepStrictEqual(readToolCalls(log).map(line => line.split(" ").find(arg => arg.startsWith("repos/"))), [
      "repos/unbraind/pm-ops/git/matching-refs/tags/v2026.10.21",
      "repos/unbraind/pm-ops/git/matching-refs/tags/v2026.07.06-2",
    ], "only distinct pinned tags are fetched, without peeling unrelated tags");
  });
  await ext.deactivate();
});

test("ops policy makes no canonical tag network calls while offline", async () => {
  const ext = await harness();
  const repo = writeReleaseCallerRepo("pm-caller-offline", tmpRoot);
  const policyFile = writeReleaseCallerPolicy(tmpRoot, "release-caller-offline-policy.json");
  const refs = "refs/tags/v2026.10.21\tcommit\teba7d5262fd75e67afce0caad29dae7dc7dfbaeb\n";
  await withCanonicalTagBin("release-caller-offline-bin", refs, "1", async (log) => {
    const result = await runCmd<PolicyResult>(ext, "ops policy", { repos: [repo], policy: policyFile });
    const check = result.repos[0].checks.find((entry) => entry.id === "release-caller");
    assert.ok(check, "release-caller check should exist");
    assert.strictEqual(check.pass, true, check.message);
    assert.deepStrictEqual(readToolCalls(log), [], "offline policy runs must not contact the canonical API");
  });
  await ext.deactivate();
});

test("ops policy --strict exits non-zero on failures", async () => {
  const ext = await harness();
  const badDir = join(tmpRoot, "pm-bad");
  mkdirSync(badDir, { recursive: true });
  writeFileSync(join(badDir, "package.json"), JSON.stringify({ name: "pm-bad", version: "0.0.1" }) + "\n");
  await assert.rejects(
    runCmd(ext, "ops policy", { repos: [badDir], strict: true }),
    /strict mode|check\(s\) failed/,
    "strict mode should throw on failures",
  );
  await ext.deactivate();
});

test("ops policy validates custom bundles, filters, and strict output routes", async () => {
  const ext = await harness();
  const policyFile = join(tmpRoot, "custom-policy.json");
  writeFileSync(policyFile, JSON.stringify({ checks: [
    { id: "naming", severity: "error", repo_filter: "*" },
    { id: "naming", severity: "warning", repo_filter: "pm-fixture" },
    { id: "required-scripts", severity: "error", params: { scripts: ["release:check"] } },
    { id: "required-workflows", severity: "error", params: { workflows: ["ci.yml"] } },
    { id: "required-scripts", severity: "error" },
    { id: "required-workflows", severity: "error" },
    { id: "future-check", severity: "info", repo_filter: basename(fixtureRepo) },
    { id: "naming", severity: "error", repo_filter: "different-repo" },
  ] }) + "\n");
  const result = await runCmd<PolicyResult>(ext, "ops policy", { repos: [fixtureRepo], policy: policyFile });
  assert.strictEqual(result.repos[0].checks.length, 7);
  assert.strictEqual(result.summary.failed, 1);
  assert.strictEqual(result.summary.by_severity.info, 1);

  const invalid = join(tmpRoot, "invalid-policy.json");
  writeFileSync(invalid, "{not json}\n");
  await assert.rejects(runCmd(ext, "ops policy", { repos: [fixtureRepo], policy: invalid }), /not a valid policy bundle/);

  const outFile = join(tmpRoot, "strict-policy.md");
  await assert.rejects(
    runCmd(ext, "ops policy", { repos: [fixtureRepo], policy: policyFile, strict: true, format: "markdown", output: outFile }),
    /strict mode/,
  );
  assert.match(readFileSync(outFile, "utf8"), /future-check/);
  await assert.rejects(
    runCmd(ext, "ops policy", { repos: [fixtureRepo], policy: policyFile, strict: true, format: "markdown" }),
    /strict mode/,
  );
  await ext.deactivate();
});

// ---------------------------------------------------------------------------
// ops verify-release
// ---------------------------------------------------------------------------

test("ops verify-release runs the release gate matrix on the fixture", async () => {
  const ext = await harness();
  const result = await runCmd<VerifyResult>(ext, "ops verify-release", { repos: [fixtureRepo] });
  assert.ok(result, "verify-release should return a result");
  assert.ok(Array.isArray(result.repos));
  assert.strictEqual(result.repos.length, 1);
  const repo = result.repos[0];
  assert.ok(Array.isArray(repo.checks), "checks should be an array");
  assert.ok(repo.checks.length >= 1, "at least one release check should run");
  for (const c of repo.checks) {
    assert.ok(typeof c.name === "string");
    assert.ok(typeof c.pass === "boolean");
    assert.ok(typeof c.duration_ms === "number");
  }
  assert.strictEqual(repo.failed, 0, "fixture release:check should pass");
  assert.strictEqual(result.summary.passed, 1);
  assert.strictEqual(result.summary.failed, 0);
  await ext.deactivate();
});

test("ops verify-release strips test and inherited npm configuration from release gates", async () => {
  const ext = await harness();
  const repo = join(tmpRoot, "pm-node-test-context");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "package.json"), JSON.stringify({
    name: "pm-node-test-context",
    version: "2026.7.31",
    scripts: {
      "release:check": "node -e \"if (process.env.NODE_TEST_CONTEXT || Object.entries(process.env).some(([key, value]) => key.toLowerCase() === 'npm_config_allow_scripts' && value === 'pm-ops-inherited')) process.exit(9)\"",
    },
  }) + "\n");
  const originalContext = process.env.NODE_TEST_CONTEXT;
  const originalAllowScripts = process.env.npm_config_allow_scripts;
  process.env.NODE_TEST_CONTEXT = "child-v8";
  process.env.npm_config_allow_scripts = "pm-ops-inherited";
  try {
    const result = await runCmd<VerifyResult>(ext, "ops verify-release", { repos: [repo] });
    assert.strictEqual(result.repos[0].failed, 0);
    assert.strictEqual(result.summary.failed, 0);
  } finally {
    if (originalContext === undefined) delete process.env.NODE_TEST_CONTEXT;
    else process.env.NODE_TEST_CONTEXT = originalContext;
    if (originalAllowScripts === undefined) delete process.env.npm_config_allow_scripts;
    else process.env.npm_config_allow_scripts = originalAllowScripts;
    await ext.deactivate();
  }
});

test("ops verify-release fails when no release gate scripts exist", async () => {
  const ext = await harness();
  const repo = join(tmpRoot, "pm-no-release");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "pm-no-release", version: "2026.7.6", scripts: {} }) + "\n");
  await assert.rejects(
    runCmd(ext, "ops verify-release", { repos: [repo] }),
    /verify-release: 1 repo\(s\) failed/,
  );
  await ext.deactivate();
});

test("ops verify-release reports missing repo paths clearly", async () => {
  const ext = await harness();
  const missingRepo = join(tmpRoot, "pm-missing-release");
  await assert.rejects(
    runCmd(ext, "ops verify-release", { repos: [missingRepo] }),
    /verify-release: 1 repo\(s\) failed/,
  );
  await ext.deactivate();
});

test("ops verify-release --output writes to a file", async () => {
  const ext = await harness();
  const outFile = join(tmpRoot, "verify-release.md");
  const result = await runCmd<WrittenResult>(ext, "ops verify-release", { repos: [fixtureRepo], format: "markdown", output: outFile });
  assertWrittenOutput(result, outFile, [/pm-ops verify-release/, /\| pm-fixture \|/]);
  await ext.deactivate();
});

test("ops verify-release --format json --output writes JSON and creates parent directories", async () => {
  const ext = await harness();
  const outFile = join(tmpRoot, "reports", "verify-release.json");
  const result = await runCmd<WrittenResult>(ext, "ops verify-release", { repos: [fixtureRepo], format: "json", output: outFile });
  assert.strictEqual(result.written_to, outFile);
  const body = readFileSync(outFile, "utf-8");
  assert.doesNotThrow(() => JSON.parse(body));
  assert.match(body, /"summary"/);
  await ext.deactivate();
});

test("ops verify-release exercises fallback checks and every stdout failure format", async () => {
  const ext = await harness();
  const repo = join(tmpRoot, "pm-fallback-release");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "package.json"), JSON.stringify({
    name: "pm-fallback-release",
    scripts: {
      typecheck: "node -e \"process.exit(0)\"",
      build: "node -e \"process.stderr.write('build failed\\n'); process.exit(1)\"",
    },
  }) + "\n");

  for (const format of ["json", "markdown", "toon"] as const) {
    await assert.rejects(
      runCmd(ext, "ops verify-release", { repos: [repo], format }),
      /verify-release: 1 repo\(s\) failed/,
    );
  }
  const outFile = join(tmpRoot, "failed-release.md");
  await assert.rejects(
    runCmd(ext, "ops verify-release", { repos: [repo], format: "markdown", output: outFile }),
    /verify-release: 1 repo\(s\) failed/,
  );
  assert.match(readFileSync(outFile, "utf8"), /build failed/);

  const json = await runCmd<RenderedResult>(ext, "ops verify-release", { repos: [fixtureRepo], format: "json" });
  assert.strictEqual(parseJson<{ summary: { passed: number } }>(json.output).summary.passed, 1);
  const markdown = await runCmd<RenderedResult>(ext, "ops verify-release", { repos: [fixtureRepo], format: "markdown" });
  assert.match(markdown.output, /pm-ops verify-release/);
  await ext.deactivate();
});

// ---------------------------------------------------------------------------
// ops report
// ---------------------------------------------------------------------------

test("ops report --format markdown combines scan + policy into a table", async () => {
  const ext = await harness();
  const result = await runCmd<RenderedResult>(ext, "ops report", { repos: [fixtureRepo], format: "markdown" });
  assert.ok(result?.pmOpsRendered === true, "report markdown should be a rendered marker");
  assert.match(result.output, /pm-ops scan/);
  assert.match(result.output, /pm-ops policy/);
  assert.match(result.output, /\| repo \|/);
  assert.match(result.output, /\| pm-fixture \|/);
  // Enhanced report should include a timestamp header
  assert.match(result.output, /Generated:/);
  assert.match(result.output, /Fleet Report/);
  await ext.deactivate();
});

test("ops report --include-release adds verify-release section", async () => {
  const ext = await harness();
  const result = await runCmd<RenderedResult>(ext, "ops report", { repos: [fixtureRepo], format: "markdown", "include-release": true });
  assert.ok(result?.pmOpsRendered === true);
  assert.match(result.output, /pm-ops scan/);
  assert.match(result.output, /pm-ops policy/);
  assert.match(result.output, /pm-ops verify-release/);
  await ext.deactivate();
});

test("ops report --output writes to a file and returns a summary", async () => {
  const ext = await harness();
  const outFile = join(tmpRoot, "fleet-report.md");
  const result = await runCmd<WrittenResult>(ext, "ops report", { repos: [fixtureRepo], format: "markdown", output: outFile });
  assertWrittenOutput(result, outFile, [/pm-ops scan/, /pm-ops policy/]);
  await ext.deactivate();
});

test("ops report --format json --output writes JSON and creates parent directories", async () => {
  const ext = await harness();
  const outFile = join(tmpRoot, "reports", "fleet-report.json");
  const result = await runCmd<WrittenResult>(ext, "ops report", { repos: [fixtureRepo], format: "json", output: outFile });
  assert.strictEqual(result.written_to, outFile);
  const body = readFileSync(outFile, "utf-8");
  const parsed = JSON.parse(body) as ReportResult;
  assert.ok(parsed.scan, "json report should include scan section");
  assert.ok(parsed.policy, "json report should include policy section");
  await ext.deactivate();
});

// ---------------------------------------------------------------------------
// ops status
// ---------------------------------------------------------------------------

test("ops status produces a quick fleet overview", async () => {
  const ext = await harness();
  const result = await runCmd<StatusResult>(ext, "ops status", { repos: [fixtureRepo] });
  assert.ok(result, "status should return a result");
  assert.ok(Array.isArray(result.repos));
  assert.strictEqual(result.repos.length, 1);
  assert.strictEqual(result.repos[0].name, "pm-fixture");
  assert.strictEqual(result.repos[0].ready, true, "fixture should be ready");
  assert.strictEqual(result.repos[0].issues.length, 0, "fixture should have no issues");
  assert.strictEqual(result.summary.total, 1);
  assert.strictEqual(result.summary.ready, 1);
  assert.strictEqual(result.summary.not_ready, 0);
  await ext.deactivate();
});

test("ops status reports a clear error for missing repo paths", async () => {
  const ext = await harness();
  const missingRepo = join(tmpRoot, "pm-missing-status");
  const result = await runCmd<StatusResult>(ext, "ops status", { repos: [missingRepo] });
  assert.strictEqual(result.repos.length, 1);
  assert.strictEqual(result.repos[0].name, "pm-missing-status");
  assert.strictEqual(result.repos[0].ready, false);
  assert.deepStrictEqual(result.repos[0].issues, ["repository directory does not exist"]);
  assert.strictEqual(result.summary.not_ready, 1);
  await ext.deactivate();
});

test("ops status does not report ready when an online security audit is unavailable", async () => {
  const ext = await harness();
  const bin = createAuditFailureBin("bin-status-audit-unavailable");
  await withAuditEnv(bin, async () => {
    const result = await runCmd<StatusResult>(ext, "ops status", { repos: [fixtureRepo] });
    assert.strictEqual(result.repos[0].ready, false);
    assert.match(result.repos[0].issues.join("\n"), /audit unavailable: npm audit failed: \[EAI_AGAIN\] registry unavailable/);
    process.env.PM_OPS_OFFLINE = "1";
    const offline = await runCmd<StatusResult>(ext, "ops status", { repos: [fixtureRepo] });
    assert.strictEqual(offline.repos[0].ready, true);
    assert.strictEqual(offline.repos[0].issues.length, 0);
  });
  await ext.deactivate();
});

test("ops status --format markdown emits a compact table", async () => {
  const ext = await harness();
  const result = await runCmd<RenderedResult>(ext, "ops status", { repos: [fixtureRepo], format: "markdown" });
  assert.ok(result?.pmOpsRendered === true);
  assert.match(result.output, /pm-ops status/);
  assert.match(result.output, /\| repo \|/);
  assert.match(result.output, /\| pm-fixture \|/);
  await ext.deactivate();
});

test("existing sparse repos retain explicit unknowns across status, policy, audit, and outdated reports", async () => {
  const ext = await harness();
  const repo = join(tmpRoot, "pm-sparse");
  mkdirSync(repo, { recursive: true });

  const status = await runCmd<StatusResult>(ext, "ops status", { repos: [repo] });
  assert.strictEqual(status.repos[0].name, null);
  assert.strictEqual(status.repos[0].ready, false);
  assert.deepStrictEqual(status.repos[0].issues, [
    "strict TS not enabled",
    "no CHANGELOG.md",
    "no release workflow",
    "no CI workflow",
    "pm-changelog not wired",
  ]);
  const statusMarkdown = await runCmd<RenderedResult>(ext, "ops status", { repos: [repo], format: "markdown" });
  assert.match(statusMarkdown.output, /\| pm-sparse \| - \| no \| \? \|/);

  const policy = await runCmd<PolicyResult>(ext, "ops policy", { repos: [repo] });
  assert.match(policy.repos[0].checks.find(({ id }) => id === "naming")?.message ?? "", /has no name/);
  assert.match(policy.repos[0].checks.find(({ id }) => id === "pm-duplicate-titles")?.message ?? "", /no pm workspace/);

  const outdated = await runCmd<RenderedResult>(ext, "ops outdated", { repos: [repo], format: "markdown" });
  assert.match(outdated.output, /## pm-sparse/);
  const audit = await runCmd<RenderedResult>(ext, "ops audit", { repos: [repo], format: "markdown" });
  assert.match(audit.output, /\| pm-sparse \| \? \| \? \| \? \| \? \| \? \| \? \|/);

  await assert.rejects(runCmd(ext, "ops verify-release", { repos: [repo], format: "markdown" }), /1 repo\(s\) failed/);
  await ext.deactivate();
});

test("markdown reports label an existing repo without package metadata by directory name", async () => {
  const ext = await harness();
  const repo = join(tmpRoot, "pm-unnamed");
  mkdirSync(repo, { recursive: true });

  const scan = await runCmd<RenderedResult>(ext, "ops scan", { repos: [repo], format: "markdown" });
  assert.match(scan.output, /\| pm-unnamed \| - \|/);
  const policy = await runCmd<RenderedResult>(ext, "ops policy", { repos: [repo], format: "markdown" });
  assert.match(policy.output, /\| pm-unnamed \| naming \|/);
  const outdated = await runCmd<RenderedResult>(ext, "ops outdated", { repos: [repo], format: "markdown" });
  assert.match(outdated.output, /## pm-unnamed/);
  const audit = await runCmd<RenderedResult>(ext, "ops audit", { repos: [repo], format: "markdown" });
  assert.match(audit.output, /\| pm-unnamed \| \? \|/);
  await ext.deactivate();
});

test("ops status surfaces pending merge receipts without making them the readiness gate", async () => {
  const ext = await harness();
  const result = await runCmd<StatusResult>(ext, "ops status", { repos: [conflictingMergeLab.path] });
  assert.match(result.repos[0].issues.join("\n"), /1 pending merge receipt/);
  await ext.deactivate();
});

// ---------------------------------------------------------------------------
// ops audit
// ---------------------------------------------------------------------------

test("ops audit produces a vulnerability summary", async () => {
  const ext = await harness();
  const result = await runCmd<AuditResult>(ext, "ops audit", { repos: [fixtureRepo] });
  assertReportSummary(result, "total");
  assert.ok(typeof result.summary.clean === "number");
  assert.ok(typeof result.summary.unknown === "number");
  await ext.deactivate();
});

test("ops audit --format markdown emits a vulnerability table", async () => {
  const ext = await harness();
  const result = await runCmd<RenderedResult>(ext, "ops audit", { repos: [fixtureRepo], format: "markdown" });
  assert.ok(result?.pmOpsRendered === true);
  assert.match(result.output, /pm-ops audit/);
  assert.match(result.output, /unknown/);
  assert.match(result.output, /\| repo \|/);
  assert.match(result.output, /\| pm-fixture \|/);
  await ext.deactivate();
});

// ---------------------------------------------------------------------------
// ops outdated
// ---------------------------------------------------------------------------

test("ops outdated produces a dependency freshness report", async () => {
  const ext = await harness();
  const result = await runCmd<OutdatedResult>(ext, "ops outdated", { repos: [fixtureRepo] });
  assertReportSummary(result, "total_outdated");
  await ext.deactivate();
});

test("ops outdated --format markdown emits a well-formed report", async () => {
  const ext = await harness();
  const result = await runCmd<RenderedResult>(ext, "ops outdated", { repos: [fixtureRepo], format: "markdown" });
  assert.ok(result?.pmOpsRendered === true);
  assert.match(result.output, /pm-ops outdated/);
  assert.match(result.output, /Unable to check outdated dependencies: offline mode enabled/);
  assert.doesNotMatch(result.output, /All dependencies are up to date/);
  await ext.deactivate();
});

test("online audit and outdated reports preserve actionable npm and GitHub data", async () => {
  const ext = await harness();
  const environment = installScenarioBin("bin-fleet-success");
  const { bin } = environment;
  try {
    process.env.PM_OPS_FAKE_SCENARIO = "outdated";
    const outdated = await runCmd<OutdatedResult>(ext, "ops outdated", { repos: [fixtureRepo] });
    assert.strictEqual(outdated.summary.total_outdated, 1);
    assert.deepStrictEqual(outdated.repos[0].outdated[0], {
      name: "example",
      current: "1.0.0",
      wanted: "1.1.0",
      latest: "2.0.0",
      type: "dependencies",
    });
    const outdatedMarkdown = await runCmd<RenderedResult>(ext, "ops outdated", { repos: [fixtureRepo], format: "markdown" });
    assert.match(outdatedMarkdown.output, /\| example \| 1\.0\.0 \| 1\.1\.0 \| 2\.0\.0 \| dependencies \|/);

    process.env.PM_OPS_FAKE_SCENARIO = "outdated-error";
    const failedOutdated = await runCmd<OutdatedResult>(ext, "ops outdated", { repos: [fixtureRepo] });
    assert.strictEqual(failedOutdated.repos[0].count, null);
    assert.match(failedOutdated.repos[0].error ?? "", /EFAIL.*fleet unavailable/);

    process.env.PM_OPS_FAKE_SCENARIO = "outdated-code";
    const codeOnly = await runCmd<OutdatedResult>(ext, "ops outdated", { repos: [fixtureRepo] });
    assert.match(codeOnly.repos[0].error ?? "", /npm error code ECODE/);

    process.env.PM_OPS_FAKE_SCENARIO = "outdated-invalid-fail";
    const invalidFailure = await runCmd<ScanResult>(ext, "ops scan", { repos: [fixtureRepo] });
    assert.strictEqual(invalidFailure.repos[0].outdated_count, null);

    process.env.PM_OPS_FAKE_SCENARIO = "outdated-defaults";
    const defaults = await runCmd<OutdatedResult>(ext, "ops outdated", { repos: [fixtureRepo] });
    assert.deepStrictEqual(defaults.repos[0].outdated[0], { name: "example", current: "-", wanted: "-", latest: "-", type: "-" });

    process.env.PM_OPS_FAKE_SCENARIO = "up-to-date";
    const upToDate = await runCmd<RenderedResult>(ext, "ops outdated", { repos: [fixtureRepo], format: "markdown" });
    assert.match(upToDate.output, /All dependencies are up to date/);

    process.env.PM_OPS_FAKE_SCENARIO = "audit-vulns";
    const audit = await runCmd<AuditResult>(ext, "ops audit", { repos: [fixtureRepo] });
    assert.deepStrictEqual(audit.repos[0], {
      path: fixtureRepo,
      name: "pm-fixture",
      critical: 1,
      high: 2,
      moderate: 3,
      low: 4,
      total: 10,
      ok: false,
    });
    assert.strictEqual(audit.summary.total_critical, 1);
    assert.strictEqual(audit.summary.total_high, 2);
    const auditMarkdown = await runCmd<RenderedResult>(ext, "ops audit", { repos: [fixtureRepo], format: "markdown" });
    assert.match(auditMarkdown.output, /\| vulns \|/);
    const status = await runCmd<StatusResult>(ext, "ops status", { repos: [fixtureRepo] });
    assert.match(status.repos[0].issues.join("\n"), /1 critical vuln\(s\).*2 high vuln\(s\)/s);
    assert.strictEqual(status.repos[0].ready, false);
    const scan = await runCmd<ScanResult>(ext, "ops scan", { repos: [fixtureRepo] });
    assert.strictEqual(scan.repos[0].open_prs, 1);
    assert.strictEqual(scan.repos[0].open_issues, 2);
    assert.strictEqual(scan.repos[0].ready, false);

    process.env.PM_OPS_FAKE_SCENARIO = "audit-empty";
    const clean = await runCmd<AuditResult>(ext, "ops audit", { repos: [fixtureRepo] });
    assert.deepStrictEqual(clean.repos[0], {
      path: fixtureRepo,
      name: "pm-fixture",
      critical: 0,
      high: 0,
      moderate: 0,
      low: 0,
      total: 0,
      ok: true,
    });

    const unnamed = join(tmpRoot, "pm-online-unnamed");
    mkdirSync(unnamed, { recursive: true });
    const unnamedAudit = await runCmd<AuditResult>(ext, "ops audit", { repos: [unnamed] });
    assert.strictEqual(unnamedAudit.repos[0].name, null);
    const cleanMarkdown = await runCmd<RenderedResult>(ext, "ops audit", { repos: [unnamed], format: "markdown" });
    assert.match(cleanMarkdown.output, /\| clean \|/);
    process.env.PM_OPS_FAKE_SCENARIO = "outdated-defaults";
    const unnamedOutdated = await runCmd<OutdatedResult>(ext, "ops outdated", { repos: [unnamed] });
    assert.strictEqual(unnamedOutdated.repos[0].name, null);
    const unnamedOutdatedMarkdown = await runCmd<RenderedResult>(ext, "ops outdated", { repos: [unnamed], format: "markdown" });
    assert.match(unnamedOutdatedMarkdown.output, /## pm-online-unnamed/);

    process.env.PM_OPS_FAKE_SCENARIO = "audit-string";
    assert.match((await runCmd<ScanResult>(ext, "ops scan", { repos: [fixtureRepo] })).repos[0].errors.join("\n"), /registry unavailable/);
    process.env.PM_OPS_FAKE_SCENARIO = "audit-object-empty";
    assert.match((await runCmd<ScanResult>(ext, "ops scan", { repos: [fixtureRepo] })).repos[0].errors.join("\n"), /\[unknown\] unknown error/);

    for (const scenario of ["gh-fail", "gh-invalid"] as const) {
      process.env.PM_OPS_FAKE_SCENARIO = scenario;
      const ghUnavailable = await runCmd<ScanResult>(ext, "ops scan", { repos: [fixtureRepo] });
      assert.strictEqual(ghUnavailable.repos[0].open_prs, scenario === "gh-fail" ? null : 1);
      const policy = await runCmd<PolicyResult>(ext, "ops policy", { repos: [fixtureRepo] });
      assert.strictEqual(policy.repos[0].checks.find(({ id }) => id === "private-no-runners")?.pass, true);
    }

    process.env.PM_OPS_FAKE_SCENARIO = "up-to-date";
    const publicPolicy = await runCmd<PolicyResult>(ext, "ops policy", { repos: [fixtureRepo] });
    assert.strictEqual(publicPolicy.repos[0].checks.find(({ id }) => id === "private-no-runners")?.pass, true);

    process.env.PM_OPS_FAKE_SCENARIO = "gh-lists-invalid";
    const invalidLists = await runCmd<ScanResult>(ext, "ops scan", { repos: [fixtureRepo] });
    assert.strictEqual(invalidLists.repos[0].open_prs, null);
    assert.strictEqual(invalidLists.repos[0].open_issues, null);

    process.env.PM_OPS_FAKE_SCENARIO = "audit-missing";
    const unknown = await runCmd<RenderedResult>(ext, "ops audit", { repos: [fixtureRepo], format: "markdown" });
    assert.strictEqual(unknown.pmOpsRendered, true);
    const unavailable = await runCmd<ScanResult>(ext, "ops scan", { repos: [fixtureRepo] });
    assert.match(unavailable.repos[0].errors.join("\n"), /audit unavailable/);
    const unnamedUnknownAudit = await runCmd<AuditResult>(ext, "ops audit", { repos: [unnamed] });
    assert.strictEqual(unnamedUnknownAudit.repos[0].name, null);

    process.env.PM_OPS_FAKE_SCENARIO = "outdated-error";
    const unnamedFailedOutdated = await runCmd<RenderedResult>(ext, "ops outdated", { repos: [unnamed], format: "markdown" });
    assert.match(unnamedFailedOutdated.output, /## pm-online-unnamed/);

    if (process.platform !== "win32") {
      const brokenBin = join(tmpRoot, "bin-broken-npm");
      mkdirSync(brokenBin, { recursive: true });
      writeFileSync(join(brokenBin, "npm"), "#!/definitely/missing/interpreter\n");
      chmodSync(join(brokenBin, "npm"), 0o755);
      process.env.PATH = brokenBin;
      const spawnFailure = await runCmd<OutdatedResult>(ext, "ops outdated", { repos: [fixtureRepo] });
      assert.match(spawnFailure.repos[0].error ?? "", /ENOENT/);
      assert.strictEqual((await runCmd<OutdatedResult>(ext, "ops outdated", { repos: [unnamed] })).repos[0].name, null);
      const auditSpawnFailure = await runCmd<AuditResult>(ext, "ops audit", { repos: [fixtureRepo] });
      assert.strictEqual(auditSpawnFailure.repos[0].total, null);
      assert.strictEqual((await runCmd<AuditResult>(ext, "ops audit", { repos: [unnamed] })).repos[0].name, null);
      const scanSpawnFailure = await runCmd<ScanResult>(ext, "ops scan", { repos: [fixtureRepo] });
      assert.match(scanSpawnFailure.repos[0].errors.join("\n"), /npm audit failed:.*ENOENT/);
      await assert.rejects(runCmd(ext, "ops verify-release", { repos: [fixtureRepo] }), /failed/);
    }
  } finally {
    restoreScenarioBin(environment);
    await ext.deactivate();
  }
});

// ---------------------------------------------------------------------------
// ops metrics
// ---------------------------------------------------------------------------

test("ops metrics emits Prometheus exposition for the fixture pm workspace", async () => {
  const ext = await harness();
  const result = await runCmd<RenderedResult>(ext, "ops metrics", { repos: [fixtureRepo] });
  assert.strictEqual(result?.pmOpsRendered, true, "default output should be rendered Prometheus text");
  const body = result.output;
  // Every metric family must carry its HELP/TYPE header exactly once.
  for (const family of ["pm_items", "pm_active_items_by_type", "pm_stale_items", "pm_throughput_items", "pm_workspace_available", "pm_repos_scanned", "pm_scrape_duration_seconds"]) {
    assert.strictEqual((body.match(new RegExp(`^# TYPE ${family} `, "gm")) ?? []).length, 1, `${family} should declare TYPE once`);
  }
  // The fixture has two active Tasks: one current and one deliberately stale.
  assert.match(body, /pm_items\{repo="pm-fixture",status="open"\} 2/);
  assert.match(body, /pm_active_items_by_type\{repo="pm-fixture",type="task"\} 2/);
  assert.match(body, /pm_stale_items\{repo="pm-fixture"\} 1/);
  assert.match(body, /pm_throughput_items\{repo="pm-fixture",window="7d"\} 1/);
  assert.match(body, /pm_cycle_time_seconds\{repo="pm-fixture",quantile="0\.5"\}/);
  assert.match(body, /pm_workspace_available\{repo="pm-fixture"\} 1/);
  assert.match(body, /^pm_repos_scanned 1$/m);
  // Sample lines must be valid exposition format (no NaN, well-formed labels).
  assert.doesNotMatch(body, /\bNaN\b/);
  await ext.deactivate();
});

test("ops metrics --json exposes the structured routing contract", async () => {
  const ext = await harness();
  // `--json` is a host-owned global read from ctx.global, so pass it via the
  // global override. Structured stdout returns the bare result object (no
  // renderedCommandResult wrapper) so `pm ops metrics --json | jq .repos`
  // works under the CLI's global renderer.
  const payload = await runCmd<MetricsResult>(ext, "ops metrics", { repos: [fixtureRepo] }, [], { json: true });
  assert.deepStrictEqual(payload.repos.map((r) => r.path), [fixtureRepo]);
  assert.strictEqual(payload.repos[0].available, true);
  assert.strictEqual(payload.repos[0].repo, "pm-fixture");
  assert.strictEqual(payload.repos[0].status_counts.open, 2);
  assert.strictEqual(payload.repos_scanned, 1);
  assert.strictEqual(typeof payload.generated_at, "string");
  const explicit = await runCmd<RenderedResult>(ext, "ops metrics", { repos: [fixtureRepo], format: "json" });
  const explicitPayload = parseJson<MetricsResult>(explicit.output);
  assert.deepStrictEqual(explicitPayload.repos.map((r) => r.path), [fixtureRepo]);
  assert.strictEqual(explicitPayload.repos_scanned, 1);
  await ext.deactivate();
});

test("ops metrics writes Prometheus and structured reports", async () => {
  const ext = await harness();
  const prometheusFile = join(tmpRoot, "reports", "pm.prom");
  const prometheus = await runCmd<WrittenResult>(ext, "ops metrics", { repos: [fixtureRepo], output: prometheusFile, staleDays: "7" });
  assert.strictEqual(prometheus.format, "prometheus");
  assert.match(readFileSync(prometheusFile, "utf8"), /pm_repos_scanned 1/);

  const jsonFile = join(tmpRoot, "reports", "metrics.json");
  const json = await runCmd<WrittenResult>(ext, "ops metrics", { repos: [fixtureRepo], format: "json", output: jsonFile, "stale-days": "invalid" });
  assert.strictEqual(json.format, "json");
  assert.strictEqual(parseJson<{ repos_scanned: number }>(readFileSync(jsonFile, "utf8")).repos_scanned, 1);

  const toonFile = join(tmpRoot, "reports", "metrics.toon");
  const toon = await runCmd<WrittenResult>(ext, "ops metrics", { repos: [fixtureRepo], format: "toon", output: toonFile });
  assert.strictEqual(toon.format, "toon");
  assert.ok(readFileSync(toonFile, "utf8").length > 0);
  await ext.deactivate();
});

test("ops metrics marks a missing workspace unavailable without failing", async () => {
  const ext = await harness();
  const missingRepo = join(tmpRoot, "pm-metrics-missing");
  const payload = await runCmd<MetricsResult>(ext, "ops metrics", { repos: [missingRepo] }, [], { json: true });
  assert.deepStrictEqual(payload.repos.map((r) => r.path), [resolve(missingRepo)]);
  assert.strictEqual(payload.repos[0].available, false);
  assert.strictEqual(payload.repos_scanned, 0);
  const prometheus = await runCmd<RenderedResult>(ext, "ops metrics", { repos: [missingRepo] });
  assert.match(prometheus.output, /pm_workspace_available\{repo="pm-metrics-missing"\} 0/);

  const nongit = join(tmpRoot, "pm-metrics-nongit");
  mkdirSync(nongit, { recursive: true });
  const pmCommand = process.platform === "win32" ? "pm.cmd" : "pm";
  const initialized = spawnSync(pmCommand, ["init", "metrics nongit", "--pm-path", join(nongit, ".agents", "pm")], { cwd: nongit, encoding: "utf8" });
  assert.strictEqual(initialized.status, 0, initialized.stderr);
  rmSync(join(nongit, ".git"), { recursive: true, force: true });
  const nongitMetrics = await runCmd<RenderedResult>(ext, "ops metrics", { repos: [nongit] });
  assert.match(nongitMetrics.output, /pm_workspace_available\{repo="pm-metrics-nongit"\} 1/);
  assert.match(nongitMetrics.output, /pm_merge_driver_installed\{repo="pm-metrics-nongit"\} 0/);
  await ext.deactivate();
});

test("ops metrics rejects a stale pm list envelope instead of treating it as item data", async () => {
  const ext = await harness();
  const bin = join(tmpRoot, "bin-stale-pm-envelope");
  mkdirSync(bin, { recursive: true });
  if (process.platform === "win32") {
    writeFileSync(join(bin, "pm.cmd"), "@echo off\necho {\"results\":[]}\n");
  } else {
    writeFileSync(join(bin, "pm"), "#!/usr/bin/env sh\nprintf '{\"results\":[]}\\n'\n");
    chmodSync(join(bin, "pm"), 0o755);
  }
  try {
    await assertMetricsUnavailable(ext, `${bin}${delimiter}${process.env.PATH ?? ""}`);
  } finally {
    await ext.deactivate();
  }
});

test("ops metrics accepts only complete real item-list envelopes and requests full unbounded output", async () => {
  const localPm = fileURLToPath(
    new URL(process.platform === "win32" ? "../node_modules/.bin/pm.cmd" : "../node_modules/.bin/pm", import.meta.url),
  );
  const captured = spawnSync(
    localPm,
    [
      "--pm-path",
      join(fixtureRepo, ".agents", "pm"),
      "list",
      "--all",
      "--json",
      "--output-budget",
      "unbounded",
      "--output-limit",
      "unbounded",
      "--output-include",
      "full",
    ],
    { encoding: "utf-8", timeout: 30_000 },
  );
  assert.strictEqual(captured.status, 0, `capturing the real canonical list envelope failed: ${captured.stderr}`);
  assert.strictEqual(captured.stderr, "", "the canonical installed-CLI read must not emit deprecation diagnostics");
  const realEnvelope = parseJson<Record<string, unknown>>(captured.stdout);
  assert.ok(Array.isArray(realEnvelope.items) && realEnvelope.items.length > 0, "the real envelope must carry item rows");
  assert.strictEqual(realEnvelope.truncated, false);
  assert.strictEqual(realEnvelope.has_more, false);
  assert.strictEqual(realEnvelope.next_cursor, null);

  const bin = join(tmpRoot, "bin-pm-completeness");
  const payloadPath = join(tmpRoot, "pm-completeness-envelope.json");
  const argvPath = join(tmpRoot, "pm-completeness-argv.txt");
  mkdirSync(bin, { recursive: true });
  if (process.platform === "win32") {
    writeFileSync(
      join(bin, "pm.cmd"),
      "@echo off\r\n>> \"%PM_OPS_ARGV_PATH%\" echo %*\r\ntype \"%PM_OPS_ENVELOPE_PATH%\"\r\n",
    );
  } else {
    writeFileSync(
      join(bin, "pm"),
      "#!/usr/bin/env sh\nprintf '%s\\n' \"$*\" >> \"$PM_OPS_ARGV_PATH\"\ncat \"$PM_OPS_ENVELOPE_PATH\"\n",
      { mode: 0o755 },
    );
    chmodSync(join(bin, "pm"), 0o755);
  }

  const previousPath = process.env.PATH;
  const previousPayloadPath = process.env.PM_OPS_ENVELOPE_PATH;
  const previousArgvPath = process.env.PM_OPS_ARGV_PATH;
  const runEnvelope = async (envelope: Record<string, unknown>): Promise<MetricsResult> => {
    writeFileSync(payloadPath, `${JSON.stringify(envelope)}\n`);
    const ext = await harness();
    try {
      return await runCmd<MetricsResult>(ext, "ops metrics", { repos: [fixtureRepo] }, [], { json: true });
    } finally {
      await ext.deactivate();
    }
  };

  try {
    process.env.PATH = `${bin}${delimiter}${previousPath ?? ""}`;
    process.env.PM_OPS_ENVELOPE_PATH = payloadPath;
    process.env.PM_OPS_ARGV_PATH = argvPath;
    writeFileSync(argvPath, "");
    assert.strictEqual((await runEnvelope(realEnvelope)).repos[0].available, true, "the unmodified real envelope must be accepted");
    const recordedArgv = readFileSync(argvPath, "utf-8");
    assert.match(
      recordedArgv,
      /(?:^|\s)--output-budget\s+unbounded(?:\s|$)/,
      "the child read must disable the host output budget explicitly",
    );
    assert.match(
      recordedArgv,
      /(?:^|\s)--output-limit\s+unbounded(?:\s|$)/,
      "the child read must disable the host row limit explicitly",
    );
    assert.match(
      recordedArgv,
      /(?:^|\s)--output-include\s+full(?:\s|$)/,
      "the child read must request complete item fields canonically",
    );
    assert.match(recordedArgv, /(?:^|\s)list\s+--all(?:\s|$)/, "the whole-workspace read must use pm list --all");
    assert.match(
      recordedArgv,
      /(?:^|\s)list\s+--status\s+blocked(?:\s|$)/,
      "the blocked-item read must use pm list --status blocked",
    );
    assert.doesNotMatch(recordedArgv, /(?:^|\s)(?:list-all|list-blocked|--full)(?:\s|$)/, "runtime reads must not use deprecated aliases");

    const mutations: Array<readonly [string, (envelope: Record<string, unknown>) => void]> = [
      ["truncated=true", (envelope) => { envelope.truncated = true; }],
      ["has_more=true", (envelope) => { envelope.has_more = true; }],
      ["next_cursor present", (envelope) => { envelope.next_cursor = "next-page"; }],
      ["completeness partial", (envelope) => {
        envelope.completeness = { ...(envelope.completeness as Record<string, unknown>), status: "partial" };
      }],
      ["completeness missing status", (envelope) => { envelope.completeness = {}; }],
      ["completeness missing", (envelope) => { delete envelope.completeness; }],
      ["completeness scalar", (envelope) => { envelope.completeness = "complete"; }],
      ["omission receipt reports omissions", (envelope) => {
        envelope.omission_receipt = {
          ...(envelope.omission_receipt as Record<string, unknown>),
          has_omissions: true,
          omitted_field_group_count: 1,
          omitted_field_groups: [{ name: "items", restore_with: "--output-budget unbounded" }],
        };
      }],
      ["omission receipt missing has_omissions", (envelope) => { envelope.omission_receipt = {}; }],
      ["omission receipt missing", (envelope) => { delete envelope.omission_receipt; }],
      ["omission receipt scalar", (envelope) => { envelope.omission_receipt = false; }],
      ["count understates rows", (envelope) => { envelope.count = (realEnvelope.items as unknown[]).length - 1; }],
      ["count is a numeric string", (envelope) => { envelope.count = String((realEnvelope.items as unknown[]).length); }],
      ["total exceeds rows", (envelope) => { envelope.total = (realEnvelope.items as unknown[]).length + 1; }],
      ["total is a numeric string", (envelope) => { envelope.total = String((realEnvelope.items as unknown[]).length); }],
      ["one row has no usable id", (envelope) => {
        const items = [...(realEnvelope.items as unknown[]), null];
        envelope.items = items;
        envelope.count = items.length;
        envelope.total = items.length;
      }],
      ["one row is a scalar", (envelope) => {
        const items = [...(realEnvelope.items as unknown[]), "not-an-item"];
        envelope.items = items;
        envelope.count = items.length;
        envelope.total = items.length;
      }],
      ["one object row has no id", (envelope) => {
        const items = [...(realEnvelope.items as unknown[]), { title: "missing id" }];
        envelope.items = items;
        envelope.count = items.length;
        envelope.total = items.length;
      }],
    ];
    for (const [signal, mutate] of mutations) {
      const envelope = structuredClone(realEnvelope);
      mutate(envelope);
      assert.strictEqual(
        (await runEnvelope(envelope)).repos[0].available,
        false,
        `${signal} must make the metrics source unavailable`,
      );
    }
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousPayloadPath === undefined) delete process.env.PM_OPS_ENVELOPE_PATH;
    else process.env.PM_OPS_ENVELOPE_PATH = previousPayloadPath;
    if (previousArgvPath === undefined) delete process.env.PM_OPS_ARGV_PATH;
    else process.env.PM_OPS_ARGV_PATH = previousArgvPath;
  }
});

test("pm workspace readers use the installed host CLI when PATH has no pm executable", async () => {
  const ext = await harness();
  const emptyBin = join(tmpRoot, "bin-without-pm");
  mkdirSync(emptyBin, { recursive: true });
  const previousPath = process.env.PATH;
  process.env.PATH = emptyBin;
  try {
    const payload = await runCmd<MetricsResult>(ext, "ops metrics", { repos: [fixtureRepo] }, [], { json: true });
    assert.strictEqual(payload.repos[0].available, true);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await ext.deactivate();
  }
});

test("pm workspace readers expose a present but non-executable PATH override", { skip: process.platform === "win32" }, async () => {
  const ext = await harness();
  const bin = join(tmpRoot, "bin-non-executable-pm");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "pm"), "#!/usr/bin/env sh\nexit 0\n", { mode: 0o644 });
  try {
    await assertMetricsUnavailable(ext, bin);
  } finally {
    await ext.deactivate();
  }
});

test("pm workspace readers fail closed on malformed CLI contracts and preserve sparse item semantics", async () => {
  const ext = await harness();
  const bin = join(tmpRoot, "bin-pm-contracts");
  mkdirSync(bin, { recursive: true });
  const listEnvelope = (items: readonly Record<string, unknown>[]): string => JSON.stringify({
    items,
    count: items.length,
    total: items.length,
    has_more: false,
    truncated: false,
    next_cursor: null,
    completeness: { status: "complete", unreadable_item_count: 0, unreadable_directory_count: 0 },
    omission_receipt: { has_omissions: false, omitted_field_group_count: 0, omitted_field_groups: [] },
  });
  const richItems = listEnvelope([
    { id: "canceled", title: "Canceled", status: "cancelled", type: "Task", priority: 4 },
    { id: "unknown", title: "Unknown", status: "", updated_at: "not-a-date", created_at: "not-a-date" },
    { id: "closed", title: "Closed", status: "closed", closed_at: "not-a-date" },
    { id: "draft", title: "Draft", status: "draft", type: "Idea" },
    { id: "missing-status", title: "Missing status" },
  ]);
  const duplicateItems = listEnvelope([
    { id: "one", title: "Repeated title", status: "open" },
    { id: "two", title: "Repeated title", status: "open" },
    { id: "blank", status: "open" },
  ]);
  const singleLifecycleItem = listEnvelope([
    { id: "one-cycle", title: "One cycle", status: "closed", type: "Task", created_at: "2026-08-01T00:00:00.000Z", closed_at: "2026-08-02T00:00:00.000Z" },
  ]);
  const partialItems = JSON.stringify({
    items: [],
    count: 0,
    total: 0,
    has_more: false,
    truncated: false,
    next_cursor: null,
    completeness: { status: "partial", unreadable_item_count: 1, unreadable_directory_count: 0 },
    omission_receipt: { has_omissions: false, omitted_field_group_count: 0, omitted_field_groups: [] },
  });
  if (process.platform === "win32") {
    writeFileSync(join(bin, "pm.cmd"), `@echo off
if "%PM_OPS_FAKE_SCENARIO%"=="pm-status-fail" exit /b 1
if "%PM_OPS_FAKE_SCENARIO%"=="pm-invalid" (echo not-json & exit /b 0)
if "%PM_OPS_FAKE_SCENARIO%"=="pm-scalar" (echo {"items":"invalid"} & exit /b 0)
if "%PM_OPS_FAKE_SCENARIO%"=="pm-stale" (echo {"results":[]} & exit /b 0)
if "%PM_OPS_FAKE_SCENARIO%"=="pm-duplicates" (echo ${duplicateItems} & exit /b 0)
if "%PM_OPS_FAKE_SCENARIO%"=="pm-list-incomplete" (if "%~1"=="list" (echo ${partialItems} & exit /b 0) else (echo ${richItems} & exit /b 0))
if "%PM_OPS_FAKE_SCENARIO%"=="pm-blocked-incomplete" (
  if "%~1"=="list" if "%~2"=="--status" if "%~3"=="blocked" (
    echo ${partialItems}
    exit /b 0
  ) else (
    echo ${richItems}
    exit /b 0
  )
)
if "%PM_OPS_FAKE_SCENARIO%"=="pm-single" (echo ${singleLifecycleItem} & exit /b 0)
echo ${richItems}
`);
  } else {
    writeFileSync(join(bin, "pm"), `#!/usr/bin/env sh
case "$PM_OPS_FAKE_SCENARIO" in
  pm-status-fail) exit 1 ;;
  pm-invalid) printf 'not-json\\n' ;;
  pm-scalar) printf '%s\\n' '{"items":"invalid"}' ;;
  pm-stale) printf '%s\\n' '{"results":[]}' ;;
  pm-duplicates) printf '%s\\n' '${duplicateItems}' ;;
  pm-list-incomplete) if [ "$1" = list ]; then printf '%s\\n' '${partialItems}'; else printf '%s\\n' '${richItems}'; fi ;;
  pm-blocked-incomplete) if [ "$1" = list ] && [ "$2" = --status ] && [ "$3" = blocked ]; then printf '%s\\n' '${partialItems}'; else printf '%s\\n' '${richItems}'; fi ;;
  pm-single) printf '%s\\n' '${singleLifecycleItem}' ;;
  *) printf '%s\\n' '${richItems}' ;;
esac
`);
    chmodSync(join(bin, "pm"), 0o755);
  }
  const previousPath = process.env.PATH;
  const previousScenario = process.env.PM_OPS_FAKE_SCENARIO;
  process.env.PATH = `${bin}${delimiter}${previousPath ?? ""}`;
  try {
    for (const scenario of ["pm-status-fail", "pm-invalid", "pm-scalar"] as const) {
      process.env.PM_OPS_FAKE_SCENARIO = scenario;
      const payload = await runCmd<MetricsResult>(ext, "ops metrics", { repos: [fixtureRepo] }, [], { json: true });
      assert.strictEqual(payload.repos[0].available, false, `${scenario} must fail closed`);
    }

    process.env.PM_OPS_FAKE_SCENARIO = "pm-invalid";
    const scan = await runCmd<RenderedResult>(ext, "ops scan", { repos: [fixtureRepo], format: "markdown" });
    assert.match(scan.output, /\? \|/);
    const status = await runCmd<RenderedResult>(ext, "ops status", { repos: [fixtureRepo], format: "markdown" });
    assert.match(status.output, /\? \|/);

    process.env.PM_OPS_FAKE_SCENARIO = "pm-stale";
    const stale = await runCmd<MetricsResult>(ext, "ops metrics", { repos: [fixtureRepo] }, [], { json: true });
    assert.strictEqual(stale.repos[0].available, false);

    process.env.PM_OPS_FAKE_SCENARIO = "pm-duplicates";
    const policy = await runCmd<PolicyResult>(ext, "ops policy", { repos: [fixtureRepo] });
    const duplicateCheck = policy.repos[0].checks.find(({ id }) => id === "pm-duplicate-titles");
    assert.strictEqual(duplicateCheck?.pass, false);
    assert.deepStrictEqual(duplicateCheck?.details, ["Repeated title (2)"]);

    process.env.PM_OPS_FAKE_SCENARIO = "pm-rich";
    const metrics = await runCmd<MetricsResult>(ext, "ops metrics", { repos: [fixtureRepo] }, [], { json: true });
    assert.strictEqual(metrics.repos[0].status_counts.canceled, 1);
    assert.strictEqual(metrics.repos[0].status_counts.unknown, 2);
    assert.strictEqual(metrics.repos[0].status_counts.closed, 1);
    const richScan = await runCmd<ScanResult>(ext, "ops scan", { repos: [fixtureRepo] });
    assert.strictEqual(richScan.repos[0].pm_workspace, true);
    const richStatus = await runCmd<StatusResult>(ext, "ops status", { repos: [fixtureRepo] });
    assert.strictEqual(richStatus.repos[0].name, "pm-fixture");
    const richPolicy = await runCmd<PolicyResult>(ext, "ops policy", { repos: [fixtureRepo] });
    assert.strictEqual(richPolicy.repos[0].checks.find(({ id }) => id === "pm-duplicate-titles")?.pass, true);

    process.env.PM_OPS_FAKE_SCENARIO = "pm-list-incomplete";
    await runCmd<MetricsResult>(ext, "ops metrics", { repos: [fixtureRepo] }, [], { json: true });
    const incompleteScan = await runCmd<ScanResult>(ext, "ops scan", { repos: [fixtureRepo] });
    assert.strictEqual(incompleteScan.repos[0].pm_workspace, false);

    process.env.PM_OPS_FAKE_SCENARIO = "pm-blocked-incomplete";
    const unknownBlocked = await runCmd<MetricsResult>(ext, "ops metrics", { repos: [fixtureRepo] }, [], { json: true });
    assert.strictEqual(unknownBlocked.repos[0].available, true);
    assert.strictEqual(unknownBlocked.repos[0].blocked, null);

    process.env.PM_OPS_FAKE_SCENARIO = "pm-single";
    const single = await runCmd<MetricsResult>(ext, "ops metrics", { repos: [fixtureRepo] }, [], { json: true });
    assert.strictEqual(single.repos[0].cycle_time_p50_seconds, 86_400);
    assert.strictEqual(single.repos[0].cycle_time_p90_seconds, 86_400);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousScenario === undefined) delete process.env.PM_OPS_FAKE_SCENARIO;
    else process.env.PM_OPS_FAKE_SCENARIO = previousScenario;
    await ext.deactivate();
  }
});

test("ops metrics disambiguates repo labels when package names collide", async () => {
  const ext = await harness();
  // Two distinct checkouts that both declare the same package.json name must
  // not emit duplicate Prometheus series — each needs a unique `repo` label.
  const twin = join(tmpRoot, "pm-fixture-twin");
  mkdirSync(join(twin, ".agents", "pm"), { recursive: true });
  writeFileSync(join(twin, "package.json"), JSON.stringify({ name: "pm-fixture", version: "1.0.0" }));
  const pmCmd = process.platform === "win32" ? "pm.cmd" : "pm";
  const pmInit = spawnSync(pmCmd, ["init", "twin", "--pm-path", join(twin, ".agents", "pm")], { encoding: "utf-8", timeout: 30_000 });
  assert.strictEqual(pmInit.status, 0, `twin pm init failed: ${pmInit.stderr}`);
  const payload = await runCmd<MetricsResult>(ext, "ops metrics", { repos: [fixtureRepo, twin] }, [], { json: true });
  const labels = payload.repos.map((r) => r.repo);
  assert.strictEqual(new Set(labels).size, labels.length, `repo labels must be unique, got ${JSON.stringify(labels)}`);
  // Every colliding repo keeps the package name as a prefix so dashboards can
  // still group by it, but each carries a distinguishing suffix.
  assert.ok(labels.every((l) => l === "pm-fixture" || l.startsWith("pm-fixture (")), `labels should be name-prefixed, got ${JSON.stringify(labels)}`);
  assert.ok(labels.some((l) => l.startsWith("pm-fixture (")), "colliding repos are disambiguated with a suffix");
  await ext.deactivate();
});

test("disambiguateRepoLabels never generates a label that collides with an untouched original", () => {
  // Greptile P1 repro: two `foo` repos disambiguate by basename, but a third
  // repo is *genuinely* labeled `foo (bar)` (e.g. a directory basename with
  // parens). The generated label must not steal the third repo's real label.
  const metrics = [
    { repo: "foo", path: "/repos/bar" }, // → wants "foo (bar)"
    { repo: "foo", path: "/repos/baz" }, // → wants "foo (baz)"
    { repo: "foo (bar)", path: "/repos/qux" }, // untouched original that must stay unique
  ] as unknown as Parameters<typeof disambiguateRepoLabels>[0];
  disambiguateRepoLabels(metrics);
  const labels = metrics.map((m) => m.repo);
  assert.strictEqual(new Set(labels).size, labels.length, `labels must be unique, got ${JSON.stringify(labels)}`);
  // The repo genuinely named "foo (bar)" keeps its label; the colliding "foo"
  // repo that wanted it falls back to its full path.
  assert.ok(labels.includes("foo (bar)"), "the real 'foo (bar)' repo keeps its label");
  assert.ok(labels.includes("foo (/repos/bar)"), "the colliding repo falls back to its path");

  // Identical paths (same repo passed twice) still get distinct labels.
  const dup = [
    { repo: "x", path: "/r/x" },
    { repo: "x", path: "/r/x" },
    { repo: "x", path: "/r/x" },
  ] as unknown as Parameters<typeof disambiguateRepoLabels>[0];
  disambiguateRepoLabels(dup);
  assert.strictEqual(new Set(dup.map(({ repo }) => repo)).size, 3, "identical-path duplicates are still distinct series");
  assert.ok(dup.some(({ repo }) => repo.endsWith("#2")), "a numeric suffix resolves the final collision");
});

// ---------------------------------------------------------------------------
// ops merge-receipts
// ---------------------------------------------------------------------------
// These tests build REAL git fixtures with a REAL conflicting two-branch
// merge that drives the field-aware merge driver end-to-end — no receipts are
// mocked. Git's item merge-driver records the clone-local pending receipt
// under `.git/pm-merge-receipts/` and `pm ops merge-receipts` gates on it.
// ---------------------------------------------------------------------------

test("receiptPreferredSide folds the legacy preferred key and defaults to ours like the SDK summarizer", () => {
  // Mirrors the exact chain the SDK's `summarizeMergeReceipt` applies when it
  // builds committed-history summaries, so the fleet view and those summaries
  // can never disagree about which side a merge requested.
  assert.strictEqual(receiptPreferredSide({ requested_preference: "theirs" }), "theirs");
  assert.strictEqual(receiptPreferredSide({ requested_preference: "ours" }), "ours");
  // Legacy schema-v1 receipts carried only `preferred`; the reader folds it
  // into `requested_preference`, and so does this projection.
  assert.strictEqual(receiptPreferredSide({ preferred: "theirs" }), "theirs");
  assert.strictEqual(receiptPreferredSide({ preferred: "ours" }), "ours");
  // A receipt recording neither side defaults to "ours" — the same default
  // the SDK reader applies when normalizing on-disk receipts.
  assert.strictEqual(receiptPreferredSide({}), "ours");
});

test("ops merge-receipts fails the gate when a pending receipt exists (non-zero)", async () => {
  const ext = await harness();
  await assert.rejects(
    runCmd(ext, "ops merge-receipts", { repos: [conflictingMergeLab.path] }),
    /merge-receipts: 1 pending receipt\(s\)/,
    "an unreconciled pending receipt must fail the gate (unbraind/pm-cli#770)",
  );
  await ext.deactivate();
});

test("ops merge-receipts --warn-only returns the pending receipt and exits 0", async () => {
  const ext = await harness();
  const result = await runCmd<MergeReceiptsResult>(ext, "ops merge-receipts", { repos: [conflictingMergeLab.path], "warn-only": true });
  assert.strictEqual(result.summary.total, 1);
  assert.strictEqual(result.summary.with_pending, 1);
  assert.strictEqual(result.summary.total_pending, 1, "the conflicting-merge lab produced exactly one pending receipt");
  assert.strictEqual(result.summary.total_reconciled, 0);
  assert.strictEqual(result.summary.missing_driver, 0, "the driver is installed in the lab");
  assert.strictEqual(result.summary.missing_fence, 0, "the fence is committed in the lab");
  const repo = result.repos[0];
  assert.strictEqual(repo.available, true);
  assert.strictEqual(repo.driver?.status, "ok");
  assert.strictEqual(repo.fence?.status, "ok");
  assert.strictEqual(repo.pending_count, 1);
  assert.strictEqual(repo.receipts.length, 1);
  const receipt = repo.receipts[0];
  assert.strictEqual(receipt.state, "pending");
  assert.strictEqual(receipt.item_id, conflictingMergeLab.itemId);
  assert.strictEqual(receipt.preferred, "ours", "the requested preference the driver recorded for the merge");
  // #771 was fixed in pm-cli 2026.7.28: the raw item_path no longer carries
  // the extra single-quote layer Git used to wrap around %P paths.
  const expectedPath = `.agents/pm/tasks/${conflictingMergeLab.itemId}.toon`;
  assert.strictEqual(receipt.item_path, expectedPath, "item_path should be the normalized path");
  assert.strictEqual(receipt.item_path_raw, expectedPath, "item_path_raw matches the normalized path after the #771 fix");
  assert.strictEqual(receipt.decisions.length, 1);
  assert.strictEqual(receipt.decisions[0].field, "description");
  // The scalar conflict rule CHANGED in the host, and this expectation tracks
  // the change rather than being loosened to tolerate both.
  //
  // pm-cli 2026.8.13 through 2026.8.30 retained the lexicographically first
  // value. That is direction-independent, but it means the OLDER write can win,
  // which is what unbraind/pm-cli#1184 reported and pm-cli fixed on 2026-09-04.
  // From 2026.9.7 the driver retains the more recent write.
  //
  // The manifest upgrade starts at 2026.8.31; the historical comparison
  // below was measured separately on 2026.8.30, not on that manifest pin.
  // Measured on both comparison hosts, same fixture, both merge directions:
  //
  //   2026.8.30  b->a and a->b  ->  "Agent A description"  (lexicographically first)
  //   2026.9.7   b->a and a->b  ->  "Agent B description"  (the newer write)
  //
  // and disambiguated with a fixture whose newer write is lexicographically
  // FIRST: 2026.9.7 retains the newer one, so the rule is recency, not order.
  //
  // Direction-independence — the property multi-agent merging depends on, since
  // two agents must converge whichever way they merge — holds on both hosts.
  // `preferred` in the view reports the requested side; the retained/discarded
  // pair reports the actual outcome.
  assert.strictEqual(receipt.decisions[0].retained, "Agent B description", "the driver retains the more recent write since pm-cli 2026.9.7");
  assert.strictEqual(receipt.decisions[0].discarded, "Agent A description");
  await ext.deactivate();
});

test("ops merge-receipts --format markdown renders the current SDK receipt path", async () => {
  const ext = await harness();
  const result = await runCmd<RenderedResult>(ext, "ops merge-receipts", { repos: [conflictingMergeLab.path], "warn-only": true, format: "markdown" });
  assert.ok(result?.pmOpsRendered === true, "markdown result should be a rendered marker");
  const expectedPath = `.agents/pm/tasks/${conflictingMergeLab.itemId}.toon`;
  const escapedPath = expectedPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  assert.match(result.output, /# pm-ops merge-receipts/);
  // The summary line bolds counts with `**N**` markdown, so match the bolded form.
  assert.match(result.output, /Scanned \*\*1\*\* repo\(s\): \*\*1\*\* pending receipt\(s\)/);
  assert.match(result.output, new RegExp(`\\| ${conflictingMergeLab.itemId} \\|`), "the item_id column should appear");
  assert.match(result.output, new RegExp(`\\| ${escapedPath} \\|`), "the SDK item_path should appear in the table");
  assert.ok(result.output.split("\n").some((line) => line.endsWith("| description | Agent B description | Agent A description |")), "the decision row renders the newer value in retained and the older value in discarded");
  // The raw quoted path from #771 must never reach a committed-history-safe report.
  assert.doesNotMatch(result.output, /'\.agents\/pm\/tasks\//, "the quoted raw item_path must not appear in markdown");
  await ext.deactivate();
});

test("the receipt report renders sparse, structured and over-long decision values without losing the receipt", () => {
  // Driven through the exported renderer with typed fixtures rather than by editing a
  // receipt file in a live lab. pm 2026.8.31 no longer reflects hand-written decision
  // values back out of `.git/pm-merge-receipts` — it reports a `pm_value_hash` instead —
  // so the old injection technique could no longer reach these branches. Calling the
  // renderer directly covers the same four behaviours deterministically, does not depend
  // on the CLI's receipt-file internals, and drops a ~4s lab build from the suite.
  const oddTail = `${"x".repeat(119)}\\`;
  const evenTail = `${"y".repeat(118)}\\`;
  const markdown = renderMergeReceiptsMarkdown({
    generated_at: "2026-08-31T00:00:00.000Z",
    repos: [{
      path: "/repo",
      name: "pm-example",
      available: true,
      driver: null,
      fence: null,
      pending_count: 2,
      reconciled_count: 0,
      receipts: [
        {
          id: "receipt-values",
          item_id: "pm-example-0001",
          item_path: ".agents/pm/tasks/pm-example-0001.toon",
          item_path_raw: ".agents/pm/tasks/pm-example-0001.toon",
          state: "pending",
          preferred: "ours",
          fields_from_theirs: [],
          union_fields: [],
          decisions: [
            { field: "metadata", base: null, ours: null, theirs: { source: "peer" }, retained: undefined, discarded: { source: "peer" } },
            { field: "long", base: null, ours: null, theirs: null, retained: oddTail, discarded: evenTail },
          ],
          created_at: "2026-08-31T00:00:00.000Z",
        },
        {
          id: "receipt-no-decisions",
          item_id: "pm-example-0002",
          item_path: ".agents/pm/tasks/pm-example-0002.toon",
          item_path_raw: ".agents/pm/tasks/pm-example-0002.toon",
          state: "pending",
          preferred: "theirs",
          fields_from_theirs: [],
          union_fields: [],
          decisions: [],
          created_at: "2026-08-31T00:00:00.000Z",
        },
      ],
    }],
    summary: {
      total: 1,
      with_pending: 1,
      total_pending: 2,
      total_reconciled: 0,
      missing_driver: 0,
      missing_fence: 0,
      drifted_driver: 0,
      drifted_fence: 0,
      unprotected_fence: 0,
    },
  } satisfies Parameters<typeof renderMergeReceiptsMarkdown>[0]);

  // An absent value renders as a dash, never the string "undefined"; a structured
  // value renders as compact JSON.
  assert.match(markdown, /\| metadata \| - \| \{"source":"peer"\} \|/u);
  // A cell truncated mid-escape must not leave an odd backslash run that would
  // escape the pipe and swallow the next column.
  assert.ok(
    markdown.includes(`| long | ODDX | ${"y".repeat(118)}\\\\ |`.replace("ODDX", "x".repeat(119))),
    "a truncated markdown cell must not leave an odd escape before the next column",
  );
  // A receipt with no decisions still gets a row rather than being omitted.
  assert.match(markdown, /\| receipt-no-decisions \| pm-example-0002 \| pending \|/u);
  assert.match(markdown, /\| - \| - \| - \|/u);
});

test("ops merge-receipts passes the gate when there are no receipts (exit 0)", async () => {
  const ext = await harness();
  const result = await runCmd<MergeReceiptsResult>(ext, "ops merge-receipts", { repos: [cleanMergeLab.path] });
  assert.strictEqual(result.summary.total, 1);
  assert.strictEqual(result.summary.total_pending, 0);
  assert.strictEqual(result.summary.missing_driver, 0);
  assert.strictEqual(result.summary.missing_fence, 0);
  assert.strictEqual(result.repos[0].receipts.length, 0);
  assert.strictEqual(result.repos[0].driver?.status, "ok");
  assert.strictEqual(result.repos[0].fence?.status, "ok");
  await ext.deactivate();
});

test("ops merge-receipts fails the gate when the clone-local merge driver is missing (non-zero)", async () => {
  const ext = await harness();
  // Remove only the clone-local driver definitions so the driver audit reports
  // `missing` while the committed fence stays `ok` and no receipts exist.
  for (const driver of ["pm-item-toon", "pm-item-markdown", "pm-history", "pm-relationship", "pm-json"]) {
    spawnSync("git", ["config", "--local", "--unset", `merge.${driver}.driver`], { cwd: driverMissingLab.path, encoding: "utf-8" });
  }
  await assert.rejects(
    runCmd(ext, "ops merge-receipts", { repos: [driverMissingLab.path] }),
    /merge-receipts: 1 missing driver\(s\)/,
    "a missing clone-local driver must fail the gate (unbraind/pm-cli#770)",
  );
  const metrics = await runCmd<RenderedResult>(ext, "ops metrics", { repos: [driverMissingLab.path] });
  assert.match(metrics.output, /pm_merge_driver_installed\{repo="pm-merge-no-driver"\} 0/);
  await ext.deactivate();
});

test("ops merge-receipts emits failing markdown and file reports before throwing", async () => {
  const ext = await harness();
  await assert.rejects(
    runCmd(ext, "ops merge-receipts", { repos: [conflictingMergeLab.path], format: "markdown" }),
    /pending receipt/,
  );
  const outFile = join(tmpRoot, "failed-merge-receipts.md");
  await assert.rejects(
    runCmd(ext, "ops merge-receipts", { repos: [fenceMissingLab.path], format: "markdown", output: outFile }),
    /missing fence/,
  );
  assert.match(readFileSync(outFile, "utf8"), /missing/);
  const metrics = await runCmd<RenderedResult>(ext, "ops metrics", { repos: [fenceMissingLab.path] });
  assert.match(metrics.output, /pm_merge_fence_installed\{repo="pm-merge-no-fence"\} 0/);
  await ext.deactivate();
});

test("ops merge-receipts --include-reconciled surfaces reconciled receipts while the default excludes them", async () => {
  const ext = await harness();
  // A state mark alone cannot prove the decision was represented in history.
  // The current SDK keeps that receipt pending until audited reconciliation.
  const receipts = await listMergeReceipts(reconciledLab.path, { includeReconciled: true });
  assert.strictEqual(receipts.length, 1, "reconcile lab should start with one pending receipt");
  await markMergeReceiptReconciled(reconciledLab.path, receipts[0]);
  assert.strictEqual((await listMergeReceipts(reconciledLab.path)).length, 1,
    "an unaudited state mark must not settle the receipt");
  // Finish this disposable Git merge, then use the public audited workflow to
  // append the decision event and settle both durable and clone-local copies.
  for (const args of [["add", ".agents/pm"], ["commit", "-qm", "resolve synthetic merge"]]) {
    const finished = spawnSync("git", args, { cwd: reconciledLab.path, encoding: "utf8" });
    assert.strictEqual(finished.status, 0, finished.stderr);
  }
  const reconciled = await runMergeReconcile({ author: "pm-ops-test", message: "Audited synthetic merge settlement" }, {
    path: join(reconciledLab.path, ".agents/pm"), noExtensions: true, quiet: true,
  });
  assert.strictEqual(reconciled.ok, true, JSON.stringify(reconciled.validation));
  assert.strictEqual(reconciled.receipts.reconciled, 1);

  const defaulted = await runCmd<MergeReceiptsResult>(ext, "ops merge-receipts", { repos: [reconciledLab.path] });
  assert.strictEqual(defaulted.summary.total_pending, 0, "a reconciled receipt no longer counts as pending");
  assert.strictEqual(defaulted.repos[0].receipts.length, 0, "the default listing excludes reconciled receipts");

  const including = await runCmd<MergeReceiptsResult>(ext, "ops merge-receipts", { repos: [reconciledLab.path], "include-reconciled": true });
  assert.strictEqual(including.summary.total_pending, 0);
  assert.strictEqual(including.summary.total_reconciled, 1, "--include-reconciled counts reconciled receipts");
  assert.strictEqual(including.repos[0].receipts.length, 1);
  assert.strictEqual(including.repos[0].receipts[0].state, "reconciled");
  assert.strictEqual(including.repos[0].reconciled_count, 1);
  await ext.deactivate();
});

test("ops merge-receipts --format json --output writes structured JSON to a file", async () => {
  const ext = await harness();
  const outFile = join(tmpRoot, "merge-receipts.json");
  const result = await runCmd<WrittenResult>(ext, "ops merge-receipts", { repos: [cleanMergeLab.path], format: "json", output: outFile });
  assert.strictEqual(result.written_to, outFile);
  assert.strictEqual(result.format, "json");
  const body = readFileSync(outFile, "utf-8");
  const parsed = JSON.parse(body) as MergeReceiptsResult;
  assert.strictEqual(parsed.summary.total, 1);
  assert.strictEqual(parsed.summary.total_pending, 0);
  assert.strictEqual(parsed.summary.missing_driver, 0);
  assert.deepStrictEqual(parsed.repos.map((r) => r.path), [cleanMergeLab.path]);
  await ext.deactivate();
});

test("ops merge-receipts --format json returns a rendered structured payload to stdout", async () => {
  const ext = await harness();
  const result = await runCmd<RenderedResult>(ext, "ops merge-receipts", { repos: [cleanMergeLab.path], format: "json" });
  assert.ok(result?.pmOpsRendered === true, "structured stdout should be a rendered marker");
  const parsed = JSON.parse(result.output) as MergeReceiptsResult;
  assert.strictEqual(parsed.summary.total, 1);
  assert.strictEqual(parsed.repos[0].pending_count, 0);
  assert.strictEqual(parsed.repos[0].fence?.status, "ok");
  await ext.deactivate();
});

// ---------------------------------------------------------------------------
// Real-data tests against the live pm fleet. These run only when the real
// repos are present (local dev on Steve's machine); they skip on CI where the
// absolute host paths do not exist. The fixture tests above cover CI.
// ---------------------------------------------------------------------------

test("real-data: scan on configured pm repos reports all ready", { skip: !REAL_REPOS_AVAILABLE }, async () => {
  const ext = await harness();
  const result = await runCmd<ScanResult>(ext, "ops scan", { repos: REAL_REPOS });
  assert.strictEqual(result.repos.length, REAL_REPOS.length);
  for (const repo of result.repos) {
    assert.strictEqual(repo.strict_ts, true, `${repo.path} should have strict TS`);
    assert.strictEqual(repo.has_release_workflow, true, `${repo.path} should have a release workflow`);
    assert.strictEqual(repo.has_pm_changelog, true, `${repo.path} should have pm-changelog wired`);
    assert.strictEqual(repo.ready, true, `${repo.path} should be ready`);
  }
  await ext.deactivate();
});

test("real-data: verify-release on second configured pm repo passes", { skip: !REAL_REPOS_AVAILABLE }, async () => {
  const ext = await harness();
  const result = await runCmd<VerifyResult>(ext, "ops verify-release", { repos: [REAL_REPOS[1]] });
  assert.strictEqual(result.repos.length, 1);
  assert.strictEqual(result.repos[0].failed, 0, `${REAL_REPOS[1]} release:check should pass`);
  assert.strictEqual(result.summary.failed, 0);
  await ext.deactivate();
});

// ---------------------------------------------------------------------------
// Suite-wide guard: no command redeclares a host-owned global flag
// ---------------------------------------------------------------------------

test("no command redeclares a host-owned global flag", async () => {
  // Guards the whole surface, not just the commands that regressed:
  // registering any of these makes the host reject the command outright, and
  // the value must be read from ctx.global instead.
  const hostOwned = new Set([
    "--json",
    "--quiet",
    "--path",
    "--lean",
    "--id-only",
    "--author",
    "--no-changed-fields",
    "--full-changed-fields",
    "--pm-path",
  ]);
  const ext = await harness();

  for (const registration of ext.activation.registrations.flags) {
    for (const flag of registration.flags) {
      assert.ok(
        flag.long === undefined || !hostOwned.has(flag.long),
        `${registration.target_command} must not redeclare host-owned global flag ${flag.long}`,
      );
    }
  }

  await ext.deactivate();
});
// ---------------------------------------------------------------------------
// Regression: multi-word flags arrive from the host CAMEL-CASED.
//
// Commander converts `--warn-only` to `warnOnly` and `--include-reconciled` to
// `includeReconciled` before handing options to the extension. The sibling tests
// above pass the hyphenated keys, which the handler also accepts — so they
// passed while the real CLI was broken: `pm ops merge-receipts --warn-only`
// still exited non-zero because the flag was never read.
//
// These cases pin the shape the HOST actually delivers.
// ---------------------------------------------------------------------------

test("ops merge-receipts reads --warn-only under the host's camelCase key", async () => {
  const ext = await harness();
  const result = await runCmd<MergeReceiptsResult>(ext, "ops merge-receipts", {
    repos: [conflictingMergeLab.path],
    warnOnly: true,
  });
  // Reaching a resolved result at all proves the gate did not throw: the lab has
  // a pending receipt, so without --warn-only this command exits non-zero.
  assert.strictEqual(result.summary.total_pending, 1, "the pending receipt is still reported under warn-only");
});

test("ops merge-receipts reads --include-reconciled under the host's camelCase key", async () => {
  const ext = await harness();
  const withFlag = await runCmd<MergeReceiptsResult>(ext, "ops merge-receipts", {
    repos: [conflictingMergeLab.path],
    warnOnly: true,
    includeReconciled: true,
  });
  const withoutFlag = await runCmd<MergeReceiptsResult>(ext, "ops merge-receipts", {
    repos: [conflictingMergeLab.path],
    warnOnly: true,
  });
  assert.ok(
    withFlag.repos[0].receipts.length >= withoutFlag.repos[0].receipts.length,
    "camelCase includeReconciled must widen (never narrow) the receipt set",
  );
});

// ---------------------------------------------------------------------------
// Regression: a repo with NO pm tracker must not fail the merge-safety gate.
//
// The fence audit used to assume the `.agents/pm` fleet layout, so a git repo
// with no pm workspace — or a tracker at `.pm` — reported `not_installed` and
// counted toward `missing_fence`, failing the gate over a repo that has nothing
// for the driver to protect.
// ---------------------------------------------------------------------------

test("ops merge-receipts does not count a repo without a pm tracker as a missing fence", async () => {
  const bare = join(tmpRoot, "pm-no-tracker");
  mkdirSync(bare, { recursive: true });
  const init = spawnSync("git", ["init", "-q"], { cwd: bare, encoding: "utf-8", timeout: 30_000 });
  assert.strictEqual(init.status, 0, `git init failed: ${init.stderr}`);

  const ext = await harness();
  const result = await runCmd<MergeReceiptsResult>(ext, "ops merge-receipts", { repos: [bare] });
  assert.strictEqual(result.summary.missing_fence, 0, "a repo with no pm workspace has no fence to be missing");
  assert.strictEqual(result.summary.total_pending, 0);
  assert.strictEqual(result.summary.missing_driver, 0, "a repo with no pm workspace has no driver obligation either");
  assert.strictEqual(result.repos[0].fence, null, "fence must be null (not-applicable), not a not_installed verdict");
  assert.strictEqual(result.repos[0].driver, null, "driver must be null (not-applicable) for a repo with no tracker");
  const markdown = await runCmd<RenderedResult>(ext, "ops merge-receipts", { repos: [bare], format: "markdown" });
  assert.match(markdown.output, /\| pm-no-tracker \| yes \| - \| - \|/);

  const missing = join(tmpRoot, "pm-merge-unavailable");
  const unavailable = await runCmd<RenderedResult>(ext, "ops merge-receipts", { repos: [missing], format: "markdown" });
  assert.match(unavailable.output, /\| pm-merge-unavailable \| no \| - \| - \|/);
  const metrics = await runCmd<RenderedResult>(ext, "ops metrics", { repos: [bare] });
  assert.match(metrics.output, /pm_merge_driver_installed\{repo="pm-no-tracker"\} 0/);
  assert.match(metrics.output, /pm_merge_fence_installed\{repo="pm-no-tracker"\} 0/);
});

test("ops merge-receipts discovers a tracker rooted at .pm, not just .agents/pm", async () => {
  const alt = buildMergeReceiptLab(tmpRoot, "pm-alt-root", false, ".pm");
  const ext = await harness();
  const result = await runCmd<MergeReceiptsResult>(ext, "ops merge-receipts", { repos: [alt.path] });
  assert.strictEqual(result.repos[0].fence?.status, "ok", "a .pm tracker's committed fence must be audited, not reported missing");
  assert.strictEqual(result.summary.missing_fence, 0);
});

// ---------------------------------------------------------------------------
// Regression: two defects Greptile's review found by running the real CLI.
//
// 1. Tracker discovery probed only the supplied path, so `--repos <subdir>` (a
//    path BELOW the git root) found no tracker, reported driver/fence as
//    not-applicable and exited 0 — a false NEGATIVE that silently disabled the
//    gate. Discovery now probes the git root too.
// 2. The summary counted only `missing`/`not_installed`, so a DRIFTED
//    configuration passed the gate. Driver drift is reported but deliberately not
//    gated (it is the upstream unbraind/pm-cli#773 false positive), while a fence
//    whose drift leaves item paths UNCOVERED does fail — those paths fall back to
//    git's line-based merge, the exact loss the driver prevents.
// ---------------------------------------------------------------------------

test("ops merge-receipts audits the enclosing repo when --repos points below the git root", async () => {
  const nested = join(conflictingMergeLab.path, "nested", "deeper");
  mkdirSync(nested, { recursive: true });
  const ext = await harness();
  const result = await runCmd<MergeReceiptsResult>(ext, "ops merge-receipts", { repos: [nested], warnOnly: true });
  const repo = result.repos[0];
  assert.strictEqual(result.summary.total_pending, 1, "a subdirectory must still surface the repository's pending receipt");
  assert.strictEqual(repo.driver?.status, "ok", "the driver audit must run, not report not-applicable");
  assert.strictEqual(repo.fence?.status, "ok", "the fence audit must run against the repo's tracker");
});

test("ops merge-receipts reports driver drift without failing the gate (upstream #773)", async () => {
  const drifted = buildMergeReceiptLab(tmpRoot, "pm-driver-drift", false);
  const set = spawnSync(
    "git",
    ["config", "merge.pm-item-toon.driver", "not-the-installed-cli merge driver item %O %A %B --item-path %P"],
    { cwd: drifted.path, encoding: "utf-8", timeout: 30_000 },
  );
  assert.strictEqual(set.status, 0, `git config failed: ${set.stderr}`);

  const ext = await harness();
  const result = await runCmd<MergeReceiptsResult>(ext, "ops merge-receipts", { repos: [drifted.path] });
  assert.strictEqual(result.repos[0].driver?.status, "drift", "the drift must be detected and reported");
  assert.strictEqual(result.summary.drifted_driver, 1, "drift is surfaced in its own counter");
  assert.strictEqual(result.summary.missing_driver, 0, "drift is not conflated with a missing driver");
  // Reaching a resolved result without --warn-only proves the gate did not fail:
  // repairing this 'drift' loops (see unbraind/pm-cli#773), so it must not gate.
  assert.ok(result.summary.total >= 1);
});

test("ops merge-receipts fails the gate when fence drift leaves item paths uncovered", async () => {
  const uncovered = buildMergeReceiptLab(tmpRoot, "pm-fence-uncovered", false);
  const attrs = join(uncovered.path, ".gitattributes");
  const kept = readFileSync(attrs, "utf-8").split("\n").filter((line) => !line.includes("/tasks/"));
  writeFileSync(attrs, `${kept.join("\n")}\n`, "utf-8");

  const ext = await harness();
  const reported = await runCmd<MergeReceiptsResult>(ext, "ops merge-receipts", { repos: [uncovered.path], warnOnly: true });
  assert.strictEqual(reported.repos[0].fence?.status, "drift");
  assert.ok(
    (reported.repos[0].fence?.missing_patterns.length ?? 0) > 0,
    "dropping the tasks coverage must surface missing fence patterns",
  );
  assert.strictEqual(reported.summary.unprotected_fence, 1, "uncovered item paths are counted separately from stale drift");

  await assert.rejects(
    () => runCmd<MergeReceiptsResult>(ext, "ops merge-receipts", { repos: [uncovered.path] }),
    /uncovered/i,
    "a fence leaving item paths uncovered must fail the gate",
  );
});
