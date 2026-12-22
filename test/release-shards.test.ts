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
type Job = { steps: Step[]; if: string; needs: string | string[]; permissions: Record<string, string>;
  strategy: { matrix: Record<string, unknown> }; outputs?: Record<string, string>; env: Record<string, string> };
const workflow = parse(readFileSync(".github/workflows/daily-release.yml", "utf8"));
const { prepare, request, release, coverage_shard: shard, coverage_report: report, restart_prepare: restart } = workflow.jobs as Record<string, Job>;
const action = ".github/actions/prepare-coverage";
const prefix = "coverage-${{ github.run_id }}-${{ github.run_attempt }}-${{ needs.prepare.outputs.tree }}-${{ matrix.lane }}-";

/** Require an unconditional step in a job that already enforces admission. */
function step(job: Pick<Job, "steps">, name: string): Step {
  const matches = job.steps.filter(entry => entry.name === name);
  assert.equal(matches.length, 1, name);
  assert.equal(matches[0].if, undefined);
  return matches[0];
}

/** Parse the actual composite, including its executable shell. */
function setup(): Pick<Job, "steps"> {
  return parse(readFileSync(action + "/action.yml", "utf8")).runs;
}

test("cross-run release download requires the reconciliation run, token and artifact ID", () => {
  const download = step(release, "Download verified release");
  assert.match(download.uses!, /^actions\/download-artifact@/);
  assert.deepEqual(download.with, {
    "artifact-ids": "${{ needs.reconcile.outputs.artifact_id }}", "run-id": "${{ needs.reconcile.outputs.runId }}",
    "github-token": "${{ github.token }}", path: "${{ runner.temp }}/release-artifact", "merge-multiple": true,
  });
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
  assert.deepEqual(shard.strategy.matrix, { lane: ["npm", "bun"], index: "${{ fromJSON(needs.prepare.outputs.indices) }}" });
  assert.deepEqual(report.strategy.matrix, { lane: ["npm", "bun"] });
  for (const job of [shard, report]) {
    assert.equal(job.if, "inputs.release-enabled && github.ref == 'refs/heads/main' && !inputs.reconcile-only && !inputs.retire-unpublished && "
      + "needs.prepare.outputs.should_release == 'true' && inputs.coverage-shards > 0");
    assert.deepEqual(job.permissions, { contents: "read" });
    assert.equal(job.outputs, undefined);
    assert.doesNotMatch(JSON.stringify([job, setup()]), /secrets\.|github\.token|id-token|continue-on-error|always\(\)|GH_TOKEN/);
    const [tools, restore] = job.steps;
    assert.match(tools.uses!, /^actions\/checkout@/);
    assert.deepEqual(tools.with, { repository: "unbraind/pm-ops", ref: "${{ job.workflow_sha }}",
      path: ".pm-ops-release-tools", "persist-credentials": false });
    assert.equal(restore.uses, "./.pm-ops-release-tools/" + action);
    assert.deepEqual(restore.with, {
      "node-version": "${{ inputs.node-version }}", "project-dir": "${{ inputs.npm-project-dir }}", "build-script": "${{ inputs.build-script }}",
      "artifact-id": "${{ needs.prepare.outputs.artifact_id }}", commit: "${{ needs.prepare.outputs.commit }}",
      tree: "${{ needs.prepare.outputs.tree }}", lifecycle: "${{ needs.prepare.outputs.lifecycle }}",
    });
    assert.equal(job.env.npm_config_script_shell, "${{ inputs.npm-script-shell }}");
    assert.equal(job.env.LANE, "${{ matrix.lane }}");
    assert.equal(job.env.SHARD_COUNT, "${{ inputs.coverage-shards }}");
    for (const entry of [...job.steps, ...setup().steps]) assert.equal(entry.if, undefined);
  }
  assert.equal(prepare.outputs?.lifecycle, "${{ steps.changelog.outputs.npm_lifecycle_evidence }}");
  assert.deepEqual(step(setup(), "Download prepared release").with, {
    "artifact-ids": "${{ inputs.artifact-id }}", path: "${{ runner.temp }}/release-artifact", "merge-multiple": true,
  });
});

