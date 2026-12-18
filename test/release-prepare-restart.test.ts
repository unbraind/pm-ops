/** Test restart admission and the real dispatch adapter against synthetic GitHub run history. */
import { scratchRemovalOptions } from "./support/scratch.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "../subprocess.ts";
import { decidePrepareRestart, type PrepareRestartInput } from "../release-prepare-restart.ts";
import { releaseConfigDigest } from "../release-continuation.ts";
import { runPrepareRestartCli, restartPreparation, type PrepareRestartOptions } from "../scripts/release-prepare-restart.ts";
import type { ReleaseApi } from "../scripts/release-continuation.ts";

const oldHead = "a".repeat(40), newHead = "b".repeat(40);
const facts: PrepareRestartInput = { baseSha: oldHead, mainSha: newHead, botDispatchCount: 0,
  publishedToday: false, reconcileOnly: false, retireUnpublished: false };

/** An unchanged caller has no internal restart input or event-input forwarding. */
function options(): PrepareRestartOptions {
  return { repository: "example/package", workflowRef: "example/package/.github/workflows/release.yml@refs/heads/main",
    baseSha: oldHead, config: { "verify-script": "release:check", "retire-unpublished": false },
    timezone: "Europe/Vienna", now: "2026-11-16T19:00:00Z" };
}

/** Synthetic workflow-run actor fields, including old responses without triggering_actor. */
interface Run {
  id: number;
  triggering_actor?: { login: string } | null;
  actor?: { login: string };
}

/** Execute the real adapter with fully paginated history and capture every side effect. */
function fixture(runs: Run[] = []) {
  const calls: { path: string; method: string; body: unknown }[] = [];
  const api: ReleaseApi = async (path, method = "GET", body) => {
    calls.push({ path, method, body });
    if (path.endsWith("/git/ref/heads/main")) return { object: { sha: newHead } };
    if (path.includes("/releases?")) return [];
    if (path.includes("/runs?")) {
      const page = Number(new URL("https://example.invalid/" + path).searchParams.get("page"));
      return { total_count: runs.length, workflow_runs: runs.slice((page - 1) * 100, page * 100) };
    }
    assert.equal(path, "repos/example/package/actions/workflows/release.yml/dispatches");
    assert.equal(method, "POST");
    assert.deepEqual(body, { ref: "main" });
    return {};
  };
  return { api, calls };
}

test("an advanced base restarts below the daily bot bound and stops for publication or recovery", () => {
  for (const botDispatchCount of [0, 1]) assert.equal(decidePrepareRestart({ ...facts, botDispatchCount }), "restart");
  for (const botDispatchCount of [2, 3]) assert.equal(decidePrepareRestart({ ...facts, botDispatchCount }), "fail");
  assert.equal(decidePrepareRestart({ ...facts, mainSha: oldHead }), "fail");
  assert.equal(decidePrepareRestart({ ...facts, publishedToday: true }), "stop");
  assert.equal(decidePrepareRestart({ ...facts, reconcileOnly: true }), "stop");
  assert.equal(decidePrepareRestart({ ...facts, retireUnpublished: true }), "stop");
  for (const botDispatchCount of [-1, 0.5, NaN, Infinity]) assert.throws(() => decidePrepareRestart({ ...facts, botDispatchCount }), /Invalid bot dispatch history count/);
});

test("a reconcile-only stale candidate restarts under the same bound and stops for retirement or the daily cap", () => {
  const stale = { ...facts, reconcileOnly: true, staleCandidate: true };
  for (const botDispatchCount of [0, 1]) assert.equal(decidePrepareRestart({ ...stale, botDispatchCount }), "restart");
  for (const botDispatchCount of [2, 3]) assert.equal(decidePrepareRestart({ ...stale, botDispatchCount }), "fail");
  assert.equal(decidePrepareRestart({ ...stale, mainSha: oldHead }), "fail");
  assert.equal(decidePrepareRestart({ ...stale, publishedToday: true }), "stop");
  assert.equal(decidePrepareRestart({ ...stale, retireUnpublished: true }), "stop");
  assert.equal(decidePrepareRestart({ ...facts, reconcileOnly: true, staleCandidate: false }), "stop");
});

