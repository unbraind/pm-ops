/**
 * Proves the lifecycle-policy contract is non-vacuous: the engine really blocks,
 * the drift checker really detects drift, and the launcher wires both to the
 * process exit code.
 *
 * The pure `verify` rules are exercised against fixtures in
 * `lifecycle-policy.test.ts`. What these cases prove is that the real, pinned
 * `pm` binary enforces the canonical policy set on a throwaway workspace — a
 * violating item is refused with `workflow_policy_refused`, a compliant item
 * closes — and that `verify` detects a mutated installed policy. The workspace
 * is built self-contained under `os.tmpdir()` so the fixture asserts nothing
 * about any directory above it.
 */
import { scratchRemovalOptions, scratchTelemetryOff } from "./support/scratch.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "../subprocess.ts";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { decode } from "@toon-format/toon";
import { parseImportOptions, runImport, type GhIssue } from "pm-github";

import {
  CANONICAL_FLEET_LIFECYCLE_POLICY,
  CANONICAL_FLEET_POLICIES,
  verify,
  type WorkflowPolicy,
} from "../lifecycle-policy.ts";
import {
  TRACKER_LIFECYCLE_POLICY,
  defaultExec,
  parsePoliciesOutput,
  readScopedCompleteness,
  reportCompleteness,
  scopeCompletenessByAdoption,
  readInstalledPolicies,
  resolvePmBinary,
  runIfMain,
  verifyRepo,
  type PolicyExecutor,
} from "../scripts/verify-lifecycle-policy.ts";

const repoRoot = resolve(import.meta.dirname, "..");
const PM_BIN = resolvePmBinary(repoRoot);
const TRACKER_PATH = join(".agents", "pm");
const POLICIES_PATH = join(TRACKER_PATH, "schema", "policies.json");

function reportScopedResult(scoped: Parameters<typeof reportCompleteness>[0]): { lines: string[]; exitCode: number } {
  const lines: string[] = [];
  let exitCode = 0;
  reportCompleteness(scoped, (line) => lines.push(line), (code) => { exitCode = code; });
  return { lines, exitCode };
}

