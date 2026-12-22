/** Exercise the prepared coverage handoffs without a runner or remote repository. */
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { releaseConfigDigest } from "../release-continuation.ts";
import { npmLifecycleEvidence, projectNpmLifecyclePolicy } from "../scripts/project-npm-lifecycle.ts";
import { execFileSync } from "../subprocess.ts";
import { runBashFixture, stepOutputs } from "./bash-fixture.ts";
import { gitFixtureEnv } from "./git-fixture.ts";
import { scratchRemovalOptions } from "./support/scratch.ts";

type Step = { "working-directory"?: string; id?: string; name: string; uses?: string; run: string; with: Record<string, unknown>; env: Record<string, string>; if?: string };
type Job = { uses?: string; with: Record<string, unknown>; steps: Step[]; if: string; needs: string | string[]; permissions: Record<string, string>;
  strategy: { matrix: Record<string, unknown> }; outputs?: Record<string, string>; env: Record<string, string> };
const workflow = parse(readFileSync(".github/workflows/daily-release.yml", "utf8"));
const { prepare, request, release, coverage_shard: shard, coverage_report: report, restart_prepare: restart } = workflow.jobs as Record<string, Job>;
const coverageSource = readFileSync(".github/workflows/release-coverage.yml", "utf8");
const coverage = parse(coverageSource).jobs.coverage as Job;
const action = ".github/actions/prepare-coverage";
const prefix = "coverage-${{ github.run_id }}-${{ inputs.prepare-attempt }}-${{ inputs.tree }}-${{ matrix.lane }}-";

/** Locate exactly one named step in the parsed workflow or composite. */
function step(job: Pick<Job, "steps">, name: string): Step {
  const matches = job.steps.filter(entry => entry.name === name);
  assert.equal(matches.length, 1, name);
  return matches[0];
}

/** Parse the actual composite, including its executable shell. */
function setup(): Pick<Job, "steps"> {
  return parse(readFileSync(action + "/action.yml", "utf8")).runs;
}

test("the moving coverage composite has no nested action post phase", () => {
  const local = setup().steps;
  const restore = step({ steps: local }, "Restore prepared coverage tree");
  assert.ok(restore.run.includes('mv .pm-ops-release-tools "$tools"'));
  assert.equal(local.at(-1), restore);
  const localIndex = coverage.steps.indexOf(step(coverage, "Prepare coverage"));
  for (const [name, pin] of [["Setup Node.js", "actions/setup-node"], ["Setup Bun", "oven-sh/setup-bun"]]) {
    const runtime = step(coverage, name);
    assert.ok(coverage.steps.indexOf(runtime) < localIndex);
    assert.ok(runtime.uses?.startsWith(pin + "@"));
    assert.equal(runtime.if, undefined);
  }
  for (const entry of local) assert.equal(entry.uses, undefined, "Moving the local action directory requires shell-only steps");
});