test("the stale-candidate redispatch reuses the bounded history and reports the waiting release PR", async () => {
  for (const [count, admitted] of [[0, true], [1, true], [2, false], [3, false]] as const) {
    const history = fixture(Array.from({ length: count }, (_, id) => ({ id: id + 1, actor: { login: "github-actions[bot]" } })));
    const result = restartPreparation({ ...options(), config: { ...options().config, "reconcile-only": true }, staleCandidate: true, prNumber: 42 }, history.api);
    if (!admitted) {
      await assert.rejects(result, new RegExp(`release PR #42 waited with squash auto-merge disarmed. Retry preparation from current main. \\(${count}/2 bot dispatches today.\\)`));
      assert.ok(history.calls.every(call => call.method !== "POST"));
      continue;
    }
    assert.match(await result, new RegExp(`Restart ${count + 1}/2 today: ${oldHead} → ${newHead}; main advanced from ${oldHead} to ${newHead} while release PR #42`));
    assert.deepEqual(history.calls.at(-1)?.body, { ref: "main" });
  }
});

test("zero or one bot dispatch permits input-free restart without changing caller configuration or digest", async () => {
  for (const count of [0, 1]) {
    const { api, calls } = fixture(Array.from({ length: count }, (_, id) => ({ id: id + 1, triggering_actor: { login: "github-actions[bot]" } })));
    const input = options(), before = structuredClone(input.config), digest = releaseConfigDigest(input.config);
    assert.match(await restartPreparation(input, api), new RegExp(`Restart ${count + 1}/2 today: ${oldHead} → ${newHead}`));
    assert.equal(calls.length, 4);
    assert.deepEqual(calls.at(-1)?.body, { ref: "main" });
    assert.deepEqual(input.config, before);
    assert.equal(releaseConfigDigest(input.config), digest);
    const url = new URL("https://example.invalid/" + calls[2].path);
    assert.equal(url.pathname, "/repos/example/package/actions/workflows/release.yml/runs");
    assert.equal(url.searchParams.get("event"), "workflow_dispatch");
    assert.equal(url.searchParams.get("branch"), "main");
    assert.equal(url.searchParams.get("created"), ">=2026-11-15T23:00:00.000Z");
  }
});

test("two or more bot dispatches refuse with the existing main-advanced diagnostic", async () => {
  for (const count of [2, 3]) {
    const { api, calls } = fixture(Array.from({ length: count }, (_, id) => ({ id: id + 1, actor: { login: "github-actions[bot]" } })));
    await assert.rejects(restartPreparation(options(), api), new RegExp(`::error::Prepare restart refused: main advanced from ${oldHead} to ${newHead} while preparing the release`));
    assert.ok(calls.every(call => call.method === "GET"));
  }
});

test("UTC rollover restarts at unchanged main under the same Vienna cap and two-dispatch bound", async () => {
  const input = { ...options(), headingDay: "2026-12-15", now: "2026-12-16T00:53:00Z" };
  for (const control of ["restart", "bound", "cap", "reconcile-only", "retire-unpublished", "same-day", "future", "invalid"]) {
    const { api, calls } = fixture(control === "bound" ? [1, 2].map(id => ({ id, actor: { login: "github-actions[bot]" } })) : []);
    const current = { ...input, config: { ...input.config, [control]: true },
      headingDay: ({ "same-day": "2026-12-16", future: "2026-12-17", invalid: "2026-02-30" } as Record<string, string>)[control] ?? input.headingDay };
    const result = restartPreparation(current, async (path, ...args) => {
      if (path.endsWith("/git/ref/heads/main")) return { object: { sha: oldHead } };
      if (control === "cap" && path.includes("/releases?")) return [{ draft: false, published_at: "2026-12-15T23:59:00Z" }];
      return api(path, ...args);
    });
    if (control === "restart") {
      assert.match(await result, /Restart 1\/2 today: .*Prepared heading day 2026-12-15 elapsed/);
      assert.deepEqual(calls.at(-1)?.body, { ref: "main" });
      assert.match(decodeURIComponent(calls[1].path), /created=>=2026-12-15T23:00:00.000Z/);
      continue;
    }
    if (control === "cap") assert.match(await result, /Already released today/);
    else if (control === "reconcile-only" || control === "retire-unpublished") assert.match(await result, /Recovery mode/);
    else await assert.rejects(result, /2\/2 bot dispatches|Prepare restart refused/);
    assert.ok(calls.every(call => call.method === "GET"));
  }
});

