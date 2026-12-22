/** Exercise the exact-ref handoff without remote writes. */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { publicationYaml, resumeMergedRelease } from "../scripts/resume-merged-release.ts";
import { inspectReleaseCaller } from "../release-caller.ts";
import { releaseConfigDigest } from "../release-continuation.ts";
import { releaseCallerFixture } from "./canonical-tags-fixture.ts";
import { replaceFixtureOnce, withCallerInput } from "./fixture-contracts.ts";
import type { ReleaseApi } from "../scripts/release-continuation.ts";

const repo = "unbraind/pm-ops", workflow = ".github/workflows/release.yml", commit = "1".repeat(40), main = "2".repeat(40);
const tag = "v2026.11.06";
const annotation = "3".repeat(40), nestedAnnotation = "4".repeat(40);
const reference = { ref: "refs/tags/" + tag, object: { type: "commit", sha: commit } };
const { caller: callerSource, canonical } = releaseCallerFixture();
const run = { status: "completed", conclusion: "failure", head_sha: commit, head_branch: tag };

/** Return independent REST evidence while recording each dispatch. */
function fixture(source = callerSource, ref: typeof reference | null = reference) {
  const state = { history: { total_count: 0, workflow_runs: [] } as unknown, ref: ref as unknown, blob: { sha: main } as unknown, loseTag: false, failRead: false, contents: { content: Buffer.from(source).toString("base64"), encoding: "base64" } as unknown };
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
  return { state, calls, api, tagObjects, resume: () => resumeMergedRelease(repo, workflow, commit, main, tag, api, async () => {}) };
}

