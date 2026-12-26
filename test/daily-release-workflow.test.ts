/** Parse the executable workflow and assert its privilege and publication wiring. */
import { scratchRemovalOptions, scratchTelemetryOff } from "./support/scratch.ts";
import { runBashFixture, stepOutputs } from "./bash-fixture.ts";
import { gitFixtureEnv } from "./git-fixture.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "../subprocess.ts";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { parse } from "yaml";
import { auditPublishAttestation } from "../attestation.ts";
import type { inspectCandidate } from "../scripts/release-continuation.ts";
import { assertNoNpmInstalls, assertPinnedNpmBootstrap } from "./npm-bootstrap-contract.ts";
import { requiredFixtureCases } from "./fixture-contracts.ts";

/** Workflow step fields used by the structural and shell regression tests. */
interface Step {
  /** Human-readable identity, optional for anonymous action steps. */
  name?: string;
  /** Whether failure is tolerated to preserve independent failure reporting. */
  "continue-on-error"?: boolean;
  /** Identifier whose outputs guard dependent effects. */
  id?: string;
  /** Immutable action reference. */
  uses?: string;
  /** Shell source, executed by tests only with isolated external boundaries. */
  run?: string;
  /** Conditional execution guard. */
  if?: string;
  /** Data passed without shell interpolation. */
  env?: Record<string, string>;
  /** Inputs to the workflow step's action. */
  with?: Record<string, string>;
}