test("an owner rerun preserves the original bot dispatch and triggering_actor is only a fallback", async () => {
  const { api, calls } = fixture([
    { id: 1, triggering_actor: { login: "owner" }, actor: { login: "github-actions[bot]" } },
    { id: 2, actor: { login: "owner" }, triggering_actor: { login: "github-actions[bot]" } },
    { id: 3, triggering_actor: { login: "owner" } },
    { id: 4, triggering_actor: null, actor: { login: "github-actions[bot]" } },
  ]);
  await assert.rejects(restartPreparation(options(), api), /2\/2 bot dispatches today/);
  assert.ok(calls.every(call => call.method === "GET"));
});

test("history pagination counts bots on later pages and refuses incomplete or inconsistent evidence", async () => {
  const owners = Array.from({ length: 100 }, (_, id) => ({ id: id + 1, actor: { login: "owner" } }));
  const runs = [...owners, { id: 101, actor: { login: "github-actions[bot]" } }, { id: 102, actor: { login: "github-actions[bot]" } }];
  const full = fixture(runs);
  await assert.rejects(restartPreparation(options(), full.api), /2\/2 bot dispatches today/);
  assert.equal(full.calls.filter(call => call.path.includes("/runs?")).length, 2);
  for (const result of [null, {}, { total_count: 1, workflow_runs: [] }, { total_count: 1001, workflow_runs: owners },
    { total_count: 1, workflow_runs: [{}] }, { total_count: 2, workflow_runs: [runs[0], runs[0]] }]) {
    const { api, calls } = fixture();
    await assert.rejects(restartPreparation(options(), async (path, ...args) => path.includes("/runs?") ? result : api(path, ...args)), /::error::.*(history|pagination)/);
    assert.ok(calls.every(call => call.method === "GET"));
  }
  for (const later of [{ total_count: 101, workflow_runs: [] }, { total_count: 102, workflow_runs: [runs[0], runs[1]] }]) {
    const { api, calls } = fixture(runs);
    await assert.rejects(restartPreparation(options(), async (path, ...args) => path.includes("/runs?") && path.endsWith("page=2") ? later : api(path, ...args)), /::error::.*(history|pagination)/);
    assert.ok(calls.every(call => call.method === "GET"));
  }
});

test("the complete 1000-run boundary returns on page ten without an extra read", async () => {
  const { api, calls } = fixture(Array.from({ length: 1000 }, (_, id) => ({ id: id + 1, actor: { login: "owner" } })));
  assert.match(await restartPreparation(options(), api), /Restart 1\/2/);
  assert.equal(calls.filter(call => call.path.includes("/runs?")).length, 10);
});

test("complete owner-only history across pages permits a restart while an unchanged head refuses", async () => {
  const owners = Array.from({ length: 101 }, (_, id) => ({ id: id + 1, actor: { login: "owner" } }));
  const full = fixture(owners);
  assert.match(await restartPreparation(options(), full.api), /Restart 1\/2/);
  assert.equal(full.calls.filter(call => call.path.includes("/runs?")).length, 2);
  const unchanged = fixture();
  await assert.rejects(restartPreparation(options(), async (path, ...args) => path.endsWith("/git/ref/heads/main")
    ? { object: { sha: oldHead } } : unchanged.api(path, ...args)), /::error::Prepare restart refused/);
  assert.ok(unchanged.calls.every(call => call.method === "GET"));
});