/** Require the handoff's diagnostic before any ref creation or dispatch. */
async function assertDispatchRefused(source: string, diagnostic: string): Promise<void> {
  const f = fixture(source, null);
  await assert.rejects(f.resume(), (error: unknown) =>
    error instanceof Error && error.message.includes("Retire untouched intent") && error.message.includes(diagnostic));
  assert.equal(f.state.ref, null);
  assert.ok(!f.calls.some(path => path.endsWith("/git/refs") || path.endsWith("/dispatches")));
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
    f.state.ref = ref; await assert.rejects(f.resume(), ref === null ? /tag not yet readable/ : /ref disagrees.*Inspect/);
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
  const missingInputs = publicationYaml().parseDocument(callerSource);
  assert.ok(missingInputs.deleteIn(["on", "workflow_dispatch", "inputs"]));
  const cases: unknown[] = [
    null, { encoding: "base64" },
    ...["on: ]", "on: {}\non: {}", "on: {}", "null", callerSource.split("\njobs:")[0],
      callerSource.replace("publication-commit:", "unknown-input:"),
      callerSource.replace("type: string", "type: boolean"),
      missingInputs.toString(),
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

const repositoryGate = "github.repository == 'unbraind/pm-ops'";
const approvalGate = "vars.PM_RELEASE_APPROVED == 'true'";
const tagGate = "(github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/v'))";

for (const [name, operand] of [
  ["ref_name", "github.ref_name == 'main'"],
  ["bracket ref", "github['ref'] == 'refs/heads/main'"],
  ["mixed-case bracket ref", "GitHub [ 'REF_NAME' ] == 'main'"],
  ["ref_type", "github.ref_type == 'branch'"],
  ["event_name", "github.event_name == 'schedule'"],
  ["event", "github.event.schedule == '41 * * * *'"],
  ["head_ref", "github.head_ref == ''"],
  ["inputs", "inputs.retire-unpublished == false"],
  ["env", "env.PUBLISH == 'true'"],
  ["other vars", "vars.PUBLISH == 'true'"],
  ["function calls", "contains(github.repository, 'pm-ops')"],
  ["top-level OR", approvalGate + " || true"],
  ["an unparenthesized tag guard", tagGate.slice(1, -1)],
  ["an unsupported approval comparison", "vars.PM_RELEASE_APPROVED != 'false'"],
  ["duplicate repository checks", repositoryGate],
  ["duplicate approval checks", approvalGate + " && " + approvalGate],
  ["duplicate tag guards", tagGate + " && " + tagGate],
  ["duplicate main-only guards", "github.ref == 'refs/heads/main' && github.ref == 'refs/heads/main'"],
  ["an empty operand", ""],
]) {
  const enabled = "${{ " + repositoryGate + " && " + operand + " }}";
  const source = withCallerInput(callerSource, "release-enabled", enabled);
  const diagnostic = "release-enabled rejects operand " + JSON.stringify(operand.split(" && ").at(-1)) + ". Accepted grammar:";

  test(`tag continuation grammar refuses ${name} in caller policy`, () => {
    const result = inspectReleaseCaller(source, () => canonical);
    assert.equal(result.status, "refused");
    assert.ok(result.errors.some(error => error.includes(diagnostic)), result.errors.join("\n"));
  });

  test(`tag continuation grammar refuses ${name} before any ref write`, async () => {
    await assertDispatchRefused(source, diagnostic);
  });
}

test("the main-only guard stays narrower: the static contract accepts it with a note while the handoff refuses the dispatch", async () => {
  const operand = "github.ref == 'refs/heads/main'";
  const note = "tag continuation is disabled for this caller: its main-only release-enabled guard refuses a bot tag dispatch, which is narrower than the main-or-release-tag guard";
  const enabled = "${{ " + [repositoryGate, operand, approvalGate].join(" && ") + " }}";
  const source = withCallerInput(callerSource, "release-enabled", enabled);
  assert.deepEqual(inspectReleaseCaller(source, () => canonical), { status: "verified", errors: [], notes: [note] });
  const diagnostic = "release-enabled rejects operand " + JSON.stringify(operand) + ". Accepted grammar:";
  await assertDispatchRefused(source, diagnostic);
});

for (const [name, enabled] of [
  ["the shipped template default", undefined],
  ["literal true", true],
  ["repository alone", "${{ " + repositoryGate + " }}"],
  ["approval alone", "${{ " + approvalGate + " }}"],
  ["tag guard alone", "${{ " + tagGate + " }}"],
  ["repository and approval", "${{ " + repositoryGate + " && " + approvalGate + " }}"],
  ["all three checks", "${{ " + repositoryGate + " && " + approvalGate + " && " + tagGate + " }}"],
  ["reordered checks and whitespace", "${{ ( github.ref=='refs/heads/main' ||\n startsWith( github.ref,'refs/tags/v' ) ) && " + approvalGate + " && " + repositoryGate + " }}"],
] as const) {
  test(`tag continuation grammar accepts ${name}`, async () => {
    const source = enabled === undefined ? callerSource : withCallerInput(callerSource, "release-enabled", enabled);
    assert.deepEqual(inspectReleaseCaller(source, () => canonical), { status: "verified", errors: [] });
    const f = fixture(source, null);
    assert.match(await f.resume(), /Requested exact-commit publication/);
    assert.deepEqual(f.state.ref, reference);
    assert.ok(f.calls.some(path => path.endsWith("/dispatches")));
  });
}

for (const [name, enabled, operand] of [
  ["literal false", false, "false"],
  ["a bare expression", approvalGate, approvalGate],
  ["a mapping", { toString: false }, "<non-scalar value>"],
] as const) {
  test(`tag continuation grammar refuses ${name}`, () => {
    const source = withCallerInput(callerSource, "release-enabled", enabled);
    const result = inspectReleaseCaller(source, () => canonical);
    assert.equal(result.status, "refused");
    assert.ok(result.errors.some(error => error.includes("release-enabled rejects operand " + JSON.stringify(operand) + ". Accepted grammar:")), result.errors.join("\n"));
  });
}

test("tag continuation grammar accepts the self-pilot", async () => {
  const source = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
  assert.match(await fixture(source).resume(), /Requested exact-commit publication/);
});

const reusableSource = readFileSync(new URL("../.github/workflows/daily-release.yml", import.meta.url), "utf8");
const reusableInputs = (publicationYaml().parseDocument(reusableSource).toJS() as {
  on: { workflow_call: { inputs: Record<string, { default: boolean | string | number }> } };
}).on.workflow_call.inputs;
const modeInputs = ["reconcile-only", "retire-unpublished"];
const digestDefaults = Object.fromEntries(Object.entries(reusableInputs).map(([name, input]) => [name, input.default]));

const contextExpressions = {
  ref: "github.ref == 'refs/heads/main'",
  ref_name: "github.ref_name == 'main'",
  bracketRef: "GitHub [ 'REF_NAME' ] == 'main'",
  ref_type: "github.ref_type == 'branch'",
  event_name: "github.event_name == 'schedule'",
  event: "github.event.schedule == '41 * * * *'",
  head_ref: "github.head_ref == ''",
  inputs: "inputs.publication-commit != ''",
  env: "env.PUBLISH == 'true'",
  vars: "vars.PUBLISH == 'true'",
  functions: "startsWith(github.ref, 'refs/tags/')",
  or: "false || true",
};

test("every reusable release input has an explicit tag-dispatch rule", () => {
  const literals = [
    "npm-project-dir", "node-version", "release-timezone", "rust", "rust-toolchain", "rust-nightly",
    "prepare-script", "build-script", "verify-script", "coverage-shards", "changelog-script", "changelog-check-script",
    "notes-script", "publish-script", "post-release-script", "audit-script", "release-files",
    "npm-publish", "npm-script-shell", "bun-verify", "bunx-script", "postgres", "alert-script", "version-policy",
  ];
  assert.deepEqual(Object.keys(reusableInputs).sort(), [...literals, ...modeInputs, "release-enabled"].sort());
});

for (const name of Object.keys(reusableInputs)) {
  for (const [family, operand] of Object.entries(contextExpressions)) {
    // The main-only ref guard is the one narrower legacy shape the static contract
    // accepts with a note; it has its own test below alongside the handoff refusal.
    if (name === "release-enabled" && family === "ref") continue;
    test(`tag dispatch rejects unsupported ${family} in ${name} in policy and before tag creation`, async () => {
      const expression = "${{ " + operand + " }}";
      const document = publicationYaml().parseDocument(callerSource);
      document.setIn(["jobs", "release", "with", name], expression);
      const source = document.toString();
      const result = inspectReleaseCaller(source, () => canonical);
      assert.equal(result.status, "refused");
      const diagnostic = result.errors.find(error => error.includes(name) && error.includes(operand));
      assert.ok(diagnostic, result.errors.join("\n"));
      await assertDispatchRefused(source, diagnostic);
    });
  }
}

for (const name of modeInputs) {
  test(`automated tag dispatch requires ${name} to remain false`, async () => {
    for (const [value, expected] of [[false, "verified"], [true, "refused"], ["false", "refused"], [null, "refused"]] as const) {
      const document = publicationYaml().parseDocument(callerSource);
      document.setIn(["jobs", "release", "with", name], value);
      const source = document.toString();
      assert.equal(inspectReleaseCaller(source, () => canonical).status, expected);
      const f = fixture(source, null);
      if (expected === "verified") {
        assert.match(await f.resume(), /Requested/);
      } else {
        await assert.rejects(f.resume(), new RegExp(name + ".*false"));
        assert.equal(f.state.ref, null);
      }
    }
  });
}

test("template modes need a retirement input that defaults to false", async () => {
  const anchor = "        type: boolean\n        default: false";
  const missingRetirement = publicationYaml().parseDocument(callerSource);
  assert.ok(missingRetirement.deleteIn(["on", "workflow_dispatch", "inputs", "retire-unpublished"]));
  const sources = ["        type: boolean\n        default: true", "        type: string\n        default: '1'", "        type: boolean"]
    .map(declaration => replaceFixtureOnce(callerSource, anchor, declaration));
  for (const source of [...sources, missingRetirement.toString()]) {
    const result = inspectReleaseCaller(source, () => canonical);
    assert.equal(result.status, "refused");
    for (const name of modeInputs) assert.ok(result.errors.some(error => error.startsWith(name + " ")), name);
    const f = fixture(source, null);
    await assert.rejects(f.resume(), /retire-unpublished.*default: false/);
    assert.equal(f.state.ref, null);
  }
});

test("policy and handoff agree on additional required, optional and defaulted dispatch inputs", async () => {
  for (const [declaration, expected] of [
    [{ type: "string", required: true }, "refused"],
    [{ type: "string" }, "verified"],
    [{ type: "boolean", required: false }, "verified"],
    [{ type: "boolean", required: true, default: false }, "verified"],
    [{ type: "string", required: true, default: "" }, "verified"],
    [{ type: "string", required: true, default: null }, "refused"],
    [null, "refused"],
    ["string", "refused"],
    [[], "refused"],
  ] as const) {
    const document = publicationYaml().parseDocument(callerSource);
    document.setIn(["on", "workflow_dispatch", "inputs", "more-proof"], declaration);
    const source = document.toString();
    const result = inspectReleaseCaller(source, () => canonical);
    assert.equal(result.status, expected);
    const f = fixture(source, null);
    if (expected === "verified") {
      assert.match(await f.resume(), /Requested/);
    } else {
      const diagnostic = result.errors.find(error => error.includes("more-proof"));
      assert.ok(diagnostic);
      await assert.rejects(f.resume(), (error: unknown) => error instanceof Error && error.message.includes(diagnostic));
      assert.equal(f.state.ref, null);
    }
  }
});

test("case-colliding input names cannot change the approved tag dispatch", async () => {
  const document = publicationYaml().parseDocument(callerSource);
  document.setIn(["on", "workflow_dispatch", "inputs", "Retire-Unpublished"], { type: "boolean", default: true });
  document.setIn(["jobs", "release", "with", "npm-publish"], false);
  document.setIn(["jobs", "release", "with", "NPM-PUBLISH"], true);
  const source = document.toString();
  const result = inspectReleaseCaller(source, () => canonical);
  assert.equal(result.status, "refused");
  assert.match(result.errors.join("\n"), /workflow_dispatch inputs contains ambiguous input names/);
  assert.match(result.errors.join("\n"), /with contains ambiguous input names/);
  const f = fixture(source, null);
  await assert.rejects(f.resume(), /ambiguous input names/);
  assert.equal(f.state.ref, null);
});

test("a caller with a non-mapping with block is refused before tag creation", async () => {
  const document = publicationYaml().parseDocument(callerSource);
  document.setIn(["jobs", "release", "with"], "${{ inputs }}");
  const source = document.toString();
  assert.match(inspectReleaseCaller(source, () => canonical).errors.join("\n"), /with must be a mapping/);
  const f = fixture(source, null);
  await assert.rejects(f.resume(), /with must be a mapping/);
  assert.equal(f.state.ref, null);
});

for (const [name, input] of Object.entries(reusableInputs)) {
  if (name === "release-enabled" || modeInputs.includes(name)) continue;
  const expression = "${{ github.ref == 'refs/heads/main' }}";
  const literalInput = name === "npm-script-shell" ? "/bin/bash" : name === "coverage-shards" ? 8 : input.default;

  test(`tag dispatch digest policy requires a literal ${name}`, () => {
    const source = withCallerInput(callerSource, name, expression);
    const result = inspectReleaseCaller(source, () => canonical);
    assert.equal(result.status, "refused");
    assert.ok(result.errors.some(error => error.includes(name) && error.includes("context-free literal")), result.errors.join("\n"));
    assert.equal(inspectReleaseCaller(withCallerInput(callerSource, name, literalInput), () => canonical).status, "verified");
  });

  test(`tag dispatch digest preflight refuses dynamic ${name} before any write`, async () => {
    const f = fixture(withCallerInput(callerSource, name, expression), null);
    await assert.rejects(f.resume(), (error: unknown) =>
      error instanceof Error && error.message.includes("Retire untouched intent") && error.message.includes(name)
      && error.message.includes("context-free literal"));
    assert.equal(f.state.ref, null);
    assert.ok(!f.calls.some(path => path.endsWith("/git/refs") || path.endsWith("/dispatches")));
    const literal = fixture(withCallerInput(callerSource, name, literalInput), null);
    assert.match(await literal.resume(), /Requested/);
    assert.deepEqual(literal.state.ref, reference);
  });
}

for (const name of modeInputs) {
  test(`tag dispatch digest excludes the event-dependent ${name} input`, async () => {
    assert.equal(reusableInputs[name].default, false);
    assert.equal(releaseConfigDigest({ ...digestDefaults, [name]: true }), releaseConfigDigest({ ...digestDefaults, [name]: false }));
    const source = callerSource;
    assert.ok(source.includes(name + ": ${{ "), name);
    assert.equal(inspectReleaseCaller(source, () => canonical).status, "verified");
    const f = fixture(source, null);
    assert.match(await f.resume(), /Requested/);
    assert.deepEqual(f.state.ref, reference);
  });
}

test("tag dispatch digest explicitly defaults omitted release-enabled to the reusable workflow default", async () => {
  assert.equal(reusableInputs["release-enabled"].default, true);
  assert.doesNotMatch(callerSource, /^\s+release-enabled:/m);
  assert.notEqual(releaseConfigDigest(digestDefaults), releaseConfigDigest({ ...digestDefaults, "release-enabled": false }));
  assert.notEqual(releaseConfigDigest(digestDefaults), releaseConfigDigest({ ...digestDefaults, "npm-publish": false }));
  const source = callerSource.split("    with:\n")[0];
  assert.equal(inspectReleaseCaller(source, () => canonical).status, "verified");
  assert.match(await fixture(source).resume(), /Requested/);
});

test("tag dispatch digest refuses interpolated strings, non-scalars and non-finite numbers", async () => {
  for (const value of ['prefix-${{ github.ref_name }}', { script: "literal" }, null, ".inf"]) {
    let source = withCallerInput(callerSource, "notes-script", value);
    if (value === ".inf") source = replaceFixtureOnce(source, 'notes-script: ".inf"', "notes-script: .inf");
    assert.match(inspectReleaseCaller(source, () => canonical).errors.join("\n"), /notes-script must be a context-free literal/);
    const f = fixture(source, null);
    await assert.rejects(f.resume(), /notes-script must be a context-free literal/);
    assert.equal(f.state.ref, null);
  }
  const literalNumber = withCallerInput(callerSource, "notes-script", 22);
  assert.equal(inspectReleaseCaller(literalNumber, () => canonical).status, "verified");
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