const source = readFileSync(new URL("../.github/workflows/daily-release.yml", import.meta.url), "utf8");
const workflow = parse(source) as {
  on: { workflow_call: { inputs: Record<string, { type: string; default: unknown }>; secrets?: Record<string, { required?: boolean }> } };
  permissions: Record<string, string>;
  concurrency: { group: string; "cancel-in-progress": boolean; queue: string };
  jobs: Record<string, { if: string; needs: string | string[]; environment?: { name: string; deployment?: boolean }; env: Record<string, string>; permissions: Record<string, string>; steps: Step[] }>;
};
const ci = parse(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8")) as { jobs: Record<string, { strategy: { matrix: { "node-version": (string | number)[] } }; steps: Step[] }> };
const installFreeJobs = ["reconcile", "request", "restart_prepare", "resume_refresh", "resume_merged"];
const coverage = parse(readFileSync(new URL("../.github/workflows/release-coverage.yml", import.meta.url), "utf8")) as Pick<typeof workflow, "jobs">;
const coverageSetup = parse(readFileSync(new URL("../.github/actions/prepare-coverage/action.yml", import.meta.url), "utf8")) as {
  runs: { steps: Step[] };
};
const executableJobs = { ...workflow.jobs, ...coverage.jobs };
const steps = [...Object.values(executableJobs).flatMap(job => job.steps ?? []), ...coverageSetup.runs.steps];

/** Read a required executable step, failing if it was removed or renamed. */
function step(name: string): Step & { run: string } {
  const result = steps.find(s => s.name === name);
  assert.ok(result?.run, `missing executable step: ${name}`);
  return result as Step & { run: string };
}

/** Store a synthetic registry envelope without duplicating its transport encoding in shell fixtures. */
function writeProvenance(root: string, filename: string, statement: unknown): void {
  const payload = Buffer.from(JSON.stringify(statement)).toString("base64");
  writeFileSync(join(root, filename), JSON.stringify({ attestations: [{ predicateType: "https://slsa.dev/provenance/v1", bundle: { dsseEnvelope: { payload } } }] }));
}

test("shared workflow grants permissions per job, pins actions, and gates every privileged run", () => {
  assert.deepEqual(Object.keys(workflow.on), ["workflow_call"]);
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(workflow.jobs.release.permissions, { contents: "write", "pull-requests": "write", actions: "read", checks: "read", issues: "read", "id-token": "write" });
  assert.deepEqual(workflow.jobs.prepare.permissions, { contents: "read", "pull-requests": "read" });
  assert.deepEqual(workflow.jobs.alert.permissions, { contents: "read", issues: "write" });
  assert.match(workflow.jobs.release.if, /inputs.release-enabled && \(github.ref == 'refs\/heads\/main' \|\| \(github.event_name == 'workflow_dispatch' && github.actor == 'github-actions\[bot\]'/);
  assert.equal(workflow.concurrency.group, "daily-release");
  assert.equal(workflow.concurrency["cancel-in-progress"], false);
  assert.equal(workflow.concurrency.queue, "max");
  for (const current of steps) {
    if (current.uses && current.uses !== "./.pm-ops-release-tools/.github/actions/prepare-coverage") assert.match(current.uses, /@[a-f0-9]{40}$/);
    if (current.run) {
      assert.doesNotMatch(current.run, /\$\{\{/);
      const syntax = spawnSync("bash", ["-n"], { input: current.run, encoding: "utf8" });
      assert.equal(syntax.status, 0, syntax.stderr);
    }
  }
  assert.doesNotMatch(source.replace(/^\s*#.*$/gm, ""), /NPM_TOKEN|NODE_AUTH_TOKEN|secrets\.NPM/);
  assert.equal(step("Resolve pm-ops release version").env?.WORKFLOW_SHA, "${{ job.workflow_sha }}");
  assert.match(step("Resolve pm-ops release version").run, /peeled_commits/);
  assert.match(step("Resolve pm-ops release version").run, /Multiple release versions/);
  assert.match(step("Install pinned release tools").run, /node "\$CONTINUATION_SCRIPT" tools/);
});

test("both stale-base guards expose only the rejected base and a fresh attempt accepts its new exact trigger", () => {
  const root = mkdtempSync(join(tmpdir(), "prepare-restart-guard-"));
  const oldHead = "a".repeat(40), newHead = "b".repeat(40);
  try {
    writeFileSync(join(root, "git"), '#!/bin/sh\ncase "$1" in fetch|checkout) exit 0 ;; rev-parse) printf "%s\\n" "$FIXTURE_MAIN" ;; *) exit 93 ;; esac\n');
    chmodSync(join(root, "git"), 0o755);
    const output = join(root, "output");
    const env = { ...process.env, PATH: `${root}:${process.env.PATH}`, FIXTURE_MAIN: newHead, TRIGGER_SHA: oldHead,
      RELEASE_BASE_SHA: oldHead, GITHUB_OUTPUT: output };
    const refresh = step("Refresh release base");
    assert.equal(refresh.id, "refresh");
    const first = runBashFixture(refresh.run, { encoding: "utf8", env });
    assert.equal(first.status, 1);
    assert.match(first.stdout, /Default branch advanced; retry at its current head/);
    assert.equal(readFileSync(output, "utf8"), `restart_base=${oldHead}\n`);
    writeFileSync(output, "");
    const second = runBashFixture(refresh.run, { encoding: "utf8", env: { ...env, TRIGGER_SHA: newHead } });
    assert.equal(second.status, 0, second.stderr);
    assert.equal(readFileSync(output, "utf8"), "");
    const request = step("Merge release metadata through protected PR").run;
    const guard = request.slice(0, request.indexOf('release_commit="$(git rev-parse HEAD)"'));
    const queued = runBashFixture(guard, { encoding: "utf8", env });
    assert.equal(queued.status, 1);
    assert.match(queued.stdout, /main advanced from .* while preparing the release/);
    assert.equal(readFileSync(output, "utf8"), `restart_base=${oldHead}\n`);
  } finally { rmSync(root, scratchRemovalOptions); }
});

test("restart job survives failed dependencies, uses trusted tools and cannot admit recovery or retarget an artifact", () => {
  const jobs = workflow.jobs as typeof workflow.jobs & Record<string, { outputs: Record<string, string> }>;
  assert.equal(jobs.prepare.outputs.restart_base, "${{ steps.refresh.outputs.restart_base }}");
  assert.equal(jobs.request.outputs.restart_base, "${{ steps.release_pr.outputs.restart_base }}");
  const restart = jobs.restart_prepare;
  assert.deepEqual(restart.needs, ["prepare", "request", "resume_refresh"]);
  assert.match(restart.if, /^!cancelled\(\)/);
  assert.match(restart.if, /inputs.release-enabled && github.ref == 'refs\/heads\/main'/);
  assert.match(restart.if, /!inputs.reconcile-only && !inputs.retire-unpublished/);
  assert.match(restart.if, /needs.prepare.outputs.restart_base != '' \|\| needs.request.outputs.restart_base != ''/);
  assert.deepEqual(restart.permissions, { contents: "read", actions: "write" });
  assert.equal(restart.env.RELEASE_CONFIG, "${{ toJSON(inputs) }}");
  assert.equal(restart.env.RELEASE_EVENT_INPUTS, undefined);
  assert.equal(restart.env.RESTART_BASE_SHA, "${{ needs.request.outputs.restart_base || needs.prepare.outputs.restart_base }}");
  const checkout = restart.steps.find(s => s.name === "Checkout trusted restart tools") as Step & { with: Record<string, unknown> };
  assert.deepEqual(checkout.with, { repository: "unbraind/pm-ops", ref: "${{ job.workflow_sha }}", "persist-credentials": false });
  assert.equal(step("Restart complete preparation at current main").run.trim(), "node scripts/release-prepare-restart.ts");
  assert.doesNotMatch(JSON.stringify(restart), /download-artifact|git push|npm publish|force-with-lease/);
  assert.ok(steps.indexOf(step("Refresh release base")) < steps.indexOf(step("Update release version")));
  assert.ok(steps.indexOf(step("Generate changelog and release notes")) < steps.indexOf(step("Run release checks")));
  assert.ok(steps.indexOf(step("Run release checks")) < steps.indexOf(step("Record immutable release candidate")));
});

test("unchanged callers need no restart input and retain retirement defaults", () => {
  assert.equal(workflow.on.workflow_call.inputs["prepare-restart-count"], undefined);
  const docs = readFileSync(new URL("../docs/reusable-release.md", import.meta.url), "utf8");
  const callers = [readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8"),
    readFileSync(new URL("../templates/release-caller.yml", import.meta.url), "utf8"),
    ...Array.from(docs.matchAll(/```yaml\n([\s\S]*?)```/g), match => match[1])];
  assert.equal(callers.length, 4);
  for (const source of callers) {
    const caller = parse(source);
    assert.equal(caller.on.workflow_dispatch.inputs["prepare-restart-count"], undefined);
    assert.equal(caller.jobs.release.with["prepare-restart-count"], undefined);
    assert.equal(caller.on.workflow_dispatch.inputs["retire-unpublished"].default, false);
    assert.equal(caller.jobs.release.permissions.actions, "write");
  }
  assert.doesNotMatch(docs, /fresh preparation on the next daily run/);
});

test("UTC rollover uses the verified preparation day and the bounded restart from both request checks", () => {
  const jobs = workflow.jobs as typeof workflow.jobs & Record<string, { outputs: Record<string, string> }>;
  const prepare = step("Record immutable release candidate");
  assert.equal(prepare.env?.RELEASE_EXPECTED_HEADING_DAY, "${{ !inputs.rust && steps.decide.outputs.expected_heading_day || '' }}");
  assert.match(step("Decide release").run, /console\.log\('expected_heading_day=' \+ commitDay\)/);
  const request = jobs.request.steps;
  const heading = step("Check UTC heading day before writing the candidate");
  assert.match(heading.run, /release-continuation\.ts|CONTINUATION_SCRIPT.*request-heading/);
  assert.ok(request.indexOf(heading) > request.indexOf(step("Verify artifact handoff")));
  assert.ok(request.indexOf(heading) < request.indexOf(step("Merge release metadata through protected PR")));
  assert.equal(jobs.request.outputs.restart_heading_day, "${{ steps.heading.outputs.restart_heading_day || steps.squash.outputs.restart_heading_day }}");
  assert.match(jobs.restart_prepare.if, /needs\.request\.outputs\.restart_heading_day != ''/);
  assert.equal(jobs.restart_prepare.env.RESTART_HEADING_DAY, "${{ needs.request.outputs.restart_heading_day || needs.resume_refresh.outputs.restart_heading_day }}");
  assert.equal(jobs.restart_prepare.env.RESTART_HEADING_BASE_SHA, "${{ needs.prepare.outputs.base_sha || needs.resume_refresh.outputs.restart_heading_base }}");
});

test("UTC rollover during resumed review cleanup reaches the bounded restart even if prepare was skipped", () => {
  const jobs = workflow.jobs as typeof workflow.jobs & Record<string, { outputs: Record<string, string> }>;
  const resume = jobs.resume_refresh;
  assert.equal(resume.outputs?.restart_heading_day, "${{ steps.squash.outputs.restart_heading_day }}");
  assert.equal(resume.outputs.restart_heading_base, "${{ needs.reconcile.outputs.baseSha }}");
  assert.equal(resume.steps.find(current => current.id === "squash")?.run, "node scripts/release-continuation.ts resume-refresh");
  const restart = jobs.restart_prepare;
  assert.ok(restart.needs?.includes("resume_refresh"));
  assert.match(restart.if, /needs\.resume_refresh\.outputs\.restart_heading_day != ''/);
  assert.match(restart.if, /!inputs.reconcile-only && !inputs.retire-unpublished/);
  assert.match(restart.env.RESTART_HEADING_DAY, /needs\.resume_refresh\.outputs\.restart_heading_day/);
  assert.match(restart.env.RESTART_HEADING_BASE_SHA, /needs\.resume_refresh\.outputs\.restart_heading_base/);
});

test("the reusable request journals before pushing and resumes the same preparation without caller changes", () => {
  const request = step("Merge release metadata through protected PR").run;
  const disable = request.indexOf("--disable-auto");
  const stage = request.indexOf('VERIFIED_COMMIT="$release_commit" node "$CONTINUATION_SCRIPT" stage-refresh');
  const push = request.indexOf("--force-with-lease=");
  const finish = request.indexOf("transition=finish-refresh");
  assert.ok(0 < disable && disable < stage && stage < push && push < finish);
  assert.equal(workflow.jobs.prepare.needs, "reconcile");
  assert.deepEqual(workflow.jobs.request.needs, ["prepare", "coverage_shard", "coverage_report"]);
  assert.match(request.slice(finish), /transition=%s/);
  const submit = step("Request protected squash for verified candidate");
  assert.equal(submit.env?.RELEASE_TRANSITION, "${{ steps.release_pr.outputs.transition }}");
  assert.ok(submit.run.includes('node "$CONTINUATION_SCRIPT" "$RELEASE_TRANSITION"'));
  assert.doesNotMatch(request.slice(finish), /--body/);
  const job = workflow.jobs.resume_refresh;
  assert.equal(job.if, "inputs.release-enabled && github.ref == 'refs/heads/main' && needs.reconcile.outputs.resume_refresh == 'true'");
  assert.equal(job.needs, "reconcile");
  assert.ok(workflow.jobs.alert.needs.includes("resume_refresh"));
  const guard = job.steps.findIndex(s => s.run === "node dist/continuation-runtime.js");
  assert.ok(guard > 0 && guard < job.steps.findIndex(s => s.run?.endsWith("resume-refresh")));
  const download = job.steps.find(s => s.uses?.startsWith("actions/download-artifact@")) as Step & { with: Record<string, unknown> };
  assert.equal(download.with["run-id"], "${{ needs.reconcile.outputs.runId }}");
  assert.equal(download.with["artifact-ids"], "${{ needs.reconcile.outputs.artifact_id }}");
  assert.equal(download.with["merge-multiple"], true);
  const resume = step("Resume protected merge for the verified refresh");
  assert.equal(resume.env?.CANDIDATE_RECEIPT, "${{ needs.reconcile.outputs.receipt }}");
  assert.equal(resume.env?.RELEASE_PR_NUMBER, "${{ needs.reconcile.outputs.pr_number }}");
  assert.equal(resume.run, "node scripts/release-continuation.ts resume-refresh");
  assert.equal(workflow.jobs.release.env.RELEASE_PR_NUMBER, "${{ needs.reconcile.outputs.pr_number }}");
});

test("request and refresh recovery execute the same guarded bot thread cleanup before submitting a merge", () => {
  const root = mkdtempSync(join(tmpdir(), "release-bot-cleanup-"));
  const head = "b".repeat(40), repository = "example/package";
  try {
    writeFileSync(join(root, "gh"), `#!/bin/sh
if [ "$2" != graphql ]; then
  [ "$1" = api ] && [ "$#" = 2 ] && [ "$2" = "repos/$GITHUB_REPOSITORY/pulls/$RELEASE_PR_NUMBER" ] || exit 9
  case "$REVIEW_PREFLIGHT" in
    fail) exit 7 ;;
    incomplete) jq 'del(.merged)' "$REVIEW_FIXTURE/pull.json"; exit ;;
  esac
  if [ -s "$REVIEW_FIXTURE/rechecked" ]; then
    case "$REVIEW_LIVE_PR" in
      moved|closed|merged|retargeted|foreign-head|deleted-author) cat "$REVIEW_FIXTURE/$REVIEW_LIVE_PR.json"; exit ;;
      unreadable) exit 7 ;;
      incomplete) printf '%s\\n' '{"state":"open"}'; exit ;;
      retry-read) if [ "$(wc -l < "$REVIEW_FIXTURE/rechecked")" -eq 1 ]; then exit 7; fi ;;
      retry-moved)
        if [ -s "$REVIEW_FIXTURE/attempted" ]; then cat "$REVIEW_FIXTURE/moved.json"; exit; fi ;;
    esac
  fi
  cat "$REVIEW_FIXTURE/pull.json"
  exit
fi
if [ "$3" = "-f" ] && [ "$5" = "-F" ] && [ "$#" = 6 ]; then
  if [ "$4" = 'query=query($t:ID!){node(id:$t){... on PullRequestReviewThread{id isResolved comments(first:100){totalCount nodes{author{login __typename}}}}}}' ]; then
    [ "$6" = 't=eligible' ] || exit 8
    printf '%s\\n' "$6" >> "$REVIEW_FIXTURE/rechecked"
    case "$REVIEW_LIVE_THREAD" in
      human) cat "$REVIEW_FIXTURE/human-thread.json"; exit ;;
      retry-human)
        if [ -s "$REVIEW_FIXTURE/attempted" ]; then cat "$REVIEW_FIXTURE/human-thread.json"; exit; fi ;;
      incomplete) cat "$REVIEW_FIXTURE/incomplete-thread.json"; exit ;;
      unreadable) exit 7 ;;
      retry-read) if [ "$(wc -l < "$REVIEW_FIXTURE/rechecked")" -eq 1 ]; then exit 7; fi ;;
    esac
    cat "$REVIEW_FIXTURE/live-thread.json"
    exit
  fi
  [ "$4" = 'query=mutation($t:ID!){resolveReviewThread(input:{threadId:$t}){thread{isResolved}}}' ] || exit 8
  printf '%s\\n' "$6" >> "$REVIEW_FIXTURE/attempted"
  case "$REVIEW_MUTATION" in
    fail) exit 7 ;;
    retry) if [ "$(wc -l < "$REVIEW_FIXTURE/attempted")" -eq 1 ]; then exit 7; fi ;;
    unconfirmed) printf '%s\\n' '{"data":{"resolveReviewThread":{"thread":{"isResolved":false}}}}'; exit ;;
  esac
  printf '%s\\n' "$6" >> "$REVIEW_FIXTURE/resolved"
  printf '%s\\n' '{"data":{"resolveReviewThread":{"thread":{"isResolved":true}}}}'
  exit
fi
[ "$3" = "-f" ] || exit 9
[ "$5" = "-F" ] && [ "$6" = "o=\${GITHUB_REPOSITORY%/*}" ] &&
  [ "$7" = "-F" ] && [ "$8" = "r=\${GITHUB_REPOSITORY#*/}" ] &&
  [ "$9" = "-F" ] && [ "\${10}" = "n=$RELEASE_PR_NUMBER" ] || exit 9
case "$4" in
  *'after:$endCursor'*'pageInfo{hasNextPage endCursor}'*) ;;
  *) exit 9 ;;
esac
request=$(wc -l < "$REVIEW_FIXTURE/pages-read")
page_index=$(wc -l < "$REVIEW_FIXTURE/pages-accepted")
if [ "$page_index" -gt 0 ]; then
  expected=$(jq -r --argjson previous "$((page_index - 1))" '.[$previous].data.repository.pullRequest.reviewThreads.pageInfo.endCursor' "$REVIEW_FIXTURE/threads.json")
  [ "\${12}" = "endCursor=$expected" ] || exit 9
fi
printf '%s\\n' "$request" >> "$REVIEW_FIXTURE/pages-read"
if [ "$REVIEW_PAGE" = "retry" ] && [ "$request" -eq 1 ]; then
  payload=$(cat "$REVIEW_FIXTURE/invalid-page.json")
else
  payload=$(jq -ec --argjson index "$page_index" '.[$index]' "$REVIEW_FIXTURE/threads.json") || exit
fi
while [ "$#" -gt 1 ]; do
  if [ "$1" = "--jq" ]; then
    if printf '%s\\n' "$payload" | jq -r "$2"; then
      printf '%s\\n' "$page_index" >> "$REVIEW_FIXTURE/pages-accepted"
    else
      exit $?
    fi
    exit
  fi
  shift
done
exit 9
`, { mode: 0o755 });
    writeFileSync(join(root, "sleep"), '#!/bin/sh\nprintf "%s\\n" "$1" >> "$REVIEW_FIXTURE/sleeps"\n', { mode: 0o755 });
    const bot = { author: { login: "coderabbitai", __typename: "Bot" } };
    const earlier = { id: "eligible", isResolved: false, comments: { totalCount: 1, nodes: [bot] } };
    const excluded = [
      { ...earlier, id: "human-reply", comments: { totalCount: 2, nodes: [bot, { author: { login: "maintainer", __typename: "User" } }] } },
      { ...earlier, id: "incomplete", comments: { totalCount: 2, nodes: [bot] } },
      { ...earlier, id: "unknown-author", comments: { totalCount: 1, nodes: [{ author: null }] } },
      { ...earlier, id: "other-bot", comments: { totalCount: 1, nodes: [{ author: { login: "other", __typename: "Bot" } }] } },
    ];
    for (const [file, node] of [["live-thread", earlier], ["human-thread", excluded[0]], ["incomplete-thread", excluded[1]]] as const) {
      writeFileSync(join(root, file + ".json"), JSON.stringify({ data: { node: { ...node, id: earlier.id } } }));
    }
    const page = (nodes: unknown[], hasNextPage: boolean, endCursor = "first-page") => ({
      data: { repository: { pullRequest: { reviewThreads: { nodes, pageInfo: { hasNextPage, endCursor } } } } },
    });
    const first = page(Array.from({ length: 100 }, (_, index) => ({ ...excluded[index % excluded.length], id: `excluded-${index}` })), true);
    const second = page([earlier], false);
    const pr = { state: "open", merged: false, user: { login: "github-actions[bot]" }, base: { ref: "main", repo: { full_name: repository } },
      head: { ref: "release/2026.11.06", sha: head, repo: { full_name: repository } } };
    for (const [file, changed] of [["moved", { head: { ...pr.head, sha: "c".repeat(40) } }],
      ["closed", { state: "closed" }], ["merged", { merged: true }],
      ["retargeted", { base: { ...pr.base, ref: "maintenance" } }],
      ["foreign-head", { head: { ...pr.head, repo: { full_name: "fork/package" } } }],
      ["deleted-author", { user: null }]] as const) {
      writeFileSync(join(root, file + ".json"), JSON.stringify({ ...pr, ...changed }));
    }
    const jobs = [
      ["request", "Request protected squash for verified candidate", "${{ steps.release_pr.outputs.pr_number }}", "${{ needs.prepare.outputs.commit }}"],
      ["resume_refresh", "Resume protected merge for the verified refresh", "${{ needs.reconcile.outputs.pr_number }}", "${{ needs.reconcile.outputs.headSha }}"],
    ] as const;
    for (const [job, submit, number, commit] of jobs) {
      const jobSteps = workflow.jobs[job].steps;
      const cleanup = jobSteps.findIndex(s => s.name === "Resolve eligible bot review threads");
      assert.ok(cleanup >= 0 && cleanup < jobSteps.findIndex(s => s.name === submit), job);
      assert.equal(jobSteps[cleanup].env?.RELEASE_PR_NUMBER, number);
      assert.equal(jobSteps[cleanup].env?.RELEASE_COMMIT, commit);
      assert.equal(jobSteps[cleanup].run, step("Resolve eligible bot review threads").run);
      const options = { encoding: "utf8" as const, env: { ...process.env, PATH: root + ":" + process.env.PATH, REVIEW_FIXTURE: root,
        CONTINUATION_SCRIPT: fileURLToPath(new URL("../scripts/release-continuation.ts", import.meta.url)),
        GITHUB_REPOSITORY: repository, RELEASE_PR_NUMBER: "42", RELEASE_COMMIT: head, REVIEW_MUTATION: "", REVIEW_PAGE: "", REVIEW_PREFLIGHT: "", REVIEW_LIVE_THREAD: "", REVIEW_LIVE_PR: "" } };
      const script = jobSteps[cleanup].run!;
      const runCleanup = (command: string, runOptions = options) => {
        writeFileSync(join(root, "pages-read"), "");
        writeFileSync(join(root, "pages-accepted"), "");
        writeFileSync(join(root, "rechecked"), "");
        return runBashFixture(command, runOptions);
      };
      writeFileSync(join(root, "threads.json"), JSON.stringify([first, second]));
      for (const eligible of [true, false]) {
        const observedHead = eligible ? head : "c".repeat(40);
        writeFileSync(join(root, "pull.json"), JSON.stringify({ ...pr, head: { ...pr.head, sha: observedHead } }));
        writeFileSync(join(root, "resolved"), "");
        writeFileSync(join(root, "attempted"), "");
        const result = runCleanup(script, options);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(readFileSync(join(root, "resolved"), "utf8"), eligible ? "t=eligible\n" : "");
      }
      writeFileSync(join(root, "pull.json"), JSON.stringify(pr));
      for (const [fixture, mode, reads, attempts, resolved, status] of [
        ["REVIEW_LIVE_PR", "retry-read", 2, 1, true, 0],
        ["REVIEW_LIVE_PR", "unreadable", 3, 0, false, 1],
        ["REVIEW_LIVE_PR", "incomplete", 3, 0, false, 1],
        ["REVIEW_LIVE_PR", "moved", 1, 0, false, 0],
        ["REVIEW_LIVE_PR", "closed", 1, 0, false, 0],
        ["REVIEW_LIVE_PR", "merged", 1, 0, false, 0],
        ["REVIEW_LIVE_PR", "retargeted", 1, 0, false, 0],
        ["REVIEW_LIVE_PR", "foreign-head", 1, 0, false, 0],
        ["REVIEW_LIVE_PR", "deleted-author", 1, 0, false, 0],
        ["REVIEW_LIVE_PR", "retry-moved", 2, 1, false, 0],
        ["REVIEW_LIVE_THREAD", "human", 1, 0, false, 0],
        ["REVIEW_LIVE_THREAD", "retry-human", 2, 1, false, 0],
        ["REVIEW_LIVE_THREAD", "incomplete", 1, 0, false, 0],
        ["REVIEW_LIVE_THREAD", "retry-read", 2, 1, true, 0],
        ["REVIEW_LIVE_THREAD", "unreadable", 3, 0, false, 1],
        ["REVIEW_MUTATION", "retry", 2, 2, true, 0],
        ["REVIEW_MUTATION", "fail", 3, 3, false, 1],
        ["REVIEW_MUTATION", "unconfirmed", 3, 3, false, 1],
      ] as const) {
        writeFileSync(join(root, "resolved"), "");
        writeFileSync(join(root, "attempted"), "");
        writeFileSync(join(root, "sleeps"), "");
        const label = `${job} ${fixture} ${mode}`;
        const retryMutation = mode === "retry-human" || mode === "retry-moved" ? "retry" : "";
        const result = runCleanup(script, { ...options, env: { ...options.env, REVIEW_MUTATION: retryMutation, [fixture]: mode } });
        assert.equal(result.status, status, `${label}: ${result.stderr}`);
        assert.equal(readFileSync(join(root, "attempted"), "utf8"), "t=eligible\n".repeat(attempts), label);
        assert.equal(readFileSync(join(root, "resolved"), "utf8"), resolved ? "t=eligible\n" : "", label);
        assert.equal(readFileSync(join(root, "rechecked"), "utf8"), "t=eligible\n".repeat(reads), label);
        assert.equal(readFileSync(join(root, "sleeps"), "utf8"), ["", "1\n", "1\n2\n"][reads - 1], label);
        if (status !== 0) assert.match(result.stderr, /Could not confirm resolution of bot review thread eligible for release PR #42/);
      }
      for (const [original, replacement] of [
        ["resolveReviewThread", "unresolveReviewThread"], ["threadId:$t", 'threadId:"other"'],
        ['o="$owner"', "o=foreign"], ['r="$repo"', "r=foreign"], ['n="$pr_number"', "n=43"],
      ]) {
        const broken = script.replace(original, replacement);
        assert.notEqual(broken, script);
        assert.notEqual(runCleanup(broken, options).status, 0, `${job} must refuse changed GraphQL input ${replacement}`);
        assert.equal(readFileSync(join(root, "resolved"), "utf8"), "");
      }
      const pullUrl = '"repos/$GITHUB_REPOSITORY/pulls/$pr_number"';
      const preflightUrl = script.indexOf(pullUrl), liveUrl = script.lastIndexOf(pullUrl);
      assert.ok(preflightUrl >= 0 && liveUrl > preflightUrl);
      for (const position of [preflightUrl, liveUrl]) {
        const broken = script.slice(0, position) + '"repos/$GITHUB_REPOSITORY/pulls/43"' + script.slice(position + pullUrl.length);
        writeFileSync(join(root, "attempted"), "");
        const wrongPull = runCleanup(broken);
        assert.equal(wrongPull.status, 1, `${job} must refuse REST reads of a different PR`);
        assert.equal(readFileSync(join(root, "attempted"), "utf8"), "");
      }
      writeFileSync(join(root, "resolved"), "");
      writeFileSync(join(root, "attempted"), "");
      for (const [mode, error] of [["fail", /Could not read review cleanup preflight/], ["incomplete", /Incomplete release PR/]] as const) {
        const preflight = runCleanup(script, { ...options, env: { ...options.env, REVIEW_PREFLIGHT: mode } });
        assert.equal(preflight.status, 1, `${job} must fail if the PR preflight is ${mode}`);
        assert.match(preflight.stderr, error);
        assert.equal(readFileSync(join(root, "pages-read"), "utf8"), "");
      }

      const eligibleFirst = page([earlier], true);
      const invalid = page([null], false);
      writeFileSync(join(root, "invalid-page.json"), JSON.stringify(invalid));
      writeFileSync(join(root, "threads.json"), JSON.stringify([eligibleFirst, page([], false)]));
      writeFileSync(join(root, "sleeps"), "");
      const retryPage = runCleanup(script, { ...options, env: { ...options.env, REVIEW_PAGE: "retry" } });
      assert.equal(retryPage.status, 0, retryPage.stderr);
      assert.equal(readFileSync(join(root, "pages-read"), "utf8"), "0\n1\n2\n");
      assert.equal(readFileSync(join(root, "pages-accepted"), "utf8"), "0\n1\n");
      assert.equal(readFileSync(join(root, "sleeps"), "utf8"), "1\n");
      assert.equal(readFileSync(join(root, "attempted"), "utf8"), "t=eligible\n");
      writeFileSync(join(root, "attempted"), "");
      for (const badNode of [null, { ...earlier, id: "" }, { ...earlier, comments: null }]) {
        writeFileSync(join(root, "threads.json"), JSON.stringify([eligibleFirst, page([badNode], false)]));
        writeFileSync(join(root, "sleeps"), "");
        const badPage = runCleanup(script);
        assert.equal(badPage.status, 1, "An unreadable thread must fail the page");
        assert.match(badPage.stderr, /Could not read review-thread page 2 for release PR #42/);
        assert.equal(readFileSync(join(root, "pages-read"), "utf8"), "0\n1\n2\n3\n");
        assert.equal(readFileSync(join(root, "pages-accepted"), "utf8"), "0\n");
        assert.equal(readFileSync(join(root, "sleeps"), "utf8"), "1\n2\n");
        assert.equal(readFileSync(join(root, "attempted"), "utf8"), "");
      }

      for (const [label, pages, reads] of [
        ["empty cursor", [page([earlier], true, "")], 1],
        ["cycling cursor", [page([earlier], true), page([], true, "second-page"), page([], true)], 3],
        ["invalid page info", [{ data: { repository: { pullRequest: { reviewThreads: { nodes: [earlier] } } } } }], 1],
        ["missing terminal page", [page([earlier], true)], 4],
        ["page limit", Array.from({ length: 51 }, (_, index) => page(index === 0 ? [earlier] : [], true, String(index))), 50],
      ] as const) {
        writeFileSync(join(root, "threads.json"), JSON.stringify(pages));
        const incomplete = runCleanup(script);
        assert.notEqual(incomplete.status, 0, `${job} ${label}: ${incomplete.stderr}`);
        assert.equal(readFileSync(join(root, "pages-read"), "utf8").trim().split("\n").length, reads, label);
        assert.equal(readFileSync(join(root, "attempted"), "utf8"), "", label);
      }
    }
  } finally { rmSync(root, scratchRemovalOptions); }
});

test("the release guide requires a moved base for fresh preparation under an outstanding lease", () => {
  const docs = readFileSync(new URL("../docs/reusable-release.md", import.meta.url), "utf8");
  assert.match(docs, /\| Available artifact, current `main` equals the prepared base \| Pending\. Skip fresh preparation\. Resume squash only after the push lands or its lease expires and the exact ref is verified\. \|/);
  assert.match(docs, /\| Available artifact, current `main` has advanced \| Fresh preparation can refresh the PR under the exact head lease\. \|/);
  assert.match(docs, /\| Expired, remote ref missing or different \| Hold retirement \|/);
});

test("the in-scope release guide includes authenticated comments in active-intent inventory", () => {
  const docs = readFileSync(new URL("../docs/reusable-release.md", import.meta.url), "utf8");
  assert.match(docs, /active-intent inventory[\s\S]*workflow-authored comments[\s\S]*description-only count is a lower bound/);
  assert.match(docs, /exact-head\s+terminal proof[\s\S]*incomplete pages block the inventory/);
  assert.match(docs, /check that live main still matches the\s+prepared base/);
});

test("the refresh request binds the successful prepare attempt across a failed-job rerun", () => {
  const prepare = workflow.jobs.prepare as typeof workflow.jobs.prepare & { outputs: Record<string, string> };
  const manifest = step("Record immutable release candidate");
  assert.equal(prepare.outputs.prepare_attempt, "${{ steps.preparation.outputs.attempt }}");
  assert.equal(manifest.id, "preparation");
  assert.match(manifest.run, /node "\$CONTINUATION_SCRIPT" manifest[\s\S]*"\$GITHUB_RUN_ATTEMPT" >> "\$GITHUB_OUTPUT"/);
  assert.equal(step("Merge release metadata through protected PR").env?.PREPARE_ATTEMPT, "${{ needs.prepare.outputs.prepare_attempt }}");
});

test("planning calls the measured TypeScript module and keeps PR payloads in files", () => {
  const plan = step("Decide release");
  assert.match(plan.run, /--limit 1000/);
  assert.match(plan.run, /> "\$release_prs_file"/);
  assert.match(plan.run, /readFileSync\(process.argv\[2\]/);
  assert.match(plan.run, /decideDailyRelease\(/);
  assert.match(plan.run, /prs.length >= 1000/);
  assert.match(plan.run, /RELEASE_CURRENT_PACKAGE_VERSION=.*npm pkg get version/);
  assert.match(plan.run, /currentPackageVersion: e.RELEASE_CURRENT_PACKAGE_VERSION/);
  assert.doesNotMatch(plan.run, /export .*PRS|RELEASE_PRS=/);
  assert.equal(step("Merge release metadata through protected PR").env?.RELEASE_BASE_SHA, "${{ needs.prepare.outputs.base_sha }}");
  const merge = step("Merge release metadata through protected PR").run;
  assert.match(merge, /--force-with-lease="refs\/heads\/\$\{release_branch\}:\$\{remote_branch_sha\}"/);
  assert.ok(merge.indexOf('release_commit="$(git rev-parse HEAD)"') < merge.indexOf('remote_branch_sha='));
});

test("a window in which only tracker records changed prepares no release", t => {
  const block = /^if \[\[ -n "\$latest_tag" \]\]; then\n[\s\S]*?^fi$/m.exec(step("Decide release").run)?.[0];
  assert.ok(block, "the decision must compare the latest tag with HEAD");
  const root = mkdtempSync(join(tmpdir(), "release-window-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "core.hooksPath=/dev/null",
    "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], { cwd: root, encoding: "utf8" });
  const commit = (files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) { mkdirSync(join(root, name, ".."), { recursive: true }); writeFileSync(join(root, name), text); }
    git("add", "-A"); git("commit", "-qm", "change");
  };
  git("init", "-q", "-b", "main");
  commit({ "index.ts": "1", ".agents/pm/issues/a.toon": "1", "site/index.ts": "1" });
  git("tag", "v2026.12.25");
  const hasChanges = (directory = ".") => {
    const script = `set -euo pipefail\nlatest_tag=v2026.12.25\nexport RELEASE_HAS_CHANGES=true\n${block}\nprintf %s "$RELEASE_HAS_CHANGES"`;
    const result = spawnSync("bash", ["-c", script], { cwd: join(root, directory), encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  assert.equal(hasChanges(), "false", "an unchanged tree");
  commit({ ".agents/pm/issues/a.toon": "2", ".agents/pm/history/a.jsonl": "{}" });
  assert.equal(hasChanges(), "false", "the daily issue sync");
  assert.equal(hasChanges("site"), "false", "the same from a project folder");
  for (const file of ["index.ts", "CHANGELOG.md", ".github/workflows/ci.yml", ".agents/skills/a.md", "examples/.agents/pm/issues/a.toon"]) {
    commit({ [file]: `changed ${file}` });
    assert.equal(hasChanges(), "true", file);
    git("reset", "-q", "--hard", "HEAD~1");
  }
});

test("the workflow binds superseded targets to the exact planning snapshot", () => {
  const plan = step("Decide release").run;
  assert.match(plan, /--json [^\n]*headRefOid/);
  const program = /<<'NODE'[^\n]*\n([\s\S]*?)\nNODE/.exec(plan)?.[1];
  assert.ok(program);
  assert.equal(step("Merge release metadata through protected PR").env?.SUPERSEDED_PR_HEADS, "${{ needs.prepare.outputs.superseded_pr_heads }}");
  assert.equal(step("Close superseded release PRs").env?.SUPERSEDED_PR_HEADS, "${{ needs.prepare.outputs.superseded_pr_heads }}");
  assert.equal(step("Close superseded release PRs").env?.RELEASE_COMMIT, "${{ needs.prepare.outputs.commit }}");
  const root = mkdtempSync(join(tmpdir(), "release-supersession-plan-"));
  try {
    const prs = join(root, "prs.json"), tags = join(root, "tags");
    const older = { number: 41, headRefName: "release/2026.11.02", headRefOid: "a".repeat(40), isCrossRepository: false, author: { login: "app/github-actions" } };
    const newer = { ...older, number: 42, headRefName: "release/2026.11.03", headRefOid: "b".repeat(40) };
    writeFileSync(tags, "");
    for (const head of [older.headRefOid, "missing-head"]) {
      writeFileSync(prs, JSON.stringify([{ ...older, headRefOid: head }, newer]));
      const result: { status: number | null; stdout: string; stderr: string } = spawnSync(process.execPath, ["--input-type=module", "-", prs, tags], { input: program, encoding: "utf8", env: { ...process.env,
        PM_OPS_MODULE: fileURLToPath(new URL("../dist/daily-release.js", import.meta.url)), RELEASE_TODAY: "2026.11.04", RELEASE_COMMIT_TIMESTAMP: "2026-11-04T00:00:00Z", RELEASE_HAS_CHANGES: "true", RELEASE_MAIN_SHA: "c".repeat(40) } });
      if (head === older.headRefOid) {
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /^superseded_pr_numbers=41$/m);
        const expected = "superseded_pr_heads=" + JSON.stringify({ 41: head });
        const assertExactHeads = (output: string) => assert.deepEqual(output.split("\n").filter(line => line.startsWith("superseded_pr_heads=")), [expected]);
        assertExactHeads(result.stdout);
        assert.throws(() => assertExactHeads(result.stdout.replace(expected, expected + "extra")), assert.AssertionError);
      } else {
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /Missing prepared head for superseded release PR #41/);
      }
    }
  } finally { rmSync(root, scratchRemovalOptions); }
});

test("prepare rebuilds and checks the trusted planner before loading it", () => {
  const prepare = workflow.jobs.prepare.steps;
  const build = step("Verify trusted release tool build");
  const guard = prepare.findIndex(step => step.name === "Enforce continuation runtime floor");
  assert.ok(guard >= 0, "prepare must enforce the continuation runtime floor");
  assert.ok(prepare.indexOf(build) > guard);
  assert.ok(prepare.indexOf(build) < prepare.indexOf(step("Install pinned release tools")));
  assert.ok(prepare.indexOf(step("Install pinned release tools")) < prepare.indexOf(step("Decide release")));
  assert.equal(build.if, undefined);
  assert.equal(build["continue-on-error"], undefined);
  assert.match(build.run, /cd "\$\{CONTINUATION_SCRIPT%\/scripts\/\*\}"/);
  assert.match(build.run, /unset npm_config_script_shell NPM_CONFIG_SCRIPT_SHELL/);
  assert.match(build.run, /npm ci .*--ignore-scripts/);
  assert.match(build.run, /rm -rf -- dist\/\s+npm run build\s+git diff --exit-code -- dist\//);
  assert.match(build.run, /git status --porcelain=v1 --untracked-files=all --ignored=matching -- dist\//);
  const candidate = step("Update release version");
  assert.match(candidate.run, /if \[\[ -n "\$BUILD_SCRIPT" \]\]; then\s+rm -rf -- dist\s+npm run "\$BUILD_SCRIPT"\s+fi/);
});

test("prepare rejects obsolete tracked tools and leaves the candidate checkout alone", t => {
  const candidate = mkdtempSync(join(tmpdir(), "trusted-planner-"));
  t.after(() => rmSync(candidate, scratchRemovalOptions));
  const trusted = join(candidate, "tools");
  mkdirSync(join(trusted, "dist"), { recursive: true });
  mkdirSync(join(candidate, "dist"));
  writeFileSync(join(candidate, "dist/candidate.js"), "candidate");
  writeFileSync(join(trusted, "package.json"), JSON.stringify({
    name: "fixture", version: "1.0.0", scripts: { build: "node build.cjs" },
  }));
  writeFileSync(join(trusted, "package-lock.json"), JSON.stringify({
    name: "fixture", version: "1.0.0", lockfileVersion: 3, packages: { "": { name: "fixture", version: "1.0.0" } },
  }));
  writeFileSync(join(trusted, "build.cjs"), 'const fs = require("node:fs"); fs.mkdirSync("dist", { recursive: true }); fs.writeFileSync("dist/tool.js", "current");');
  writeFileSync(join(trusted, "dist/tool.js"), "current");
  const hooks = join(candidate, "host-hooks");
  mkdirSync(hooks);
  writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\nexit 79\n", { mode: 0o755 });
  const global = join(candidate, "global-gitconfig");
  execFileSync("git", ["config", "--file", global, "core.hooksPath", hooks]);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: trusted, env: { ...gitFixtureEnv(), GIT_CONFIG_GLOBAL: global } });
  git("init", "-q");
  const noHooks = join(trusted, "no-hooks");
  mkdirSync(noHooks);
  git("config", "--local", "core.hooksPath", noHooks);
  const excludes = join(candidate, "global-excludes");
  writeFileSync(excludes, "dist/\n");
  git("config", "core.excludesFile", excludes);
  assert.equal(git("check-ignore", "dist/tool.js").toString().trim(), "dist/tool.js");
  git("add", "--force", "--", "dist/tool.js");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "-qm", "Reproducible output");
  // npm exec exports its own project's allow-scripts setting. The Actions
  // step installs a separate checkout, where npm rejects that inherited flag.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "npm_config_allow_scripts"));
  const build = step("Verify trusted release tool build");
  const check = () => runBashFixture(build.run, {
    cwd: candidate, encoding: "utf8", env: { ...env, npm_config_script_shell: "./caller-only-shell", CONTINUATION_SCRIPT: join(trusted, "scripts/release-continuation.ts") },
  });
  const clean = check();
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  writeFileSync(join(trusted, "dist/obsolete.js"), "obsolete");
  git("add", "--force", "--", "dist/obsolete.js");
  const stale = check();
  assert.notEqual(stale.status, 0);
  assert.match(stale.stdout, /deleted file mode[\s\S]*obsolete/);
  assert.equal(readFileSync(join(candidate, "dist/candidate.js"), "utf8"), "candidate");
});

test("caller template and migration examples cover the union of every nested job permission", () => {
  const template = readFileSync(new URL("../templates/release-caller.yml", import.meta.url), "utf8");
  const docs = readFileSync(new URL("../docs/reusable-release.md", import.meta.url), "utf8");
  const callers = [template, ...Array.from(docs.matchAll(/```yaml\n([\s\S]*?)```/g), match => match[1])];
  assert.equal(callers.length, 3);
  const rank: Record<string, number> = { none: 0, read: 1, write: 2 };
  for (const caller of callers) {
    const granted = (parse(caller) as { jobs: { release: { permissions: Record<string, string> } } }).jobs.release.permissions;
    for (const [name, job] of Object.entries(workflow.jobs)) {
      for (const [scope, level] of Object.entries(job.permissions)) {
        assert.ok(rank[granted[scope] ?? "none"] >= rank[level], `${name} requests ${scope}: ${level}`);
      }
    }
  }
});

test("documented npm callers forward the tag handoff without credentials", () => {
  assert.equal(workflow.on.workflow_call.secrets, undefined);
  let npmCallers = 0, githubOnlyCallers = 0;
  for (const file of ["reusable-release.md", "release-migration.md"]) {
    const docs = readFileSync(new URL("../docs/" + file, import.meta.url), "utf8");
    for (const [, example] of docs.matchAll(/```yaml\n([\s\S]*?)```/g)) {
      const caller = parse(example) as { jobs: Record<string, { uses?: string; secrets?: unknown; with?: Record<string, unknown> }> };
      for (const [job, config] of Object.entries(caller.jobs)) {
        if (!config.uses?.includes(".github/workflows/daily-release.yml")) continue;
        if (config.with?.["npm-publish"] === false) {
          githubOnlyCallers++;
          assert.equal(config.secrets, undefined, file + " GitHub-only job " + job);
        } else {
          npmCallers++;
          assert.equal(config.secrets, undefined, file + " npm job " + job);
          assert.equal(parse(example).on.workflow_dispatch.inputs["publication-commit"].type, "string");
        }
      }
    }
  }
  assert.equal(npmCallers, 2);
  assert.equal(githubOnlyCallers, 1);
});

test("release guides describe the executable caller refs and scoped credential", () => {
  const guide = readFileSync(new URL("../docs/reusable-release.md", import.meta.url), "utf8");
  const migration = readFileSync(new URL("../docs/release-migration.md", import.meta.url), "utf8");
  const section = guide.split("## Caller refs and credentials\n")[1]?.split("\n## ")[0];
  assert.ok(section, "document caller refs and credentials");
  const expected: Record<string, string[]> = { "Main only": [], "Main or exact bot dispatch": [], "Main or successful release": [] };
  for (const [id, job] of Object.entries(workflow.jobs)) {
    assert.match(job.if, /inputs\.release-enabled/);
    assert.ok(job.if.includes("github.ref == 'refs/heads/main'"));
    if (job.if.includes("refs/tags/v")) expected["Main or exact bot dispatch"].push(id);
    else if (job.if.includes("github.ref == 'refs/heads/main' || needs.release.result == 'success'")) expected["Main or successful release"].push(id);
    else expected["Main only"].push(id);
  }
  const rows = [...section.matchAll(/^\| (Main[^|]+) \| ([^|]+) \|$/gm)];
  assert.deepEqual(rows.map(([, label]) => label), Object.keys(expected));
  for (const [, label, jobs] of rows) {
    const documented = [...jobs.matchAll(/`([a-z_]+)`/g)].map(([, id]) => id).sort();
    assert.deepEqual(documented, expected[label].sort(), label);
  }
  for (const term of ["workflow_dispatch", "github-actions[bot]", "refs/tags/v<version>", "github.sha", "retire-unpublished", "GITHUB_TOKEN", "publication-commit"]) {
    assert.ok(section.includes("`" + term + "`"), "missing documented caller constraint or grant: " + term);
  }
  assert.equal(workflow.on.workflow_call.secrets, undefined);
  assert.doesNotMatch(source, /secrets\.|pm-ops-publication-policy/);
  const verificationJobs = Object.entries(workflow.jobs).filter(([, job]) =>
    job.steps?.some(step => step.run?.includes("verifyReleaseScripts(process.argv[2])")));
  assert.deepEqual(verificationJobs.map(([id]) => id), ["prepare"]);
  assert.doesNotMatch(source, /npm run "\$VERIFY_SCRIPT"/);
  assert.match(guide, /`verify-script`[^\n]*Required npm gate for release preparation/);
  assert.doesNotMatch(source, /run before commit and at merged main/);
  for (const docs of [guide, migration]) {
    assert.doesNotMatch(docs, /privileged jobs require the caller's main ref|workflow requests no secrets|no Administration token is required|workflow path and default-branch ref/i);
  }
});

test("continuation workflow gates use explicit action allowlists", () => {
  type Action = Awaited<ReturnType<typeof inspectCandidate>>["action"] | "";
  // Exhaust the runtime's action type, plus the missing output from a no-receipt probe.
  const auditDecisions = {
    "": true, pending: true, refresh: true, "wait-refresh": true, publish: true,
    recover: true, complete: true, stranded: true, retire: true, "retire-heading": true, occupied: true, "resume-close": true, "abort-removal": true, resume: false, "no-op": false,
  } satisfies Record<Action, boolean>;
  const verified = "steps.continue.outputs.action";
  const probed = "needs.reconcile.outputs.action";
  const publish = `${verified} == 'publish'`;
  const complete = `${verified} == 'complete'`;
  const publishOrRecover = `(${publish} || ${verified} == 'recover')`;
  const published = `(${complete} || (${publishOrRecover} && steps.github_release.outcome == 'success'))`;
  const resume = `inputs.release-enabled && github.ref == 'refs/heads/main' && ${probed} == 'resume'`;
  const auditActions = Object.entries(auditDecisions).filter(([, admit]) => admit).map(([action]) => action);
  const expected = new Map([
    ["check_resume_heading", resume],
    ["resume_merged", resume],
    ["release", "inputs.release-enabled && (github.ref == 'refs/heads/main' || (github.event_name == 'workflow_dispatch' && github.actor == 'github-actions[bot]' && !inputs.retire-unpublished && startsWith(github.ref, 'refs/tags/v')))"
      + ` && contains(fromJSON('["publish","recover","complete"]'), ${probed})`],
    ["release / Check prepared heading day before publication", `${publish} && !inputs.rust`],
    ["release / Verify npm will accept this workflow's OIDC identity", `${publish} && inputs.npm-publish`],
    ["release / Publish npm package", `${publishOrRecover} && inputs.npm-publish`],
    ["release / Install optional hook dependencies", `(${publishOrRecover} && inputs.publish-script != '') || (contains(fromJSON('["publish","recover","complete"]'), ${verified}) && inputs.post-release-script != '')`],
    ["release / Publish extra targets", `${publishOrRecover} && (!inputs.npm-publish || steps.publish.outcome == 'success')`],
    ["release / Push release tag", `${publishOrRecover} && steps.extra_publish.outcome == 'success'`],
    ["release / Post release hook", `success() && ${published} && inputs.post-release-script != ''`],
    ["release / Complete durable release intent", `!cancelled() && ${published} && (inputs.post-release-script == '' || steps.post_hook.outcome == 'success')`],
    ["audit", `!cancelled() && inputs.audit-script != '' && contains(fromJSON('${JSON.stringify(auditActions)}'), ${probed})`
      + " && inputs.release-enabled && (github.ref == 'refs/heads/main' || needs.release.result == 'success') && (!inputs.reconcile-only || needs.release.result == 'success')"],
  ]);
  const observed = new Map<string, string>();
  for (const [id, job] of Object.entries(workflow.jobs)) {
    for (const [name, condition] of [[id, job.if] as const, ...(job.steps ?? []).map(s => [`${id} / ${s.name ?? s.id}`, s.if] as const)]) {
      if (!condition?.includes(verified) && !condition?.includes(probed)) continue;
      assert.ok(!observed.has(name), `duplicate continuation gate: ${name}`);
      observed.set(name, condition.trim().replace(/\s+/g, " "));
    }
  }
  assert.deepEqual([...observed.keys()].sort(), [...expected.keys()].sort());
  for (const [name, condition] of expected) assert.equal(observed.get(name), condition, name);

  // Simulate the publisher's actual equality predicates with npm publishing on and off.
  const publisher = observed.get("release / Publish npm package")!;
  const admitted = [...publisher.matchAll(/steps\.continue\.outputs\.action == '([^']+)'/g)].map(([, action]) => action);
  for (const action of [...Object.keys(auditDecisions), "unexpected-action"]) {
    for (const npmPublish of [false, true]) {
      assert.equal(npmPublish && admitted.includes(action), npmPublish && (action === "publish" || action === "recover"),
        `publisher with action=${JSON.stringify(action)} and npm-publish=${npmPublish}`);
    }
  }
});

test("publication continues only when trigger, merged main, package version, provenance and tag agree", () => {
  assert.match(step("Revalidate trusted merged candidate").run, /node "\$CONTINUATION_SCRIPT" verify/);
  assert.equal(workflow.jobs.release.env.TRIGGER_SHA, "${{ github.sha }}");
  assert.deepEqual(workflow.jobs.verify_bun.permissions, { contents: "read" });
  assert.deepEqual(workflow.jobs.recover.permissions, { contents: "write", actions: "read" });
  assert.match(workflow.jobs.verify_bun.if, /needs.release.outputs.published == 'success'/);
  assert.match(workflow.jobs.verify_bun.if, /inputs.npm-publish && inputs.bun-verify/);
  assert.equal(step("Pack verified release").env?.BUN_VERIFY, "${{ inputs.npm-publish && inputs.bun-verify }}");
  assert.match(step("Verify installed package with Bun").run, /node "\$BUN_VERIFIER" "\$PKG_NAME" "\$NPM_VERSION"/);
  assert.match(step("Publish npm package").run, /npm publish \.\/release-artifact\/package\.tgz --access public --provenance --ignore-scripts/);
  assert.match(step("Publish npm package").run, /node "\$PROVENANCE_SCRIPT"/);
  assert.match(step("Pack verified release").run, /git diff --exit-code -- \./);
  assert.match(step("Pack verified release").run, /git status --porcelain=v1 --untracked-files=all/);
  assert.match(step("Publish npm package").run, /EXPECTED_COMMIT="\$\(git rev-parse HEAD\)"/);
  assert.match(step("Push release tag").run, /git rev-parse HEAD/);
  assert.match(step("Create GitHub release").if!, /!cancelled\(\).*steps.push_tag.outcome == 'success'/);
  assert.doesNotMatch(step("Create GitHub release").if!, /verify_bun/);
  assert.ok(steps.indexOf(step("Publish npm package")) < steps.indexOf(step("Push release tag")));
  assert.ok(steps.indexOf(step("Verify merged release")) < steps.indexOf(step("Publish npm package")));
});

test("superseded cleanup delegates to authoritative ownership checks and merged branch deletion retains its lease", () => {
  assert.match(step("Close superseded release PRs").run, /node "\$CONTINUATION_SCRIPT" supersede/);
  assert.match(step("Clean up merged release branch").run, /--force-with-lease=.*expected_sha/);
  assert.equal(step("Clean up merged release branch").env?.EXPECTED_HEAD, "${{ needs.reconcile.outputs.headSha }}");
});

test("release approval reads waiting CI once at the prepared head without a timeout diagnosis", () => {
  const approve = step("Approve currently waiting release CI once").run;
  assert.equal(approve.trim(), 'set -euo pipefail\nnode "$CONTINUATION_SCRIPT" approve');
  assert.equal(step("Approve currently waiting release CI once").env?.RELEASE_PR_NUMBER, "${{ steps.probe.outputs.pr_number }}");
  assert.doesNotMatch(approve, /sleep|deadline|30 minutes/);
  assert.doesNotMatch(step("Merge release metadata through protected PR").run, /sleep|deadline|awaiting_approval/);
});

test("actual publication dates cap daily resumption as well as reviewed package versions", () => {
  const root = mkdtempSync(join(tmpdir(), "release-date-cap-"));
  try {
    for (const [name, output] of [["npm", '"2026.10.17"'], ["gh", "2026-10-20T01:00:00Z"]]) {
      writeFileSync(join(root, name), `#!/bin/sh\nprintf '%s\\n' '${output}'\n`);
      chmodSync(join(root, name), 0o755);
    }
    const plan = step("Decide release").run;
    const dates = plan.slice(plan.indexOf('export RELEASE_PACKAGE_VERSION=""'), plan.indexOf('if [[ -n "$latest_tag" ]]'));
    for (const policy of ["daily", "package"]) {
      const result = runBashFixture(dates + '\nprintf "%s" "$RELEASE_PUBLISHED_TODAY"', {
        encoding: "utf8", env: { ...process.env, PATH: `${root}:${process.env.PATH}`, RUNNER_TEMP: root, NPM_PROJECT_PATH: root,
          GITHUB_REPOSITORY: "example/package", IS_RUST: "false", VERSION_POLICY: policy, RELEASE_TODAY: "2026.10.20", RELEASE_TIMEZONE: "Europe/Vienna" },
      }, ["-e", "-o", "pipefail"]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "true", policy);
    }
  } finally { rmSync(root, scratchRemovalOptions); }
});

test("prepare registry lookup distinguishes an exact version, E404 and read failures and skips Rust/package policy", () => {
  const root = mkdtempSync(join(tmpdir(), "release-registry-read-"));
  try {
    writeFileSync(join(root, "npm"), `#!/bin/sh
printf '%s\\n' "$*" >> "$RUNNER_TEMP/npm-calls"
case "$1 $2 $3" in
  "pkg get version") echo '"2026.10.17"' ;;
  "pkg get name") echo '"fixture-package"' ;;
  "view fixture-package@2026.10.17 version") printf '%s' "$REGISTRY_RESPONSE"; exit "$REGISTRY_STATUS" ;;
  *) exit 9 ;;
esac
`);
    chmodSync(join(root, "npm"), 0o755);
    const plan = step("Decide release").run;
    const lookup = plan.slice(plan.indexOf('export RELEASE_PACKAGE_VERSION=""'), plan.indexOf("# A resumed old date"));
    assert.match(plan, /registryHasCurrentVersion: e.RELEASE_REGISTRY_HAS_CURRENT_VERSION === 'true'/);
    const fixtures = [
      { response: '"2026.10.17"', status: 0, expected: "true", pass: true },
      { response: '{"error":{"code":"E404"}}', status: 1, expected: "false", pass: true },
      { response: '{"error":{"code":"E503"}}', status: 1, pass: false },
      { response: '{"error":{"code":"ETIMEDOUT"}}', status: 1, pass: false },
      { response: "", status: 1, pass: false },
      { response: "", status: 0, pass: false },
      { response: '"wrong-version"', status: 0, pass: false },
      { response: '{"error":{"code":"E404"}}', status: 0, pass: false },
    ];
    for (const fixture of fixtures) {
      const result = runBashFixture(lookup + '\nprintf "%s" "$RELEASE_REGISTRY_HAS_CURRENT_VERSION"', { encoding: "utf8", env: {
        ...process.env, PATH: `${root}:${process.env.PATH}`, RUNNER_TEMP: root, NPM_PROJECT_PATH: root,
        IS_RUST: "false", VERSION_POLICY: "daily", NPM_PUBLISH: "true", REGISTRY_RESPONSE: fixture.response, REGISTRY_STATUS: String(fixture.status),
      } }, ["-e", "-o", "pipefail"]);
      assert.equal(result.status === 0, fixture.pass, result.stdout + result.stderr);
      if (fixture.pass) assert.equal(result.stdout, fixture.expected);
      if (fixture.status !== 0 && !fixture.pass) assert.match(result.stdout, /::error::Could not read .* from npm/);
    }
    assert.match(readFileSync(join(root, "npm-calls"), "utf8"), /view fixture-package@2026.10.17 version --prefer-online --json/);
    // GitHub-only callers (npm-publish: false) keep reading the package version but never query the registry,
    // even when the registry is unreachable (REGISTRY_STATUS=1 with a non-E404 body).
    for (const [rust, policy, publish] of [["true", "daily", "true"], ["false", "package", "true"], ["false", "daily", "false"]]) {
      writeFileSync(join(root, "npm-calls"), "");
      const result = runBashFixture(lookup + '\nprintf "%s|%s" "$RELEASE_CURRENT_PACKAGE_VERSION" "$RELEASE_REGISTRY_HAS_CURRENT_VERSION"', { encoding: "utf8", env: {
        ...process.env, PATH: `${root}:${process.env.PATH}`, RUNNER_TEMP: root, NPM_PROJECT_PATH: root, IS_RUST: rust, VERSION_POLICY: policy,
        NPM_PUBLISH: publish, REGISTRY_RESPONSE: '{"error":{"code":"E503"}}', REGISTRY_STATUS: "1",
      } }, ["-e", "-o", "pipefail"]);
      if (publish === "false") assert.equal(result.stdout, "2026.10.17|false", "GitHub-only callers keep the pending package version");
      assert.equal(result.status, 0, result.stderr);
      assert.doesNotMatch(readFileSync(join(root, "npm-calls"), "utf8"), /view/);
    }
  } finally { rmSync(root, scratchRemovalOptions); }
});

test("completeness audit follows release and recovery even on no-change days and exposes failures to alerting", () => {
  const audit = workflow.jobs.audit;
  assert.deepEqual(audit.needs, ["prepare", "release", "recover", "resume_refresh", "verify_bun", "reconcile", "request"]);
  assert.match(audit.if, /^!cancelled\(\)/);
  assert.doesNotMatch(audit.if, /should_release|success\(\)|outcome/);
  assert.ok(workflow.jobs.alert.needs.includes("audit"));
  assert.deepEqual(audit.permissions, { contents: "write" });
  const run = step("Audit release completeness");
  assert.equal(run.env?.GH_TOKEN, "${{ github.token }}");
  assert.equal(run.env?.AUDIT_SCRIPT, "${{ inputs.audit-script }}");
  assert.match(run.run, /npm run "\$AUDIT_SCRIPT"/);
  assert.doesNotMatch(step("Run release checks").run, /AUDIT_SCRIPT/);
});

test("publish retries bind the local artifact and poll delayed attestations through the final read without republishing success", () => {
  const root = mkdtempSync(join(tmpdir(), "release-publish-poll-"));
  try {
    mkdirSync(join(root, "release-artifact"));
    writeFileSync(join(root, "provenance-boundary.ts"), "process.stdin.resume();\n");
    writeFileSync(join(root, "attempt.ts"), `import { appendFileSync } from "node:fs";
      const mode = process.argv[2];
      appendFileSync(process.env.RUNNER_TEMP + "/publication-events", mode + "\\n");
      if (mode === "retry-attempt" && process.env.METADATA_MODE === "journal-error") process.exitCode = 1;
    `);
    const artifact = Buffer.from("synthetic verified artifact");
    writeFileSync(join(root, "release-artifact/package.tgz"), artifact);
    writeFileSync(join(root, "package.json"), '{"name":"synthetic-package"}\n');
    const digest = createHash("sha512").update(artifact).digest();
    const integrity = `sha512-${digest.toString("base64")}`;
    const commit = "a".repeat(40);
    const bin = join(root, "bin");
    mkdirSync(bin);
    const binaries = {
      git: `#!/bin/sh\nprintf '%s' '${commit}'\n`,
      curl: '#!/bin/sh\ncat "$RUNNER_TEMP/provenance.json"\n',
      sleep: '#!/bin/sh\nprintf "%s\\n" "$*" >> "$RUNNER_TEMP/sleeps"\n',
      npm: `#!/bin/sh
case "$1" in
  config) exit 0 ;;
  --version) echo 11.19.0 ;;
  publish) echo publish >> "$RUNNER_TEMP/publication-events"; exit "$PUBLISH_STATUS" ;;
  view)
    case "$3" in
      version) exit 0 ;;
      dist)
        count=$(cat "$RUNNER_TEMP/reads"); count=$((count + 1)); echo "$count" > "$RUNNER_TEMP/reads"
        [ "$METADATA_MODE" != unavailable ] || exit 1
        [ "$count" -ge "$VISIBLE_READ" ] || exit 1
        echo "$REGISTRY_METADATA" ;;
    esac ;;
esac
`,
    };
    for (const [name, body] of Object.entries(binaries)) { writeFileSync(join(bin, name), body); chmodSync(join(bin, name), 0o755); }
    const fixtures = [
      { mode: "visible", integrity, visible: 1, publish: 0, status: 0, reads: 1, publishes: 0, sleeps: 0 },
      { mode: "visible", integrity, visible: 22, publish: 0, status: 0, reads: 22, publishes: 1, sleeps: 20 },
      { mode: "visible", integrity, visible: 25, publish: 1, status: 0, reads: 25, publishes: 3, sleeps: 22 },
      { mode: "visible", integrity: `sha512-${createHash("sha512").update("different artifact").digest("base64")}`, visible: 1, publish: 1, status: 1, reads: 26, publishes: 3, sleeps: 22 },
      { mode: "unavailable", integrity, visible: 1, publish: 1, status: 1, reads: 26, publishes: 3, sleeps: 22 },
      { mode: "journal-error", integrity, visible: 25, publish: 1, status: 1, reads: 2, publishes: 1, sleeps: 1 },
    ];
    for (const fixture of fixtures) {
      const registryDigest = Buffer.from(fixture.integrity.slice(7), "base64").toString("hex");
      const statement = { subject: [{ digest: { sha512: registryDigest } }], predicate: { buildDefinition: { resolvedDependencies: [{ digest: { gitCommit: commit } }] } } };
      writeProvenance(root, "provenance.json", statement);
      for (const file of ["publication-events", "sleeps"]) writeFileSync(join(root, file), "");
      writeFileSync(join(root, "reads"), "0");
      const result = runBashFixture(step("Publish npm package").run, { cwd: root, encoding: "utf8", env: {
        ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: root, HOME: root, CONTINUATION_SCRIPT: join(root, "attempt.ts"), NPM_CONFIG_USERCONFIG: join(root, "absent-config"),
        NPM_VERSION: "2026.10.20", REGISTRY_METADATA: JSON.stringify({ integrity: fixture.integrity, attestations: { url: "https://registry.npmjs.org/synthetic" } }), METADATA_MODE: fixture.mode,
        VISIBLE_READ: String(fixture.visible), PUBLISH_STATUS: String(fixture.publish), PROVENANCE_SCRIPT: join(root, "provenance-boundary.ts"), PM_OPS_MODULE: new URL("../dist/daily-release.js", import.meta.url).pathname,
      } });
      assert.equal(result.status, fixture.status, result.stdout + result.stderr);
      assert.equal(Number(readFileSync(join(root, "reads"), "utf8")), fixture.reads);
      const events = (file: string) => readFileSync(join(root, file), "utf8").trim().split("\n").filter(Boolean);
      const expectedEvents = Array.from({ length: fixture.publishes }, (_, index) => [index === 0 ? "attempt" : "retry-attempt", "publish"]).flat();
      if (fixture.mode === "journal-error") expectedEvents.push("retry-attempt");
      assert.deepEqual(events("publication-events"), expectedEvents);
      assert.equal(events("sleeps").length, fixture.sleeps);
      if (fixture.mode === "unavailable") assert.match(result.stdout, /registry read failure, NOT proof/);
      if (fixture.integrity !== integrity) assert.match(result.stdout, /without matching commit and artifact provenance/);
    }
  } finally { rmSync(root, scratchRemovalOptions); }
});

test("every declared package input is typed and wired into executable jobs", () => {
  const jobSource = source.slice(source.indexOf("jobs:"));
  for (const [name, input] of Object.entries(workflow.on.workflow_call.inputs)) {
    assert.ok(["string", "boolean", "number"].includes(input.type));
    assert.equal(typeof input.default, input.type);
    assert.ok(jobSource.includes(`inputs.${name}`), `unwired input ${name}`);
  }
  for (const hook of ["PREPARE_SCRIPT", "VERIFY_SCRIPT", "PUBLISH_SCRIPT", "BUNX_SCRIPT"]) assert.ok(steps.some(s => s.run?.includes(`$${hook}`)), hook);
  assert.match(step("Run release checks").run, /node --input-type=module - "\$VERIFY_SCRIPT"/);
  assert.match(step("Run release checks").run, /verifyReleaseScripts\(process.argv\[2\]\)/);
});

/** Execute the real preparation step with a verification script that records its scratch usage. */
function runScratchFixture(t: TestContext, failure: number, options: { sourceAdapter?: boolean; brokenProbe?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "daily-release-scratch-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const runner = join(root, "runner temp");
  const ambient = join(runner, "ambient");
  const handoff = join(runner, "release-artifact");
  const project = join(root, "project");
  const dist = join(project, "dist");
  for (const dir of [ambient, handoff, dist]) mkdirSync(dir, { recursive: true });
  const sentinels = [join(ambient, "keep"), join(handoff, "package.tgz"), join(dist, "index.js")];
  for (const file of sentinels) writeFileSync(file, "retained");
  initializeWorkflowRepository(project, "dist/index.js");
  writeFileSync(join(project, "package.json"), JSON.stringify({ scripts: { verify: "node verify.cjs" } }));
  writeFileSync(join(project, "verify.cjs"), `
    const { execFileSync } = require("node:child_process");
    const { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
    const { join } = require("node:path");
    const { TMPDIR, TMP, TEMP, NPM_CONFIG_CACHE, npm_config_cache, BUN_INSTALL_CACHE_DIR, FAIL_AT } = process.env;
    const residual = join(TMPDIR, "fixture-allocation");
    const previous = existsSync(residual);
    const ordinal = existsSync("verification-log") ? 2 : 1;
    appendFileSync("verification-log", JSON.stringify({
      TMPDIR, TMP, TEMP, NPM_CONFIG_CACHE, npm_config_cache, BUN_INSTALL_CACHE_DIR, previous,
      effectiveNpmCache: execFileSync("npm", ["config", "get", "cache"], { encoding: "utf8" }).trim(),
      earlierScratchRetired: ordinal === 1 || !existsSync(JSON.parse(readFileSync("verification-log", "utf8").trim()).TMPDIR)
    }) + "\\n");
    writeFileSync(residual, Buffer.alloc(32768, 1));
    for (const cache of [NPM_CONFIG_CACHE, BUN_INSTALL_CACHE_DIR]) {
      mkdirSync(cache, { recursive: true });
      writeFileSync(join(cache, "cache-entry"), "cache");
    }
    if (ordinal === Number(FAIL_AT)) process.exitCode = 7;
  `);
  const bin = join(root, "bin");
  mkdirSync(bin);
  if (options.brokenProbe) {
    writeFileSync(join(bin, "du"), '#!/bin/sh\necho fixture-allocation >&2\n[ "$2" = "--block-size=1" ] && echo invalid\n', { mode: 0o755 });
  }
  // The trusted workflow loads dist. Exercise the same entry point from source
  // in selected cases so source-only instrumentation can observe both paths.
  const module = options.sourceAdapter ? "../daily-release.ts" : "../dist/daily-release.js";
  const result = runBashFixture(step("Run release checks").run, {
    cwd: project, encoding: "utf8",
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: root, NODE_OPTIONS: process.env.NODE_OPTIONS,
      NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE, NPM_CONFIG_USERCONFIG: devNull,
      IS_RUST: "false", RUNNER_TEMP: runner, VERIFY_SCRIPT: "verify", FAIL_AT: String(failure),
      PM_OPS_MODULE: fileURLToPath(new URL(module, import.meta.url)),
      TMPDIR: ambient, TMP: ambient, TEMP: ambient, NPM_CONFIG_CACHE: ambient,
      npm_config_cache: ambient, NpM_cOnFiG_CaChE: ambient, BUN_INSTALL_CACHE_DIR: ambient },
  });
  const runs = readFileSync(join(project, "verification-log"), "utf8").trim().split("\n").map(line => JSON.parse(line) as {
    TMPDIR: string; TMP: string; TEMP: string; NPM_CONFIG_CACHE: string; npm_config_cache: string;
    BUN_INSTALL_CACHE_DIR: string; effectiveNpmCache: string; previous: boolean; earlierScratchRetired: boolean;
  });
  return { runner, sentinels, result, runs };
}

test("Daily Release scratch starts clean for both npm and Bun", t => {
  const { runner, result, runs } = runScratchFixture(t, 0, { sourceAdapter: true });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(runs.map(run => run.previous), [false, false], "Bun inherited npm's allocation");
  assert.deepEqual(runs.map(run => run.earlierScratchRetired), [true, true]);
  assert.notEqual(runs[0].TMPDIR, runs[1].TMPDIR);
  for (const run of runs) {
    assert.equal(dirname(run.TMPDIR), runner);
    assert.equal(run.TMP, run.TMPDIR);
    assert.equal(run.TEMP, run.TMPDIR);
    assert.equal(run.effectiveNpmCache, run.NPM_CONFIG_CACHE);
    for (const cache of [run.NPM_CONFIG_CACHE, run.npm_config_cache, run.BUN_INSTALL_CACHE_DIR]) {
      assert.equal(dirname(cache), run.TMPDIR);
    }
  }
});

for (const [label, failure] of [["success", 0], ["npm failure", 1], ["Bun failure", 2]] as const) {
  test(`Daily Release scratch is reclaimed after ${label} with dist and pack evidence intact`, t => {
    const { runner, sentinels, result, runs } = runScratchFixture(t, failure);
    assert.equal(runs.length, failure || 2, "npm failure must stop the Bun invocation");
    assert.deepEqual(runs.map(run => existsSync(run.TMPDIR)), runs.map(() => false), "verification left its scratch behind");
    assert.equal(result.status, failure ? 7 : 0, result.stdout + result.stderr);
    assert.deepEqual(readdirSync(runner).sort(), ["ambient", "release-artifact"]);
    for (const file of sentinels) assert.equal(readFileSync(file, "utf8"), "retained");
  });
}

test("Daily Release scratch diagnostics report bounded byte and inode measurements for both gates", t => {
  const { result } = runScratchFixture(t, 2);
  const lines = result.stdout.split("\n").filter(line => line.startsWith("verification storage "));
  assert.equal(lines.length, 2);
  for (const [index, runtime] of ["npm", "bun"].entries()) {
    const match = new RegExp(`^verification storage ${runtime} scratch_bytes=(\\d+) scratch_inodes=(\\d+) free_before_bytes=\\d+ free_before_inodes=\\d+ free_after_bytes=\\d+ free_after_inodes=\\d+$`).exec(lines[index]);
    assert.ok(match, lines[index]);
    assert.ok(Number(match[1]) >= 32768);
    assert.ok(Number(match[2]) >= 3);
    assert.ok(lines[index].length <= 256);
  }
});

test("Daily Release scratch still retires a failed gate when usage diagnostics fail", t => {
  const { result, runs } = runScratchFixture(t, 1, { sourceAdapter: true, brokenProbe: true });
  assert.match(result.stdout, /^verification storage npm scratch_bytes=unavailable scratch_inodes=unavailable free_before_bytes=\d+ free_before_inodes=\d+ free_after_bytes=\d+ free_after_inodes=\d+$/m);
  assert.doesNotMatch(result.stdout + result.stderr, /fixture-allocation/);
  assert.equal(result.status, 7);
  assert.ok(!existsSync(runs[0].TMPDIR));
});

test("workflow version resolution peels annotated tags, normalizes dates and rejects ambiguity or missing releases", () => {
  const root = mkdtempSync(join(tmpdir(), "release-version-"));
  try {
    const sha = "a".repeat(40), tagObject = "b".repeat(40), other = "c".repeat(40);
    const remote = join(root, "tags");
    const output = join(root, "output");
    const git = join(root, "git");
    writeFileSync(git, "#!/bin/sh\n[ \"$*\" = \"ls-remote --tags https://github.com/unbraind/pm-ops refs/tags/v*\" ] || exit 9\ncat \"$TAG_FIXTURE\"\n");
    chmodSync(git, 0o755);
    const cases = [
      { tags: `${sha}\trefs/tags/v2026.10.19\n`, expected: "2026.10.19" },
      { tags: `${tagObject}\trefs/tags/v2026.08.09\n${sha}\trefs/tags/v2026.08.09^{}\n`, expected: "2026.8.9" },
      { tags: `${sha}\trefs/tags/v2026.08.09\n${sha}\trefs/tags/v2026.8.9\n`, expected: "2026.8.9" },
      { tags: `${sha}\trefs/tags/v2026.08.09-2\n`, expected: "2026.8.9-2" },
      { tags: `${sha}\trefs/tags/v2026.10.19\n${sha}\trefs/tags/v2026.10.18\n`, expected: "" },
      { tags: `${sha}\trefs/tags/v2026.10.19\n${other}\trefs/tags/v2026.10.19^{}\n`, expected: "" },
      { tags: `${sha}\trefs/tags/payload\nmalformed\trefs/tags/v2026.10.19\n`, expected: "" },
      { tags: "", expected: "" },
      // A fork-like fixture has a valid release tag, but the canonical remote names another commit.
      { tags: `${other}\trefs/tags/v2026.10.19\n`, expected: "" },
    ];
    for (const fixture of cases) {
      writeFileSync(remote, fixture.tags);
      writeFileSync(output, "");
      const result = runBashFixture(step("Resolve pm-ops release version").run, { encoding: "utf8", env: { ...process.env, GITHUB_REPOSITORY: "example/package", PATH: `${root}:${process.env.PATH}`, TAG_FIXTURE: remote, WORKFLOW_SHA: sha, GITHUB_ENV: output, GITHUB_OUTPUT: join(root, "step-output") } });
      if (fixture.expected) {
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.equal(readFileSync(output, "utf8"), `PM_OPS_VERSION=${fixture.expected}\n`);
      } else assert.notEqual(result.status, 0, fixture.tags);
    }
    // The self-pilot must release the first workflow version without a circular tag prerequisite.
    const curl = join(root, "curl");
    writeFileSync(curl, '#!/bin/sh\ncase "$*" in\n*"raw.githubusercontent.com/unbraind/pm-ops/$WORKFLOW_SHA/package.json") echo \'{"version":"2026.11.5"}\' ;;\n*) exit 9 ;;\nesac\n');
    chmodSync(curl, 0o755);
    writeFileSync(remote, ""); writeFileSync(output, "");
    const self = runBashFixture(step("Resolve pm-ops release version").run, { encoding: "utf8", env: { ...process.env,
      PATH: `${root}:${process.env.PATH}`, GITHUB_REPOSITORY: "unbraind/pm-ops", TAG_FIXTURE: remote, WORKFLOW_SHA: sha,
      GITHUB_ENV: output, GITHUB_OUTPUT: join(root, "step-output"),
    } });
    assert.equal(self.status, 0, self.stdout + self.stderr);
    assert.equal(readFileSync(output, "utf8"), "PM_OPS_VERSION=2026.11.5\n");
  } finally { rmSync(root, scratchRemovalOptions); }
});


test("the shared workflow satisfies the canonical attestation auditor without exclusions", () => {
  assert.deepEqual(auditPublishAttestation([{ file: ".github/workflows/daily-release.yml", text: source }]).failures, []);
});


test("release staging commits first-time outputs, declared release files and deletions in root and nested projects", () => {
  for (const directory of [".", "packages/example package"]) {
    const root = mkdtempSync(join(tmpdir(), "release-staging-"));
    try {
      const project = join(root, directory);
      mkdirSync(join(project, "src"), { recursive: true });
      writeFileSync(join(project, "package.json"), '{"name":"example","version":"1.0.0"}\n');
      writeFileSync(join(project, "src/old.ts"), "export const old = true;\n");
      writeFileSync(join(root, ".gitignore"), "cache/\n");
      execFileSync("git", ["init", "-q"], { cwd: root, env: gitFixtureEnv() });
      execFileSync("git", ["add", "--", "."], { cwd: root, env: gitFixtureEnv() });
      execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "Initial"], { cwd: root, env: gitFixtureEnv() });
      const initial = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, env: gitFixtureEnv(), encoding: "utf8" }).trim();
      writeFileSync(join(project, "CHANGELOG.md"), "First changelog\n");
      writeFileSync(join(project, "src/generated output.ts"), "export const generated = true;\n");
      rmSync(join(project, "src/old.ts"));
      writeFileSync(join(root, "release-manifest.json"), '{"release":true}\n');
      mkdirSync(join(project, "cache"));
      writeFileSync(join(project, "cache/ignored"), "cache\n");
      const bin = join(root, "cache/bin"); mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, "just"), '#!/bin/sh\n[ "$1" = release-check ] && [ -f "$GITHUB_WORKSPACE/.github/pm-release-candidate.json" ]\n'); chmodSync(join(bin, "just"), 0o755);
      const transaction = "set -euo pipefail\n" + requiredFixtureCases(workflow.jobs.prepare.steps, ["Record preparation stamp", "Run release checks", "Commit release files"], current => current.name ?? "").map(current => current.run).join("\n");
      const stageEnv = { ...process.env, GITHUB_WORKSPACE: root, NPM_PROJECT_PATH: project, NPM_PROJECT_DIR: directory, RELEASE_FILES: "release-manifest.json", REPO_NAME: "example", RELEASE_TAG: "v2099.1.1", CONTINUATION_SCRIPT: new URL("../scripts/release-continuation.ts", import.meta.url).pathname, RELEASE_CONFIG: "{}", CALLER_WORKFLOW: "example/package/.github/workflows/release.yml@refs/heads/main", GITHUB_REPOSITORY: "example/package", RELEASE_BASE_SHA: initial, NPM_VERSION: "2099.1.1", GITHUB_RUN_ID: "1", GITHUB_RUN_ATTEMPT: "1", RUNNER_TEMP: root, IS_RUST: "true", PATH: `${bin}:${process.env.PATH}` };
      const result = runBashFixture(transaction, { cwd: root, encoding: "utf8", env: stageEnv });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const prefix = directory === "." ? "" : directory + "/";
      const changed = execFileSync("git", ["diff", "--name-only", "-z", initial, "HEAD"], { cwd: root, env: gitFixtureEnv(), encoding: "utf8" }).split("\0").filter(Boolean).sort();
      assert.deepEqual(changed, [".github/pm-release-candidate.json", prefix + "CHANGELOG.md", prefix + "src/generated output.ts", prefix + "src/old.ts", "release-manifest.json"].sort());
      assert.equal(execFileSync("git", ["show", `HEAD:${prefix}CHANGELOG.md`], { cwd: root, env: gitFixtureEnv(), encoding: "utf8" }), "First changelog\n");
      assert.equal(execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: root, env: gitFixtureEnv(), encoding: "utf8" }), "");
      const previous = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, env: gitFixtureEnv(), encoding: "utf8" }).trim();
      const resumed = runBashFixture(transaction, { cwd: root, encoding: "utf8", env: { ...stageEnv, GITHUB_RUN_ID: "2", RELEASE_BASE_SHA: previous } });
      assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr);
      assert.equal(execFileSync("git", ["diff", "--name-only", previous, "HEAD"], { cwd: root, env: gitFixtureEnv(), encoding: "utf8" }).trim(), ".github/pm-release-candidate.json");

    } finally { rmSync(root, scratchRemovalOptions); }
  }
});

/** Initialize a disposable repository with its package manifest committed. */
function initializeWorkflowRepository(cwd: string, manifest: string): void {
  const options = { cwd, env: gitFixtureEnv() };
  execFileSync("git", ["init", "-q"], options);
  execFileSync("git", ["add", manifest], options);
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "Initial"], options);
}

test("pack guard refuses leftover untracked outputs anywhere in the package before creating a tarball", () => {
  const root = mkdtempSync(join(tmpdir(), "release-pack-guard-"));
  try {
    writeFileSync(join(root, "package.json"), '{"name":"example"}\n');
    initializeWorkflowRepository(root, "package.json");
    const guard = step("Pack verified release").run.split('handoff=')[0];
    /** Run exactly the workflow pre-pack guards without any pack/publication effects. */
    const check = () => runBashFixture(guard, { cwd: root, encoding: "utf8", env: { ...process.env, NPM_PROJECT_PATH: root } });
    assert.equal(check().status, 0);
    for (const path of ["CHANGELOG.md", "generated-metadata.json"]) {
      writeFileSync(join(root, path), "new output\n");
      assert.notEqual(check().status, 0, path);
      rmSync(join(root, path));
    }
    assert.equal(check().status, 0);
  } finally { rmSync(root, scratchRemovalOptions); }
});

test("pack validates CLI pins only when npm publication and Bun verification are both enabled", () => {
  const cases = [
    ...[
      { caller: "2026.10.15", fallback: "^2026.8.20", expected: "2026.10.15" },
      { caller: "2026.10.15-2", fallback: "2026.10.14", expected: "2026.10.15-2" },
      { caller: undefined, fallback: "2026.10.15", expected: "2026.10.15" },
      { caller: undefined, fallback: "2026.10.15-2", expected: "2026.10.15-2" },
      ...["^2026.8.20", "~2026.10.15", ">=2026.8.20", "*", "latest", "workspace:*", "2026.10.15-beta", "2026.10.15\nforged=value"].map(caller => ({ caller, fallback: "2026.10.15", expected: undefined })),
      { caller: undefined, fallback: "^2026.8.20", expected: undefined },
      { caller: undefined, fallback: undefined, expected: undefined },
    ].map(fixture => ({ ...fixture, npmPublish: true, bunVerify: true })),
    ...[
      { npmPublish: true, bunVerify: false },
      { npmPublish: false, bunVerify: true },
      { npmPublish: false, bunVerify: false },
    ].flatMap(flags => [
      { ...flags, caller: "^2026.8.20", fallback: "2026.10.15", expected: "" },
      { ...flags, caller: undefined, fallback: "^2026.8.20", expected: "" },
      { ...flags, caller: undefined, fallback: undefined, expected: "" },
    ]),
  ];
  for (const [index, fixture] of cases.entries()) {
    const root = mkdtempSync(join(tmpdir(), "release-cli-pin-"));
    try {
      const repo = join(root, "repo"), runner = join(root, "runner"), tools = join(root, "tools' directory");
      const directory = index % 2 === 0 ? "." : "packages/example";
      const project = join(repo, directory);
      mkdirSync(project, { recursive: true });
      mkdirSync(runner);
      mkdirSync(join(tools, "node_modules/pm-ops"), { recursive: true });
      writeFileSync(join(project, "package.json"), JSON.stringify({ name: "release-cli-fixture", version: "1.0.0", devDependencies: { "@unbrained/pm-cli": fixture.caller } }));
      if (fixture.fallback !== undefined || fixture.bunVerify && fixture.npmPublish) {
        writeFileSync(join(tools, "node_modules/pm-ops/package.json"), JSON.stringify({ devDependencies: { "@unbrained/pm-cli": fixture.fallback } }));
      }
      writeFileSync(join(runner, "RELEASE_NOTES.md"), "Synthetic release notes\n");
      initializeWorkflowRepository(repo, join(directory, "package.json"));
      const output = join(root, "output");
      writeFileSync(output, "");
      const result = runBashFixture(step("Pack verified release").run, {
        cwd: repo, encoding: "utf8", env: { ...process.env, GITHUB_WORKSPACE: repo, NPM_PROJECT_PATH: project, PM_OPS_TOOLS: tools, RUNNER_TEMP: runner, GITHUB_OUTPUT: output, IS_RUST: "false", BUN_VERIFY: String(fixture.npmPublish && fixture.bunVerify) },
      });
      const outputs = readFileSync(output, "utf8");
      if (fixture.expected !== undefined) {
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.ok(outputs.split("\n").includes(`cli_version=${fixture.expected}`));
        assert.match(outputs, /^package_sha256=[a-f0-9]{64}$/m);
        const handoff = outputs.split("\n").find(line => line.startsWith("handoff="))!.slice("handoff=".length);
        assert.ok(readFileSync(join(handoff, "metadata.bundle")).length > 0);
        assert.ok(readFileSync(join(handoff, "package.tgz")).length > 0);
      } else {
        assert.notEqual(result.status, 0, JSON.stringify(fixture));
        assert.match(result.stdout + result.stderr, /::error::@unbrained\/pm-cli must be pinned to an exact version/);
        assert.doesNotMatch(outputs, /^(cli_version|commit|handoff)=/m);
        assert.equal(existsSync(join(runner, "pack.json")), false);
      }
    } finally { rmSync(root, scratchRemovalOptions); }
  }
});


test("recovery queries the exact npm coordinate while preserving the original GitHub tag", () => {
  assert.equal(step("Repair missing GitHub Release").env?.PROVENANCE_RECOVERY, "true");
  const root = mkdtempSync(join(tmpdir(), "release-recovery-coordinate-"));
  try {
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "recovery-fixture", version: "2026.10.18-1" }));
    initializeWorkflowRepository(root, "package.json");
    const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, env: gitFixtureEnv(), encoding: "utf8" }).trim();
    const statement = { subject: [{ digest: { sha512: "abcd" } }], predicate: { buildDefinition: { resolvedDependencies: [{ digest: { gitCommit: commit } }] } } };
    writeProvenance(root, "attestation.json", statement);
    writeFileSync(join(root, "provenance-boundary.ts"), "if(process.env.PROVENANCE_RECOVERY!=='true')process.exitCode=1;process.stdin.resume();\n");
    const tools = {
      gh: `#!/bin/sh\nprintf '%s\\n' "$*" >> "$RUNNER_TEMP/gh-calls"\n[ "$2" != view ]\n`,
      npm: `#!/bin/sh\nprintf '%s\\n' "$*" >> "$RUNNER_TEMP/npm-calls"\nprintf '%s\\n' '{"integrity":"sha512-q80=","attestations":{"url":"https://registry.npmjs.org/synthetic"}}'\n`,
      curl: '#!/bin/sh\ncat "$RUNNER_TEMP/attestation.json"\n',
    };
    for (const [tool, body] of Object.entries(tools)) {
      writeFileSync(join(bin, tool), body);
      chmodSync(join(bin, tool), 0o755);
    }
    for (const [tag, version] of [["v2026.10.18-1", "2026.10.18-1"], ["v2026.08.09-2", "2026.8.9-2"], ["v2026.08.09", "2026.8.9"]]) {
      writeFileSync(join(root, "npm-calls"), "");
      writeFileSync(join(root, "gh-calls"), "");
      const result = runBashFixture(step("Repair missing GitHub Release").run, {
        cwd: root, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: root,
          PROVENANCE_SCRIPT: join(root, "provenance-boundary.ts"), EXPECTED_COMMIT: commit, RECOVERY_TAG: tag, NPM_PUBLISH: "true", GITHUB_REPOSITORY: "example/package",
          PROVENANCE_RECOVERY: String(step("Repair missing GitHub Release").env?.PROVENANCE_RECOVERY),
          PM_OPS_MODULE: new URL("../dist/daily-release.js", import.meta.url).pathname },
      });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(readFileSync(join(root, "npm-calls"), "utf8"), `view recovery-fixture@${version} dist --prefer-online --json\n`);
      const calls = readFileSync(join(root, "gh-calls"), "utf8").trim().split("\n");
      assert.equal(calls.length, 2);
      assert.match(calls[1], new RegExp(`^release create ${tag} --repo `));
    }
  } finally { rmSync(root, scratchRemovalOptions); }
});



