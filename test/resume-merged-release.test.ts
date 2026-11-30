/** Exercise the exact-ref handoff without remote writes. */
import assert from "node:assert/strict";
import test from "node:test";
import { resumeMergedRelease } from "../scripts/resume-merged-release.ts";
import type { ReleaseApi } from "../scripts/release-continuation.ts";

const repo = "unbraind/pm-ops", workflow = ".github/workflows/release.yml", commit = "1".repeat(40), main = "2".repeat(40);
const branch = "pm-ops-publish/" + commit;
const reference = { ref: "refs/heads/" + branch, object: { type: "commit", sha: commit } };
const rules = ["update", "deletion"].map(type => ({ type, ruleset_id: 41 }));
const policy = { id: 41, target: "branch", enforcement: "active", bypass_actors: [], rules };
const run = { status: "completed", conclusion: "failure", head_sha: commit, head_branch: branch };

/** Return independent REST evidence while recording each dispatch. */
function fixture() {
  const state = { history: { total_count: 0, workflow_runs: [] } as unknown, ref: reference as unknown, blob: { sha: main } as unknown, rules: rules as unknown, policy: policy as unknown };
  const calls: string[] = [];
  const api: ReleaseApi = async (path, method = "GET", body) => {
    calls.push(path);
    if (path.endsWith("/rules/branches/" + encodeURIComponent(branch))) return state.rules;
    if (path.endsWith("/rulesets/41")) return state.policy;
    if (path.includes("/contents/")) return path.endsWith("?ref=" + main) ? { sha: main } : state.blob;
    if (path.includes("/git/ref/heads/")) return state.ref;
    if (path.endsWith("/git/refs") && method === "POST") return {};
    if (path.includes("/runs?")) return state.history;
    assert.equal(method, "POST"); assert.ok(path.endsWith("/actions/workflows/release.yml/dispatches"));
    assert.deepEqual(body, { ref: reference.ref }); return {};
  };
  return { state, calls, api, resume: () => resumeMergedRelease(repo, workflow, commit, main, api) };
}

test("exact-commit dispatch reuses an active run and retries a failed run with the same ref", async () => {
  const f = fixture();
  for (const status of ["queued", "in_progress", "waiting", "pending", "requested"]) {
    f.state.history = { total_count: 2, workflow_runs: [{ ...run, status, conclusion: null }] };
    assert.match(await f.resume(), /pending/);
  }
  assert.ok(!f.calls.some(path => path.endsWith("/dispatches")));
  f.state.history = { total_count: 1, workflow_runs: [run] };
  assert.match(await f.resume(), /Requested/);
  assert.ok(f.calls.includes("repos/" + repo + "/contents/.github/workflows/daily-release.yml?ref=" + main));
});

test("unpublishable dispatch fails with a remedy and preserves the original ref", async () => {
  const f = fixture();
  for (const [repository, file, sha, trigger] of [["bad", workflow, commit, main], [repo, "../x", commit, main], [repo, workflow, "x", main], [repo, workflow, commit, "bad"]]) {
    await assert.rejects(resumeMergedRelease(repository, file, sha, trigger, f.api), /Invalid/);
  }
  for (const blob of [null, { sha: "invalid" }, { sha: commit }]) {
    f.state.blob = blob; await assert.rejects(f.resume(), /workflow changed.*reconcile the retained receipt/);
  }
  f.state.blob = { sha: main };
  for (const ref of [null, {}, { ...reference, object: null }, { ...reference, object: { type: "tag", sha: commit } }, { ...reference, object: { type: "commit", sha: main } }]) {
    f.state.ref = ref; await assert.rejects(f.resume(), /ref disagrees.*Inspect/);
  }
  f.state.ref = reference;
  for (const history of [null, {}, { total_count: -1 }, { total_count: 0, workflow_runs: null }, { total_count: 1, workflow_runs: [] }]) {
    f.state.history = history; await assert.rejects(f.resume(), /Unreadable.*Retry/);
  }
  for (const changes of [{ head_sha: main }, { head_branch: "main" }, { status: "unknown" }, { conclusion: null }, { conclusion: "success" }]) {
    f.state.history = { total_count: 1, workflow_runs: [{ ...run, ...changes }] };
    await assert.rejects(f.resume(), /Inspect/);
  }
  assert.ok(!f.calls.some(path => path.endsWith("/dispatches")));
});

test("a dispatch cannot race a ref move, deletion or recreation without authority that locks the exact namespace", async () => {
  const cases: [unknown, unknown][] = [
    [null, policy], [[], policy], [[rules[0]], policy], [[rules[1]], policy], [rules, null], [rules, {}],
    [rules.map(rule => ({ ...rule, ruleset_id: "41" })), policy], [rules.map(rule => ({ ...rule, ruleset_id: 0 })), policy],
    [rules, { ...policy, id: 42 }], [rules, { ...policy, target: "tag" }],
    [rules, { ...policy, enforcement: "evaluate" }], [rules, { ...policy, bypass_actors: undefined }],
    [rules, { ...policy, bypass_actors: [{ actor_type: "Integration" }] }],
    [rules, { ...policy, rules: null }],
    [rules, { ...policy, rules: [rules[0]] }], [rules, { ...policy, rules: [rules[1]] }],
  ];
  for (const [applied, configured] of cases) {
    const f = fixture();
    Object.assign(f.state, { rules: applied, policy: configured });
    await assert.rejects(f.resume(), /publication branch lock.*retry reconciliation/);
    assert.ok(!f.calls.some(path => path.includes("/git/ref") || path.endsWith("/dispatches")));
  }
  const f = fixture();
  const race: ReleaseApi = async (path, method, body) => {
    if (path.endsWith("/dispatches")) {
      assert.ok(f.calls.includes("repos/" + repo + "/rules/branches/" + encodeURIComponent(branch)));
      // The server refuses the update and deletion under the verified policy.
      assert.deepEqual(f.state.policy, policy);
      assert.deepEqual(f.state.ref, reference);
    }
    return f.api(path, method, body);
  };
  assert.match(await resumeMergedRelease(repo, workflow, commit, main, race), /Requested/);
});

test("fetch-and-merge cannot move the dispatch branch through an otherwise locked policy", async () => {
  const ruleWithFetch = (value: unknown) => ({ ...rules[0], parameters: { update_allows_fetch_and_merge: value } });
  for (const parameters of [{ update_allows_fetch_and_merge: true }, { update_allows_fetch_and_merge: "false" }, {}, null]) {
    const unlocked = [{ ...rules[0], parameters }, rules[1]];
    for (const applied of [true, false]) {
      const f = fixture();
      if (applied) f.state.rules = unlocked;
      else f.state.policy = { ...policy, rules: unlocked };
      await assert.rejects(f.resume(), /publication branch lock/);
      assert.ok(!f.calls.some(path => path.includes("/git/ref") || path.endsWith("/dispatches")));
    }
  }
  const f = fixture();
  f.state.rules = [ruleWithFetch(false), rules[1]];
  f.state.policy = { ...policy, rules: f.state.rules };
  assert.match(await f.resume(), /Requested/);
});