test("hosted CI and Daily Release use the same coverage workflow and entry points", () => {
  const ci = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
  for (const [mode, production, fixture] of [
    ["collect", shard, ci.jobs.coverage_fixture_shard],
    ["report", report, ci.jobs.coverage_fixture_report],
  ] as const) {
    assert.equal(production.uses, "./.github/workflows/release-coverage.yml");
    assert.equal(fixture.uses, production.uses);
    assert.deepEqual(fixture.permissions, { contents: "read" });
    assert.equal(production.with.mode, mode);
    assert.equal(fixture.with.mode, mode);
    assert.equal(fixture.with["shard-count"], 2);
    assert.equal(fixture.with.indices, mode === "collect" ? "[0,1]" : "[0]");
    for (const input of ["artifact-id", "commit", "tree", "lifecycle", "prepare-attempt"]) {
      assert.equal(fixture.with[input], String(production.with[input]).replace("needs.prepare.", "needs.coverage_fixture_prepare."));
    }
  }
  const prepared = ci.jobs.coverage_fixture_prepare as Job;
  assert.deepEqual(prepared.permissions, { contents: "read" });
  const bundle = step(prepared, "Stamp and bundle the coverage fixture");
  const upload = step(prepared, "Upload prepared coverage fixture");
  assert.match(bundle.run, /node scripts\/release-continuation.ts stamp/);
  assert.match(bundle.run, /git bundle create "\$handoff\/metadata.bundle" verified-release --tags/);
  assert.equal(bundle.if, "steps.changes.outputs.run == 'true'");
  assert.equal(upload.if, bundle.if);
  assert.equal(upload.with.path, "${{ runner.temp }}/release-artifact/");
  assert.deepEqual(prepared.outputs, {
    artifact_id: "${{ steps.upload.outputs.artifact-id }}", commit: "${{ steps.bundle.outputs.commit }}",
    tree: "${{ steps.bundle.outputs.tree }}", lifecycle: "${{ steps.bundle.outputs.lifecycle }}",
    prepare_attempt: "${{ steps.bundle.outputs.attempt }}",
  });
  assert.equal(ci.jobs.coverage_fixture_shard.needs, "coverage_fixture_prepare");
  assert.deepEqual(ci.jobs.coverage_fixture_report.needs, ["coverage_fixture_prepare", "coverage_fixture_shard"]);
});

test("every cross-run release download requires the reconciliation run, token and artifact ID", () => {
  // Selected by the artifact ID alone, so a step that loses its run or token is still checked.
  const downloads = Object.entries(workflow.jobs as Record<string, Partial<Job>>).flatMap(([job, { steps }]) => (steps ?? [])
    .filter(({ uses, with: inputs }) => uses?.startsWith("actions/download-artifact@") && String(inputs["artifact-ids"]).includes("needs.reconcile."))
    .map(entry => ({ job, with: entry.with })));
  const inputs = {
    "artifact-ids": "${{ needs.reconcile.outputs.artifact_id }}", "run-id": "${{ needs.reconcile.outputs.runId }}",
    "github-token": "${{ github.token }}", path: "${{ runner.temp }}/release-artifact", "merge-multiple": true,
  };
  assert.deepEqual(downloads, [{ job: "resume_refresh", with: inputs }, { job: "release", with: inputs }]);
});

test("coverage shards default off without changing old receipts and plan bounded zero-based indices", t => {
  const input = workflow.on.workflow_call.inputs["coverage-shards"];
  assert.equal(input?.type, "number");
  assert.equal(input.default, 0);
  assert.equal(input.required, false);
  assert.equal(releaseConfigDigest({ "coverage-shards": 0 }), releaseConfigDigest({}));
  assert.notEqual(releaseConfigDigest({ "coverage-shards": 8 }), releaseConfigDigest({}));
  const plan = prepare.steps.find(entry => entry.name === "Plan coverage shards")!;
  assert.equal(plan.if, "steps.decide.outputs.should_release == 'true' && inputs.coverage-shards != 0");
  assert.equal(plan.env.SHARD_COUNT, "${{ inputs.coverage-shards }}");
  assert.equal(plan.id, "coverage");
  assert.equal(prepare.steps.find(entry => entry.id === "pack")?.env.COVERAGE_SHARDS, "${{ inputs.coverage-shards }}");
  assert.equal(prepare.outputs?.indices, "${{ steps.coverage.outputs.indices }}");
  const root = mkdtempSync(join(tmpdir(), "shard-plan-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  for (const [count, rust] of [[8, false], [1, false], [128, false], [129, false], [-1, false], [1.5, false], [8, true]] as const) {
    const output = join(root, "output");
    writeFileSync(output, "");
    const result = runBashFixture(plan.run, { encoding: "utf8", env: {
      PATH: process.env.PATH, GITHUB_OUTPUT: output, SHARD_COUNT: String(count), IS_RUST: String(rust),
    } });
    if (rust || count < 1 || count > 128 || !Number.isInteger(count)) assert.notEqual(result.status, 0);
    else {
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(stepOutputs(readFileSync(output, "utf8")).indices), Array.from({ length: count }, (_, n) => n));
    }
  }
});