test("completed release recovery executes the journaled hook before retiring intent", () => {
  assert.match(step("Post release hook").if!, /^success\(\)/);
  assert.match(step("Post release hook").if!, /steps.continue.outputs.action == 'complete'/);
  assert.match(step("Post release hook").run!, /node "\$CONTINUATION_SCRIPT" post-hook/);
  assert.match(step("Complete durable release intent").if!, /steps.post_hook.outcome == 'success'/);
});

test("OIDC migration guidance scopes trusted publisher requirements to npm callers", () => {
  const docs = readFileSync(new URL("../docs/reusable-release.md", import.meta.url), "utf8");
  assert.match(docs, /checks npm OIDC identity before mutating a branch when \x60npm-publish: true\x60/);
  assert.match(docs, /For \x60npm-publish: true\x60, configure npm trusted publishing/);
  assert.match(docs, /GitHub-only callers need no npm trusted publisher/);
});

test("migration gap tracker never marks an inventoried package as unreadable", () => {
  const root = mkdtempSync(join(tmpdir(), "release-inventory-consistency-"));
  try {
    const docs = readFileSync(new URL("../docs/release-migration.md", import.meta.url), "utf8");
    const inventoried = new Set(Array.from(docs.matchAll(/^\| \[(pm-[\w-]+)\]/gm), match => match[1]));
    assert.ok(inventoried.size > 0);
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("../node_modules/@unbrained/pm-cli/dist/cli.js", import.meta.url)), "show", "ops-release-inventory-gaps", "--json"], {
      encoding: "utf8", env: { ...process.env, ...scratchTelemetryOff, PM_PATH: fileURLToPath(new URL("../.agents/pm", import.meta.url)), PM_GLOBAL_PATH: join(root, "global") },
    });
    assert.equal(result.status, 0, result.stderr);
    const item = JSON.parse(result.stdout) as { item: { description: string } };
    for (const claim of item.item.description.matchAll(/cannot inspect (pm-[\w-]+)/g)) assert.ok(!inventoried.has(claim[1]), `Inventory already covers ${claim[1]}`);
  } finally { rmSync(root, scratchRemovalOptions); }
});