/** Run the pinned pm binary in a directory, returning status and stdout. */
function pm(
  cwd: string,
  args: readonly string[],
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(PM_BIN, ["--pm-path", join(cwd, TRACKER_PATH), ...args], {
    cwd,
    encoding: "utf-8",
    maxBuffer: 64 * 1024 * 1024,
    // Suppress Node's own warning preamble (e.g. `(node:NNNN) ExperimentalWarning`
    // under the floor Node 22) so a refusal's `--json` error envelope on stderr
    // parses cleanly rather than colliding with a warning line.
    env: { ...process.env, ...scratchTelemetryOff, NODE_NO_WARNINGS: "1" },
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

/** Run the pinned pm binary, throwing on a non-zero exit. */
function pmOk(cwd: string, args: readonly string[]): string {
  const result = pm(cwd, args);
  if (result.status !== 0) {
    throw new Error(`pm ${args.join(" ")} exited ${result.status}: ${result.stderr}`);
  }
  return result.stdout;
}

/** JSON-decode the `--json` output of a pm command. */
function pmJson<T>(cwd: string, args: readonly string[]): T {
  return JSON.parse(pmOk(cwd, [...args, "--json"])) as T;
}

/** Install the canonical policy set into a workspace at refuse. */
function installCanonical(cwd: string): void {
  for (const policy of CANONICAL_FLEET_POLICIES) {
    pmOk(cwd, [
      "schema",
      "policy-put",
      policy.id,
      "--definition",
      JSON.stringify(policy),
      "--author",
      "pi-agent",
    ]);
  }
  pmOk(cwd, [
    "schema",
    "policy-mode",
    "refuse",
    "--message",
    "canonical fleet lifecycle-policy contract",
    "--author",
    "pi-agent",
  ]);
}

/** The id of the most recently created Feature whose title contains a marker. */
function featureId(cwd: string, marker: string): string {
  const list = pmJson<{ items: { id: string; type: string; title: string }[] }>(cwd, ["list"]);
  const found = list.items.find(
    (item) => item.type === "Feature" && item.title.includes(marker),
  );
  assert.ok(found, `a Feature titled with ${marker} was created`);
  return found.id;
}

test("resolvePmBinary points at the repo-pinned pm binary", () => {
  assert.ok(resolvePmBinary(repoRoot).endsWith(join("node_modules", ".bin", "pm")));
});

test("defaultExec runs a real local process and returns its stdout", () => {
  assert.equal(
    defaultExec(process.execPath, ["-e", "process.stdout.write('ok')"], { cwd: repoRoot }),
    "ok",
  );
});

test("parsePoliciesOutput narrows a valid envelope into a typed document", () => {
  const output = JSON.stringify({
    policy_result: true,
    action: "policies",
    changed: false,
    result: {
      version: 1,
      enforcement: "refuse",
      policies: [
        {
          id: "completeness-task",
          effect: "refuse",
          description: "x",
          subject: { types: ["Task"], statuses: ["closed"] },
          rule: { kind: "require_fields", fields: ["description"] },
        },
      ],
    },
  });
  const doc = parsePoliciesOutput(output);
  assert.equal(doc.enforcement, "refuse");
  assert.equal(doc.policies.length, 1);
  assert.equal(doc.policies[0]!.id, "completeness-task");
});

test("parsePoliciesOutput rejects a non-object output", () => {
  assert.throws(() => parsePoliciesOutput("null"), /policies output is not an object/);
  assert.throws(() => parsePoliciesOutput('"x"'), /policies output is not an object/);
});

test("parsePoliciesOutput rejects an envelope without policy_result", () => {
  assert.throws(
    () => parsePoliciesOutput(JSON.stringify({ action: "policies", result: { version: 1, enforcement: "refuse", policies: [] } })),
    /no policy_result/,
  );
});

test("parsePoliciesOutput rejects an envelope without a result document", () => {
  assert.throws(
    () => parsePoliciesOutput(JSON.stringify({ policy_result: true, action: "policies" })),
    /no result/,
  );
});

test("parsePoliciesOutput rejects a document with a bad version or enforcement", () => {
  assert.throws(
    () => parsePoliciesOutput(JSON.stringify({ policy_result: true, result: { enforcement: "refuse", policies: [] } })),
    /version is missing/,
  );
  assert.throws(
    () => parsePoliciesOutput(JSON.stringify({ policy_result: true, result: { version: 1, enforcement: "enforce", policies: [] } })),
    /enforcement is not advise\|refuse/,
  );
  assert.throws(
    () => parsePoliciesOutput(JSON.stringify({ policy_result: true, result: { version: 1, enforcement: "refuse", policies: {} } })),
    /policies is not an array/,
  );
});

test("parsePoliciesOutput rejects a malformed policy", () => {
  const result = { version: 1, enforcement: "refuse" };
  const envelope = (policies: unknown) =>
    JSON.stringify({ policy_result: true, action: "policies", changed: false, result: { ...result, policies } });
  assert.throws(() => parsePoliciesOutput(envelope([null])), /policy is not an object/);
  assert.throws(() => parsePoliciesOutput(envelope([{ effect: "refuse" }])), /policy id is missing/);
  assert.throws(() => parsePoliciesOutput(envelope([{ id: "x", effect: "enforce" }])), /effect is not advise\|warn\|refuse/);
  assert.throws(() => parsePoliciesOutput(envelope([{ id: "x", effect: "refuse" }])), /description is missing/);
  assert.throws(() => parsePoliciesOutput(envelope([{ id: "x", effect: "refuse", description: "d" }])), /subject is missing/);
  assert.throws(() => parsePoliciesOutput(envelope([{ id: "x", effect: "refuse", description: "d", subject: {} }])), /subject\.statuses is not a string array/);
  assert.throws(() => parsePoliciesOutput(envelope([{ id: "x", effect: "refuse", description: "d", subject: { types: "Task", statuses: ["closed"] } }])), /subject\.types is not a string array/);
  for (const operations of ["close", [], [""]]) {
    assert.throws(
      () => parsePoliciesOutput(envelope([{ id: "x", effect: "refuse", description: "d", subject: { statuses: ["closed"], operations } }])),
      /subject\.operations is not a non-empty string array/,
    );
  }
  assert.throws(() => parsePoliciesOutput(envelope([{ id: "x", effect: "refuse", description: "d", subject: { statuses: ["closed"] } }])), /rule is missing/);
  assert.throws(() => parsePoliciesOutput(envelope([{ id: "x", effect: "refuse", description: "d", subject: { statuses: ["closed"] }, rule: { kind: "forbid" } }])), /rule\.kind is not require_fields/);
  assert.throws(() => parsePoliciesOutput(envelope([{ id: "x", effect: "refuse", description: "d", subject: { statuses: ["closed"] }, rule: { kind: "require_fields" } }])), /rule\.fields is not a string array/);
});

test("readInstalledPolicies reads the installed document via an injected executor", () => {
  const calls: string[] = [];
  const exec: PolicyExecutor = (_command, args) => {
    calls.push(args.join(" "));
    return JSON.stringify({
      policy_result: true,
      action: "policies",
      changed: false,
      result: { version: 1, enforcement: "refuse", policies: [] },
    });
  };
  const doc = readInstalledPolicies(repoRoot, exec);
  assert.equal(doc.enforcement, "refuse");
  assert.deepEqual(doc.policies, []);
  assert.ok(calls.some((c) => c.startsWith("schema policies --json")));
});

test("verifyRepo verifies through the injected executor and canonical", () => {
  const exec: PolicyExecutor = () =>
    JSON.stringify({
      policy_result: true,
      action: "policies",
      changed: false,
      result: {
        version: 1,
        enforcement: "advise",
        policies: [...CANONICAL_FLEET_POLICIES],
      },
    });
  const drift = verifyRepo(repoRoot, exec, CANONICAL_FLEET_LIFECYCLE_POLICY);
  assert.equal(drift.failures.length, 1);
  assert.match(drift.failures[0]!, /^enforcement is "advise"/);
});

test("runIfMain runs only as the entry point", () => {
  const scriptUrl = import.meta.resolve("../scripts/verify-lifecycle-policy.ts");
  const scriptPath = fileURLToPath(scriptUrl);
  // Not the entry point: returns false and runs nothing.
  const previous = process.exitCode;
  try {
    assert.equal(runIfMain(["node", process.execPath], scriptUrl, repoRoot), false);
    // The entry point with a passing repo: runs and returns true, no failing exit.
    const passing: PolicyExecutor = () =>
      JSON.stringify({
        policy_result: true,
        action: "policies",
        changed: false,
        result: {
          version: 1,
          enforcement: "refuse",
          policies: TRACKER_LIFECYCLE_POLICY.policies,
        },
      });
    assert.equal(runIfMain(["node", scriptPath], scriptUrl, repoRoot, passing), true);
    assert.equal(process.exitCode, previous, "a matching repo must not set a failing exit code");
    // The entry point with a drifting repo: runs and sets exit 1.
    const drifting: PolicyExecutor = () =>
      JSON.stringify({
        policy_result: true,
        action: "policies",
        changed: false,
        result: { version: 1, enforcement: "advise", policies: [] },
      });
    assert.equal(runIfMain(["node", scriptPath], scriptUrl, repoRoot, drifting), true);
    assert.equal(process.exitCode, 1, "a drifting repo must set a failing exit code");
  } finally {
    process.exitCode = previous;
  }
});

test("non-vacuity: the pinned pm refuses a violating item and closes a compliant one", () => {
  const cwd = mkdtempSync(join(tmpdir(), "lifecycle-policy-nv-"));
  try {
    pmOk(cwd, ["init", "--yes"]);
    installCanonical(cwd);

    // Violating item: a Feature with no acceptance criteria, expected result, or
    // resolution. The close must be refused.
    pmOk(cwd, ["create", "Feature", "--title", "violating feature nv", "--author", "pi-agent"]);
    const violatingId = featureId(cwd, "violating feature nv");
    const refused = pm(cwd, [
      "close", violatingId, "--reason", "should refuse", "--author", "pi-agent", "--json",
    ]);
    assert.notEqual(refused.status, 0, "a violating close must not succeed");
    assert.equal(refused.status, 4, "a policy refusal exits 4");
    const refusedEnvelope = JSON.parse(refused.stderr) as { code?: string; exit_code?: number };
    assert.equal(refusedEnvelope.code, "workflow_policy_refused");
    assert.equal(refusedEnvelope.exit_code, 4);

    // Positive control: a Feature carrying every required field and a
    // resolution closes successfully.
    pmOk(cwd, ["create", "Feature", "--title", "compliant feature nv", "--author", "pi-agent"]);
    const compliantId = featureId(cwd, "compliant feature nv");
    pmOk(cwd, [
      "update", compliantId,
      "--acceptance-criteria", "ac",
      "--expected-result", "er",
      "--author", "pi-agent",
    ]);
    const closed = pm(cwd, [
      "close", compliantId,
      "--reason", "done",
      "--resolution", "resolved",
      "--author", "pi-agent",
    ]);
    assert.equal(closed.status, 0, "a compliant close must succeed");
  } finally {
    rmSync(cwd, scratchRemovalOptions);
  }
});

test("non-vacuity: verify detects a mutated installed policy effect", () => {
  const cwd = mkdtempSync(join(tmpdir(), "lifecycle-policy-drift-"));
  try {
    pmOk(cwd, ["init", "--yes"]);
    installCanonical(cwd);

    // The installed document must match the canonical set.
    const installed = parsePoliciesOutput(pm(cwd, ["schema", "policies", "--json"]).stdout);
    assert.deepEqual(verify(installed).failures, []);

    // Mutate one installed policy's effect to advise, write it back, re-read,
    // and assert verify reports exactly that one drift.
    const policiesPath = resolve(cwd, ".agents", "pm", "schema", "policies.json");
    const raw = JSON.parse(readFileSync(policiesPath, "utf-8")) as {
      version: number;
      enforcement: string;
      policies: WorkflowPolicy[];
    };
    const mutated = {
      ...raw,
      policies: raw.policies.map((policy) =>
        policy.id === "completeness-feature"
          ? { ...policy, effect: "advise" }
          : policy,
      ),
    };
    writeFileSync(policiesPath, JSON.stringify(mutated, null, 2) + "\n");

    const drifted = parsePoliciesOutput(pm(cwd, ["schema", "policies", "--json"]).stdout);
    const drift = verify(drifted);
    assert.equal(drift.failures.length, 1, "exactly the mutated policy's effect drift");
    assert.match(
      drift.failures[0]!,
      /policy completeness-feature: effect is "advise", canonical requires "refuse"/,
    );
  } finally {
    rmSync(cwd, scratchRemovalOptions);
  }
});

test("non-vacuity: the repo's own installed policies match the canonical contract", () => {
  const drift = verifyRepo(repoRoot);
  assert.deepEqual(drift.failures, [], `pm-ops must satisfy its own contract: ${drift.failures.join("; ")}`);
});

test("schema policies reports the same operation selectors in TOON and JSON", () => {
  const json = readInstalledPolicies(repoRoot);
  const toon = decode(pmOk(repoRoot, ["schema", "policies", "--format", "toon"])) as {
    result: { policies: { id: string; subject: string }[] };
  };
  const toonById = new Map(toon.result.policies.map(({ id, subject }) => [id, JSON.parse(subject)]));
  for (const { id, subject } of json.policies) {
    assert.deepEqual(JSON.parse(JSON.stringify(subject)), toonById.get(id), id);
  }
  assert.deepEqual(json.policies.filter((policy) => policy.subject.operations).map(({ id }) => id), [
    "completeness-issue",
    "fleet-closed-resolution",
  ]);
});

/** Initialize a scratch tracker with the installed repository policy. */
function initIssueSyncTracker(cwd: string): string {
  pmOk(cwd, ["init", "--yes", "--prefix", "ops-"]);
  copyFileSync(join(repoRoot, POLICIES_PATH), join(cwd, POLICIES_PATH));
  return join(cwd, TRACKER_PATH);
}

test("gated issue sync refreshes the labels of an already closed GitHub mirror", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "lifecycle-policy-sync-"));
  t.after(() => rmSync(cwd, scratchRemovalOptions));
  const git = spawnSync("git", ["init", "-q", "-b", "main"], { cwd, encoding: "utf8" });
  assert.equal(git.status, 0, git.stderr);
  const pmRoot = initIssueSyncTracker(cwd);
  const repo = "unbraind/pm-ops";
  // Public REST snapshot of pm-ops#128, projected to the fields used here.
  const source: GhIssue = {
    number: 128,
    title: "Docstring and duplication gates silently skip .tsx sources (walker filters .ts; jscpd runs --format typescript only)",
    state: "closed",
    state_reason: "completed",
    created_at: "2026-09-27T10:37:24Z",
    updated_at: "2026-10-04T18:14:50Z",
    closed_at: "2026-10-04T18:14:50Z",
    html_url: "https://github.com/unbraind/pm-ops/issues/128",
    assignee: null,
    milestone: null,
    body: null,
    labels: [],
  };
  const flags = { state: "all", atomic: true, gate: true, "with-comments": true };
  const sync = async (issue: GhIssue) => {
    const recordedGithub = {
      resolveToken: () => undefined,
      fetchIssues: async () => [issue],
      fetchIssueTimeline: async () => [],
      fetchIssueComments: async () => [],
    };
    const preview = await runImport(repo, pmRoot, parseImportOptions({ ...flags, "dry-run": true }), recordedGithub);
    assert.ok("source_snapshot" in preview && preview.source_snapshot);
    assert.match(preview.source_snapshot, /^[a-f0-9]{64}$/);
    const apply = await runImport(
      repo, pmRoot, parseImportOptions({ ...flags, "expect-source": preview.source_snapshot }), recordedGithub,
    );
    assert.ok("imported" in apply && "updated" in apply);
    return { imported: apply.imported, updated: apply.updated };
  };

  assert.deepEqual(await sync(source), { imported: 1, updated: 0 });
  const { items } = pmJson<{ items: { id: string }[] }>(cwd, ["list", "--status", "closed"]);
  assert.equal(items.length, 1);
  const [{ id }] = items;
  const historyPath = join(pmRoot, "history", `${id}.jsonl`);
  assert.match(readFileSync(historyPath, "utf8"), /"op":"import"/);

  const relabeled = { ...source, updated_at: "2026-10-05T08:30:00Z", labels: [{ name: "coverage" }] };
  assert.deepEqual(await sync(relabeled), { imported: 0, updated: 1 });
  const { item } = pmJson<{ item: Record<string, unknown> }>(cwd, ["get", id]);
  assert.equal(item.status, "closed");
  assert.equal(item.closed_at, source.closed_at);
  assert.equal(item.completed_at, source.closed_at);
  assert.equal(item.github_state_reason, source.state_reason);
  assert.deepEqual(item.tags, ["coverage", "gh:unbraind/pm-ops#128"]);
  for (const field of ["repro_steps", "expected_result", "resolution"]) {
    assert.equal(item[field], undefined, field);
  }
  const history = readFileSync(historyPath, "utf8");
  assert.deepEqual(await sync(relabeled), { imported: 0, updated: 0 });
  assert.equal(readFileSync(historyPath, "utf8"), history);
});

