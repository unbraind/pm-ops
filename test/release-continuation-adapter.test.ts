/** Execute the workflow adapter against synthetic, authoritative REST and registry boundaries. */
import { scratchRemovalOptions } from "./support/scratch.ts";
import "./provenance-trust-fixture.ts";
import assert from "node:assert/strict";
import { after, mock, test } from "node:test";
import fs, { appendFileSync, chmodSync, copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { execFileSync, spawnSync } from "../subprocess.ts";
import { gitFixtureEnv, isolateFixtureGitEnv } from "./git-fixture.ts";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { parse } from "yaml";
import { resolveReleaseContext } from "pm-changelog";
import { assertNoNpmInstalls } from "./npm-bootstrap-contract.ts";
import { candidateFixture, evidenceFixture, orphanedBranchReplays } from "./release-continuation-fixture.ts";
import { npmCli } from "../scripts/release-runtime.ts";
import { publicationSettleMs, releaseConfigDigest, releaseDigest } from "../release-continuation.ts";
import { decideDailyRelease } from "../daily-release.ts";
import { assertReleaseHookHeadingDate, rewriteReleaseHookDates } from "../release-changelog-options.ts";
import { candidateBody, readPauses, publishingSignerWorkflow, releaseWaitReason, retiredCandidateBody, discoverCandidatePrs, parseCandidateReceipt, inspectCandidate as inspectProductionCandidate, closeSuperseded, requiredProtection, approveRequiredWorkflowRuns, decideReceiptTransition, type ReceiptTransitionFacts, githubApi, registryJson, runReleaseContinuation as runProductionContinuation, normalizeWorkflowPath, type ReleaseApi, type CandidateReceipt } from "../scripts/release-continuation.ts";

// The replays below fail reads on purpose. They need the repetition, not the pauses.
readPauses.fill(0);

/** Isolate the cryptographic network boundary in transport fixtures; real signed bundles have separate tests. */
async function syntheticSignature(): Promise<void> {}

/** Exercise the production adapter with native HTTP data and an explicit signature boundary. */
function inspectCandidate(...args: Parameters<typeof inspectProductionCandidate>) {
  args[5] ??= syntheticSignature;
  return inspectProductionCandidate(...args);
}

/** Exercise the production entry point without treating unsigned transport fixtures as real signatures. */
function runReleaseContinuation(mode: string | undefined) { return runProductionContinuation(mode, syntheticSignature); }

const previousProject = process.env.NPM_PROJECT_DIR;
process.env.NPM_PROJECT_DIR = ".";
after(() => { if (previousProject === undefined) delete process.env.NPM_PROJECT_DIR; else process.env.NPM_PROJECT_DIR = previousProject; });

/** Stateful remote fixture: no release workflow or registry write escapes this object. */
function remoteFixture() {
  const c = candidateFixture(), e = evidenceFixture(), receipt = { candidate: c, artifactId: 20 };
  const pr = { pull_request: {}, auto_merge: null as { merge_method?: string } | null, number: 42, body: candidateBody(receipt), state: "closed", mergeable_state: "blocked", merged: true, merged_at: "2026-11-06T04:00:00Z" as string | null, merge_commit_sha: e.pr.mergedSha,
    user: { login: "github-actions[bot]" }, head: { ref: e.pr.branch, sha: c.headSha, repo: { full_name: c.repository } }, base: { ref: "main", repo: { full_name: c.repository } } };
  const run = { created_at: "2026-11-06T03:00:00Z", repository: { full_name: c.repository }, head_branch: "main", head_sha: c.baseSha, path: c.workflow, event: "schedule", conclusion: "success", run_attempt: 1, referenced_workflows: [{ path: "unbraind/pm-ops/.github/workflows/daily-release.yml@main", sha: c.toolsSha! }] };
  const publicationRun = { ...run, head_sha: e.pr.mergedSha, referenced_workflows: [{ path: "unbraind/pm-ops/.github/workflows/daily-release.yml@refs/heads/main", sha: "8".repeat(40) }] };
  const artifact = { expired: false, workflow_run: { id: c.runId }, name: `verified-daily-release-${c.headSha}` };
  const calls: { path: string; method: string; body?: unknown }[] = [];
  const state = { tag: null as string | null, release: false, registry: false, registryUnavailable: false, occupied: false, coordinatePublishedAt: "2026-10-12T12:00:00Z", checks: ["SUCCESS"], comments: [] as { user: { login: string } | null; body: string; created_at?: string }[], publishedAt: "", npmPublishedAt: "2026-11-05T12:00:00Z", main: e.mainSha, tree: c.tree, parents: [c.baseSha], pkgVersion: c.version, pkgName: c.packageName, branchTarget: undefined as string | undefined, squashTimestamp: "2026-11-06T04:00:00Z" };
  const api: ReleaseApi = async (path, method = "GET", body) => {
    calls.push({ path, method, body });
    if (method !== "GET") return {};
    if (path === `repos/${c.repository}`) return { default_branch: "main" };
    if (path.includes("/issues?")) return [{ ...pr, pull_request: { merged_at: pr.merged_at } }];
    if (path.includes("/pulls?")) {
      const summary: Partial<typeof pr> = { ...pr };
      delete summary.merged;
      return [summary];
    }
    if (path.endsWith("/pulls/42")) return pr;
    if (path.endsWith("/pulls/43")) return { ...pr, number: 43 };
    if (path.includes("/jobs?")) return { total_count: 1, jobs: [{ name: "release / prepare", status: "completed", conclusion: "success", run_id: c.runId, head_sha: c.baseSha }] };
    if (path.includes("/actions/runs?")) return { workflow_runs: [] };
    if (path.includes("/check-runs?")) return { check_runs: [] };
    if (path.includes("/statuses?")) return [];
    if (path.endsWith("/actions/runs/30/attempts/1")) return publicationRun;
    if (path.includes("/actions/runs/")) return run;
    if (path.includes("/actions/artifacts/")) return artifact;
    if (path.includes("/contents/.github/workflows/")) return { sha: "d".repeat(40), encoding: "base64",
      content: readFileSync(new URL("../templates/release-caller.yml", import.meta.url)).toString("base64") };
    if (path.includes("/git/ref/heads/")) return { object: { sha: state.main } };
    if (path.includes("/compare/")) return { status: "ahead", merge_base_commit: { sha: pr.merge_commit_sha } };
    if (path.includes("/git/commits/")) return { tree: { sha: state.tree }, parents: state.parents.map(sha => ({ sha })), committer: { date: state.squashTimestamp },
      verification: { verified: true, payload: `committer Fixture <fixture@example.invalid> ${Date.parse(state.squashTimestamp) / 1000} +0000\n\nSquash` } };
    if (path.startsWith("repos/unbraind/pm-ops/contents/package.json?") && path !== `repos/${c.repository}/contents/package.json?ref=${pr.merge_commit_sha}`) return { content: Buffer.from(JSON.stringify({ name: "pm-ops", version: c.opsVersion })).toString("base64") };
    if (path.includes("/contents/package.json?")) return { content: Buffer.from(JSON.stringify({ name: state.pkgName, version: state.pkgVersion })).toString("base64") };
    if (path.includes("/contents/Cargo.toml?")) return { content: Buffer.from('[package]\nversion = "' + state.pkgVersion + '"\n').toString("base64") };
    if (path.includes("/git/ref/tags/")) return state.tag ? { object: { type: "commit", sha: state.tag } } : null;
    if (path.includes("/releases/tags/")) return state.release ? { tag_name: c.tag, draft: false } : null;
    if (path.includes("/comments?")) return state.comments;
    if (path.includes("/releases?")) return state.publishedAt ? [{ published_at: state.publishedAt }] : [];
    throw new Error(`Unexpected synthetic read: ${path}`);
  };
  const registry = async (path: string): Promise<unknown> => {
    if (state.registryUnavailable) throw new Error("Synthetic registry outage");
    if (path === c.packageName) return { time: { "2026.11.5": state.npmPublishedAt, ...(state.occupied ? { [c.version]: state.coordinatePublishedAt } : {}) } };
    if (path === `${c.packageName}/${c.version}` && state.occupied) return { dist: { integrity: "sha512-other" } };
    if (path === `${c.packageName}/${c.version}`) return state.registry ? { dist: { integrity: c.packageIntegrity, attestations: { url: "https://registry.npmjs.org/-/fixture-proof" } } } : null;
    const payload = Buffer.from(JSON.stringify({ subject: [{ digest: { sha512: Buffer.from(c.packageIntegrity.slice(7), "base64").toString("hex") } }], predicate: { buildDefinition: { externalParameters: { workflow: { repository: "https://github.com/" + c.repository, path: c.workflow, ref: (publicationRun.head_branch === c.tag ? "refs/tags/" : "refs/heads/") + publicationRun.head_branch } }, resolvedDependencies: [{ digest: { gitCommit: e.pr.mergedSha } }] }, runDetails: { metadata: { invocationId: `https://github.com/${c.repository}/actions/runs/30/attempts/1` } } } })).toString("base64");
    return { attestations: [{ predicateType: "https://slsa.dev/provenance/v1", bundle: { dsseEnvelope: { payload } } }] };
  };
  const options = { publishingWorkflowRef: "unbraind/pm-ops/.github/workflows/daily-release.yml@refs/heads/main", repository: c.repository, triggerSha: e.triggerSha, workflow: c.workflow, configDigest: c.configDigest, timezone: "Europe/Vienna", now: "2026-11-06T05:00:00Z" };
  return { c, e, receipt, pr, run, publicationRun, artifact, calls, state, api, options, registry, inspect: () => inspectCandidate(receipt, options, api, registry, () => ({ states: state.checks, review: "APPROVED" })) };
}

/** Job response variants retain native adapter and exact-head protection checks. */
function inspectJobProof(f: ReturnType<typeof remoteFixture>, response: { total_count: number; jobs: unknown } | ((path: string) => { total_count: number; jobs: unknown })) {
  const api: ReleaseApi = async (path, method, body) => path.includes("/jobs?") ? typeof response === "function" ? response(path) : response : f.api(path, method, body);
  return inspectCandidate(f.receipt, f.options, api, f.registry, () => ({ states: f.state.checks, review: "APPROVED" }));
}

/** Execute the production entry point with isolated artifacts, native transport fixtures and no real credentials. */
async function withAdapter(callback: (f: ReturnType<typeof remoteFixture> & { root: string; handoff: string; refresh: () => void; control: { ignorePersistence: boolean; ignoreComment: boolean; write404: boolean; writes: number; failWriteAt: number; ignoreMerge: boolean; ignoreDisable: boolean } }) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "release-adapter-")), handoff = join(root, "release-artifact"); mkdirSync(handoff);
  const f = remoteFixture(), originalFetch = globalThis.fetch;
  const values: Record<string, string> = { GITHUB_REPOSITORY: f.c.repository, GH_TOKEN: "synthetic-token", RELEASE_CONFIG: "{}", CALLER_WORKFLOW: `${f.c.repository}/${f.c.workflow}@refs/heads/main`,
    RUNNER_TEMP: root, GITHUB_WORKSPACE: root, GITHUB_OUTPUT: join(root, "output"), GITHUB_STEP_SUMMARY: join(root, "summary"), NPM_PROJECT_DIR: ".", TRIGGER_SHA: f.e.triggerSha, RELEASE_TIMEZONE: "Europe/Vienna", RELEASE_PR_NUMBER: "42", RELEASE_BRANCH: f.pr.head.ref,
    REMOTE_BRANCH_SHA: f.c.headSha, ARTIFACT_ID: "20", PREPARE_ATTEMPT: "1", RELEASE_BASE_SHA: f.c.baseSha, VERIFIED_COMMIT: f.c.headSha, VERIFIED_TREE: f.c.tree, NPM_VERSION: f.c.version, RELEASE_TAG: f.c.tag,
    PREPARED_NPM_LIFECYCLE: "unknown", PACKAGE_NAME: f.c.packageName, CLI_VERSION: f.c.cliVersion, PM_OPS_VERSION: f.c.opsVersion, WORKFLOW_TOOLS_SHA: f.c.toolsSha!, GITHUB_ENV: join(root, "env"), PUBLISHING_WORKFLOW_REF: f.options.publishingWorkflowRef, GITHUB_RUN_ID: "10", GITHUB_RUN_ATTEMPT: "1", NPM_PUBLISH: "true", IS_RUST: "false", RELEASE_FIXTURE: root,
    PATH: `${root}:${process.env.PATH}` };
  const saved = new Map([...Object.keys(values), "CANDIDATE_RECEIPT", "SUPERSEDED_PR_NUMBERS", "SUPERSEDED_PR_HEADS", "POST_RELEASE_SCRIPT", "NPM_PROJECT_PATH",
    "PREPARED_NPM_LIFECYCLE_CONFIGURED", "PREPARED_NPM_LIFECYCLE_EVIDENCE", "RETIRE_UNPUBLISHED", "RETIRED_TAG", "REMOVED_TAG", "REMOVED_TAG_SHA", "RELEASE_COMMIT", "GITHUB_REF", "CALLER_PATH", "MERGED_SHA", "PUBLICATION_COMMIT", "RELEASE_EXPECTED_HEADING_DAY"].map(key => [key, process.env[key]]));
  delete process.env.PREPARED_NPM_LIFECYCLE_CONFIGURED;
  delete process.env.PREPARED_NPM_LIFECYCLE_EVIDENCE;
  Object.assign(process.env, values);
  process.env.GITHUB_REF = "refs/heads/main";
  const refresh = () => {
    f.c.configDigest = releaseConfigDigest({}); f.c.packageSha256 = releaseDigest("verified bytes"); f.c.notesSha256 = releaseDigest("verified notes");
    f.c.packageIntegrity = `sha512-${createHash("sha512").update("verified bytes").digest("base64")}`;
    f.pr.body = candidateBody(f.receipt); process.env.CANDIDATE_RECEIPT = JSON.stringify(f.receipt);
    writeFileSync(join(handoff, "candidate.json"), JSON.stringify(f.c)); writeFileSync(join(handoff, "package.tgz"), "verified bytes"); writeFileSync(join(handoff, "RELEASE_NOTES.md"), "verified notes");
    writeFileSync(join(root, "output"), "");
    writeFileSync(join(root, "branch-policy.json"), JSON.stringify({ name: "main", protected: true, protection: { enabled: true, required_status_checks: { enforcement_level: "everyone", contexts: ["CI"], checks: [{ context: "CI", app_id: null }] } } }));
    writeFileSync(join(root, "protection.json"), JSON.stringify({ data: { repository: { pullRequest: { headRefOid: f.c.headSha, baseRefName: "main", reviewDecision: "APPROVED",
      baseRef: { branchProtectionRule: { requiresApprovingReviews: true, requiredStatusChecks: [{ context: "CI", app: null }] } },
      commits: { nodes: [{ commit: { oid: f.c.headSha, statusCheckRollup: { contexts: { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [{ __typename: "CheckRun", name: "CI", status: "COMPLETED", conclusion: "SUCCESS", isRequired: true }] } } } }] },
    } } } }));
  };
  refresh();
  const control = { ignorePersistence: false, ignoreComment: false, write404: false, writes: 0, failWriteAt: 0, ignoreMerge: false, ignoreDisable: false };
  // Release jobs export NPM_PROJECT_PATH through GITHUB_ENV; a fixture that inherits it covers different branches
  // there than in PR CI (2026-11-10: the default-cwd branch went uncovered only in the daily release's coverage gate).
  delete process.env.POST_RELEASE_SCRIPT; delete process.env.NPM_PROJECT_PATH;
  writeFileSync(join(root, "npm"), '#!/bin/sh\necho "$*" >> "$RELEASE_FIXTURE/hooks"\n'); chmodSync(join(root, "npm"), 0o755);
  writeFileSync(join(root, "gh"), '#!/bin/sh\ncase "$1 $2" in\n"api graphql") cat "$RELEASE_FIXTURE/protection.json" ;;\napi\\ repos/*/rules/branches/main) printf "[]" ;;\napi\\ repos/*/branches/main) cat "$RELEASE_FIXTURE/branch-policy.json" ;;\n"pr merge") echo merge >> "$RELEASE_FIXTURE/merges"; echo "$*" >> "$RELEASE_FIXTURE/merge-args"; echo merge >> "$RELEASE_FIXTURE/transitions" ;;\n*) exit 9 ;;\nesac\n'); chmodSync(join(root, "gh"), 0o755);
  let lastMergeArgs = "";
  globalThis.fetch = async (input, init) => {
    const mergeArgs = join(root, "merge-args");
    if (existsSync(mergeArgs)) {
      const args = readFileSync(mergeArgs, "utf8").trimEnd();
      if (args !== lastMergeArgs) {
        lastMergeArgs = args;
        const last = args.split("\n").at(-1)!.split(" ");
        const repoIndex = last.indexOf("--repo");
        if (last[2] === String(f.pr.number) && repoIndex >= 0 && last[repoIndex + 1] === f.c.repository) {
          if (last.includes("--disable-auto") && !control.ignoreDisable) f.pr.auto_merge = null;
          const headIndex = last.indexOf("--match-head-commit");
          if (last.includes("--auto") && last.includes("--squash") && headIndex >= 0
            && last[headIndex + 1] === f.pr.head.sha && !control.ignoreMerge) f.pr.auto_merge = { merge_method: "squash" };
        }
      }
    }
    const url = String(input);
    let data: unknown;
    if (url.startsWith("https://api.github.com/")) {
      const path = url.slice("https://api.github.com/".length), body = init?.body ? JSON.parse(String(init.body)) as { body?: string; state?: string } : undefined;
      if (path === "graphql") return liveMergeGraphQL(f, body as unknown as { query: string; variables: Record<string, unknown> });
      if (init?.method !== "GET") {
        control.writes++;
        if (control.write404 || control.writes === control.failWriteAt) return new Response("{}", { status: 404 });
      }
      data = await f.api(path, init?.method, body);
      if (init?.method === "POST" && path.endsWith("/comments") && body?.body && !control.ignoreComment) f.state.comments.push({ user: { login: "github-actions[bot]" }, body: body.body, created_at: new Date().toISOString() });
      if (init?.method === "PATCH" && body?.body !== undefined && !control.ignorePersistence) Object.assign(f.pr, { body: body.body || null });
      if (init?.method === "PATCH" && body?.state && !control.ignorePersistence) Object.assign(f.pr, { state: body.state });
    } else if (url.startsWith("https://registry.npmjs.org/")) data = await f.registry(url.slice("https://registry.npmjs.org/".length));
    else throw new Error("Unexpected fixture host");
    return new Response(JSON.stringify(data), { status: data === null ? 404 : 200 });
  };
  try { await callback({ ...f, root, handoff, refresh, control }); }
  finally { Object.assign(globalThis, { fetch: originalFetch }); for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } rmSync(root, scratchRemovalOptions); }
}

test("the merge fixture changes only the named repository and PR at the requested squash head", async () => {
  await withAdapter(async f => {
    const squash = "--auto --squash --match-head-commit ";
    const wrongHead = "3".repeat(40);
    for (const [number, repository, args, expected] of [
      [43, f.c.repository, squash + f.pr.head.sha, null],
      [42, f.c.repository, squash + wrongHead, null],
      [42, f.c.repository, "--auto --squash --match-head-commit", null],
      [42, "foreign/package", squash + f.pr.head.sha, null],
      [42, "", squash + f.pr.head.sha, null],
      [42, f.c.repository, squash + f.pr.head.sha, "squash"],
      [43, f.c.repository, "--disable-auto", "squash"],
      [42, "foreign/package", "--disable-auto", "squash"],
      [42, f.c.repository, "--disable-auto", null],
    ] as const) {
      const flags = repository ? "--repo " + repository + " " : "";
      appendFileSync(join(f.root, "merge-args"), `pr merge ${number} ${flags}${args}\n`);
      await githubApi(`repos/${f.c.repository}/pulls/${f.pr.number}`);
      assert.equal(f.pr.auto_merge?.merge_method ?? null, expected, `PR ${number} ${repository} ${args}`);
    }
  });
});

test("release PR command coordinates refuse untrusted non-decimal numbers before invoking gh", async () => {
  await withAdapter(async f => {
    for (const raw of ["42e0", 0, "0", "9007199254740993", null, { number: 42 }]) {
      const run = () => assert.fail("Unvalidated PR coordinate reached the GitHub CLI");
      assert.throws(() => requiredProtection(raw as number, f.c.headSha, run), /Invalid candidate PR number/);
    }
    process.env.RELEASE_PR_NUMBER = "42e0";
    for (const mode of ["resume-refresh", "request"]) await assert.rejects(runReleaseContinuation(mode), /Invalid candidate PR number/);
    assert.equal(f.calls.length, 0);
    assert.equal(existsSync(join(f.root, "merge-args")), false);
  });
});

/** Serve the PR, journal page and current base from one fixture response. */
function liveMergeGraphQL(f: ReturnType<typeof remoteFixture>, { query, variables }: { query: string; variables: Record<string, unknown> }): Response {
  const { pr, state } = f;
  assert.match(query, /liveBase:ref\(qualifiedName:\$baseRef\)\{target\{oid\}\}/);
  assert.match(query, /comments\(last:50,before:\$before0\)/);
  assert.match(query, /autoMergeRequest\{mergeMethod\}/);
  assert.equal(variables.baseRef, "refs/heads/main");
  const pages = Object.fromEntries(Object.keys(variables).filter(key => key.startsWith("number")).map(key => {
    const index = key.slice(6), before = variables["before" + index];
    assert.equal(variables[key], pr.number);
    const end = before === null ? state.comments.length : Number(before);
    const start = Math.max(end - 50, 0);
    return ["pr" + index, { number: pr.number, body: pr.body, state: pr.state.toUpperCase(), merged: pr.merged,
      author: { login: "github-actions", __typename: pr.user.login === "github-actions[bot]" ? "Bot" : "User" },
      mergeCommit: pr.merged ? { oid: pr.merge_commit_sha } : null,
      headRefName: pr.head.ref, headRefOid: pr.head.sha, headRepository: { nameWithOwner: pr.head.repo.full_name },
      headRef: { target: { __typename: "Commit", oid: state.branchTarget ?? pr.head.sha } },
      baseRefName: pr.base.ref, baseRepository: { nameWithOwner: pr.base.repo.full_name },
      autoMergeRequest: pr.auto_merge && { mergeMethod: pr.auto_merge.merge_method?.toUpperCase() },
      comments: { pageInfo: { hasPreviousPage: start > 0, startCursor: String(start) },
        nodes: state.comments.slice(start, end).map(comment => ({ body: comment.body, createdAt: comment.created_at,
          author: { login: "github-actions", __typename: comment.user?.login === "github-actions[bot]" ? "Bot" : "User" } })) },
    }];
  }));
  return new Response(JSON.stringify({ data: { repository: { liveBase: { target: { oid: state.main } }, ...pages } } }));
}

/** Assert that a refusal retained the exact durable receipt without a remote mutation. */
function assertIntentRetained(f: ReturnType<typeof remoteFixture>): void {
  assert.deepEqual(parseCandidateReceipt(f.pr.body), f.receipt);
  assert.equal(f.calls.filter(call => call.method !== "GET").length, 0);
}

/** Run a probe and read the adapter's workflow output. */
async function probeOutput(f: { root: string }): Promise<string> {
  writeFileSync(join(f.root, "output"), "");
  await runReleaseContinuation("probe");
  return readFileSync(join(f.root, "output"), "utf8");
}

/** Confirm that a retired receipt stays inactive and permits leased branch reuse. */
async function assertRetiredBranchReusable(f: { root: string }): Promise<void> {
  writeFileSync(join(f.root, "output"), "");
  assert.equal(await probeOutput(f), "pending=false\n");
  await runReleaseContinuation("retired-branch");
}

/** Prepare each real handoff format, including Rust's absent tarball and canonical empty digest. */
function setHandoffPackageMode(f: ReturnType<typeof remoteFixture> & { handoff: string }, kind: "npm" | "github-typescript" | "rust"): void {
  f.c.npmPublish = kind === "npm"; process.env.IS_RUST = String(kind === "rust");
  if (kind === "rust") {
    f.c.packageSha256 = releaseDigest("");
    f.c.packageIntegrity = `sha512-${createHash("sha512").update("").digest("base64")}`;
    rmSync(join(f.handoff, "package.tgz"));
  }
}

test("merged package version lookup must not substitute receipt data for a missing live file", async () => {
  const f = remoteFixture();
  const api: ReleaseApi = async (path, method, body) => path.includes(`/contents/package.json?ref=${f.pr.merge_commit_sha}`) ? null : f.api(path, method, body);
  await assert.rejects(inspectCandidate(f.receipt, f.options, api, f.registry, () => ({ states: f.state.checks, review: "APPROVED" })), /version proof is unreadable/);
  assertIntentRetained(f);
});

test("bot receipt discovery narrows history, exhausts pages and hydrates only candidate PRs", async () => {
  const f = remoteFixture();
  const api: ReleaseApi = async (path, method, body) => {
    assert.ok(!path.includes("/pulls?"), "unrelated full PR history must never be requested");
    if (path.includes("/issues?")) {
      assert.match(path, /state=all&creator=github-actions%5Bbot%5D/);
      assert.match(path, /sort=created&direction=asc/, "ordinary updates must not reorder discovery pages");
      f.calls.push({ path, method: "GET" });
      return path.endsWith("page=1") ? Array.from({ length: 100 }, (_, number) => ({ number, body: "unrelated bot issue", pull_request: {} }))
        : [f.pr, { number: 99, body: f.pr.body }];
    }
    return f.api(path, method, body);
  };
  assert.deepEqual(await discoverCandidatePrs(f.c.repository, "main", api), [f.pr]);
  assert.equal(f.calls.filter(call => call.path.includes("/issues?")).length, 2);
  assert.equal(f.calls.filter(call => call.path.includes("/pulls/")).length, 1);
});

test("active discovery skips a manually closed candidate below the archive batch threshold", async () => {
  const f = remoteFixture();
  const closed = { ...f.pr, number: 41, merged: false, merged_at: null };
  const reopened = { ...f.pr, number: 43, state: "open", merged: false, merged_at: null };
  const candidates = [closed, f.pr, reopened];
  const api: ReleaseApi = async path => {
    if (path.includes("/issues?")) {
      return candidates.map(pr => ({ ...pr, state: "closed", pull_request: { merged_at: f.pr.merged_at } }));
    }
    assert.match(path, /\/pulls\/4[1-3]$/);
    return candidates.find(pr => path.endsWith("/" + pr.number));
  };
  assert.deepEqual(await discoverCandidatePrs(f.c.repository, "main", api, "active", f.c.workflow), [f.pr, reopened]);
  assert.deepEqual(await discoverCandidatePrs(f.c.repository, "main", api, "operator", f.c.workflow), candidates);
});

test("the adapter fixture clears an inherited NPM_PROJECT_PATH and restores it afterwards", async () => {
  // Daily release jobs export NPM_PROJECT_PATH through GITHUB_ENV before release:check runs these tests.
  const previous = process.env.NPM_PROJECT_PATH; process.env.NPM_PROJECT_PATH = "/inherited/release-job/project";
  try {
    let seen: string | undefined = "not called";
    await withAdapter(async () => { seen = process.env.NPM_PROJECT_PATH; });
    assert.equal(seen, undefined, "hook tests must not run with the release job's project path");
    assert.equal(process.env.NPM_PROJECT_PATH, "/inherited/release-job/project");
  } finally { if (previous === undefined) delete process.env.NPM_PROJECT_PATH; else process.env.NPM_PROJECT_PATH = previous; }
});

test("probe discovers once and reuses a freshly validated PR number", async () => {
  await withAdapter(async f => {
    await runReleaseContinuation("probe");
    assert.equal(f.calls.filter(call => call.path.includes("/issues?")).length, 1);
    assert.equal(f.calls.filter(call => call.path.includes("/pulls?")).length, 0);
  });
  const f = remoteFixture();
  for (const prNumber of [0, NaN]) await assert.rejects(inspectCandidate(f.receipt, { ...f.options, prNumber }, f.api, f.registry), /Invalid candidate PR number/);
});

test("unavailable preparation evidence refuses publication but explicit retirement needs only live absence", async () => {
  for (const kind of ["run", "jobs", "artifact", "expired", "tools"]) {
    const f = remoteFixture();
    const api: ReleaseApi = async (path, method, body) => {
      if (kind === "run" && path.includes("/actions/runs/") && !path.includes("/jobs?")) return null;
      if (kind === "jobs" && path.includes("/jobs?")) return null;
      if (kind === "artifact" && path.includes("/actions/artifacts/")) return null;
      if (kind === "expired" && path.includes("/actions/artifacts/")) return { ...f.artifact, expired: true };
      if (kind === "tools" && path.startsWith("repos/unbraind/pm-ops/contents/package.json?")) return null;
      return f.api(path, method, body);
    };
    await assert.rejects(inspectCandidate(f.receipt, f.options, api, f.registry, () => ({ states: ["SUCCESS"], review: "APPROVED" })), /unavailable|artifact|job count/, kind);
    assertIntentRetained(f);
    assert.equal((await inspectCandidate(f.receipt, { ...f.options, retireUnpublished: true }, api, f.registry)).action, "retire", kind);
    Object.assign(f.state, { registry: true });
    await assert.rejects(inspectCandidate(f.receipt, { ...f.options, retireUnpublished: true }, api, f.registry), /retirement refused/);
  }
});

test("operator closes open unpublished intent and retires manually closed intent despite expired artifacts", async () => {
  for (const state of ["open", "closed"]) await withAdapter(async f => {
    setMergeState(f, false); f.pr.state = state; f.artifact.expired = true; f.state.main = f.c.baseSha;
    process.env.TRIGGER_SHA = f.c.baseSha; process.env.RETIRE_UNPUBLISHED = "true";
    await runReleaseContinuation("probe");
    assert.equal(f.pr.state, "closed"); assert.equal(parseCandidateReceipt(f.pr.body), null);
    assert.deepEqual(parseCandidateReceipt(f.pr.body, true), f.receipt);
    assert.match(readFileSync(join(f.root, "output"), "utf8"), /pending=false\naction=retire/);
    assert.ok(!existsSync(join(f.root, "hooks")));
    assert.equal(f.calls.filter(call => call.path.includes("/actions/")).length, 0);
    await runReleaseContinuation("retired-branch");
    assert.equal((await freshPreparation(f)).version, f.c.version);
  });
});

/** Independent inputs in the generated adapter matrix. */
interface OrphanReplayOptions {
  tag?: { spelling: string; afterPreserve: boolean };
  retirement?: "journal" | "legacy pair on merged PR" | "legacy pair on closed-unmerged PR" | "operator";
  interruptedLegacy?: { pr: ReturnType<typeof remoteFixture>["pr"]; comment: ReturnType<typeof remoteFixture>["state"]["comments"][number] };
  missingArtifact?: boolean;
  rerun?: "partial" | "at cutoff" | "multiple snapshots" | "failed latest" | "latest omits caller references";
  originalRetirement?: "missing" | "wrong run" | "wrong attempt" | "wrong head" | "wrong event" | "wrong branch" | "failed uploader";
  localCaller?: boolean;
  commitCount?: 1 | 2;
  cleanupFailure?: "success" | "download failure";
}

/** Replay the public incidents through the actual retired-branch workflow entry point. */
async function replayOrphanedBranch(data: (typeof orphanedBranchReplays)[number], defect?: string, options: OrphanReplayOptions = {}): Promise<void> {
  await withAdapter(async f => {
    const { tag, interruptedLegacy, rerun, originalRetirement } = options;
    const { head, parent, committedAt, preparationRun, preparedAt, main, retiredAt, retirementRun, toolsSha } = data;
    const local = options.localCaller || defect === "local caller" || defect === "wrong local reference";
    const repository = interruptedLegacy?.pr.base.repo.full_name ?? (local ? "unbraind/pm-ops" : data.repository);
    const padded = defect === "padded branch" || !!tag;
    const fixtureVersion = padded ? "2026.11.06" : data.version;
    const suffixed = tag?.spelling.includes("-") || defect === "wide commit tag" || defect === "other suffixed tag" || defect === "unavailable tag list" || defect === "malformed tag list";
    const version = interruptedLegacy?.pr.head.ref.slice("release/".length) ?? (suffixed ? `${fixtureVersion}-2` : fixtureVersion);
    const branch = `release/${version}`, ref = `refs/heads/${branch}`, archive = `refs/heads/archive/${branch}/${head}`;
    const workflow = ".github/workflows/release.yml";
    Object.assign(process.env, { GITHUB_REPOSITORY: repository, CALLER_WORKFLOW: `${repository}/${workflow}@refs/heads/main`,
      RELEASE_BRANCH: branch, REMOTE_BRANCH_SHA: head, RELEASE_BASE_SHA: main });
    const bot = "github-actions[bot]";
    const name = defect === "human-authored commit" ? "human" : bot;
    const author = { name, email: "41898282+github-actions[bot]@users.noreply.github.com", date: committedAt };
    const committer = { ...author, name: bot };
    const commitTag = defect === "wide commit tag" ? `v${fixtureVersion}-0002` : `v${version}`;
    const message = defect === "non-release commit" ? "Change files" : `Release ${repository.split("/")[1]} ${commitTag}`;
    const commit = { sha: head, parents: [{ sha: parent }], author: { login: name }, committer: { login: bot },
      commit: { author, committer, message } };
    const prs = interruptedLegacy ? [interruptedLegacy.pr] : data.prs.map(pr => ({
      ...f.pr, number: pr.number, body: null as string | null, head: { ref: branch, sha: pr.head, repo: { full_name: repository } },
      base: { ref: "main", repo: { full_name: repository } },
    }));
    const merged = { ...prs[0], head: { ...prs[0].head, sha: head } };
    let preserved = false, missingArtifactReads = 0;
    const observedPrs = () => defect === "merged at head" ? [merged]
      : defect === "PR appeared" && preserved ? [{ ...merged, state: "open", merged: false }] : prs;
    const validLegacy = options.retirement === "legacy pair on closed-unmerged PR" || defect === "legacy PR retirement" || defect === "legacy config retirement";
    const legacy = validLegacy || options.retirement === "legacy pair on merged PR" || Boolean(interruptedLegacy)
      || defect === "legacy description mismatch" || defect === "legacy reason only";
    if (legacy && !interruptedLegacy && options.retirement !== "legacy pair on merged PR") {
      Object.assign(prs[0], { state: "closed", merged: false, merged_at: null, merge_commit_sha: null });
    }
    const hasLateReceipt = options.retirement === "journal" || defect === "later PR retirement" || defect === "padded branch";
    const missingDownload = options.missingArtifact || ["disappearing artifact", "expired artifact", "only artifact disappeared", "unrelated download failure"].includes(defect ?? "");
    const missingRun = retirementRun + 1;
    const multipleCommits = options.commitCount === 2 || defect === "multiple release commits";
    const intermediate = "f".repeat(40);
    if (defect === "older open PR") Object.assign(prs[0], { state: "open", merged: false });
    const reason = defect === "legacy config retirement"
      ? `Retired unpublished release v${version}: caller configuration changed. Fresh preparation is required and uses the previous published tag.`
      : `Retired unpublished release v${version} at the operator's explicit request.`;
    const receiptFor = (prHead: string) => ({ ...f.receipt, candidate: { ...f.c, repository, version: version.replace("2026.11.06", "2026.11.6"),
      tag: `v${version}`, workflow, headSha: prHead } });
    if (legacy && !interruptedLegacy && defect !== "legacy reason only") {
      prs[0].body = retiredCandidateBody(receiptFor(defect === "legacy description mismatch" ? main : prs[0].head.sha), reason);
    }
    const snapshot = [{ branch: defect === "other retired branch" ? "release/2026.11.29" : branch, head: defect === "other retired head" ? main : head }];
    writeFileSync(join(f.root, "operator-snapshot-1.json"), JSON.stringify(snapshot));
    writeFileSync(join(f.root, "operator-snapshot-2.json"), JSON.stringify([{ branch, head: main }]));
    writeFileSync(join(f.root, "gh"), `#!/bin/sh
[ "$1 $2" = 'run download' ] && [ "$3" = '${retirementRun}' ] || exit 9
case "$7" in
  pm-ops-release-retirement-v1-1) attempt=1 ;;
  pm-ops-release-retirement-v1-2) attempt=2 ;;
  *) exit 9 ;;
esac
echo "$attempt" >> "$RELEASE_FIXTURE/snapshot-downloads"
${options.cleanupFailure === "download failure" ? 'echo "synthetic retirement download diagnostic" >&2\nexit 29' : 'cp "$RELEASE_FIXTURE/operator-snapshot-$attempt.json" "$9/pm-ops-release-retirement.json"'}
`);
    const referenced_workflows = local && defect !== "wrong local reference" ? undefined
      : [{ path: `unbraind/pm-ops/.github/workflows/${local ? "other" : "daily-release"}.yml@${toolsSha}`, sha: toolsSha }];
    const preparationArtifact = `verified-daily-release-${head}`;
    const retirementArtifact = "pm-ops-release-retirement-v1-1";
    const originalRetirementRun = { id: retirementRun, run_attempt: 1, path: workflow, head_branch: "main", head_sha: main,
      created_at: defect === "queued before preparation" ? committedAt : retiredAt,
      run_started_at: defect === "same age as retirement" || rerun === "at cutoff" ? preparedAt : retiredAt,
      conclusion: "success", event: defect === "different retirement event" ? "schedule" : "workflow_dispatch", referenced_workflows };
    if (defect === "different retirement branch") originalRetirementRun.head_branch = "other";
    globalThis.fetch = async (input, init) => {
      const path = String(input).replace(`https://api.github.com/repos/${repository}/`, "");
      let payload: unknown;
      if (path.startsWith("pulls?state=all&")) payload = observedPrs();
      else if (path.startsWith("pulls/")) {
        const pr = observedPrs().find(pr => pr.number === Number(path.split("/").at(-1)));
        payload = defect === "PR snapshot changed" ? { ...pr, head: { ...pr?.head, sha: main } } : pr;
      }
      else if (path.includes("/comments?")) {
        const pr = data.prs.find(pr => pr.number === Number(path.split("/")[1]));
        payload = [{ user: { login: bot }, created_at: pr?.retiredAt, body: `Retired unpublished release v${version}` }];
        if (interruptedLegacy) payload = [interruptedLegacy.comment];
        else if (legacy) payload = [{ user: { login: bot }, created_at: retiredAt, body: reason }];
        else if (hasLateReceipt) {
          assert.ok(pr, "journal replay requires a known PR");
          const receipt = receiptFor(pr.head);
          const exact = retiredCandidateBody(receipt, reason) + `\n<!-- pm-ops-retired-merge-v1\n${prs[0].merge_commit_sha}\n-->`;
          payload = [
            { user: { login: bot }, created_at: retiredAt, body: reason + "\n<!-- pm-ops-retired-candidate-v1\n{" },
            { user: { login: bot }, body: exact },
            { user: { login: bot }, created_at: retiredAt, body: "Unrelated workflow comment" },
            { user: { login: bot }, created_at: retiredAt, body: reason },
            { user: { login: bot }, created_at: retiredAt, body: reason + `\n<!-- pm-ops-retired-merge-v1\n${prs[0].merge_commit_sha}\n-->` },
            ...[{ repository: "foreign/repo" }, { version: "2026.1.1", tag: "v2026.01.01" }, { workflow: ".github/workflows/other.yml" }, { headSha: main }].map(change =>
              ({ user: { login: bot }, created_at: retiredAt, body: exact.replace(JSON.stringify(receipt),
                JSON.stringify({ ...receipt, candidate: { ...receipt.candidate, ...change } })) })),
            { user: { login: bot }, created_at: retiredAt, body: exact },
          ];
        }
      } else if (path === `compare/${main}...${head}?per_page=100&page=1`) {
        payload = defect === "unavailable comparison" ? null : {
          status: "diverged", merge_base_commit: defect === "missing main ancestor" ? null : { sha: parent },
          total_commits: multipleCommits || defect === "incomplete history" ? 2 : 1,
          commits: multipleCommits ? [{ ...commit, sha: intermediate }, { ...commit, parents: [{ sha: intermediate }] }] : [commit],
        };
      } else if (path.startsWith("git/ref/tags/")) {
        const found = tag && path === `git/ref/tags/${tag.spelling}` && (!tag.afterPreserve || preserved);
        payload = found || defect === "tag exists" || (defect === "tag appeared" && preserved) ? { object: { sha: main } } : null;
      } else if (path.startsWith("tags?per_page=100&page=")) {
        const found = tag && (!tag.afterPreserve || preserved);
        const secondPage = found && tag.spelling.endsWith("-002");
        if (secondPage && path.endsWith("page=1")) payload = Array.from({ length: 100 }, (_, i) => ({ name: `unrelated-${i}` }));
        else payload = defect === "unavailable tag list" ? null : defect === "malformed tag list" ? [null] : found ? [{ name: tag.spelling }]
          : defect === "other suffixed tag" ? [{ name: `v${fixtureVersion}-0003` }, { name: `v${fixtureVersion}-020` }, { name: "nightly" }] : [];
      } else if (path === `contents/.github/pm-release-candidate.json?ref=${head}`) {
        const stamp = { schema: 1, repository, baseSha: defect === "changed preparation base" ? main : parent, runId: preparationRun, runAttempt: 1 };
        payload = defect === "missing preparation stamp" ? null : { encoding: "base64", content: Buffer.from(JSON.stringify(stamp)).toString("base64") };
      } else if (path === `actions/runs/${preparationRun}/attempts/1`) {
        payload = defect === "missing preparation run" ? null : { id: preparationRun, run_attempt: 1, path: workflow, head_branch: "main", head_sha: parent,
          event: defect === "wrong preparation event" ? "pull_request" : "schedule",
          referenced_workflows: defect === "untrusted preparation workflow" ? [] : referenced_workflows };
      } else if (path.startsWith(`actions/runs/${preparationRun}/attempts/1/jobs?`)) {
        const uploadTime = defect === "preparation after retirement" ? retiredAt : preparedAt;
        payload = { total_count: 1, jobs: [{ name: "release / prepare", status: "completed", conclusion: "success",
          run_id: preparationRun, head_sha: parent, steps: [{ name: "Upload verified release",
            conclusion: defect === "upload failed" ? "failure" : "success", started_at: uploadTime, completed_at: uploadTime }] }] };
      } else if (path.startsWith(`actions/runs/${preparationRun}/artifacts?name=${preparationArtifact}&`)) {
        payload = { total_count: defect === "unproven bot identity" ? 0 : 1,
          artifacts: defect === "unproven bot identity" ? [] : [{ name: preparationArtifact,
          expired: defect === "unknown preparation artifact status" ? undefined : false,
          created_at: defect === "artifact outside upload step" ? committedAt : defect === "preparation after retirement" ? retiredAt : preparedAt,
          workflow_run: { id: preparationRun, head_sha: defect === "different preparation artifact head" ? main : parent } }] };
      } else if (path.startsWith("actions/workflows/release.yml/runs?")) {
        assert.ok(!hasLateReceipt && !validLegacy, "an authenticated PR receipt supplies the retirement boundary");
        const run = rerun ? { ...originalRetirementRun, run_attempt: 2, run_started_at: retiredAt,
          conclusion: rerun === "failed latest" ? "failure" : "success",
          referenced_workflows: rerun === "latest omits caller references" ? undefined : referenced_workflows } : originalRetirementRun;
        const filters = new URLSearchParams(path.split("?")[1]);
        const notMatched = (filters.has("created") && run.created_at < preparedAt)
          || (filters.has("status") && filters.get("status") !== run.conclusion);
        const validRuns = notMatched || legacy || defect === "only artifact disappeared" ? [] : [run];
        payload = { workflow_runs: missingDownload ? [{ ...run, id: missingRun }, ...validRuns] : validRuns };
      } else if (path === `actions/runs/${retirementRun}/attempts/1`) {
        switch (originalRetirement) {
          case "missing": payload = null; break;
          case "wrong run": payload = { ...originalRetirementRun, id: missingRun }; break;
          case "wrong attempt": payload = { ...originalRetirementRun, run_attempt: 2 }; break;
          case "wrong head": payload = { ...originalRetirementRun, head_sha: parent }; break;
          case "wrong event": payload = { ...originalRetirementRun, event: "schedule" }; break;
          case "wrong branch": payload = { ...originalRetirementRun, head_branch: "other" }; break;
          case "failed uploader": payload = { ...originalRetirementRun, conclusion: "failure" }; break;
          default: payload = originalRetirementRun;
        }
      } else if ([retirementRun, missingRun].some(id => path.startsWith(`actions/runs/${id}/attempts/1/jobs?`))) {
        payload = { jobs: [{ name: "release / reconcile", conclusion: "success",
          steps: [{ name: "Upload operator release retirement", conclusion: defect === "ordinary dispatch" ? "skipped" : "success" }] }] };
      } else if (path.startsWith(`actions/runs/${retirementRun}/attempts/2/jobs?`)) {
        payload = { jobs: rerun === "multiple snapshots"
          ? [{ name: "release / reconcile", conclusion: "success", steps: [{ name: "Upload operator release retirement", conclusion: "success" }] }]
          : [{ name: "unrelated job", conclusion: "success" }] };
      } else if ([retirementRun, missingRun].some(id => path.startsWith(`actions/runs/${id}/artifacts?`))) {
        const id = Number(path.split("/")[2]);
        const afterDownload = id === missingRun && ++missingArtifactReads > 1;
        const query = new URLSearchParams(path.split("?")[1]);
        const missing = defect === "missing retirement snapshot" || (afterDownload && !["expired artifact", "unrelated download failure"].includes(defect ?? ""));
        const artifact = { name: retirementArtifact, expired: defect === "unknown artifact status" ? undefined : afterDownload && defect === "expired artifact",
          created_at: retiredAt, workflow_run: { id, head_sha: defect === "artifact from different head" ? parent : main } };
        const candidates = missing ? [] : [artifact];
        if (rerun === "multiple snapshots") candidates.push({ ...artifact, name: "pm-ops-release-retirement-v1-2" });
        if (defect === "duplicate snapshot name") candidates.push(artifact);
        if (defect === "unrelated artifact names") candidates.splice(0, 1, ...["verified-daily-release-artifact",
          "pm-ops-release-retirement-v1-2", "pm-ops-release-retirement-v1-1-copy"].map(name => ({ ...artifact, name })));
        const artifacts = candidates.filter(entry => !query.has("name") || query.get("name") === entry.name);
        payload = defect === "unavailable artifact inventory" ? null : { total_count: artifacts.length, artifacts };
      } else if (path === `git/ref/${archive.slice(5)}`) {
        payload = preserved && defect !== "missing receipt" ? { object: { sha: head } } : null;
      } else if (path === `git/ref/${ref.slice(5)}`) {
        payload = { object: { sha: defect === "head moved" ? main : head } };
      } else if (path === "git/ref/heads/main") {
        payload = { object: { sha: defect === "main moved" ? parent : main } };
      } else throw new Error(`Unexpected replay request ${path}`);
      assert.equal(init?.method, "GET", "the adapter only observes refs");
      return new Response(JSON.stringify(payload), { status: payload === null ? 404 : 200 });
    };
    if (options.cleanupFailure) {
      const peer = mkdtempSync(join(f.root, "release-retirement-peer-"));
      writeFileSync(join(peer, "peer"), "preserve");
      const failure = new Error("synthetic retirement cleanup failure");
      const remove = fs.rmSync;
      const failedDownload = options.cleanupFailure === "download failure";
      const removals = mock.method(fs, "rmSync", (path: fs.PathLike, config?: fs.RmOptions) => {
        const directory = String(path);
        if (dirname(directory) !== f.root || !basename(directory).startsWith("release-retirement-")) return remove(path, config);
        assert.notEqual(directory, peer);
        assert.equal(readFileSync(join(f.root, "snapshot-downloads"), "utf8"), "1\n");
        assert.equal(existsSync(join(directory, "pm-ops-release-retirement.json")), !failedDownload);
        throw failure;
      });
      const errors = mock.method(console, "error", () => {});
      const stderr = mock.method(process.stderr, "write", () => true);
      syncBuiltinESMExports();
      try {
        await assert.rejects(() => runReleaseContinuation("retired-branch"), (error: Error) => {
          assert.match(error.message, /Unverified retired release branch/);
          if (failedDownload) {
            assert.match(error.message, /synthetic retirement download diagnostic/);
            assert.equal((error.cause as { status: number }).status, 29);
          } else assert.equal(error.cause, failure);
          return true;
        });
        assert.equal(removals.mock.callCount(), 1);
        assert.equal(errors.mock.callCount(), 1);
        assert.equal(readFileSync(join(peer, "peer"), "utf8"), "preserve");
        assert.equal(existsSync(join(f.root, "summary")), false);
      } finally { stderr.mock.restore(); errors.mock.restore(); removals.mock.restore(); syncBuiltinESMExports(); }
      return;
    }
    const confirmRefuses = tag?.afterPreserve || ["tag appeared", "PR appeared", "head moved", "main moved", "missing receipt"].includes(defect ?? "");
    const admits = confirmRefuses || (!tag && !multipleCommits && rerun !== "at cutoff" && !originalRetirement
      && (legacy ? validLegacy : !defect || hasLateReceipt || ["older open PR", "queued before preparation", "disappearing artifact", "expired artifact", "local caller", "wide commit tag", "other suffixed tag"].includes(defect)));
    const run = async () => {
      if (admits) {
        const log = mock.method(console, "log", () => {});
        try {
          await runReleaseContinuation("retired-branch");
          assert.deepEqual(log.mock.calls.map(call => call.arguments), [[`archive ${archive}`]]);
        } finally { log.mock.restore(); }
        preserved = true;
      }
      await runReleaseContinuation(admits ? "confirm-archived-branch" : "retired-branch");
    };
    if (!admits || confirmRefuses) {
      const stderr = mock.method(process.stderr, "write", () => true);
      const remedy = `git push --force-with-lease=${ref}:${head} origin :${ref}`;
      try {
        await assert.rejects(run, (error: Error) =>
          error.message.includes(`Unverified retired release branch ${branch} at ${head}`) && error.message.includes(remedy), defect);
        assert.ok(stderr.mock.calls.some(call => String(call.arguments[0]).startsWith(`::error::Unverified retired release branch ${branch}`)
          && String(call.arguments[0]).includes(remedy)), defect ?? JSON.stringify(options));
      } finally { stderr.mock.restore(); }
      assert.equal(existsSync(join(f.root, "summary")), false);
      return;
    }
    await run();
    const receipt = JSON.stringify({ branch, head, archive });
    assert.ok(readFileSync(join(f.root, "summary"), "utf8").includes(receipt));
    assert.ok(readFileSync(join(f.root, "output"), "utf8").includes(`archive_receipt=${receipt}\n`));
    if (defect === "disappearing artifact" || defect === "expired artifact") assert.equal(missingArtifactReads, 2);
    if (rerun) assert.equal(readFileSync(join(f.root, "snapshot-downloads"), "utf8"), rerun === "multiple snapshots" ? "2\n1\n" : "1\n");
  });
}

for (const replay of orphanedBranchReplays) {
  test(`orphaned candidate replay archives ${replay.repository} release/${replay.version}`, () => replayOrphanedBranch(replay));
}

test("orphaned candidate replay refuses a human-authored commit with the exact operator remedy", () =>
  replayOrphanedBranch(orphanedBranchReplays[0], "human-authored commit"));

test("orphaned candidate replay refuses incomplete evidence and changed state before removal", async () => {
  for (const defect of ["non-release commit", "missing main ancestor", "unavailable comparison", "incomplete history", "tag exists",
    "ordinary dispatch", "different retirement event", "different retirement branch", "merged at head", "PR snapshot changed", "multiple release commits",
    "tag appeared", "PR appeared", "head moved", "main moved", "missing receipt"]) {
    await replayOrphanedBranch(orphanedBranchReplays[0], defect);
  }
});

test("operator retirement must start strictly after the preparation artifact was uploaded", async () => {
  await replayOrphanedBranch(orphanedBranchReplays[0], "same age as retirement");
  await replayOrphanedBranch(orphanedBranchReplays[0]);
});

test("operator retirement preserves download failure and refuses successful evidence when cleanup fails", async () => {
  for (const cleanupFailure of ["success", "download failure"] as const) {
    await replayOrphanedBranch(orphanedBranchReplays[0], undefined, { cleanupFailure });
  }
});

test("operator retirement checks the uploading attempt across partial reruns", async t => {
  for (const rerun of ["partial", "at cutoff", "multiple snapshots", "failed latest", "latest omits caller references"] as const) {
    await t.test(rerun, () => replayOrphanedBranch(orphanedBranchReplays[0], undefined, { rerun }));
  }
  for (const originalRetirement of ["missing", "wrong run", "wrong attempt", "wrong head", "wrong event", "wrong branch", "failed uploader"] as const) {
    await t.test(originalRetirement, () => replayOrphanedBranch(orphanedBranchReplays[0], undefined, { rerun: "partial", originalRetirement }));
  }
});

const tagSpellings = ["v2026.11.06", "v2026.11.6", "2026.11.06", "2026.11.6"];

test("orphaned candidate replay checks every tag spelling at admission and after preservation", async t => {
  for (const base of tagSpellings) for (const suffix of ["", "-2", "-02", "-002"]) for (const afterPreserve of [false, true]) {
    const spelling = base + suffix;
    await t.test(`${spelling} ${afterPreserve ? "after preservation" : "at admission"}`,
      () => replayOrphanedBranch(orphanedBranchReplays[0], undefined, { tag: { spelling, afterPreserve } }));
  }
});

test("orphaned candidate supports wide padding in commit history and checks the actual tag coordinates", async () => {
  for (const defect of ["wide commit tag", "other suffixed tag", "unavailable tag list", "malformed tag list"]) {
    await replayOrphanedBranch(orphanedBranchReplays[0], defect);
  }
});

test("reconciliation and operator retirement refuse an equivalent existing publication tag", async () => {
  for (const alternate of [...tagSpellings.filter(tag => tag !== candidateFixture().tag), "v2026.11.06-0002"]) {
    const f = remoteFixture(), suffixed = alternate.includes("-");
    if (suffixed) {
      f.c.version += "-2";
      f.c.tag += "-2";
      f.pr.head.ref += "-2";
      f.state.pkgVersion = f.c.version;
      f.pr.body = candidateBody(f.receipt);
    }
    const api: ReleaseApi = (path, method, body) => {
      if (suffixed && path.endsWith("/tags?per_page=100&page=1")) return Promise.resolve([{ name: f.c.tag }, { name: alternate }]);
      if (path.endsWith(`/git/ref/tags/${alternate}`)) return Promise.resolve({ object: { type: "commit", sha: f.e.pr.mergedSha } });
      return f.api(path, method, body);
    };
    for (const operator of [false, true]) {
      await assert.rejects(inspectCandidate(f.receipt, { ...f.options, retireUnpublished: operator }, api, f.registry,
        () => ({ states: ["SUCCESS"], review: "APPROVED" })), /An equivalent Git tag already exists/);
    }
  }
});

test("orphaned candidate replay searches independent retirement records and binds the caller", async t => {
  for (const scenario of ["later PR retirement", "padded branch", "older open PR", "legacy PR retirement", "legacy config retirement", "legacy description mismatch",
    "legacy reason only", "queued before preparation", "disappearing artifact", "expired artifact", "only artifact disappeared", "unrelated download failure",
    "unknown artifact status", "artifact from different head",
    "local caller", "wrong local reference"]) {
    await t.test(scenario, () => replayOrphanedBranch(orphanedBranchReplays[0], scenario));
  }
});

test("orphaned candidate replay crosses tag, retirement record, artifact, caller and commit count", async t => {
  for (const spelling of [null, ...tagSpellings]) for (const retirement of ["journal", "legacy pair on merged PR", "legacy pair on closed-unmerged PR", "operator"] as const)
    for (const missingArtifact of [false, true]) for (const localCaller of [false, true]) for (const commitCount of [1, 2] as const) {
      const options = { tag: spelling ? { spelling, afterPreserve: false } : undefined, retirement, missingArtifact, localCaller, commitCount };
      await t.test(JSON.stringify(options), () => replayOrphanedBranch(orphanedBranchReplays[0], undefined, options));
    }
});

test("orphaned candidate refuses legacy retirement when the PR merges after the description write", async () => {
  const replay = orphanedBranchReplays[0];
  let interruptedLegacy: OrphanReplayOptions["interruptedLegacy"];
  await withAdapter(async f => {
    setMergeState(f, false);
    f.state.main = process.env.TRIGGER_SHA = f.c.baseSha;
    process.env.RETIRE_UNPUBLISHED = "true";
    const transport = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const response = await transport(input, init);
      if (init?.method === "PATCH" && String(input).endsWith(`/pulls/${f.pr.number}`)) {
        assert.deepEqual(parseCandidateReceipt(f.pr.body, true), f.receipt);
        setMergeState(f, true);
        f.pr.merged_at = replay.retiredAt;
      }
      return response;
    };
    await assert.rejects(runReleaseContinuation("probe"), /Release receipt retirement was not confirmed/);
    assert.equal(f.pr.merged, true);
    assert.deepEqual(f.calls.filter(call => call.method !== "GET").map(call => call.method), ["POST", "PATCH"]);
    assert.equal(f.state.comments.length, 1);
    const [comment] = f.state.comments;
    assert.match(comment.body, /^Retired unpublished release /);
    assert.equal(parseCandidateReceipt(comment.body, true), null, "the reason comment has no journal receipt");
    assert.equal(f.pr.body, retiredCandidateBody(f.receipt, comment.body));
    interruptedLegacy = { pr: f.pr, comment: { ...comment, created_at: replay.retiredAt } };
  });
  assert.ok(interruptedLegacy);
  await replayOrphanedBranch(replay, undefined, { interruptedLegacy });
});

test("orphaned candidate replay requires exact preparation and retirement artifacts", async () => {
  for (const defect of ["missing preparation stamp", "changed preparation base", "missing preparation run", "unproven bot identity",
    "wrong preparation event", "untrusted preparation workflow", "upload failed", "artifact outside upload step",
    "unknown preparation artifact status", "different preparation artifact head",
    "preparation after retirement", "missing retirement snapshot", "other retired branch", "other retired head",
    "duplicate snapshot name", "unrelated artifact names", "unavailable artifact inventory"]) {
    await replayOrphanedBranch(orphanedBranchReplays[0], defect);
  }
});

test("operator retirement snapshots only the exact observable release branch heads in scope", async () => {
  await withAdapter(async f => {
    const first = { branch: "release/2026.11.06", head: f.c.headSha }, second = { branch: "release/2026.11.07", head: f.c.baseSha };
    globalThis.fetch = async (input) => {
      assert.equal(String(input), `https://api.github.com/repos/${f.c.repository}/git/matching-refs/heads/release/`);
      return Response.json([...[first, second].map(item => ({ ref: `refs/heads/${item.branch}`, object: { sha: item.head } })),
        { ref: "refs/heads/release/invalid", object: { sha: f.c.headSha } }]);
    };
    delete process.env.RETIRED_TAG;
    await runReleaseContinuation("retirement-snapshot");
    const snapshot = join(f.root, "pm-ops-release-retirement.json");
    assert.deepEqual(JSON.parse(readFileSync(snapshot, "utf8")), [first, second]);
    process.env.RETIRED_TAG = "v2026.11.06";
    await runReleaseContinuation("retirement-snapshot");
    assert.deepEqual(JSON.parse(readFileSync(snapshot, "utf8")), [first]);
    const removed = join(f.root, "pm-ops-release-retirement-tag.json");
    assert.equal(existsSync(removed), false);
    process.env.REMOVED_TAG = f.c.tag;
    process.env.REMOVED_TAG_SHA = "not-a-sha";
    await assert.rejects(runReleaseContinuation("retirement-snapshot"), /Unreadable removed release tag receipt/);
    delete process.env.REMOVED_TAG;
    process.env.REMOVED_TAG_SHA = f.c.headSha;
    await assert.rejects(runReleaseContinuation("retirement-snapshot"), /Unreadable removed release tag receipt/);
    assert.equal(existsSync(removed), false);
    assert.deepEqual(JSON.parse(readFileSync(snapshot, "utf8")), [first]);
    globalThis.fetch = async () => Response.json({});
    await assert.rejects(runReleaseContinuation("retirement-snapshot"), /Unreadable release branch inventory/);
  });
});

test("retired branch reuse refuses malformed coordinates, duplicate receipts and a changed retirement journal", async () => {
  for (const defect of ["coordinate", "duplicate", "changed journal"]) await withAdapter(async f => {
    const retired = retiredCandidateBody(f.receipt, "Retired");
    f.pr.body = retired;
    if (defect === "coordinate") process.env.RELEASE_BRANCH = "main";
    const transport = globalThis.fetch;
    let commentReads = 0;
    globalThis.fetch = async (input, init) => {
      const path = String(input);
      if (defect === "duplicate" && path.includes("/pulls?state=all&")) return Response.json([f.pr, { ...f.pr, number: 43 }]);
      if (defect === "changed journal" && path.includes("/issues/42/comments?") && ++commentReads === 2) {
        return Response.json([{ user: { login: "github-actions[bot]" }, body: retired + `\n<!-- pm-ops-retired-merge-v1\n${f.pr.merge_commit_sha}\n-->` }]);
      }
      return transport(input, init);
    };
    await assert.rejects(runReleaseContinuation("retired-branch"), /Invalid release branch coordinate|Multiple retired release branch receipts|retired release branch receipt changed/i);
    assert.equal(f.control.writes, 0);
  });
});

test("operator retirement confirms closure and refuses a missing close write", async () => {
  for (const defect of ["missing-close", "missing-body", "head", "owner", "merged"]) await withAdapter(async f => {
    setMergeState(f, false); f.state.main = f.c.baseSha;
    process.env.TRIGGER_SHA = f.c.baseSha; process.env.RETIRE_UNPUBLISHED = "true";
    const transport = globalThis.fetch; let closing = false;
    globalThis.fetch = async (url, init) => {
      if (init?.method === "PATCH" && JSON.parse(String(init.body)).state === "closed") {
        closing = true; if (defect === "missing-close") return new Response("{}");
      }
      const response = await transport(url, init);
      if (!closing || init?.method !== "GET" || !String(url).endsWith("/pulls/42")) return response;
      const changed = { ...f.pr };
      if (defect === "missing-body") Object.assign(changed, { body: null });
      if (defect === "head") changed.head = { ...f.pr.head, sha: "9".repeat(40) };
      if (defect === "owner") changed.user = { login: "human" };
      if (defect === "merged") changed.merged = true;
      return new Response(JSON.stringify(changed));
    };
    await assert.rejects(runReleaseContinuation("probe"), /closure was not confirmed/);
    assert.deepEqual(parseCandidateReceipt(f.pr.body, true), f.receipt);
    assert.ok(!existsSync(join(f.root, "hooks")));
  });
});

test("operator redispatch closes an exact retired PR body only after rechecking publication safety", async t => {
  const cutoff = Date.parse("2026-11-06T04:20:00Z");
  const clock = t.mock.method(Date, "now", () => cutoff + 1);
  await withAdapter(async f => {
    setMergeState(f, false); f.state.main = f.c.baseSha;
    process.env.TRIGGER_SHA = f.c.baseSha; process.env.RETIRE_UNPUBLISHED = "true";
    f.pr.auto_merge = { merge_method: "squash" };
    f.control.failWriteAt = 3;
    await assert.rejects(runReleaseContinuation("probe"), /refused PATCH.*404/);
    const retired = f.pr.body;
    assert.deepEqual(parseCandidateReceipt(retired, true), f.receipt);
    assert.equal(parseCandidateReceipt(retired), null);
    assert.equal(f.pr.auto_merge, null);
    assert.equal(f.pr.state, "open");

    process.env.RETIRE_UNPUBLISHED = "false";
    assert.equal(await probeOutput(f), "pending=false\n");
    await assert.rejects(runReleaseContinuation("attempt"), /receipt is missing/);
    process.env.RETIRE_UNPUBLISHED = "true";
    Object.assign(f.state, { tag: f.c.headSha });
    await assert.rejects(runReleaseContinuation("probe"), /Git tag exists/);
    Object.assign(f.state, { tag: null, release: true });
    await assert.rejects(runReleaseContinuation("probe"), /GitHub Release exists/);
    Object.assign(f.state, { release: false, registry: true });
    await assert.rejects(runReleaseContinuation("probe"), /version exists on npm/);
    Object.assign(f.state, { registry: false });
    const attemptedAt = new Date(cutoff - publicationSettleMs).toISOString();
    f.state.comments.push({ user: { login: "github-actions[bot]" }, created_at: attemptedAt,
      body: "<!-- pm-ops-publication-v1\n" + JSON.stringify({ candidate: releaseDigest(JSON.stringify(f.c)), attemptedAt }) + "\n-->" });
    clock.mock.mockImplementation(() => cutoff - 1);
    await assert.rejects(runReleaseContinuation("probe"), /attempt is settling/);
    assert.equal(f.control.writes, 3);
    assert.equal(f.pr.state, "open");

    clock.mock.mockImplementation(() => cutoff + 1);
    assert.match(await probeOutput(f), /^pending=false\naction=resume-close\nretired=true\n/);
    assert.equal(f.pr.state, "closed");
    assert.equal(f.pr.body, retired);
    assert.equal(f.control.writes, 4, "retry only writes the close");
    assert.equal(await probeOutput(f), "pending=false\n");
    assert.equal(f.control.writes, 4, "completed retirement is a no-op");
  });
});

/** Prepare open unpublished intent with the selected receipt format on current main. */
async function openCandidateForRetirement(f: ReturnType<typeof remoteFixture> & { root: string }, journal: boolean): Promise<void> {
  if (journal) await promoteRefreshFixture(f);
  else setMergeState(f, false);
  f.state.main = process.env.TRIGGER_SHA = f.c.baseSha;
  process.env.RETIRE_UNPUBLISHED = "true";
}

test("operator retry does not write again when the exact retired PR closes during discovery", async () => {
  for (const journal of [false, true]) await withAdapter(async f => {
    await openCandidateForRetirement(f, journal);
    f.control.failWriteAt = f.control.writes + (journal ? 2 : 3);
    await assert.rejects(runReleaseContinuation("probe"), /refused PATCH.*404/);
    const writes = f.control.writes;
    const transport = globalThis.fetch;
    let reads = 0;
    globalThis.fetch = async (input, init) => {
      if (init?.method === "GET" && String(input).endsWith("/pulls/42") && ++reads === (journal ? 3 : 2)) {
        f.pr.state = "closed";
      }
      return transport(input, init);
    };
    assert.equal(await probeOutput(f), "pending=false\n");
    assert.equal(f.pr.state, "closed");
    assert.equal(f.control.writes, writes);
  });
});

test("operator cancellation preserves all publication evidence and supports legacy GitHub-only receipts", async () => {
  for (const [evidence, remedy] of [
    ["tag", /Reconcile publication for the existing tag/],
    ["release", /Reconcile the existing release/],
    ["release-with-tag", /Reconcile the existing release/],
    ["registry", /Verify provenance and reconcile publication/],
    ["attempt", /Verify the attempt identity and timestamp/],
    ["hook", /Verify the hook outcome and reconcile publication/],
  ] as const) {
    const f = remoteFixture();
    if (evidence.includes("tag")) Object.assign(f.state, { tag: f.e.pr.mergedSha });
    if (evidence.startsWith("release")) Object.assign(f.state, { release: true });
    if (evidence === "registry") Object.assign(f.state, { registry: true });
    if (["attempt", "hook"].includes(evidence)) f.state.comments.push({ user: { login: "github-actions[bot]" }, body: `<!-- pm-ops-${evidence === "attempt" ? "publication" : "post-hook"}-v1\n{}\n-->` });
    await assert.rejects(inspectCandidate(f.receipt, { ...f.options, retireUnpublished: true }, f.api, f.registry), remedy, evidence);
    assertIntentRetained(f);
  }
  const f = remoteFixture(); delete f.c.toolsSha; f.c.npmPublish = false; f.pr.body = candidateBody(f.receipt);
  const result = await inspectCandidate(f.receipt, { ...f.options, retireUnpublished: true }, f.api, f.registry);
  assert.equal(result.action, "retire"); assert.equal(result.toolsSha, f.c.baseSha);
});

/** Feed the probe outputs into the artifact step through the checked-in workflow wiring. */
async function snapshotFromProbe(probe: string): Promise<void> {
  const { jobs } = parse(readFileSync(new URL("../.github/workflows/daily-release.yml", import.meta.url), "utf8")) as {
    jobs: { reconcile: { steps: { id?: string; env: Record<string, string> }[] } };
  };
  const step = jobs.reconcile.steps.find(step => step.id === "retirement_snapshot")!;
  const outputs = new Map([...probe.matchAll(/^(\w+)=(.*)$/gm)].map(([, key, value]) => [key, value]));
  for (const [name, expression] of Object.entries(step.env)) {
    const key = /^\$\{\{ steps\.probe\.outputs\.(\w+) \}\}$/.exec(expression)?.[1];
    assert.ok(key, expression);
    process.env[name] = outputs.get(key) ?? "";
  }
  await runReleaseContinuation("retirement-snapshot");
}

test("#407 retires an open unpublished candidate and records its branch and tag state", async t => {
  for (const journal of [false, true]) await t.test(journal ? "refresh journal" : "legacy body", async () => withAdapter(async f => {
    await openCandidateForRetirement(f, journal);
    const { pr } = f;
    pr.auto_merge = { merge_method: "squash" };
    const branch = { branch: pr.head.ref, head: f.c.headSha };
    const transport = globalThis.fetch;
    let tagChecked = false;
    let advanceMain = true;
    globalThis.fetch = async (input, init) => {
      const path = String(input);
      if (path.endsWith("/git/matching-refs/heads/release/")) {
        return Response.json([{ ref: "refs/heads/" + branch.branch, object: { sha: branch.head } }]);
      }
      if (path.endsWith("/git/ref/tags/" + f.c.tag)) tagChecked = true;
      if (advanceMain && path.endsWith("/" + f.c.version) && path.startsWith("https://registry.npmjs.org/")) {
        f.state.main = "9".repeat(40);
      }
      return transport(input, init);
    };

    assert.equal(f.pr.state, "open");
    const writes = f.control.writes;
    assert.match(await probeOutput(f), /^pending=true\naction=retire\nretired=false\n/);
    assert.equal(f.state.main, "9".repeat(40));
    assert.equal(f.control.writes, writes, "stale inspection must leave the open candidate untouched");
    assert.equal(f.pr.state, "open");
    assert.equal(f.pr.auto_merge?.merge_method, "squash");

    advanceMain = false;
    tagChecked = false;
    f.state.main = process.env.TRIGGER_SHA = f.c.baseSha;
    const probe = await probeOutput(f);
    assert.match(probe, /^pending=false\naction=retire\nretired=true\n/);
    assert.equal(f.pr.state, "closed");
    assert.equal(f.pr.merged, false);
    assert.equal(f.pr.auto_merge, null);
    assert.deepEqual(parseCandidateReceipt(journal ? f.state.comments.at(-1)!.body : f.pr.body!, true), f.receipt);
    assert.ok(tagChecked, "the exact candidate tag is checked before retirement");
    assert.ok(probe.split("\n").includes("tag=" + f.c.tag));
    assert.equal(f.state.tag, null);
    assert.doesNotMatch(probe, /^removed_tag(?:_sha)?=/m);
    await snapshotFromProbe(probe);
    assert.deepEqual(JSON.parse(readFileSync(join(f.root, "pm-ops-release-retirement.json"), "utf8")), [branch]);
    assert.equal(existsSync(join(f.root, "pm-ops-release-retirement-tag.json")), false);
  }));
});

test("#407 the migration guide explains that a retry can delete a manually restored tag", () => {
  const guide = readFileSync(new URL("../docs/release-migration.md", import.meta.url), "utf8");
  assert.match(guide, /If the delete succeeded but the run stopped before recording absence, .*retire-unpublished.*can delete the manually restored tag again and retire the receipt\./);
  const operator = readFileSync(new URL("../docs/reusable-release.md", import.meta.url), "utf8").split("## Operator retirement")[1];
  assert.match(operator, /release-migration\.md#event-and-state-contract/);
  assert.match(operator, /retry can delete a manually restored tag and retire\s+the receipt if the first delete succeeded and the run stopped before recording absence/);
});

test("#400 operator retirement leases the exact orphan tag and puts its deletion in the retirement artifact", async t => {
  const cutoff = Date.parse("2026-11-06T04:00:00Z") + publicationSettleMs;
  t.mock.method(Date, "now", () => cutoff + 1);
  const punctuation = new Map([
    ["PR period at end", "."], ["PR period in prose", ". Next sentence."], ["PR comma", ","], ["PR parenthesis", ")"],
    ["PR semicolon", ";"], ["PR colon", ":"], ["PR end of string", ""],
  ]);
  const publicationRaces = new Map([
    ["Release appeared after delete", /GitHub Release appeared.*Restored/],
    ["Release appeared and absence write failed", /GitHub Release appeared.*Restored/],
    ["Release appeared then main moved", /GitHub Release appeared.*Restored/],
    ["draft appeared after delete", /GitHub Release appeared.*Restored/],
    ["npm appeared after delete", /npm version appeared.*Restored/],
    ["Release read failed after delete", /GitHub API refused GET.*Restored/],
    ["Release inventory failed after delete", /Unreadable GitHub Release inventory.*Restored/],
    ["npm read failed after delete", /npm registry check failed.*Restored/],
  ]);
  const conflicts = new Map([
    ["tag recreated at different SHA", /Tag ref .* exists after/],
    ["tag recreated at same SHA", /Tag ref .* exists after/],
    ["draft and foreign tag after delete", /Tag ref .* exists after/],
    ["tag unreadable after delete", /GitHub API refused GET.*git.ref.tags/],
    ["tag recreated during recovery", /Tag ref .* exists after/],
  ]);
  const definitiveRejections = new Set(["rule rejected with intact tag", "rule rejected with missing tag",
    "rule rejected with foreign tag", "rule rejected with unreadable tag", "replan after verified abort"]);
  const allowedScenarios = ["orphan", "completed", "merge is main", "no workflow directory", "unpinned workflow",
    "same repo absent directory", "fork readable", "crash absence", "crash legacy", "crash journal", "manual restore before absence write",
    "later stranded branch", "longer PR tag", "dotted PR tag", "prefixed PR tag"];
  const refusedEvidence = new Map([
    ["fork 404", /workflow inventory for open PR #55 is unreadable/],
    ["unconfirmed delete plan", /retirement or completion was not confirmed/],
    ["PR appeared after delete", /A reference.*Restored/],
    ["pin appeared after delete", /A reference.*Restored/],
    ["main moved after delete", /Main changed.*Restored/],
    ["main moved between retirement reads", /Main advanced while the orphan tag retirement evidence was read.*was left alone/],
    ["main unreadable between retirement reads", /Main advanced while the orphan tag retirement evidence was read.*was left alone/],
    ["fork became unreadable after delete", /unreadable for open PR #55.*Restored/],
    ["inventory unavailable after delete", /Unreadable paginated release evidence.*Restored/],
    ["restored ref differs", /restoration could not be verified/],
    ["restored object is annotated", /restoration could not be verified/],
    ["restored SHA differs", /restoration could not be verified/],
    ["unsettled recovery", /Pending orphan tag retirement cannot be verified/],
    ["unreadable releases", /Unreadable GitHub Release inventory/],
    ["unreadable PR", /Unreadable pull request inventory/],
    ["unreadable pin inventory", /Unreadable workflow pin inventory/],
    ["truncated pin inventory", /Unreadable workflow pin inventory/],
    ["unnamed workflow", /Unreadable workflow pin inventory/],
    ["workflow symlink", /Unreadable workflow pin for orphan tag retirement/],
    ["missing pin", /Unreadable workflow pin for orphan tag retirement/],
    ["unreadable dispatch inventory", /Unreadable paginated release evidence/],
    ["draft", /GitHub Release exists/],
    ["lease rejected", /outcome is unverified/],
    ["push transport failed", /outcome is unverified/],
    ["rule rejected with intact tag", /delete was rejected.*tag was verified intact/i],
    ["replan after verified abort", /delete was rejected.*tag was verified intact/i],
    ["rule rejected with missing tag", /outcome is unverified/],
    ["rule rejected with foreign tag", /outcome is unverified/],
    ["rule rejected with unreadable tag", /GitHub API refused GET.*git.ref.tags/],
    ["restore POST failed", /refused POST.*git.refs/],
    ...publicationRaces, ...conflicts,
    ...[...punctuation.keys()].map(name => [name, /Git tag exists/] as const),
  ]);
  const staleEvidence = ["tag disappeared", "main moved during replan", "main moved before push", "main unreadable before push"];
  for (const scenario of [...allowedScenarios, ...refusedEvidence.keys(), ...staleEvidence,
    "foreign", "annotated", "incomplete tag", "npm", "settling", "active", "merge still settling", "missing merge time",
    "PR reference", "main pin", "PR pin", "equivalent tag", "different tree", "detached merge", "changed tag", "old delivery"]) {
    await t.test(scenario, async () => withAdapter(async f => {
      if (scenario === "crash journal") {
        const previous = structuredClone(f.receipt);
        const next = structuredClone(f.receipt);
        next.artifactId++;
        const oldHead = "3".repeat(40);
        previous.candidate.headSha = oldHead;
        f.state.comments.push({ user: { login: "github-actions[bot]" }, body: "<!-- pm-ops-refresh-v1\n" + JSON.stringify({
          number: f.pr.number, branch: f.pr.head.ref, oldHead, previousDigest: releaseDigest(JSON.stringify(previous)), previous, next,
        }) + "\n-->" });
        f.receipt.artifactId = next.artifactId;
      }
      const sha = f.pr.merge_commit_sha!, tag = f.c.tag, ref = "refs/tags/" + tag;
      f.state.main = scenario === "merge is main" ? sha : "9".repeat(40);
      if (scenario === "different tree") f.state.tree = "4".repeat(40);
      if (scenario === "merge still settling") f.pr.merged_at = new Date(cutoff - publicationSettleMs + 1).toISOString();
      if (scenario === "missing merge time") f.pr.merged_at = null;
      process.env.TRIGGER_SHA = scenario === "old delivery" ? sha : f.state.main;
      process.env.RETIRE_UNPUBLISHED = "true";
      const prHead = "7".repeat(40);
      const putativePin = { name: "consumer.yml", type: "file" };
      const transport = globalThis.fetch;
      const snapshotBranch = { branch: f.pr.head.ref, head: f.c.headSha };
      const branchHeads = [snapshotBranch];
      let tagReads = 0, mainReads = 0, dispatchReads = 0, compareReads = 0, pinReads = 0, restores = 0, retireMainReads = 0;
      const push = join(f.root, "tag-push");
      let recovering = false, recoveryTagReads = 0;
      const interrupted = ["unsettled recovery", "tag recreated during recovery"].includes(scenario);
      const rejected = ["lease rejected", "push transport failed"].includes(scenario) || definitiveRejections.has(scenario);
      const rulesLifted = join(f.root, "tag-rules-lifted");
      const manualBeforeAbsence = scenario === "manual restore before absence write";
      const crash = ["crash absence", "crash legacy", "crash journal", "manual restore before absence write"].includes(scenario);
      const postDelete = ["PR appeared after delete", "pin appeared after delete", "main moved after delete",
        "fork became unreadable after delete", "inventory unavailable after delete", "restored ref differs",
        "restored object is annotated", "restored SHA differs", "restore POST failed"].includes(scenario) || publicationRaces.has(scenario);
      const staleAfterProbes = ["main moved between retirement reads", "main unreadable between retirement reads"].includes(scenario);
      const mainAdvancesAfterProbes = staleAfterProbes || scenario === "Release appeared then main moved";
      const planMarker = "<!-- pm-ops-orphan-tag-removal-v1\n";
      const abortMarker = "<!-- pm-ops-orphan-tag-removal-abort-v1\n";
      const absenceMarker = "<!-- pm-ops-orphan-tag-removal-absent-v1\n";
      let manuallyRestored = false;
      let failedWrite: string | undefined;
      const absenceWriteFailsDuringCompensation = scenario === "Release appeared and absence write failed";
      if (scenario === "crash legacy") f.control.failWriteAt = 4;
      else if (scenario === "crash journal") f.control.failWriteAt = 3;
      else if (crash || interrupted || absenceWriteFailsDuringCompensation) f.control.failWriteAt = 2;
      if (scenario === "unconfirmed delete plan") f.control.ignoreComment = true;
      globalThis.fetch = async (input, init) => {
        const path = String(input);
        const attemptedDelete = existsSync(push);
        const deleted = attemptedDelete && (!rejected || existsSync(rulesLifted));
        if (deleted && !restores && path.startsWith("https://registry.npmjs.org/") && path.endsWith("/" + f.c.version)) {
          if (scenario === "npm appeared after delete") return Response.json({ version: f.c.version });
          if (scenario === "npm read failed after delete") return new Response("{}", { status: 503 });
        }
        if (deleted && !restores && path.endsWith("/releases/tags/" + tag)) {
          if (["Release appeared after delete", "Release appeared then main moved", "Release appeared and absence write failed"].includes(scenario)) {
            return Response.json({ tag_name: tag });
          }
          if (scenario === "Release read failed after delete") return new Response("{}", { status: 503 });
        }
        if (path.endsWith("/git/refs") && init?.method === "POST") {
          assert.equal(deleted, true);
          assert.deepEqual(JSON.parse(String(init.body)), { ref, sha });
          if (scenario === "restore POST failed") {
            assert.ok(f.state.comments.some(comment => comment.body.startsWith(absenceMarker)), "absence is durable before attempting restoration");
          }
          restores++;
          return scenario === "restore POST failed" ? new Response("{}", { status: 403 }) : Response.json({});
        }
        if (path.endsWith("/git/ref/heads/main")) {
          mainReads++;
          if ((scenario === "main moved during replan" && mainReads === 2) || (scenario === "main moved before push" && mainReads === 3)) {
            return Response.json({ object: { sha: prHead } });
          }
          if (scenario === "main moved after delete" && deleted && !restores) return Response.json({ object: { sha: prHead } });
          if (scenario === "main unreadable before push" && mainReads === 3) return new Response("{}", { status: 404 });
          if (mainAdvancesAfterProbes && deleted && !restores && ++retireMainReads === 2) {
            return scenario === "main unreadable between retirement reads" ? new Response("{}", { status: 404 }) : Response.json({ object: { sha: prHead } });
          }
        }
        if (path.endsWith("/git/ref/tags/" + tag)) {
          tagReads++;
          if (manuallyRestored) return Response.json({ ref, object: { type: "commit", sha } });
          if (attemptedDelete && scenario === "rule rejected with missing tag") return new Response("{}", { status: 404 });
          if ((attemptedDelete && scenario === "rule rejected with unreadable tag")
            || (deleted && scenario === "tag unreadable after delete")) return new Response("{}", { status: 503 });
          const recreated = scenario === "tag recreated during recovery" ? recovering && ++recoveryTagReads > 1
            : conflicts.has(scenario);
          if ((deleted && recreated) || (attemptedDelete && scenario === "rule rejected with foreign tag")) {
            return Response.json({ ref, object: { type: "commit", sha: scenario === "tag recreated at same SHA" ? sha : prHead } });
          }
          if (deleted) {
            if (!restores || scenario === "restore POST failed") return new Response("{}", { status: 404 });
            return Response.json({ ref: scenario === "restored ref differs" ? "refs/tags/foreign" : ref,
              object: { type: scenario === "restored object is annotated" ? "tag" : "commit",
                sha: scenario === "restored SHA differs" ? prHead : sha } });
          }
          if (scenario === "tag disappeared" && tagReads === 2) return new Response("{}", { status: 404 });
          if (scenario === "incomplete tag") return Response.json({ ref, object: null });
          return Response.json({ ref, object: { type: scenario === "annotated" ? "tag" : "commit",
            sha: scenario === "foreign" || (scenario === "changed tag" && tagReads > 1) ? f.c.headSha : sha } });
        }
        if (path.includes("/compare/")) {
          compareReads++;
          if (scenario === "detached merge") return Response.json({ status: "diverged" });
        }
        if (path.endsWith("/git/ref/tags/v2026.11.6") && scenario === "equivalent tag") return Response.json({ object: { sha } });
        if (path.includes("/releases?")) {
          if (scenario === "unreadable releases" || (deleted && scenario === "Release inventory failed after delete")) return Response.json([{}]);
          const draft = scenario === "draft" || (deleted && ["draft appeared after delete", "draft and foreign tag after delete"].includes(scenario));
          return Response.json(draft ? [{ tag_name: tag, draft: true }] : []);
        }
        if (path.includes("/actions/runs?branch=" + tag)) {
          dispatchReads++;
          if (scenario === "unreadable dispatch inventory") return new Response("{}", { status: 404 });
          const status = scenario === "active" ? "in_progress" : "completed";
          const at = new Date(cutoff - publicationSettleMs + Number(scenario === "settling")).toISOString();
          return Response.json({ workflow_runs: ["active", "settling", "completed"].includes(scenario) ? [{ status, updated_at: at }] : [] });
        }
        if (path.includes("/pulls?state=open&per_page")) {
          if (scenario === "unreadable PR") return Response.json([{ title: "Test", body: null, head: { ref: "work" }, base: { ref: "main" } }]);
          if (deleted && scenario === "inventory unavailable after delete") return Response.json({});
          const fork = ["fork 404", "fork readable"].includes(scenario) || (deleted && scenario === "fork became unreadable after delete");
          const otherTag = new Map([["longer PR tag", ref + "0"], ["dotted PR tag", ref + ".1"], ["prefixed PR tag", "x" + tag]]).get(scenario);
          const reference = scenario === "PR reference" || punctuation.has(scenario) || (deleted && ["PR appeared after delete", "restored ref differs",
            "restored object is annotated", "restored SHA differs", "restore POST failed"].includes(scenario));
          const hasPr = fork || reference || otherTag || ["PR pin", "same repo absent directory"].includes(scenario);
          const suffix = scenario === "PR appeared after delete" ? ". Next sentence." : punctuation.get(scenario) ?? "";
          return Response.json(hasPr ? [{ number: 55, title: "Test", body: reference ? "Depends on " + ref + suffix : otherTag ?? null,
            head: { ref: "work", sha: prHead, repo: { full_name: fork ? "fork/package" : f.c.repository } }, base: { ref: "main" } }] : []);
        }
        if (path.includes("/contents/.github/workflows?")) {
          if (path.endsWith(prHead) && (["fork 404", "same repo absent directory"].includes(scenario)
            || scenario === "fork became unreadable after delete")) return new Response("{}", { status: 404 });
          if (scenario === "no workflow directory") return new Response("{}", { status: 404 });
          if (scenario === "unreadable pin inventory") return Response.json({ entries: [] });
          if (scenario === "truncated pin inventory") return Response.json(Array.from({ length: 1_000 }, () => putativePin));
          if (scenario === "unnamed workflow") return Response.json([{}]);
          if (scenario === "workflow symlink") return Response.json([{ ...putativePin, type: "symlink" }]);
          const pin = ["main pin", "missing pin", "unpinned workflow"].includes(scenario) || (scenario === "PR pin" && path.endsWith(prHead)) || (scenario === "pin appeared after delete" && deleted);
          return Response.json(pin ? [putativePin] : []);
        }
        if (path.includes("/contents/.github/workflows/consumer.yml?")) {
          pinReads++;
          const pinnedTag = scenario === "unpinned workflow" ? tag + "-2" : tag;
          return scenario === "missing pin" ? new Response("{}", { status: 404 }) : Response.json({
            content: Buffer.from(`jobs:
  release:
    uses: ${f.c.repository}/${f.c.workflow}@${pinnedTag}`).toString("base64"), encoding: "base64",
          });
        }
        if (path.endsWith("/git/matching-refs/heads/release/")) return Response.json(
          branchHeads.map(({ branch, head }) => ({ ref: "refs/heads/" + branch, object: { sha: head } })));
        if (init?.method && init.method !== "GET") {
          const body = JSON.parse(String(init.body)) as { body?: string };
          if (body.body?.startsWith(planMarker)) assert.equal(attemptedDelete, false, "plan is persisted before deletion");
          else if (body.body?.startsWith(absenceMarker)) assert.equal(deleted, true, "absence is recorded only after the delete");
          else if (body.body?.startsWith(abortMarker)) assert.equal(attemptedDelete, true, "only an attempted deletion can be aborted");
          else {
            assert.equal(deleted, true, "removal must precede receipt retirement");
            assert.ok(f.state.comments.some(comment => comment.body.startsWith(planMarker)), "a durable plan must precede the terminal receipt");
          }
        }
        const response = await transport(input, init);
        if (response.status === 404 && init?.method && init.method !== "GET") {
          failedWrite = (JSON.parse(String(init.body)) as { body?: string }).body;
        }
        return response;
      };
      f.state.registry = scenario === "npm";
      const git = join(f.root, "git");
      const mockPush = (status: number) => writeFileSync(git, `#!/bin/sh
printf 'push\n' >> "$RELEASE_FIXTURE/tag-push-count"
printf '%s\n' "$@" > "$RELEASE_FIXTURE/tag-push"
${status === 1 && definitiveRejections.has(scenario) ? "printf '!\\t:" + ref + "\\t[remote rejected] (ruleset)\\n'" : ""}
exit ${status}
`, { mode: 0o755 });
      mockPush(scenario === "push transport failed" ? 2 : Number(rejected));
      const allowed = allowedScenarios.includes(scenario);
      if (crash || interrupted) {
        const activeBody = f.pr.body;
        await assert.rejects(runReleaseContinuation("probe"), scenario === "crash legacy" ? /refused PATCH.*404/ : /refused POST.*404/);
        assert.equal(existsSync(push), true);
        assert.doesNotMatch(readFileSync(join(f.root, "output"), "utf8"), /removed_tag_sha/);
        const lateCrash = scenario === "crash legacy" || scenario === "crash journal";
        assert.ok(failedWrite?.includes(lateCrash ? "pm-ops-retired-candidate-v1" : absenceMarker), "the intended write failed");
        assert.equal(f.state.comments.some(comment => comment.body.startsWith(absenceMarker)), lateCrash);
        assert.equal(f.pr.body, activeBody);
        f.control.failWriteAt = 0;
        process.env.RETIRE_UNPUBLISHED = "false";
        await assert.rejects(runReleaseContinuation("probe"), /orphan tag retirement is pending/);
        process.env.RETIRE_UNPUBLISHED = "true";
        if (manualBeforeAbsence) rmSync(push); // Recreate the exact ref before the absence record exists.
        recovering = true;
        if (scenario === "unsettled recovery") Object.assign(f.pr, { merged_at: null });
      }
      if (allowed || scenario === "old delivery") {
        assert.match(await probeOutput(f), allowed ? /action=retire\nretired=true/ : /action=retire\nretired=false/);
      } else {
        const reason = staleEvidence.includes(scenario) ? /retirement evidence changed before removal/
          : refusedEvidence.get(scenario) ?? /Git tag exists/;
        await assert.rejects(runReleaseContinuation("probe"), reason);
      }
      if (staleEvidence.includes(scenario)) assert.equal(tagReads, 2, "plan and replan must read the live tag separately");
      if (scenario === "merge is main") assert.equal(compareReads, 0, "the current main SHA already proves ancestry");
      if (["merge still settling", "missing merge time"].includes(scenario)) assert.equal(dispatchReads, 0, "no later dispatch can prove an unsettled merge");
      if (scenario === "unpinned workflow") assert.equal(pinReads, 3, "a different tag in a workflow does not block retirement");
      assert.equal(existsSync(push), allowed || postDelete || interrupted || conflicts.has(scenario) || rejected || staleAfterProbes);
      assert.equal(restores, Number(postDelete));
      if (existsSync(push)) {
        const args = readFileSync(push, "utf8").trimEnd().split("\n");
        assert.deepEqual(args.slice(-5), ["push", "--porcelain", `--force-with-lease=${ref}:${sha}`, `https://github.com/${f.c.repository}.git`, ":" + ref]);
      }
      if (allowed) {
        const probe = readFileSync(join(f.root, "output"), "utf8");
        assert.match(probe, new RegExp(`^removed_tag_sha=${sha}$`, "m"));
        assert.equal(f.state.comments.filter(comment => comment.body.startsWith(absenceMarker)).length, 1,
          "the confirmed absence is recorded once before the receipt retires");
        const retired = scenario === "crash journal" ? f.state.comments.at(-1)!.body : f.pr.body!;
        assert.ok(retired.includes(`Removed orphan tag ${tag} at ${sha}.`));
        await snapshotFromProbe(probe);
        const snapshotFile = join(f.root, "pm-ops-release-retirement.json");
        const tagFile = join(f.root, "pm-ops-release-retirement-tag.json");
        assert.deepEqual(JSON.parse(readFileSync(snapshotFile, "utf8")), [snapshotBranch]);
        assert.deepEqual(JSON.parse(readFileSync(tagFile, "utf8")), { tag, sha });
        if (scenario === "later stranded branch") {
          const stranded = { branch: "release/2026.11.07", head: "4".repeat(40) };
          branchHeads.push(stranded);
          const writes = f.control.writes;
          const replay = await probeOutput(f);
          assert.match(replay, /^pending=false$/m);
          assert.doesNotMatch(replay, /^receipt=/m, "there is no active receipt for the later branch");
          rmSync(tagFile);
          await snapshotFromProbe(replay);
          assert.deepEqual(JSON.parse(readFileSync(snapshotFile, "utf8")), [snapshotBranch, stranded],
            "the later retirement must attest the exact stranded branch and head");
          assert.deepEqual(JSON.parse(readFileSync(tagFile, "utf8")), { tag, sha }, "the historical removal still has its own receipt");
          assert.equal(f.control.writes, writes);
        }
        if (crash) {
          const writes = f.control.writes;
          const replay = await probeOutput(f);
          assert.match(replay, new RegExp("^removed_tag_sha=" + sha + "$", "m"));
          assert.match(replay, /^pending=false$/m);
          assert.equal(f.control.writes, writes, "artifact replay must not rewrite a completed receipt");
          assert.equal(f.state.comments.filter(comment => comment.body.startsWith(planMarker)).length, 1, "retry reuses the plan");
          assert.equal(readFileSync(join(f.root, "tag-push-count"), "utf8"), manualBeforeAbsence ? "push\npush\n" : "push\n",
            "only a manually recreated tag without recorded absence can be deleted again");
          process.env.RETIRE_UNPUBLISHED = "false";
          assert.equal(await probeOutput(f), "pending=false\n", "ordinary reconciliation must not replay the operator artifact");
          assert.equal(f.control.writes, writes);
        }
      } else {
        const aborted = ["rule rejected with intact tag", "replan after verified abort"].includes(scenario) || (postDelete && !scenario.startsWith("restored ") && scenario !== "restore POST failed");
        const wrotePlan = postDelete || conflicts.has(scenario) || rejected || staleAfterProbes || scenario === "unconfirmed delete plan";
        const observedAbsence = postDelete || staleAfterProbes;
        assert.equal(f.state.comments.some(comment => comment.body.startsWith(absenceMarker)), observedAbsence && !absenceWriteFailsDuringCompensation);
        if (absenceWriteFailsDuringCompensation) assert.ok(failedWrite?.startsWith(absenceMarker));
        assert.equal(f.control.writes, interrupted ? 2 : Number(wrotePlan) + Number(aborted) + Number(observedAbsence));
        assert.doesNotMatch(readFileSync(join(f.root, "output"), "utf8"), /removed_tag/);
        assert.equal(parseCandidateReceipt(f.pr.body)?.artifactId, f.receipt.artifactId);
        if (wrotePlan || interrupted) {
          process.env.RETIRE_UNPUBLISHED = "false";
          if (aborted) {
            assert.ok(f.state.comments.some(comment => comment.body.startsWith(abortMarker)));
            assert.match(await probeOutput(f), /action=resume/);
            if (scenario === "replan after verified abort") {
              const firstAbort = f.state.comments.at(-1)!;
              rmSync(push);
              writeFileSync(rulesLifted, "");
              mockPush(0);
              process.env.RETIRE_UNPUBLISHED = "true";
              const replayTransport = globalThis.fetch;
              globalThis.fetch = async (input, init) => {
                if (existsSync(push) && String(input).includes("/comments?") && f.state.comments.at(-1) !== firstAbort
                  && f.state.comments.filter(comment => comment.body === firstAbort.body).length === 1) {
                  f.state.comments.push(firstAbort); // A stale abort cannot clear the new plan.
                }
                return replayTransport(input, init);
              };
              assert.match(await probeOutput(f), /action=retire\nretired=true/);
              const plans = f.state.comments.filter(comment => comment.body.startsWith(planMarker));
              assert.equal(plans.length, 2);
              assert.notEqual(plans[1].body, plans[0].body);
              assert.match(await probeOutput(f), new RegExp("^removed_tag_sha=" + sha + "$", "m"));
            }
          } else if (scenario !== "unconfirmed delete plan") {
            await assert.rejects(runReleaseContinuation("probe"), /orphan tag retirement is pending/);
            if (scenario === "restore POST failed") {
              manuallyRestored = true;
              process.env.RETIRE_UNPUBLISHED = "true";
              assert.match(await probeOutput(f), /^pending=true\naction=abort-removal\nretired=false\n/);
              assert.ok(f.state.comments.some(comment => comment.body.startsWith(abortMarker)));
              assert.equal(readFileSync(join(f.root, "tag-push-count"), "utf8"), "push\n");
              assert.deepEqual(parseCandidateReceipt(f.pr.body), f.receipt);
            }
          }
          if (interrupted) assert.equal(readFileSync(join(f.root, "tag-push-count"), "utf8"), "push\n", "a recovery must not repeat the tag delete");
        }
      }
    }));
  }
});

test("#404 a verified manual restore clears the pending removal so ordinary reconciliation can resume", async () => {
  await withAdapter(async f => {
    const sha = f.pr.merge_commit_sha!, tag = f.c.tag, ref = "refs/tags/" + tag;
    const identity = JSON.stringify({ receipt: releaseDigest(JSON.stringify(f.receipt)), tag, sha });
    const plan = "<!-- pm-ops-orphan-tag-removal-v1\n" + identity + "\n-->";
    const absence = "<!-- pm-ops-orphan-tag-removal-absent-v1\n" + identity + "\n-->";
    const abortMarker = "<!-- pm-ops-orphan-tag-removal-abort-v1";
    // The deleting run recorded its confirmed observation that the exact tag was absent.
    f.state.comments.push({ user: { login: "github-actions[bot]" }, body: plan });
    f.state.comments.push({ user: { login: "github-actions[bot]" }, body: absence });
    process.env.RETIRE_UNPUBLISHED = "true";
    const transport = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const path = String(input);
      // The operator recreated the exact lightweight ref at the journaled SHA.
      if (path.endsWith("/git/ref/tags/" + tag)) return new Response(JSON.stringify({ ref, object: { type: "commit", sha } }), { status: 200 });
      if (path.includes("/pulls?state=open&per_page")) return Response.json([]);
      if (path.includes("/contents/.github/workflows?")) return Response.json([]);
      return transport(input, init);
    };
    // An old delivery leaves the plan untouched for a current-main run.
    process.env.TRIGGER_SHA = "9".repeat(40);
    const writes = f.control.writes;
    assert.match(await probeOutput(f), /action=abort-removal\n/);
    assert.equal(f.control.writes, writes, "an old delivery must not record the abort");
    assert.equal(f.state.comments.filter(comment => comment.body.startsWith(abortMarker)).length, 0,
      "the pending removal survives an old delivery");
    process.env.TRIGGER_SHA = f.e.triggerSha;
    const restoredTransport = globalThis.fetch;
    let mainUnreadable = false;
    globalThis.fetch = async (input, init) => {
      const path = String(input);
      if (path.includes("/contents/.github/workflows?")) f.state.main = "9".repeat(40);
      if (mainUnreadable && path.endsWith("/git/ref/heads/main") && f.state.main !== f.e.triggerSha) {
        return new Response("{}", { status: 404 });
      }
      return restoredTransport(input, init);
    };
    for (const unreadable of [false, true]) {
      mainUnreadable = unreadable;
      f.state.main = f.e.triggerSha;
      assert.match(await probeOutput(f), /^pending=true\naction=abort-removal\nretired=false\n/);
      assert.equal(f.state.main, "9".repeat(40), "main advanced during the tag reference probes");
      assert.equal(f.control.writes, writes, "a stale or unreadable main must leave the plan pending");
    }
    globalThis.fetch = restoredTransport;
    f.state.main = f.e.triggerSha;
    assert.match(await probeOutput(f), /action=abort-removal\n/);
    assert.doesNotMatch(readFileSync(join(f.root, "output"), "utf8"), /^pending=false$/m, "the receipt stays active");
    assert.equal(f.state.comments.filter(comment => comment.body.startsWith(abortMarker)).length, 1, "the run records the abort itself");
    assert.equal(existsSync(join(f.root, "tag-push")), false, "a verified manual restore is never deleted again");
    assert.equal(parseCandidateReceipt(f.pr.body ?? "")?.artifactId, f.receipt.artifactId, "the receipt is not retired");
    process.env.RETIRE_UNPUBLISHED = "false";
    assert.match(await probeOutput(f), /action=publish\n/);
    assert.equal(f.state.comments.filter(comment => comment.body === plan).length, 1, "the durable plan record is preserved");
  });
});

test("operator retirement refuses a publication journal with an incomplete closing marker", async () => {
  const f = remoteFixture();
  const attemptedAt = "2026-11-06T04:00:00.000Z";
  f.state.comments.push({
    user: { login: "github-actions[bot]" }, created_at: attemptedAt,
    body: "<!-- pm-ops-publication-v1\n" + JSON.stringify({ candidate: releaseDigest(JSON.stringify(f.c)), attemptedAt }) + "\nBAD",
  });
  await assert.rejects(inspectCandidate(f.receipt, { ...f.options, retireUnpublished: true }, f.api, f.registry), /Verify the attempt identity and timestamp/);
  assertIntentRetained(f);
});

test("operator retirement requires a fresh exact-version 404 after the latest durable publish attempt", async t => {
  const lastAttempt = Date.parse("2026-11-06T04:15:00Z");
  const boundary = lastAttempt + publicationSettleMs;
  const clock = t.mock.method(Date, "now", () => boundary + 1);
  for (const [scenario, message] of [
    ["settled", null],
    ["settling", /Wait until more than 10 minutes/],
    ["present", /version exists on npm\. Verify provenance/],
    ["outage", /registry check failed\. Rerun/],
    ["empty", /registry check failed\. Rerun/],
  ] as const) await withAdapter(async f => {
    process.env.RETIRE_UNPUBLISHED = "true";
    const addAttempt = (recordedAt: number, createdAt: number) => f.state.comments.push({
      user: { login: "github-actions[bot]" }, created_at: new Date(createdAt).toISOString(),
      body: "<!-- pm-ops-publication-v1\n" + JSON.stringify({
        candidate: releaseDigest(JSON.stringify(f.c)), commit: f.pr.merge_commit_sha, attemptedAt: new Date(recordedAt).toISOString(),
      }) + "\n-->",
    });
    addAttempt(lastAttempt - 60_000, lastAttempt);
    addAttempt(lastAttempt - 120_000, lastAttempt - 120_000);
    clock.mock.mockImplementation(() => scenario === "settling" ? boundary - 1 : boundary + 1);
    const transport = globalThis.fetch;
    let reads = 0;
    globalThis.fetch = async (url, init) => {
      if (String(url) !== `https://registry.npmjs.org/${f.c.packageName}/${f.c.version}`) return transport(url, init);
      assert.ok(f.calls.some(call => call.path.includes("/comments?")), "the registry read follows journal discovery");
      reads++;
      clock.mock.mockImplementation(() => boundary + 1);
      if (scenario === "empty") return new Response("null");
      return transport(url, init);
    };
    f.state.registry = scenario === "present";
    f.state.registryUnavailable = scenario === "outage";
    if (message) {
      await assert.rejects(runReleaseContinuation("probe"), message, scenario);
      assertIntentRetained(f);
    } else {
      await runReleaseContinuation("probe");
      assert.deepEqual(parseCandidateReceipt(f.pr.body, true), f.receipt);
      assert.match(readFileSync(join(f.root, "output"), "utf8"), /pending=false\naction=retire/);
      assert.equal(f.control.writes, 2, "only the retirement comment and receipt update");
      assert.ok(!existsSync(join(f.root, "hooks")));
    }
    assert.equal(reads, 1);
  });
});

test("three journaled publish calls retire only after the late final attempt settles", async t => {
  const first = Date.parse("2026-11-06T04:00:00Z");
  const last = first + 2 * publicationSettleMs;
  const clock = t.mock.method(Date, "now", () => first);
  await withAdapter(async f => {
    await assert.rejects(runReleaseContinuation("retry-attempt"), /Publish retry is not admitted/);
    for (const [mode, time] of [["attempt", first], ["retry-attempt", first + 30_000], ["retry-attempt", last]] as const) {
      clock.mock.mockImplementation(() => time);
      await runReleaseContinuation(mode);
      f.state.comments.at(-1)!.created_at = new Date(time).toISOString();
    }
    assert.equal(f.state.comments.length, 3);
    f.state.comments.push({ user: { login: "github-actions[bot]" }, body: "<!-- pm-ops-orphan-tag-removal-v1\n" + JSON.stringify({
      receipt: releaseDigest(JSON.stringify(f.receipt)), tag: f.c.tag, sha: f.pr.merge_commit_sha,
    }) + "\n-->" });
    await assert.rejects(runReleaseContinuation("retry-attempt"), /Publish retry is not admitted/);
    f.state.comments.pop();
    const latestRecord = f.state.comments.at(-1)!;
    const savedBody = latestRecord.body;
    const writes = f.control.writes;
    latestRecord.body = savedBody.slice(0, -4);
    await assert.rejects(runReleaseContinuation("retry-attempt"), /Publish retry is not admitted/);
    latestRecord.body = savedBody;
    const trigger = process.env.TRIGGER_SHA;
    process.env.TRIGGER_SHA = f.c.baseSha;
    await assert.rejects(runReleaseContinuation("retry-attempt"), /Publish retry is not admitted/);
    process.env.TRIGGER_SHA = trigger;
    process.env.GITHUB_RUN_ATTEMPT = "2";
    await assert.rejects(runReleaseContinuation("retry-attempt"), /Publish retry is not admitted/);
    process.env.GITHUB_RUN_ATTEMPT = "1";
    f.pr.body = retiredCandidateBody(f.receipt, "Retired");
    await assert.rejects(runReleaseContinuation("retry-attempt"), /Publish retry is not admitted/);
    f.pr.body = candidateBody(f.receipt);
    assert.equal(f.control.writes, writes);

    process.env.RETIRE_UNPUBLISHED = "true";
    clock.mock.mockImplementation(() => last + publicationSettleMs - 1);
    await assert.rejects(runReleaseContinuation("probe"), /latest publish attempt/);
    assert.deepEqual(parseCandidateReceipt(f.pr.body), f.receipt);
    assert.equal(f.control.writes, writes);
    clock.mock.mockImplementation(() => last + publicationSettleMs + 1);
    assert.match(await probeOutput(f), /^pending=false\naction=retire\nretired=true\n/);
    assert.deepEqual(parseCandidateReceipt(f.pr.body, true), f.receipt);
  });
});

test("approval selects exact-head protected workflow runs across pages without a CI name assumption", async () => {
  const f = remoteFixture(); f.pr.state = "open"; f.pr.merged = false;
  const approved: string[] = [];
  const data = [Array.from({ length: 100 }, (_, id) => ({ id, name: "Different name", head_sha: f.c.headSha, event: "pull_request", status: "completed", conclusion: "success" })),
    [{ id: 201, name: "Build package", head_sha: f.c.headSha, event: "pull_request", status: "waiting", conclusion: null },
      { id: 202, name: "Build package", head_sha: "foreign", event: "pull_request", status: "waiting", conclusion: null },
      { id: 203, name: "CI", head_sha: f.c.headSha, event: "pull_request", status: "waiting", conclusion: null },
      { id: 204, name: "Build package", head_sha: f.c.headSha, event: "workflow_dispatch", status: "waiting", conclusion: null },
      { id: 205, name: "Build package", head_sha: f.c.headSha, event: "pull_request", status: "completed", conclusion: "success" },
      { id: 206, name: "Build package", head_sha: f.c.headSha, event: "pull_request", status: "completed", conclusion: "action_required" }]];
  const api: ReleaseApi = async (path, method) => {
    if (method === "POST") { approved.push(path); return {}; }
    if (path.includes("/actions/runs?")) return { workflow_runs: data[path.endsWith("page=1") ? 0 : 1] };
    return f.pr;
  };
  await approveRequiredWorkflowRuns(42, f.c.headSha, f.c.repository, api, () => ({ runs: ["201", "202", "204", "205", "206"] }));
  assert.deepEqual(approved, [201, 206].map(id => `repos/${f.c.repository}/actions/runs/${id}/approve`));
  Object.assign(f.pr.user, { login: "human" }); await assert.rejects(approveRequiredWorkflowRuns(42, f.c.headSha, f.c.repository, api), /Untrusted approval/);
});

test("required workflow URLs are bound to the exact repository and required issuer", () => {
  const saved = process.env.GITHUB_REPOSITORY; process.env.GITHUB_REPOSITORY = "example/package";
  try {
    const f = protectionFixture();
    f.nodes[0].checkSuite!.workflowRun = { url: "https://github.com/example/package/actions/runs/42223979312" };
    assert.deepEqual(requiredProtection(42, f.head, f.run, true).runs, ["42223979312"]);
    f.nodes[0].checkSuite!.app!.databaseId = 99; assert.deepEqual(requiredProtection(42, f.head, f.run, true).runs, []);
    f.nodes[0].checkSuite!.app!.databaseId = 7;
    for (const url of ["https://github.com/other/package/actions/runs/1", "https://github.com/example/package/actions/runs/NaN", "https://github.com/example/package/actions/runs/99999999999999999999999"]) {
      f.nodes[0].checkSuite!.workflowRun.url = url; assert.throws(() => requiredProtection(42, f.head, f.run, true), /Untrusted required workflow/);
    }
  } finally { if (saved === undefined) delete process.env.GITHUB_REPOSITORY; else process.env.GITHUB_REPOSITORY = saved; }
});

test("native operator retirement preserves evidence and approval mode uses protected run discovery", async () => {
  await withAdapter(async f => {
    process.env.RETIRE_UNPUBLISHED = "true";
    const data = JSON.parse(readFileSync(join(f.root, "protection.json"), "utf8"));
    data.data.repository.pullRequest.commits.nodes[0].commit.statusCheckRollup.contexts.nodes[0].conclusion = "SKIPPED";
    writeFileSync(join(f.root, "protection.json"), JSON.stringify(data));
    await assert.rejects(runReleaseContinuation("verify"), /Publication requires/);
    f.state.comments.push({ user: { login: "github-actions[bot]" }, body: '<!-- pm-ops-post-hook-v1\n{}\n-->' });
    await assert.rejects(runReleaseContinuation("probe"), /retirement refused/);
    f.state.comments.splice(0);
    await runReleaseContinuation("probe");
    assert.equal(parseCandidateReceipt(f.pr.body), null);
    assert.match(readFileSync(join(f.root, "output"), "utf8"), /pending=false\naction=retire/);
    f.refresh(); delete process.env.RETIRE_UNPUBLISHED; f.pr.state = "open"; f.pr.merged = false;
    process.env.RELEASE_COMMIT = f.c.headSha;
    const transport = globalThis.fetch;
    globalThis.fetch = async (url, init) => String(url).includes("/actions/runs?head_sha=") ? new Response('{"workflow_runs":[]}') : transport(url, init);
    await runReleaseContinuation("approve");
  });
});

/** Configure authoritative open or squash-merged PR metadata consistently. */
function setMergeState(f: ReturnType<typeof remoteFixture>, merged: boolean): void {
  f.pr.merged = merged; f.pr.state = merged ? "closed" : "open";
  f.pr.merged_at = merged ? "2026-11-06T04:00:00Z" : null;
  f.pr.merge_commit_sha = merged ? f.e.pr.mergedSha : null;
}

/** Prove a retired receipt stays absent and permits a fresh verified-run stamp. */
async function freshPreparation(f: ReturnType<typeof remoteFixture> & { root: string }): Promise<{ version: string; configDigest: string }> {
  writeFileSync(join(f.root, "output"), ""); await runReleaseContinuation("probe");
  assert.equal(readFileSync(join(f.root, "output"), "utf8"), "pending=false\n");
  await runReleaseContinuation("stamp");
  return JSON.parse(readFileSync(join(f.root, ".github/pm-release-candidate.json"), "utf8")) as { version: string; configDigest: string };
}

test("trusted API fixture holds a pending PR past the old deadline, then recovers a token-suppressed merge and one publication", async () => {
  const f = remoteFixture();
  f.pr.merged = false; f.pr.state = "open"; f.state.checks = ["PENDING"];
  f.state.main = f.c.baseSha;
  for (const time of ["2026-11-06T05:00:00Z", "2026-11-06T06:00:00Z"]) {
    f.options.now = time;
    assert.equal((await f.inspect()).action, "pending");
  }
  assert.ok(f.calls.every(call => call.method === "GET"));
  f.pr.merged = true; f.pr.state = "closed"; f.state.checks = ["SUCCESS"]; f.state.main = f.e.mainSha;
  assert.equal((await f.inspect()).action, "publish");
  f.state.registry = true;
  assert.equal((await f.inspect()).action, "recover");
  f.state.tag = f.e.pr.mergedSha; f.state.release = true;
  for (let delivery = 0; delivery < 3; delivery++) assert.equal((await f.inspect()).action, "complete");
});

test("adapter refuses forks, foreign branches, changed heads, stale run artifacts and unavailable live evidence", async () => {
  for (const mutate of [
    (f: ReturnType<typeof remoteFixture>) => { f.pr.head.repo.full_name = "foreign/package"; },
    (f: ReturnType<typeof remoteFixture>) => { f.pr.head.ref = "feature/test"; },
    (f: ReturnType<typeof remoteFixture>) => { f.pr.head.sha = "0".repeat(40); },
    (f: ReturnType<typeof remoteFixture>) => { f.artifact.expired = true; },
    (f: ReturnType<typeof remoteFixture>) => { f.artifact.workflow_run.id = 99; },
    (f: ReturnType<typeof remoteFixture>) => { f.run.event = "pull_request"; },
    (f: ReturnType<typeof remoteFixture>) => { f.state.registryUnavailable = true; },
    (f: ReturnType<typeof remoteFixture>) => { f.state.checks = ["SKIPPED"]; },
    (f: ReturnType<typeof remoteFixture>) => { f.state.pkgName = "foreign-package"; },
  ]) { const f = remoteFixture(); mutate(f); await assert.rejects(f.inspect()); assert.ok(f.calls.every(call => call.method === "GET")); }
});

test("receipt parser binds one valid artifact and refuses malformed, ambiguous or absent records", () => {
  const f = remoteFixture();
  assert.deepEqual(parseCandidateReceipt(candidateBody(f.receipt)), f.receipt);
  assert.equal(parseCandidateReceipt("ordinary release PR"), null);
  for (const body of [candidateBody(f.receipt) + candidateBody(f.receipt), candidateBody({ ...f.receipt, artifactId: 0 })]) assert.throws(() => parseCandidateReceipt(body));
});

/** Native contents-read policy and GraphQL rollup fixture, with no administration endpoint available. */
function protectionFixture() {
  const head = "b".repeat(40);
  const branch = { name: "main", protected: true, protection: { enabled: true, required_status_checks: {
    enforcement_level: "everyone", contexts: ["CI", "legacy"], checks: [{ context: "CI", app_id: 7 as number | null }, { context: "legacy", app_id: null as number | null }],
  } } };
  const nodes: { __typename: string; name?: string; context?: string; detailsUrl?: string; targetUrl?: string; status?: string; conclusion?: string | null; state?: string | null; isRequired: boolean; checkSuite?: { app: { databaseId: number } | null; workflowRun?: { url: string } | null } }[] = [
    { __typename: "CheckRun", name: "CI", status: "COMPLETED", conclusion: "SUCCESS", isRequired: true, checkSuite: { app: { databaseId: 7 } } },
    { __typename: "StatusContext", context: "legacy", state: "SUCCESS", isRequired: true },
  ];
  const pr = { headRefOid: head, baseRefName: "main", reviewDecision: "APPROVED" as string | null, commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { contexts: { totalCount: 2, pageInfo: { hasNextPage: false }, nodes } } } }] } };
  const response = { errors: undefined as unknown[] | undefined, data: { repository: { pullRequest: pr } } };
  const state = { rules: [] as unknown }, calls: string[][] = [];
  const run = (args: string[]) => {
    calls.push(args);
    if (args[1] === "repos/example/package/branches/main") return JSON.stringify(branch);
    if (args[1] === "repos/example/package/rules/branches/main") return JSON.stringify(state.rules);
    assert.equal(args[1], "graphql"); assert.ok(!args.some(arg => /branchProtectionRule|requiredStatusChecks/.test(arg)));
    assert.ok(args.some(arg => arg.includes("databaseId"))); return JSON.stringify(response);
  };
  return { head, branch, nodes, pr, response, state, calls, run, read: () => requiredProtection(42, head, run) };
}

test("native protection reader requires every context and issuer at the exact head and refuses truncated policy evidence", () => {
  const previous = process.env.GITHUB_REPOSITORY; process.env.GITHUB_REPOSITORY = "example/package";
  try {
    const f = protectionFixture();
    assert.deepEqual(f.read(), { states: ["SUCCESS", "SUCCESS"], review: "APPROVED" });
    f.nodes[0].checkSuite!.app!.databaseId = 99; assert.deepEqual(f.read().states, ["MISSING", "SUCCESS"]);
    f.nodes[0].checkSuite!.app!.databaseId = 7; f.nodes[0].status = "QUEUED"; assert.equal(f.read().states[0], "PENDING");
    f.nodes[0].status = "COMPLETED"; f.nodes[0].conclusion = "SKIPPED"; assert.equal(f.read().states[0], "SKIPPED");
    f.pr.reviewDecision = "REVIEW_REQUIRED"; assert.equal(f.read().review, "REVIEW_REQUIRED");
    f.pr.reviewDecision = null; assert.equal(f.read().review, "");
    const contexts = f.pr.commits.nodes[0].commit.statusCheckRollup.contexts;
    contexts.pageInfo.hasNextPage = true; assert.throws(f.read, /incomplete/);
    contexts.pageInfo.hasNextPage = false; contexts.totalCount = 3; assert.throws(f.read, /incomplete/);
    contexts.totalCount = 2; f.pr.headRefOid = "0".repeat(40); assert.throws(f.read, /incomplete/);
  } finally { if (previous === undefined) delete process.env.GITHUB_REPOSITORY; else process.env.GITHUB_REPOSITORY = previous; }
});

test("live daily publication cap blocks an old candidate even when its version date is earlier", async () => {
  const f = remoteFixture(); f.state.publishedAt = "2026-11-06T02:00:00Z";
  await assert.rejects(f.inspect(), /Daily/);
  Object.assign(f.state, { publishedAt: "", npmPublishedAt: "2026-11-06T02:00:00Z" });
  await assert.rejects(f.inspect(), /Daily/);
});

test("a durable bot publication attempt refuses an absent registry result until live visibility reconciles", async () => {
  const f = remoteFixture();
  const body = `<!-- pm-ops-publication-v1\n${JSON.stringify({ candidate: releaseDigest(JSON.stringify(f.c)) })}\n-->`;
  f.state.comments.push({ user: { login: "human" }, body });
  assert.equal((await f.inspect()).action, "publish");
  f.state.comments.push({ user: { login: "github-actions[bot]" }, body });
  await assert.rejects(f.inspect(), /ambiguous/);
  Object.assign(f.state, { registry: true });
  assert.equal((await f.inspect()).action, "recover");
});

test("release workflow structure grants the reconcile probe the auto-merge mutation scope", () => {
  const { jobs } = parse(readFileSync(new URL("../.github/workflows/daily-release.yml", import.meta.url), "utf8"));
  const reconcile = jobs.reconcile;
  const probe = reconcile.steps.find((step: { id?: string }) => step.id === "probe");
  assert.match(probe?.run ?? "", /node "\$CONTINUATION_SCRIPT" probe\b/);
  assert.equal(reconcile.env.GH_TOKEN, "${{ github.token }}");
  assert.equal(reconcile.permissions["pull-requests"], "write");
  assert.equal(reconcile.permissions.contents, "write");
});

test("actual protected-PR request shell exits while CI is pending and never reads or sleeps on checks", () => {
  const root = mkdtempSync(join(tmpdir(), "release-request-"));
  try {
    const c = candidateFixture();
    const scripts = {
      git: `#!/bin/sh\ncase "$1" in\nrev-parse) if [ "$2" = HEAD ]; then echo '${c.headSha}'; else echo '${c.baseSha}'; fi ;;\nls-remote) [ -z "\${REMOTE_BRANCH_HEAD:-}" ] || printf '%s\\trefs/heads/release/2026.11.06\\n' "$REMOTE_BRANCH_HEAD" ;;\n      push) echo pushed >> "$REQUEST_FIXTURE/pushes"; echo "$*" >> "$REQUEST_FIXTURE/push-args"; case "$4" in :*) exit "\${DELETE_STATUS:-0}";; esac ;;\nesac\n`,
      gh: '#!/bin/sh\nif [ "$1 $2" = "pr create" ]; then echo https://example.invalid/pull/42; fi\nif [ "$1 $2" = "pr view" ] || [ "$1 $2" = "pr checks" ]; then echo pending >> "$REQUEST_FIXTURE/check-reads"; exit 1; fi\n',
      node: '#!/bin/sh\necho "$*" >> "$REQUEST_FIXTURE/transitions"\nif [ "$2" = retired-branch ]; then\n  [ "$RETIRED_BRANCH_VALID" = true ] || exit 7\n  echo "${RETIRED_BRANCH_DECISION:-allow}"\nfi\n',
      sleep: '#!/bin/sh\necho sleep >> "$REQUEST_FIXTURE/sleeps"\nexit 9\n',
    };
    for (const [name, source] of Object.entries(scripts)) { writeFileSync(join(root, name), source); chmodSync(join(root, name), 0o755); }
    const shared = parse(readFileSync(new URL("../.github/workflows/daily-release.yml", import.meta.url), "utf8")) as {
      jobs: { reconcile: { steps: { name: string; if?: string; run: string }[] }; request?: { steps: { name: string; run: string }[] }; release: { steps: { name: string; run: string }[] } };
    };
    const retirement = shared.jobs.reconcile.steps.find(step => step.name === "Record operator release retirement");
    assert.equal(retirement?.if, "inputs.retire-unpublished && steps.probe.outputs.pending == 'false' && (steps.probe.outputs.action == '' || steps.probe.outputs.retired == 'true')");
    assert.match(retirement?.run ?? "", /retirement-snapshot/);
    const steps = (shared.jobs.request ?? shared.jobs.release).steps;
    const request = steps.find(step => step.name === "Merge release metadata through protected PR")!.run;
    const submit = steps.find(step => step.name === "Request protected squash for verified candidate")!.run;
    const requestFile = join(root, "request.sh"); writeFileSync(requestFile, request);
    const requestEnv = {
      PATH: `${root}:/usr/bin:/bin`, REQUEST_FIXTURE: root, RELEASE_BASE_SHA: c.baseSha, RELEASE_BRANCH: "release/2026.11.06", RELEASE_PR_NUMBER: "",
      RELEASE_TAG: c.tag, REPO_NAME: "package", GITHUB_REPOSITORY: c.repository, GITHUB_OUTPUT: join(root, "output"), CONTINUATION_SCRIPT: "continuation.ts",
    };
    const result = spawnSync("bash", ["--noprofile", "--norc", requestFile], { encoding: "utf8", timeout: 2000, env: requestEnv });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const output = readFileSync(join(root, "output"), "utf8");
    assert.match(output, /pr_number=42/);
    const transition = /^transition=(.+)$/m.exec(output)?.[1];
    assert.equal(readFileSync(join(root, "transitions"), "utf8"), "continuation.ts record-request\n");
    const submitted = spawnSync("bash", ["--noprofile", "--norc"], { input: submit, encoding: "utf8", timeout: 2000, env: { ...requestEnv, RELEASE_TRANSITION: transition, RELEASE_PR_NUMBER: "42" } });
    assert.equal(submitted.status, 0, submitted.stderr);
    assert.match(readFileSync(join(root, "transitions"), "utf8"), /continuation.ts request/);
    for (const path of ["check-reads", "sleeps"]) assert.equal(existsSync(join(root, path)), false);
    for (const trusted of [true, false]) {
      writeFileSync(join(root, "pushes"), "");
      const retry = spawnSync("bash", ["--noprofile", "--norc", requestFile], { encoding: "utf8", timeout: 2000, env: { ...requestEnv, REMOTE_BRANCH_HEAD: c.headSha, RETIRED_BRANCH_VALID: String(trusted) } });
      assert.equal(retry.status, trusted ? 0 : 7, retry.stdout + retry.stderr);
      assert.equal(readFileSync(join(root, "pushes"), "utf8"), trusted ? "pushed\n" : "");
      assert.match(readFileSync(join(root, "transitions"), "utf8"), /retired-branch/);
    }
    const ref = "refs/heads/release/2026.11.06";
    const archive = `refs/heads/archive/release/2026.11.06/${c.headSha}`;
    const preserve = `push --force-with-lease=${archive}: origin ${c.headSha}:${archive}\n`;
    const deletion = `push --force-with-lease=${ref}:${c.headSha} origin :${ref}\n`;
    for (const deleteStatus of [0, 9]) {
      writeFileSync(join(root, "push-args"), "");
      const retry = spawnSync("bash", ["--noprofile", "--norc", requestFile], { encoding: "utf8", timeout: 2000, env: {
        ...requestEnv, REMOTE_BRANCH_HEAD: c.headSha, RETIRED_BRANCH_VALID: "true", RETIRED_BRANCH_DECISION: `archive ${archive}`, DELETE_STATUS: String(deleteStatus),
      } });
      assert.equal(retry.status, deleteStatus, retry.stdout + retry.stderr);
      assert.equal(readFileSync(join(root, "push-args"), "utf8"), preserve + deletion +
        (deleteStatus ? "" : `push --force-with-lease=${ref}: origin HEAD:${ref}\n`));
    }
  } finally { rmSync(root, scratchRemovalOptions); }
});

test("initial PR creation resumes only the exact owned head after an interrupted push", async () => {
  for (const defect of [
    "", "older closed PR", "foreign head", "missing stamp", "foreign committer", "existing PR", "ref moved", "ref missing", "published tag",
    "earlier retirement", "later retirement for another tag", "later retirement",
  ]) await withAdapter(async f => {
    const { c, root } = f;
    const olderPr = { ...f.pr, number: 31, body: "Prior release PR", merged: false, merge_commit_sha: null,
      head: { ...f.pr.head, sha: "d".repeat(40) } };
    const priorPrs = defect === "existing PR" ? [f.pr] : defect === "older closed PR" || defect.includes("retirement") ? [olderPr] : [];
    await runReleaseContinuation("stamp");
    const branch = f.pr.head.ref, ref = "refs/heads/" + branch;
    const shared = parse(readFileSync(new URL("../.github/workflows/daily-release.yml", import.meta.url), "utf8"));
    const request = shared.jobs.request.steps.find((step: { id?: string }) => step.id === "release_pr").run;
    const transport = join(root, "transport.mjs");
    const stamp = readFileSync(join(root, ".github/pm-release-candidate.json")).toString("base64");
    const bot = "github-actions[bot]";
    const identity = { name: bot, email: "41898282+github-actions[bot]@users.noreply.github.com", date: "2026-11-06T03:00:00Z" };
    const comparison = { status: "ahead", merge_base_commit: { sha: c.baseSha }, total_commits: 1, commits: [{
      sha: c.headSha, parents: [{ sha: c.baseSha }], author: { login: bot }, committer: { login: defect === "foreign committer" ? "human" : bot },
      commit: { author: identity, committer: identity, message: `Release package ${c.tag}` },
    }] };
    const previous = { ...f.receipt, candidate: { ...c, headSha: olderPr.head.sha,
      ...(defect === "later retirement for another tag" ? { version: "2026.11.5", tag: "v2026.11.05" } : {}) } };
    const journal = defect.includes("retirement") ? [{
      user: { login: bot },
      created_at: defect === "earlier retirement" ? "2026-11-06T02:59:59Z" : "2026-11-06T03:00:01Z",
      body: retiredCandidateBody(previous, `Retired unpublished release ${previous.candidate.tag} at the operator's explicit request.`),
    }] : [];
    const failedOperator = { ...f.run, id: 87, event: "workflow_dispatch", conclusion: "failure", run_started_at: "2026-11-06T03:30:00Z" };
    const responses = {
      "pulls/31": olderPr,
      "issues/31/comments?per_page=100&page=1": journal,
      "actions/runs/87/artifacts?per_page=100&page=1": { artifacts: [{
        name: "pm-ops-release-retirement-v1-1", expired: false, workflow_run: { id: 87, head_sha: c.baseSha },
      }] },
      [`compare/${c.baseSha}...${c.headSha}?per_page=100&page=1`]: comparison,
      [`compare/${c.baseSha}...${"d".repeat(40)}?per_page=100&page=1`]: null,
      [`contents/.github/pm-release-candidate.json?ref=${c.headSha}`]: defect === "missing stamp" ? null : { encoding: "base64", content: stamp },
      [`git/ref/heads/${branch}`]: defect === "ref missing" ? null : { object: { sha: defect === "ref moved" ? "d".repeat(40) : c.headSha } },
      "git/ref/heads/main": { object: { sha: c.baseSha } },
      [`actions/runs/${c.runId}/attempts/${c.runAttempt}`]: { ...f.run, id: c.runId },
      [`actions/runs/${c.runId}/attempts/${c.runAttempt}/jobs?per_page=100&page=1`]: { total_count: 1, jobs: [{
        name: "prepare", status: "completed", conclusion: "success", run_id: c.runId, head_sha: c.baseSha, steps: [{
          name: "Upload verified release", conclusion: "success", started_at: "2026-11-06T03:01:00Z", completed_at: "2026-11-06T03:02:00Z",
        }],
      }] },
      [`actions/runs/${c.runId}/artifacts?name=verified-daily-release-${c.headSha}&per_page=2`]: { total_count: 1, artifacts: [{
        ...f.artifact, created_at: "2026-11-06T03:01:30Z", workflow_run: { id: c.runId, head_sha: c.baseSha },
      }] },
      [`git/ref/tags/${c.tag}`]: defect === "published tag" ? { object: { sha: c.headSha } } : null,
    };
    writeFileSync(transport, `const responses = ${JSON.stringify(responses)};
      globalThis.fetch = async (input, init) => {
        if (init.method !== "GET") throw new Error("Unexpected synthetic write");
        const path = String(input).replace("https://api.github.com/repos/${c.repository}/", "");
        const data = path.startsWith("pulls?") ? ${JSON.stringify(priorPrs)}
          : path.startsWith("actions/workflows/") ? { workflow_runs: ${JSON.stringify(defect.includes("retirement") ? [failedOperator] : [])} }
          : path.startsWith("git/ref/tags/") ? responses[path] ?? null : responses[path];
        if (data === undefined) throw new Error("Unexpected synthetic read: " + path);
        return new Response(JSON.stringify(data), { status: data === null ? 404 : 200 });
      };`);
    const scripts = {
      git: `#!/bin/sh
case "$1" in
  fetch) [ "$2" = origin ] && [ "$3" = main ] ;;
  rev-parse) if [ "$2" = HEAD ]; then echo '${c.headSha}'; else echo '${c.baseSha}'; fi ;;
  ls-remote) if [ -f "$RELEASE_FIXTURE/head" ]; then printf '%s\\t${ref}\\n' "$(cat "$RELEASE_FIXTURE/head")"; fi ;;
  push) previous=$(cat "$RELEASE_FIXTURE/head" 2>/dev/null || :)
    [ "$2" = "--force-with-lease=${ref}:$previous" ] && [ "$3" = origin ] && [ "$4" = "HEAD:${ref}" ] || exit 9
    echo "$*" >> "$RELEASE_FIXTURE/pushes"
    echo '${c.headSha}' > "$RELEASE_FIXTURE/head" ;;
  *) exit 9 ;;
esac
`,
      gh: `#!/bin/sh
[ "$1 $2" = "pr create" ] || exit 9
[ "$(cat "$RELEASE_FIXTURE/head")" = '${c.headSha}' ] || exit 9
echo "$*" >> "$RELEASE_FIXTURE/creates"
if [ ! -f "$RELEASE_FIXTURE/allow-create" ]; then echo "Synthetic PR creation interruption" >&2; exit 7; fi
echo https://example.invalid/pull/42
`,
      node: `#!/bin/sh
if [ "$2" = record-request ]; then [ "$RELEASE_PR_NUMBER" = 42 ]; exit; fi
exec "$FIXTURE_NODE" --import "$RELEASE_FIXTURE/transport.mjs" "$@"
`,
    };
    for (const [name, source] of Object.entries(scripts)) {
      writeFileSync(join(root, name), source, { mode: 0o755 });
    }
    const run = () => spawnSync("bash", ["--noprofile", "--norc"], { input: request, encoding: "utf8", timeout: 5000,
      env: { ...process.env, RELEASE_PR_NUMBER: "", REPO_NAME: "package", CONTINUATION_SCRIPT: new URL("../scripts/release-continuation.ts", import.meta.url).pathname, FIXTURE_NODE: process.execPath },
    });
    const first = run();
    assert.equal(first.status, 7, first.stderr);
    assert.match(first.stderr, /Synthetic PR creation interruption/);
    assert.equal(readFileSync(join(root, "head"), "utf8").trim(), c.headSha);
    assert.equal(readFileSync(join(root, "output"), "utf8"), "");

    if (defect === "foreign head") writeFileSync(join(root, "head"), "d".repeat(40) + "\n");
    writeFileSync(join(root, "allow-create"), "");
    process.env.GITHUB_RUN_ATTEMPT = "2";
    const second = run();
    if (!["", "older closed PR", "earlier retirement", "later retirement for another tag"].includes(defect)) {
      assert.notEqual(second.status, 0, defect);
      assert.match(second.stderr, defect === "later retirement"
        ? /Initial release preparation predates a verified retirement for this release tag/
        : /Unverified retired release branch/, defect);
      assert.equal(readFileSync(join(root, "pushes"), "utf8").trim().split("\n").length, 1, defect);
      assert.equal(readFileSync(join(root, "creates"), "utf8").trim().split("\n").length, 1, defect);
      assert.equal(readFileSync(join(root, "output"), "utf8"), "", defect);
    } else {
      assert.equal(second.status, 0, second.stderr);
      assert.match(readFileSync(join(root, "output"), "utf8"), /pr_number=42\ntransition=request/);
      assert.equal(readFileSync(join(root, "creates"), "utf8").trim().split("\n").length, 2);
    }
  });
});

test("publication CLI refuses stale candidate, notes and changed ignored shipped bytes before any remote action", () => {
  const root = mkdtempSync(join(tmpdir(), "release-bytes-"));
  const handoff = join(root, "release-artifact"); mkdirSync(handoff);
  try {
    const c = candidateFixture(); c.packageSha256 = releaseDigest("original shipped bytes"); c.notesSha256 = releaseDigest("verified notes");
    const receipt = { candidate: c, artifactId: 20 };
    for (const scenario of ["candidate", "notes", "package"]) {
      writeFileSync(join(handoff, "candidate.json"), scenario === "candidate" ? "{}" : JSON.stringify(c));
      writeFileSync(join(handoff, "RELEASE_NOTES.md"), scenario === "notes" ? "changed notes" : "verified notes");
      writeFileSync(join(handoff, "package.tgz"), "changed ignored shipped bytes");
      const result = spawnSync(process.execPath, [new URL("../scripts/release-continuation.ts", import.meta.url).pathname, "verify"], { encoding: "utf8", env: {
        GITHUB_REPOSITORY: c.repository, RELEASE_CONFIG: "{}", CALLER_WORKFLOW: `${c.repository}/${c.workflow}@refs/heads/main`, RUNNER_TEMP: root,
        PUBLISHING_WORKFLOW_REF: "unbraind/pm-ops/.github/workflows/daily-release.yml@refs/heads/main", TRIGGER_SHA: "1".repeat(40), RELEASE_TIMEZONE: "Europe/Vienna", CANDIDATE_RECEIPT: JSON.stringify(receipt), GITHUB_OUTPUT: join(root, "output"),
        ...(process.env.NODE_V8_COVERAGE ? { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE } : {}),
      } });
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stderr, new RegExp(`Stale ${scenario === "notes" ? "release notes" : scenario === "package" ? "package artifact" : "candidate artifact"}`));
    }
  } finally { rmSync(root, scratchRemovalOptions); }
});

test("every executing transition rejects every handoff binding before remote reads or effects in all package modes", async () => {
  for (const mode of ["verify", "attempt", "post-hook", "complete"]) for (const kind of ["npm", "github-typescript", "rust"] as const) {
    for (const defect of ["candidate", "notes", "package", "integrity"] as const) await withAdapter(async f => {
      assert.equal(existsSync(join(f.root, ".git")), false);
      setHandoffPackageMode(f, kind);
      if (defect === "notes") writeFileSync(join(f.handoff, "RELEASE_NOTES.md"), "changed notes");
      if (defect === "package") {
        if (kind === "rust") f.c.packageSha256 = releaseDigest("not the canonical empty payload");
        else writeFileSync(join(f.handoff, "package.tgz"), "changed ignored shipped bytes");
      }
      if (defect === "integrity") f.c.packageIntegrity = `sha512-${Buffer.alloc(64).toString("base64")}`;
      writeFileSync(join(f.handoff, "candidate.json"), defect === "candidate" ? "{}" : JSON.stringify(f.c));
      process.env.CANDIDATE_RECEIPT = JSON.stringify(f.receipt);
      f.pr.body = candidateBody(f.receipt);
      await assert.rejects(runReleaseContinuation(mode), new RegExp("Stale " + ({ candidate: "candidate artifact", notes: "release notes", package: "package artifact", integrity: "package integrity" })[defect]));
      assert.equal(f.calls.length, 0, "a refused handoff must not reach a remote read");
      assert.equal(f.control.writes, 0);
      assert.equal(readFileSync(join(f.root, "output"), "utf8"), "");
      assert.equal(existsSync(join(f.root, "hooks")), false);
    });
  }
});

test("metadata probe plans while only measured handoffs admit execution for npm and GitHub-only packages", async () => {
  for (const kind of ["npm", "github-typescript", "rust"] as const) await withAdapter(async f => {
    setHandoffPackageMode(f, kind);
    writeFileSync(join(f.handoff, "candidate.json"), JSON.stringify(f.c));
    f.pr.body = candidateBody(f.receipt); process.env.CANDIDATE_RECEIPT = JSON.stringify(f.receipt);
    await runReleaseContinuation("verify");
    assert.match(readFileSync(join(f.root, "output"), "utf8"), /action=publish/);
    writeFileSync(join(f.handoff, "RELEASE_NOTES.md"), "changed notes");
    await runReleaseContinuation("probe");
    await assert.rejects(runReleaseContinuation("verify"), /Stale release notes/);
  });
});

/** An older owned release PR is distinct from its verified successor. */
function supersededPr(pr: ReturnType<typeof remoteFixture>["pr"]) {
  const old = structuredClone(pr);
  return { ...old, number: 41, state: "open", merged: false, head: { ...old.head, ref: "release/2026.11.05" } };
}

test("superseded closure re-reads both PR identities and names the successor while refusing foreign ownership", async () => {
  const f = remoteFixture(); f.pr.state = "open";
  const old = supersededPr(f.pr);
  const effects: { path: string; method: string; body: unknown }[] = [];
  const api: ReleaseApi = async (path, method = "GET", body) => {
    if (method !== "GET") { effects.push({ path, method, body }); if (method === "PATCH") Object.assign(old, body); return {}; }
    return path.endsWith("/42") ? f.pr : old;
  };
  await closeSuperseded([42, 41], 42, f.c.repository, api);
  assert.deepEqual(effects.map(effect => effect.body), [{ body: "Superseded by release PR #42." }, { body: retiredCandidateBody(f.receipt, "Superseded by release PR #42.") }, { state: "closed" }]);
  for (const mutate of [() => { old.head.repo.full_name = "foreign/package"; }, () => { old.head.ref = "feature/old"; }, () => { old.user.login = "human"; }]) {
    mutate(); effects.length = 0; await closeSuperseded([41], 42, f.c.repository, api); assert.equal(effects.length, 0);
  }
  const currentBody = f.pr.body;
  for (const body of ["owned but unverified", null]) {
    Object.assign(f.pr, { body });
    await assert.rejects(closeSuperseded([41], 42, f.c.repository, api), /successor receipt/);
  }
  Object.assign(f.pr, { body: currentBody });
  const untrustedApi: ReleaseApi = async () => ({ ...f.pr, user: { login: "human" } });
  await assert.rejects(closeSuperseded([41], 42, f.c.repository, untrustedApi), /successor/);
});

test("pilot schedules the shared workflow hourly and daily; empty reconciliation installs no project packages and no PR wait survives", () => {
  const file = (name: string) => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8");
  const pilot = parse(file("release.yml")) as { on: { schedule: { cron: string }[] }; jobs: { release: { uses: string; with: Record<string, string> } } };
  assert.equal(pilot.jobs.release.uses, "./.github/workflows/daily-release.yml");
  assert.deepEqual(pilot.on.schedule.map(s => s.cron), ["23 3 * * *", "41 * * * *"]);
  assert.ok(pilot.jobs.release.with["reconcile-only"].includes("github.event.schedule"));
  const shared = parse(file("daily-release.yml")) as { jobs: Record<string, { if: string; steps: { name: string; run?: string }[] }> };
  assert.ok(shared.jobs.prepare.if.includes("needs.reconcile.outputs.pending == 'false'"));
  assert.ok(shared.jobs.prepare.if.includes("!inputs.reconcile-only"));
  assert.ok(shared.jobs.audit.if.includes("!inputs.reconcile-only"));
  const reconcile = shared.jobs.reconcile.steps;
  const request = shared.jobs.request.steps;
  for (const current of [...reconcile, ...request]) assertNoNpmInstalls(current.run ?? "");
  assert.doesNotMatch(JSON.stringify(request), /1800|did not merge within 30 minutes|awaiting_approval/);
  assert.doesNotMatch(JSON.stringify(request.filter(current => current.name !== "Resolve eligible bot review threads")), /sleep /);
  const adapter = readFileSync(new URL("../scripts/release-continuation.ts", import.meta.url), "utf8");
  const durable = adapter.indexOf('await recordCandidateJournal(pr, repository, existing.receipt, receipt, superseded, supersededHeads, requestAttempt);');
  assert.ok(durable >= 0 && durable < adapter.indexOf('"--auto", "--squash"'));
  assert.ok(adapter.includes('"--match-head-commit", candidate.headSha'));
});

/** Leave the remote at its previously receipted head and the next run's handoff on disk. */
function previousRefreshHead(f: ReturnType<typeof remoteFixture>): string {
  setMergeState(f, false);
  f.state.main = f.c.baseSha;
  process.env.TRIGGER_SHA = f.state.main;
  const oldHead = "9".repeat(40);
  process.env.REMOTE_BRANCH_SHA = f.pr.head.sha = oldHead;
  f.pr.body = candidateBody({ artifactId: 18, candidate: { ...f.c, headSha: oldHead, runId: 8 } });
  return oldHead;
}

/** Read the exact handoff chosen through the workflow outputs. */
function outputReceipt(output: string): CandidateReceipt {
  return JSON.parse(output.match(/^receipt=(.*)$/m)![1]);
}

/** Recreate the prior dual-write format without changing the new journal behavior. */
function legacyRefreshBody(f: ReturnType<typeof remoteFixture>): string {
  const comment = f.state.comments.at(-1)!;
  const header = comment.body.split("\n")[0];
  const intent = JSON.parse(comment.body.split("\n")[1]);
  delete intent.previous;
  comment.body = header + "\n" + JSON.stringify(intent) + "\n-->";
  return comment.body + "\n" + f.pr.body;
}

for (const retire of [false, true]) test(`interrupted candidate refresh resumes after a pushed head (retire=${retire})`, async () => {
  await withAdapter(async f => {
    const oldHead = previousRefreshHead(f);
    const description = f.pr.body;
    await runReleaseContinuation("stage-refresh");
    assert.equal(parseCandidateReceipt(f.pr.body)?.candidate.headSha, oldHead);
    const [journal] = f.state.comments;
    for (const field of [oldHead, f.c.headSha, `"runId":${f.c.runId}`, `"artifactId":${f.receipt.artifactId}`]) assert.ok(journal.body.includes(field));
    assert.equal(f.pr.body, description);
    f.pr.head.sha = f.c.headSha; // The leased branch push landed.
    const transport = globalThis.fetch;
    globalThis.fetch = async (input, init) => String(input).includes("/comments?") ? new Response("{}", { status: 503 }) : transport(input, init);
    await assert.rejects(runReleaseContinuation("finish-refresh"), /GitHub API refused GET.*503/);
    Object.assign(globalThis, { fetch: transport });
    assert.equal(parseCandidateReceipt(f.pr.body)?.candidate.headSha, oldHead);
    assert.equal(existsSync(join(f.root, "merges")), false);

    process.env.GITHUB_RUN_ID = "11";
    process.env.RETIRE_UNPUBLISHED = String(retire);
    const output = await probeOutput(f);
    assert.ok(output.includes(retire ? "action=retire" : "action=pending"));
    assert.deepEqual(outputReceipt(output), f.receipt);
    if (retire) {
      assert.deepEqual(parseCandidateReceipt(f.state.comments.at(-1)!.body, true), f.receipt);
      assert.equal(f.pr.body, description);
      assert.doesNotMatch(output, /resume_refresh=true/);
      assert.equal(f.pr.state, "closed");
      assert.equal(existsSync(join(f.root, "merge-args")), false);
    } else {
      assert.equal(f.pr.body, description);
      assert.match(output, /resume_refresh=true/);
      writeFileSync(join(f.root, "output"), "");
      assert.match(await probeOutput(f), /resume_refresh=true/);
      process.env.CANDIDATE_RECEIPT = output.split("receipt=")[1].split("\n")[0];
      await runReleaseContinuation("resume-refresh");
      assert.match(readFileSync(join(f.root, "merge-args"), "utf8"), new RegExp("--match-head-commit " + f.c.headSha));
      writeFileSync(join(f.root, "output"), "");
      assert.doesNotMatch(await probeOutput(f), /resume_refresh/);
    }
  });
});

test("an interrupted refresh before push preserves a legacy or verified body and recognizes a third head", async () => {
  for (const legacy of [true, false]) await withAdapter(async f => {
    const oldHead = previousRefreshHead(f);
    if (legacy) f.pr.body = "Earlier bot release with no receipt";
    const previousBody = f.pr.body;
    await runReleaseContinuation("stage-refresh");
    const stagedBody = f.pr.body;
    f.pr.head.sha = "3".repeat(40);
    await assert.rejects(runReleaseContinuation("probe"), /outside the recorded/);
    assert.equal(f.pr.body, stagedBody);
    f.pr.head.sha = oldHead;
    process.env.RETIRE_UNPUBLISHED = "true";
    if (legacy) {
      assert.equal(await probeOutput(f), "pending=false\n");
      assert.equal(f.pr.body, previousBody);
    } else {
      assert.equal(await probeOutput(f), "pending=true\naction=wait-refresh\nretired=false\n");
      assert.equal(f.pr.state, "open");
      assert.equal(f.state.comments.length, 1);
      assert.equal(f.pr.body, previousBody);
    }
  });
});

test("refresh requires bot confirmation before a leased push and before accepting its replacement", async () => {
  await withAdapter(async f => {
    previousRefreshHead(f);
    const before = f.pr.body;
    f.control.ignoreComment = true;
    await assert.rejects(runReleaseContinuation("stage-refresh"), /Unconfirmed/);
    assert.equal(f.pr.body, before);
    f.control.ignoreComment = false;
    f.state.comments.length = 0;
    await runReleaseContinuation("stage-refresh");
    f.pr.body = legacyRefreshBody(f);
    f.pr.head.sha = f.c.headSha;
    const staged = f.pr.body;
    Object.assign(f.state.comments[0], { user: { login: "other" } });
    await assert.rejects(runReleaseContinuation("probe"), /Unconfirmed/);
    assert.equal(f.pr.body, staged);
    f.state.comments.length = 0;
    f.pr.body = before;
    await assert.rejects(runReleaseContinuation("finish-refresh"), /Prepared refresh receipt changed/);
    assert.equal(existsSync(join(f.root, "merges")), false);
  });
});

test("refresh merge verifies the artifact and re-reads head and receipt before asking for auto-merge", async () => {
  await withAdapter(async f => {
    previousRefreshHead(f);
    await runReleaseContinuation("stage-refresh");
    f.pr.head.sha = f.c.headSha;
    await probeOutput(f);
    const body = f.pr.body;
    writeFileSync(join(f.handoff, "package.tgz"), "other bytes");
    await assert.rejects(runReleaseContinuation("resume-refresh"), /package artifact/);
    writeFileSync(join(f.handoff, "package.tgz"), "verified bytes");
    f.pr.head.sha = "3".repeat(40);
    await assert.rejects(runReleaseContinuation("resume-refresh"), /verified head/);
    f.pr.head.sha = f.c.headSha;
    f.pr.body = candidateBody(f.receipt);
    const journal = f.state.comments.pop()!;
    await assert.rejects(runReleaseContinuation("resume-refresh"), /persistence/);
    f.state.comments.push(journal);
    assert.equal(existsSync(join(f.root, "merges")), false);
    f.pr.body = body;
    Object.assign(f.pr, { auto_merge: { merge_method: "squash" } });
    await runReleaseContinuation("resume-refresh");
    assert.equal(existsSync(join(f.root, "merges")), false);
    assert.equal(f.pr.body, body);
    writeFileSync(join(f.root, "output"), "");
    assert.deepEqual(outputReceipt(await probeOutput(f)), f.receipt);
  });
});

test("uninterrupted refresh finalizes only its staged handoff when the PR has appended notes", async () => {
  await withAdapter(async f => {
    previousRefreshHead(f);
    await runReleaseContinuation("stage-refresh");
    f.pr.body += "\nBot summary";
    const description = f.pr.body;
    f.pr.head.sha = f.c.headSha;
    process.env.ARTIFACT_ID = "21";
    await assert.rejects(runReleaseContinuation("finish-refresh"), /Prepared refresh receipt changed/);
    process.env.ARTIFACT_ID = "20";
    await runReleaseContinuation("finish-refresh");
    assert.equal(f.pr.body, description);
    assert.deepEqual(outputReceipt(await probeOutput(f)), f.receipt);
    assert.match(readFileSync(join(f.root, "merge-args"), "utf8"), / --auto --squash --match-head-commit /);
  });
});

test("a second main advance admits another preparation without leaving the former refresh marker", async () => {
  await withAdapter(async f => {
    previousRefreshHead(f);
    const description = f.pr.body;
    await runReleaseContinuation("stage-refresh");
    f.pr.head.sha = f.c.headSha;
    f.state.main = "7".repeat(40);
    const output = await probeOutput(f);
    assert.match(output, /pending=false\naction=refresh/);
    assert.deepEqual(outputReceipt(output), f.receipt);
    assert.equal(f.pr.body, description);
    assert.equal(existsSync(join(f.root, "merges")), false);
  });
});

/** Arm an open owned candidate whose prepared base has been left behind by live main. */
function armStaleCandidate(f: ReturnType<typeof remoteFixture>): void {
  setMergeState(f, false);
  f.state.main = "7".repeat(40);
  process.env.TRIGGER_SHA = f.state.main;
  Object.assign(f.pr, { auto_merge: { merge_method: "squash" } });
  process.env.RELEASE_CONFIG = JSON.stringify({ "reconcile-only": true });
}

/** Serve the caller workflow's bot dispatch history inside the synthetic remote boundary. */
function serveCallerHistory(runs: { id: number; actor: { login: string } }[]): { reads: string[] } {
  const transport = globalThis.fetch;
  const reads: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (init?.method !== "POST" && url.startsWith("https://api.github.com/") && url.includes("/actions/workflows/") && url.includes("/runs?")) {
      reads.push(url);
      const page = Number(new URL(url).searchParams.get("page"));
      return new Response(JSON.stringify({ total_count: runs.length, workflow_runs: runs.slice((page - 1) * 100, page * 100) }), { status: 200 });
    }
    return transport(input, init);
  };
  return { reads };
}

test("a reconcile-only refresh disarms the armed stale candidate, comments once and redispatches within the bound", async () => {
  await withAdapter(async f => {
    armStaleCandidate(f);
    assert.match(await probeOutput(f), /pending=false\naction=refresh/);
    const history = serveCallerHistory([]);
    await runReleaseContinuation("disarm-stale-candidate");
    assert.equal(readFileSync(join(f.root, "merge-args"), "utf8"), `pr merge 42 --repo ${f.c.repository} --disable-auto\n`);
    assert.equal(f.pr.auto_merge, null);
    const comments = f.state.comments.filter(comment => comment.body.includes("pm-ops-stale-candidate-disarm-v1"));
    assert.equal(comments.length, 1);
    assert.match(comments[0].body, new RegExp(`prepared base ${f.c.baseSha} is no longer live main ${"7".repeat(40)}`));
    const dispatches = f.calls.filter(call => call.path.endsWith("/dispatches"));
    assert.equal(dispatches.length, 1);
    assert.equal(dispatches[0].method, "POST");
    assert.deepEqual(dispatches[0].body, { ref: "main" });
    // The budget is counted the same way as the restart job: bot workflow_dispatch runs on the caller's main branch.
    assert.ok(history.reads.some(url => url.includes("event=workflow_dispatch") && url.includes("branch=main")));
    // A repeated reconciliation for the same prepared base and live main appends no second comment.
    await runReleaseContinuation("disarm-stale-candidate");
    assert.equal(f.state.comments.filter(comment => comment.body.includes("pm-ops-stale-candidate-disarm-v1")).length, 1);
    assert.equal(readFileSync(join(f.root, "merge-args"), "utf8"), `pr merge 42 --repo ${f.c.repository} --disable-auto\n`);
    assert.equal(f.calls.filter(call => call.path.endsWith("/dispatches")).length, 2);
  });
});

test("an exhausted dispatch budget keeps the stale candidate disarmed, never dispatches and fails reconciliation", async () => {
  await withAdapter(async f => {
    armStaleCandidate(f);
    const history = serveCallerHistory([1, 2].map(id => ({ id, actor: { login: "github-actions[bot]" } })));
    await assert.rejects(runReleaseContinuation("disarm-stale-candidate"), /2\/2 bot dispatches today/);
    assert.ok(history.reads.some(url => url.includes("event=workflow_dispatch") && url.includes("branch=main")));
    assert.equal(f.pr.auto_merge, null);
    assert.ok(f.state.comments.some(comment => comment.body.includes("pm-ops-stale-candidate-disarm-v1")));
    assert.ok(f.state.comments.some(comment => comment.body.includes(`prepared base ${f.c.baseSha} is no longer live main ${"7".repeat(40)}`)));
    assert.equal(f.calls.filter(call => call.path.endsWith("/dispatches")).length, 0);
  });
});

test("an unconfirmed disarm comment fails reconciliation before any dispatch while the candidate stays disarmed", async () => {
  await withAdapter(async f => {
    armStaleCandidate(f);
    serveCallerHistory([]);
    const transport = globalThis.fetch;
    let swallowed = 0;
    // The comment POST reports success, but the comment never becomes readable.
    globalThis.fetch = async (input, init) => {
      if (init?.method === "POST" && String(input).endsWith("/issues/42/comments")) {
        swallowed += 1;
        return new Response(JSON.stringify({ id: 1 }), { status: 201 });
      }
      return transport(input, init);
    };
    await assert.rejects(runReleaseContinuation("disarm-stale-candidate"), /Stale candidate disarm comment was not confirmed/);
    assert.equal(swallowed, 1);
    assert.equal(f.pr.auto_merge, null);
    assert.equal(f.state.comments.filter(comment => comment.body.includes("pm-ops-stale-candidate-disarm-v1")).length, 0);
    assert.equal(f.calls.filter(call => call.path.endsWith("/dispatches")).length, 0);
  });
});

test("an unreadable live main refuses the stale-candidate disarm before any write", async () => {
  await withAdapter(async f => {
    armStaleCandidate(f);
    serveCallerHistory([]);
    const transport = globalThis.fetch;
    // The main ref read finds nothing, so the disarm cannot prove main left the prepared base.
    globalThis.fetch = async (input, init) => init?.method !== "POST" && String(input).endsWith("/git/ref/heads/main")
      ? new Response(JSON.stringify({ message: "Not Found" }), { status: 404 })
      : transport(input, init);
    await assert.rejects(runReleaseContinuation("disarm-stale-candidate"), /Unreadable current main for stale candidate disarm/);
    assert.equal(f.pr.auto_merge?.merge_method, "squash");
    assert.equal(f.state.comments.length, 0);
    assert.equal(f.calls.filter(call => call.path.endsWith("/dispatches")).length, 0);
    assert.equal(existsSync(join(f.root, "merge-args")), false);
  });
});

test("a reconcile-only pending candidate never reaches the disarm and a merged or foreign head refuses it", async () => {
  await withAdapter(async f => {
    setMergeState(f, false);
    f.state.main = f.c.baseSha;
    process.env.TRIGGER_SHA = f.state.main;
    Object.assign(f.pr, { auto_merge: { merge_method: "squash" } });
    assert.match(await probeOutput(f), /pending=true\naction=pending/);
    process.env.RELEASE_CONFIG = JSON.stringify({ "reconcile-only": true });
    await runReleaseContinuation("disarm-stale-candidate");
    assert.equal(f.pr.auto_merge?.merge_method, "squash");
    assert.equal(f.state.comments.length, 0);
    assert.ok(f.calls.every(call => call.method === "GET"));
    assert.equal(f.control.writes, 0);
    assert.equal(existsSync(join(f.root, "merges")), false);
    f.state.main = "7".repeat(40);
    process.env.TRIGGER_SHA = f.state.main;
    setMergeState(f, true);
    await assert.rejects(runReleaseContinuation("disarm-stale-candidate"), /Stale candidate identity changed before disarm/);
    assert.equal(f.control.writes, 0);
    setMergeState(f, false);
    Object.assign(f.pr.head, { sha: "9".repeat(40) });
    await assert.rejects(runReleaseContinuation("disarm-stale-candidate"), /Stale candidate identity changed before disarm/);
    assert.equal(f.control.writes, 0);
    assert.equal(existsSync(join(f.root, "merges")), false);
  });
});

test("refresh refuses malformed or mismatched journals before writing the selected receipt", async () => {
  await withAdapter(async f => {
    const oldHead = previousRefreshHead(f);
    await runReleaseContinuation("stage-refresh");
    const start = f.pr.body = legacyRefreshBody(f), [journal] = f.state.comments;
    for (const bad of [start + start, start.slice(0, start.indexOf("\n-->")), start.replace('"number":42', '"number":43'),
      start.replace('"branch":"release/', '"branch":"other/'), start.replace(oldHead, "invalid"), start.replace('"artifactId":20', '"artifactId":0'),
      start.replace(f.c.repository, "other/repo"), start.replace(f.c.workflow, ".github/workflows/other.yml"),
      start.replace('"artifactId":18', '"artifactId":19'),
      journal.body + "\n" + start.slice(journal.body.length + 1).replace(oldHead, "6".repeat(40))]) {
      assert.notEqual(bad, start);
      f.pr.body = bad;
      await assert.rejects(runReleaseContinuation("probe"));
      assert.equal(f.pr.body, bad);
    }
    f.pr.body = start;
    journal.body += "edited comment";
    await assert.rejects(runReleaseContinuation("probe"), /Unconfirmed/);
    assert.equal(existsSync(join(f.root, "merges")), false);
  });
});

test("refresh staging validates the old receipt, lease and current preparation before recording intent", async () => {
  for (const defect of ["head", "prepared-head", "run", "attempt", "auto-merge", "merged", "receipt-head", "receipt-repo", "receipt-workflow"]) await withAdapter(async f => {
    const head = previousRefreshHead(f);
    if (defect === "head") process.env.REMOTE_BRANCH_SHA = f.c.headSha;
    if (defect === "prepared-head") process.env.VERIFIED_COMMIT = head;
    if (defect === "run") process.env.GITHUB_RUN_ID = "99";
    if (defect === "attempt") process.env.PREPARE_ATTEMPT = "2";
    if (defect === "auto-merge") Object.assign(f.pr, { auto_merge: {} });
    if (defect === "merged") f.pr.merged = true;
    if (defect === "receipt-head") f.pr.body = f.pr.body.replace(head, "7".repeat(40));
    if (defect === "receipt-repo") f.pr.body = f.pr.body.replace(f.c.repository, "other/repo");
    if (defect === "receipt-workflow") f.pr.body = f.pr.body.replace(f.c.workflow, ".github/workflows/other.yml");
    await assert.rejects(runReleaseContinuation("stage-refresh"), /identity changed/);
    assert.equal(f.control.writes, 0, defect);
  });
});

test("refresh tolerates an empty legacy body and refuses to finish if the journal disappeared", async () => {
  await withAdapter(async f => {
    previousRefreshHead(f);
    Object.assign(f.pr, { body: null });
    await runReleaseContinuation("stage-refresh");
    assert.equal(await probeOutput(f), "pending=false\n");
    writeFileSync(join(f.root, "output"), "");
    assert.equal(await probeOutput(f), "pending=false\n");
    f.state.comments.splice(0);
    f.pr.head.sha = f.c.headSha;
    await assert.rejects(runReleaseContinuation("finish-refresh"), /Prepared refresh receipt changed/);
  });
});

test("refresh recovery respects an intervening merge or close and refuses an unconfirmed replacement", async () => {
  await withAdapter(async f => {
    previousRefreshHead(f);
    await runReleaseContinuation("stage-refresh");
    const [journal] = f.state.comments;
    const active = candidateBody(f.receipt);
    f.pr.head.sha = f.c.headSha;
    await probeOutput(f);
    const promoted = f.pr.body;
    const other = { number: f.pr.number, branch: f.pr.head.ref, oldHead: f.c.headSha, previousDigest: releaseDigest(JSON.stringify(f.receipt)),
      next: { candidate: f.c, artifactId: 21 } };
    const header = journal.body.split("\n")[0];
    Object.assign(f.pr, { body: header + "\n" + JSON.stringify(other) + "\n-->\n" + active });
    await assert.rejects(runReleaseContinuation("resume-refresh"), /Unconfirmed/);
    Object.assign(f.pr, { body: promoted, state: "closed" });
    await assert.rejects(runReleaseContinuation("resume-refresh"), /closed before auto-merge/);
    Object.assign(f.pr, { merged: true });
    await runReleaseContinuation("resume-refresh");
    assert.equal(existsSync(join(f.root, "merges")), false);
  });
});

test("refresh staging detects auto-merge returning before the leased push", async () => {
  await withAdapter(async f => {
    previousRefreshHead(f);
    const fetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      if (init?.method === "POST" && String(input).endsWith("/comments")) Object.assign(f.pr, { auto_merge: {} });
      return fetch(input, init);
    };
    await assert.rejects(runReleaseContinuation("stage-refresh"), /receipt changed/);
    assert.equal(existsSync(join(f.root, "merges")), false);
  });
});

/** Stage a new artifact, simulate the leased push and let the scheduled probe promote it. */
async function promoteRefreshFixture(f: ReturnType<typeof remoteFixture> & { root: string }): Promise<void> {
  previousRefreshHead(f);
  await runReleaseContinuation("stage-refresh");
  Object.assign(f.pr.head, { sha: f.c.headSha });
  await probeOutput(f);
}

test("refresh recovers a late push while the probe is reading the still-unpushed journal", async () => {
  for (const legacy of [false, true, null]) for (const retire of [false, true]) await withAdapter(async f => {
    previousRefreshHead(f);
    if (legacy !== false) Object.assign(f.pr, { body: legacy ? "Legacy release PR awaiting preparation" : null });
    const oldBody = f.pr.body;
    await runReleaseContinuation("stage-refresh");
    const transport = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const response = await transport(input, init);
      if (String(input).includes("/comments?")) f.pr.head.sha = f.c.headSha;
      return response;
    };
    await assert.rejects(runReleaseContinuation("probe"), /receipt changed/);
    assert.equal(f.pr.body, oldBody);
    assert.equal(existsSync(join(f.root, "merges")), false);
    process.env.RETIRE_UNPUBLISHED = String(retire);
    assert.match(await probeOutput(f), retire ? /action=retire/ : /resume_refresh=true/);
    if (retire) assert.deepEqual(parseCandidateReceipt(f.state.comments.at(-1)!.body, true), f.receipt);
    assert.equal(f.pr.body, oldBody);
  });
});

test("refresh auto-merge refuses a stale or unreadable base at both request entry points", async () => {
  for (const mode of ["resume-refresh", "finish-refresh"]) for (const absent of [false, true]) await withAdapter(async f => {
    await promoteRefreshFixture(f);
    const transport = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      if (absent && String(input).endsWith("/git/ref/heads/main")) return new Response("null", { status: 404 });
      return transport(input, init);
    };
    Object.assign(f.state, { main: "6".repeat(40) });
    await assert.rejects(runReleaseContinuation(mode), /Release base advanced before auto-merge/);
    assert.equal(existsSync(join(f.root, "merges")), false);
    assert.deepEqual(JSON.parse(f.state.comments[0].body.split("\n")[1]).next, f.receipt);
  });
});

test("refresh keeps retry evidence until protected squash is active and replaces other merge methods", async () => {
  for (const method of [null, "merge", "rebase", "squash"]) await withAdapter(async f => {
    previousRefreshHead(f);
    await runReleaseContinuation("stage-refresh");
    Object.assign(f.pr, { auto_merge: method && { merge_method: method }, head: { ...f.pr.head, sha: f.c.headSha } });
    await probeOutput(f);
    const journaled = f.pr.body;
    f.control.ignoreMerge = method !== "squash";
    if (method === "merge" || method === "rebase") {
      f.control.ignoreDisable = true;
      await assert.rejects(runReleaseContinuation("resume-refresh"), /was not disabled/);
      assert.equal(f.pr.body, journaled);
      const onlyDisable = readFileSync(join(f.root, "merge-args"), "utf8");
      assert.match(onlyDisable, /--disable-auto/);
      assert.doesNotMatch(onlyDisable, / --auto /);
      f.control.ignoreDisable = false;
    }
    if (method !== "squash") {
      await assert.rejects(runReleaseContinuation("resume-refresh"), /squash auto-merge was not confirmed/);
      assert.equal(f.pr.body, journaled);
      assert.match(await probeOutput(f), /resume_refresh=true/);
    }
    Object.assign(f.control, { ignoreMerge: false });
    await runReleaseContinuation("resume-refresh");
    assert.equal(f.pr.auto_merge?.merge_method, "squash");
    assert.equal(f.pr.body, journaled);
    await runReleaseContinuation("resume-refresh");
    assert.equal(f.pr.body, journaled);
  });
});

test("refresh remains recoverable if squash is disabled immediately after its readback", async () => {
  await withAdapter(async f => {
    await promoteRefreshFixture(f);
    const description = f.pr.body;
    const transport = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const response = await transport(input, init);
      if (existsSync(join(f.root, "merge-args")) && String(input).endsWith("/pulls/42")) f.pr.auto_merge = null;
      return response;
    };
    await runReleaseContinuation("resume-refresh");
    assert.equal(f.pr.body, description);
    assert.equal(f.pr.auto_merge, null);
    writeFileSync(join(f.root, "output"), "");
    assert.match(await probeOutput(f), /resume_refresh=true/);
    Object.assign(globalThis, { fetch: transport });
    await runReleaseContinuation("resume-refresh");
    assert.deepEqual(f.pr.auto_merge, { merge_method: "squash" });
  });
});

test("refresh reuses the successful earlier preparation when request is rerun before or after push", async () => {
  for (const pushes of [0, 1]) await withAdapter(async f => {
    previousRefreshHead(f);
    await runReleaseContinuation("stage-refresh");
    if (pushes) {
      f.pr.head.sha = f.c.headSha;
      process.env.REMOTE_BRANCH_SHA = f.c.headSha;
    }
    process.env.GITHUB_RUN_ATTEMPT = "2";
    await runReleaseContinuation("stage-refresh");
    assert.equal(f.state.comments.length, pushes ? 1 : 2, "a rerun renews only a push lease that can still move the head");
    assert.equal(JSON.parse(f.state.comments.at(-1)!.body.split("\n")[1]).requestAttempt, pushes ? 1 : 2);
    assert.deepEqual(JSON.parse(f.state.comments.at(-1)!.body.split("\n")[1]).next, f.receipt);
    process.env.ARTIFACT_ID = "21";
    await assert.rejects(runReleaseContinuation("stage-refresh"), /Prepared refresh receipt changed/);
    process.env.ARTIFACT_ID = "20";
    const remoteHead = process.env.REMOTE_BRANCH_SHA!;
    const third = "6".repeat(40);
    process.env.REMOTE_BRANCH_SHA = third;
    Object.assign(f.pr.head, { sha: third });
    await assert.rejects(runReleaseContinuation("stage-refresh"), /outside the recorded/);
    process.env.REMOTE_BRANCH_SHA = remoteHead;
    Object.assign(f.pr.head, { sha: remoteHead });
    f.pr.head.sha = f.c.headSha;
    await runReleaseContinuation("finish-refresh");
    assert.equal(outputReceipt(await probeOutput(f)).candidate.runAttempt, 1);
    assert.equal(f.pr.auto_merge?.merge_method, "squash");
  });
});

test("refresh restages a confirmed transition after body loss and admits a new preparation on an advanced base", async () => {
  await withAdapter(async f => {
    previousRefreshHead(f);
    const oldBody = f.pr.body;
    await runReleaseContinuation("stage-refresh");
    Object.assign(f.pr, { body: oldBody, head: { ...f.pr.head, sha: f.c.headSha } });
    process.env.REMOTE_BRANCH_SHA = f.c.headSha;
    await runReleaseContinuation("stage-refresh");
    assert.equal(f.pr.body, oldBody);
    Object.assign(f.state, { main: "7".repeat(40) });
    const output = await probeOutput(f);
    assert.match(output, /action=refresh/);
    assert.deepEqual(outputReceipt(output), f.receipt);
    const replacement = { ...f.c, baseSha: f.state.main, headSha: "8".repeat(40) };
    process.env.VERIFIED_COMMIT = replacement.headSha;
    writeFileSync(join(f.handoff, "candidate.json"), JSON.stringify(replacement));
    await runReleaseContinuation("stage-refresh");
    assert.equal(f.state.comments.length, 2);
    assert.equal(f.pr.body, oldBody);
    assert.deepEqual(JSON.parse(f.state.comments[1].body.split("\n")[1]).next.candidate, replacement);
  });
  await withAdapter(async f => {
    const old = previousRefreshHead(f);
    await runReleaseContinuation("stage-refresh");
    f.pr.head.sha = f.c.headSha;
    process.env.REMOTE_BRANCH_SHA = f.c.headSha;
    const candidate = { ...f.c, baseSha: "7".repeat(40), headSha: "8".repeat(40) };
    process.env.VERIFIED_COMMIT = candidate.headSha;
    writeFileSync(join(f.handoff, "candidate.json"), JSON.stringify(candidate));
    await runReleaseContinuation("stage-refresh");
    Object.assign(f.pr.head, { sha: old });
    await assert.rejects(runReleaseContinuation("probe"), /outside the recorded/);
  });
});

test("refresh refuses journal authentication lost during staging or a changed body before merge", async () => {
  for (const stage of [true, false]) await withAdapter(async f => {
    previousRefreshHead(f);
    const transport = globalThis.fetch;
    if (stage) {
      globalThis.fetch = async (input, init) => String(input).includes("/comments?") ? new Response("[]") : transport(input, init);
      await assert.rejects(runReleaseContinuation("stage-refresh"), /Unconfirmed/);
      assert.equal(f.control.writes, 1);
    } else {
      await promoteRefreshFixture(f);
      globalThis.fetch = async (input, init) => {
        if (String(input).includes("/comments?")) Object.assign(f.pr, { body: candidateBody(f.receipt) });
        return transport(input, init);
      };
      await assert.rejects(runReleaseContinuation("resume-refresh"), /receipt changed/);
    }
    assert.equal(existsSync(join(f.root, "merges")), false);
  });
});

test("refresh leaves a confirmed merged receipt for publication when squash completes immediately", async () => {
  await withAdapter(async f => {
    await promoteRefreshFixture(f);
    const transport = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      if (existsSync(join(f.root, "merge-args"))) setMergeState(f, true);
      return transport(input, init);
    };
    await runReleaseContinuation("resume-refresh");
    assert.ok(f.pr.merged);
    assert.deepEqual(JSON.parse(f.state.comments[0].body.split("\n")[1]).next, f.receipt);
    f.state.main = process.env.TRIGGER_SHA = f.e.mainSha;
    writeFileSync(join(f.root, "output"), "");
    assert.deepEqual(outputReceipt(await probeOutput(f)), f.receipt);
  });
});

test("refresh confirms the journal still belongs to the selected candidate before admitting new preparation", async () => {
  await withAdapter(async f => {
    await promoteRefreshFixture(f);
    Object.assign(f.state, { main: "7".repeat(40) });
    const body = f.pr.body;
    const transport = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      if (String(input).endsWith("/git/ref/heads/main")) f.state.comments.splice(0);
      return transport(input, init);
    };
    await assert.rejects(runReleaseContinuation("probe"), /Unconfirmed/);
    assert.equal(f.pr.body, body);
  });
});

test("refresh staging retries reject auto-merge enabled during journal authentication", async () => {
  for (const phase of ["staged", "promoted", "late-push"]) await withAdapter(async f => {
    previousRefreshHead(f);
    const oldBody = f.pr.body;
    await runReleaseContinuation("stage-refresh");
    if (phase !== "staged") {
      f.pr.head.sha = f.c.headSha;
      process.env.REMOTE_BRANCH_SHA = f.c.headSha;
      if (phase === "promoted") await probeOutput(f);
      Object.assign(f.pr, { body: phase === "promoted" ? candidateBody(f.receipt) : oldBody });
    }
    const before = f.pr.body;
    const transport = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      if (String(input).includes("/comments?")) Object.assign(f.pr, { auto_merge: { merge_method: "squash" } });
      return transport(input, init);
    };
    await assert.rejects(runReleaseContinuation("stage-refresh"), /receipt changed/);
    assert.equal(f.pr.body, before);
    assert.equal(existsSync(join(f.root, "merges")), false);
  });
});

test("refresh preserves notes added before promotion and while submitting protected squash", async () => {
  for (const mode of ["finish-refresh", "resume-refresh"]) await withAdapter(async f => {
    previousRefreshHead(f);
    const before = "\n\nMaintainer note before promotion\n";
    const during = "\n\nReviewer note added during submission\n";
    await runReleaseContinuation("stage-refresh");
    const description = f.pr.body;
    f.pr.body += before;
    f.pr.head.sha = f.c.headSha;
    if (mode === "resume-refresh") await probeOutput(f);
    const transport = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      if (existsSync(join(f.root, "merge-args")) && !f.pr.body.includes(during)) {
        Object.assign(f.pr, { body: f.pr.body + during });
      }
      return transport(input, init);
    };
    await runReleaseContinuation(mode);
    assert.equal(f.pr.body, description + before + during);
    assert.deepEqual(outputReceipt(await probeOutput(f)), f.receipt);
  });
});

test("refresh confirmation refuses a replaced journal at the same verified head", async () => {
  for (const phase of ["before", "after"]) await withAdapter(async f => {
    await promoteRefreshFixture(f);
    const original = f.state.comments[0].body;
    const different = original.replace('"oldHead":"' + "9".repeat(40), '"oldHead":"' + "8".repeat(40))
      .replace('"headSha":"' + "9".repeat(40), '"headSha":"' + "8".repeat(40));
    assert.notEqual(different, original);
    const transport = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const changed = phase === "before" ? String(input).endsWith("/git/ref/heads/main") : existsSync(join(f.root, "merge-args"));
      if (changed) {
        const intent = JSON.parse(different.split("\n")[1]);
        intent.previousDigest = releaseDigest(JSON.stringify(intent.previous));
        f.state.comments[0].body = original.split("\n")[0] + "\n" + JSON.stringify(intent) + "\n-->";
      }
      return transport(input, init);
    };
    const description = f.pr.body;
    await assert.rejects(runReleaseContinuation("resume-refresh"), new RegExp("journal changed " + phase + " auto-merge"));
    assert.equal(existsSync(join(f.root, "merges")), phase === "after");
    assert.equal(f.pr.body, description);
  });
});

test("the probe recovers a merged release whose receipt disappeared during submission", async () => {
  for (const mode of ["resume-refresh", "request"]) await withAdapter(async f => {
    if (mode === "resume-refresh") await promoteRefreshFixture(f);
    else {
      setMergeState(f, false);
      Object.assign(f.state, { main: f.c.baseSha });
      Object.assign(f.pr, { body: "Original release notes" });
    }
    const transport = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      if (existsSync(join(f.root, "merge-args")) && !f.pr.merged) {
        setMergeState(f, true);
        Object.assign(f.pr, { body: mode === "request" ? null : "A maintainer edited the description" });
        Object.assign(f.state, { main: f.e.mainSha });
      }
      return transport(input, init);
    };
    await runReleaseContinuation(mode);
    assert.ok(f.pr.merged);
    assert.equal(parseCandidateReceipt(f.pr.body ?? ""), null);
    process.env.TRIGGER_SHA = f.e.mainSha;
    writeFileSync(join(f.root, "output"), "");
    const output = await probeOutput(f);
    assert.match(output, /action=publish/);
    assert.deepEqual(outputReceipt(output), f.receipt);
    if (mode === "resume-refresh") assert.match(f.pr.body, /A maintainer edited the description/);
  });
});

test("marker-free merged recovery ignores terminal bodies, other heads and untrusted comments", async () => {
  for (const defect of ["completed", "description-only", "human-completion", "other-head", "human"]) await withAdapter(async f => {
    await promoteRefreshFixture(f);
    setMergeState(f, true);
    f.state.main = process.env.TRIGGER_SHA = f.e.mainSha;
    const complete = `Daily release ${f.c.tag} published and reconciled at ${f.e.pr.mergedSha}.`;
    const body = ["completed", "description-only", "human-completion"].includes(defect) ? complete : "Ordinary notes";
    Object.assign(f.pr, { body });
    if (defect === "completed" || defect === "human-completion") {
      f.state.comments.push({ user: { login: defect === "completed" ? "github-actions[bot]" : "maintainer" }, body: complete });
    }
    if (defect === "other-head") Object.assign(f.pr.head, { sha: "7".repeat(40) });
    if (defect === "human") Object.assign(f.state.comments[0], { user: { login: "maintainer" } });
    const writes = f.control.writes;
    writeFileSync(join(f.root, "output"), "");
    const output = await probeOutput(f);
    if (defect === "description-only" || defect === "human-completion") assert.match(output, /action=publish/);
    else assert.equal(output, "pending=false\n");
    assert.equal(f.pr.body, body);
    assert.equal(f.control.writes, writes);
  });
});

test("exact-tag dispatch can resume a merged PR using its journaled receipt", async () => {
  await withAdapter(async f => {
    await promoteRefreshFixture(f);
    setMergeState(f, true);
    f.pr.body = "Maintainer notes";
    const merge = f.e.pr.mergedSha;
    assert.ok(merge);
    process.env.TRIGGER_SHA = "6".repeat(40);
    Object.assign(f.state, { main: process.env.TRIGGER_SHA });
    process.env.MERGED_SHA = merge;
    assert.match(await probeOutput(f), /action=resume/);
    const ref = `refs/tags/${f.c.tag}`;
    const fetch = globalThis.fetch;
    const dispatches: unknown[] = [];
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/workflows/release.yml/runs?")) return Response.json({ total_count: 0, workflow_runs: [] });
      if (url.endsWith("/git/ref/tags/" + f.c.tag)) return Response.json({ ref, object: { type: "commit", sha: merge } });
      if (url.endsWith("/workflows/release.yml/dispatches")) {
        dispatches.push(JSON.parse(String(init?.body)));
        return Response.json({});
      }
      return fetch(input, init);
    };
    await runReleaseContinuation("resume-merged");
    assert.deepEqual(dispatches, [{ ref, inputs: { "publication-commit": merge } }]);
    assert.equal(f.pr.body, "Maintainer notes");
  });
});

test("journaled refresh refuses an unrelated lease even when both description markers disappear", async () => {
  for (const body of [null, "Maintainer replaced the description", "terminal"]) await withAdapter(async f => {
    previousRefreshHead(f);
    await runReleaseContinuation("stage-refresh");
    Object.assign(f.pr, { body: body === "terminal" ? retiredCandidateBody(f.receipt, "Retired") : body });
    process.env.REMOTE_BRANCH_SHA = f.pr.head.sha = "7".repeat(40);
    const writes = f.control.writes;
    await assert.rejects(runReleaseContinuation("probe"), /outside the recorded/);
    await assert.rejects(runReleaseContinuation("stage-refresh"), /outside the recorded/);
    assert.equal(f.control.writes, writes);
    assert.equal(existsSync(join(f.root, "merges")), false);
  });
});

test("merged refresh selects the journaled live head even when the previous receipt remains", async () => {
  for (const retire of [false, true]) await withAdapter(async f => {
    previousRefreshHead(f);
    const oldBody = f.pr.body;
    await runReleaseContinuation("stage-refresh");
    setMergeState(f, true);
    f.pr.head.sha = f.c.headSha;
    f.pr.body = oldBody;
    f.state.main = process.env.TRIGGER_SHA = f.e.mainSha;
    process.env.RETIRE_UNPUBLISHED = String(retire);
    const output = await probeOutput(f);
    assert.match(output, retire ? /action=retire/ : /action=publish/);
    assert.deepEqual(JSON.parse(output.match(/^receipt=(.*)$/m)![1]), f.receipt);
  });
});

for (const mode of ["request", "finish-refresh", "resume-refresh"]) {
  test(`squash rejects a prior receipt restored during the live base lookup (${mode})`, async () => {
    await withAdapter(async f => {
      previousRefreshHead(f);
      const oldBody = f.pr.body;
      if (mode !== "request") await runReleaseContinuation("stage-refresh");
      f.pr.head.sha = f.c.headSha;
      f.pr.body = candidateBody(f.receipt);
      const transport = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const response = await transport(input, init);
        if (String(input).endsWith("/git/ref/heads/main")) f.pr.body = oldBody;
        return response;
      };
      await assert.rejects(runReleaseContinuation(mode), /receipt changed/i);
      assert.equal(existsSync(join(f.root, "merges")), false);
      assert.equal(f.pr.body, oldBody);
    });
  });
}

/** Put each squash entry point at the same live verified head. */
async function prepareSquashFixture(f: ReturnType<typeof remoteFixture> & { root: string }, mode: string): Promise<void> {
  if (mode === "request") {
    setMergeState(f, false);
    f.state.main = f.c.baseSha;
  } else await promoteRefreshFixture(f);
}

/** Inject a change while the last live-main read is in flight. */
function changeDuringFinalBaseRead(change: () => void): () => number {
  const transport = globalThis.fetch;
  let baseReads = 0;
  globalThis.fetch = async (input, init) => {
    const response = await transport(input, init);
    if (String(input).endsWith("/git/ref/heads/main") && ++baseReads === 2) change();
    return response;
  };
  return () => baseReads;
}

for (const mode of ["request", "finish-refresh", "resume-refresh"]) {
  test(`squash refuses a journal lost during the last base read (${mode})`, async () => {
    await withAdapter(async f => {
      await prepareSquashFixture(f, mode);
      const baseReads = changeDuringFinalBaseRead(() => f.state.comments.splice(0));
      await assert.rejects(runReleaseContinuation(mode), /persistence was not confirmed|journal changed/i);
      assert.equal(baseReads(), 2);
      assert.equal(existsSync(join(f.root, "merges")), false);
    });
  });
  test(`squash refuses main movement during final journal authentication (${mode})`, async () => {
    await withAdapter(async f => {
      await prepareSquashFixture(f, mode);
      let advanced = false, finalBaseRead = false;
      changeDuringFinalBaseRead(() => { finalBaseRead = true; });
      const transport = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const path = String(input);
        if (finalBaseRead && !advanced && path.includes("/issues/42/comments?")) {
          f.state.main = "7".repeat(40);
          advanced = true;
        }
        return transport(input, init);
      };
      await assert.rejects(runReleaseContinuation(mode), /base advanced/i);
      assert.equal(advanced, true);
      assert.equal(existsSync(join(f.root, "merges")), false);
    });
  });
  test(`squash binds the final notes, manifest and packed bytes (${mode})`, async () => {
    for (const [file, message] of [
      ["RELEASE_NOTES.md", /Stale release notes/], ["candidate.json", /Stale candidate artifact/],
      ["package.tgz", /Stale package artifact/],
    ] as const) await withAdapter(async f => {
      await prepareSquashFixture(f, mode);
      changeDuringFinalBaseRead(() => writeFileSync(join(f.handoff, file), "changed after preflight"));
      await assert.rejects(runReleaseContinuation(mode), message);
      assert.equal(existsSync(join(f.root, "merges")), false);
    });
  });
}

test("squash rechecks all journal pages together with the live base and PR", async () => {
  for (const change of ["none", "base", "journal", "different-journal", "cursor", "method", "receipt", "unreadable"]) await withAdapter(async f => {
    await promoteRefreshFixture(f);
    // Keep an authentic journal on page two and enough other comments to make page boundaries observable.
    f.state.comments.push(...Array.from({ length: 50 }, (_, index) => ({ user: { login: "maintainer" }, body: "note " + index })));
    const transport = globalThis.fetch;
    const pageReads: (string | null)[][] = [];
    globalThis.fetch = async (input, init) => {
      if (String(input).endsWith("/graphql")) {
        const { before0, before1 } = JSON.parse(String(init?.body)).variables;
        // Discover the older cursor on pr0, then fault the joint read of both pages.
        if (before1 === undefined) {
          pageReads.push([before0]);
          return transport(input, init);
        }
        pageReads.push([before0, before1]);
        if (change === "base") Object.assign(f.state, { main: "7".repeat(40) });
        if (change === "journal") f.state.comments[0].body = "Unjournaled";
        if (change === "different-journal") {
          const journal = f.state.comments[0], [prefix, json] = journal.body.split("\n");
          journal.body = prefix + "\n" + JSON.stringify({ ...JSON.parse(json), superseded: [43] }) + "\n-->";
        }
        if (change === "cursor") f.state.comments.shift();
        if (change === "method") Object.assign(f.pr, { auto_merge: { merge_method: "merge" } });
        if (change === "receipt") Object.assign(f.pr, { body: candidateBody(f.receipt) });
        if (change === "unreadable") return new Response(JSON.stringify({ data: { repository: {} }, errors: [{ message: "incomplete" }] }));
      }
      return transport(input, init);
    };
    if (change === "none") {
      await runReleaseContinuation("resume-refresh");
      assert.match(readFileSync(join(f.root, "merge-args"), "utf8"), /--auto --squash/);
    } else {
      await assert.rejects(runReleaseContinuation("resume-refresh"), /base advanced|persistence was not confirmed|journal (pages )?changed|auto-merge method changed|receipt changed|Unconfirmed|Unreadable release archive/i);
      assert.equal(existsSync(join(f.root, "merges")), false);
    }
    assert.deepEqual(pageReads, [[null], ["1"], [null, "1"]], change);
  });
});

test("staging refuses invalid handoff bytes before recording a branch lease", async () => {
  await withAdapter(async f => {
    previousRefreshHead(f);
    writeFileSync(join(f.handoff, "RELEASE_NOTES.md"), "changed");
    await assert.rejects(runReleaseContinuation("stage-refresh"), /Stale release notes/);
    assert.equal(f.control.writes, 0);
  });
});

test("squash refuses a different journal that names the same receipt", async () => {
  for (const boundary of ["entry", "final"]) await withAdapter(async f => {
    await prepareSquashFixture(f, "request");
    const transport = globalThis.fetch;
    let baseReads = 0, replaced = false;
    globalThis.fetch = async (input, init) => {
      const path = String(input);
      const replace = boundary === "entry" ? path.endsWith("/pulls/42") && f.state.comments.length > 0
        : path.endsWith("/git/ref/heads/main") && ++baseReads === 2;
      if (!replaced && replace) {
        const journal = f.state.comments[0], [marker, json] = journal.body.split("\n");
        journal.body = marker + "\n" + JSON.stringify({ ...JSON.parse(json), superseded: [43] }) + "\n-->";
        replaced = true;
      }
      return transport(input, init);
    };
    await assert.rejects(runReleaseContinuation("request"), /journal changed before auto-merge/);
    assert.equal(replaced, true);
    assert.equal(existsSync(join(f.root, "merges")), false);
  });
});

test("refresh recovery closes only prepared supersession targets across interruption boundaries", async () => {
  for (const phase of ["before-squash", "after-squash", "after-merge", "conflict", "operator", "stripped-journal", "advanced-target",
    "late-advanced-target", "stale-receipt", "stale-retirement-request", "request", "advanced-request", "changed-request-plan", "wrong-successor", "unqueued-successor",
    "advanced-resume", "legacy-unbound"]) await withAdapter(async f => {
    process.env.SUPERSEDED_PR_NUMBERS = "43";
    process.env.SUPERSEDED_PR_HEADS = JSON.stringify({ 43: "7".repeat(40) });
    await promoteRefreshFixture(f);
    if (phase === "after-merge") {
      setMergeState(f, true);
      f.state.main = process.env.TRIGGER_SHA = f.e.mainSha;
    } else if (!["before-squash", "advanced-resume", "unqueued-successor"].includes(phase)) Object.assign(f.pr, { auto_merge: { merge_method: "squash" } });
    const target = { ...f.pr, number: 43, state: "open", merged: false, merged_at: null,
      head: { ...f.pr.head, sha: "7".repeat(40) } };
    target.body = candidateBody({ candidate: { ...f.c, headSha: phase.startsWith("stale-") ? "6".repeat(40) : target.head.sha }, artifactId: 21 });
    if (["advanced-target", "advanced-request"].includes(phase)) target.head.sha = "8".repeat(40);
    if (phase === "legacy-unbound") {
      const journal = f.state.comments[0], [prefix, json] = journal.body.split("\n");
      const intent = JSON.parse(json);
      delete intent.supersededHeads;
      journal.body = prefix + "\n" + JSON.stringify(intent) + "\n-->";
      target.body = "Legacy unreceipted target";
    }
    const unrelated = { ...target, number: 44, body: phase === "conflict" ? target.body : "Unreceipted release PR" };
    const transport = globalThis.fetch;
    const mutations: { path: string; method: string }[] = [];
    let targetReads = 0;
    globalThis.fetch = async (input, init) => {
      const { pathname: path } = new URL(String(input));
      const method = init?.method ?? "GET";
      if (path.endsWith("/issues")) return new Response(JSON.stringify([f.pr, target, unrelated].map(pr => ({ ...pr, pull_request: { merged_at: pr.merged_at } }))));
      if (path.endsWith("/issues/43/comments") || path.endsWith("/issues/44/comments")) {
        if (method === "POST") mutations.push({ path, method });
        return new Response("[]");
      }
      if (path.endsWith("/pulls/43") || path.endsWith("/pulls/44")) {
        const pr = path.endsWith("/43") ? target : unrelated;
        if (pr === target && method === "GET" && ++targetReads === 2 && phase === "late-advanced-target") {
          pr.head.sha = "8".repeat(40);
          pr.body = "No stale receipt to protect the moved target";
        }
        if (method === "PATCH") {
          mutations.push({ path, method });
          Object.assign(pr, JSON.parse(String(init?.body)));
        }
        return new Response(JSON.stringify(pr));
      }
      return transport(input, init);
    };
    if (phase === "operator") process.env.RETIRE_UNPUBLISHED = "true";
    if (phase === "stripped-journal") {
      const api = globalThis.fetch;
      let successorJournalReads = 0, stripped = false;
      globalThis.fetch = async (input, init) => {
        if (String(input).includes("/issues/42/comments?") && ++successorJournalReads === 5) {
          f.state.comments.splice(0);
          stripped = true;
        }
        return api(input, init);
      };
      await assert.rejects(runReleaseContinuation("probe"), /Untrusted successor receipt/);
      assert.equal(stripped, true, "the journal must disappear at the closure boundary");
      assert.deepEqual(mutations, []);
      return;
    }
    if (["conflict", "operator"].includes(phase)) {
      await assert.rejects(runReleaseContinuation("probe"), /Multiple pending release intents/);
      assert.deepEqual(mutations, []);
      return;
    }
    if (phase === "stale-receipt" || phase === "advanced-target") {
      await assert.rejects(runReleaseContinuation("probe"), /Release receipt does not match its live head/);
      assert.deepEqual(mutations, []);
      return;
    }
    if (phase === "stale-retirement-request") {
      process.env.RELEASE_COMMIT = f.c.headSha;
      await assert.rejects(runReleaseContinuation("supersede"), (error: unknown) =>
        error instanceof Error && error.cause instanceof Error && error.cause.message === "Release receipt does not match the retirement head");
      assert.deepEqual(mutations, []);
      return;
    }
    if (["request", "advanced-request", "changed-request-plan", "wrong-successor", "unqueued-successor"].includes(phase)) {
      process.env.RELEASE_COMMIT = phase === "wrong-successor" ? "9".repeat(40) : f.c.headSha;
      if (phase === "changed-request-plan") process.env.SUPERSEDED_PR_HEADS = JSON.stringify({ 43: "8".repeat(40) });
      if (phase.endsWith("-successor")) await assert.rejects(runReleaseContinuation("supersede"), /Untrusted successor refresh/);
      else await runReleaseContinuation("supersede");
      assert.equal(target.state, phase === "request" ? "closed" : "open");
      assert.ok(phase === "request" ? mutations.length > 0 : mutations.length === 0);
      return;
    }
    const output = await probeOutput(f);
    assert.match(output, phase === "after-merge" ? /action=publish/ : /action=pending/);
    if (["before-squash", "advanced-resume"].includes(phase)) {
      assert.match(output, /resume_refresh=true/);
      assert.equal(target.state, "open");
      if (phase === "advanced-resume") target.head.sha = "8".repeat(40);
      await runReleaseContinuation("resume-refresh");
    }
    if (["advanced-resume", "late-advanced-target", "legacy-unbound"].includes(phase)) {
      assert.deepEqual(mutations, []);
      assert.equal(target.state, "open");
      return;
    }
    assert.equal(target.state, "closed");
    assert.match(target.body, /Superseded by release PR #42/);
    assert.ok(mutations.every(call => call.path.includes("/43")));
    assert.equal(unrelated.state, "open");
    const writes = mutations.length;
    await runReleaseContinuation("probe");
    assert.equal(mutations.length, writes);
  });
});

const receiptStates = ["open", "merged", "closed-unmerged"] as const;
const receiptLeases = ["none", "in-flight", "expired-unverified", "expired-verified"] as const;
const receiptArtifacts = ["available", "missing", undefined] as const;
const receiptHeads = ["H", "J"] as const;
const supersessionRecords = ["none", "number-only", "current", "source", "unrelated"] as const;
const mergeSha = "a".repeat(40);

/** Generate all observations of a receipt in the documented matrix. */
function receiptMatrix(number: number): ReceiptTransitionFacts[] {
  return receiptStates.flatMap(state => receiptHeads.flatMap(head => receiptLeases.flatMap(lease => receiptArtifacts.map(artifact => ({
    number, state, head: number + head, receiptHead: number + head, mergeSha: state === "merged" ? mergeSha : null,
    landedFrom: head === "J" ? [number + "H"] : [], lease, artifact,
  })))));
}

/** Construct a directed supersession record from one cell of the inventory matrix. */
function supersessionRecord(record: typeof supersessionRecords[number], other: ReceiptTransitionFacts) {
  switch (record) {
    case "none": return undefined;
    case "number-only": return {};
    case "current": return { [other.number]: other.head };
    case "source": return { [other.number]: other.number + "H" };
    case "unrelated": return { [other.number]: "outside the journal" };
  }
}

test("receipt transition matrix enumerates inventory, artifact recovery and release effects", () => {
  const refusals = { kind: "refuse", reason: "Multiple pending release intents; reconcile explicitly before admitting more work" };
  const noReceipt = { kind: "hold", reason: "no-receipt" };
  const byState = {
    open: { open: "both", merged: "right", "closed-unmerged": "left" },
    merged: { open: "left", merged: "neither", "closed-unmerged": "left" },
    "closed-unmerged": { open: "right", merged: "right", "closed-unmerged": "neither" },
  };
  const hold = { kind: "hold", reason: "staged-push", freshPreparation: false };
  const first = receiptMatrix(41), second = receiptMatrix(42);
  let rows = 0;
  for (const operator of [false, true]) {
    const probe = { operation: "probe", operator } as const;
    assert.deepEqual(decideReceiptTransition([], probe), noReceipt); rows++;
    for (const left of first) {
      const expected = !operator && left.state === "closed-unmerged" ? noReceipt : { kind: "leader", number: 41 };
      assert.deepEqual(decideReceiptTransition([left], probe), expected); rows++;
      for (const right of second) for (const leftRecord of supersessionRecords) for (const rightRecord of supersessionRecords) {
        const pair = [
          { ...left, supersededHeads: supersessionRecord(leftRecord, right) },
          { ...right, supersededHeads: supersessionRecord(rightRecord, left) },
        ];
        const rule = byState[left.state][right.state];
        const leftMatches = ["current", "source"].includes(leftRecord);
        const rightMatches = ["current", "source"].includes(rightRecord);
        let expected: object = refusals;
        if (!operator && left.state === "closed-unmerged" && right.state === "closed-unmerged") expected = noReceipt;
        else if (!operator && right.state === "closed-unmerged") expected = { kind: "leader", number: 41 };
        else if (!operator && left.state === "closed-unmerged") expected = { kind: "leader", number: 42 };
        else {
          const leftLeads = leftMatches && (!operator || left.state === "merged") && (rule === "left" || rule === "both");
          const rightLeads = rightMatches && (!operator || right.state === "merged") && (rule === "right" || rule === "both");
          if (leftLeads !== rightLeads) expected = { kind: "leader", number: leftLeads ? 41 : 42 };
        }
        assert.deepEqual(decideReceiptTransition(pair, probe), expected, JSON.stringify({ operator, pair }));
        rows++;
      }
    }
  }

  for (const receipt of first) for (const currentMain of [false, true]) for (const mergeKnown of [false, true]) {
    const facts = [{ ...receipt, mergeSha: mergeKnown ? receipt.mergeSha : null }];
    const eligible = receipt.lease === "none" || receipt.lease === "expired-verified";
    const reason = "Verified unpublished receipt";
    const retired = { kind: "retire", targets: [{ number: 41, reason, expiredLease: receipt.lease === "expired-verified" }] };
    const exactMergeRefusal = { kind: "refuse", reason: "Cannot retire a merged release without its exact merge SHA" };
    const freshPreparation = receipt.state === "open" && receipt.lease === "in-flight" && currentMain;

    const expectedRetirement = !mergeKnown && receipt.state === "merged" ? exactMergeRefusal
      : eligible ? retired : { ...hold, freshPreparation };
    assert.deepEqual(decideReceiptTransition(facts, { operation: "retire", reason, mainAdvanced: currentMain }), expectedRetirement, JSON.stringify(facts));

    const expectedRecheck = receipt.lease !== "expired-verified" && expectedRetirement !== exactMergeRefusal
      ? { kind: "refuse", reason: "Staged refresh evidence changed before retirement." } : expectedRetirement;
    assert.deepEqual(decideReceiptTransition(facts, { operation: "retire", reason, mainAdvanced: currentMain, requireExpiredLease: true }), expectedRecheck);

    const expectedRecovery = receipt.state !== "open" || receipt.artifact !== "missing" || receipt.lease === "none"
      ? { kind: "leader", number: 41 } : !currentMain ? { kind: "hold", reason: "stale-trigger" }
        : eligible ? retired : hold;
    assert.deepEqual(decideReceiptTransition(facts, { operation: "recover-expired-artifact", currentMain, reason }), expectedRecovery, JSON.stringify(facts));
    rows += 3;
  }

  const safe = { number: 41, state: "open", head: "H", mergeSha: null, lease: "none" } as const;
  const closed = { ...safe, number: 42, state: "closed-unmerged", lease: "expired-verified" } as const;
  const reason = "Retire verified heads";
  assert.deepEqual(decideReceiptTransition([], { operation: "retire", reason }), noReceipt);
  assert.deepEqual(decideReceiptTransition([safe, closed], { operation: "retire", reason }), {
    kind: "retire", targets: [{ number: 41, reason, expiredLease: false }, { number: 42, reason, expiredLease: true }],
  });
  assert.deepEqual(decideReceiptTransition([safe, { ...closed, lease: "in-flight" }], { operation: "retire", reason }), hold);
  assert.deepEqual(decideReceiptTransition([safe, closed], { operation: "recover-expired-artifact", currentMain: true, reason }),
    { kind: "refuse", reason: "Expired artifact recovery requires a unique release receipt" });
  assert.deepEqual(decideReceiptTransition([{ ...safe, receiptHead: "outside the journal" }, closed],
    { operation: "probe", operator: false }), { kind: "refuse", reason: "Release receipt does not match its live head" });
  rows += 5;

  const continuations = ["pending", "refresh", "publish", "recover", "complete", "stranded", "retire", "occupied", "resume", "wait-refresh"] as const;
  for (const receipt of first) for (const exact of [false, true]) for (const mergeKnown of [false, true]) {
    const facts = [{ ...receipt, receiptHead: exact ? receipt.head : "another head", mergeSha: mergeKnown ? receipt.mergeSha : null }];
    const open = receipt.state === "open", merged = receipt.state === "merged" && mergeKnown;
    const settled = receipt.lease === "none" || receipt.lease === "expired-verified";
    const actions = [
      [{ action: "arm-squash" }, open && settled && receipt.artifact === "available"],
      [{ action: "close", retirementConfirmed: true }, open && settled],
      [{ action: "close", retirementConfirmed: false }, false],
      [{ action: "resolve-threads" }, open],
      [{ action: "record-preparation" }, open],
      [{ action: "dispatch", commit: mergeSha }, merged],
      [{ action: "dispatch", commit: "a different commit" }, false],
    ] as const;
    for (const [request, expected] of actions) {
      const decision = decideReceiptTransition(facts, { operation: "effect", ...request });
      assert.equal(decision.kind === "allow", exact && expected, JSON.stringify({ facts, request }));
      rows++;
    }
    for (const autoMerge of [undefined, false, true]) {
      const request = { operation: "effect", action: "disable-auto" } as const;
      const live = [{ ...facts[0], autoMerge }];
      assert.equal(decideReceiptTransition(live, request).kind === "allow", exact && open && autoMerge === true,
        JSON.stringify({ live, request }));
      rows++;
    }
    for (const continuation of continuations) for (const action of ["publish", "reconcile-publication", "complete"] as const) {
      const outcomes = { publish: ["publish"], "reconcile-publication": ["publish", "recover", "complete"], complete: ["complete"] };
      const decision = decideReceiptTransition(facts, { operation: "effect", action, continuation });
      assert.equal(decision.kind === "allow", exact && merged && outcomes[action].includes(continuation), JSON.stringify({ facts, action, continuation }));
      rows++;
    }
  }
  for (const facts of [[], [safe, closed]]) {
    assert.equal(decideReceiptTransition(facts, { operation: "effect", action: "arm-squash" }).kind, "refuse");
    rows++;
  }
  assert.equal(rows, 271449 + 4 * first.length);
});

test("receipt transition matrix enumerates exact initial PR resumption", () => {
  const head = "b".repeat(40), base = "a".repeat(40), foreign = "d".repeat(40), values = [false, true];
  let admitted = 0;
  for (const expectedHead of [head, foreign]) for (const liveHead of [head, foreign, undefined])
    for (const liveBase of [base, foreign, undefined]) for (const preparationMatches of values)
      for (const hasPullRequest of values) for (const tagExists of values) for (const beforeRetirement of values) {
        const request = { operation: "initial-branch" as const, head, expectedHead, liveHead, preparedBase: base, liveBase,
          preparationMatches, hasPullRequest, tagExists, beforeRetirement };
        const eligible = [expectedHead, liveHead, liveBase, preparationMatches, hasPullRequest, tagExists, beforeRetirement];
        const expected = JSON.stringify(eligible) === JSON.stringify([head, head, base, true, false, false, false]);
        const decision = decideReceiptTransition([], request);
        assert.equal(decision.kind, expected ? "allow" : "refuse", JSON.stringify(request));
        if (decision.kind === "refuse") assert.equal(decision.code, beforeRetirement ? "later-retirement" : undefined, JSON.stringify(request));
        if (decision.kind === "allow") admitted++;
      }
  assert.equal(admitted, 1);
});

test("receipt transition matrix distinguishes forbidden squash from settling", () => {
  const head = "b".repeat(40), states = ["open", "merged", "closed-unmerged"] as const;
  const checkSets = [["SUCCESS", "SUCCESS"], ["SUCCESS", "PENDING"], ["FAILURE"], []];
  for (const inventory of ["exact", "wrong head", "empty", "ambiguous"]) for (const state of states)
    for (const autoMerge of [false, true, undefined]) for (const mergeState of ["CLEAN", "BLOCKED"])
      for (const checks of checkSets) for (const squashAllowed of [false, true, undefined]) {
        const fact = { number: 42, state, head, receiptHead: inventory === "wrong head" ? "a".repeat(40) : head, mergeSha: null, autoMerge };
        const receipts = inventory === "empty" ? [] : inventory === "ambiguous" ? [fact, { ...fact, number: 43 }] : [fact];
        const request = { operation: "diagnose-squash" as const, state: mergeState, checks, squashAllowed };
        const forbidden = inventory === "exact" && state === "open" && autoMerge === false && mergeState === "CLEAN"
          && checks === checkSets[0] && squashAllowed === false;
        assert.equal(decideReceiptTransition(receipts, request).kind, forbidden ? "refuse" : "hold",
          JSON.stringify({ receipts, request }));
      }
});

test("receipt transition matrix enumerates orphaned candidate archive and refusal", () => {
  const head = "b".repeat(40), branch = "release/2026.11.06";
  const values = [false, true];
  const states = ["open", "merged", "closed-unmerged"] as const;
  const eligible = new Set(["open:false", "merged:false", "closed-unmerged:false", "closed-unmerged:true"]);
  let archives = 0, refusals = 0;
  for (const atHead of values) for (const state of states) for (const botReleaseCommits of values) for (const mainAncestor of values)
    for (const spelling of [null, ...tagSpellings]) for (const beforeRetirement of values) for (const commitCount of [1, 2]) {
      const fact = { number: 30, state, head: atHead ? head : "a".repeat(40), mergeSha: null };
      const request = { operation: "retired-branch" as const, branch, head, verifiedRetirement: false,
        botReleaseCommits, commitCount, mainAncestor, tagExists: spelling !== null, beforeRetirement };
      const archive = eligible.has(`${state}:${atHead}`) && botReleaseCommits && mainAncestor && spelling === null && beforeRetirement && commitCount === 1;
      assert.deepEqual(decideReceiptTransition([fact], request), archive
        ? { kind: "archive", branch, head }
        : { kind: "refuse", reason: "Unverified retired release branch" }, JSON.stringify({ fact, request }));
      if (archive) archives++;
      else refusals++;
    }
  assert.deepEqual({ archives, refusals }, { archives: 4, refusals: 476 });
  assert.deepEqual(decideReceiptTransition([], { operation: "retired-branch", branch, head, verifiedRetirement: false,
    botReleaseCommits: true, commitCount: 1, mainAncestor: true, tagExists: false, beforeRetirement: true }), { kind: "archive", branch, head });
});

test("resume_refresh cannot arm H with an available artifact while a leased push to J can land", async t => {
  for (const lease of ["in-flight", "expired-ref-moved", "expired-ref-unchanged"] as const) await t.test(lease, () => withAdapter(async f => {
    const old = previousRefreshHead(f);
    const prior = parseCandidateReceipt(f.pr.body)!;
    const policy = join(f.root, "protection.json"), replacementPolicy = readFileSync(policy, "utf8");
    writeFileSync(policy, replacementPolicy.replaceAll(f.c.headSha, old));
    await runReleaseContinuation("stage-refresh");
    if (lease !== "in-flight") {
      const branchTarget = lease === "expired-ref-unchanged" ? old : f.c.headSha;
      Object.assign(f.state, { branchTarget });
      settleStagedPushFixture(f, branchTarget);
    }
    const transport = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/actions/artifacts/18")) return Response.json({ ...f.artifact, workflow_run: { id: prior.candidate.runId }, name: "verified-daily-release-" + old });
      if (url.includes("/actions/runs/8/") && url.includes("/jobs?")) {
        return Response.json({ total_count: 1, jobs: [{ name: "release / prepare", status: "completed", conclusion: "success", run_id: 8, head_sha: f.c.baseSha }] });
      }
      return transport(input, init);
    };
    const output = await probeOutput(f);
    assert.match(output, /^action=pending$/m);
    assert.deepEqual(outputReceipt(output), prior);
    assert.equal(/^resume_refresh=true$/m.test(output), lease === "expired-ref-unchanged");
    process.env.CANDIDATE_RECEIPT = JSON.stringify(prior);
    writeFileSync(join(f.handoff, "candidate.json"), JSON.stringify(prior.candidate));
    if (lease === "expired-ref-unchanged") {
      await runReleaseContinuation("resume-refresh");
    } else {
      await assert.rejects(runReleaseContinuation("resume-refresh"), /Cannot arm protected squash while the staged push lease is unverified/);
      assert.equal(existsSync(join(f.root, "merge-args")), false);
      f.pr.head.sha = f.c.headSha;
      writeFileSync(policy, replacementPolicy);
      assert.equal(f.pr.auto_merge, null, "the landed replacement has no armed squash");
      writeFileSync(join(f.handoff, "candidate.json"), JSON.stringify(f.c));
      const landed = await probeOutput(f);
      assert.match(landed, /^resume_refresh=true$/m);
      assert.deepEqual(outputReceipt(landed), f.receipt);
      process.env.CANDIDATE_RECEIPT = JSON.stringify(f.receipt);
      await runReleaseContinuation("resume-refresh");
    }
    assert.equal(f.pr.auto_merge?.merge_method, "squash");
    assert.ok(readFileSync(join(f.root, "merge-args"), "utf8").trimEnd().endsWith("--match-head-commit " + f.pr.head.sha));
  }));
});

test("a recorded predecessor push lease leaves the merged successor eligible for publication or retirement", async t => {
  for (const transition of ["open successor #42 recorded #41 at H before its push landed at J", "probe", "supersede", "resume-refresh", "retire-recorded-head", "retire-landed-head"]) await t.test(transition, () => withAdapter(async f => {
    const oldHead = previousRefreshHead(f);
    await runReleaseContinuation("stage-refresh");
    const predecessor = supersededPr(f.pr);
    const [marker, payload] = f.state.comments.pop()!.body.split("\n");
    const staged = JSON.parse(payload) as { previous: CandidateReceipt; next: CandidateReceipt; previousDigest: string };
    const landedHead = "8".repeat(40);
    for (const receipt of [staged.previous, staged.next]) {
      Object.assign(receipt.candidate, { tag: "v2026.11.05", version: "2026.11.05", baseSha: "6".repeat(40) });
    }
    staged.next.candidate.headSha = landedHead;
    staged.previousDigest = releaseDigest(JSON.stringify(staged.previous));
    predecessor.body = candidateBody(staged.previous);
    const makeJournal = (intent: object) => ({ user: { login: "github-actions[bot]" },
      body: marker + "\n" + JSON.stringify({ ...intent, number: 41, branch: predecessor.head.ref }) + "\n-->" });
    const journals = [makeJournal(staged)];

    f.pr.body = "Newer unreceipted release PR";
    process.env.SUPERSEDED_PR_NUMBERS = "41";
    process.env.SUPERSEDED_PR_HEADS = JSON.stringify({ 41: oldHead });
    process.env.RELEASE_COMMIT = f.c.headSha;
    await runReleaseContinuation("stage-refresh");
    f.pr.head.sha = f.c.headSha;
    const transport = globalThis.fetch;
    const predecessorWrites: string[] = [];
    globalThis.fetch = async (input, init) => {
      const { pathname: path } = new URL(String(input));
      if (path.endsWith("/issues")) return new Response(JSON.stringify([predecessor, f.pr].map(pr => ({
        ...pr, pull_request: { merged_at: pr.merged_at },
      }))));
      if (path.endsWith("/pulls/41") || path.endsWith("/issues/41/comments")) {
        if (init?.method && init.method !== "GET") predecessorWrites.push(init.method);
        const data = path.endsWith("/comments") ? journals : predecessor;
        return new Response(JSON.stringify(data));
      }
      return transport(input, init);
    };
    const originalPredecessor = structuredClone(predecessor);
    if (transition.startsWith("open successor")) {
      predecessor.head.sha = landedHead;
      f.state.main = process.env.TRIGGER_SHA = f.c.baseSha;
      const output = await probeOutput(f);
      assert.match(output, /pr_number=42/);
      assert.match(output, /resume_refresh=true/);
      journals.push(makeJournal({ oldHead: landedHead, previous: staged.next, previousDigest: releaseDigest(JSON.stringify(staged.next)),
        next: { ...staged.next, candidate: { ...staged.next.candidate, headSha: "7".repeat(40) } } }));
      assert.equal(await probeOutput(f), output, "a subsequent unlanded stage preserves the proven H-to-J move");
      assert.deepEqual(predecessorWrites, []);
      process.env.RETIRE_UNPUBLISHED = "true";
      await assert.rejects(runReleaseContinuation("probe"), /Multiple pending release intents/);
      return;
    }
    if (transition === "resume-refresh") await runReleaseContinuation("resume-refresh");
    if (transition === "supersede") {
      Object.assign(f.pr, { auto_merge: { merge_method: "squash" } });
      await runReleaseContinuation("supersede");
    }

    setMergeState(f, true);
    f.state.main = process.env.TRIGGER_SHA = f.e.mainSha;
    if (transition.startsWith("retire-")) {
      if (transition === "retire-landed-head") Object.assign(predecessor.head, { sha: landedHead });
      process.env.RETIRE_UNPUBLISHED = "true";
      const output = await probeOutput(f);
      assert.match(output, /pending=false\naction=retire\nretired=true/);
      assert.match(output, /pr_number=42\n/);
      assert.deepEqual(outputReceipt(output), f.receipt);
      assert.deepEqual(parseCandidateReceipt(f.state.comments.at(-1)!.body, true), f.receipt);
      assert.deepEqual(predecessorWrites, []);
      return;
    }
    const output = await probeOutput(f);
    assert.match(output, /pending=true\naction=publish/);
    assert.match(output, /pr_number=42\n/);
    assert.deepEqual(outputReceipt(output), f.receipt);
    assert.equal(await probeOutput(f), output);
    assert.equal(predecessor.head.sha, oldHead);
    assert.deepEqual(predecessor, originalPredecessor);
    assert.deepEqual(predecessorWrites, []);

    Object.assign(predecessor.head, { sha: landedHead });
    const successorJournal = f.state.comments.at(-1)!;
    const originalJournal = successorJournal.body;
    const [prefix, json] = originalJournal.split("\n");
    successorJournal.body = prefix + "\n" + JSON.stringify({ ...JSON.parse(json), supersededHeads: { 41: "7".repeat(40) } }) + "\n-->";
    for (const retire of ["false", "true"]) {
      process.env.RETIRE_UNPUBLISHED = retire;
      await assert.rejects(runReleaseContinuation("probe"), /Multiple pending release intents/);
    }
    delete process.env.RETIRE_UNPUBLISHED;
    successorJournal.body = originalJournal;
    assert.equal(await probeOutput(f), output);

    await runReleaseContinuation("attempt");
    const attempt = f.state.comments.at(-1)!.body;
    assert.match(attempt, /pm-ops-publication-v1/);
    assert.match(attempt, new RegExp(f.pr.merge_commit_sha!));
    // The registry and release API now report the successor's published artifact.
    Object.assign(f.state, { registry: true, tag: f.pr.merge_commit_sha, release: true });
    const writes = f.control.writes;
    assert.match(await probeOutput(f), /action=complete\n/);
    await assert.rejects(runReleaseContinuation("attempt"), /Publish is not admitted/);
    assert.equal(f.control.writes, writes);

    // Selection may follow the landed lease, but closure still requires the prepared head.
    assert.deepEqual(predecessor, { ...originalPredecessor, head: { ...originalPredecessor.head, sha: landedHead } });
    assert.deepEqual(predecessorWrites, []);
  }));
});

test("refresh staging retries require the same well-formed supersession plan and a retained journal", async () => {
  for (const plan of ["43 43", "42", "0", "bogus", "retry", "retry-head", "lost"]) await withAdapter(async f => {
    previousRefreshHead(f);
    if (plan === "retry" || plan === "retry-head") {
      process.env.SUPERSEDED_PR_NUMBERS = "43";
      process.env.SUPERSEDED_PR_HEADS = JSON.stringify({ 43: "7".repeat(40) });
      await runReleaseContinuation("stage-refresh");
      const target = plan === "retry" ? 44 : 43;
      process.env.SUPERSEDED_PR_NUMBERS = String(target);
      process.env.SUPERSEDED_PR_HEADS = JSON.stringify({ [target]: "8".repeat(40) });
    } else if (plan === "lost") {
      const transport = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const response = await transport(input, init);
        if (String(input).endsWith("/pulls/42") && f.state.comments.length) f.state.comments.splice(0);
        return response;
      };
    } else process.env.SUPERSEDED_PR_NUMBERS = plan;
    await assert.rejects(runReleaseContinuation("stage-refresh"),
      plan.startsWith("retry") ? /supersession plan changed/ : plan === "lost" ? /Unconfirmed candidate refresh journal/ : /Invalid refresh supersession plan/);
    assert.equal(f.control.writes, ["retry", "retry-head", "lost"].includes(plan) ? 1 : 0);
  });
});

test("new supersession plans require one valid prepared head per target", async () => {
  for (const heads of [null, [], 42, {}, { 44: "a".repeat(40) }, { 43: "bad-sha" }, { 43: "a".repeat(40), 44: "b".repeat(40) }]) {
    await withAdapter(async f => {
      previousRefreshHead(f);
      process.env.SUPERSEDED_PR_NUMBERS = "43";
      process.env.SUPERSEDED_PR_HEADS = JSON.stringify(heads);
      await assert.rejects(runReleaseContinuation("stage-refresh"), /Invalid refresh supersession plan/);
      assert.equal(f.control.writes, 0);
    });
  }
  await withAdapter(async f => {
    await promoteRefreshFixture(f);
    const journal = f.state.comments[0], [prefix, json] = journal.body.split("\n");
    journal.body = prefix + "\n" + JSON.stringify({ ...JSON.parse(json), supersededHeads: { 43: "7".repeat(40) } }) + "\n-->";
    await assert.rejects(runReleaseContinuation("probe"), /Refresh receipt identity changed/);
    assert.equal(f.control.writes, 1, "only the preparation journal was written");
  });
});

for (const mode of ["stage-refresh", "probe", "finish-refresh", "resume-refresh", "request", "retirement", "complete"]) {
  test(`refresh preserves a maintainer edit at the shared-body write boundary (${mode})`, async () => {
    await withAdapter(async f => {
      previousRefreshHead(f);
      if (mode === "request") {
        f.pr.head.sha = f.c.headSha;
        f.pr.body = "Original release notes";
      } else if (mode !== "stage-refresh") {
        await runReleaseContinuation("stage-refresh");
        f.pr.head.sha = f.c.headSha;
        if (mode === "resume-refresh") await probeOutput(f);
        if (mode === "retirement") process.env.RETIRE_UNPUBLISHED = "true";
        if (mode === "complete") {
          setMergeState(f, true);
          f.state.main = process.env.TRIGGER_SHA = f.e.mainSha;
          Object.assign(f.state, { release: true, registry: true, tag: f.e.pr.mergedSha });
        }
      }
      const before = f.pr.body;
      const note = "\n\nMaintainer note saved while the release transition was in flight";
      let bodyWrites = 0;
      const transport = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        if (init?.method === "PATCH" && init.body && "body" in JSON.parse(String(init.body))) {
          f.pr.body = before + note;
          bodyWrites++;
        }
        return transport(input, init);
      };
      await runReleaseContinuation(mode === "retirement" ? "probe" : mode);
      if (bodyWrites === 0) f.pr.body += note;
      assert.equal(f.pr.body, before + note);
      assert.equal(bodyWrites, 0);
    });
  });
}

test("refresh recovers either verified push from the same authoritative old head", async () => {
  for (const late of ["original", "replacement", "unrelated"]) await withAdapter(async f => {
    previousRefreshHead(f);
    await runReleaseContinuation("stage-refresh");
    const replacement = { ...f.c, runId: 11, headSha: "8".repeat(40) };
    process.env.VERIFIED_COMMIT = replacement.headSha;
    process.env.GITHUB_RUN_ID = "11";
    process.env.ARTIFACT_ID = "21";
    writeFileSync(join(f.handoff, "candidate.json"), JSON.stringify(replacement));
    await runReleaseContinuation("stage-refresh");
    assert.equal(f.state.comments.length, 2);
    f.pr.head.sha = late === "original" ? f.c.headSha : late === "replacement" ? replacement.headSha : "7".repeat(40);
    process.env.RETIRE_UNPUBLISHED = "true";
    const description = f.pr.body;
    if (late === "unrelated") await assert.rejects(runReleaseContinuation("probe"), /outside the recorded/);
    else {
      const expected = late === "original" ? f.receipt : { candidate: replacement, artifactId: 21 };
      const output = await probeOutput(f);
      assert.match(output, /action=retire/);
      assert.deepEqual(outputReceipt(output), expected);
      assert.deepEqual(parseCandidateReceipt(f.state.comments.at(-1)!.body, true), expected);
      process.env.REMOTE_BRANCH_SHA = f.pr.head.sha;
      await assertRetiredBranchReusable(f);
    }
    assert.equal(f.pr.body, description);
  });
});

/** Expire the original push lease and report the exact release ref from GitHub. */
function settleStagedPushFixture(f: ReturnType<typeof remoteFixture>, remoteHead: string): void {
  f.state.comments[0].created_at = new Date(Date.now() - 25 * 60 * 60_000).toISOString();
  const transport = globalThis.fetch;
  globalThis.fetch = async (input, init) => String(input).endsWith("/git/ref/heads/" + f.pr.head.ref)
    ? Response.json({ ref: "refs/heads/" + f.pr.head.ref, object: { type: "commit", sha: remoteHead } }) : transport(input, init);
}

test("refresh journal terminal records preserve description and remain terminal across retries", async () => {
  for (const disposition of ["merged", "closed-unpushed", "merged-unpushed", "complete", "retry", "lost"]) await withAdapter(async f => {
    const old = previousRefreshHead(f);
    const description = f.pr.body;
    await runReleaseContinuation("stage-refresh");
    if (disposition === "merged" || disposition === "merged-unpushed" || disposition === "complete") {
      setMergeState(f, true);
      f.state.main = process.env.TRIGGER_SHA = f.e.mainSha;
    }
    const unpushed = disposition.endsWith("-unpushed");
    Object.assign(f.pr, { state: disposition === "closed-unpushed" ? "closed" : f.pr.state,
      head: { ...f.pr.head, sha: unpushed ? old : f.c.headSha } });
    if (disposition === "complete") {
      Object.assign(f.state, { release: true, registry: true, tag: f.e.pr.mergedSha });
      await runReleaseContinuation("complete");
      assert.match(f.state.comments.at(-1)!.body, /published and reconciled/);
    } else {
      process.env.RETIRE_UNPUBLISHED = "true";
      if (unpushed) {
        assert.equal(await probeOutput(f), "pending=true\naction=wait-refresh\nretired=false\n");
        settleStagedPushFixture(f, old);
      }
      if (disposition === "lost") {
        Object.assign(f.control, { ignoreComment: true });
        await assert.rejects(runReleaseContinuation("probe"), /retirement or completion was not confirmed/);
        assert.equal(f.pr.state, "open");
        Object.assign(f.control, { ignoreComment: false });
      }
      if (disposition === "retry") {
        const transport = globalThis.fetch;
        globalThis.fetch = async (input, init) => init?.method === "PATCH" ? new Response("{}", { status: 503 }) : transport(input, init);
        await assert.rejects(runReleaseContinuation("probe"), /refused PATCH.*503/);
        Object.assign(globalThis, { fetch: transport });
        process.env.RETIRE_UNPUBLISHED = "false";
        await assert.rejects(runReleaseContinuation("probe"), /Retry retire-unpublished/);
        await assert.rejects(runReleaseContinuation("resume-refresh"), /Retry retire-unpublished/);
        process.env.RETIRE_UNPUBLISHED = "true";
      }
      assert.match(await probeOutput(f), disposition === "retry" ? /action=resume-close/ : /action=retire/);
      const retired = parseCandidateReceipt(f.state.comments.at(-1)!.body, true)!;
      assert.equal(retired.candidate.headSha, unpushed ? old : f.c.headSha);
      assert.equal(f.state.comments.length, 2, "one preparation and one retirement");
      if (disposition === "retry") {
        process.env.REMOTE_BRANCH_SHA = f.c.headSha;
        await assertRetiredBranchReusable(f);
      }
    }
    assert.equal(f.pr.body, description);
    writeFileSync(join(f.root, "output"), "");
    assert.equal(await probeOutput(f), "pending=false\n");
  });
});

/** Verify explicit retirement preserves the description and authorizes exact branch reuse. */
async function assertJournalRetirement(f: ReturnType<typeof remoteFixture> & { root: string }, description: string, action: "retire" | "resume-close" = "retire"): Promise<void> {
  process.env.RETIRE_UNPUBLISHED = "true";
  const output = await probeOutput(f);
  assert.ok(output.includes(`\naction=${action}\n`), "expected retirement action " + action);
  assert.deepEqual(outputReceipt(output), f.receipt);
  assert.deepEqual(parseCandidateReceipt(f.state.comments.at(-1)!.body, true), f.receipt);
  assert.equal(f.pr.body, description);
  assert.equal(f.pr.state, "closed");
  process.env.REMOTE_BRANCH_SHA = f.c.headSha;
  await assertRetiredBranchReusable(f);
}

test("operator retirement discovers the comment-backed candidate after a manual close", async () => {
  await withAdapter(async f => {
    previousRefreshHead(f);
    await runReleaseContinuation("stage-refresh");
    f.pr.head.sha = f.c.headSha;
    const description = "Maintainer explanation for closing the PR";
    Object.assign(f.pr, { body: description, state: "closed" });
    f.artifact.expired = true;
    assert.equal(await probeOutput(f), "pending=false\n");
    await assertJournalRetirement(f, description);
    assert.equal(f.calls.some(call => call.method === "PATCH"), false);
  });
});

test("operator retirement with auto-merge off records the receipt before closing", async () => {
  await withAdapter(async f => {
    await promoteRefreshFixture(f);
    assert.equal(f.pr.auto_merge, null);
    const start = f.calls.length;
    await assertJournalRetirement(f, f.pr.body!);
    assert.equal(existsSync(join(f.root, "merge-args")), false, "no GraphQL auto-merge mutation");
    assert.deepEqual(f.calls.slice(start).flatMap(call => call.method === "GET" ? [] : [call.method]), ["POST", "PATCH"]);
  });
});

test("operator retirement with auto-merge on confirms cancellation before writing the receipt", async () => {
  for (const outcome of ["cancelled", "still-armed", "merged"]) await withAdapter(async f => {
    await promoteRefreshFixture(f);
    Object.assign(f.pr, { auto_merge: { merge_method: "squash" } });
    f.control.ignoreDisable = outcome === "still-armed";
    process.env.RETIRE_UNPUBLISHED = "true";
    const transport = globalThis.fetch;
    const observed = { cancelled: false };
    const args = join(f.root, "merge-args");
    globalThis.fetch = async (input, init) => {
      if (init?.method === "POST") assert.ok(observed.cancelled, "retirement receipt must follow an independent open, unarmed PR read");
      if (outcome === "merged" && existsSync(args)) Object.assign(f.pr, { state: "closed", merged: true });
      const response = await transport(input, init);
      if (String(input).endsWith("/pulls/42") && init?.method === "GET" && existsSync(args)) {
        Object.assign(observed, { cancelled: f.pr.state === "open" && !f.pr.merged && f.pr.auto_merge === null });
      }
      return response;
    };
    if (outcome === "cancelled") {
      await assertJournalRetirement(f, f.pr.body!);
      assert.equal(f.pr.auto_merge, null);
    } else {
      await assert.rejects(runReleaseContinuation("probe"), /persistence was not confirmed/);
      assert.equal(f.state.comments.length, 1, "no retirement receipt is written on an unconfirmed cancellation");
      assert.ok(!f.calls.some(call => call.method === "PATCH"));
    }
    assert.equal(readFileSync(args, "utf8"), `pr merge 42 --repo ${f.c.repository} --disable-auto\n`);
  });
});

test("scheduled retirement retries a failed receipt write after auto-merge cancellation", async () => {
  await withAdapter(async f => {
    await promoteRefreshFixture(f);
    Object.assign(f.pr, { auto_merge: { merge_method: "squash" } });
    process.env.RETIRE_UNPUBLISHED = "false";
    process.env.RELEASE_CONFIG = '{"node-version":"26"}';
    const transport = globalThis.fetch;
    globalThis.fetch = async (input, init) => init?.method === "POST"
      ? new Response("{}", { status: 503 }) : transport(input, init);
    await assert.rejects(runReleaseContinuation("probe"), /GitHub API refused POST/);
    assert.equal(f.pr.state, "open", "scheduled discovery must still see the candidate");
    assert.equal(f.pr.auto_merge, null);
    assert.equal(f.state.comments.length, 1);
    Object.assign(globalThis, { fetch: transport });
    assert.match(await probeOutput(f), /^pending=false\naction=stranded\nretired=true\n/);
    assert.deepEqual(parseCandidateReceipt(f.state.comments.at(-1)!.body, true), f.receipt);
    assert.equal(f.pr.state, "closed");
    assert.equal(readFileSync(join(f.root, "merge-args"), "utf8"), `pr merge 42 --repo ${f.c.repository} --disable-auto\n`);
  });
});

test("squash refuses base movement or a different auto-merge method during final authentication", async () => {
  for (const change of ["base", "method"]) await withAdapter(async f => {
    await promoteRefreshFixture(f);
    const transport = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const response = await transport(input, init);
      if (String(input).endsWith("/git/ref/heads/main")) {
        if (change === "base") f.state.main = "7".repeat(40);
        else f.pr.auto_merge = { merge_method: "merge" };
      }
      return response;
    };
    await assert.rejects(runReleaseContinuation("resume-refresh"), /base advanced|Auto-merge method changed/);
    assert.equal(existsSync(join(f.root, "merges")), false);
  });
});

test("legacy journal recovery requires a complete comment and an exact old receipt", async () => {
  for (const defect of ["none", "legacy", "bad-digest", "wrong-head", "incomplete", "closed"]) await withAdapter(async f => {
    previousRefreshHead(f);
    if (defect === "legacy") Object.assign(f.pr, { body: null });
    await runReleaseContinuation("stage-refresh");
    const embedded = legacyRefreshBody(f);
    const journal = f.state.comments[0];
    const previous = parseCandidateReceipt(f.pr.body ?? "");
    process.env.RETIRE_UNPUBLISHED = "true";
    if (defect === "closed") {
      Object.assign(f.pr, { state: "closed", merged: false, merged_at: null });
      settleStagedPushFixture(f, f.pr.head.sha);
      assert.match(await probeOutput(f), /action=retire/);
      assert.deepEqual(parseCandidateReceipt(f.state.comments.at(-1)!.body, true), previous);
      assert.ok(!f.calls.some(call => call.method === "PATCH"));
      assert.equal(await probeOutput(f), "pending=false\n");
    } else if (defect === "none") {
      assert.equal(await probeOutput(f), "pending=true\naction=wait-refresh\nretired=false\n");
      assert.deepEqual(parseCandidateReceipt(f.pr.body ?? ""), previous);
      assert.equal(f.control.writes, 1, "verified old receipt survives a pending lease");
    } else if (defect === "legacy") {
      assert.equal(await probeOutput(f), "pending=false\n");
    } else {
      if (defect === "bad-digest") f.pr.body = candidateBody(f.receipt);
      if (defect === "incomplete") journal.body = journal.body.slice(0, -4);
      if (defect === "wrong-head") {
        const original = JSON.parse(journal.body.split("\n")[1]);
        original.oldHead = "7".repeat(40);
        journal.body = journal.body.split("\n")[0] + "\n" + JSON.stringify(original) + "\n-->";
        f.pr.body = journal.body + "\n" + embedded.slice(embedded.indexOf("\n-->\n") + 5);
      }
      await assert.rejects(runReleaseContinuation("probe"), /Refresh receipt identity changed|Unconfirmed/);
      assert.equal(f.control.writes, 1);
    }
  });
});

test("the unchanged head can resume its authenticated prior receipt after verified lease expiry", async () => {
  await withAdapter(async f => {
    const head = previousRefreshHead(f);
    const previous = { candidate: { ...f.c, headSha: head }, artifactId: f.receipt.artifactId };
    f.pr.body = candidateBody(previous);
    f.artifact.name = "verified-daily-release-" + head;
    const policy = join(f.root, "protection.json");
    writeFileSync(policy, readFileSync(policy, "utf8").replaceAll(f.c.headSha, head));
    await runReleaseContinuation("stage-refresh");
    settleStagedPushFixture(f, head);
    const output = await probeOutput(f);
    assert.match(output, /resume_refresh=true/);
    assert.deepEqual(outputReceipt(output), previous);
    process.env.CANDIDATE_RECEIPT = JSON.stringify(previous);
    writeFileSync(join(f.handoff, "candidate.json"), JSON.stringify(previous.candidate));
    await runReleaseContinuation("resume-refresh");
    assert.match(readFileSync(join(f.root, "merge-args"), "utf8"), new RegExp("--match-head-commit " + head));
  });
});

test("request refuses terminal and conflicting receipts while an already active legacy squash remains idempotent", async () => {
  for (const phase of ["foreign", "terminal-closed", "terminal-stage", "terminal-request", "conflict", "legacy-squash"]) await withAdapter(async f => {
    if (phase === "foreign") {
      f.pr.user.login = "maintainer";
      await assert.rejects(runReleaseContinuation("verify"), /receipt is missing or duplicated/);
    } else if (phase === "terminal-closed") {
      f.pr.body = retiredCandidateBody(f.receipt, "Retired");
      await assert.rejects(runReleaseContinuation("verify"), /receipt is missing or duplicated/);
    } else if (phase === "terminal-stage" || phase === "terminal-request") {
      if (phase === "terminal-stage") previousRefreshHead(f);
      else {
        setMergeState(f, false);
        f.state.main = f.c.baseSha;
      }
      f.pr.body = retiredCandidateBody(f.receipt, "Retired");
      await assert.rejects(runReleaseContinuation(phase === "terminal-stage" ? "stage-refresh" : "request"), /receipt (identity )?changed/);
    } else if (phase === "conflict") {
      await promoteRefreshFixture(f);
      process.env.ARTIFACT_ID = "21";
      await assert.rejects(runReleaseContinuation("request"), /Prepared release receipt changed/);
    } else {
      setMergeState(f, false);
      f.state.main = f.c.baseSha;
      Object.assign(f.pr, { auto_merge: { merge_method: "squash" } });
      await runReleaseContinuation("resume-refresh");
    }
    assert.equal(existsSync(join(f.root, "merges")), false);
  });
});

test("supersession retires the authenticated earlier candidate without editing its description", async () => {
  await withAdapter(async f => {
    await promoteRefreshFixture(f);
    const description = f.pr.body;
    const successor = { ...f.pr, number: 43, body: candidateBody(f.receipt) };
    const api: ReleaseApi = async (path, method, body) => {
      if (path.endsWith("/pulls/43")) return successor;
      if (path.includes("/issues/43/comments?")) return [];
      const response = await globalThis.fetch("https://api.github.com/" + path, { method: method ?? "GET", body: body === undefined ? undefined : JSON.stringify(body) });
      return response.json();
    };
    await closeSuperseded([42], 43, f.c.repository, api, f.c.workflow);
    assert.deepEqual(parseCandidateReceipt(f.state.comments.at(-1)!.body, true), f.receipt);
    assert.equal(f.pr.state, "closed");
    assert.equal(f.pr.body, description);
  });
});

test("supersession rechecks the successor independently for every predecessor", async () => {
  for (const successor of ["closed", "merged", "different-receipt", "during-retirement"]) {
    const f = remoteFixture();
    Object.assign(f.pr, { state: "open", merged: false });
    const first = supersededPr(f.pr);
    const second = { ...structuredClone(first), number: 40 };
    const mutated: number[] = [];
    const api: ReleaseApi = async (path, method, body) => {
      const pr = path.endsWith("/41") ? first : path.endsWith("/40") ? second : f.pr;
      if (method === "PATCH") {
        mutated.push(pr.number);
        Object.assign(pr, body);
        if (pr === first && pr.state === "closed") {
          if (successor === "different-receipt") f.pr.body = candidateBody({ ...f.receipt, artifactId: 21 });
          else Object.assign(f.pr, { state: "closed", merged: successor === "merged" });
        }
      } else if (method === "POST") {
        mutated.push(Number(path.split("/").at(-2)));
        if (successor === "during-retirement") Object.assign(f.pr, { state: "closed", merged: false });
      }
      return pr;
    };
    const merged = successor === "merged", replay = closeSuperseded([41, 40], 42, f.c.repository, api);
    if (merged) await replay;
    else await assert.rejects(replay, (error: unknown) =>
      error instanceof Error && error.cause instanceof Error && /Untrusted successor PR|Supersession successor evidence changed/.test(error.cause.message));
    assert.equal(first.state, successor === "during-retirement" ? "open" : "closed");
    assert.equal(second.state, merged ? "closed" : "open");
    assert.equal(mutated.includes(40), merged);
  }
});

test("supersession verifies the successor at the close boundary and after the write", async () => {
  for (const loss of ["before", "after"]) {
    const f = remoteFixture(), target = supersededPr(f.pr);
    setMergeState(f, false);
    const loseSuccessor = () => { f.pr.state = "closed"; };
    let retiredReads = 0, closeWrites = 0;
    const api: ReleaseApi = async (path, method, body) => {
      if (path.endsWith("/pulls/42")) return structuredClone(f.pr);
      if (method === "PATCH") {
        const patch = body as { state?: string; body?: string };
        Object.assign(target, patch);
        if (patch.state === "closed") {
          closeWrites++;
          if (loss === "after") loseSuccessor();
        }
      } else if (path.endsWith("/pulls/41") && parseCandidateReceipt(target.body ?? "", true)) {
        if (++retiredReads === 1 && loss === "before") loseSuccessor();
      }
      return structuredClone(target);
    };
    await assert.rejects(closeSuperseded([41], 42, f.c.repository, api),
      (error: unknown) => error instanceof Error && error.cause instanceof Error && /Untrusted successor PR/.test(error.cause.message));
    assert.equal(closeWrites, loss === "after" ? 1 : 0);
    assert.equal(target.state, loss === "after" ? "closed" : "open");
  }
});

for (const change of ["head", "body"] as const) {
  const scenario = change === "head" ? "a head moved during successor revalidation" : "a replaced legacy retirement body";
  test("supersession refuses to close after " + scenario, async () => {
    const f = remoteFixture(), target = supersededPr(f.pr);
    setMergeState(f, false);
    const movedHead = "7".repeat(40), edited = "Maintainer edited the description";
    let confirmed = false, closeWrites = 0;
    const api: ReleaseApi = async (path, method, body) => {
      if (path.endsWith("/pulls/42")) {
        if (confirmed && change === "head") target.head.sha = movedHead;
        return structuredClone(f.pr);
      }
      if (method === "POST") return {};
      assert.ok(path.endsWith("/pulls/41"), path);
      if (method === "PATCH") {
        const patch = body as { state?: string; body?: string };
        if (patch.state === "closed") closeWrites++;
        Object.assign(target, patch);
      } else if (parseCandidateReceipt(target.body ?? "", true)) {
        if (confirmed && change === "body") target.body = edited;
        confirmed = true;
      }
      return structuredClone(target);
    };
    const refusal = change === "head" ? "Release head changed before retirement closure" : "Release receipt retirement was not confirmed before closure";
    await assert.rejects(closeSuperseded([41], 42, f.c.repository, api),
      (error: unknown) => error instanceof Error && error.cause instanceof Error && error.cause.message === refusal);
    assert.equal(confirmed, true);
    if (change === "head") assert.equal(target.head.sha, movedHead);
    else assert.equal(target.body, edited);
    assert.equal(target.state, "open");
    assert.equal(closeWrites, 0);
  });
}

test("a supersession retry closes only the exact retirement it recorded", async () => {
  await withAdapter(async f => {
    await promoteRefreshFixture(f);
    const description = f.pr.body;
    const successor = { ...structuredClone(f.pr), body: candidateBody(f.receipt) };
    let closeAttempts = 0;
    const api: ReleaseApi = async (path, method, body) => {
      if (/\/pulls\/4[34]$/.test(path)) return { ...successor, number: Number(path.slice(-2)) };
      if (/\/issues\/4[34]\/comments\?/.test(path)) return [];
      if (method === "PATCH" && (body as { state?: string }).state === "closed" && ++closeAttempts === 1) throw new Error("synthetic close failure");
      const response = await globalThis.fetch("https://api.github.com/" + path, { method: method ?? "GET", body: body === undefined ? undefined : JSON.stringify(body) });
      return response.json();
    };
    await assert.rejects(closeSuperseded([42], 43, f.c.repository, api, f.c.workflow), /Could not retire or close/);
    const retirement = f.state.comments.at(-1)?.body;
    assert.deepEqual(parseCandidateReceipt(retirement!, true), f.receipt);
    assert.equal(f.pr.state, "open");
    await assert.rejects(closeSuperseded([42], 44, f.c.repository, api, f.c.workflow), /Could not retire or close/);
    assert.equal(closeAttempts, 1);
    await closeSuperseded([42], 43, f.c.repository, api, f.c.workflow);
    assert.equal(closeAttempts, 2);
    assert.deepEqual(f.state.comments.map(comment => comment.body).slice(1), [retirement]);
    assert.equal(f.pr.state, "closed");
    assert.equal(f.pr.body, description);
  });
});

test("terminal journals survive caller renames while active journals retain caller binding", async () => {
  for (const disposition of ["completed", "retired", "malformed-description", "active", "open", "foreign-terminal", "wrong-merge"]) await withAdapter(async f => {
    await promoteRefreshFixture(f);
    setMergeState(f, disposition !== "open");
    f.state.main = process.env.TRIGGER_SHA = f.e.mainSha;
    if (disposition === "retired") {
      process.env.RETIRE_UNPUBLISHED = "true";
      assert.match(await probeOutput(f), /action=retire/);
    } else if (disposition !== "active" && disposition !== "open") {
      Object.assign(f.state, { release: true, registry: true, tag: f.e.pr.mergedSha });
      await runReleaseContinuation("complete");
      const latest = f.state.comments.at(-1)!;
      if (disposition === "foreign-terminal") latest.user = { login: "maintainer" };
      if (disposition === "wrong-merge") latest.body = latest.body.replace(f.e.pr.mergedSha!, "8".repeat(40));
      if (disposition === "malformed-description") f.pr.body = "<!-- pm-ops-candidate-v1\ninvalid";
    }
    process.env.CALLER_WORKFLOW = f.c.repository + "/.github/workflows/renamed.yml@refs/heads/main";
    const writes = f.control.writes;
    if (["completed", "retired", "malformed-description"].includes(disposition)) assert.equal(await probeOutput(f), "pending=false\n");
    else await assert.rejects(runReleaseContinuation("probe"), /identity changed/);
    assert.equal(f.control.writes, writes);
  });
});

test("idle discovery batches 499 terminal PRs without hiding pending exact-head recovery", async () => {
  await withAdapter(async f => {
    await promoteRefreshFixture(f);
    setMergeState(f, true);
    f.state.main = process.env.TRIGGER_SHA = f.e.mainSha;
    const body = "Original maintainer notes";
    f.pr.body = body;
    const [journal] = f.state.comments;
    const fixture = Array.from({ length: 499 }, (_, index) => {
      const number = index + 100;
      return {
        pr: { ...f.pr, number },
        comments: [
          { user: journal.user, body: journal.body.replace('"number":42', '"number":' + number) },
          { user: journal.user, body: `Daily release ${f.c.tag} published and reconciled at ${f.e.pr.mergedSha}.` },
        ],
      };
    });
    let discoverPending = false, fault = "", archiveRequests = 0;
    const reads: string[] = [];
    const transport = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/graphql" || /\/issues$|\/pulls\/\d+$|\/comments$/.test(url.pathname)) reads.push(url.pathname);
      if (url.pathname.endsWith("/issues")) {
        const page = Number(url.searchParams.get("page"));
        const all = [...fixture, ...(discoverPending ? [{ pr: f.pr, comments: f.state.comments }] : [])];
        return new Response(JSON.stringify(all.slice((page - 1) * 100, page * 100)
          .map(({ pr, comments }) => ({ ...pr, comments: comments.length,
            ...(fault === "reopened" && pr.number === f.pr.number ? { state: "closed" } : {}),
            pull_request: { merged_at: fault === "reopened" && pr.number === f.pr.number ? "2026-11-06T04:00:00Z" : pr.merged_at } }))));
      }
      if (url.pathname === "/graphql") {
        archiveRequests++;
        if (fault === "api") return new Response(JSON.stringify({ errors: [{ message: "incomplete" }] }));
        const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, string | number | null> };
        assert.match(query, /comments\(last:50,before:\$before0\)/);
        assert.equal(variables.repo, "package");
        const entries = Object.entries(variables).filter(([key]) => key.startsWith("number"));
        assert.ok(entries.length <= 25);
        const repository = Object.fromEntries(entries.map(([key, value]) => {
          const index = Number(key.slice(6)), number = Number(value);
          if (fault === "missing" && number === 100) return ["pr" + index, null];
          const { pr, comments } = number === f.pr.number ? { pr: f.pr, comments: f.state.comments } : fixture[number - 100];
          const cursor = variables["before" + index];
          const previous = number === 100 && (cursor === null || fault === "limit");
          if (number === 100 && !previous) assert.equal(cursor, "older");
          const reopened = fault === "reopened" && number === f.pr.number;
          const closedUnmerged = fault === "closed-unmerged" && number === 103;
          const page = reopened ? [] : number !== 100 ? comments : previous ? comments.slice(1) : comments.slice(0, 1);
          return ["pr" + index, {
            number, body: fault === "moving" && number === 100 && cursor ? "Changed archive" : pr.body, merged: !closedUnmerged && pr.merged,
            state: reopened ? "OPEN" : pr.merged && !closedUnmerged ? "MERGED" : "CLOSED",
            author: number === 101 ? null : { login: "github-actions", __typename: "Bot" },
            mergeCommit: reopened || closedUnmerged ? null : { oid: pr.merge_commit_sha }, headRefName: pr.head.ref,
            headRefOid: closedUnmerged ? "7".repeat(40) : pr.head.sha,
            headRepository: { nameWithOwner: pr.head.repo.full_name }, baseRefName: pr.base.ref,
            baseRepository: number === 102 ? null : { nameWithOwner: pr.base.repo.full_name },
            comments: {
              pageInfo: { hasPreviousPage: previous, startCursor: previous && fault !== "cursor" ? fault === "limit" ? String(archiveRequests) : "older" : null },
              nodes: page.map(comment => ({ author: { login: "github-actions", __typename: comment.user?.login === "github-actions[bot]" ? "Bot" : "User" }, body: comment.body })),
            },
          }];
        }));
        return new Response(JSON.stringify({ data: { repository } }));
      }
      const historical = url.pathname.match(/\/(pulls|issues)\/(\d+)(?:\/comments)?$/);
      if (historical && Number(historical[2]) >= 100) {
        const entry = fixture[Number(historical[2]) - 100];
        return new Response(JSON.stringify(historical[1] === "pulls" ? entry.pr : entry.comments));
      }
      return transport(input, init);
    };
    assert.equal(await probeOutput(f), "pending=false\n");
    assert.equal(reads.length, 26, `idle discovery used ${reads.length} reads`);
    assert.equal(reads.filter(path => /\/pulls\/\d+$|\/comments$/.test(path)).length, 0);
    discoverPending = true;
    f.state.comments.push({ user: { login: "maintainer" }, body: `Daily release ${f.c.tag} published and reconciled at ${f.e.pr.mergedSha}.` });
    const output = await probeOutput(f);
    assert.match(output, /action=publish/);
    assert.deepEqual(outputReceipt(output), f.receipt);
    fault = "closed-unmerged";
    assert.match(await probeOutput(f), /action=publish/);
    process.env.RETIRE_UNPUBLISHED = "true";
    await assert.rejects(runReleaseContinuation("probe"), /outside the recorded candidate refresh/);
    delete process.env.RETIRE_UNPUBLISHED;
    fault = "reopened";
    setMergeState(f, false);
    f.state.main = f.c.baseSha;
    const recoveryReads = reads.length;
    const pending = await probeOutput(f);
    assert.match(pending, /action=pending/);
    assert.deepEqual(outputReceipt(pending), f.receipt);
    assert.ok(reads.slice(recoveryReads).some(path => path.endsWith("/pulls/42")));
    for (const [kind, message] of [
      ["api", /Unreadable release archive/], ["missing", /Incomplete release archive evidence/],
      ["cursor", /Incomplete release archive cursor/], ["moving", /changed during pagination/], ["limit", /bounded pagination limit/],
    ] as const) {
      fault = kind;
      archiveRequests = 0;
      await assert.rejects(runReleaseContinuation("probe"), message);
      if (kind === "limit") assert.equal(archiveRequests, 500);
    }
    assert.equal(f.control.writes, 1, "only the preparation journal was written");
  });
});

test("retirement closure and branch reuse prefer the exact journal over an older description", async () => {
  await withAdapter(async f => {
    await promoteRefreshFixture(f);
    const previous = parseCandidateReceipt(f.pr.body)!;
    const stale = retiredCandidateBody(previous, "Archived previous head");
    f.pr.body = stale;
    await assertJournalRetirement(f, stale);
  });
});

test("deleted-account comments do not hide the workflow journal", async () => {
  await withAdapter(async f => {
    await promoteRefreshFixture(f);
    f.state.comments.unshift({ user: null, body: "<!-- pm-ops-refresh-v1\ninvalid" });
    assert.deepEqual(outputReceipt(await probeOutput(f)), f.receipt);
    await assertJournalRetirement(f, f.pr.body!);
  });
});

test("a PR with a deleted author cannot establish release ownership", async () => {
  await withAdapter(async f => {
    const transport = globalThis.fetch;
    globalThis.fetch = async (input, init) => String(input).endsWith("/pulls/42")
      ? Response.json({ ...f.pr, user: null }) : transport(input, init);
    assert.equal(await probeOutput(f), "pending=false\n");
    assert.equal(f.control.writes, 0);
  });
});

test("retirement can close an initial journaled candidate without a staged move", async () => {
  await withAdapter(async f => {
    await prepareSquashFixture(f, "request");
    await runReleaseContinuation("request");
    process.env.TRIGGER_SHA = f.state.main;
    await assertJournalRetirement(f, f.pr.body!);
  });
});

test("retirement leaves the PR open while an outstanding leased push could land at closure", async () => {
  await withAdapter(async f => {
    const prior = previousRefreshHead(f);
    await runReleaseContinuation("stage-refresh");
    process.env.RETIRE_UNPUBLISHED = "true";
    const transport = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      if (init?.method === "PATCH" && JSON.parse(String(init.body)).state === "closed") f.pr.head.sha = f.c.headSha;
      return transport(input, init);
    };
    assert.equal(await probeOutput(f), "pending=true\naction=wait-refresh\nretired=false\n");
    assert.equal(f.pr.state, "open");
    assert.equal(f.pr.head.sha, prior);
    assert.equal(f.state.comments.length, 1);
    assert.ok(!f.calls.some(call => call.method === "PATCH"));
    f.pr.head.sha = f.c.headSha;
    await assertJournalRetirement(f, f.pr.body!);
  });
});

test("manual close at H holds retirement until the staged H-to-J push is settled", async () => {
  for (const landed of [false, true]) await withAdapter(async f => {
    const head = previousRefreshHead(f);
    const previous = parseCandidateReceipt(f.pr.body)!;
    await runReleaseContinuation("stage-refresh");
    Object.assign(f.pr, { state: "closed" });
    process.env.RETIRE_UNPUBLISHED = "true";
    assert.equal(await probeOutput(f), "pending=true\naction=wait-refresh\nretired=false\n");
    assert.equal(f.control.writes, 1, "the only write was staging the push");
    assert.equal(f.pr.head.sha, head);

    settleStagedPushFixture(f, f.c.headSha);
    assert.equal(await probeOutput(f), "pending=true\naction=wait-refresh\nretired=false\n", "expiry alone is insufficient");
    assert.equal(f.control.writes, 1);

    if (landed) f.pr.head.sha = f.c.headSha;
    else settleStagedPushFixture(f, head);
    const output = await probeOutput(f);
    assert.match(output, /^pending=false\naction=retire\nretired=true\n/);
    const expected = landed ? f.receipt : previous;
    assert.deepEqual(outputReceipt(output), expected);
    assert.deepEqual(parseCandidateReceipt(f.state.comments.at(-1)!.body, true), expected);
    assert.equal(f.calls.some(call => call.method === "PATCH"), false);
  });
});

test("expired staged refresh retires the old head and admits fresh preparation", async () => {
  for (const artifactMissing of [false, true]) await withAdapter(async f => {
    const prior = previousRefreshHead(f);
    const previous = parseCandidateReceipt(f.pr.body)!;
    await runReleaseContinuation("stage-refresh");
    Object.assign(f.state.comments[0], { created_at: new Date(Date.now() - 25 * 60 * 60_000).toISOString() });
    Object.assign(f.artifact, { expired: true });
    Object.assign(f.state, { main: "6".repeat(40) });
    process.env.TRIGGER_SHA = f.state.main;
    const transport = globalThis.fetch;
    let missing = artifactMissing;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/git/ref/heads/" + f.pr.head.ref)) return Response.json({
        ref: "refs/heads/" + f.pr.head.ref, object: { type: "commit", sha: prior },
      });
      if (missing && url.endsWith("/actions/artifacts/18")) return new Response(null, { status: 404 });
      if (url.endsWith("/actions/runs/8/attempts/1")) return new Response(null, { status: 404 });
      return transport(input, init);
    };

    if (artifactMissing) {
      Object.assign(f.state, { registry: true });
      await assert.rejects(runReleaseContinuation("probe"), /the version exists on npm/);
      assert.equal(f.pr.state, "open");
      assert.equal(f.state.comments.length, 1);
      Object.assign(f.state, { registry: false });

      f.control.failWriteAt = 3; // The staged journal and retirement persist, but PR closure fails.
      await assert.rejects(runReleaseContinuation("probe"), /GitHub API refused PATCH/);
      assert.equal(f.pr.state, "open");
      assert.equal(f.state.comments.length, 2);

      missing = false;
      Object.assign(f.artifact, { expired: false });
      await assert.rejects(runReleaseContinuation("probe"), /Unpublished release retirement was recorded before closure/);
      missing = true;
    }

    const output = await probeOutput(f);
    assert.match(output, artifactMissing ? /^pending=false\naction=resume-close\nretired=true\n/ : /^pending=false\naction=retire\nretired=true\n/);
    assert.equal(f.pr.state, "closed");
    assert.equal(f.pr.head.sha, prior);
    assert.equal(f.state.comments.length, 2, "closure retry keeps a single retirement record");
    const retirement = f.state.comments.at(-1)!.body;
    assert.deepEqual(parseCandidateReceipt(retirement, true), previous);
    assert.match(retirement, /staged refresh lease expired without updating the release branch/);
    assert.match(readFileSync(join(f.root, "summary"), "utf8"), /Retired unpublished release.*staged refresh lease expired/);
    await assertRetiredBranchReusable(f);
  });
});

test("expired artifact holds the old head open while a staged push can still land", async () => {
  for (const cause of ["recent", "renewed", "unreadable-time", "remote-moved", "late-move", "late-record", "late-close", "remote-missing", "stale-trigger", "journal-removed"]) await withAdapter(async f => {
    const prior = previousRefreshHead(f);
    await runReleaseContinuation("stage-refresh");
    Object.assign(f.artifact, { expired: true });
    const createdAt = cause === "recent" ? new Date().toISOString()
      : cause === "unreadable-time" ? "unreadable" : new Date(Date.now() - 25 * 60 * 60_000).toISOString();
    Object.assign(f.state.comments[0], { created_at: createdAt });
    if (cause === "renewed") {
      process.env.GITHUB_RUN_ATTEMPT = "2";
      await runReleaseContinuation("stage-refresh");
    }
    if (cause === "stale-trigger") Object.assign(f.state, { main: "6".repeat(40) });
    const transport = globalThis.fetch;
    let refReads = 0;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (cause === "journal-removed" && url.includes("/actions/artifacts/")) f.state.comments.splice(0);
      if (!url.endsWith("/git/ref/heads/" + f.pr.head.ref)) return transport(input, init);
      if (cause === "remote-missing") return new Response(null, { status: 404 });
      refReads++;
      const readsUntilMove = { "remote-moved": 0, "late-move": 1, "late-record": 2, "late-close": 3 } as Readonly<Record<string, number>>;
      const moved = refReads > (readsUntilMove[cause] ?? Infinity);
      return Response.json({ ref: "refs/heads/" + f.pr.head.ref, object: { type: "commit", sha: moved ? f.c.headSha : prior } });
    };
    if (cause.startsWith("late-")) {
      await assert.rejects(runReleaseContinuation("probe"), /Staged refresh evidence changed before retirement/);
    } else if (cause === "journal-removed") {
      await assert.rejects(runReleaseContinuation("probe"), /Preparation job identity changed/);
    } else {
      assert.match(await probeOutput(f), /^pending=true\naction=wait-refresh\nretired=false\n/, cause);
    }
    assert.equal(f.pr.state, "open", cause);
    assert.equal(f.pr.head.sha, prior, cause);
    assert.equal(f.control.writes, ["renewed", "late-close"].includes(cause) ? 2 : 1, cause);
  });
});

test("expired preparation cannot resume an untouched or already pushed release head", async () => {
  for (const landed of [false, true]) await withAdapter(async f => {
    if (landed) {
      previousRefreshHead(f);
      await runReleaseContinuation("stage-refresh");
      f.pr.head.sha = f.c.headSha;
    } else setMergeState(f, false);
    Object.assign(f.artifact, { expired: true });
    await assert.rejects(runReleaseContinuation("probe"), /Untrusted or expired preparation artifact/);
    assert.equal(f.pr.state, "open");
    assert.ok(!f.calls.some(call => call.method === "PATCH"));
  });
});

test("staged refresh on an unchanged PR head admits new preparation after main and caller inputs change", async () => {
  await withAdapter(async f => {
    setMergeState(f, false);
    f.state.main = process.env.TRIGGER_SHA = f.c.baseSha;
    const originalBody = f.pr.body;
    const stage = async (candidate: typeof f.c, artifactId: number) => {
      Object.assign(process.env, {
        VERIFIED_COMMIT: candidate.headSha, GITHUB_RUN_ID: String(candidate.runId), ARTIFACT_ID: String(artifactId),
      });
      writeFileSync(join(f.handoff, "candidate.json"), JSON.stringify(candidate));
      await runReleaseContinuation("stage-refresh");
    };
    await stage({ ...f.c, runId: 11, headSha: "8".repeat(40) }, 21);
    Object.assign(f.state, { main: "6".repeat(40) });
    process.env.RELEASE_CONFIG = '{"node-version":"26"}';

    assert.match(await probeOutput(f), /pending=true\naction=stranded\nretired=false/);
    process.env.TRIGGER_SHA = f.state.main;
    for (const retire of ["false", "true", "false"]) {
      process.env.RETIRE_UNPUBLISHED = retire;
      assert.equal(await probeOutput(f), "pending=false\naction=refresh\nretired=false\n");
      assert.equal(f.pr.state, "open");
      assert.equal(f.pr.head.sha, f.c.headSha);
      assert.equal(f.pr.body, originalBody);
      assert.equal(f.state.comments.length, 1);
      assert.ok(!f.calls.some(call => call.method === "PATCH"));
    }

    const current = { ...f.c, runId: 12, headSha: "7".repeat(40), baseSha: f.state.main, configDigest: releaseConfigDigest({ "node-version": "26" }) };
    await stage(current, 22);
    assert.deepEqual(JSON.parse(f.state.comments.at(-1)!.body.split("\n")[1]).next, { candidate: current, artifactId: 22 });
  });
});

test("retirement rechecks the head and journal after persistence and before closing", async () => {
  for (const change of ["head", "journal", "staged-push"]) await withAdapter(async f => {
    await promoteRefreshFixture(f);
    process.env.RETIRE_UNPUBLISHED = "true";
    const transport = globalThis.fetch;
    let recorded = false, changed = false;
    globalThis.fetch = async (input, init) => {
      const response = await transport(input, init);
      if (init?.method === "POST") recorded = true;
      if (recorded && !changed && String(input).endsWith("/pulls/42")) {
        if (change === "head") f.pr.head.sha = "7".repeat(40);
        else if (change === "journal") f.state.comments.pop();
        else {
          const [prefix, json] = f.state.comments[0].body.split("\n");
          const intent = { ...JSON.parse(json), oldHead: f.c.headSha, previous: f.receipt, previousDigest: releaseDigest(JSON.stringify(f.receipt)),
            next: { ...f.receipt, candidate: { ...f.c, headSha: "8".repeat(40) } } };
          f.state.comments.push({ user: { login: "github-actions[bot]" }, body: prefix + "\n" + JSON.stringify(intent) + "\n-->" });
        }
        changed = true;
      }
      return response;
    };
    await assert.rejects(runReleaseContinuation("probe"), /head changed before retirement closure|retirement was not confirmed before closure|staged refresh can still move it/);
    assert.equal(changed, true);
    assert.equal(f.pr.state, "open");
    assert.ok(!f.calls.some(call => call.method === "PATCH"));
    if (change === "staged-push") f.state.comments.pop();
    f.pr.head.sha = f.c.headSha;
    await assertJournalRetirement(f, f.pr.body!, change === "journal" ? "retire" : "resume-close");
  });
});

test("an open retirement cannot hide an exact merge that lands after its journal write", async () => {
  await withAdapter(async f => {
    await promoteRefreshFixture(f);
    f.state.main = process.env.TRIGGER_SHA = f.e.mainSha;
    process.env.RETIRE_UNPUBLISHED = "true";
    const transport = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const response = await transport(input, init);
      if (init?.method === "POST" && String(input).endsWith("/comments")) setMergeState(f, true);
      return response;
    };
    await assert.rejects(runReleaseContinuation("probe"), /persistence was not confirmed/);
    const interrupted = f.state.comments.at(-1)!.body;
    assert.deepEqual(parseCandidateReceipt(interrupted, true), f.receipt);
    assert.ok(!f.calls.some(call => call.method === "PATCH"));
    process.env.RETIRE_UNPUBLISHED = "false";
    assert.match(await probeOutput(f), /action=publish/);
    process.env.REMOTE_BRANCH_SHA = f.c.headSha;
    await assert.rejects(runReleaseContinuation("retired-branch"), /Unverified retired release branch/);
    process.env.RETIRE_UNPUBLISHED = "true";
    assert.match(await probeOutput(f), /action=retire/);
    assert.notEqual(f.state.comments.at(-1)!.body, interrupted);
    await assertRetiredBranchReusable(f);
  });
});

test("a merged retirement requires the same exact merge before and after the journal write", async () => {
  await withAdapter(async f => {
    await promoteRefreshFixture(f);
    setMergeState(f, true);
    f.state.main = process.env.TRIGGER_SHA = f.e.mainSha;
    process.env.RETIRE_UNPUBLISHED = "true";
    f.pr.merge_commit_sha = null;
    const invalid = retiredCandidateBody(f.receipt, "Incomplete retirement") + "\n<!-- pm-ops-retired-merge-v1\nnull\n-->";
    f.state.comments.push({ user: { login: "github-actions[bot]" }, body: invalid });
    await assert.rejects(runReleaseContinuation("probe"), /without its exact merge SHA/);
    assert.equal(f.state.comments.length, 2);
    f.pr.merge_commit_sha = f.e.pr.mergedSha;
    const transport = globalThis.fetch, changed = "7".repeat(40);
    globalThis.fetch = async (input, init) => {
      const response = await transport(input, init);
      if (init?.method === "POST" && String(input).endsWith("/comments")) f.pr.merge_commit_sha = changed;
      return response;
    };
    await assert.rejects(runReleaseContinuation("probe"), /persistence was not confirmed/);
    Object.assign(f.state, { main: changed });
    process.env.TRIGGER_SHA = changed;
    process.env.RETIRE_UNPUBLISHED = "false";
    assert.match(await probeOutput(f), /action=publish/);
  });
});

test("legacy supersession retry retains its retired receipt and rejects a different successor", async () => {
  for (const receipted of [true, false]) {
    const f = remoteFixture(), old = supersededPr(f.pr);
    if (!receipted) old.body = "Legacy release notes";
    let closes = 0, journalWrites = 0;
    const api: ReleaseApi = async (path, method, body) => {
      if (method === "POST") { journalWrites++; return {}; }
      if (method === "PATCH") {
        const patch = body as { state?: string };
        if (patch.state && ++closes === 1) throw new Error("synthetic close failure");
        Object.assign(old, patch);
        return {};
      }
      return path.endsWith("/41") ? old : { ...f.pr, number: Number(path.slice(-2)) };
    };
    await assert.rejects(closeSuperseded([41], 42, f.c.repository, api), /Could not retire or close/);
    const retirement = old.body;
    await assert.rejects(closeSuperseded([41], 43, f.c.repository, api), /Could not retire or close/);
    await closeSuperseded([41], 42, f.c.repository, api);
    assert.equal(closes, 2);
    assert.equal(journalWrites, 1);
    assert.equal(old.state, "closed");
    assert.equal(old.body, retirement);
    assert.deepEqual(parseCandidateReceipt(retirement, true), receipted ? f.receipt : null);
  }
});

test("entry point captures npm and GitHub-only manifests without executing package bytes", async () => {
  await withAdapter(async f => {
    await runReleaseContinuation("manifest");
    const prepared = JSON.parse(readFileSync(join(f.handoff, "candidate.json"), "utf8"));
    assert.equal(prepared.packageSha256, f.c.packageSha256);
    assert.equal(prepared.npmLifecycle, "unknown");
    assert.equal(prepared.npmLifecycleConfigured, undefined);
    assert.equal(prepared.npmLifecycleEvidence, undefined);
    process.env.PREPARED_NPM_LIFECYCLE = "false";
    process.env.PREPARED_NPM_LIFECYCLE_CONFIGURED = "true";
    process.env.PREPARED_NPM_LIFECYCLE_EVIDENCE = releaseDigest("fixture policy");
    await runReleaseContinuation("manifest");
    const nested = JSON.parse(readFileSync(join(f.handoff, "candidate.json"), "utf8"));
    assert.equal(nested.npmLifecycle, false);
    assert.equal(nested.npmLifecycleConfigured, true);
    assert.equal(nested.npmLifecycleEvidence, releaseDigest("fixture policy"));
    delete process.env.PREPARED_NPM_LIFECYCLE_EVIDENCE;
    delete process.env.PREPARED_NPM_LIFECYCLE_CONFIGURED;
    process.env.IS_RUST = "true"; process.env.NPM_PUBLISH = "false"; process.env.PACKAGE_NAME = ""; delete process.env.CLI_VERSION;
    await runReleaseContinuation("manifest");
    const rust = JSON.parse(readFileSync(join(f.handoff, "candidate.json"), "utf8")) as { packageName: string; cliVersion: string; npmPublish: boolean; packageSha256: string };
    assert.equal(rust.packageName, "github-only"); assert.equal(rust.cliVersion, ""); assert.equal(rust.npmPublish, false); assert.equal(rust.packageSha256, releaseDigest(""));
  });
});

test("entry point confirms durable receipt before enabling exact-head protected squash auto-merge", async () => {
  for (const withSupersession of [false, true]) await withAdapter(async f => {
    f.pr.state = "open"; f.pr.merged = false; f.pr.body = "ordinary bot PR"; f.state.main = f.c.baseSha;
    const transport = globalThis.fetch, events = join(f.root, "transitions");
    globalThis.fetch = async (input, init) => {
      const response = await transport(input, init);
      if (String(input).endsWith("/graphql")) {
        const proof = await response.clone().json() as { data: { repository: { pr0: { comments: { nodes: { body: string; author: { login: string } }[] } } } } };
        assert.ok(proof.data.repository.pr0.comments.nodes.some(node =>
          node.author.login === "github-actions" && node.body === f.state.comments[0]?.body && node.body.includes(JSON.stringify(f.receipt))));
        appendFileSync(events, "journal-confirmed\n");
      }
      return response;
    };
    await runReleaseContinuation("ownership");
    if (withSupersession) {
      process.env.SUPERSEDED_PR_NUMBERS = "41";
      process.env.SUPERSEDED_PR_HEADS = JSON.stringify({ 41: "7".repeat(40) });
    }
    await runReleaseContinuation("record-request");
    const committedPlan = JSON.parse(f.state.comments[0].body.split("\n")[1]).supersededHeads;
    assert.deepEqual(committedPlan, withSupersession ? { 41: "7".repeat(40) } : undefined);
    assert.equal(existsSync(join(f.root, "merges")), false, "cleanup can fail with the original preparation already recorded");
    assert.match(await probeOutput(f), /resume_refresh=true/);
    await runReleaseContinuation("request");
    assert.equal(f.state.comments.length, 1, "submission reuses the initial receipt");
    assert.deepEqual(JSON.parse(f.state.comments[0].body.split("\n")[1]).next, f.receipt);
    assert.equal(f.pr.body, "ordinary bot PR");
    assert.equal(readFileSync(join(f.root, "merges"), "utf8"), "merge\n");
    assert.equal(readFileSync(events, "utf8"), "journal-confirmed\nmerge\n");
    assert.equal(f.calls.some(call => call.method === "PATCH"), false);
    process.env.SUPERSEDED_PR_NUMBERS = "42"; await runReleaseContinuation("supersede");
    delete process.env.SUPERSEDED_PR_NUMBERS; await runReleaseContinuation("supersede");
  });
  await withAdapter(async f => {
    Object.assign(f.pr, { state: "open", merged: false, body: null }); f.control.ignoreComment = true;
    await assert.rejects(runReleaseContinuation("request"), /Unconfirmed/); assert.equal(existsSync(join(f.root, "merges")), false);
  });
  for (const defect of ["author", "head", "state", "branch"]) await withAdapter(async f => {
    f.pr.state = "open";
    if (defect === "author") f.pr.user.login = "human";
    if (defect === "head") f.pr.head.sha = "0".repeat(40);
    if (defect === "state") f.pr.state = "closed";
    if (defect === "branch") process.env.RELEASE_BRANCH = "release/2026.11.05";
    await assert.rejects(runReleaseContinuation("ownership"), /ownership or head/);
    if (defect !== "branch") await assert.rejects(runReleaseContinuation("request"), /identity changed/);
    assert.equal(existsSync(join(f.root, "merges")), false);
  });
});

test("entry point probes empty, pending, stale-base and merged intent without inventing new work", async () => {
  for (const mode of ["empty", "closed", "human", "pending", "refresh", "merged"]) await withAdapter(async f => {
    if (mode === "empty") f.pr.body = "ordinary PR";
    if (mode === "closed") { f.pr.merged_at = null; f.pr.merged = false; }
    if (mode === "human") f.pr.user.login = "human";
    if (mode === "pending" || mode === "refresh") { f.pr.state = "open"; f.pr.merged = false; f.pr.merged_at = null; }
    if (mode === "pending") { f.state.main = f.c.baseSha; f.pr.merge_commit_sha = null; }
    await runReleaseContinuation("probe");
    const output = readFileSync(join(f.root, "output"), "utf8");
    if (["empty", "closed", "human"].includes(mode)) assert.equal(output, "pending=false\n");
    else assert.match(output, new RegExp(`action=${mode === "merged" ? "publish" : mode}`));
    assert.ok(f.calls.every(call => call.method === "GET"));
  });
  await withAdapter(async f => {
    const fetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => String(input).includes("/issues?") ? new Response(JSON.stringify([f.pr, { ...f.pr, number: 43 }])) : fetch(input, init);
    await assert.rejects(runReleaseContinuation("probe"), /Multiple pending/);
  });
});

test("entry point journals an admitted attempt and clears intent only after complete live reconciliation", async () => {
  await withAdapter(async f => {
    await runReleaseContinuation("verify");
    await assert.rejects(runReleaseContinuation("complete"), /not completely/);
    await runReleaseContinuation("attempt");
    const journal = f.calls.find(call => call.method === "POST")?.body as { body: string };
    assert.ok(journal.body.includes(releaseDigest(JSON.stringify(f.c))));
    await assert.rejects(runReleaseContinuation("complete"), /not completely|ambiguous/);
    Object.assign(f.state, { registry: true });
    await assert.rejects(runReleaseContinuation("attempt"), /not admitted/);
    Object.assign(f.state, { tag: f.e.pr.mergedSha, release: true });
    await runReleaseContinuation("complete"); assert.ok(!f.pr.body.includes("pm-ops-candidate"));
  });
  for (const mode of [undefined, "foreign-mode"]) await withAdapter(async () => { await assert.rejects(runReleaseContinuation(mode), /Unknown continuation/); });
  await withAdapter(async () => { delete process.env.GITHUB_REPOSITORY; await assert.rejects(runReleaseContinuation("probe"), /Missing workflow input/); });
  await withAdapter(async () => { process.env.CALLER_WORKFLOW = "foreign/workflow"; await assert.rejects(runReleaseContinuation("probe"), /Unexpected caller/); });
});

test("native HTTP transport treats only 404 as absence and preserves definitive and unreadable failures", async () => {
  await withAdapter(async () => {
    for (const status of [200, 204, 404, 403, 429, 500]) {
      globalThis.fetch = async (_input, init) => {
        if (init?.method === "POST") assert.equal(init.body, '{"intent":true}');
        return new Response(status === 204 ? null : '{"proof":true}', { status });
      };
      if (status >= 400 && status !== 404) { await assert.rejects(githubApi("fixture"), /refused/); await assert.rejects(registryJson("fixture"), /unavailable/); }
      else {
        if (status === 404) { assert.equal(await githubApi("fixture"), null); await assert.rejects(githubApi("fixture", "POST", { intent: true }), /refused/); }
        else assert.deepEqual(await githubApi("fixture", "POST", { intent: true }), status === 204 ? {} : { proof: true });
        if (status !== 204) assert.deepEqual(await registryJson("fixture"), status === 404 ? null : { proof: true });
      }
    }
  });
});

test("reconciliation refuses incomplete pagination, duplicate receipts and a receipt changed after discovery", async () => {
  const f = remoteFixture();
  for (const response of [null, [], [f.pr, f.pr], Array.from({ length: 100 }, () => f.pr)]) {
    const api: ReleaseApi = async (path, method, body) => path.includes("/issues?") ? response : f.api(path, method, body);
    await assert.rejects(inspectCandidate(f.receipt, f.options, api, f.registry), /paginated|bounded|missing or duplicated/);
  }
  let reads = 0;
  const changed: ReleaseApi = async (path, method, body) => path.endsWith("/pulls/42") && ++reads === 2 ? { ...f.pr, body: null } : f.api(path, method, body);
  await assert.rejects(inspectCandidate(f.receipt, f.options, changed, f.registry), /receipt changed/);
  Object.assign(f.pr.head, { repo: null });
  await assert.rejects(f.inspect(), /missing or duplicated/);
});

test("tag proof peels annotated refs and refuses missing, cyclic and non-commit targets", async () => {
  const f = remoteFixture(); f.state.registry = true;
  for (const kind of ["peeled", "missing", "cycle", "blob"]) {
    const api: ReleaseApi = async (path, method, body) => {
      if (path.includes("/git/ref/tags/")) return { object: { type: kind === "blob" ? "blob" : "tag", sha: "9".repeat(40) } };
      if (path.includes("/git/tags/")) return kind === "missing" ? null : { object: { type: kind === "peeled" ? "commit" : "tag", sha: f.e.pr.mergedSha } };
      return f.api(path, method, body);
    };
    if (kind === "peeled") assert.equal((await inspectCandidate(f.receipt, f.options, api, f.registry, () => ({ states: ["SUCCESS"], review: "APPROVED" }))).action, "recover");
    else await assert.rejects(inspectCandidate(f.receipt, f.options, api, f.registry, () => ({ states: ["SUCCESS"], review: "APPROVED" })), /tag target/);
  }
});

test("registry proof refuses missing attestations, foreign endpoints, wrong subjects, predicates and source commits", async () => {
  const f = remoteFixture(); f.state.registry = true;
  for (const defect of ["integrity", "missing", "foreign", "predicate", "subject", "commit"]) {
    const registry = async (path: string): Promise<unknown> => {
      if (path === `${f.c.packageName}/${f.c.version}`) return { dist: { integrity: defect === "integrity" ? "wrong" : f.c.packageIntegrity,
        ...(defect === "missing" ? {} : { attestations: { url: defect === "foreign" ? "https://example.invalid/attestation" : "https://registry.npmjs.org/-/proof" } }) } };
      const payload = Buffer.from(JSON.stringify({ subject: [{ digest: { sha512: defect === "subject" ? "wrong" : Buffer.from(f.c.packageIntegrity.slice(7), "base64").toString("hex") } }],
        predicate: { buildDefinition: { resolvedDependencies: [{ digest: { gitCommit: defect === "commit" ? "wrong" : f.e.pr.mergedSha } }] } } })).toString("base64");
      return { attestations: [{ predicateType: defect === "predicate" ? "other" : "https://slsa.dev/provenance/v1", bundle: { dsseEnvelope: { payload } } }] };
    };
    await assert.rejects(inspectCandidate(f.receipt, f.options, f.api, registry, () => ({ states: ["SUCCESS"], review: "APPROVED" })), /identity disagrees|publication invocation/);
  }
});

test("publication history and workspace paths refuse unreadable or escaping inputs while a new package remains eligible", async () => {
  const f = remoteFixture();
  const check = () => ({ states: ["SUCCESS"], review: "APPROVED" });
  for (const data of [null, {}, { time: "wrong" }, { time: [] }, { time: { created: f.options.now, modified: f.options.now, [f.c.version]: f.options.now } }]) {
    const registry = async () => data;
    if (data === null || (typeof data.time === "object" && data.time !== null && !Array.isArray(data.time))) {
      const registry = async (path: string) => path === f.c.packageName ? data : null;
      assert.equal((await inspectCandidate(f.receipt, f.options, f.api, registry, check)).action, "publish");
    } else await assert.rejects(inspectCandidate(f.receipt, f.options, f.api, async (path: string) => path === f.c.packageName ? await registry() : null, check), /publication history/);
  }
  for (const path of ["/outside", "../outside", "nested?query", "nested#fragment"]) {
    process.env.NPM_PROJECT_DIR = path; await assert.rejects(inspectCandidate(f.receipt, f.options, f.api, f.registry, check), /Unsafe project/);
  }
  process.env.NPM_PROJECT_DIR = "nested/package";
  const nested: ReleaseApi = async (path, method, body) => f.api(path.replace("contents/nested/package/", "contents/"), method, body);
  assert.equal((await inspectCandidate(f.receipt, f.options, nested, f.registry, check)).action, "publish");
  process.env.NPM_PROJECT_DIR = ".";
});

test("GitHub-only recovery retains Cargo identity and the daily cap until the Release exists", async () => {
  const f = remoteFixture(); f.c.npmPublish = false; f.pr.body = candidateBody(f.receipt); process.env.IS_RUST = "true";
  let cargo = `[package]\nversion = "${f.c.version}"\n`;
  const api: ReleaseApi = async (path, method, body) => path.includes("contents/Cargo.toml?") ? { content: Buffer.from(cargo).toString("base64") } : f.api(path, method, body);
  const check = () => ({ states: ["SUCCESS"], review: "" });
  try {
    assert.equal((await inspectCandidate(f.receipt, f.options, api, f.registry, check)).action, "publish");
    f.state.tag = f.e.pr.mergedSha; assert.equal((await inspectCandidate(f.receipt, f.options, api, f.registry, check)).action, "recover");
    f.state.publishedAt = f.options.now; await assert.rejects(inspectCandidate(f.receipt, f.options, api, f.registry, check), /Daily/);
    Object.assign(f.state, { release: true }); assert.equal((await inspectCandidate(f.receipt, f.options, api, f.registry, check)).action, "complete");
    cargo = "[package]\n"; await assert.rejects(inspectCandidate(f.receipt, f.options, api, f.registry, check), /Merged source/);
  } finally { delete process.env.IS_RUST; }
});

test("inconsistent GitHub Releases and cleanup failures retain intent without touching foreign PRs", async () => {
  const f = remoteFixture(); const check = () => ({ states: ["SUCCESS"], review: "APPROVED" });
  for (const defect of ["tag", "draft", "missing-tag"]) {
    f.state.tag = defect === "missing-tag" ? null : f.e.pr.mergedSha;
    const api: ReleaseApi = async (path, method, body) => path.includes("/releases/tags/") ? { tag_name: defect === "tag" ? "foreign" : f.c.tag, draft: defect === "draft" } : f.api(path, method, body);
    await assert.rejects(inspectCandidate(f.receipt, f.options, api, f.registry, check), /Release identity/);
  }
  const api: ReleaseApi = async path => { if (path.endsWith("/42")) return f.pr; throw new Error("synthetic cleanup failure"); };
  await assert.rejects(closeSuperseded([41], 42, f.c.repository, api), /Could not retire or close/);
  Object.assign(f.pr, { merged: false }); await assert.rejects(closeSuperseded([41], 42, f.c.repository, api), /successor/);
});

test("native protection refuses API errors and absent policy while nullable states stay missing", () => {
  const previous = process.env.GITHUB_REPOSITORY; process.env.GITHUB_REPOSITORY = "example/package";
  try {
    const f = protectionFixture(); f.pr.reviewDecision = null;
    f.nodes[0].conclusion = null; f.nodes[1].state = null;
    assert.deepEqual(f.read(), { states: ["MISSING", "MISSING"], review: "" });
    f.response.errors = [{}]; assert.throws(f.read, /incomplete/); f.response.errors = undefined;
    const commit = f.pr.commits.nodes[0].commit;
    commit.oid = "wrong"; assert.throws(f.read, /incomplete/); commit.oid = f.head;
    Object.assign(f.branch, { protection: null }); assert.throws(f.read, /incomplete/);
  } finally { if (previous === undefined) delete process.env.GITHUB_REPOSITORY; else process.env.GITHUB_REPOSITORY = previous; }
});

test("importing the adapter without a main argv never starts a release transition", () => {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `import ${JSON.stringify(new URL("../scripts/release-continuation.ts", import.meta.url).href)};`], {
    encoding: "utf8", env: { ...(process.env.NODE_V8_COVERAGE ? { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE } : {}) },
  });
  assert.equal(result.status, 0, result.stderr);
});


test("workflow path normalization accepts qualified same-repository main refs and refuses foreign identities", async () => {
  const f = remoteFixture();
  for (const prefix of ["", f.c.repository + "/"]) {
    for (const suffix of ["", "@main", "@refs/heads/main", "@" + f.c.baseSha]) {
      f.run.path = prefix + f.c.workflow + suffix;
      assert.equal((await f.inspect()).action, "publish");
    }
  }
  for (const path of ["foreign/package/" + f.c.workflow + "@main", f.c.workflow + "@feature", f.c.workflow + "@main@main", ".github/workflows/other.yml@main"]) {
    f.run.path = path;
    await assert.rejects(f.inspect());
  }
  assert.throws(() => normalizeWorkflowPath("invalid", f.c.repository, "main", f.c.baseSha));
});

test("unrelated malformed candidate bodies cannot block owned release discovery", async () => {
  const f = remoteFixture();
  const foreign = { ...f.pr, number: 99, body: "<!-- pm-ops-candidate-v1\nbroken", user: { login: "human" } };
  const api: ReleaseApi = (path, method, body) => path.includes("/issues?") ? Promise.resolve([foreign, f.pr]) : path.endsWith("/pulls/99") ? Promise.resolve(foreign) : f.api(path, method, body);
  assert.equal((await inspectCandidate(f.receipt, f.options, api, f.registry, () => ({ states: ["SUCCESS"], review: "APPROVED" }))).action, "publish");
  foreign.user.login = "github-actions[bot]";
  await assert.rejects(inspectCandidate(f.receipt, f.options, api, f.registry), /Malformed/);
});

test("GitHub write 404 refuses publication and receipt completion while GET 404 remains absence", async () => {
  await withAdapter(async f => {
    Object.assign(f.control, { write404: true });
    await assert.rejects(runReleaseContinuation("attempt"), /GitHub API refused POST.*404/);
    assert.ok(f.pr.body.includes("pm-ops-candidate-v1"));
    Object.assign(f.state, { registry: true, tag: f.e.pr.mergedSha, release: true });
    await assert.rejects(runReleaseContinuation("complete"), /GitHub API refused PATCH.*404/);
    assert.ok(f.pr.body.includes("pm-ops-candidate-v1"));
  });
});

test("post-release recovery journals one hook and retains intent until durable completion", async () => {
  await withAdapter(async f => {
    Object.assign(f.state, { registry: true, tag: f.e.pr.mergedSha, release: true });
    process.env.POST_RELEASE_SCRIPT = "release:bundle.v1";
    process.env.NPM_PROJECT_PATH = f.root;
    await assert.rejects(runReleaseContinuation("complete"), /Post-release hook/);
    assert.ok(f.pr.body.includes("pm-ops-candidate-v1"));
    f.state.comments.push({ user: { login: "human" }, body: "<!-- pm-ops-post-hook-v1\nbroken" }, { user: { login: "github-actions[bot]" }, body: "unrelated bot comment" }, { user: { login: "github-actions[bot]" }, body: '<!-- pm-ops-post-hook-v1\n{"fingerprint":"foreign","state":"complete"}\n-->' });
    await runReleaseContinuation("post-hook");
    await runReleaseContinuation("post-hook");
    assert.equal(readFileSync(join(f.root, "hooks"), "utf8"), "run release:bundle.v1\n");
    await runReleaseContinuation("complete");
    assert.ok(!f.pr.body.includes("pm-ops-candidate-v1"));
  });
});

test("post-release recovery refuses failed journal writes and ambiguous hook attempts without replay", async () => {
  await withAdapter(async f => {
    process.env.POST_RELEASE_SCRIPT = "release:bundle";
    await assert.rejects(runReleaseContinuation("post-hook"), /requires reconciled/);
    Object.assign(f.state, { registry: true, tag: f.e.pr.mergedSha, release: true });
    process.env.POST_RELEASE_SCRIPT = "unsafe script";
    await assert.rejects(runReleaseContinuation("post-hook"), /Unsafe/);
    process.env.POST_RELEASE_SCRIPT = "release:bundle";
    Object.assign(f.control, { write404: true });
    await assert.rejects(runReleaseContinuation("post-hook"), /GitHub API refused POST/);
    assert.equal(existsSync(join(f.root, "hooks")), false);
    Object.assign(f.control, { write404: false });
    writeFileSync(join(f.root, "npm"), "#!/bin/sh\nexit 1\n");
    await assert.rejects(runReleaseContinuation("post-hook"));
    await assert.rejects(runReleaseContinuation("post-hook"), /incomplete or ambiguous/);
    await assert.rejects(runReleaseContinuation("complete"), /incomplete or ambiguous/);
    assert.ok(f.pr.body.includes("pm-ops-candidate-v1"));
  });
});


test("crash after hook success but before completion journal refuses automatic replay", async () => {
  await withAdapter(async f => {
    Object.assign(f.state, { registry: true, tag: f.e.pr.mergedSha, release: true });
    process.env.POST_RELEASE_SCRIPT = "release:bundle";
    f.control.failWriteAt = 2;
    await assert.rejects(runReleaseContinuation("post-hook"), /GitHub API refused POST/);
    assert.equal(readFileSync(join(f.root, "hooks"), "utf8"), "run release:bundle\n");
    await assert.rejects(runReleaseContinuation("post-hook"), /incomplete or ambiguous/);
    await assert.rejects(runReleaseContinuation("complete"), /incomplete or ambiguous/);
    assert.equal(readFileSync(join(f.root, "hooks"), "utf8"), "run release:bundle\n");
    assert.ok(f.pr.body.includes("pm-ops-candidate-v1"));
  });
});


/** Keep a real retirement cause independent of the later, unrelated main commit. */
function advanceWithChangedSquash(f: ReturnType<typeof remoteFixture>): void {
  f.state.tree = "8".repeat(40);
  f.state.main = process.env.TRIGGER_SHA = "9".repeat(40);
}

test("fresh daily probe retires a changed squash tree with unpublished intent and admits later preparation with leased branch reuse", async () => {
  await withAdapter(async f => {
    advanceWithChangedSquash(f);
    await assert.rejects(runReleaseContinuation("verify"), /current-source identity/);
    await assert.rejects(runReleaseContinuation("attempt"), /not admitted/);
    const output = await probeOutput(f);
    assert.match(output, /pending=false\naction=stranded\nretired=true\n/);
    assert.equal(parseCandidateReceipt(f.pr.body), null);
    assert.deepEqual(parseCandidateReceipt(f.pr.body, true), f.receipt);
    assert.ok(f.state.comments.some(comment => comment.body.includes("Retired unpublished release")));
    assert.ok(!f.calls.some(call => /releases|git\/refs/.test(call.path) && call.method !== "GET"));
    await assertRetiredBranchReusable(f);
  });
});

test("old delivery cannot retire a stranded receipt and attested repair survives advanced main", async () => {
  await withAdapter(async f => {
    f.state.main = "9".repeat(40);
    await runReleaseContinuation("probe");
    assert.match(readFileSync(join(f.root, "output"), "utf8"), /pending=true/);
    assert.match(readFileSync(join(f.root, "output"), "utf8"), /retired=false/);
    assert.equal(f.calls.filter(call => call.method !== "GET").length, 0);
    assert.deepEqual(parseCandidateReceipt(f.pr.body), f.receipt);
    Object.assign(f.state, { registry: true });
    await runReleaseContinuation("verify");
    assert.match(readFileSync(join(f.root, "output"), "utf8"), /action=recover/);
    await assert.rejects(runReleaseContinuation("attempt"), /not admitted/);
    assert.equal(f.calls.filter(call => call.method !== "GET").length, 0);
  });
});

test("stranded retirement refuses failed or unconfirmed writes and retains exact intent", async () => {
  await withAdapter(async f => {
    advanceWithChangedSquash(f);
    f.control.write404 = true;
    await assert.rejects(runReleaseContinuation("probe"), /GitHub API refused POST/);
    Object.assign(f.control, { write404: false, ignorePersistence: true });
    await assert.rejects(runReleaseContinuation("probe"), /retirement was not confirmed/);
    assert.deepEqual(parseCandidateReceipt(f.pr.body), f.receipt);
    assert.doesNotMatch(readFileSync(join(f.root, "output"), "utf8"), /pending=false/);
  });
});

test("retired branch reuse refuses unowned, unmerged, changed or unreceipted remote heads", async () => {
  for (const defect of ["active", "fork", "open", "unmerged", "head", "receipt-head", "receipt-repo", "body"]) await withAdapter(async f => {
    f.pr.body = retiredCandidateBody(f.receipt, "Retired");
    if (defect === "active") f.pr.body = candidateBody(f.receipt);
    if (defect === "fork") f.pr.head.repo.full_name = "foreign/package";
    if (defect === "open") f.pr.state = "open";
    if (defect === "unmerged") f.pr.merged = false;
    if (defect === "head") f.pr.head.sha = "9".repeat(40);
    if (defect === "receipt-head") f.pr.body = retiredCandidateBody({ ...f.receipt, candidate: { ...f.c, headSha: "9".repeat(40) } }, "Retired");
    if (defect === "receipt-repo") f.pr.body = retiredCandidateBody({ ...f.receipt, candidate: { ...f.c, repository: "foreign/package" } }, "Retired");
    if (defect === "body") f.pr.body = "<!-- pm-ops-retired-candidate-v1\nbroken";
    await assert.rejects(runReleaseContinuation("retired-branch"));
    assert.equal(f.calls.filter(call => call.method !== "GET").length, 0);
  });
});

test("a failed superseded close cannot leave an active receipt to block discovery", async () => {
  const f = remoteFixture(); f.pr.state = "open";
  const old = supersededPr(f.pr);
  const api: ReleaseApi = async (path, method = "GET", body) => {
    if (method === "PATCH") {
      const patch = body as { body?: string; state?: string };
      if (patch.state) throw new Error("synthetic close failure");
      Object.assign(old, patch); return {};
    }
    if (method === "POST") return {};
    return path.endsWith("/42") ? f.pr : old;
  };
  await assert.rejects(closeSuperseded([41], 42, f.c.repository, api), /Could not retire or close/);
  assert.equal(old.state, "open");
  assert.equal(parseCandidateReceipt(old.body), null);
  assert.deepEqual(parseCandidateReceipt(old.body, true), f.receipt);
  assert.deepEqual([f.pr, old].filter(pr => parseCandidateReceipt(pr.body)).map(pr => pr.number), [42]);
  for (const body of ["legacy owned release PR", null]) {
    Object.assign(old, { body });
    await assert.rejects(closeSuperseded([41], 42, f.c.repository, api), /Could not retire or close/);
    assert.equal(parseCandidateReceipt(old.body), null);
  }
});


test("preparation stamp binds a fresh run even when version metadata is already on main", async () => {
  await withAdapter(async f => {
    await runReleaseContinuation("stamp");
    const path = join(f.root, ".github/pm-release-candidate.json"), first = readFileSync(path, "utf8");
    assert.equal(JSON.parse(first).baseSha, f.c.baseSha);
    assert.equal(JSON.parse(first).version, f.c.version);
    process.env.GITHUB_RUN_ID = "11";
    await runReleaseContinuation("stamp");
    assert.notEqual(readFileSync(path, "utf8"), first);
    for (const [key, bad] of [["RELEASE_BASE_SHA", "bad"], ["NPM_VERSION", "latest"], ["GITHUB_RUN_ID", "1.5"], ["GITHUB_RUN_ID", "0"], ["GITHUB_RUN_ATTEMPT", "1.5"], ["GITHUB_RUN_ATTEMPT", "0"]]) {
      const before = process.env[key]; process.env[key] = bad;
      await assert.rejects(runReleaseContinuation("stamp"), /Malformed preparation/);
      if (before === undefined) delete process.env[key]; else process.env[key] = before;
    }
    process.env.GITHUB_REPOSITORY = "foreign"; process.env.CALLER_WORKFLOW = "foreign/.github/workflows/release.yml@main";
    await assert.rejects(runReleaseContinuation("stamp"), /Malformed preparation/);
  });
});

test("fresh retirement and retired-branch reuse refuse an intent changed after discovery", async () => {
  for (const transition of ["probe", "retired-branch"]) await withAdapter(async f => {
    advanceWithChangedSquash(f);
    if (transition === "retired-branch") f.pr.body = retiredCandidateBody(f.receipt, "Retired");
    const transport = globalThis.fetch; let reads = 0;
    globalThis.fetch = async (input, init) => {
      const target = String(input).endsWith("/pulls/42") && init?.method === "GET";
      const patch = target && ++reads === (transition === "probe" ? 4 : 2);
      const response = await transport(input, init);
      return patch ? new Response(JSON.stringify({ ...f.pr, body: transition === "probe" ? "changed after discovery" : null }), { status: 200 }) : response;
    };
    await assert.rejects(runReleaseContinuation(transition), /changed before retirement|branch identity changed|ownership or receipt changed/);
    assert.equal(f.calls.filter(call => call.method !== "GET").length, 0);
  });
});


test("successful preparation remains trusted after later cleanup fails, with exact-attempt job proof", async () => {
  const f = remoteFixture(); f.run.conclusion = "failure";
  assert.equal((await f.inspect()).action, "publish");
  assert.ok(f.calls.some(call => call.path.includes("/attempts/1/jobs?")));
  const rerun: ReleaseApi = (path, method, body) => path.endsWith("/runs/10/attempts/1") ? Promise.resolve({ ...f.run, run_attempt: 1 })
    : path.endsWith("/runs/10") ? Promise.resolve({ ...f.run, run_attempt: 2 }) : f.api(path, method, body);
  assert.equal((await inspectCandidate(f.receipt, f.options, rerun, f.registry, () => ({ states: ["SUCCESS"], review: "APPROVED" }))).action, "publish");
  for (const [status, conclusion] of [["in_progress", "success"], ["completed", "failure"], ["completed", null]]) {
    await assert.rejects(inspectJobProof(f, { total_count: 1, jobs: [{ name: "prepare", status, conclusion, run_id: f.c.runId, head_sha: f.c.baseSha }] }), /Untrusted/);
  }
});

test("preparation job proof refuses missing, duplicate, truncated or changing pages", async () => {
  const f = remoteFixture(), job = { name: "prepare", status: "completed", conclusion: "success", run_id: f.c.runId, head_sha: f.c.baseSha };
  for (const data of [{ total_count: -1, jobs: [] }, { total_count: 0, jobs: [] }, { total_count: 1, jobs: [] }, { total_count: 2, jobs: [job, job] }, { total_count: 1, jobs: null }]) {
    await assert.rejects(inspectJobProof(f, data), /preparation job|paginated/);
  }
  for (const patch of [{ run_id: 999 }, { head_sha: "9".repeat(40) }]) {
    await assert.rejects(inspectJobProof(f, { total_count: 1, jobs: [{ ...job, ...patch }] }), /job identity/);
  }
  for (const changing of [false, true]) {
    const inspect = () => inspectJobProof(f, path => ({ total_count: changing && path.endsWith("page=2") ? 102 : 101,
      jobs: path.endsWith("page=1") ? Array.from({ length: 100 }, () => ({ ...job, name: "other" })) : [job] }));
    if (changing) await assert.rejects(inspect(), /job count/);
    else assert.equal((await inspect()).action, "publish");
  }
});

test("a changed squash parent or tree retires on current main, allowing the next preparation without publication", async () => {
  for (const changed of ["parent", "tree", "version"]) await withAdapter(async f => {
    if (changed === "parent") f.state.parents = ["9".repeat(40)];
    if (changed === "tree") f.state.tree = "9".repeat(40);
    if (changed === "version") f.state.pkgVersion = "2026.11.7";
    assert.equal(f.state.main, f.e.pr.mergedSha);
    await assert.rejects(runReleaseContinuation("verify"), /current-source identity/);
    await runReleaseContinuation("probe");
    const output = readFileSync(join(f.root, "output"), "utf8");
    assert.match(output, /pending=false\naction=stranded/);
    assert.match(output, /^merged=true$/m);
    assert.equal(parseCandidateReceipt(f.pr.body), null);
    assert.ok(f.state.comments.some(comment => comment.body.includes("squash parent, tree or package version") && comment.body.includes("previous published tag")));
    assert.equal(f.calls.some(call => call.method !== "GET" && /releases|git\/refs/.test(call.path)), false);
    assert.equal((await freshPreparation(f)).version, f.c.version);
  });
});

test("the verify adapter refuses a stale trigger even when every current merged identity agrees", async () => {
  await withAdapter(async f => {
    assert.equal(f.state.main, f.e.pr.mergedSha);
    process.env.TRIGGER_SHA = "9".repeat(40);
    await assert.rejects(runReleaseContinuation("verify"), /current-source identity/);
    assert.equal(f.calls.filter(call => call.method !== "GET").length, 0);
    assert.deepEqual(parseCandidateReceipt(f.pr.body), f.receipt);
  });
});

test("trusted tool source is bound to the original run and preserves legacy receipts", async () => {
  const f = remoteFixture();
  assert.equal((await f.inspect()).toolsSha, f.c.toolsSha);
  assert.equal((await f.inspect()).signerWorkflow, "unbraind/pm-ops/.github/workflows/daily-release.yml@refs/heads/main");
  delete f.c.toolsSha; f.pr.body = candidateBody(f.receipt);
  assert.equal((await f.inspect()).toolsSha, "f".repeat(40));
  for (const referenced of [[], [{ path: "foreign/workflow@main", sha: "f".repeat(40) }],
    [{ path: "unbraind/pm-ops/.github/workflows/daily-release.yml@main", sha: "bad" }], [...f.run.referenced_workflows, ...f.run.referenced_workflows]]) {
    f.run.referenced_workflows = referenced; await assert.rejects(f.inspect(), /tools commit/);
  }
  const fresh = remoteFixture(); fresh.run.referenced_workflows[0].sha = "9".repeat(40);
  await assert.rejects(fresh.inspect(), /tools commit/);
  const version = remoteFixture();
  const api: ReleaseApi = async (path, method, body) => path.startsWith("repos/unbraind/pm-ops/contents/") ? { content: Buffer.from('{"name":"pm-ops","version":"9999.1.1"}').toString("base64") } : version.api(path, method, body);
  await assert.rejects(inspectCandidate(version.receipt, version.options, api, version.registry), /tools version/);
});

test("preparation authenticates both workflow references at one commit", async () => {
  const f = remoteFixture();
  const daily = f.run.referenced_workflows[0];
  const nested = { path: "unbraind/pm-ops/.github/workflows/release-coverage.yml@" + daily.sha, sha: daily.sha };
  f.run.referenced_workflows = [nested, daily];
  assert.equal((await f.inspect()).toolsSha, daily.sha);
  // The shard and report jobs both call the same reusable workflow.
  f.run.referenced_workflows = [daily, nested, nested];
  assert.equal((await f.inspect()).toolsSha, daily.sha);
  for (const refs of [
    [daily, { ...nested, sha: "9".repeat(40) }],
    [daily, nested, { ...nested, path: "unbraind/pm-ops/.github/workflows/unknown.yml@main" }],
    [nested],
  ]) {
    f.run.referenced_workflows = refs;
    await assert.rejects(f.inspect(), /tools commit/);
  }
});

test("a forged registry signature preserves active intent instead of repairing or clearing it", async () => {
  await withAdapter(async f => {
    f.state.registry = true;
    await assert.rejects(runProductionContinuation("probe", async () => { throw new Error("Invalid Sigstore signature"); }), /Invalid Sigstore signature/);
    assertIntentRetained(f);
  });
});

test("legacy self-caller derives its exact source tools from main when referenced workflows are absent", async () => {
  const f = remoteFixture();
  f.c.repository = "unbraind/pm-ops"; delete f.c.toolsSha;
  f.options.repository = f.c.repository; f.run.repository.full_name = f.c.repository;
  f.pr.head.repo.full_name = f.c.repository; f.pr.base.repo.full_name = f.c.repository;
  f.c.packageName = "pm-ops"; f.state.pkgName = "pm-ops";
  Reflect.deleteProperty(f.run, "referenced_workflows"); f.pr.body = candidateBody(f.receipt);
  assert.equal((await f.inspect()).toolsSha, f.c.baseSha);
  f.options.repository = "other/package";
  await assert.rejects(f.inspect());
});

test("production adapter cryptographically refuses unsigned registry JSON without an injected verifier", async () => {
  const f = remoteFixture(); f.state.registry = true;
  await assert.rejects(inspectProductionCandidate(f.receipt, f.options, f.api, f.registry, () => ({ states: ["SUCCESS"], review: "APPROVED" })));
  assert.equal(f.calls.filter(call => call.method !== "GET").length, 0);
});


test("registry proof separates the authenticated reusable signer from signed caller source identity", async () => {
  const f = remoteFixture(); f.state.registry = true; let verified = false;
  await inspectProductionCandidate(f.receipt, f.options, f.api, f.registry, () => ({ states: ["SUCCESS"], review: "APPROVED" }), async (_bundle, identity) => {
    assert.equal(identity.repository, f.c.repository); assert.equal(identity.workflow, f.c.workflow);
    assert.equal(identity.signerWorkflow, "unbraind/pm-ops/.github/workflows/daily-release.yml@refs/heads/main"); verified = true;
  });
  assert.equal(verified, true);
});

test("changed caller config retires open or merged unpublished intent even when the project path changes", async () => {
  for (const merged of [false, true]) await withAdapter(async f => {
    setMergeState(f, merged);
    if (!merged) f.pr.auto_merge = { merge_method: "squash" };
    process.env.RELEASE_CONFIG = '{"node-version":"26","npm-project-dir":"new-project"}';
    process.env.NPM_PROJECT_DIR = "new-project";
    await runReleaseContinuation("probe");
    assert.match(readFileSync(join(f.root, "output"), "utf8"), /pending=false/);
    assert.match(readFileSync(join(f.root, "output"), "utf8"), /retired=true/);
    assert.equal(parseCandidateReceipt(f.pr.body), null);
    assert.ok(!f.calls.some(call => call.path.includes("contents/new-project")));
    if (!merged) {
      assert.match(readFileSync(join(f.root, "merge-args"), "utf8"), /--disable-auto/);
      assert.equal(f.pr.auto_merge, null);
      assert.equal(f.pr.state, "closed");
      await runReleaseContinuation("retired-branch");
    }
    assert.equal((await freshPreparation(f)).configDigest, releaseConfigDigest(JSON.parse(process.env.RELEASE_CONFIG)));
  });
});

test("config-change recovery retains attempted, published or unavailable intent and old deliveries cannot retire it", async () => {
  for (const merged of [false, true]) for (const evidence of ["attempt", "registry", "tag", "release", "outage"]) await withAdapter(async f => {
    setMergeState(f, merged);
    process.env.RELEASE_CONFIG = '{"node-version":"26"}';
    if (evidence === "attempt") f.state.comments.push({ user: { login: "github-actions[bot]" }, body: `<!-- pm-ops-publication-v1\n${JSON.stringify({ candidate: releaseDigest(JSON.stringify(f.c)) })}\n-->` });
    if (evidence === "registry") f.state.registry = true;
    if (evidence === "tag" || evidence === "release") f.state.tag = f.e.pr.mergedSha;
    if (evidence === "release") f.state.release = true;
    if (evidence === "outage") f.state.registryUnavailable = true;
    await assert.rejects(runReleaseContinuation("probe"));
    assertIntentRetained(f);
  });
  await withAdapter(async f => {
    process.env.RELEASE_CONFIG = '{"node-version":"26"}'; process.env.TRIGGER_SHA = "9".repeat(40);
    await runReleaseContinuation("probe");
    assert.match(readFileSync(join(f.root, "output"), "utf8"), /pending=true/);
    assertIntentRetained(f);
  });
});

test("open config retirement refuses a failed auto-merge cancellation before changing durable intent", async () => {
  await withAdapter(async f => {
    setMergeState(f, false);
    f.pr.auto_merge = { merge_method: "squash" };
    process.env.RELEASE_CONFIG = '{"node-version":"26"}';
    f.control.ignoreDisable = true;
    await assert.rejects(runReleaseContinuation("probe"), /persistence was not confirmed/);
    assert.equal(f.pr.state, "open");
    assert.equal(f.pr.auto_merge?.merge_method, "squash");
    assertIntentRetained(f);
  });
});

test("contents-read policy exposes all required apps without administration and refuses missing or ruleset evidence", () => {
  const previous = process.env.GITHUB_REPOSITORY; process.env.GITHUB_REPOSITORY = "example/package";
  try {
    const valid = protectionFixture(); assert.deepEqual(valid.read().states, ["SUCCESS", "SUCCESS"]);
    assert.ok(valid.calls.some(args => args[1].endsWith("/branches/main")));
    assert.ok(valid.calls.every(args => !args.some(arg => /branchProtectionRule|\/protection/.test(arg))));
    for (const app of [null, -1, 7]) { valid.branch.protection.required_status_checks.checks[0].app_id = app; assert.equal(valid.read().states[0], "SUCCESS"); }
    for (const change of [
      (f: ReturnType<typeof protectionFixture>) => { f.branch.name = "foreign"; },
      (f: ReturnType<typeof protectionFixture>) => { f.branch.protected = false; },
      (f: ReturnType<typeof protectionFixture>) => { f.branch.protection.enabled = false; },
      (f: ReturnType<typeof protectionFixture>) => { f.branch.protection.required_status_checks.enforcement_level = "off"; },
      (f: ReturnType<typeof protectionFixture>) => { Reflect.deleteProperty(f.branch.protection, "required_status_checks"); },
      (f: ReturnType<typeof protectionFixture>) => { Object.assign(f.branch.protection.required_status_checks, { contexts: null }); },
      (f: ReturnType<typeof protectionFixture>) => { Object.assign(f.branch.protection.required_status_checks, { checks: null }); },
      (f: ReturnType<typeof protectionFixture>) => { f.branch.protection.required_status_checks.checks = []; },
      (f: ReturnType<typeof protectionFixture>) => { f.branch.protection.required_status_checks.checks[0].context = ""; },
      (f: ReturnType<typeof protectionFixture>) => { f.branch.protection.required_status_checks.checks[0].app_id = -2; },
      (f: ReturnType<typeof protectionFixture>) => { f.branch.protection.required_status_checks.contexts.push("missing"); },
      (f: ReturnType<typeof protectionFixture>) => { f.branch.protection.required_status_checks.contexts = ["CI"]; },
      (f: ReturnType<typeof protectionFixture>) => { f.state.rules = {}; },
      (f: ReturnType<typeof protectionFixture>) => { f.state.rules = [{ type: "required_status_checks" }]; },
      (f: ReturnType<typeof protectionFixture>) => { f.pr.baseRefName = "foreign"; },
      (f: ReturnType<typeof protectionFixture>) => { f.pr.reviewDecision = "unknown"; },
      (f: ReturnType<typeof protectionFixture>) => { f.nodes[0].name = "unrepresented"; },
      (f: ReturnType<typeof protectionFixture>) => { f.pr.commits.nodes = []; },
    ]) { const f = protectionFixture(); change(f); assert.throws(f.read, /incomplete/); }
  } finally { if (previous === undefined) delete process.env.GITHUB_REPOSITORY; else process.env.GITHUB_REPOSITORY = previous; }
});

test("a changed receipt cannot hide an earlier bot publication attempt during config retirement", async () => {
  await withAdapter(async f => {
    const original = releaseDigest(JSON.stringify(f.c));
    f.state.comments.push({ user: { login: "github-actions[bot]" }, body: `<!-- pm-ops-publication-v1\n${JSON.stringify({ candidate: original })}\n-->` });
    f.c.configDigest = "9".repeat(64); f.pr.body = candidateBody(f.receipt);
    await assert.rejects(runReleaseContinuation("probe"), /attempt identity disagrees/);
    assertIntentRetained(f);
    assert.equal(f.state.comments.length, 1);
  });
});

test("receipt boundary accepts the real release PR with generic review bot text outside the record", () => {
  const original = readFileSync(new URL("fixtures/release-pr-265.md", import.meta.url), "utf8").trimEnd();
  const receipt = parseCandidateReceipt(original)!;
  assert.equal(receipt.artifactId, 13861624524);
  assert.equal(receipt.candidate.version, "2026.11.11");
  for (const summary of ["\n\n## Summary by Sourcery\nGeneric release summary.", "\n\nGeneric cubic summary.\n<!-- End of auto-generated description by cubic. -->"]) {
    assert.deepEqual(parseCandidateReceipt("Generic bot introduction.\n" + original + summary), receipt);
    assert.deepEqual(parseCandidateReceipt(original + summary + "\n-->"), receipt);
  }
  for (const body of [original + original, original.slice(0, -1), original.replace('"schema":1', '"schema":invalid')]) {
    assert.throws(() => parseCandidateReceipt(body));
  }
});

/** Share authoritative required-check selection and current-run responses across diagnosis cases. */
function diagnosisFixture() {
  const f = remoteFixture(), protection = protectionFixture(); setMergeState(f, false);
  const run = { id: 201, head_sha: f.c.headSha, event: "pull_request", status: "completed", conclusion: "action_required" as string | null,
    html_url: "https://github.com/example/package/actions/runs/201" };
  const runs = [run], check = protection.nodes[0];
  Object.assign(check, { conclusion: "ACTION_REQUIRED", detailsUrl: run.html_url + "/job/301" });
  check.checkSuite!.workflowRun = { url: run.html_url };
  const proof = () => {
    const previous = process.env.GITHUB_REPOSITORY; process.env.GITHUB_REPOSITORY = f.c.repository;
    try { return requiredProtection(42, f.c.headSha, protection.run, true); }
    finally { if (previous === undefined) delete process.env.GITHUB_REPOSITORY; else process.env.GITHUB_REPOSITORY = previous; }
  };
  const api: ReleaseApi = async (path, method, body) => {
    if (path.includes("/actions/runs?")) return { workflow_runs: runs };
    if (path.includes("/check-runs?")) return { check_runs: protection.nodes.filter(node => node.__typename === "CheckRun").map(node => ({
      name: node.name, head_sha: f.c.headSha, status: node.status?.toLowerCase(), conclusion: node.conclusion?.toLowerCase(), html_url: node.detailsUrl,
    })) };
    if (path.includes("/statuses?")) return protection.nodes.filter(node => node.__typename === "StatusContext").map(node => ({ context: node.context, state: node.state?.toLowerCase(), target_url: node.targetUrl }));
    return f.api(path, method, body);
  };
  return { ...f, protection, run, runs, check, proof, api, reason: () => releaseWaitReason(42, f.c.headSha, f.c.repository, api, proof) };
}

test("release diagnosis re-reads approved-then-failed runs and names current failing checks", async () => {
  const f = diagnosisFixture();
  assert.match(await f.reason(), /awaiting workflow approval/);
  Object.assign(f.run, { conclusion: "failure" }); Object.assign(f.check, { conclusion: "FAILURE" });
  const reason = await f.reason();
  assert.match(reason, /failing: CI.*actions\/runs\/201\/job\/301/);
  assert.doesNotMatch(reason, /approval/);
});

for (const [state, remedy] of [["behind", /update the release branch/], ["dirty", /regenerate the release metadata/]] as const) {
  test(`release diagnosis refuses an approval explanation for a green ${state.toUpperCase()} branch`, async () => {
    const f = remoteFixture(); Object.assign(f.pr, { state: "open", merged: false, mergeable_state: state });
    const reason = await releaseWaitReason(42, f.c.headSha, f.c.repository, f.api);
    assert.match(reason, new RegExp(state.toUpperCase())); assert.match(reason, remedy); assert.doesNotMatch(reason, /approval/);
  });
}

test("release diagnosis allows only currently waiting exact-head PR runs to explain approval", async () => {
  const f = diagnosisFixture(); Object.assign(f.run, { status: "waiting", conclusion: null });
  assert.match(await f.reason(), /awaiting workflow approval/);
  Object.assign(f.run, { status: "action_required" });
  assert.match(await f.reason(), /awaiting workflow approval/);
  for (const change of [{ status: "in_progress" }, { status: "waiting", head_sha: "foreign" }, { head_sha: f.c.headSha, event: "workflow_dispatch" }]) {
    Object.assign(f.run, change);
    const reason = await f.reason();
    assert.match(reason, /still settling/); assert.doesNotMatch(reason, /approval/);
  }
  Object.assign(f.pr.head, { sha: "changed" });
  await assert.rejects(f.reason(), /head or ownership changed/);
});

test("disabled squash does not disguise a waiting or failed required check", async () => {
  const f = diagnosisFixture(); f.pr.mergeable_state = "clean";
  const api: ReleaseApi = (path, method, body) => path === "repos/" + f.c.repository
    ? Promise.resolve({ allow_squash_merge: false }) : f.api(path, method, body);
  const reason = () => releaseWaitReason(f.pr.number, f.c.headSha, f.c.repository, api, f.proof);
  assert.match(await reason(), /awaiting workflow approval/);
  Object.assign(f.run, { status: "in_progress", conclusion: null });
  Object.assign(f.check, { status: "IN_PROGRESS", conclusion: null });
  assert.match(await reason(), /still settling/);
  Object.assign(f.check, { status: "COMPLETED", conclusion: "FAILURE" });
  assert.match(await reason(), /failing: CI/);
});

test("forbidden protected squash is terminal in the next hourly probe and keeps its receipt", async () => {
  await withAdapter(async f => {
    setMergeState(f, false);
    f.pr.mergeable_state = "clean";
    f.state.main = f.c.baseSha;
    process.env.TRIGGER_SHA = f.c.baseSha;
    f.pr.body = "New release PR";
    const gh = join(f.root, "gh");
    writeFileSync(gh, readFileSync(gh, "utf8").replace('"pr merge")', '"pr merge") echo "Squash merges are not allowed on this repository" >&2; exit 1 ;;\n"unused")'));
    await assert.rejects(runReleaseContinuation("request"), /Command failed.*--squash/);
    assert.equal(f.pr.auto_merge, null);
    assert.equal(f.state.comments.length, 1);
    const journal = f.state.comments[0].body;
    assert.ok(journal.includes(JSON.stringify(f.receipt)));
    const transport = globalThis.fetch;
    let allowed = false;
    globalThis.fetch = async (input, init) => String(input) === "https://api.github.com/repos/" + f.c.repository
      ? Response.json({ default_branch: "main", allow_squash_merge: allowed }) : transport(input, init);

    await assert.rejects(probeOutput(f), /Squash merges are not allowed on this repository.*Settings/);
    assert.doesNotMatch(readFileSync(join(f.root, "output"), "utf8"), /resume_refresh=true/);
    assert.deepEqual(f.state.comments.map(comment => comment.body), [journal]);
    assert.equal(f.control.writes, 1);
    allowed = true;
    assert.match(await probeOutput(f), /^resume_refresh=true$/m);
  });
});

test("pending continuation reports the current blocker through the real entry point", async () => {
  await withAdapter(async f => {
    setMergeState(f, false); f.pr.mergeable_state = "behind"; f.state.main = f.c.baseSha; process.env.TRIGGER_SHA = f.c.baseSha;
    await runReleaseContinuation("probe");
    assert.match(readFileSync(join(f.root, "output"), "utf8"), /action=pending/);
    assert.equal(f.calls.filter(call => call.path.endsWith("/pulls/42")).length, 4);
  });
});

test("publishing signer uses the job ref while resumed preparation retains its independent SHA", async () => {
  const f = remoteFixture();
  f.run.referenced_workflows[0].path = "unbraind/pm-ops/.github/workflows/daily-release.yml@" + f.c.toolsSha;
  const result = await f.inspect();
  assert.equal(result.toolsSha, f.c.toolsSha);
  assert.equal(result.signerWorkflow, f.options.publishingWorkflowRef);
  assert.notEqual(result.signerWorkflow.split("@")[1], result.toolsSha);
  f.options.publishingWorkflowRef = "unbraind/pm-ops/.github/workflows/daily-release.yml@" + "9".repeat(40);
  assert.equal((await f.inspect()).signerWorkflow, f.options.publishingWorkflowRef);
  const tag = f.c.tag, local = "unbraind/pm-ops/.github/workflows/daily-release.yml@refs/tags/" + tag;
  assert.equal(publishingSignerWorkflow(local, tag), local);
  assert.throws(() => publishingSignerWorkflow(local, "v2026.11.07"), /Untrusted/);
  assert.equal(publishingSignerWorkflow("unbraind/pm-ops/.github/workflows/daily-release.yml@refs/heads/main"), "unbraind/pm-ops/.github/workflows/daily-release.yml@refs/heads/main");
});

test("historical resumed pm-ops publication verifies real signed provenance with a different preparation pin", async () => {
  const f = remoteFixture();
  const receipt = parseCandidateReceipt(readFileSync(new URL("fixtures/release-pr-265.md", import.meta.url), "utf8"))!;
  const publication = JSON.parse(readFileSync(new URL("fixtures/release-publication-43272393997.json", import.meta.url), "utf8")) as {
    head_sha: string; referenced_workflows: { path: string; ref: string; sha: string }[];
  };
  const signed = JSON.parse(readFileSync(new URL("fixtures/provenance/pm-ops-2026.11.11.json", import.meta.url), "utf8"));
  Object.assign(f.c, receipt.candidate); f.receipt.artifactId = receipt.artifactId;
  Object.assign(f.pr, { body: candidateBody(f.receipt), merge_commit_sha: publication.head_sha });
  Object.assign(f.pr.head, { sha: f.c.headSha }); f.pr.head.repo.full_name = f.pr.base.repo.full_name = f.c.repository;
  f.e.pr.mergedSha = publication.head_sha;
  Object.assign(f.state, { main: publication.head_sha, tree: f.c.tree, parents: [f.c.baseSha], pkgVersion: f.c.version, pkgName: f.c.packageName, registry: true });
  Object.assign(f.run, { repository: { full_name: f.c.repository }, head_sha: f.c.baseSha, referenced_workflows: [{ path: "unbraind/pm-ops/.github/workflows/daily-release.yml@" + f.c.toolsSha, sha: f.c.toolsSha! }] });
  Object.assign(f.artifact, { workflow_run: { id: f.c.runId }, name: `verified-daily-release-${f.c.headSha}` });
  Object.assign(f.options, { repository: f.c.repository, triggerSha: publication.head_sha, configDigest: f.c.configDigest });
  // GitHub records the OIDC ref separately from the SHA-qualified implementation path.
  f.options.publishingWorkflowRef = publication.referenced_workflows[0].path.split("@")[0] + "@" + publication.referenced_workflows[0].ref;
  assert.notEqual(f.c.toolsSha, publication.referenced_workflows[0].sha);
  const registry = async (path: string) => path === "-/fixture-proof" ? signed : f.registry(path);
  const api: ReleaseApi = async (path, method, body) => {
    if (path.endsWith("/actions/runs/43272393997/attempts/1")) return { ...f.publicationRun, repository: { full_name: f.c.repository }, ...publication };
    if (path === `repos/${f.c.repository}/contents/package.json?ref=${publication.head_sha}`) return { content: Buffer.from(JSON.stringify({ name: f.c.packageName, version: f.c.version })).toString("base64") };
    return f.api(path, method, body);
  };
  const inspect = () => inspectProductionCandidate(f.receipt, f.options, api, registry, () => ({ states: ["SUCCESS"], review: "APPROVED" }));
  const verified = await inspect();
  assert.equal(verified.action, "recover"); // Already uploaded: recovery never admits another npm publication.
  assert.equal(verified.toolsSha, f.c.toolsSha);
  for (const ref of [f.c.toolsSha!, publication.referenced_workflows[0].sha]) {
    f.options.publishingWorkflowRef = "unbraind/pm-ops/.github/workflows/daily-release.yml@" + ref;
    assert.equal((await inspect()).action, "recover"); // A later current pin cannot replace the original publisher's signed ref.
  }
});

for (const [defect, ref] of [
  ["repository", "other/shared/.github/workflows/daily-release.yml@refs/heads/main"],
  ["workflow path", "unbraind/pm-ops/.github/workflows/foreign.yml@refs/heads/main"],
  ["foreign ref", "unbraind/pm-ops/.github/workflows/daily-release.yml@refs/heads/foreign"],
  ["missing ref", ""],
  ["unqualified ref", "unbraind/pm-ops/.github/workflows/daily-release.yml@main"],
]) {
  test(`publishing identity refuses ${defect} instead of falling back to preparation`, async () => {
    const f = remoteFixture(); f.options.publishingWorkflowRef = ref;
    await assert.rejects(f.inspect(), /publishing job workflow ref/);
  });
}

test("the entry point refuses a missing PUBLISHING_WORKFLOW_REF instead of falling back to preparation", async () => {
  // The environment fallback, not only the helper's empty-string input, must reach the publishing-identity refusal.
  for (const mode of ["verify", "attempt"]) await withAdapter(async f => {
    f.refresh(); delete process.env.PUBLISHING_WORKFLOW_REF;
    await assert.rejects(runReleaseContinuation(mode), /publishing job workflow ref/);
    assert.equal(f.control.writes, 0, "a refused identity must not write");
  });
});

/** Model an existing upload signed by one reusable pin while reconciliation runs another. */
function resumedPublicationFixture() {
  const f = remoteFixture(), canonical = "unbraind/pm-ops/.github/workflows/daily-release.yml@";
  const publisher = canonical + "3".repeat(40), current = canonical + "4".repeat(40);
  f.state.registry = true; f.options.publishingWorkflowRef = current;
  f.publicationRun.referenced_workflows = [{ path: publisher, sha: "3".repeat(40) }];
  const inspectSigned = (verify: NonNullable<Parameters<typeof inspectProductionCandidate>[5]>) => inspectProductionCandidate(
    f.receipt, f.options, f.api, f.registry, () => ({ states: ["SUCCESS"], review: "APPROVED" }), verify,
  );
  return { ...f, canonical, publisher, current, inspectSigned };
}

test("existing upload recovers through its original publishing pin after the current pin changes", async () => {
  const f = resumedPublicationFixture(), seen: string[] = [];
  const result = await f.inspectSigned(async (_bundle, expected) => {
    seen.push(expected.signerWorkflow!);
    assert.equal(expected.signerWorkflow, f.publisher, "The original certificate cannot authenticate the current job pin");
  });
  assert.equal(result.action, "recover"); assert.equal(result.signerWorkflow, f.publisher);
  assert.deepEqual(seen, [f.publisher]);
  assert.ok(f.calls.some(call => call.path.endsWith("/actions/runs/30/attempts/1")));
});

for (const [kind, actual] of [["neither publisher nor current job", "5"], ["current job but not the original publisher", "4"]]) {
  test(`existing upload refuses a signer matching ${kind}`, async () => {
    const f = resumedPublicationFixture(), seen: string[] = [];
    await assert.rejects(f.inspectSigned(async (_bundle, expected) => {
      seen.push(expected.signerWorkflow!);
      if (expected.signerWorkflow !== f.canonical + actual.repeat(40)) throw new Error("Certificate SAN mismatch");
    }), /Certificate SAN mismatch/);
    assert.deepEqual(seen, [f.publisher], "Refusal must use the authoritative publisher, rather than the current pin");
    assert.ok(f.calls.some(call => call.path.endsWith("/actions/runs/30/attempts/1")));
    assertIntentRetained(f);
  });
}

test("optional failures cannot hide required waiting workflows and optional-only failures are not blockers", async () => {
  const f = diagnosisFixture();
  f.protection.nodes.push(
    { __typename: "CheckRun", name: "optional lint", status: "COMPLETED", conclusion: "FAILURE", isRequired: false, detailsUrl: "https://github.com/example/package/actions/runs/202/job/302" },
    { __typename: "StatusContext", context: "optional status", state: "ERROR", isRequired: false },
  );
  f.protection.pr.commits.nodes[0].commit.statusCheckRollup.contexts.totalCount = f.protection.nodes.length;
  Object.assign(f.run, { status: "waiting", conclusion: null }); Object.assign(f.check, { status: "QUEUED", conclusion: null });
  const waiting = await f.reason();
  assert.match(waiting, /awaiting workflow approval:.*actions\/runs\/201/);
  assert.doesNotMatch(waiting, /optional|failing/);
  Object.assign(f.run, { status: "completed", conclusion: "success" }); Object.assign(f.check, { status: "COMPLETED", conclusion: "SUCCESS" });
  assert.match(await f.reason(), /still settling/);
  f.runs.push({ ...f.run, id: 202, status: "waiting", html_url: "https://github.com/example/package/actions/runs/202" });
  assert.doesNotMatch(await f.reason(), /approval|failing/);
  Object.assign(f.check, { conclusion: "FAILURE" });
  assert.match(await f.reason(), /failing: CI/);
  Reflect.deleteProperty(f.check, "detailsUrl");
  assert.match(await f.reason(), /failing: CI.*actions\/runs\/201/);
  Reflect.deleteProperty(f.check.checkSuite!, "workflowRun");
  assert.match(await f.reason(), /failing: CI \(no run link\)/);
  Object.assign(f.check, { conclusion: "SUCCESS" });
  Object.assign(f.protection.nodes[1], { state: "ERROR", targetUrl: "https://example.invalid/legacy" });
  assert.match(await f.reason(), /failing: legacy.*example\.invalid\/legacy/);
  Reflect.deleteProperty(f.protection.nodes[1], "targetUrl");
  assert.match(await f.reason(), /failing: legacy \(no run link\)/);
  assert.match(await releaseWaitReason(42, f.c.headSha, f.c.repository, f.api, () => ({})), /still settling/);
});


test("registry identity changed during publisher lookup remains unverified", async () => {
  const f = resumedPublicationFixture();
  const envelope = await f.registry("-/fixture-proof") as { attestations: { bundle: { dsseEnvelope: { payload: string } } }[] };
  const registry = async (path: string) => path === "-/fixture-proof" ? envelope : f.registry(path);
  const api: ReleaseApi = async (path, method, body) => {
    const response = await f.api(path, method, body);
    if (path.endsWith("/actions/runs/30/attempts/1")) envelope.attestations[0].bundle.dsseEnvelope.payload = Buffer.from("{}").toString("base64");
    return response;
  };
  await assert.rejects(inspectCandidate(f.receipt, f.options, api, registry, () => ({ states: ["SUCCESS"], review: "APPROVED" })), /identity disagrees/);
  assertIntentRetained(f);
});


test("current-main probe retires a registry coordinate that predates preparation and keeps its audit receipt", async () => {
  for (const attempted of [false, true]) await withAdapter(async f => {
    f.state.occupied = true;
    if (attempted) f.state.comments.push({ user: { login: "github-actions[bot]" }, body: "<!-- pm-ops-publication-v1\n" + JSON.stringify({ candidate: releaseDigest(JSON.stringify(f.c)) }) + "\n-->" });
    await assert.rejects(runReleaseContinuation("verify"), /current-source identity/);
    await assert.rejects(runReleaseContinuation("attempt"), /not admitted/);
    assert.match(await probeOutput(f), /pending=false\naction=occupied/);
    assert.equal(parseCandidateReceipt(f.pr.body), null);
    assert.deepEqual(parseCandidateReceipt(f.pr.body, true), f.receipt);
    assert.match(f.pr.body, /before this candidate was prepared/);
    assert.equal(f.calls.filter(call => call.method !== "GET").length, 2, "only retirement comment and receipt update");
    await assertRetiredBranchReusable(f);
  });
});

test("a changed squash parent keeps occupied and failed-attempt retirement distinct", async t => {
  const attemptedAt = "2026-11-06T04:00:00.000Z";
  const boundary = Date.parse(attemptedAt) + publicationSettleMs;
  const clock = t.mock.method(Date, "now", () => boundary + 1);
  const scenarios = [
    { name: "pre-existing version without an attempt", occupied: true, attempted: false, operator: false, clockOffset: 1, action: "occupied" },
    { name: "pre-existing version with an attempt", occupied: true, attempted: true, operator: false, clockOffset: 1, error: /identity disagrees/ },
    { name: "absent version with an attempt in automatic mode", occupied: false, attempted: true, operator: false, clockOffset: 1, error: /Merged source changed with publication evidence/ },
    { name: "pre-existing version in operator mode", occupied: true, attempted: true, operator: true, clockOffset: 1, error: /version exists on npm/ },
    { name: "absent version at the settle boundary", occupied: false, attempted: true, operator: true, clockOffset: 0, error: /Wait until more than 10 minutes/ },
    { name: "absent version after the settle window", occupied: false, attempted: true, operator: true, clockOffset: 1, action: "retire" },
  ];
  for (const scenario of scenarios) await t.test(scenario.name, async () => {
    await withAdapter(async f => {
      f.state.occupied = scenario.occupied;
      f.state.parents = ["8".repeat(40)];
      f.state.tree = "9".repeat(40);
      process.env.RETIRE_UNPUBLISHED = String(scenario.operator);
      clock.mock.mockImplementation(() => boundary + scenario.clockOffset);
      if (scenario.attempted) f.state.comments.push({
        user: { login: "github-actions[bot]" }, created_at: attemptedAt,
        body: "<!-- pm-ops-publication-v1\n" + JSON.stringify({
          candidate: releaseDigest(JSON.stringify(f.c)), commit: f.pr.merge_commit_sha, attemptedAt,
        }) + "\n-->",
      });

      if (scenario.error) {
        await assert.rejects(runReleaseContinuation("probe"), scenario.error);
        assertIntentRetained(f);
        return;
      }
      if (scenario.action === "occupied") {
        await assert.rejects(runReleaseContinuation("verify"), /current-source identity/);
        await assert.rejects(runReleaseContinuation("attempt"), /not admitted/);
      }
      assert.match(await probeOutput(f), new RegExp(`pending=false\\naction=${scenario.action}\\n`));
      assert.equal(parseCandidateReceipt(f.pr.body), null);
      assert.deepEqual(parseCandidateReceipt(f.pr.body, true), f.receipt);
      const writes = f.calls.filter(call => call.method !== "GET");
      assert.deepEqual(writes.map(call => [call.method, call.path]), [
        ["POST", `repos/${f.c.repository}/issues/${f.pr.number}/comments`],
        ["PATCH", `repos/${f.c.repository}/pulls/${f.pr.number}`],
      ]);
      assert.ok(!existsSync(join(f.root, "hooks")));
    });
  });
});

test("occupied-coordinate retirement refuses ambiguous history, registry errors and old deliveries", async () => {
  for (const published of ["2026-11-06T03:00:00Z", "2026-11-06T04:00:00Z", "invalid"]) await withAdapter(async f => {
    f.state.occupied = true; f.state.coordinatePublishedAt = published;
    await assert.rejects(runReleaseContinuation("probe"), /identity disagrees/);
    assertIntentRetained(f);
  });
  for (const history of [null, {}, { time: {} }, { time: { "2026.11.6": 123 } }]) {
    const f = remoteFixture(); f.state.occupied = true;
    const registry = async (path: string) => path === f.c.packageName ? history : f.registry(path);
    await assert.rejects(inspectCandidate(f.receipt, f.options, f.api, registry, () => ({ states: ["SUCCESS"], review: "APPROVED" })), /identity disagrees/);
    assertIntentRetained(f);
  }
  await withAdapter(async f => {
    f.state.occupied = true; f.run.created_at = "invalid";
    await assert.rejects(runReleaseContinuation("probe"), /identity disagrees/);
    assertIntentRetained(f);
    delete (f.run as { created_at?: string }).created_at;
    await assert.rejects(runReleaseContinuation("probe"), /identity disagrees/);
    assertIntentRetained(f);
  });
  await withAdapter(async f => {
    f.state.occupied = true; f.state.registryUnavailable = true;
    await assert.rejects(runReleaseContinuation("probe"), /registry outage/);
    assertIntentRetained(f);
    f.state.registryUnavailable = false; process.env.TRIGGER_SHA = "9".repeat(40);
    assert.match(await probeOutput(f), /pending=true/);
    assertIntentRetained(f);
  });
});

/** Render the candidate's actual npm hook policy from its Vienna version and sampled UTC squash day. */
function decemberHeading(expectedCommitTimestamp: string) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Vienna", year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date(expectedCommitTimestamp)).replaceAll("-", ".");
  const plan = decideDailyRelease({ today, expectedCommitTimestamp, mainSha: "a".repeat(40),
    existingPrs: [], hasChanges: true, releaseTags: [], lastRelease: null });
  const hooks = ["changelog:full", "changelog:check", "release:notes"];
  const original = new Map(hooks.map(hook => [hook, "pm-changelog --release-version-from-package --date-from-version"]));
  const scripts = rewriteReleaseHookDates(original, hooks, plan.heading_date, "unknown", plan.npm_version);
  return { plan, scripts, verify: (day: string) => assertReleaseHookHeadingDate(scripts, hooks, day, plan.npm_version) };
}

test("UTC rollover: the 00:53Z request rejects the 23:28Z preparation and a fresh gate restores the correct hooks", async t => {
  const prepared = decemberHeading("2026-12-15T23:28:00Z");
  const request = new Date("2026-12-16T00:53:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: request });
  assert.equal(prepared.plan.npm_version, "2026.12.16");
  assert.equal(prepared.plan.heading_date, "2026-12-15");
  assert.throws(() => prepared.verify("2026-12-16"), /heading day 2026-12-15 differs from verified merge commit day 2026-12-16/);
  await withAdapter(async f => {
    Object.assign(f.c, { version: prepared.plan.npm_version, tag: prepared.plan.tag, headingDay: prepared.plan.heading_date });
    process.env.NPM_VERSION = f.c.version;
    process.env.RELEASE_TAG = f.c.tag;
    f.refresh();
    await assert.rejects(runReleaseContinuation("request-heading"), /2026-12-15 differs from request UTC day 2026-12-16/);
    assert.equal(readFileSync(join(f.root, "output"), "utf8"), "restart_heading_day=2026-12-15\n");
    assert.deepEqual(f.calls, []);
    assert.equal(existsSync(join(f.root, "merges")), false);

    const restarted = decemberHeading(request.toISOString());
    assert.equal(restarted.plan.npm_version, prepared.plan.npm_version);
    assert.equal(restarted.plan.heading_date, "");
    for (const script of restarted.scripts.values()) assert.match(script, /--date-from-version/);
    restarted.verify("2026-12-16");
    process.env.RELEASE_EXPECTED_HEADING_DAY = "2026-12-16";
    await runReleaseContinuation("manifest");
    const candidate = JSON.parse(readFileSync(join(f.handoff, "candidate.json"), "utf8"));
    assert.equal(candidate.headingDay, "2026-12-16");
    assert.equal(candidate.version, "2026.12.16");
    await runReleaseContinuation("request-heading");
    process.env.VERIFIED_COMMIT = f.c.baseSha;
    await assert.rejects(runReleaseContinuation("request-heading"), /Missing verified preparation heading/);
    process.env.VERIFIED_COMMIT = f.c.headSha;
    process.env.RELEASE_BASE_SHA = f.c.headSha;
    await assert.rejects(runReleaseContinuation("request-heading"), /Missing verified preparation heading/);
    process.env.RELEASE_BASE_SHA = f.c.baseSha;
    delete process.env.RELEASE_EXPECTED_HEADING_DAY;
    await runReleaseContinuation("manifest");
    await assert.rejects(runReleaseContinuation("request-heading"), /Missing verified preparation heading/);
    process.env.IS_RUST = "true";
    await runReleaseContinuation("manifest");
    await runReleaseContinuation("request-heading");
  });
});

for (const mode of ["request", "finish-refresh", "resume-refresh"]) {
  test(`UTC rollover: a day change during the final live-base read prevents ${mode} from arming squash`, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-15T23:59:59Z") });
    await withAdapter(async f => {
      f.c.headingDay = "2026-12-15";
      f.refresh();
      await prepareSquashFixture(f, mode);
      changeDuringFinalBaseRead(() => t.mock.timers.setTime(Date.parse("2026-12-16T00:00:00Z")));
      await assert.rejects(runReleaseContinuation(mode), /differs from request UTC day 2026-12-16/);
      assert.equal(existsSync(join(f.root, "merges")), false);
      assert.match(await probeOutput(f), /action=refresh/);
    });
  });
}

test("UTC rollover: a squash armed at 23:44Z retires after a 00:30Z merge and leaves fresh preparation eligible", async t => {
  const prepared = decemberHeading("2026-12-15T23:25:00Z");
  assert.throws(() => prepared.verify("2026-12-16"), /heading day 2026-12-15 differs from verified merge commit day 2026-12-16/);
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-15T23:44:00Z") });
  await withAdapter(async f => {
    Object.assign(f.c, { version: prepared.plan.npm_version, tag: prepared.plan.tag, headingDay: prepared.plan.heading_date });
    f.state.pkgVersion = f.c.version;
    f.pr.head.ref = process.env.RELEASE_BRANCH = prepared.plan.release_branch;
    f.refresh();
    await prepareSquashFixture(f, "request");
    await runReleaseContinuation("request-heading");
    await runReleaseContinuation("request");
    assert.match(readFileSync(join(f.root, "merge-args"), "utf8"), /--auto --squash --match-head-commit/);

    t.mock.timers.setTime(Date.parse("2026-12-16T00:31:00Z"));
    setMergeState(f, true);
    f.state.main = process.env.TRIGGER_SHA = f.pr.merge_commit_sha!;
    f.state.squashTimestamp = f.pr.merged_at = "2026-12-16T00:30:00Z";
    process.env.MERGED_SHA = f.pr.merge_commit_sha!;
    const writes = f.control.writes;
    await assert.rejects(runReleaseContinuation("resume-merged"), /heading day differs from the verified squash/);
    assert.equal(f.control.writes, writes);
    assert.match(await probeOutput(f), /^pending=false\naction=retire-heading\nretired=true/m);
    assert.ok(f.state.comments.some(comment => /prepared heading day 2026-12-15 differs from verified squash day 2026-12-16/.test(comment.body)));
    assert.equal(await probeOutput(f), "pending=false\n");
    assert.ok(f.calls.filter(call => call.method !== "GET").every(call => call.path.includes("/issues/42/comments")));
    const restarted = decemberHeading("2026-12-16T00:31:00Z");
    assert.equal(restarted.plan.npm_version, prepared.plan.npm_version);
    restarted.verify("2026-12-16");
  });
});

test("UTC rollover: current-day merges, published versions and ambiguous attempts keep the existing continuation rules", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-16T00:31:00Z") });
  for (const control of ["same-day", "published", "attempt", "old-trigger", "cap", "bad-clock"]) await withAdapter(async f => {
    f.c.headingDay = "2026-12-15";
    f.refresh();
    f.state.squashTimestamp = control === "same-day" ? "2026-12-15T23:59:00Z" : "2026-12-16T00:30:00Z";
    if (control === "published") {
      f.state.registry = true;
      f.state.release = true;
      f.state.tag = f.pr.merge_commit_sha;
    }
    if (control === "attempt") f.state.comments.push({ user: { login: "github-actions[bot]" },
      body: '<!-- pm-ops-publication-v1\n' + JSON.stringify({ candidate: releaseDigest(JSON.stringify(f.c)) }) + '\n-->' });
    if (control === "old-trigger") process.env.TRIGGER_SHA = f.c.baseSha;
    if (control === "cap") f.state.publishedAt = "2026-12-16T00:01:00Z";
    if (control === "bad-clock") f.state.squashTimestamp = "";
    if (control === "cap" || control === "bad-clock" || control === "attempt") {
      await assert.rejects(runReleaseContinuation("probe"), /publication cap|committer timestamp|outcome is ambiguous/, control);
    } else {
      const expected = control === "same-day" ? "publish" : control === "published" ? "complete" : "retire-heading";
      assert.match(await probeOutput(f), new RegExp(`^pending=true\\naction=${expected}\\nretired=false`, "m"));
    }
    assertIntentRetained(f);
  });
});

test("UTC rollover: retirement refuses an unproven squash offset or new publication evidence", async () => {
  for (const control of ["offset", "epoch", "unsigned", "missing-signature", "missing-payload", "missing-committer", "missing-date",
    "draft", "registry", "main", "tag", "release", "late-attempt"]) await withAdapter(async f => {
    f.c.headingDay = "2026-12-15";
    f.refresh();
    f.state.squashTimestamp = "2026-12-16T00:30:00Z";
    const transport = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const path = String(input);
      if (control === "tag" && path.endsWith("/git/ref/tags/" + f.c.tag)
        && f.calls.some(call => call.path.endsWith("/git/ref/tags/" + f.c.tag))) f.state.tag = f.pr.merge_commit_sha;
      if (control === "release" && path.endsWith("/releases/tags/" + f.c.tag)
        && f.calls.some(call => call.path.endsWith("/releases/tags/" + f.c.tag))) f.state.release = true;
      const response = await transport(input, init);
      if (path.includes("/git/commits/")) {
        const commit = await response.json();
        if (control === "offset") commit.verification.payload = commit.verification.payload.replace("+0000", "-0100");
        if (control === "epoch") commit.verification.payload = commit.verification.payload.replace(/\d+ \+0000/, "0 +0000");
        if (control === "unsigned") commit.verification.verified = false;
        if (control === "missing-signature") delete commit.verification;
        if (control === "missing-payload") commit.verification.payload = null;
        if (control === "missing-committer") delete commit.committer;
        if (control === "missing-date") delete commit.committer.date;
        return Response.json(commit);
      }
      if (path.includes("/releases?") && control === "draft") {
        return Response.json([{ tag_name: f.c.tag, published_at: null, draft: true }]);
      }
      if (path.includes("/releases?") && control === "registry") Object.assign(f.state, { registry: true });
      if (path.includes("/releases?") && control === "late-attempt") {
        const attemptedAt = new Date(f.state.squashTimestamp).toISOString();
        f.state.comments.push({ user: { login: "github-actions[bot]" }, created_at: attemptedAt, body: `<!-- pm-ops-publication-v1\n${JSON.stringify({
          candidate: releaseDigest(JSON.stringify(f.c)), attemptedAt,
        })}\n-->` });
      }
      if (path.includes("/releases?") && control === "main" && path.includes("page=1") && f.calls.filter(call => call.path.includes("/releases?")).length === 2) {
        f.state.main = "8".repeat(40);
      }
      return response;
    };
    await assert.rejects(runReleaseContinuation("probe"), /committer timestamp|untouched publication intent|registry|npm|main changed/i, control);
    assertIntentRetained(f);
  });
});

test("UTC rollover: direct tag continuation still admits a matching heading at the verified squash", async () => {
  await withAdapter(async f => {
    f.c.headingDay = "2026-11-06";
    f.refresh();
    const merge = process.env.MERGED_SHA = f.pr.merge_commit_sha!;
    const ref = `refs/tags/${f.c.tag}`;
    const transport = globalThis.fetch;
    let squashUnavailable = true;
    globalThis.fetch = async (input, init) => {
      const path = String(input);
      if (squashUnavailable && path.includes("/git/commits/")) return new Response("{}", { status: 404 });
      if (path.includes("/workflows/release.yml/runs?")) return Response.json({ total_count: 1, workflow_runs: [
        { status: "queued", conclusion: null, head_sha: merge, head_branch: f.c.tag },
      ] });
      if (path.endsWith("/git/ref/tags/" + f.c.tag)) return Response.json({ ref, object: { type: "commit", sha: merge } });
      return transport(input, init);
    };
    process.env.MERGED_SHA = "wrong";
    await assert.rejects(runReleaseContinuation("resume-merged"), /Invalid protected merge commit/);
    process.env.MERGED_SHA = merge;
    await assert.rejects(runReleaseContinuation("resume-merged"), /Verified squash source changed/);
    squashUnavailable = false;
    f.state.parents = [f.c.baseSha, f.c.headSha];
    await assert.rejects(runReleaseContinuation("resume-merged"), /Verified squash source changed/);
    f.state.parents = [f.c.headSha];
    await assert.rejects(runReleaseContinuation("resume-merged"), /Verified squash source changed/);
    f.state.parents = [f.c.baseSha];
    await runReleaseContinuation("resume-merged");
    assertIntentRetained(f);
  });
});

test("heading-date continuation mirrors the generator at the committer offset despite publication after midnight", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-08T04:00:00Z") });
  const root = mkdtempSync(join(tmpdir(), "continuation-heading-"));
  const env = { npm_config_userconfig: join(root, "user.npmrc"), npm_config_globalconfig: join(root, "global.npmrc"), NPM_PROJECT_PATH: root, RELEASE_TIMEZONE: "Europe/Vienna", CHANGELOG_SCRIPT: "generate", CHANGELOG_CHECK_SCRIPT: "check", NOTES_SCRIPT: "notes", PATH: process.env.PATH };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  const lifecycle = Object.entries(process.env).filter(([key]) => /^npm_config_/i.test(key));
  const savedPolicy = process.env.PREPARED_NPM_LIFECYCLE;
  const savedConfigured = process.env.PREPARED_NPM_LIFECYCLE_CONFIGURED;
  delete process.env.PREPARED_NPM_LIFECYCLE;
  delete process.env.PREPARED_NPM_LIFECYCLE_CONFIGURED;
  for (const [key] of lifecycle) delete process.env[key];
  Object.assign(process.env, env);
  const restoreGitEnv = isolateFixtureGitEnv();
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    execFileSync("git", ["config", "--local", "tag.gpgSign", "false"], { cwd: root });
    const script = 'pm-changelog --date-fallback "2026-11-07"';
    const write = (scripts: unknown) => writeFileSync(join(root, "package.json"), JSON.stringify({ scripts }));
    for (const [timestamp, expectedDay] of [
      ["2026-11-06T23:30:00Z", "2026-11-06"],
      ["2026-11-07T00:30:00+01:00", "2026-11-07"],
    ]) {
      execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "--allow-empty", "-m", "Verified merge"], {
        cwd: root, env: { ...process.env, GIT_AUTHOR_DATE: "2026-11-05T12:00:00Z", GIT_COMMITTER_DATE: timestamp },
      });
      execFileSync("git", ["tag", "-f", "v2026.11.5"], { cwd: root });
      assert.equal(resolveReleaseContext({ cwd: root, version: "2026.11.5", dateFallback: "2026-11-07" }).date, expectedDay);
      writeFileSync(join(root, "CHANGELOG.md"), "## 2026.11.5 - 1999-12-31\n");
      const pin = `pm-changelog --date-fallback '${expectedDay}'`;
      write({ generate: `npm --if-present run before-changelog && ${pin}`, check: pin, notes: pin });
      for (const timezone of ["Europe/Vienna", "UTC"]) {
        process.env.RELEASE_TIMEZONE = timezone;
        await runReleaseContinuation("heading-date");
      }
      const wrongDay = expectedDay === "2026-11-06" ? "2026-11-07" : "2026-11-06";
      write({
        generate: pin, check: pin, notes: "npm run --silent notes:forward -- --stdout",
        "notes:forward": "npm run-script notes:generator --",
        "notes:generator": `timeout 60 pm-changelog --date-fallback ${wrongDay}`,
      });
      await assert.rejects(runReleaseContinuation("heading-date"), new RegExp(`${wrongDay}.*${expectedDay}.*retire-unpublished`));
    }
    const npmrc = join(root, ".npmrc");
    write({ generate: script, check: script, notes: script, pregenerate: "pm-changelog --date-fallback 2026-11-06" });
    if (process.platform !== "win32") {
      const cli = npmCli();
      const [active, shim] = [join(root, "active-npm"), join(root, "shim")];
      for (const dir of [active, shim]) mkdirSync(dir);
      writeFileSync(join(shim, "npm"), "#!/bin/sh\nexit 91\n", { mode: 0o755 });
      process.env.PATH = [shim, env.PATH].join(delimiter);
      writeFileSync(npmrc, "ignore-scripts=true\n");
      await assert.rejects(runReleaseContinuation("heading-date"), /ignore-scripts.*pregenerate/);
      rmSync(npmrc);
      symlinkSync(cli, join(active, "npm"));
      process.env.PATH = [active, process.env.PATH].join(delimiter);
    }
    await assert.rejects(runReleaseContinuation("heading-date"), /ignore-scripts.*pregenerate/);
    writeFileSync(npmrc, "ignore-scripts=true\n");
    await runReleaseContinuation("heading-date");
    writeFileSync(npmrc, "ignore-scripts=false\n");
    await assert.rejects(runReleaseContinuation("heading-date"), /2026-11-06.*2026-11-07.*retire-unpublished/);
    process.env.PREPARED_NPM_LIFECYCLE = "false";
    await runReleaseContinuation("heading-date");
    writeFileSync(npmrc, "ignore-scripts=true\n");
    process.env.PREPARED_NPM_LIFECYCLE = "true";
    await assert.rejects(runReleaseContinuation("heading-date"), /retire-unpublished/);
    process.env.PREPARED_NPM_LIFECYCLE = "";
    await runReleaseContinuation("heading-date");
    writeFileSync(npmrc, "ignore-scripts=false\n");
    await assert.rejects(runReleaseContinuation("heading-date"), /retire-unpublished/);
    writeFileSync(npmrc, "ignore-scripts=true\n");
    for (const value of ["unknown", "invalid"]) {
      process.env.PREPARED_NPM_LIFECYCLE = value;
      await assert.rejects(runReleaseContinuation("heading-date"), /ignore-scripts.*pregenerate/);
    }
    write({ generate: script, check: script, notes: "npm --ignore-scripts=false run bridge", bridge: "npm run writer",
      writer: script, prewriter: "pm-changelog --date-fallback 2026-11-06" });
    process.env.PREPARED_NPM_LIFECYCLE = "false";
    process.env.PREPARED_NPM_LIFECYCLE_CONFIGURED = "false";
    writeFileSync(npmrc, "ignore-scripts=false\n");
    await runReleaseContinuation("heading-date");
    process.env.PREPARED_NPM_LIFECYCLE_CONFIGURED = "true";
    writeFileSync(npmrc, "ignore-scripts=true\n");
    await assert.rejects(runReleaseContinuation("heading-date"), /2026-11-06.*2026-11-07.*retire-unpublished/);
    delete process.env.PREPARED_NPM_LIFECYCLE_CONFIGURED;
    delete process.env.PREPARED_NPM_LIFECYCLE;
    for (const bad of [undefined, null, 1, "", " "]) {
      write({ generate: script, check: script, notes: bad });
      await assert.rejects(runReleaseContinuation("heading-date"), /Missing changelog hook: notes/);
    }
    write(undefined);
    await assert.rejects(runReleaseContinuation("heading-date"), /Missing changelog hook: generate/);
  } finally {
    restoreGitEnv();
    if (savedPolicy === undefined) delete process.env.PREPARED_NPM_LIFECYCLE;
    else process.env.PREPARED_NPM_LIFECYCLE = savedPolicy;
    if (savedConfigured === undefined) delete process.env.PREPARED_NPM_LIFECYCLE_CONFIGURED;
    else process.env.PREPARED_NPM_LIFECYCLE_CONFIGURED = savedConfigured;
    Object.assign(process.env, Object.fromEntries(lifecycle));
    Object.keys(env).forEach(key => {
      const saved = previous[key];
      if (saved !== undefined) process.env[key] = saved;
      else delete process.env[key];
    });
    rmSync(root, scratchRemovalOptions);
    t.mock.timers.reset();
  }
});

test("scheduled reconciliation after an unrelated commit dispatches the merge, publishes its bytes and retries tag and Release repair", async () => {
  await withAdapter(async f => {
    const repo = join(f.root, "git"), remote = join(f.root, "origin.git");
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", env: gitFixtureEnv() }).trim();
    git("init", "--bare", remote); git("init", "-b", "main");
    git("config", "user.name", "Release Test"); git("config", "user.email", "release@example.org");
    git("commit", "--allow-empty", "-m", "base");
    const base = git("rev-parse", "HEAD");
    git("switch", "-c", f.pr.head.ref);
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: f.c.packageName, version: f.c.version }));
    git("add", "package.json"); git("commit", "-m", "verified metadata");
    f.c.headSha = f.pr.head.sha = git("rev-parse", "HEAD");
    f.artifact.name = "verified-daily-release-" + f.c.headSha;
    git("switch", "main"); git("merge", "--squash", f.pr.head.ref); git("commit", "-m", "protected release merge");
    const merged = git("rev-parse", "HEAD");
    f.c.tree = f.state.tree = git("rev-parse", "HEAD^{tree}");
    git("commit", "--allow-empty", "-m", "unrelated sync");
    const advanced = git("rev-parse", "HEAD");
    git("remote", "add", "origin", remote); git("push", "origin", "main");
    f.c.baseSha = f.run.head_sha = base; f.state.parents = [base];
    f.pr.merge_commit_sha = f.e.pr.mergedSha = f.publicationRun.head_sha = merged;
    f.state.main = process.env.TRIGGER_SHA = advanced; f.refresh();
    assert.match(await probeOutput(f), /pending=true\naction=resume/);
    assertIntentRetained(f);
    const ref = "refs/tags/" + f.c.tag;
    const transport = globalThis.fetch;
    let creations = 0, dispatches = 0;
    globalThis.fetch = async (input, init) => {
      const url = String(input), authorization = new Headers(init?.headers).get("Authorization");
      assert.equal(authorization, url.startsWith("https://api.github.com/") ? "Bearer synthetic-token" : null);
      assert.doesNotMatch(url, /\/rulesets\/|\/protection$/);
      if (url.endsWith("/git/ref/" + ref.slice(5))) return f.state.tag
        ? Response.json({ ref, object: { type: "commit", sha: f.state.tag } }) : new Response("{}", { status: 404 });
      if (url.endsWith("/git/refs")) {
        assert.deepEqual(JSON.parse(String(init?.body)), { ref, sha: merged });
        git("--git-dir", remote, "update-ref", ref, merged, "0".repeat(40));
        f.state.tag = git("--git-dir", remote, "rev-parse", ref); creations++;
        return Response.json({});
      }
      if (url.includes("/workflows/release.yml/runs?")) return Response.json({ total_count: 0, workflow_runs: [] });
      if (url.endsWith("/workflows/release.yml/dispatches")) {
        assert.equal(f.state.tag, merged); assert.deepEqual(JSON.parse(String(init?.body)), { ref, inputs: { "publication-commit": merged } });
        dispatches++;
        return dispatches === 1 ? new Response("{}", { status: 503 }) : Response.json({});
      }
      return transport(input, init);
    };
    process.env.MERGED_SHA = merged;
    for (const [object, field, wrong] of [
      [f.pr.user, "login", "someone"], [f.pr.head, "sha", advanced], [f.pr, "merge_commit_sha", advanced],
      [f.pr, "state", "open"], [f.pr, "merged", false], [f.pr, "body", "No active receipt"], [f.pr, "body", null],
    ] as const) {
      const previous = Reflect.get(object, field);
      Reflect.set(object, field, wrong);
      await assert.rejects(runReleaseContinuation("resume-merged"), /receipt retained.*Owned merged PR/);
      Reflect.set(object, field, previous);
    }
    process.env.RELEASE_PR_NUMBER = "0";
    await assert.rejects(runReleaseContinuation("resume-merged"), /Invalid candidate PR number/);
    process.env.RELEASE_PR_NUMBER = "42";
    assert.equal(creations, 0);
    await assert.rejects(runReleaseContinuation("resume-merged"), /receipt retained.*publication-commit input.*actions: write.*503/);
    assert.match(await probeOutput(f), /action=resume/);
    await runReleaseContinuation("resume-merged");
    assert.equal(creations, 1); assert.equal(dispatches, 2); assert.deepEqual(parseCandidateReceipt(f.pr.body), f.receipt);
    f.options.publishingWorkflowRef = "unbraind/pm-ops/.github/workflows/daily-release.yml@" + f.c.toolsSha;
    // GitHub adds the caller's dispatch input to the reusable workflow's toJSON(inputs).
    Object.assign(process.env, { TRIGGER_SHA: merged, PUBLICATION_COMMIT: merged, GITHUB_REF: ref, PUBLISHING_WORKFLOW_REF: f.options.publishingWorkflowRef,
      RELEASE_CONFIG: JSON.stringify({ "publication-commit": merged }) });
    assert.match(await probeOutput(f), /action=publish/);
    await runReleaseContinuation("verify");
    Object.assign(f.state, { tag: advanced });
    await assert.rejects(runReleaseContinuation("attempt"), /tag moved or disappeared/);
    assert.ok(!f.state.comments.length);
    Object.assign(f.state, { tag: merged });
    const workflow = parse(readFileSync(new URL("../.github/workflows/daily-release.yml", import.meta.url), "utf8"));
    const step = (name: string): string => workflow.jobs.release.steps.find((entry: { name: string }) => entry.name === name).run;
    const execute = (command: string) => execFileSync("bash", ["-eu", "-o", "pipefail", "-c", command], {
      cwd: repo, env: { ...gitFixtureEnv(), REPO_NAME: "package", MERGED_SHA: merged, VERIFIED_TREE: f.c.tree, RELEASE_TAG: f.c.tag },
    });
    execute(step("Verify merged release")); assert.equal(git("rev-parse", "HEAD"), merged);
    await runReleaseContinuation("attempt");
    const publish = step("Publish npm package").match(/publish_with_provenance\(\) \{[\s\S]*?\n\}/)![0];
    writeFileSync(join(f.root, "npm"), '#!/bin/sh\nset -eu\n[ "$*" = "publish ./release-artifact/package.tgz --access public --provenance --ignore-scripts --registry=https://registry.npmjs.org" ]\ncp "$2" "$RUNNER_TEMP/registry.tgz"\n');
    execute(publish + "\npublish_with_provenance");
    assert.equal(releaseDigest(readFileSync(join(f.root, "registry.tgz"))), f.c.packageSha256);
    f.state.registry = true;
    Object.assign(f.publicationRun, { head_branch: f.c.tag, event: "workflow_dispatch", path: f.c.workflow + "@" + ref, actor: { login: "github-actions[bot]" },
      referenced_workflows: [{ path: f.options.publishingWorkflowRef, sha: f.options.publishingWorkflowRef.split("@")[1] }] });
    // Retry on main after npm accepted the package but before GitHub Release creation.
    Object.assign(process.env, { TRIGGER_SHA: advanced, GITHUB_REF: "refs/heads/main" });
    assert.match(await probeOutput(f), /action=recover/);
    await assert.rejects(runReleaseContinuation("attempt"), /not admitted/);
    execute(step("Push release tag"));
    f.state.tag = git("--git-dir", remote, "rev-parse", f.c.tag);
    assert.equal(f.state.tag, merged); assert.notEqual(f.state.tag, advanced);
    copyFileSync(join(f.root, "gh"), join(f.root, "gh-checks"));
    writeFileSync(join(f.root, "gh"), '#!/bin/sh\nset -eu\nif [ "$1" = release ]; then\n  [ "$2" = create ] || exit 1\n  [ "$3" = "$RELEASE_TAG" ] && [ "$(git rev-parse "$3")" = "$MERGED_SHA" ] && [ "${10}" = --verify-tag ] || exit 2\n  git rev-parse "$3" > "$RUNNER_TEMP/release-sha"\nelse exec "$RELEASE_FIXTURE/gh-checks" "$@"\nfi\n');
    execute(step("Create GitHub release"));
    assert.equal(readFileSync(join(f.root, "release-sha"), "utf8").trim(), merged);
    f.state.release = true;
    assert.match(await probeOutput(f), /action=complete/);
    await runReleaseContinuation("complete");
    assert.match(f.pr.body, new RegExp("published and reconciled at " + merged));
  });
});

test("divergent or unreadable ancestry and mismatched publication dispatches retain merged intent", async () => {
  await withAdapter(async f => {
    const transport = globalThis.fetch;
    f.state.main = process.env.TRIGGER_SHA = "9".repeat(40);
    for (const comparison of [null, { status: "diverged" }, { status: "ahead" }, { status: "ahead", merge_base_commit: {} }]) {
      globalThis.fetch = (input, init) => String(input).includes("/compare/") ? Promise.resolve(Response.json(comparison)) : transport(input, init);
      await assert.rejects(runReleaseContinuation("probe"), /Cannot prove.*Restore its ancestry/);
    }
    globalThis.fetch = (input, init) => String(input).includes("/contents/.github/workflows/") && String(input).endsWith(f.state.main)
      ? Promise.resolve(Response.json({ sha: "5".repeat(40) })) : transport(input, init);
    process.env.TRIGGER_SHA = f.e.pr.mergedSha!;
    await assert.rejects(runReleaseContinuation("attempt"), /workflow changed.*reconcile the retained receipt/);
    process.env.TRIGGER_SHA = f.state.main;
    Object.assign(globalThis, { fetch: transport });
    process.env.GITHUB_REF = "refs/tags/" + f.c.tag;
    process.env.PUBLICATION_COMMIT = process.env.TRIGGER_SHA;
    await assert.rejects(runReleaseContinuation("probe"), /no longer matches/);
    process.env.TRIGGER_SHA = f.e.pr.mergedSha!;
    process.env.GITHUB_REF = "refs/tags/" + f.c.tag;
    process.env.PUBLICATION_COMMIT = process.env.TRIGGER_SHA;
    f.pr.merged = false; f.pr.state = "open";
    await assert.rejects(runReleaseContinuation("probe"), /no longer matches/);
    Object.assign(f.pr, { merged: true, state: "closed" });
    process.env.RELEASE_CONFIG = '{"node-version":"26"}';
    await assert.rejects(runReleaseContinuation("probe"), /no longer matches/);
    process.env.RELEASE_CONFIG = "{}";
    for (const tag of [null, "8".repeat(40)]) {
      f.state.tag = tag;
      await assert.rejects(runReleaseContinuation("probe"), /tag moved or disappeared/);
    }
    f.state.tag = f.e.pr.mergedSha;
    process.env.RETIRE_UNPUBLISHED = "true";
    await assert.rejects(runReleaseContinuation("probe"), /Tag dispatch cannot retire/);
    delete process.env.RETIRE_UNPUBLISHED;
    process.env.GITHUB_REF = "refs/tags/v2099.12.31";
    await assert.rejects(runReleaseContinuation("probe"), /no longer matches/);
    process.env.GITHUB_REF = "refs/tags/" + f.c.tag;
    process.env.PUBLICATION_COMMIT = f.state.main;
    await assert.rejects(runReleaseContinuation("probe"), /no longer matches/);
    process.env.PUBLICATION_COMMIT = process.env.TRIGGER_SHA;
    Object.assign(f.state, { tree: "9".repeat(40) });
    await assert.rejects(runReleaseContinuation("probe"), /source changed/);
    Object.assign(f.pr.user, { login: "foreign" });
    await assert.rejects(runReleaseContinuation("probe"), /no owned active receipt/);
    assertIntentRetained(f);
  });
});

test("self-pilot dispatch authenticates the local reusable job at the protected merge", async () => {
  await withAdapter(async f => {
    const repository = "unbraind/pm-ops", merged = f.e.pr.mergedSha!;
    f.c.repository = f.options.repository = f.run.repository.full_name = f.pr.head.repo.full_name = f.pr.base.repo.full_name = repository;
    process.env.GITHUB_REF = "refs/tags/" + f.c.tag;
    process.env.PUBLICATION_COMMIT = f.state.tag = merged;
    f.options.publishingWorkflowRef = repository + "/.github/workflows/daily-release.yml@" + process.env.GITHUB_REF;
    f.refresh();
    f.options.configDigest = f.c.configDigest;
    const result = await f.inspect();
    assert.equal(result.action, "publish"); assert.equal(result.signerWorkflow, f.options.publishingWorkflowRef);
  });
});