test("stranded receipt retirement keeps reconciliation short and branch reuse behind a fresh ownership check", () => {
  assert.deepEqual(workflow.jobs.reconcile.permissions, { contents: "write", "pull-requests": "write", actions: "write", checks: "read", issues: "read" });
  assert.match(workflow.jobs.prepare.if, /needs.reconcile.outputs.pending == 'false'/);
  const request = step("Merge release metadata through protected PR").run!;
  assert.match(request, /node "\$CONTINUATION_SCRIPT" retired-branch/);
  assert.ok(request.indexOf('retired-branch') < request.indexOf('--force-with-lease='));
  for (const current of workflow.jobs.reconcile.steps) assertNoNpmInstalls(current.run ?? "");
});

test("a reconcile-only refresh disarms the stale candidate and redispatches; pending and full runs stay out", () => {
  const jobs = workflow.jobs as typeof workflow.jobs & { alert: { needs: string | string[]; if: string } };
  const reconcile = jobs.reconcile;
  const disarm = reconcile.steps.find(current => current.name === "Disarm stale candidate and restart preparation");
  assert.ok(disarm, "missing stale-candidate disarm step");
  // Only a reconcile-only refresh decision reaches the disarm; pending never matches, and neither does a full run.
  // The staged-push lease hold also reports refresh but no receipt or PR, so it must stay out instead of failing hourly.
  assert.equal(disarm.if, "inputs.reconcile-only && !inputs.retire-unpublished && steps.probe.outputs.action == 'refresh' && steps.probe.outputs.receipt != '' && steps.probe.outputs.pr_number != ''");
  assert.equal(disarm.run?.trim(), 'node "$CONTINUATION_SCRIPT" disarm-stale-candidate');
  assert.deepEqual(disarm.env, { CANDIDATE_RECEIPT: "${{ steps.probe.outputs.receipt }}",
    RELEASE_PR_NUMBER: "${{ steps.probe.outputs.pr_number }}" });
  const probe = reconcile.steps.find(current => current.id === "probe");
  assert.ok(reconcile.steps.indexOf(probe!) < reconcile.steps.indexOf(disarm!));
  // The job that disables auto-merge and comments runs with the existing reconcile scopes, widened by nothing.
  assert.deepEqual(reconcile.permissions, { contents: "write", "pull-requests": "write", actions: "write", checks: "read", issues: "read" });
  // Daily admission and the bounded restart job stay exactly as before for non-reconcile-only runs.
  assert.match(jobs.restart_prepare.if, /!inputs\.reconcile-only && !inputs\.retire-unpublished/);
  assert.match(jobs.prepare.if, /!inputs\.reconcile-only/);
  // An exhausted dispatch budget fails the disarm step inside reconcile, and the existing alert already needs that job.
  assert.ok((typeof jobs.alert.needs === "string" ? [jobs.alert.needs] : jobs.alert.needs).includes("reconcile"));
  assert.match(jobs.alert.if, /failure\(\)/);
  const docs = readFileSync(new URL("../docs/reusable-release.md", import.meta.url), "utf8");
  assert.match(docs, /reconcile-only run whose probe decides `refresh` first disables the open candidate's auto-merge/);
  assert.match(docs, /Reconciliation-only dispatches a preparation restart only for that stale-candidate refresh/);
});

test("request pushes the exact archive before deletion and stops when preservation fails", () => {
  const root = mkdtempSync(join(tmpdir(), "release-archive-request-"));
  const branch = "release/2026.11.06", ref = `refs/heads/${branch}`;
  const old = "a".repeat(40), base = "b".repeat(40), replacement = "c".repeat(40);
  const archive = `refs/heads/archive/${branch}/${old}`;
  try {
    const scripts = {
      git: `#!/bin/bash
case "$1" in
  fetch) exit 0 ;;
  rev-parse) if [[ "$2" == HEAD ]]; then echo '${replacement}'; else echo '${base}'; fi ;;
  ls-remote) printf '%s\\t%s\\n' '${old}' '${ref}' ;;
  push)
    printf '%s\\n' "$*" >> "$ARCHIVE_TRACE"
    if [[ "$4" == '${old}:${archive}' ]]; then exit "$PRESERVE_STATUS"; fi
    ;;
  *) exit 99 ;;
esac
`,
      node: `#!/bin/bash
case "$2" in
  retired-branch) echo 'archive ${archive}' ;;
  confirm-archived-branch) echo confirmed >> "$ARCHIVE_TRACE"; exit "$CONFIRM_STATUS" ;;
  record-request) exit 0 ;;
  *) exit 99 ;;
esac
`,
      gh: "#!/bin/sh\necho https://example.invalid/pull/42\n",
    };
    for (const [command, code] of Object.entries(scripts)) writeFileSync(join(root, command), code, { mode: 0o755 });
    const trace = join(root, "trace");
    const preserve = `push --force-with-lease=${archive}: origin ${old}:${archive}`;
    const remove = `push --force-with-lease=${ref}:${old} origin :${ref}`;
    const replace = `push --force-with-lease=${ref}: origin HEAD:${ref}`;
    for (const scenario of [
      { preserveStatus: 0, confirmStatus: 0, status: 0, trace: [preserve, "confirmed", remove, replace] },
      { preserveStatus: 9, confirmStatus: 0, status: 9, trace: [preserve] },
      { preserveStatus: 0, confirmStatus: 8, status: 8, trace: [preserve, "confirmed"] },
    ]) {
      writeFileSync(trace, "");
      const result = runBashFixture(step("Merge release metadata through protected PR").run, { encoding: "utf8", env: {
        ...process.env, PATH: `${root}:${process.env.PATH}`, RELEASE_BASE_SHA: base, RELEASE_BRANCH: branch, RELEASE_PR_NUMBER: "",
        CONTINUATION_SCRIPT: "continuation.ts", RELEASE_TAG: "v2026.11.06", REPO_NAME: "package", GITHUB_REPOSITORY: "example/package",
        GITHUB_OUTPUT: join(root, "output"), ARCHIVE_TRACE: trace, PRESERVE_STATUS: String(scenario.preserveStatus), CONFIRM_STATUS: String(scenario.confirmStatus),
      } });
      assert.equal(result.status, scenario.status, result.stdout + result.stderr);
      assert.deepEqual(readFileSync(trace, "utf8").trim().split("\n"), scenario.trace);
    }
  } finally { rmSync(root, scratchRemovalOptions); }
});

test("prepare treats equivalent remote tags outside main as occupied without making them the baseline", () => {
  const root = mkdtempSync(join(tmpdir(), "release-tag-inventory-"));
  const remote = join(root, "remote");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", env: gitFixtureEnv(process.env) }).trim();
  try {
    git("init", "--quiet", "--initial-branch=main");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "main");
    git("tag", "v2026.11.05");
    git("init", "--quiet", "--bare", remote);
    git("remote", "add", "origin", remote);
    git("switch", "--quiet", "-c", "other");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "outside main");
    const offMain = git("rev-parse", "HEAD");
    git("switch", "--quiet", "main");
    writeFileSync(join(root, "source.txt"), "new release content");
    git("add", "source.txt");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "main advances");
    git("push", "--quiet", "origin", "main", "refs/tags/v2026.11.05");
    const bin = join(root, "bin"); mkdirSync(bin);
    writeFileSync(join(bin, "gh"), '#!/bin/sh\nif [ "$1" = pr ]; then echo "[]"; fi\n', { mode: 0o755 });
    writeFileSync(join(bin, "npm"), '#!/bin/sh\necho \'"2026.11.6"\'\n', { mode: 0o755 });
    writeFileSync(join(bin, "date"), '#!/bin/sh\nif [ "$1" = -u ]; then echo 2026-11-07T01:02:03Z; else echo 2026.11.07; fi\n', { mode: 0o755 });
    const plan = step("Decide release").run;
    for (const tag of [null, "v2026.11.06", "v2026.11.6", "2026.11.06", "2026.11.6"]) {
      if (tag) git("push", "--quiet", "origin", `${offMain}:refs/tags/${tag}`);
      const out = join(root, "output"); writeFileSync(out, "");
      const result = runBashFixture(plan + '\nprintf "%s\\n" "$latest_tag"', { cwd: root, encoding: "utf8", env: {
        ...process.env, PATH: `${bin}:${process.env.PATH}`, PM_OPS_MODULE: fileURLToPath(new URL("../dist/daily-release.js", import.meta.url)),
        RUNNER_TEMP: root, RELEASE_TIMEZONE: "UTC", NPM_PROJECT_PATH: root, NPM_PUBLISH: "false",
        GITHUB_REPOSITORY: "example/package", GITHUB_OUTPUT: out, IS_RUST: "false", VERSION_POLICY: "package",
      } });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), "v2026.11.05");
      assert.match(readFileSync(out, "utf8"), tag ? /^should_release=false$/m : /^should_release=true$/m, tag ?? "absent");
      if (tag) git("push", "--quiet", "origin", `:refs/tags/${tag}`);
    }
  } finally { rmSync(root, scratchRemovalOptions); }
});