test("only fresh main releases collect and join both lanes with read-only package jobs", () => {
  assert.equal(shard.needs, "prepare");
  assert.deepEqual(report.needs, ["prepare", "coverage_shard"]);
  assert.deepEqual(coverage.strategy.matrix, { lane: ["npm", "bun"], index: "${{ fromJSON(inputs.indices) }}" });
  assert.equal(shard.with.indices, "${{ needs.prepare.outputs.indices }}");
  assert.equal(report.with.indices, "[0]");
  for (const job of [shard, report]) {
    assert.equal(job.if, "inputs.release-enabled && github.ref == 'refs/heads/main' && !inputs.reconcile-only && !inputs.retire-unpublished && "
      + "needs.prepare.outputs.should_release == 'true' && inputs.coverage-shards > 0");
    assert.deepEqual(job.permissions, { contents: "read" });
    assert.equal(job.outputs, undefined);
    assert.equal(job.with["npm-script-shell"], "${{ inputs.npm-script-shell }}");
    assert.equal(job.with["shard-count"], "${{ inputs.coverage-shards }}");
    assert.equal(job.with["prepare-attempt"], "${{ needs.prepare.outputs.prepare_attempt }}");
    assert.equal(job.with["artifact-id"], "${{ needs.prepare.outputs.artifact_id }}");
    assert.equal(job.with.commit, "${{ needs.prepare.outputs.commit }}");
    assert.equal(job.with.tree, "${{ needs.prepare.outputs.tree }}");
    assert.equal(job.with.lifecycle, "${{ needs.prepare.outputs.lifecycle }}");
  }
  assert.deepEqual(coverage.permissions, { contents: "read" });
  assert.equal(coverage.outputs, undefined);
  assert.doesNotMatch(JSON.stringify([shard, report, coverage, setup()]), /secrets\.|github\.token|id-token|continue-on-error|always\(\)|GH_TOKEN/);
  const tools = step(coverage, "Checkout trusted coverage setup");
  assert.match(tools.uses!, /^actions\/checkout@/);
  assert.deepEqual(tools.with, { repository: "unbraind/pm-ops", ref: "${{ job.workflow_sha }}",
    path: ".pm-ops-release-tools", "persist-credentials": false });
  const restore = step(coverage, "Prepare coverage");
  assert.equal(restore.uses, "./.pm-ops-release-tools/" + action);
  assert.deepEqual(restore.with, {
    "project-dir": "${{ inputs.project-dir }}", "build-script": "${{ inputs.build-script }}",
    commit: "${{ inputs.commit }}", tree: "${{ inputs.tree }}", lifecycle: "${{ inputs.lifecycle }}",
    "prepare-attempt": "${{ inputs.prepare-attempt }}",
  });
  assert.equal(coverage.env.npm_config_script_shell, "${{ inputs.npm-script-shell }}");
  assert.equal(coverage.env.LANE, "${{ matrix.lane }}");
  assert.equal(coverage.env.SHARD_COUNT, "${{ inputs.shard-count }}");
  for (const entry of [...coverage.steps, ...setup().steps]) {
    const condition = { "Upload coverage shard": "inputs.mode == 'collect'", "Download coverage shards": "inputs.mode == 'report'" };
    assert.equal(entry.if, condition[entry.name as keyof typeof condition]);
  }
  assert.equal(prepare.outputs?.lifecycle, "${{ steps.changelog.outputs.npm_lifecycle_evidence }}");
  assert.deepEqual(step(coverage, "Download prepared release").with, {
    "artifact-ids": "${{ inputs.artifact-id }}", path: "${{ runner.temp }}/release-artifact", "merge-multiple": true,
  });
});