test("native closed creation and closure still require all three Issue evidence fields", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "lifecycle-policy-manual-"));
  t.after(() => rmSync(cwd, scratchRemovalOptions));
  initIssueSyncTracker(cwd);
  const author = ["--author", "pm-github"];
  const create = ["create", "Issue", "--title", "Manual issue", "--tags", "gh:example/tracker#1", ...author];
  const createdClosed = pm(cwd, [...create, "--status", "closed", "--close-reason", "done"]);
  assert.equal(createdClosed.status, 4, createdClosed.stderr);
  assert.match(createdClosed.stderr, /completeness-issue.*fleet-closed-resolution/);

  const { id } = pmJson<{ id: string }>(cwd, create);
  const close = ["close", id, "--reason", "done", ...author];
  const updateToClosed = ["update", id, "--status", "closed", "--close-reason", "done", ...author];
  for (const command of [close, updateToClosed]) {
    const refused = pm(cwd, command);
    assert.equal(refused.status, 4, refused.stderr);
    assert.match(refused.stderr, /Workflow policy refused close: completeness-issue.*fleet-closed-resolution/);
    assert.match(refused.stderr, /Missing: repro_steps, expected_result, resolution/);
  }
  const { item } = pmJson<{ item: { status: string } }>(cwd, ["get", id]);
  assert.equal(item.status, "open");
  pmOk(cwd, ["update", id, "--repro-steps", "Reproduce the defect", "--expected-result", "Expected behavior", ...author]);
  pmOk(cwd, [...close, "--resolution", "Fixed and tested"]);
});
test("adoption scoping fails governed work and reports pre-adoption work as backlog", () => {
  const violations = [
    { id: "old-1", type: "Issue", status: "closed", decision: { missing_fields: ["expected_result"] } },
    { id: "new-1", type: "Issue", status: "closed", decision: { missing_fields: ["repro_steps"] } },
  ];
  const scoped = scopeCompletenessByAdoption(
    violations,
    new Map([
      ["old-1", "2026-08-01T00:00:00.000Z"],
      ["new-1", "2026-09-11T00:00:00.000Z"],
    ]),
    "2026-09-10T21:00:00.000Z",
  );
  assert.deepEqual(scoped.predating.map((v) => v.id), ["old-1"]);
  assert.deepEqual(scoped.governed.map((v) => v.id), ["new-1"]);

  const result = reportScopedResult(scoped);
  assert.equal(result.exitCode, 1, "a governed violation must fail the gate");
  assert.ok(result.lines.some((l) => l.startsWith("fail - new-1")), "the governed violation must be named as a failure");
  assert.ok(result.lines.some((l) => l.startsWith("backlog - old-1")), "the pre-adoption item must be reported as backlog");
});