test("all tool bootstraps use trusted source, and publication replays the recorded workflow SHA", () => {
  for (const name of ["prepare", "release", "recover"]) {
    const job = workflow.jobs[name], locate = job.steps.findIndex(s => s.name === "Locate trusted continuation tools"), install = job.steps.findIndex(s => s.name === "Install pinned release tools");
    assert.ok(locate >= 0 && install > locate, name);
    assert.equal(job.steps[install].run?.trim(), 'node "$CONTINUATION_SCRIPT" tools');
  }
  assert.equal(workflow.jobs.request.steps.some(s => s.name === "Install pinned release tools"), false);
  const bun = workflow.jobs.verify_bun.steps;
  const checkout = bun.find(s => s.name === "Checkout trusted Bun verifier") as Step & { with: Record<string, unknown> };
  assert.deepEqual(checkout.with, {
    repository: "unbraind/pm-ops", ref: "${{ job.workflow_sha }}",
    path: ".pm-ops-release-tools", "persist-credentials": false,
  });
  const installVerifier = step("Install trusted Bun verifier dependencies");
  assert.ok(bun.indexOf(installVerifier) > bun.indexOf(checkout));
  assert.match(installVerifier.run, /npm ci --include=dev --ignore-scripts/);
  assert.match(installVerifier.run, /BUN_VERIFIER=%s\/scripts\/verify-bun-install\.ts/);
  assert.ok(bun.indexOf(installVerifier) < bun.indexOf(step("Verify installed package with Bun")));
  const recorded = workflow.jobs.release.steps.find(s => s.name === "Checkout recorded release tools") as Step & { with: Record<string, string> };
  assert.equal(recorded.with.repository, "unbraind/pm-ops");
  assert.equal(recorded.with.ref, "${{ needs.reconcile.outputs.tools_sha }}");
  assert.equal(workflow.jobs.prepare.steps.find(s => s.run?.includes('node "$CONTINUATION_SCRIPT" manifest'))!.env?.WORKFLOW_TOOLS_SHA, "${{ job.workflow_sha }}");
  assert.match(step("Publish npm package").run, /node "\$PROVENANCE_SCRIPT"/);
  assert.match(step("Repair missing GitHub Release").run, /node "\$PROVENANCE_SCRIPT"/);
  assert.doesNotMatch(source, /npm install .*pm-ops@/);
});

