/** Exercise the exact-ref handoff without remote writes. */
import assert from "node:assert/strict";
import test from "node:test";
import { resumeMergedRelease } from "../scripts/resume-merged-release.ts";
import type { ReleaseApi } from "../scripts/release-continuation.ts";

const repo = "unbraind/pm-ops", workflow = ".github/workflows/release.yml", commit = "1".repeat(40), main = "2".repeat(40);
const branch = "pm-ops-publish/" + commit;
const reference = { ref: "refs/heads/" + branch, object: { type: "commit", sha: commit } };
const run = { status: "completed", conclusion: "failure", head_sha: commit, head_branch: branch };

/** Return independent REST evidence while recording each dispatch. */
function fixture() {
  const state = { history: { total_count: 0, workflow_runs: [] } as unknown, ref: reference as unknown, blob: { sha: main } as unknown };
  const calls: string[] = [];
  const api: ReleaseApi = async (path, method = "GET", body) => {
    calls.push(path);
    if (path.includes("/contents/")) return path.endsWith("?ref=" + main) ? { sha: main } : state.blob;
    if (path.includes("/git/ref/heads/")) return state.ref;
    if (path.endsWith("/git/refs") && method === "POST") return {};
    if (path.includes("/runs?")) return state.history;
    assert.equal(method, "POST"); assert.ok(path.endsWith("/actions/workflows/release.yml/dispatches"));
    assert.deepEqual(body, { ref: branch }); return {};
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
