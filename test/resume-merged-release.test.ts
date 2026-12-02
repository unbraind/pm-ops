/** Exercise the exact-ref handoff without remote writes. */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { publicationYaml, resumeMergedRelease } from "../scripts/resume-merged-release.ts";
import { replaceFixtureOnce, withCallerInput } from "./fixture-contracts.ts";
import type { ReleaseApi } from "../scripts/release-continuation.ts";

const repo = "unbraind/pm-ops", workflow = ".github/workflows/release.yml", commit = "1".repeat(40), main = "2".repeat(40);
const tag = "v2026.11.06";
const annotation = "3".repeat(40), nestedAnnotation = "4".repeat(40);
const reference = { ref: "refs/tags/" + tag, object: { type: "commit", sha: commit } };
const callerSource = readFileSync(new URL("../templates/release-caller.yml", import.meta.url), "utf8");
const run = { status: "completed", conclusion: "failure", head_sha: commit, head_branch: tag };

/** Return independent REST evidence while recording each dispatch. */
function fixture() {
  const state = { history: { total_count: 0, workflow_runs: [] } as unknown, ref: reference as unknown, blob: { sha: main } as unknown, loseTag: false, failRead: false, contents: { content: Buffer.from(callerSource).toString("base64"), encoding: "base64" } as unknown };
  const calls: string[] = [];
  const tagObjects = new Map<string, unknown>();
  const api: ReleaseApi = async (path, method = "GET", body) => {
    calls.push(path);
    assert.doesNotMatch(path, /\/rulesets|\/protection$/);
    if (path.includes("/contents/")) {
      if (path.endsWith("?ref=" + main)) return { sha: main };
      return state.blob === null ? null : { ...(state.blob as object), ...(state.contents as object) };
    }
    if (path.includes("/git/ref/tags/")) {
      if (state.ref && state.failRead) throw new Error("Tag read unavailable");
      return state.ref;
    }
    if (path.includes("/git/tags/")) return tagObjects.get(path.split("/").at(-1) ?? "") ?? null;
    if (path.endsWith("/git/refs") && method === "POST") {
      assert.deepEqual(body, { ref: reference.ref, sha: commit });
      if (!state.loseTag) state.ref = reference;
      return {};
    }
    if (path.includes("/runs?")) return state.history;
    assert.equal(method, "POST"); assert.ok(path.endsWith("/actions/workflows/release.yml/dispatches"));
    assert.deepEqual(body, { ref: reference.ref, inputs: { "publication-commit": commit } }); return {};
  };
  return { state, calls, api, tagObjects, resume: () => resumeMergedRelease(repo, workflow, commit, main, tag, api) };
}

test("exact-commit dispatch reuses an active run and retries a failed run with the same ref", async () => {
  const f = fixture();
  for (const status of ["queued", "in_progress", "waiting", "pending", "requested"]) {
    f.state.history = { total_count: 2, workflow_runs: [{ ...run, status, conclusion: null }] };
    assert.match(await f.resume(), /pending/);
  }
  assert.ok(!f.calls.some(path => path.endsWith("/dispatches")));
  f.state.ref = null;
  await assert.rejects(f.resume(), /tag disappeared.*dispatch was active/);
  Object.assign(f.state, { ref: reference, history: { total_count: 1, workflow_runs: [run] } });
  // The failed dispatch is eligible to retry at its original tag.
  assert.match(await f.resume(), /Requested/);
  assert.ok(f.calls.includes("repos/" + repo + "/contents/.github/workflows/daily-release.yml?ref=" + main));
});