test("adoption scoping exits zero when only pre-adoption work is incomplete", () => {
  // The state this repository is actually in: twelve items closed under the
  // previous rules, none of them fabricated to look complete.
  const scoped = scopeCompletenessByAdoption(
    [{ id: "old-1", type: "Issue", status: "closed", decision: { missing_fields: ["expected_result"] } }],
    new Map([["old-1", "2026-08-01T00:00:00.000Z"]]),
    "2026-09-10T21:00:00.000Z",
  );
  const result = reportScopedResult(scoped);
  assert.equal(result.exitCode, 0);
  assert.ok(result.lines.some((l) => l.includes("every item governed by the contract carries its declared evidence")));
});

test("an item with no terminal timestamp is governed, so the scoping cannot fail open", () => {
  // A missing timestamp is what a workspace edit that bypassed the CLI leaves
  // behind. Treating it as pre-adoption would let exactly that case through.
  const scoped = scopeCompletenessByAdoption(
    [{ id: "no-date", type: "Issue", status: "closed", decision: { missing_fields: ["expected_result"] } }],
    new Map([["no-date", undefined]]),
    "2026-09-10T21:00:00.000Z",
  );
  assert.deepEqual(scoped.governed.map((v) => v.id), ["no-date"]);
  assert.deepEqual(scoped.predating, []);
});