test("request reuses successful prepare and both matrices on failed-job reruns", () => {
  assert.deepEqual(request.needs, ["prepare", "coverage_shard", "coverage_report"]);
  assert.equal(request.if, "!cancelled() && inputs.release-enabled && github.ref == 'refs/heads/main' && "
    + "needs.prepare.result == 'success' && needs.prepare.outputs.should_release == 'true' && needs.prepare.outputs.artifact_id != '' && "
    + "(inputs.coverage-shards == 0 || ("
    + "needs.coverage_shard.result == 'success' && needs.coverage_report.result == 'success'))");
  assert.equal(prepare.env.VERIFY_SCRIPT, "${{ inputs.verify-script }}");
  const checks = prepare.steps.filter(entry => entry.run?.includes("verifyReleaseScripts(process.argv[2])"));
  assert.equal(checks.length, 1);
  assert.equal(checks[0].if, "steps.decide.outputs.should_release == 'true'");
  assert.ok(prepare.steps.indexOf(checks[0]) < prepare.steps.findIndex(entry => entry.id === "pack"));
  assert.doesNotMatch(JSON.stringify([shard, report, coverage, setup()]), /VERIFY_SCRIPT|release:check/);
  assert.deepEqual(request.steps.filter(s => s.uses?.includes("download-artifact")).map(s => s.with), [{
    "artifact-ids": "${{ needs.prepare.outputs.artifact_id }}", path: "${{ runner.temp }}/release-artifact", "merge-multiple": true,
  }]);
  assert.equal(prepare.outputs?.artifact_id, "${{ steps.upload.outputs.artifact-id }}");
  assert.doesNotMatch(JSON.stringify([request.steps, release, restart]), /needs\.coverage_|coverage-shards/);
  const verify = step(request, "Verify artifact handoff");
  assert.equal(verify.env.VERIFIED_TREE, "${{ needs.prepare.outputs.tree }}");
  assert.equal(verify.env.PACKAGE_SHA256, "${{ needs.prepare.outputs.package_sha256 }}");
  assert.match(verify.run, /HEAD\^\{tree\}.*== "\$VERIFIED_TREE"/);
  assert.match(verify.run, /sha256sum .*package.tgz.*== "\$PACKAGE_SHA256"/);
  assert.equal(step(request, "Check UTC heading day before writing the candidate").run, 'node "$CONTINUATION_SCRIPT" request-heading');
  assert.match(request.steps.find(entry => entry.id === "release_pr")!.run, /if \[\[ "\$current_main_sha" != "\$RELEASE_BASE_SHA" \]\]; then/);
  assert.match(restart.if, /needs.request.outputs.restart_base != '' .*needs.request.outputs.restart_heading_day != ''/);
});

test("shard artifacts are scoped to preparation and replaced when re-uploaded", () => {
  const upload = step(coverage, "Upload coverage shard");
  assert.match(upload.uses!, /^actions\/upload-artifact@/);
  assert.equal(upload.with.name, "${{ env.COVERAGE_PREFIX }}${{ matrix.index }}");
  assert.equal(upload.with.path, "${{ runner.temp }}/coverage-shards/${{ matrix.lane }}/${{ matrix.index }}");
  assert.equal(upload.with["if-no-files-found"], "error");
  assert.equal(upload.with.overwrite, true);
  assert.equal(coverage.env.SHARD_INDEX, "${{ matrix.index }}");
  assert.equal(coverage.env.COVERAGE_PREFIX, prefix);
  assert.equal(coverage.env.VERIFIED_TREE, "${{ inputs.tree }}");
  assert.deepEqual(step(coverage, "Download coverage shards").with, {
    pattern: "${{ env.COVERAGE_PREFIX }}*", path: "${{ runner.temp }}/coverage-downloads",
  });
});