test("every continuation job enforces its runtime floor before executing TypeScript", () => {
  for (const job of Object.values(workflow.jobs)) {
    const locate = job.steps?.findIndex(s => s.name === "Locate trusted continuation tools") ?? -1;
    if (locate < 0) continue;
    const guard = job.steps.findIndex(s => s.name === "Enforce continuation runtime floor");
    const first = job.steps.findIndex(s => s.run?.includes('node "$CONTINUATION_SCRIPT"'));
    assert.ok(guard > locate && guard < first);
    assert.match(job.steps[guard].run!, /dist\/continuation-runtime.js/);
  }
});

test("private runtime CI installs and executes its own lockfile after root-installation gates", () => {
  const steps = ci.jobs.test.steps, index = steps.findIndex(s => s.name === "Verify private provenance runtime");
  assert.ok(index > steps.findIndex(s => s.name === "Quick npm release gate"));
  assert.match(steps[index].run!, /npm ci --prefix \.github\/release-runtime .*--ignore-scripts --engine-strict/);
  assert.match(steps[index].run!, /node --test --test-concurrency=2 test\/release-provenance.test.ts/);
});

test("rollback guidance preserves reconciliation and documents explicit operator retirement", () => {
  const docs = readFileSync(new URL("../docs/release-migration.md", import.meta.url), "utf8");
  assert.match(docs, /release-enabled: true/); assert.match(docs, /reconcile-only: true/);
  assert.match(docs, /release-enabled: false.*disables reconciliation/);
  assert.match(docs, /retire-unpublished: true/);
});

test("every installing reusable job pins npm while reconciliation stays installation-free", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { packageManager: string };
  const runtime = JSON.parse(readFileSync(new URL("../.github/release-runtime/package.json", import.meta.url), "utf8")) as { packageManager: string };
  assert.equal(pkg.packageManager, "npm@11.21.0");
  assert.equal(runtime.packageManager, pkg.packageManager);
  for (const [name, job] of Object.entries(executableJobs)) {
    if (!job.steps) continue;
    const node = job.steps.findIndex(s => s.uses?.startsWith("actions/setup-node@"));
    const setup = job.steps.findIndex(s => s.name === "Use an npm that supports trusted publishing");
    const selected = job.steps[node] as Step & { with: Record<string, unknown> };
    assert.equal(selected.with["node-version"], "${{ inputs.node-version }}");
    assert.equal(selected.with["package-manager-cache"], false);
    if (installFreeJobs.includes(name)) {
      assert.equal(setup, -1);
      for (const current of job.steps) assertNoNpmInstalls(current.run ?? "");
      continue;
    }
    if (name === "verify_bun") {
      const mirror = job.steps.findIndex(s => s.id === "verify_bun");
      const verify = job.steps.findIndex(s => s.id === "verify_installed");
      const hook = job.steps.findIndex(s => s.name === "Run optional caller bunx acceptance");
      assert.ok(setup > mirror && verify > setup && hook > verify);
      assert.equal(job.steps[setup].if, undefined);
      assert.equal(job.steps[hook].if, "inputs.bunx-script != '' && steps.verify_installed.outcome == 'success'");
      assertNoNpmInstalls(job.steps[mirror].run!);
    } else {
      assert.equal(setup, node + 1, `${name}: upgrade immediately after selecting the caller's Node`);
      assert.equal(job.steps[setup].if, undefined);
    }
    assertPinnedNpmBootstrap(job.steps[setup].run!);
    assert.match(job.steps[setup].run!, /npm install --prefix "\$RUNNER_TEMP\/npm-11\.21\.0" npm@11\.21\.0 --ignore-scripts --no-audit --no-fund/);
    assert.match(job.steps[setup].run!, /echo "\$RUNNER_TEMP\/npm-11\.21\.0\/node_modules\/.bin" >> "\$GITHUB_PATH"/);
    assert.match(job.steps[setup].run!, /\[\[ "\$active" == "11\.21\.0" \]\]/);
  }
});

test("every reusable and CI npm setup refuses failed installs and wrong active versions", () => {
  const root = mkdtempSync(join(tmpdir(), "release-npm-pin-"));
  try {
    const installCommands = ["npm ci", "npm install -g another-package", "npm -g i another-package", "npm add another-package", "npm it another-package", "npm install-test another-package", "npm installt another-package", "npm clean-install", "npm cit", "npm sit", "npm ic", "npm install-ci-test", "npm clean-install-test", "npm in another-package", "npm ins another-package", "npm inst another-package", "npm insta another-package", "npm instal another-package", "npm isnt another-package", "npm isnta another-package", "npm isntal another-package", "npm isntall another-package", "npm install-clean", "npm isntall-clean", "npm installTest another-package", "npm installCiTest another-package", "npm --install-strategy nested ci", "npm --cpu x64 ci", "npm --audit-level high install another-package", "npm --location global ci", "npm -L user ci", "npm exec --package another-package", "npm x --package another-package", "npm exec -p another-package", "npm exec --yes --package another-package"];
    const scenarios = installCommands.flatMap(command => [command, `if ${command}; then true; fi`, `for attempt in 1; do ${command}; done`, `NPM_CONFIG_CACHE=cache ${command}`, `env NPM_CONFIG_CACHE=cache ${command}`, `command ${command}`, command.replace(/^npm /, "npm.cmd ")]);
    for (const name of installFreeJobs) for (const current of workflow.jobs[name].steps) for (const install of scenarios) {
      assert.throws(() => assertNoNpmInstalls((current.run ?? "") + "\n" + install), /must not install/);
    }
    writeFileSync(join(root, "npm"), '#!/bin/sh\ncase "$1" in\ninstall) exit "$INSTALL_STATUS" ;;\n--version) echo "$ACTIVE_NPM" ;;\nesac\n', { mode: 0o755 });
    for (const [file, jobs] of [["reusable", executableJobs], ["CI", ci.jobs]] as const) for (const [name, job] of Object.entries(jobs)) {
      if (!job.steps || name === "coverage_fixture_prepare") continue;
      const setupName = file === "reusable" ? "Use an npm that supports trusted publishing" : "Install npm 11.21.0";
      const setups = job.steps.filter((s: Step) => s.name === setupName);
      assert.equal(setups.length, file === "reusable" && installFreeJobs.includes(name) ? 0 : 1, `${file}/${name}`);
      for (const setup of setups) {
        assertPinnedNpmBootstrap(setup.run!);
        for (const extra of scenarios.flatMap(command => ["\n", "; ", " && "].map(separator => separator + command))) {
          assert.throws(() => assertPinnedNpmBootstrap(setup.run! + extra), /only the pinned npm/);
        }
        for (const [active, status, success] of [["11.21.0", "0", true], ["10.9.3", "0", false], ["11.22.0", "0", false], ["11.21.0", "7", false]] as const) {
          const result = runBashFixture(setup.run!, { encoding: "utf8", env: {
            PATH: `${root}:${process.env.PATH}`, ACTIVE_NPM: active, INSTALL_STATUS: status,
            RUNNER_TEMP: root, GITHUB_PATH: join(root, "github-path"),
          } });
          assert.equal(result.status === 0, success, `${file}/${name}/${active}/${status}: ${result.stderr}`);
        }
      }
    }
  } finally { rmSync(root, scratchRemovalOptions); }
});