test("read errors including later pagination pages fail closed with an explicit workflow error", async () => {
  const owners = Array.from({ length: 101 }, (_, id) => ({ id: id + 1, actor: { login: "owner" } }));
  for (const failingPath of ["/git/ref/", "/releases?", "/runs?", "page=2"]) {
    const { api, calls } = fixture(owners);
    await assert.rejects(restartPreparation(options(), async (path, ...args) => {
      if (path.includes(failingPath)) throw new Error("API unavailable");
      return api(path, ...args);
    }), /::error::Prepare restart refused: API unavailable/);
    assert.ok(calls.every(call => call.method === "GET"));
  }
});

test("already published today stops after live release pagination without reading history or dispatching", async () => {
  const { api, calls } = fixture();
  let reads = 0;
  const result = await restartPreparation(options(), async (path, ...args) => {
    if (!path.includes("/releases?")) return api(path, ...args);
    reads++;
    return path.endsWith("page=1") ? Array.from({ length: 100 }, () => ({ draft: false, published_at: "2026-11-14T23:30:00Z" }))
      : [{ draft: true, published_at: null }, { draft: false, published_at: "2026-11-15T23:30:00Z" }];
  });
  assert.match(result, /Already released today/);
  assert.equal(reads, 2);
  assert.ok(calls.every(call => call.path.endsWith("/git/ref/heads/main")));
});

test("history starts at local midnight across DST and non-hour offsets", async () => {
  for (const [timezone, now, start] of [
    ["Europe/Vienna", "2026-03-29T15:00:00Z", "2026-03-28T23:00:00.000Z"],
    ["Europe/Vienna", "2026-10-25T15:00:00Z", "2026-10-24T22:00:00.000Z"],
    ["Asia/Kathmandu", "2026-11-16T00:00:00Z", "2026-11-15T18:15:00.000Z"],
    ["America/Los_Angeles", "2026-11-16T00:00:00Z", "2026-11-15T08:00:00.000Z"],
  ]) {
    const { api, calls } = fixture();
    await restartPreparation({ ...options(), timezone, now }, api);
    assert.equal(new URL("https://example.invalid/" + calls[2].path).searchParams.get("created"), ">=" + start);
  }
});

test("recovery and retirement remain read-free and malformed identity or publication evidence refuses restart", async () => {
  for (const mode of ["reconcile-only", "retire-unpublished"]) {
    const input = options();
    input.config[mode] = true;
    assert.match(await restartPreparation(input, async () => { throw new Error("Recovery must not read or dispatch"); }), /Recovery mode/);
  }
  await assert.rejects(restartPreparation({ ...options(), workflowRef: "foreign/package/.github/workflows/release.yml@refs/heads/main" }, async () => null), /Unexpected prepare restart identity/);
  await assert.rejects(restartPreparation(options(), async () => null), /Unreadable current main/);
  for (const releases of [null, [{}], [{ draft: false, published_at: "invalid" }]]) {
    const { api, calls } = fixture();
    await assert.rejects(restartPreparation(options(), async (path, ...args) => path.includes("/releases?") ? releases : api(path, ...args)), /Unreadable publication dates/);
    assert.ok(calls.every(call => call.method === "GET"));
  }
});