test("unpublishable dispatch fails with a remedy and preserves the original ref", async () => {
  const f = fixture();
  for (const [repository, file, sha, trigger] of [["bad", workflow, commit, main], [repo, "../x", commit, main], [repo, workflow, "x", main], [repo, workflow, commit, "bad"]]) {
    await assert.rejects(resumeMergedRelease(repository, file, sha, trigger, tag, f.api), /Invalid/);
  }
  for (const blob of [null, { sha: "invalid" }, { sha: commit }]) {
    f.state.blob = blob; await assert.rejects(f.resume(), /workflow changed.*reconcile the retained receipt/);
  }
  f.state.blob = { sha: main };
  f.state.loseTag = true;
  for (const ref of [null, {}, { ...reference, object: null }, { ...reference, object: { type: "commit", sha: main } }]) {
    f.state.ref = ref; await assert.rejects(f.resume(), /ref disagrees.*Inspect/);
  }
  f.state.ref = { ...reference, object: { type: "tag", sha: annotation } };
  for (const tagObject of [null, {}, { object: { type: "tag", sha: annotation } }, { object: { type: "tree", sha: commit } }]) {
    f.tagObjects.set(annotation, tagObject);
    await assert.rejects(f.resume(), /Unreadable release tag target/);
  }
  f.tagObjects.set(annotation, { object: { type: "commit", sha: main } });
  await assert.rejects(f.resume(), /ref disagrees.*Inspect/);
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

test("an annotated release tag that resolves to the protected merge dispatches like a lightweight tag", async () => {
  const f = fixture();
  f.state.ref = { ...reference, object: { type: "tag", sha: annotation } };
  f.tagObjects.set(annotation, { object: { type: "tag", sha: nestedAnnotation } });
  f.tagObjects.set(nestedAnnotation, { object: { type: "commit", sha: commit } });
  assert.match(await f.resume(), /Requested/);
  assert.ok(f.calls.some(path => path.endsWith("/dispatches")));
  assert.ok(!f.calls.some(path => path.endsWith("/git/refs")));
});

test("a dispatch cannot race a tag move or deletion before read-back", async () => {
  for (const changed of [null, {}, { ...reference, ref: "refs/heads/" + tag }, { ...reference, object: { type: "commit", sha: main } }]) {
    const f = fixture();
    let reads = 0;
    const race: ReleaseApi = (path, method, body) => path.includes("/git/ref/tags/") && ++reads === 2
      ? Promise.resolve(changed) : f.api(path, method, body);
    await assert.rejects(resumeMergedRelease(repo, workflow, commit, main, tag, race), /ref disagrees/);
    assert.ok(!f.calls.some(path => path.endsWith("/dispatches")));
  }
});

test("fetch-and-merge cannot substitute a branch for the release tag; retries reuse the first creation", async () => {
  const f = fixture();
  f.state.ref = null;
  f.state.failRead = true;
  await assert.rejects(f.resume(), /Tag read unavailable/);
  assert.deepEqual(f.state.ref, reference);
  assert.ok(!f.calls.some(path => path.endsWith("/dispatches")));
  f.state.failRead = false;
  assert.match(await f.resume(), /Requested/);
  assert.equal(f.calls.filter(path => path.endsWith("/git/refs")).length, 1);
  const fresh = fixture(); fresh.state.ref = null;
  assert.match(await fresh.resume(), /Requested/);
  assert.equal(fresh.calls.filter(path => path.endsWith("/git/refs")).length, 1);
  for (const invalid of ["main", "refs/heads/main", "../v2026.11.06", "v2026.11.6"]) {
    await assert.rejects(resumeMergedRelease(repo, workflow, commit, main, invalid, f.api), /Invalid publication tag/);
  }
  assert.ok(!f.calls.some(path => path.includes("/git/ref/heads/") || path.endsWith("/protection")));
});


test("an incompatible caller leaves the merged receipt untagged and eligible for retirement", async () => {
  const cases: unknown[] = [
    null, { encoding: "base64" },
    ...["on: ]", "on: {}\non: {}", "on: {}", "null", callerSource.split("\njobs:")[0],
      callerSource.replace("publication-commit:", "unknown-input:"),
      callerSource.replace("type: string", "type: boolean"),
      withCallerInput(callerSource, "release-enabled", "${{ github.ref == 'refs/heads/main' }}"),
      callerSource + "  extra-job: {}\n",
      callerSource.replace("  release:", "  release:\n    if: github.ref == 'refs/heads/main'"),
      callerSource.split("\njobs:")[0] + "\njobs: { release: null }",
      replaceFixtureOnce(callerSource, "        required: false", "        required: false\n      more-proof: null"),
      callerSource.replace('        required: false', '        required: false\n      more-proof:\n        type: string\n        required: true'),
    ].map(content => ({ encoding: "base64", content: Buffer.from(content).toString("base64") })),
  ];
  for (const contents of cases) {
    const f = fixture();
    f.state.ref = null;
    f.state.contents = contents;
    await assert.rejects(f.resume(), /Retire untouched intent on main, adopt the caller template and prepare again/);
    assert.equal(f.state.ref, null);
    assert.ok(!f.calls.some(path => path.endsWith("/git/refs") || path.endsWith("/dispatches")));
  }
  const f = fixture();
  f.state.contents = {
    encoding: "base64",
    content: Buffer.from(replaceFixtureOnce(callerSource, "        required: false",
      "        required: false\n      more-proof:\n        type: string\n        required: true\n        default: verified")).toString("base64"),
  };
  assert.match(await f.resume(), /Requested/);
});

test("main-only ref property gates are rejected before creating a release tag", async () => {
  for (const enabled of [
    "${{ github.ref_name == 'main' }}",
    "${{ github['ref'] == 'refs/heads/main' }}",
    "${{ GitHub [ 'REF_NAME' ] == 'main' }}",
    "${{ github.repository == 'unbraind/pm-ops' && github.ref_type == 'branch' }}",
  ]) {
    const f = fixture();
    f.state.ref = null;
    f.state.contents = {
      encoding: "base64",
      content: Buffer.from(withCallerInput(callerSource, "release-enabled", enabled)).toString("base64"),
    };
    await assert.rejects(f.resume(), /Retire untouched intent.*admit the documented release tag guard/, enabled);
    assert.equal(f.state.ref, null);
    assert.ok(!f.calls.some(path => path.endsWith("/git/refs") || path.endsWith("/dispatches")));
  }
});

test("cold publication caller parsing uses the trusted private runtime", () => {
  const root = mkdtempSync(join(tmpdir(), "publication-parser-"));
  const packagePath = fileURLToPath(new URL("../node_modules/yaml", import.meta.url));
  try {
    const locked = JSON.parse(readFileSync(new URL("../.github/release-runtime/package-lock.json", import.meta.url), "utf8")) as {
      packages: Record<string, { version?: string; dependencies?: Record<string, string> }>;
    };
    assert.equal(locked.packages[""].dependencies?.yaml, "2.9.1");
    assert.equal(locked.packages["node_modules/yaml"]?.version, "2.9.1");
    let calls = 0;
    const parser = publicationYaml(root, checkout => {
      assert.equal(checkout, root);
      calls++;
      const modules = join(checkout, ".github/release-runtime/node_modules");
      mkdirSync(modules, { recursive: true });
      symlinkSync(packagePath, join(modules, "yaml"), "junction");
    });
    assert.equal(calls, 1);
    assert.equal(parser.parseDocument(callerSource).errors.length, 0);
  } finally { rmSync(root, { force: true, recursive: true }); }
});