test("an unparseable terminal timestamp is governed for the same reason", () => {
  const scoped = scopeCompletenessByAdoption(
    [{ id: "bad-date", type: "Issue", status: "closed", decision: { missing_fields: ["expected_result"] } }],
    new Map([["bad-date", "not-a-date"]]),
    "2026-09-10T21:00:00.000Z",
  );
  assert.deepEqual(scoped.governed.map((v) => v.id), ["bad-date"]);
});

test("an item closed exactly at the adoption instant is governed", () => {
  // The boundary is inclusive: work closed in the same instant the contract
  // was adopted is work done under it.
  const scoped = scopeCompletenessByAdoption(
    [{ id: "boundary", type: "Issue", status: "closed", decision: { missing_fields: ["expected_result"] } }],
    new Map([["boundary", "2026-09-10T21:00:00.000Z"]]),
    "2026-09-10T21:00:00.000Z",
  );
  assert.deepEqual(scoped.governed.map((v) => v.id), ["boundary"]);
});

test("a violation with no decision detail still reports a readable line", () => {
  const lines: string[] = [];
  let exitCode = 0;
  reportCompleteness(
    { governed: [{ id: "bare", type: "Issue", status: "closed" }], predating: [{ id: "bare-old", type: "Issue", status: "closed" }] },
    (line) => lines.push(line),
    (code) => { exitCode = code; },
  );
  assert.equal(exitCode, 1);
  assert.ok(lines.some((l) => l === "fail - bare (Issue, closed) is missing unknown fields"));
  assert.ok(lines.some((l) => l === "backlog - bare-old closed before the contract and is missing unknown fields"));
});