test("CLI parses environment, prints and appends summary, and reports failure exits", async () => {
  const dir = mkdtempSync(join(tmpdir(), "restart-cli-"));
  const env = { GITHUB_REPOSITORY: "example/package", CALLER_WORKFLOW: options().workflowRef,
    RESTART_BASE_SHA: oldHead, RELEASE_CONFIG: '{"reconcile-only":true}', GITHUB_STEP_SUMMARY: join(dir, "summary") };
  let out = "", err = "", failed = false;
  const io = { out: (text: string) => { out += text; }, err: (text: string) => { err += text; }, fail: () => { failed = true; } };
  try {
    for (const config of ['{"reconcile-only":true}', "{"]) {
      const result = spawnSync(process.execPath, ["scripts/release-prepare-restart.ts"], { encoding: "utf8",
        env: { ...process.env, ...env, RELEASE_CONFIG: config } });
      assert.equal(result.status, config === "{" ? 1 : 0);
      assert.match(config === "{" ? result.stderr : result.stdout, config === "{" ? /JSON/ : /Recovery mode/);
    }
    await runPrepareRestartCli(env, fixture().api, io);
    assert.match(out, /Recovery mode/);
    assert.equal(readFileSync(env.GITHUB_STEP_SUMMARY, "utf8"), out.repeat(2));
    assert.equal(failed, false);
    const restart = fixture();
    await runPrepareRestartCli({ ...env, RESTART_BASE_SHA: "", RESTART_HEADING_BASE_SHA: oldHead, RESTART_HEADING_DAY: "2000-01-01",
      RELEASE_CONFIG: "{}" }, async (path, ...args) => path.endsWith("/git/ref/heads/main") ? { object: { sha: oldHead } } : restart.api(path, ...args), io);
    assert.match(out, /Prepared heading day 2000-01-01 elapsed/);
    assert.deepEqual(restart.calls.at(-1)?.body, { ref: "main" });
    assert.equal(failed, false);
    for (const bad of [{}, { ...env, RELEASE_CONFIG: "{" }, { ...env, RELEASE_CONFIG: "{}", RELEASE_TIMEZONE: "invalid" }]) {
      await runPrepareRestartCli(bad, fixture().api, io);
      assert.equal(failed, true); failed = false;
    }
    assert.match(err, /Unexpected prepare restart identity/);
    assert.match(err, /JSON/);
    await runPrepareRestartCli(env, fixture().api, { ...io, out: () => { throw "output failed"; } });
    assert.match(err, /output failed/);
  } finally { rmSync(dir, scratchRemovalOptions); }
});

test("identity, main, history and publication guards reject each malformed boundary", async () => {
  for (const patch of [{ repository: "bad" }, { workflowRef: options().workflowRef.replace("@refs/heads/main", "@refs/heads/dev") },
    { workflowRef: "example/package/other.yml@refs/heads/main" }, { baseSha: "bad" }]) {
    await assert.rejects(restartPreparation({ ...options(), ...patch }, fixture().api), /Unexpected prepare restart identity/);
  }
  for (const main of [null, {}, { object: { sha: "bad" } }]) {
    await assert.rejects(restartPreparation(options(), async () => main), /Unreadable current main/);
  }
  for (const result of [
    { total_count: -1, workflow_runs: [] }, { total_count: 0, workflow_runs: {} },
    { total_count: 101, workflow_runs: Array(101).fill({}) },
    { total_count: 1, workflow_runs: [null] }, { total_count: 1, workflow_runs: [{ id: 0, actor: { login: "owner" } }] },
    { total_count: 1, workflow_runs: [{ id: 1, actor: { login: 3 } }] },
    { total_count: 1, workflow_runs: [{ id: 1, actor: { login: "" } }] },
    { total_count: 0, workflow_runs: [{ id: 1, actor: { login: "owner" } }] },
  ]) {
    const { api } = fixture();
    await assert.rejects(restartPreparation(options(), async (path, ...args) => path.includes("/runs?") ? result : api(path, ...args)), /history/);
  }
  for (const releases of [[null], [{ draft: false, published_at: 42 }], [{ draft: false, published_at: "bad" }]]) {
    const { api } = fixture();
    await assert.rejects(restartPreparation(options(), async (path, ...args) => path.includes("/releases?") ? releases : api(path, ...args)), /publication dates/);
  }
  const { api } = fixture();
  await assert.rejects(restartPreparation(options(), async (path, ...args) => path.includes("/releases?")
    ? Array.from({ length: 100 }, () => ({ draft: true, published_at: null })) : api(path, ...args)), /Publication evidence exceeds/);
  await assert.rejects(restartPreparation(options(), async () => { throw "non-Error failure"; }), /non-Error failure/);
});