test("coverage checkout rejects a stale commit, tree, stamp, lifecycle or dirty build", t => {
  const root = mkdtempSync(join(tmpdir(), "prepared-shard-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const repo = join(root, "repo"), runner = join(root, "runner"), project = join(repo, "pkg");
  mkdirSync(project, { recursive: true });
  mkdirSync(join(repo, ".github"));
  mkdirSync(runner);
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "npm_config_allow_scripts"));
  const env = gitFixtureEnv({ ...inherited, RUNNER_TEMP: runner, GITHUB_RUN_ID: "23", GITHUB_RUN_ATTEMPT: "2",
    GITHUB_ENV: join(root, "exports"), GITHUB_OUTPUT: join(root, "outputs"), IS_RUST: "false",
    BUN_VERIFY: "false", COVERAGE_SHARDS: "2", NPM_PROJECT_DIR: "pkg", BUILD_SCRIPT: "build" });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" }).trim();
  git("init", "-q");
  writeFileSync(join(repo, ".gitattributes"), "# tracked\n");
  writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
  const commit = () => {
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "Fixture");
  };
  commit();
  git("tag", "v1.0.0");
  const baseSha = git("rev-parse", "HEAD");
  const pkg = { name: "coverage-fixture", version: "2099.1.1", scripts: {
    prepare: "echo changed >> ../.gitattributes",
    build: "git rev-parse --verify v1.0.0 && git rev-parse --verify origin/main > ../.git/build",
    dirty: "echo changed >> CHANGELOG.md",
  } };
  writeFileSync(join(project, "package.json"), JSON.stringify(pkg));
  writeFileSync(join(project, "package-lock.json"), JSON.stringify({ ...pkg, lockfileVersion: 3, packages: { "": pkg } }));
  writeFileSync(join(project, "CHANGELOG.md"), "Prepared\n");
  writeFileSync(join(repo, ".github/pm-release-candidate.json"), JSON.stringify({ baseSha, runId: 23, runAttempt: 2 }));
  writeFileSync(join(runner, "RELEASE_NOTES.md"), "Notes\n");
  commit();
  const packed = runBashFixture(prepare.steps.find(entry => entry.id === "pack")!.run, { cwd: repo, encoding: "utf8",
    env: { ...env, GITHUB_WORKSPACE: repo, NPM_PROJECT_PATH: project } });
  assert.equal(packed.status, 0, packed.stderr);
  const outputs = stepOutputs(readFileSync(join(root, "outputs"), "utf8"));
  const expected = { GITHUB_SHA: baseSha, PREPARE_ATTEMPT: "2", VERIFIED_COMMIT: outputs.commit, VERIFIED_TREE: outputs.tree,
    PREPARED_NPM_LIFECYCLE_EVIDENCE: npmLifecycleEvidence(projectNpmLifecyclePolicy(project, env)) };
  const restore = step(setup(), "Restore prepared coverage tree");
  assert.deepEqual(restore.env, {
    VERIFIED_COMMIT: "${{ inputs.commit }}", VERIFIED_TREE: "${{ inputs.tree }}", PREPARED_NPM_LIFECYCLE_EVIDENCE: "${{ inputs.lifecycle }}",
    NPM_PROJECT_DIR: "${{ inputs.project-dir }}", BUILD_SCRIPT: "${{ inputs.build-script }}",
    PREPARE_ATTEMPT: "${{ inputs.prepare-attempt }}",
  });
  const cwd = join(root, "workspace");
  const run = (change: NodeJS.ProcessEnv) => {
    rmSync(cwd, scratchRemovalOptions);
    rmSync(join(runner, "pm-ops-release-tools"), scratchRemovalOptions);
    cpSync("dist", join(cwd, ".pm-ops-release-tools/dist"), { recursive: true });
    return runBashFixture(restore.run, { cwd, encoding: "utf8", env: { ...env, GITHUB_WORKSPACE: cwd, ...expected, ...change } });
  };
  for (const attempt of ["2", "3"]) {
    const ok = run({ GITHUB_RUN_ATTEMPT: attempt });
    assert.equal(ok.status, 0, "Restoring the same preparation on attempt " + attempt);
  }
  assert.equal(readFileSync(join(cwd, ".git/build"), "utf8").trim(), baseSha);
  assert.equal(readFileSync(join(cwd, ".gitattributes"), "utf8"), "# tracked\n");
  assert.equal(stepOutputs(readFileSync(join(root, "exports"), "utf8")).NPM_PROJECT_PATH, join(cwd, "pkg"));
  for (const change of [{ VERIFIED_COMMIT: git("rev-parse", "HEAD^") }, { VERIFIED_TREE: git("rev-parse", "HEAD^^{tree}") },
    { GITHUB_SHA: outputs.commit }, { PREPARE_ATTEMPT: "3", GITHUB_RUN_ATTEMPT: "3" }, { PREPARE_ATTEMPT: "" }, { GITHUB_RUN_ID: "24" }, { PREPARED_NPM_LIFECYCLE_EVIDENCE: "0".repeat(64) }, { BUILD_SCRIPT: "dirty" }]) {
    assert.notEqual(run(change).status, 0, Object.keys(change)[0]);
  }
});