test("failure reporting attempts its script after bootstrap or dependency installation fails", () => {
  const setup = workflow.jobs.alert.steps.find(s => s.id === "npm_setup")!;
  const report = step("Report release failure");
  assert.equal(setup["continue-on-error"], true);
  const verify = workflow.jobs.alert.steps.find(s => s.name === "Verify job-local npm version")!;
  assert.equal(verify.if, "${{ steps.npm_setup.outcome == 'success' }}");
  assert.equal(report.if, "${{ !cancelled() }}");
  assert.equal(report.env?.NPM_READY, "${{ steps.npm_setup.outcome == 'success' }}");
  const root = mkdtempSync(join(tmpdir(), "release-alert-failure-"));
  try {
    writeFileSync(join(root, "npm"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$GITHUB_WORKSPACE/calls"\ncase "$1" in ci) exit "$INSTALL_STATUS" ;; run) touch "$GITHUB_WORKSPACE/alert-ran" ;; esac\n', { mode: 0o755 });
    for (const ready of ["true", "false"]) for (const status of ["0", "7"]) {
      writeFileSync(join(root, "calls"), ""); rmSync(join(root, "alert-ran"), { force: true });
      const result = runBashFixture(report.run, { encoding: "utf8", env: { PATH: `${root}:${process.env.PATH}`,
        GITHUB_WORKSPACE: root, NPM_PROJECT_DIR: ".", NPM_READY: ready, INSTALL_STATUS: status, ALERT_SCRIPT: "release:alert" } });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(existsSync(join(root, "alert-ran")), true);
      assert.equal(readFileSync(join(root, "calls"), "utf8"), (ready === "true" ? "ci --ignore-scripts\n" : "") + "run release:alert\n");
    }
  } finally { rmSync(root, scratchRemovalOptions); }
});

test("failure alerts fall back without dependencies and deduplicate the run issue", () => {
  const root = mkdtempSync(join(tmpdir(), "release-alert-fallback-"));
  try {
    writeFileSync(join(root, "missing-dependency.mjs"), 'import "uninstalled-alert-dependency";\n');
    writeFileSync(join(root, "npm"), `#!/bin/sh
printf '%s\\n' "$*" >> "$GITHUB_WORKSPACE/npm-calls"
case "$1" in
ci) exit "$INSTALL_STATUS" ;;
run) exec '${process.execPath}' "$GITHUB_WORKSPACE/missing-dependency.mjs" ;;
esac
`, { mode: 0o755 });
    writeFileSync(join(root, "gh"), `#!/bin/sh
printf '%s\\n' "$*" >> "$GITHUB_WORKSPACE/gh-calls"
case "$2" in
list) if [ "$LIST_STATUS" != 0 ]; then exit "$LIST_STATUS"; fi; printf '%s\\n' "$EXISTING_ISSUES" ;;
create) for argument in "$@"; do last="$argument"; done
  cp "$last" "$GITHUB_WORKSPACE/issue-body"
  printf '%s' "$last" > "$GITHUB_WORKSPACE/body-path"
  exit "$CREATE_STATUS" ;;
esac
`, { mode: 0o755 });
    for (const [ready, installStatus, existing, listStatus, createStatus, success, created] of [
      ["false", "7", "[]", "0", "0", true, true], ["true", "7", "[]", "0", "0", true, true],
      ["true", "0", "[]", "0", "0", true, true],
      ["false", "7", '[{"number":9}]', "0", "0", true, false],
      ["false", "7", "[]", "7", "0", false, false], ["false", "7", "[]", "0", "7", false, true],
    ] as const) {
      writeFileSync(join(root, "gh-calls"), ""); writeFileSync(join(root, "npm-calls"), "");
      for (const file of ["issue-body", "body-path"]) rmSync(join(root, file), { force: true });
      const result = runBashFixture(step("Report release failure").run, { encoding: "utf8", env: {
        PATH: `${root}:${process.env.PATH}`, GITHUB_WORKSPACE: root, NPM_PROJECT_DIR: ".", NPM_READY: ready,
        ALERT_SCRIPT: "release:alert", GITHUB_REPOSITORY: "example/package", GITHUB_RUN_ID: "123",
        GITHUB_SERVER_URL: "https://github.com", EXISTING_ISSUES: existing, LIST_STATUS: listStatus, CREATE_STATUS: createStatus,
        INSTALL_STATUS: installStatus,
      } });
      assert.equal(result.status === 0, success, result.stderr);
      const calls = readFileSync(join(root, "gh-calls"), "utf8");
      assert.match(calls, /issue list/);
      assert.match(calls, /--search in:title,body 123/, "deduplicate on the workflow run identity, not the fallback title");
      assert.equal(calls.includes("issue create"), created);
      const npmCalls = readFileSync(join(root, "npm-calls"), "utf8");
      assert.equal(npmCalls, (ready === "true" ? "ci --ignore-scripts\n" : "") + "run release:alert\n");
      if (created) {
        assert.match(readFileSync(join(root, "issue-body"), "utf8"), /https:\/\/github.com\/example\/package\/actions\/runs\/123/);
        assert.equal(existsSync(readFileSync(join(root, "body-path"), "utf8")), false, "clean fallback body on success and failure");
      }
    }
  } finally { rmSync(root, scratchRemovalOptions); }
});

/** Substitute local artifacts for exact registry requests and execute the real Bun and PM checks. */
function bunReleaseFixture(t: TestContext, manifest: object, files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "release-bun-before-npm-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const artifact = join(root, "artifact");
  mkdirSync(artifact);
  const cli = fileURLToPath(new URL("../node_modules/@unbrained/pm-cli", import.meta.url));
  const env = {
    PATH: process.env.PATH, HOME: root, USERPROFILE: root, SystemRoot: process.env.SystemRoot,
    NODE_OPTIONS: process.env.NODE_OPTIONS, NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
    GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1", NPM_CONFIG_USERCONFIG: devNull,
    PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1",
    GITHUB_ACTIONS: "true", GITHUB_WORKSPACE: root, RUNNER_TEMP: root, GITHUB_ENV: join(root, "github-env"),
    PKG_NAME: "example-package", NPM_VERSION: "2026.11.7",
    CLI_VERSION: (JSON.parse(readFileSync(join(cli, "package.json"), "utf8")) as { version: string }).version,
    FIXTURE_CLI: cli, FIXTURE_ARCHIVE: join(artifact, "artifact.tgz"),
    BUN_INSTALL_CACHE_DIR: join(root, "pack-cache"),
  };
  writeFileSync(join(artifact, "package.json"), JSON.stringify({ name: env.PKG_NAME, version: env.NPM_VERSION, type: "module", ...manifest }));
  for (const [file, contents] of Object.entries(files)) writeFileSync(join(artifact, file), contents);
  const packed = spawnSync("bun", ["pm", "pack", "--ignore-scripts", "--filename", "artifact.tgz"], {
    cwd: artifact, env, encoding: "utf8", timeout: 30_000,
  });
  assert.equal(packed.status, 0, packed.stderr);
  const bun = execFileSync("bash", ["-c", "command -v bun"], { env, encoding: "utf8" }).trim();
  writeFileSync(join(root, "bun"), `#!/bin/bash
set -euo pipefail
# The previous workflow used bun init, which installs unrelated starter dependencies.
if [[ "$1" == init ]]; then
  printf '{"private":true}\\n' > package.json
  exit 0
fi
if [[ "$1" == add ]]; then
  for coordinate in "$@"; do :; done
  case "$coordinate" in
    "$PKG_NAME@$NPM_VERSION") exec "$FIXTURE_BUN" add --ignore-scripts "$FIXTURE_ARCHIVE" ;;
    "@unbrained/pm-cli@$CLI_VERSION")
      mkdir -p node_modules/@unbrained
      ln -s "$FIXTURE_CLI" node_modules/@unbrained/pm-cli
      exit 0 ;;
    *) exit 99 ;;
  esac
fi
exec "$FIXTURE_BUN" "$@"
`, { mode: 0o755 });
  writeFileSync(join(root, "bunx"), '#!/bin/sh\nshift 3\nexec "$FIXTURE_BUN" --no-install "$FIXTURE_CLI/dist/cli.js" "$@"\n', { mode: 0o755 });
  writeFileSync(join(root, "npm"), '#!/bin/sh\nexit 7\n', { mode: 0o755 });
  const fixtureEnv = { ...env, PATH: `${root}:${env.PATH}`, FIXTURE_BUN: bun };
  const install = runBashFixture(step("Verify bun install of published package").run, {
    encoding: "utf8", env: fixtureEnv, timeout: 30_000,
  });
  assert.equal(install.status, 0, install.stdout + install.stderr);
  const exported = stepOutputs(readFileSync(env.GITHUB_ENV, "utf8"));
  const ops = fileURLToPath(new URL("..", import.meta.url));
  return {
    exported,
    /** Run the post-install step against the verifier at the fixture's tools checkout. */
    verify() {
      return runBashFixture(step("Verify installed package with Bun").run, {
        encoding: "utf8", env: { ...fixtureEnv, ...exported, BUN_VERIFIER: join(ops, "scripts", "verify-bun-install.ts") }, timeout: 120_000,
      });
    },
    /** Simulate the failure of the npm bootstrap after the registry check. */
    setupNpm() {
      const setup = workflow.jobs.verify_bun.steps.find(s => s.name === "Use an npm that supports trusted publishing")!;
      return runBashFixture(setup.run!, { encoding: "utf8", env: fixtureEnv, timeout: 30_000 });
    },
  };
}

test("Daily Release verifies a Bun library without PM extension activation", (t) => {
  const lib = bunReleaseFixture(t, { pm: { docs: ["README.md"] }, exports: "./index.js" }, {
    "index.js": 'console.log("library entry ran"); export const value = 42;',
  });
  const verified = lib.verify();
  assert.equal(verified.status, 0, verified.stdout + verified.stderr);
  assert.match(verified.stdout, /library entry ran/);
  assert.match(verified.stdout, /with a Bun library smoke check/);
  assert.ok(existsSync(lib.exported.BUN_INSTALL_CACHE_DIR));
  assert.equal(existsSync(lib.exported.PM_PATH), false);
  assert.equal(existsSync(lib.exported.PM_GLOBAL_PATH), false);
});

test("Daily Release requires real PM activation for a Bun extension", (t) => {
  const manifest = { pm: { extensions: ["."] }, exports: "./index.js" };
  const files = { "index.js": "export default { name: 'fixture-extension', activate() {} };" };
  const extension = bunReleaseFixture(t, manifest, {
    ...files, "manifest.json": JSON.stringify({
      name: "fixture-extension", version: "2026.11.7", entry: "./index.js", pm_min_version: "2026.11.24",
    }),
  });
  const verified = extension.verify();
  assert.equal(verified.status, 0, verified.stdout + verified.stderr);
  assert.match(verified.stdout, /with PM activation/);
  assert.ok(existsSync(join(extension.exported.PM_PATH, "extensions", "fixture-extension", "manifest.json")));

  const broken = bunReleaseFixture(t, manifest, files).verify();
  assert.equal(broken.status, 1, broken.stdout + broken.stderr);
  assert.match(broken.stdout + broken.stderr, /Unable to locate a pm extension manifest/i);
  assert.match(broken.stderr, /::error title=pm-activation::/);
  assert.doesNotMatch(broken.stdout + broken.stderr, /mirror problem/);
});

test("Daily Release labels a broken Bun library export as bun-library-smoke", (t) => {
  const broken = bunReleaseFixture(t, { pm: { docs: ["README.md"] }, exports: "./missing.js" }, {}).verify();
  assert.equal(broken.status, 1, broken.stdout + broken.stderr);
  assert.match(broken.stderr, /^bun-library-smoke:/m);
  assert.match(broken.stderr, /::error title=bun-library-smoke::/);
  assert.doesNotMatch(broken.stdout + broken.stderr, /mirror problem/);
});

test("Daily Release reports Bun registry exhaustion after every exact retry", (t) => {
  const root = mkdtempSync(join(tmpdir(), "release-bun-exhausted-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  writeFileSync(join(root, "bun"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$RUNNER_TEMP/bun-calls"\n[ "$1" = add ] && exit 1\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(root, "sleep"), '#!/bin/sh\nprintf "%s\\n" "$1" >> "$RUNNER_TEMP/sleeps"\n', { mode: 0o755 });
  const env = {
    PATH: `${root}:${process.env.PATH}`, HOME: root, RUNNER_TEMP: root, GITHUB_ENV: join(root, "github-env"),
    PKG_NAME: "example-package", NPM_VERSION: "2026.11.7",
  };
  const run = runBashFixture(step("Verify bun install of published package").run, { encoding: "utf8", env, timeout: 30_000 });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  const adds = readFileSync(join(root, "bun-calls"), "utf8").split("\n").filter(line => line.startsWith("add "));
  assert.deepEqual(adds, Array.from({ length: 21 }, () => "add --ignore-scripts --exact example-package@2026.11.7"));
  assert.equal(readFileSync(join(root, "sleeps"), "utf8"), "30\n".repeat(20));
  assert.match(run.stdout + run.stderr, /::error title=bun-install::bun could not resolve example-package@2026\.11\.7 after 21 attempts/);
  assert.equal(existsSync(env.GITHUB_ENV), false, "a failed registry check must not export a verification directory");
});

test("Bun mirror verification completes independently before npm setup", (t) => {
  const lib = bunReleaseFixture(t, { exports: "./index.js" }, { "index.js": "export const value = 42;" });
  assert.equal(lib.setupNpm().status, 7);
});

test("PR lock gate uses both committed locks and the exact script-disabled release install", () => {
  const job = ci.jobs["release-lock"];
  assert.deepEqual(job.strategy.matrix["node-version"], ["22.18.0", 26]);
  const command = "npm ci --omit=dev --ignore-scripts --legacy-peer-deps --no-audit --no-fund";
  const gate = job.steps.find(s => s.name === "Install committed locks exactly as release tools do")!;
  assert.equal(gate.if, "steps.changes.outputs.code == 'true'");
  assert.equal(gate.uses, "./.github/actions/release-gate");
  assert.equal(gate.with?.mode, "release-lock");
  assert.equal(gate.with.command, [
    "set -euo pipefail",
    "# Fresh directories ensure existing dependencies cannot hide a stale lock.",
    "for project in . .github/release-runtime; do",
    '  scratch="$(mktemp -d "$TMPDIR/release-lock.XXXXXX")"',
    '  cp "$project/package.json" "$project/package-lock.json" "$scratch/"',
    "  (",
    '    cd "$scratch"',
    `    ${command}`,
    "  )",
    "done",
    "",
  ].join("\n"));
  const helper = readFileSync(new URL("../scripts/release-runtime.ts", import.meta.url), "utf8");
  assert.equal(helper.split(JSON.stringify(command.split(" ").slice(1)).replaceAll(",", ", ")).length - 1, 2);
  for (const name of ["test", "windows-consumers", "release-lock"]) {
    const entry = ci.jobs[name];
    const setup = entry.steps.findIndex(s => s.name === "Install npm 11.21.0");
    assert.ok(setup >= 0);
    assert.match(entry.steps[setup].run!, /npm --version/);
    const firstInstall = entry.steps.findIndex(s => /npm ci/.test(s.run ?? s.with?.command ?? ""));
    assert.ok(firstInstall > setup);
  }
});


test("every private runtime Node floor has an independent strict engine gate", () => {
  const floor = JSON.parse(readFileSync(new URL("../.github/release-runtime/package.json", import.meta.url), "utf8")).engines.node.replace(/^>=/, "");
  const job = ci.jobs["release-lock"];
  assert.ok(job.strategy.matrix["node-version"].includes(floor));
  assert.equal(job.steps.filter((s: Step) => s.run?.includes("--engine-strict")).length, 3, "both committed locks and development dependencies need strict gates at the Node floor");
  const strict = job.steps.find((s: Step) => s.run?.includes("--engine-strict"));
  assert.ok(strict, "the floor needs a strict install in addition to the exact release command");
  assert.equal(strict.if, "${{ steps.changes.outputs.code == 'true' && matrix.node-version == '" + floor + "' }}");
  assert.equal(strict.run, "npm ci --prefix .github/release-runtime --omit=dev --ignore-scripts --legacy-peer-deps --engine-strict --no-audit --no-fund");
  assert.ok(job.steps.indexOf(strict) > job.steps.findIndex((s: Step) => s.name === "Install committed locks exactly as release tools do"));
  const root = job.steps.find((s: Step) => s.name === "Check root dependency engines at the Node floor")!;
  assert.equal(root.if, strict.if, "the root lock gets the same floor as the private runtime");
  assert.equal(root.run, "npm ci --omit=dev --ignore-scripts --legacy-peer-deps --engine-strict --no-audit --no-fund");
  assert.ok(job.steps.indexOf(root) > job.steps.indexOf(strict), "the root gate follows the private runtime gate");
});

test("private runtime floor gate rejects incompatible root and transitive engines before installation", () => {
  const strict = ci.jobs["release-lock"].steps.find((s: Step) => s.run?.includes("--engine-strict"));
  assert.ok(strict, "a strict floor gate must exist before exercising its engine policy");
  const root = mkdtempSync(join(tmpdir(), "release-engine-policy-"));
  try {
    for (const target of ["", "node_modules/sigstore"]) {
      const cwd = join(root, target === "" ? "root-engine" : "dependency-engine");
      const runtime = join(cwd, ".github/release-runtime");
      mkdirSync(runtime, { recursive: true });
      const manifest = JSON.parse(readFileSync(new URL("../.github/release-runtime/package.json", import.meta.url), "utf8"));
      const lock = JSON.parse(readFileSync(new URL("../.github/release-runtime/package-lock.json", import.meta.url), "utf8"));
      assert.ok(lock.packages[target].engines.node, "the adversary must change an existing engine declaration");
      lock.packages[target].engines.node = ">=999.0.0";
      if (target === "") manifest.engines.node = ">=999.0.0";
      writeFileSync(join(runtime, "package.json"), JSON.stringify(manifest));
      writeFileSync(join(runtime, "package-lock.json"), JSON.stringify(lock));
      const result = runBashFixture(strict.run!, { cwd, encoding: "utf8", timeout: 30_000, env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
        NPM_CONFIG_USERCONFIG: process.platform === "win32" ? "NUL" : "/dev/null", NPM_CONFIG_CACHE: join(cwd, "cache"),
      } });
      assert.notEqual(result.status, 0, target);
      assert.match(result.stderr, /EBADENGINE/, target);
      assert.equal(existsSync(join(runtime, "node_modules")), false, "engine refusal precedes dependency writes");
    }
  } finally { rmSync(root, scratchRemovalOptions); }
});

test("root engine floor gate refuses an incompatible root manifest before installation", () => {
  const rootStep = ci.jobs["release-lock"].steps.find((s: Step) => s.name === "Check root dependency engines at the Node floor")!;
  const root = mkdtempSync(join(tmpdir(), "release-root-engine-"));
  try {
    const project = join(root, "root-engine"); mkdirSync(project);
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
    // The adversary changes an existing engine declaration, here the committed root floor.
    assert.equal(manifest.engines.node, ">=22.18.0");
    manifest.engines.node = ">=999.0.0";
    lock.packages[""].engines.node = ">=999.0.0";
    writeFileSync(join(project, "package.json"), JSON.stringify(manifest));
    writeFileSync(join(project, "package-lock.json"), JSON.stringify(lock));
    const result = runBashFixture(rootStep.run!, { cwd: project, encoding: "utf8", timeout: 60_000, env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      NPM_CONFIG_USERCONFIG: process.platform === "win32" ? "NUL" : "/dev/null", NPM_CONFIG_CACHE: join(root, "cache"),
    } });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /EBADENGINE/);
    assert.equal(existsSync(join(project, "node_modules")), false, "engine refusal precedes dependency writes");
  } finally { rmSync(root, scratchRemovalOptions); }
});