test("request requires successful prepare and both matrices only on the current opted-in attempt", () => {
  assert.deepEqual(request.needs, ["prepare", "coverage_shard", "coverage_report"]);
  assert.equal(request.if, "!cancelled() && inputs.release-enabled && github.ref == 'refs/heads/main' && "
    + "needs.prepare.result == 'success' && needs.prepare.outputs.should_release == 'true' && needs.prepare.outputs.artifact_id != '' && "
    + "(inputs.coverage-shards == 0 || (inputs.coverage-shards > 0 && needs.prepare.outputs.prepare_attempt == github.run_attempt && "
    + "needs.coverage_shard.result == 'success' && needs.coverage_report.result == 'success'))");
  assert.equal(prepare.env.VERIFY_SCRIPT, "${{ inputs.verify-script }}");
  const checks = prepare.steps.filter(entry => entry.run?.includes("verifyReleaseScripts(process.argv[2])"));
  assert.equal(checks.length, 1);
  assert.equal(checks[0].if, "steps.decide.outputs.should_release == 'true'");
  assert.ok(prepare.steps.indexOf(checks[0]) < prepare.steps.findIndex(entry => entry.id === "pack"));
  assert.doesNotMatch(JSON.stringify([shard, report, setup()]), /VERIFY_SCRIPT|release:check/);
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

test("shard artifact names isolate attempts, trees, lanes and indices before joining", () => {
  const upload = step(shard, "Upload coverage shard");
  assert.match(upload.uses!, /^actions\/upload-artifact@/);
  assert.equal(upload.with.name, prefix + "${{ matrix.index }}");
  assert.equal(upload.with.path, "${{ runner.temp }}/coverage-shards/${{ matrix.lane }}/${{ matrix.index }}");
  assert.equal(upload.with["if-no-files-found"], "error");
  assert.equal(shard.env.SHARD_INDEX, "${{ matrix.index }}");
  assert.equal(report.env.COVERAGE_PREFIX, prefix);
  assert.equal(report.env.VERIFIED_TREE, "${{ needs.prepare.outputs.tree }}");
  assert.deepEqual(step(report, "Download coverage shards").with, {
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
  const expected = { GITHUB_SHA: baseSha, VERIFIED_COMMIT: outputs.commit, VERIFIED_TREE: outputs.tree,
    PREPARED_NPM_LIFECYCLE_EVIDENCE: npmLifecycleEvidence(projectNpmLifecyclePolicy(project, env)) };
  const restore = step(setup(), "Restore prepared coverage tree");
  assert.deepEqual(restore.env, {
    VERIFIED_COMMIT: "${{ inputs.commit }}", VERIFIED_TREE: "${{ inputs.tree }}", PREPARED_NPM_LIFECYCLE_EVIDENCE: "${{ inputs.lifecycle }}",
    NPM_PROJECT_DIR: "${{ inputs.project-dir }}", BUILD_SCRIPT: "${{ inputs.build-script }}",
  });
  const cwd = join(root, "workspace");
  const run = (change: NodeJS.ProcessEnv) => {
    rmSync(cwd, scratchRemovalOptions);
    rmSync(join(runner, "pm-ops-release-tools"), scratchRemovalOptions);
    cpSync("dist", join(cwd, ".pm-ops-release-tools/dist"), { recursive: true });
    return runBashFixture(restore.run, { cwd, encoding: "utf8", env: { ...env, GITHUB_WORKSPACE: cwd, ...expected, ...change } });
  };
  const ok = run({});
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(readFileSync(join(cwd, ".git/build"), "utf8").trim(), baseSha);
  assert.equal(readFileSync(join(cwd, ".gitattributes"), "utf8"), "# tracked\n");
  assert.equal(stepOutputs(readFileSync(join(root, "exports"), "utf8")).NPM_PROJECT_PATH, join(cwd, "pkg"));
  for (const change of [{ VERIFIED_COMMIT: git("rev-parse", "HEAD^") }, { VERIFIED_TREE: git("rev-parse", "HEAD^^{tree}") },
    { GITHUB_SHA: outputs.commit }, { GITHUB_RUN_ATTEMPT: "3" }, { GITHUB_RUN_ID: "24" }, { PREPARED_NPM_LIFECYCLE_EVIDENCE: "0".repeat(64) }, { BUILD_SCRIPT: "dirty" }]) {
    assert.notEqual(run(change).status, 0, Object.keys(change)[0]);
  }
});

test("npm and Bun collect and report the full index set and refuse absent or foreign receipts", t => {
  const root = mkdtempSync(join(tmpdir(), "coverage-command-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const collect = step(shard, "Collect coverage"), joinStep = step(report, "Report coverage");
  for (const [entry, mode] of [[collect, "collect"], [joinStep, "report"]] as const) {
    assert.equal(entry["working-directory"], "${{ env.NPM_PROJECT_PATH }}");
    assert.equal(entry.run, 'node "$RUNNER_TEMP/pm-ops-release-tools/' + action + '/coverage.ts" ' + mode);
  }
  cpSync(action, join(root, "pm-ops-release-tools", action), { recursive: true });
  assert.match(readFileSync(join(action, "coverage.ts"), "utf8"), /execFileSync\(LANE, /);
  const record = "node -e \"if (process.env.FAIL_GATE) process.exit(17); require('fs').writeFileSync('called', JSON.stringify(process.argv.slice(1)))\"";
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: {
    "coverage:collect": record + " collect", "coverage:report": record + " report",
  } }));
  const directory = join(root, "coverage-shards"), tree = "a".repeat(40);
  for (const lane of ["npm", "bun"]) {
    const env = { ...process.env, LANE: lane, SHARD_COUNT: "2", SHARD_INDEX: "0", RUNNER_TEMP: root, COVERAGE_PREFIX: lane + "-", VERIFIED_TREE: tree };
    const run = (entry: Step) => runBashFixture(entry.run, { cwd: root, env, encoding: "utf8" });
    const check = (entry: Step, ...args: string[]) => {
      const result = run(entry);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(readFileSync(join(root, "called"), "utf8")), args);
      rmSync(join(root, "called"));
    };
    check(collect, "collect", lane, directory, "2", "0");
    assert.notEqual(runBashFixture(collect.run, { cwd: root, env: { ...env, FAIL_GATE: "yes" }, encoding: "utf8" }).status, 0);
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
        check(joinStep, "report", lane, directory, "2");
        for (const index of [0, 1]) assert.equal(readFileSync(join(directory, lane, String(index), "raw/coverage-1-2-3.json"), "utf8"), "{}");
      } else if (defect === "failed gate") {
        assert.notEqual(runBashFixture(joinStep.run, { cwd: root, env: { ...env, FAIL_GATE: "yes" }, encoding: "utf8" }).status, 0);
      } else assert.notEqual(run(joinStep).status, 0, defect);
    }
  }
});