test("readScopedCompleteness reads violations and each item's terminal timestamp", () => {
  // Driven through an injected executor rather than this repository, so the
  // reader is exercised on shapes this checkout does not happen to contain:
  // an item whose terminal instant is completed_at, one that carries only
  // closed_at, and one that carries neither.
  const calls: string[][] = [];
  const exec: PolicyExecutor = (_command, args) => {
    calls.push([...args]);
    if (args[0] === "ops") {
      return JSON.stringify({
        checks: [{
          details: {
            violations: [
              { id: "done-old", type: "Issue", status: "closed", decision: { missing_fields: ["expected_result"] } },
              { id: "cancelled-new", type: "Issue", status: "canceled", decision: { missing_fields: ["repro_steps"] } },
              { id: "no-stamp", type: "Issue", status: "closed", decision: { missing_fields: ["expected_result"] } },
            ],
          },
        }],
      });
    }
    if (args[1] === "done-old") return JSON.stringify({ item: { completed_at: "2026-08-01T00:00:00.000Z" } });
    if (args[1] === "cancelled-new") return JSON.stringify({ item: { closed_at: "2026-09-11T00:00:00.000Z" } });
    return JSON.stringify({ item: {} });
  };

  const scoped = readScopedCompleteness(repoRoot, exec, "2026-09-10T21:00:00.000Z");
  assert.deepEqual(scoped.predating.map((v) => v.id), ["done-old"]);
  assert.deepEqual(scoped.governed.map((v) => v.id).sort(), ["cancelled-new", "no-stamp"]);
  assert.equal(calls.length, 4, "one validate call plus one get per violation");
  assert.deepEqual(calls[0], ["ops", "validate", "--check-completeness", "--all-affected-ids", "--json"]);
});

test("readScopedCompleteness treats a validator envelope with no checks as no violations", () => {
  const exec: PolicyExecutor = () => JSON.stringify({});
  const scoped = readScopedCompleteness(repoRoot, exec, "2026-09-10T21:00:00.000Z");
  assert.deepEqual(scoped.governed, []);
  assert.deepEqual(scoped.predating, []);
});