test("npm and Bun collect and report the full index set and refuse absent or foreign receipts", t => {
  const root = mkdtempSync(join(tmpdir(), "coverage-command-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const hook = step(coverage, "Run coverage hook");
  assert.equal(hook["working-directory"], "${{ env.NPM_PROJECT_PATH }}");
  assert.equal(hook.run, 'node "$RUNNER_TEMP/pm-ops-release-tools/' + action + '/coverage.ts" "$COVERAGE_MODE"');
  assert.equal(coverage.env.COVERAGE_MODE, "${{ inputs.mode }}");
  cpSync(action, join(root, "pm-ops-release-tools", action), { recursive: true });
  assert.match(readFileSync(join(action, "coverage.ts"), "utf8"), /execFileSync\(LANE, /);
  const record = "node -e \"if (process.env.FAIL_GATE) process.exit(17); require('fs').writeFileSync('called', JSON.stringify(process.argv.slice(1)))\"";
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: {
    "coverage:collect": record + " collect", "coverage:report": record + " report",
  } }));
  const directory = join(root, "coverage-shards"), tree = "a".repeat(40);
  for (const lane of ["npm", "bun"]) {
    const env = { ...process.env, LANE: lane, SHARD_COUNT: "2", SHARD_INDEX: "0", RUNNER_TEMP: root, COVERAGE_PREFIX: lane + "-", VERIFIED_TREE: tree };
    const run = (mode: string, extra = {}) => runBashFixture(hook.run, { cwd: root, env: { ...env, COVERAGE_MODE: mode, ...extra }, encoding: "utf8" });
    const check = (mode: string, ...args: string[]) => {
      const result = run(mode);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(readFileSync(join(root, "called"), "utf8")), args);
      rmSync(join(root, "called"));
    };
    check("collect", "collect", lane, directory, "2", "0");
    assert.notEqual(run("collect", { FAIL_GATE: "yes" }).status, 0);
    for (const defect of ["missing", "empty", "tree", "lane", "index", "count", "failed gate", "valid"]) {
      rmSync(directory, scratchRemovalOptions);
      rmSync(join(root, "coverage-downloads"), scratchRemovalOptions);
      for (const index of [0, 1]) {
        if (index && defect === "missing") continue;
        const path = join(root, "coverage-downloads", lane + "-" + index);
        mkdirSync(join(path, "raw"), { recursive: true });
        if (!index || defect !== "empty") writeFileSync(join(path, "raw/coverage-1-2-3.json"), "{}");
        const receipt = { tree, count: 2, lane, index, ...(index && defect !== "valid" ? { [defect]: "wrong" } : {}) };
        writeFileSync(join(path, "receipt.json"), JSON.stringify(receipt));
      }
      if (defect === "valid") {
        check("report", "report", lane, directory, "2");
        for (const index of [0, 1]) assert.equal(readFileSync(join(directory, lane, String(index), "raw/coverage-1-2-3.json"), "utf8"), "{}");
      } else if (defect === "failed gate") {
        assert.notEqual(run("report", { FAIL_GATE: "yes" }).status, 0);
      } else assert.notEqual(run("report").status, 0, defect);
    }
  }
});