test("publication provenance expectation comes from the executing job independently of preparation outputs", () => {
  assert.equal(step("Publish npm package").env?.PROVENANCE_SIGNER_WORKFLOW, "${{ steps.continue.outputs.signer_workflow }}");
  for (const name of ["reconcile", "release"]) {
    const job = workflow.jobs[name];
    const binding = job.steps.find(current => current.name === "Locate trusted continuation tools")!;
    assert.equal(binding.env?.PUBLISHING_WORKFLOW_REF, "${{ job.workflow_ref }}");
    assert.match(binding.run!, /printf 'PUBLISHING_WORKFLOW_REF=%s\\nPROVENANCE_SIGNER_WORKFLOW=%s\\n' "\$PUBLISHING_WORKFLOW_REF" "\$PUBLISHING_WORKFLOW_REF" >> "\$GITHUB_ENV"/);
    // job context is available in step env, not in job-level env.
    assert.doesNotMatch(JSON.stringify(job.env), /job\.workflow_ref|signer_workflow/);
  }
});

test("decision checks the expected commit day even when the configured release calendar is a day ahead", () => {
  const root = mkdtempSync(join(tmpdir(), "release-heading-decision-"));
  try {
    const module = join(root, "decision.cjs"), output = join(root, "output");
    writeFileSync(join(root, "prs.json"), "[]");
    writeFileSync(join(root, "tags"), "");
    const plan = step("Decide release").run;
    const decision = plan.slice(plan.indexOf('node --input-type=module - "$release_prs_file"'));
    for (const [version, heading, release, pass] of [
      ["2026.10.23", undefined, true, false], ["2026.10.23", "", true, false],
      ["2026.10.23", "2026-10-25", true, false], ["2026.10.23", "2026-10-24", true, true],
      ["2026.10.24", undefined, true, true], ["2026.10.25", "2026-10-24", true, true],
      ["2026.10.23", undefined, false, true],
    ] as const) {
      writeFileSync(module, "exports.decideDailyRelease = facts => { if (facts.expectedCommitTimestamp !== '2026-10-24T23:30:00Z') throw Error('missing committer timestamp'); return "
        + JSON.stringify({ npm_version: version, heading_date: heading, should_release: release, superseded_pr_numbers: "" }) + "; };");
      writeFileSync(output, "");
      const result = runBashFixture('release_prs_file="$PR_FILE"\ntags_file="$TAG_FILE"\n' + decision, { cwd: root, encoding: "utf8", env: {
        ...process.env, PM_OPS_MODULE: module, PR_FILE: join(root, "prs.json"), TAG_FILE: join(root, "tags"), GITHUB_OUTPUT: output,
        RELEASE_TODAY: "2026.10.25", RELEASE_COMMIT_TIMESTAMP: "2026-10-24T23:30:00Z",
      } });
      assert.equal(result.status === 0, pass, result.stdout + result.stderr);
      if (!pass) {
        assert.match(result.stderr, /Release decision returned an incorrect heading_date/);
        assert.equal(readFileSync(output, "utf8"), "", "no partial decision may escape");
      }
    }
  } finally { rmSync(root, scratchRemovalOptions); }
});

test("continuation enforces the merge day before publish and still tags after midnight or during recovery", () => {
  const steps = workflow.jobs.release.steps;
  const preflight = workflow.jobs.check_resume_heading;
  const dispatchCheck = step("Check prepared heading day before dispatch");
  assert.deepEqual(workflow.jobs.resume_merged.needs, ["reconcile", "check_resume_heading"]);
  assert.equal(preflight.if, workflow.jobs.resume_merged.if);
  assert.deepEqual(preflight.permissions, { contents: "read" });
  assert.ok(preflight.steps.includes(dispatchCheck));
  assert.equal(dispatchCheck["continue-on-error"], undefined);
  assert.equal(dispatchCheck.if, "${{ !inputs.rust }}");
  assert.equal(dispatchCheck.env?.MERGED_SHA, "${{ needs.reconcile.outputs.merged_sha }}");
  assert.equal(dispatchCheck.env?.VERIFIED_TREE, "${{ needs.reconcile.outputs.tree }}");
  assert.equal(dispatchCheck.env?.RELEASE_NPM_SCRIPT_SHELL, "${{ inputs.npm-script-shell }}");
  assert.equal(dispatchCheck.env?.PREPARED_NPM_LIFECYCLE, "${{ format('{0}', fromJSON(needs.reconcile.outputs.receipt).candidate.npmLifecycle) }}");
  assert.equal(dispatchCheck.env?.PREPARED_NPM_LIFECYCLE_CONFIGURED, "${{ format('{0}', fromJSON(needs.reconcile.outputs.receipt).candidate.npmLifecycleConfigured) }}");
  assert.equal(dispatchCheck.env?.PREPARED_NPM_LIFECYCLE_EVIDENCE, "${{ format('{0}', fromJSON(needs.reconcile.outputs.receipt).candidate.npmLifecycleEvidence) }}");
  const check = step("Check prepared heading day before publication");
  assert.ok(steps.includes(check));
  assert.equal(check["continue-on-error"], undefined);
  assert.ok(steps.indexOf(check) < steps.indexOf(step("Publish npm package")));
  assert.ok(steps.indexOf(check) < steps.indexOf(step("Push release tag")));
  assert.equal(check.if, "steps.continue.outputs.action == 'publish' && !inputs.rust");
  assert.equal(check.run, 'node "$CONTINUATION_SCRIPT" heading-date');
  const tagStep = step("Push release tag");
  const tag = tagStep.run;
  for (const [action, mergeDay, pinDay, allowed, movesHead] of [
    ["publish", "2026-10-24", "2026-10-24", true, false],
    ["publish", "2026-10-24", "2026-10-24", true, true],
    ["recover", "2026-10-25", "2026-10-24", true, false],
    ["publish", "2026-10-25", "2026-10-24", false, false],
    ["publish", "2026-10-23", null, true, false],
    ["publish", "2026-10-24", null, false, false],
  ] as const) {
    const root = mkdtempSync(join(tmpdir(), "release-heading-tag-"));
    try {
      const remote = join(root, "origin.git"), project = join(root, "resume-project");
      mkdirSync(project);
      const scripts = join(root, "resume-tools", "scripts");
      mkdirSync(scripts, { recursive: true });
      const entry = new URL("../scripts/release-continuation.ts", import.meta.url).href;
      writeFileSync(join(scripts, "release-continuation.ts"), `import { runReleaseContinuation } from ${JSON.stringify(entry)}; await runReleaseContinuation(process.argv[2]);`);
      execFileSync("git", ["init", "--quiet", "--bare", remote], { cwd: root, env: gitFixtureEnv() });
      execFileSync("git", ["init", "--quiet", project], { cwd: root, env: gitFixtureEnv() });
      const globalConfig = join(root, "host-gitconfig");
      writeFileSync(globalConfig, "[push]\ngpgSign = true\n[tag]\ngpgSign = true\n");
      const env = {
        ...gitFixtureEnv(), GIT_CONFIG_GLOBAL: globalConfig, IS_RUST: "false", RELEASE_TAG: "v2026.10.23-2",
        CONTINUATION_SCRIPT: fileURLToPath(new URL("../scripts/release-continuation.ts", import.meta.url)), NPM_PROJECT_PATH: project,
        CHANGELOG_SCRIPT: "changelog", CHANGELOG_CHECK_SCRIPT: "changelog", NOTES_SCRIPT: "changelog", RELEASE_TIMEZONE: "Europe/Vienna",
        GIT_AUTHOR_DATE: "2026-10-22T12:00:00Z", GIT_COMMITTER_DATE: `${mergeDay}T00:30:00+02:00`,
      };
      const git = (...args: string[]) => execFileSync("git", args, { cwd: project, env, encoding: "utf8" }).trim();
      git("config", "--local", "tag.gpgSign", "false");
      git("config", "--local", "push.gpgSign", "false");
      const dateOption = pinDay ? `"--date-fallback" '${pinDay}'` : "--date-from-version";
      writeFileSync(join(project, "package.json"), JSON.stringify({
        version: "2026.10.23-2", scripts: { changelog: `pm-changelog --release-version-from-package ${dateOption}` },
      }));
      git("add", "package.json");
      git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "--quiet", "-m", "Verified merge");
      const verified = git("rev-parse", "HEAD");
      git("remote", "add", "origin", remote);
      git("push", "--quiet", "origin", "HEAD:refs/heads/main");
      // A normal publication must pass the check. Recovery bypasses it because
      // npm already accepted the artifact. The wall clock is after both days.
      assert.ok(Date.now() > Date.parse(`${mergeDay}T23:59:59+02:00`));
      if (action === "publish") {
        const predispatch = runBashFixture(dispatchCheck.run, { cwd: root, encoding: "utf8", env: {
          ...env, GITHUB_WORKSPACE: realpathSync(root), NPM_PROJECT_DIR: ".", MERGED_SHA: verified, VERIFIED_TREE: git("rev-parse", "HEAD^{tree}"),
        } });
        assert.equal(predispatch.status === 0, allowed, predispatch.stdout + predispatch.stderr);
        assert.equal(git("ls-remote", "--tags", "origin"), "");
        if (!allowed) assert.match(predispatch.stderr, /Refusing to publish.*retire-unpublished/);
        const before = runBashFixture(check.run, { cwd: project, encoding: "utf8", env });
        assert.equal(before.status === 0, allowed, before.stdout + before.stderr);
        if (!allowed) {
          const preparedDay = pinDay ?? "2026-10-23";
          assert.ok(before.stderr.includes(`Prepared release heading day ${preparedDay} differs from verified merge commit day ${mergeDay}. Refusing to publish. Manually dispatch the workflow with retire-unpublished`),
            before.stderr);
          assert.equal(git("ls-remote", "--tags", "origin"), "");
          continue;
        }
      }
      if (movesHead) {
        // An extra publisher may move to a different commit with the same tree and date.
        git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "--allow-empty", "-qm", "Moved by publish hook");
        assert.notEqual(git("rev-parse", "HEAD"), verified);
        assert.equal(git("rev-parse", "HEAD^{tree}"), git("rev-parse", verified + "^{tree}"));
      }
      const result = runBashFixture(tag, { cwd: project, encoding: "utf8", env: { ...env, MERGED_SHA: verified } });
      if (movesHead) {
        assert.equal(result.status, 1, result.stdout + result.stderr);
        assert.match(result.stdout, /HEAD.*verified merge commit/);
        assert.equal(git("tag", "--list"), "");
        assert.equal(git("ls-remote", "--tags", "origin"), "");
        continue;
      }
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(git("rev-list", "-n", "1", env.RELEASE_TAG), verified);
      assert.match(git("ls-remote", "--tags", "origin"), new RegExp(`^${verified}\\s+refs/tags/${env.RELEASE_TAG}$`));
      if (action === "recover") assert.match(result.stdout, /::warning::Could not verify the published release heading.*preceding diagnostic.*Continuing to tag/);
    } finally { rmSync(root, scratchRemovalOptions); }
  }
  assert.equal(tagStep.env?.MERGED_SHA, "${{ needs.reconcile.outputs.merged_sha }}");
});

test("heading checks receive the npm lifecycle evidence recorded for the verified candidate", () => {
  const generation = step("Generate changelog and release notes");
  const manifest = step("Record immutable release candidate");
  const policy = step("Prepare npm changelog hooks");
  assert.equal(workflow.jobs.prepare.steps.indexOf(policy) + 1, workflow.jobs.prepare.steps.indexOf(generation));
  assert.doesNotMatch(policy.run, /npm run/);
  const checks = workflow.jobs.release.steps.filter(entry => entry.run?.includes('"$CONTINUATION_SCRIPT" heading-date'));
  assert.equal(checks.length, 2);
  const shellInput = "${{ inputs.npm-script-shell }}";
  assert.equal(workflow.on.workflow_call.inputs["npm-script-shell"].default, "");
  for (const job of [workflow.jobs.prepare, workflow.jobs.release]) assert.equal(job.env.npm_config_script_shell, shellInput);
  for (const entry of [policy, ...checks]) assert.equal(entry.env?.RELEASE_NPM_SCRIPT_SHELL, shellInput);
  assert.ok(workflow.jobs.request.needs.includes("prepare"));
  for (const [name, prepared, candidate] of [
    ["PREPARED_NPM_LIFECYCLE", "npm_lifecycle", "npmLifecycle"],
    ["PREPARED_NPM_LIFECYCLE_CONFIGURED", "npm_lifecycle_configured", "npmLifecycleConfigured"],
    ["PREPARED_NPM_LIFECYCLE_EVIDENCE", "npm_lifecycle_evidence", "npmLifecycleEvidence"],
  ]) {
    assert.equal(generation.env?.[name], "${{ steps." + policy.id + ".outputs." + prepared + " }}");
    assert.equal(manifest.env?.[name], "${{ steps." + policy.id + ".outputs." + prepared + " }}");
    for (const entry of checks) assert.equal(entry.env?.[name], "${{ steps.continue.outputs." + candidate + " }}");
    assert.equal(step("Check prepared heading day before dispatch").env?.[name],
      "${{ format('{0}', fromJSON(needs.reconcile.outputs.receipt).candidate." + candidate + ") }}");
  }
});

test("Round GW env operands and shell assignments have different name syntax", () => {
  for (const assignment of ["'cache-mode=fixture'", "'1cache=fixture'", "'cache.mode=fixture'"]) {
    assert.throws(() => assertNoNpmInstalls("env " + assignment + " npm ci"), /must not install/);
    assertNoNpmInstalls("env " + assignment + " echo npm ci");
    assertNoNpmInstalls(assignment + " npm ci");
  }
});

test("Round GW scanner keeps the command after a parenthesized esac pattern", () => {
  const body = (command: string) => 'case "$MODE" in (esac) ' + command + ' ;; esac';
  assert.throws(() => assertNoNpmInstalls(body("npm ci")), /must not install/);
  assertNoNpmInstalls(body("echo npm ci"));
  assertNoNpmInstalls('case "$MODE" in esac\necho npm ci');
});

test("moved-main handoff runs only for an admitted merge and automatic merged retirement fails the run with a remedy", () => {
  const dispatch = workflow.jobs.resume_merged;
  assert.equal(dispatch.if, "inputs.release-enabled && github.ref == 'refs/heads/main' && needs.reconcile.outputs.action == 'resume'");
  assert.deepEqual(dispatch.permissions, { contents: "write", actions: "write", "pull-requests": "read" });
  assert.equal(dispatch.environment, undefined);
  const handoff = step("Dispatch publication at the protected merge");
  assert.equal(handoff.env?.CANDIDATE_RECEIPT, "${{ needs.reconcile.outputs.receipt }}");
  assert.equal(handoff.env?.RELEASE_PR_NUMBER, "${{ needs.reconcile.outputs.pr_number }}");
  assert.equal(handoff.env?.GH_TOKEN, "${{ github.token }}");
  assert.doesNotMatch(source, /secrets\.PM_OPS_PUBLICATION_LOCK_TOKEN/);
  assert.equal(handoff.run, "node scripts/release-continuation.ts resume-merged");
  assert.equal(handoff.env?.MERGED_SHA, "${{ needs.reconcile.outputs.merged_sha }}");
  const child = "(github.event_name == 'workflow_dispatch' && github.actor == 'github-actions[bot]' && !inputs.retire-unpublished && startsWith(github.ref, 'refs/tags/v'))";
  const publishGate = "inputs.release-enabled && (github.ref == 'refs/heads/main' || " + child + ")";
  const reportGate = "((inputs.release-enabled && github.ref == 'refs/heads/main') || " + child + ")";
  for (const job of ["release", "verify_bun"]) assert.ok(workflow.jobs[job].if.includes(publishGate), job);
  assert.equal(workflow.jobs.reconcile.if, reportGate);
  assert.equal(workflow.jobs.alert.if, "failure() && inputs.alert-script != '' && " + reportGate);
  assert.ok(workflow.jobs.alert.needs.includes("resume_merged"));
  const approval = step("Require caller approval for tag continuation");
  assert.equal(approval.if, "${{ !inputs.release-enabled }}");
  assert.equal(spawnSync("bash", ["-c", approval.run]).status, 1);
  for (const job of ["prepare", "request", "restart_prepare", "recover"]) assert.ok(!workflow.jobs[job].if.includes("refs/tags/"), job);
  for (const job of ["release", "reconcile"]) assert.equal(workflow.jobs[job].env.PUBLICATION_COMMIT, "${{ github.event.inputs.publication-commit }}");
  assert.equal(step("Publish npm package").env?.EXPECTED_TAG, "${{ needs.reconcile.outputs.tag }}");
  assert.equal(workflow.jobs.recover.env.EXPECTED_TAG, "${{ needs.prepare.outputs.recovery_tag }}");
  const rejected = spawnSync("bash", ["-c", step("Reconcile durable release intent").run], { encoding: "utf8",
    env: { PATH: process.env.PATH, CONTINUATION_SCRIPT: "missing-continuation-fixture.ts" } });
  assert.equal(rejected.status, 1); assert.match(rejected.stdout, /receipt, preparation artifact.*retry reconciliation on main/);
  assert.doesNotMatch(source, /Nothing (?:has been|was) bumped, committed or tagged/i);
  const failure = step("Report unpublished merged retirement");
  assert.equal(failure.if, `steps.probe.outputs.merged == 'true' && contains(fromJSON('["stranded","occupied"]'), steps.probe.outputs.action)`);
  assert.equal(failure.env?.RECEIPT_RETIRED, "${{ steps.probe.outputs.retired }}");
  for (const retired of ["true", "false", ""]) {
    const result = spawnSync("bash", ["-c", failure.run], { encoding: "utf8", env: { ...process.env, RECEIPT_RETIRED: retired } });
    assert.equal(result.status, 1);
    if (retired === "true") assert.match(result.stdout, /Inspect the PR receipt.*retirement reason.*daily preparation on main/);
    else {
      assert.match(result.stdout, /active receipt was retained.*retry from current main/);
      assert.doesNotMatch(result.stdout, /retirement reason|daily preparation/);
    }
  }
});

test("pinned recovery documents retirement, full preparation and publication from the replacement merge", () => {
  const section = readFileSync(new URL("../docs/release-migration.md", import.meta.url), "utf8")
    .split("## Recover an already stranded release on v2026.11.14")[1]?.split("\n## ")[0];
  assert.ok(section);
  for (const term of ["retire-unpublished: true", "any ambiguous attempt", "archives the receipt", "does not publish the retired artifact",
    "retire-unpublished: false", "last release tag", "full daily preparation", "still the tip of main", "provenance for the new merge"]) assert.ok(section.includes(term), term);
});
