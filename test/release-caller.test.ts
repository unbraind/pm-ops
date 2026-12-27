/** Exercise parsed caller policy and its actual command-line entry point. */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createExtensionTestHarness } from "@unbrained/pm-cli/sdk/testing";
import extension from "../index.ts";
import { checkReleaseCaller, fetchCanonicalReleaseTags, inspectReleaseCaller } from "../release-caller.ts";
import { parse, parseDocument } from "yaml";
import { runReleaseCaller, releaseCallerMain } from "../scripts/release-caller.ts";
import { readGitHubApi, deriveWorkflowCapabilities, workflowCapabilities } from "../canonical-workflow.ts";
import { releaseCallerFixture } from "./canonical-tags-fixture.ts";
import metadata from "../release-metadata.json" with { type: "json" };
import { CAPTURE_LIMIT, CaptureRefusal, spawnSync } from "../subprocess.ts";
import { runCmd } from "./command-test-helpers.ts";
import { replaceFixtureOnce, withCallerInput } from "./fixture-contracts.ts";

const { releasedSha, canonical, caller, api } = releaseCallerFixture();
const baseCallee = "on: { workflow_call: {} }\n";
const noTagDispatch = { tagDispatch: false, checksRead: false, nativeNode: false };
const nativeCallee = `${baseCallee}jobs:
  reconcile:
    permissions: { checks: read }
    steps:
      - run: node dist/continuation-runtime.js
`;
const dispatchBinding = '    env:\n      PUBLICATION_COMMIT: ${{ github.event.inputs.publication-commit }}\n';
const continuationCallee = nativeCallee + dispatchBinding + '  release:\n' + dispatchBinding;
const movedMain = /moved-main continuation is unavailable.*declares no publication-commit/;
const mainOnly = /tag continuation is disabled.*main-only release-enabled/;
const mainGuard = "github.ref == 'refs/heads/main'";
const approvalGuard = "vars.PM_RELEASE_APPROVED == 'true'";
const repositoryGuard = "github.repository == 'example/package'";
const fullMainGuard = "${{ " + [repositoryGuard, mainGuard, approvalGuard].join(" && ") + " }}";

test("caller refuses Node selectors below the native floor while retaining audited legacy callers", () => {
  const sha = "c".repeat(40), tag = "v2026.11.07";
  const current = caller.replace(releasedSha, sha).replace("v2026.10.21", tag);
  for (const version of ["20", "22.17.0", "lts/iron", "lts/hydrogen"]) assert.ok(inspectReleaseCaller(withCallerInput(current, "node-version", version), () => ({ [tag]: sha })).errors.some(error => error.includes("22.18.0")));
  assert.deepEqual(inspectReleaseCaller(withCallerInput(current, "node-version", "24"), () => ({ [tag]: sha })).errors, []);
  assert.deepEqual(checkReleaseCaller(withCallerInput(caller, "node-version", "20")), []);
});

test("caller provenance rejects fork-only pins, tag mismatches and a version comment on another YAML node", () => {
  const forkSha = "f".repeat(40);
  const network = { canonical: { "v2026.10.21": releasedSha }, fork: { "v2026.10.21": forkSha } };
  assert.notEqual(network.canonical["v2026.10.21"], network.fork["v2026.10.21"]);
  assert.ok(checkReleaseCaller(caller.replace(releasedSha, forkSha)).some(error => error.includes("canonical")));
  assert.ok(checkReleaseCaller(caller.replace("v2026.10.21", "v2099.1.1")).some(error => error.includes("canonical")));
  const spoofed = caller.replace(releasedSha, forkSha).replace("  release:", `  release:\n    name: |\n      uses: unbraind/pm-ops/.github/workflows/daily-release.yml@${releasedSha} # v2026.10.21`);
  assert.ok(checkReleaseCaller(spoofed).length > 0);
  assert.ok(checkReleaseCaller(caller.replace(" # v2026.10.21", " # not-a-version")).length > 0);
  assert.ok(checkReleaseCaller(caller.replace(`uses: unbraind/pm-ops/.github/workflows/daily-release.yml@${releasedSha} # v2026.10.21`, "uses: {} # v2026.10.21")).length > 0);
});

test("caller requires the alert job issues-write permission even without an alert input", () => {
  for (const source of [caller.replace("      issues: write\n", ""), caller.replace("issues: write", "issues: read")]) {
    assert.ok(checkReleaseCaller(source).some(error => error.includes("permissions")));
  }
});

test("caller permits checks-read for continuation and refuses checks-write while retaining older caller compatibility", () => {
  assert.deepEqual(checkReleaseCaller(caller), []);
  assert.ok(checkReleaseCaller(caller.replace("checks: read", "checks: write")).some(error => error.includes("permissions")));
  assert.deepEqual(checkReleaseCaller(caller.replace("      checks: read\n", "")), []);
  assert.ok(checkReleaseCaller(withCallerInput(caller, "pm-ops-version", "2026.10.19")).some(error => error.includes("must be derived")));
});

test("online provenance paginates canonical refs, peels nested annotated tags and refuses malformed or cyclic objects", () => {
  const tag = "b".repeat(40), nested = "c".repeat(40), sha = "d".repeat(40);
  const calls: string[][] = [];
  const tags = fetchCanonicalReleaseTags(args => {
    calls.push(args);
    if (args.includes("--paginate")) return `refs/tags/payload\tcommit\t${sha}\nrefs/tags/v2026.10.21\ttag\t${tag}\nrefs/tags/v2026.10.18\tcommit\t${releasedSha}\n`;
    return args[1].endsWith(tag) ? `tag\t${nested}\n` : `commit\t${sha}\n`;
  });
  assert.deepEqual(tags, { "v2026.10.21": sha, "v2026.10.18": releasedSha });
  assert.deepEqual(checkReleaseCaller(caller.replace(releasedSha, sha), tags), []);
  assert.deepEqual(calls[0], ["api", "--paginate", "repos/unbraind/pm-ops/git/refs/tags", "--jq", ".[] | [.ref, .object.type, .object.sha] | @tsv"]);
  assert.deepEqual(calls.slice(1).map(args => args[1]), [`repos/unbraind/pm-ops/git/tags/${tag}`, `repos/unbraind/pm-ops/git/tags/${nested}`]);
  assert.deepEqual(fetchCanonicalReleaseTags(() => ""), {});
  for (const response of ["blob\t" + sha, "commit\tinvalid", "tag\tinvalid", "tag\t" + tag]) {
    assert.throws(() => fetchCanonicalReleaseTags(args => args.includes("--paginate") ? `refs/tags/v2026.10.21\ttag\t${tag}` : response), /Cannot verify/);
  }
});

test("caller checks query only the pinned tag and peel only its exact annotated match", () => {
  const root = mkdtempSync(join(tmpdir(), "single-release-tag-"));
  const previousPath = process.env.PATH;
  const tag = "v2026.07.06-2", tagSha = "b".repeat(40), nested = "d".repeat(40);
  try {
    const gh = join(root, "gh"), log = join(root, "calls");
    writeFileSync(gh, `#!/bin/sh
printf '%s\\n' "$*" >> "${log}"
case "$*" in
  *git/matching-refs/tags/${tag}*) printf '%s\\n' 'refs/tags/${tag}\ttag\t${tagSha}' 'refs/tags/${tag}0\ttag\t${"e".repeat(40)}' ;;
  *git/tags/${tagSha}*) printf '%s\\n' 'tag\t${nested}' ;;
  *git/tags/${nested}*) printf '%s\\n' 'commit\t${releasedSha}' ;;
  *) exit 8 ;;
esac
`);
    chmodSync(gh, 0o755);
    process.env.PATH = `${root}:${previousPath}`;
    const source = caller.replace("v2026.10.21", tag);
    assert.deepEqual(inspectReleaseCaller(source), { status: "verified", errors: [] });
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n").map(line => line.split(" ").find(arg => arg.startsWith("repos/"))), [
      `repos/unbraind/pm-ops/git/matching-refs/tags/${tag}`,
      `repos/unbraind/pm-ops/git/tags/${tagSha}`,
      `repos/unbraind/pm-ops/git/tags/${nested}`,
    ]);
    assert.deepEqual(fetchCanonicalReleaseTags(() => `refs/tags/${tag}0\ttag\t${tagSha}`, tag), {});
  } finally {
    process.env.PATH = previousPath;
    rmSync(root, { recursive: true, force: true });
  }
});

test("caller diagnostics and documentation require the exact canonical tag spelling", () => {
  for (const tag of ["v2026.07.06", "v2026.07.06-2"]) {
    const source = caller.replace("v2026.10.21", tag);
    const tags = { [tag]: releasedSha };
    assert.deepEqual(checkReleaseCaller(source, tags), []);
    for (const changed of [tag.slice(1), tag.replace(".07.06", ".7.6"), tag + "-1"]) {
      const errors = checkReleaseCaller(source.replace(tag, changed), tags);
      assert.equal(errors.length, 1);
      assert.match(errors[0], /exact canonical.*tag/);
    }
  }
  const missing = checkReleaseCaller(caller.replace(" # v2026.10.21", ""));
  assert.match(missing[0], /exact canonical tag.*# v2026\.07\.06.*# v2026\.07\.06-2/);
  const guide = readFileSync(new URL("../docs/reusable-release.md", import.meta.url), "utf8");
  assert.match(guide, /exact canonical release tag/);
  assert.doesNotMatch(guide, /# vYYYY\.M\.D/);
});

test("online CLI checks and metadata refresh use canonical API results and fall back only when unavailable", (t) => {
  const root = mkdtempSync(join(tmpdir(), "release-tags-api-"));
  const beforePath = process.env.PATH;
  try {
    const gh = join(root, "gh"), path = join(root, "release.yml"), output = join(root, "metadata.json");
    writeFileSync(gh, `#!/bin/sh\ncase "$*" in\n  *contents/*) printf '%s\\n' '${Buffer.from(baseCallee).toString("base64")}' ;;\n  *) printf '%s\\n' 'refs/tags/v2026.10.21\tcommit\t${releasedSha}' ;;\nesac\n`);
    chmodSync(gh, 0o755);
    process.env.PATH = `${root}:${beforePath}`;
    writeFileSync(path, caller);
    assert.equal(runReleaseCaller(path, () => assert.fail("unexpected error")), true);
    const moduleUrl = new URL("../scripts/release-caller.ts", import.meta.url).href;
    releaseCallerMain([process.execPath, new URL(moduleUrl).pathname, path], moduleUrl);
    releaseCallerMain([process.execPath, new URL(moduleUrl).pathname, "--write-metadata", output], moduleUrl);
    assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), { repository: "unbraind/pm-ops", tags: { "v2026.10.21": releasedSha }, workflows: { [releasedSha]: noTagDispatch } });
    const renewed = readFileSync(output, "utf8");
    writeFileSync(gh, "#!/bin/sh\nexit 7\n");
    const renew = (target: string) => releaseCallerMain([process.execPath, new URL(moduleUrl).pathname, "--write-metadata", target], moduleUrl);
    const warning = t.mock.method(console, "error", () => {});
    renew(output);
    assert.equal(readFileSync(output, "utf8"), renewed, "an outage keeps the list, so the release goes on");
    assert.match(String(warning.mock.calls[0].arguments[0]), /kept the list in .*, because the releases could not be read \(.+\)$/);
    assert.throws(() => renew(join(root, "new.json")), /Command failed/);
    writeFileSync(gh, `#!/bin/sh\nprintf '%s\\n' 'refs/tags/v2026.10.21\ttree\t${releasedSha}'\n`);
    assert.throws(() => renew(output), /Cannot verify canonical release tag/, "an answer that is not valid is no outage");
    writeFileSync(gh, `#!/bin/sh\ncase "$*" in\n  *contents/*) printf '%s\\n' '${Buffer.from(baseCallee).toString("base64")}' ;;\n  *) printf '%s\\n' 'refs/tags/v2026.10.21\tcommit\t${releasedSha}' ;;\nesac\n`);
    assert.throws(() => renew(root), /EISDIR/, "a list that cannot be written is no outage");
    writeFileSync(gh, "#!/bin/sh\nexit 7\n");
    assert.equal(runReleaseCaller(path, () => {}), true);
  } finally {
    process.env.PATH = beforePath;
    rmSync(root, { recursive: true, force: true });
  }
});

test("PM_OPS_OFFLINE defers the shared default resolver in the checker and CLI without fetching", () => {
  const sha = "a".repeat(40), tag = "v2099.12.25";
  const newest = caller.replace(releasedSha, sha).replace("v2026.10.21", tag);
  const root = mkdtempSync(join(tmpdir(), "offline-deferral-"));
  const previous = process.env.PM_OPS_OFFLINE;
  api.setTags({ [tag]: sha });
  try {
    process.env.PM_OPS_OFFLINE = "1";
    const pending = inspectReleaseCaller(newest);
    assert.equal(pending.status, "unverified-offline", "offline mode must defer rather than verify a newest pin");
    assert.match(pending.errors[0], /unverified-offline/);
    assert.ok(checkReleaseCaller(newest).some(error => error.includes("unverified-offline")));
    const path = join(root, "release.yml");
    writeFileSync(path, newest);
    const lines: string[] = [];
    assert.equal(runReleaseCaller(path, line => lines.push(line)), undefined);
    assert.match(lines[0], /unverified-offline/);
    const moduleUrl = new URL("../scripts/release-caller.ts", import.meta.url).href;
    assert.throws(() => releaseCallerMain([process.execPath, new URL(moduleUrl).pathname, "--online", path], moduleUrl),
      { code: "invalid_input", reason: "unreadable" }, "the removed --online flag must no longer be filtered out of the path argument");
  } finally {
    if (previous === undefined) delete process.env.PM_OPS_OFFLINE;
    else process.env.PM_OPS_OFFLINE = previous;
    api.setTags(canonical);
    rmSync(root, { recursive: true, force: true });
  }
});

test("release caller accepts the rendered template and refuses embedded copies, malformed YAML and unsafe triggers", () => {
  assert.deepEqual(checkReleaseCaller(caller), []);
  const bad = ["jobs: [", "null", "jobs: []", "jobs: null", "jobs: { release: null }", "jobs: { release: { uses: wrong } }", caller.replace("contents: write", "contents: read"), caller.replace("permissions: {}", "permissions: null"), caller.replace("permissions: {}", "permissions: write-all"), caller.replace("permissions: {}", "permissions: { contents: write }"), caller.replace("      contents: write", "      packages: write\n      contents: write"), caller.replace(releasedSha, "0".repeat(40)), caller + "env: { PRIVATE_LOGIC: true }\n", caller.replace("  schedule:", "  pull_request:\n  schedule:"), caller.replace("  workflow_dispatch:", ""), caller.replace("    permissions:", "    secrets: inherit\n    permissions:"), caller.replace("    permissions:", "    with: { pm-ops-version: 2026.10.19 }\n    permissions:"), caller.replace(" # v2026.10.21", ""), caller.replace("permissions: {}", "permissions: {}\npermissions: {}")];
  for (const source of bad) assert.ok(checkReleaseCaller(source).length > 0, source);
  assert.ok(checkReleaseCaller(readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8")).length > 0);
});

test("release-caller CLI and pm-ops policy check report real package files", async () => {
  const root = mkdtempSync(join(tmpdir(), "release-caller-"));
  const previousExit = process.exitCode;
  try {
    mkdirSync(join(root, ".github/workflows"), { recursive: true });
    const path = join(root, ".github/workflows/release.yml");
    writeFileSync(path, caller);
    const lines: string[] = [];
    assert.equal(runReleaseCaller(path, line => lines.push(line)), true);
    releaseCallerMain([process.execPath, new URL(import.meta.url).pathname], new URL("../scripts/release-caller.ts", import.meta.url).href);
    const moduleUrl = new URL("../scripts/release-caller.ts", import.meta.url).href;
    releaseCallerMain([process.execPath, new URL(moduleUrl).pathname, path], moduleUrl);
    const originalCwd = process.cwd();
    try {
      process.chdir(root);
      releaseCallerMain([process.execPath, new URL(moduleUrl).pathname], moduleUrl);
    } finally { process.chdir(originalCwd); }
    const ext = await createExtensionTestHarness(extension, { capabilities: ["commands", "renderers", "schema", "parser", "services"] });
    const policy = join(root, "policy.json");
    writeFileSync(policy, JSON.stringify({ checks: [{ id: "release-caller", severity: "error" }] }));
    /** Read one actual policy result through the real SDK dispatch engine. */
    const check = async () => runCmd<{ repos: { checks: { pass: boolean; message: string }[] }[] }>(ext, "ops policy", { repos: [root], policy });
    assert.equal((await check()).repos[0].checks[0].pass, true);
    writeFileSync(path, caller.replace(releasedSha, "f".repeat(40)));
    assert.equal(runReleaseCaller(path, line => lines.push(line)), false);
    assert.equal((await check()).repos[0].checks[0].pass, false);
    writeFileSync(path, "jobs: {}");
    assert.equal(runReleaseCaller(path, line => lines.push(line)), false);
    assert.ok(lines.some(line => line.includes("exactly one")));
    releaseCallerMain([process.execPath, new URL(moduleUrl).pathname, path], moduleUrl);
    assert.equal(process.exitCode, 1);
    assert.equal((await check()).repos[0].checks[0].pass, false);
    rmSync(path);
    assert.match((await check()).repos[0].checks[0].message, /missing/);
    assert.throws(() => runReleaseCaller(path, () => {}), { code: "invalid_input", reason: "unreadable" });
  } finally {
    process.exitCode = previousExit;
    rmSync(root, { recursive: true, force: true });
  }
});


test("newest-release pins resolve online by default in the checker, CLI and real SDK policy; fork-only pins are refused", async () => {
  const sha = "e".repeat(40), tag = "v2099.10.19";
  const newest = caller.replace(releasedSha, sha).replace("v2026.10.21", tag);
  const root = mkdtempSync(join(tmpdir(), "newest-release-"));
  api.setTags({ ...canonical, [tag]: sha });
  try {
    assert.deepEqual(inspectReleaseCaller(newest), { status: "verified", errors: [] });
    assert.deepEqual(checkReleaseCaller(newest), []);
    mkdirSync(join(root, ".github/workflows"), { recursive: true });
    const path = join(root, ".github/workflows/release.yml"), policy = join(root, "policy.json");
    writeFileSync(path, newest);
    writeFileSync(policy, JSON.stringify({ checks: [{ id: "release-caller", severity: "error" }] }));
    const ext = await createExtensionTestHarness(extension, { capabilities: ["commands", "renderers", "schema", "parser", "services"] });
    /** Dispatch the policy through the actual SDK against real package files. */
    const check = () => runCmd<{ repos: { checks: { pass: boolean; status: string }[] }[]; summary: { passed: number; failed: number } }>(ext, "ops policy", { repos: [root], policy, strict: true });
    assert.equal(runReleaseCaller(path, () => assert.fail("unexpected diagnostic")), true);
    assert.deepEqual((await check()).repos[0].checks[0].status, "verified");
    assert.equal(inspectReleaseCaller(newest.replace(sha, "f".repeat(40))).status, "refused");
    api.setTags({});
    assert.equal(inspectReleaseCaller(caller).status, "refused", "online evidence overrides a known snapshot pin");
    api.setTags(null);
    const pending = inspectReleaseCaller(newest);
    assert.equal(pending.status, "unverified-offline");
    assert.match(pending.errors[0], /unverified-offline/);
    const lines: string[] = [];
    assert.equal(runReleaseCaller(path, line => lines.push(line)), undefined);
    assert.match(lines[0], /unverified-offline/);
    const before = process.exitCode;
    const moduleUrl = new URL("../scripts/release-caller.ts", import.meta.url).href;
    releaseCallerMain([process.execPath, new URL(moduleUrl).pathname, path], moduleUrl);
    assert.equal(process.exitCode, before);
    const policyResult = await check();
    assert.equal(policyResult.repos[0].checks[0].status, "unverified-offline");
    assert.equal(policyResult.repos[0].checks[0].pass, false);
    assert.deepEqual(policyResult.summary, { total: 1, passed: 0, failed: 0, by_severity: { error: 0, warning: 0, info: 0 } });
    assert.deepEqual(inspectReleaseCaller(caller), { status: "verified", errors: [] });
    assert.equal(inspectReleaseCaller(caller.replace(releasedSha, sha)).status, "refused");
  } finally {
    api.setTags(canonical);
    rmSync(root, { recursive: true, force: true });
  }
});

test("public API fallback supports GITHUB_TOKEN and anonymous reads without gh and peels annotated tags", () => {
  const previous = { GH_TOKEN: process.env.GH_TOKEN, GITHUB_TOKEN: process.env.GITHUB_TOKEN };
  const tagSha = "b".repeat(40);
  api.setTags(null);
  try {
    writeFileSync(api.curl, `#!/bin/sh
cat > "$CANONICAL_TAG_FIXTURE.headers"
case "$*" in
  *matching-refs/tags/*) printf '%s' '[{"ref":"refs/tags/v2026.10.21","object":{"type":"tag","sha":"${tagSha}"}}]' ;;
  *git/tags/${tagSha}*) printf '%s' '{"object":{"type":"commit","sha":"${releasedSha}"}}' ;;
  *) exit 8 ;;
esac
`);
    delete process.env.GH_TOKEN;
    process.env.GITHUB_TOKEN = "synthetic-token";
    assert.deepEqual(fetchCanonicalReleaseTags(), canonical);
    assert.deepEqual(checkReleaseCaller(caller), []);
    assert.equal(readFileSync(api.refs + ".headers", "utf8"), "Authorization: Bearer synthetic-token\n");
    delete process.env.GITHUB_TOKEN;
    assert.deepEqual(fetchCanonicalReleaseTags(), canonical);
    assert.equal(readFileSync(api.refs + ".headers", "utf8"), "");
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    writeFileSync(api.curl, "#!/bin/sh\nexit 7\n");
    api.setTags(canonical);
  }
});


test("a failed lookup says why, and the token goes to api.github.com only", () => {
  api.setTags(null);
  try {
    writeFileSync(api.curl, `#!/bin/sh\nprintf '%s\\n' "$*" > "$CANONICAL_TAG_FIXTURE.arguments"\necho 'curl: (6) Could not resolve host: api.github.com' >&2\nexit 6\n`);
    const unknown = caller.replace(releasedSha, "e".repeat(40)).replace("v2026.10.21", "v2099.12.25");
    const result = inspectReleaseCaller(unknown);
    assert.equal(result.status, "unverified-offline");
    assert.match(result.errors[0], /retry online to verify SHA provenance \(curl: \(6\) Could not resolve host: api\.github\.com\)$/);
    rmSync(api.refs + ".arguments");
    for (const path of ["https://example.org/x", "//example.org/x", "http://api.github.com/x"]) assert.throws(() => readGitHubApi(path), /Only paths of api\.github\.com/);
    assert.equal(existsSync(api.refs + ".arguments"), false, "curl never starts for another host");
    assert.match(inspectReleaseCaller(unknown, () => { throw new Error("first line\nsecond line"); }).errors[0], /provenance \(first line\)$/);
    assert.match(inspectReleaseCaller(unknown, () => { throw new Error(""); }).errors[0], /provenance$/);
    for (const thrown of ["a text", null, undefined, { code: 1 }]) {
      assert.match(inspectReleaseCaller(unknown, () => { throw thrown; }).errors[0], new RegExp(`provenance \\(${String(thrown).replace(/[[\]]/g, "\\$&")}\\)$`), "a supplied lookup can throw anything");
    }
  } finally {
    writeFileSync(api.curl, "#!/bin/sh\nexit 7\n");
    api.setTags(canonical);
  }
});

test("each release renews the bundled list of releases", () => {
  const release = parse(readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8")) as { jobs: { release: { with: Record<string, string> } } };
  const { scripts, files } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string>; files: string[] };
  const inputs = release.jobs.release.with;
  assert.match(scripts[inputs["prepare-script"]], /release-caller\.ts --write-metadata release-metadata\.json$/);
  assert.equal(inputs["release-files"], "release-metadata.json");
  assert.ok(files.includes("release-metadata.json"));
});

/** Install a gh stub whose response exceeds the subprocess capture ceiling. */
function writeOverflowingGh(root: string): void {
  const gh = join(root, "gh");
  writeFileSync(gh, `#!/bin/sh\nexec "${process.execPath}" -e "process.stdout.write('x'.repeat(${CAPTURE_LIMIT + 1024 * 1024}))"\n`);
  chmodSync(gh, 0o755);
}

test("canonical API capture overflow refuses without curl or bundled-metadata approval", () => {
  const root = mkdtempSync(join(tmpdir(), "release-api-overflow-"));
  const beforePath = process.env.PATH;
  try {
    writeOverflowingGh(root);
    process.env.PATH = `${root}:${beforePath}`;
    assert.throws(() => fetchCanonicalReleaseTags(), CaptureRefusal);
    const result = inspectReleaseCaller(caller);
    assert.equal(result.status, "refused"); assert.match(result.errors[0], /output_limit:.*Reduce or paginate/);
    assert.doesNotMatch(result.errors[0], /ENOBUFS/);
  } finally { process.env.PATH = beforePath; rmSync(root, { recursive: true, force: true }); }
});


test("new canonical workflow pins require checks-read while audited legacy pins may omit it", () => {
  const sha = "e".repeat(40), tag = "v2099.01.01";
  const source = caller.replace(releasedSha, sha).replace("v2026.10.21", tag);
  const resolve = () => ({ [tag]: sha });
  assert.equal(inspectReleaseCaller(source, resolve).status, "verified");
  assert.match(inspectReleaseCaller(source.replace("      checks: read\n", ""), resolve).errors.join(" "), /checks: read/);
  assert.equal(inspectReleaseCaller(caller.replace("      checks: read\n", "")).status, "verified");
  const legacySha = "c282fa9d8297d431dc6366081bad59efb668b2be";
  const legacy = caller.replace(releasedSha, legacySha).replace("v2026.10.21", "v2026.11.05").replace("      checks: read\n", "");
  assert.equal(inspectReleaseCaller(legacy, () => ({ "v2026.11.05": legacySha })).status, "verified");
});

test("missing checks-read refuses before offline provenance deferral without contacting the resolver", () => {
  const source = caller.replace(releasedSha, "e".repeat(40)).replace("v2026.10.21", "v2099.01.01");
  let calls = 0;
  /** An unavailable transport must never conceal an independently invalid caller. */
  const offline = () => { calls++; throw new Error("synthetic offline transport"); };
  const result = inspectReleaseCaller(source.replace("      checks: read\n", ""), offline);
  assert.equal(result.status, "refused");
  assert.match(result.errors.join(" "), /checks: read/);
  assert.equal(calls, 0);
  assert.equal(inspectReleaseCaller(source, offline).status, "unverified-offline");
  assert.equal(inspectReleaseCaller(caller.replace("      checks: read\n", ""), offline).status, "verified");
});

test("offline CLI rejects missing checks-read while preserving valid deferral and legacy callers", () => {
  const root = mkdtempSync(join(tmpdir(), "offline-caller-permissions-"));
  try {
    const path = join(root, "release.yml");
    const current = caller.replace(releasedSha, "e".repeat(40)).replace("v2026.10.21", "v2099.01.01");
    for (const fixture of [
      { source: current.replace("      checks: read\n", ""), exit: 1, diagnostic: /checks: read/ },
      { source: current, exit: 0, diagnostic: /unverified-offline/ },
      { source: caller.replace("      checks: read\n", ""), exit: 0, diagnostic: /^$/ },
    ]) {
      writeFileSync(path, fixture.source);
      const result = spawnSync(process.execPath, [new URL("../scripts/release-caller.ts", import.meta.url).pathname, path], {
        encoding: "utf8", env: { ...process.env, PM_OPS_OFFLINE: "1" },
      });
      assert.equal(result.status, fixture.exit, result.stdout + result.stderr);
      assert.match(result.stderr, fixture.diagnostic);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("tag continuation callers preserve repository and approval gates and accept the automated dispatch", () => {
  const opted = caller;
  for (const file of ["../templates/release-caller.yml", "../.github/workflows/release.yml"]) {
    assert.match(readFileSync(new URL(file, import.meta.url), "utf8"), /publication-commit:[\s\S]*?type: string\s+required: false/);
  }
  const enabled = "${{ github.repository == 'example/package' && vars.PM_RELEASE_APPROVED == 'true' }}";
  assert.deepEqual(checkReleaseCaller(withCallerInput(opted, "release-enabled", enabled), canonical), []);
  for (const source of [replaceFixtureOnce(opted, "type: string", "type: boolean"), replaceFixtureOnce(opted, "required: false", "required: true"),
    replaceFixtureOnce(opted, "required: false", "default: main"),
    withCallerInput(opted, "release-enabled", "${{ github.ref_name == 'main' }}"),
    withCallerInput(opted, "release-enabled", "${{ github['ref'] == 'refs/heads/main' }}"),
    withCallerInput(opted, "release-enabled", "${{ github.repository == 'example/package' && github.ref_name == 'main' }}")]) {
    assert.equal(inspectReleaseCaller(source, () => canonical).status, "refused");
  }
  for (const optional of ["", "        default: ''"]) assert.deepEqual(checkReleaseCaller(replaceFixtureOnce(opted, "        required: false", optional), canonical), []);
  const tagGate = "(github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/v'))";
  assert.deepEqual(checkReleaseCaller(withCallerInput(opted, "release-enabled", enabled.replace(" }}", " && " + tagGate + " }}")), canonical), []);
  const guarded = withCallerInput(opted, "release-enabled", fullMainGuard);
  const narrowed = inspectReleaseCaller(guarded, () => canonical);
  assert.equal(narrowed.status, "verified");
  assert.match(narrowed.notes?.join("\n") ?? "", mainOnly);
});

test("a missing publication-commit declaration keeps the pin valid and notes the lost capability", () => {
  const sha = "e".repeat(40), tag = "v2099.01.01";
  const current = replaceFixtureOnce(replaceFixtureOnce(caller, releasedSha, sha), "v2026.10.21", tag);
  const resolveTags = () => ({ ...canonical, [tag]: sha });
  const githubOnly = withCallerInput(withCallerInput(current, "npm-publish", false),
    "release-enabled", fullMainGuard);
  for (const [name, source, expected, notes] of [
    ["new pin with dispatch input", current, "verified", []],
    ["new pin with missing dispatch input", replaceFixtureOnce(current, "      publication-commit:", "      other-input:"), "verified",
      [movedMain]],
    ["GitHub-only caller with main-only approval", githubOnly, "verified", [mainOnly]],
    ["GitHub-only caller with a missing dispatch declaration", replaceFixtureOnce(githubOnly, "      publication-commit:", "      other-input:"), "verified",
      [movedMain, mainOnly]],
    ["audited pin with missing dispatch input", replaceFixtureOnce(caller, "      publication-commit:", "      other-input:"), "verified", [movedMain]],
  ] as const) {
    const result = inspectReleaseCaller(source, resolveTags);
    assert.equal(result.status, expected, name);
    assert.equal(result.notes?.length ?? 0, notes.length, name);
    notes.forEach((note, index) => assert.match(result.notes?.[index] ?? "", note, name));
  }
  for (const [name, source] of [
    ["a boolean publication-commit", replaceFixtureOnce(current, "type: string", "type: boolean")],
    ["a required publication-commit", replaceFixtureOnce(current, "required: false", "required: true")],
    ["a publication-commit with a default value", replaceFixtureOnce(current, "required: false", "required: false\n        default: main")],
    ["a non-mapping publication-commit declaration", replaceFixtureOnce(current, [
      "      publication-commit:",
      "        description: Protected merge SHA supplied by automated tag continuation",
      "        type: string",
      "        required: false",
    ].join("\n"), "      publication-commit: null")],
  ] as const) {
    const result = inspectReleaseCaller(source, resolveTags);
    assert.equal(result.status, "refused", name);
    assert.match(result.errors.join("\n"), /publication-commit must be an optional string without a default value/, name);
  }
});

test("metadata records the actual deployed workflow capabilities, not textual mentions", () => {
  for (const [name, source, expected] of [
    ["no reusable file", null, null],
    ["old callee", baseCallee, noTagDispatch],
    ["comment mentions the exact expression", nativeCallee + "    # PUBLICATION_COMMIT: ${{ github.event.inputs.publication-commit }}\n",
      { ...noTagDispatch, checksRead: true, nativeNode: true }],
    ["an unused call input and incidental text", "on: { workflow_call: { inputs: { publication-commit: {} } } }\nname: publication-commit\n", noTagDispatch],
    ["workflow-level check permission alone", baseCallee + "permissions: { checks: read }\n", { ...noTagDispatch, checksRead: true }],
    ["native runtime alone", baseCallee + "jobs: { release: { steps: [{ run: node dist/continuation-runtime.js }] } }\n", { ...noTagDispatch, nativeNode: true }],
    ["expression bound only in an unrelated job", baseCallee + "jobs:\n  unrelated:\n" + dispatchBinding, noTagDispatch],
    ["an unrelated publication value", nativeCallee + dispatchBinding + "  release: { env: { PUBLICATION_COMMIT: publication-commit } }\n",
      { ...noTagDispatch, checksRead: true, nativeNode: true }],
    ["a real dispatch read", continuationCallee, { tagDispatch: true, checksRead: true, nativeNode: true }],
  ] as const) {
    const sha = "a".repeat(40);
    let reads = 0;
    const deployed = deriveWorkflowCapabilities({ "v2026.12.03": sha, "v2026.12.03-2": sha }, () => { reads++; return source; });
    assert.deepEqual(deployed, { [sha]: expected }, name);
    assert.equal(reads, 1, name);
  }
  const known = "a".repeat(40), missing = "b".repeat(40), fresh = "c".repeat(40), read: string[] = [];
  assert.deepEqual(deriveWorkflowCapabilities({ "v2026.12.01": known, "v2026.12.02": missing, "v2026.12.03": fresh },
    sha => { read.push(sha); return baseCallee; }, { [known]: { ...noTagDispatch, nativeNode: true }, [missing]: null }),
  { [known]: { ...noTagDispatch, nativeNode: true }, [missing]: null, [fresh]: noTagDispatch });
  assert.deepEqual(read, [fresh], "a commit read before never changes");
  assert.throws(() => workflowCapabilities("jobs: ["), /invalid YAML/);
  assert.throws(() => workflowCapabilities("on: push"), /not a reusable workflow/);
});

test("the bundled catalog covers every canonical tag and agrees with audited capability boundaries", () => {
  const shas = Object.values(metadata.tags);
  assert.deepEqual(Object.keys(metadata.workflows).sort(), [...new Set(shas)].sort());
  // These are the first deployed SHA in each capability band, verified against
  // daily-release.yml at the tagged commits rather than the generated catalog.
  const boundaries = [
    ["v2026.07.06", null],
    ["v2026.10.21", noTagDispatch],
    ["v2026.11.11", { ...noTagDispatch, checksRead: true, nativeNode: true }],
    ["v2026.12.03", { tagDispatch: true, checksRead: true, nativeNode: true }],
  ] as const;
  const catalog: Record<string, unknown> = metadata.workflows;
  const tags = Object.keys(metadata.tags);
  assert.ok(boundaries.every(([tag]) => tags.includes(tag)));
  for (const [index, [tag, expected]] of boundaries.entries()) {
    const next = index + 1 < boundaries.length ? tags.indexOf(boundaries[index + 1][0]) : tags.length;
    for (const sha of shas.slice(tags.indexOf(tag), next)) assert.deepEqual(catalog[sha], expected, sha);
  }
});

test("dispatch syntax is checked before any legacy allowance", () => {
  for (const [value, error] of [
    [null, undefined], [{}, undefined], [{ inputs: {} }, undefined],
    [true, /workflow_dispatch must be a mapping/], [[], /workflow_dispatch must be a mapping/],
    [{ inputs: true }, /workflow_dispatch inputs must be a mapping/],
    [{ inputs: [] }, /workflow_dispatch inputs must be a mapping/],
    [{ inputs: null }, /workflow_dispatch inputs must be a mapping/],
  ] as const) {
    for (const pin of [caller, caller.replace(releasedSha, "dc317700e79eaf4865b98588a6004a6dd8395544").replace("v2026.10.21", "v2026.12.04")]) {
      const tags = { ...canonical, "v2026.12.04": "dc317700e79eaf4865b98588a6004a6dd8395544" };
      const doc = parseDocument(pin);
      doc.setIn(["on", "workflow_dispatch"], value);
      doc.deleteIn(["jobs", "release", "with"]);
      const result = inspectReleaseCaller(doc.toString(), () => tags);
      assert.equal(result.status, error ? "refused" : "verified", JSON.stringify(value));
      if (error) assert.match(result.errors.join("\n"), error);
    }
  }
});

test("static callers accept main-only with optional approval checks but no other ref check or duplicates", async t => {
  const tagGate = "(github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/v'))";
  const modern = caller.replace(releasedSha, "dc317700e79eaf4865b98588a6004a6dd8395544").replace("v2026.10.21", "v2026.12.04");
  const tags = { ...canonical, "v2026.12.04": "dc317700e79eaf4865b98588a6004a6dd8395544" };
  const pins = [caller.replace("      publication-commit:", "      other-input:"), modern, withCallerInput(modern, "npm-publish", false)];
  const mixedRef = "main-only cannot be combined with another ref check";
  for (const [name, parts, invalid] of [
    ["bare main-only", [mainGuard], undefined],
    ["main-only with approval", [mainGuard, approvalGuard], undefined],
    ["main-only with repository", [repositoryGuard, mainGuard], undefined],
    ["mixed ref guards with repository", [repositoryGuard, tagGate, mainGuard], mixedRef],
    ["mixed ref guards with both checks", [repositoryGuard, approvalGuard, tagGate, mainGuard], mixedRef],
    ["duplicate approval on main-only", [mainGuard, approvalGuard, approvalGuard], approvalGuard],
  ] as const) {
    await t.test(name, () => {
      for (const pin of pins) {
        const inspect = (operands: readonly string[]) => {
          const source = withCallerInput(pin, "release-enabled", "${{ " + operands.join(" && ") + " }}");
          return inspectReleaseCaller(source, () => tags);
        };
        const result = inspect(parts);
        assert.equal(result.status, invalid === undefined ? "verified" : "refused");
        if (invalid === undefined) assert.match(result.notes?.join("\n") ?? "", mainOnly);
        else assert.ok(result.errors.some(error => error.includes("release-enabled rejects operand " + JSON.stringify(invalid))), result.errors.join("\n"));
        // Removing the extra copy must be enough to verify this otherwise valid guard.
        const uniqueParts = [...new Set<string>(parts)];
        if (uniqueParts.length !== parts.length) assert.equal(inspect(uniqueParts).status, "verified");
      }
    });
  }
});

test("the caller contract accepts exactly the shapes the pinned callee runs", () => {
  const http = readFileSync(new URL("./fixtures/release-caller-legacy-http.yml", import.meta.url), "utf8");
  const ado = readFileSync(new URL("./fixtures/release-caller-canonical-ado.yml", import.meta.url), "utf8");
  const httpSha = "e5c9fd92c1877e70a66f8c61eee467f825cce475", httpTag = "v2026.11.27";
  const continuationSha = "dc317700e79eaf4865b98588a6004a6dd8395544", continuationTag = "v2026.12.04";
  const oldShapeAtContinuationPin = http.replace(httpSha, continuationSha).replace("# " + httpTag, "# " + continuationTag);
  const resolve = () => ({ [httpTag]: httpSha, [continuationTag]: continuationSha });
  const canonicalGuard = "      release-enabled: ${{ vars.PM_RELEASE_APPROVED == 'true' && (github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/v')) }}";
  const movedMain = "moved-main continuation is unavailable for this caller: it declares no publication-commit workflow_dispatch input; adopting the released caller template opts in";
  const mainOnly = "tag continuation is disabled for this caller: its main-only release-enabled guard refuses a bot tag dispatch, which is narrower than the main-or-release-tag guard";
  for (const [name, source, status, notes, error] of [
    ["legacy callee with the old caller shape", http, "verified", [movedMain, mainOnly]],
    ["pre-tag native callee with missing checks-read", http.replace("      checks: read\n", ""), "refused", [], /must grant checks: read/],
    ["pre-tag native callee with Node 20", withCallerInput(http, "node-version", "20"), "refused", [], /Node.js 22.18.0/],
    ["pre-tag native callee with a case-variant Node input", withCallerInput(http, "Node-Version", "20"), "refused", [], /Node.js 22.18.0/],
    ["pre-tag native callee with a null Node input", withCallerInput(http, "node-version", null), "refused", [], /node-version must be a string/],
    ["pre-tag native callee with a dynamic Node input", withCallerInput(http, "node-version", "${{ inputs.node-version }}"), "refused", [], /node-version must be a literal selector/],
    ["a canonical release without the reusable workflow", http.replace(httpSha, "c3af218f2f052cc4fddb3e84ef87974c58283be7").replace(httpTag, "v2026.10.19"),
      "refused", [], /no reusable daily-release.yml/],
    ["continuation callee with the old caller shape", oldShapeAtContinuationPin, "verified", [movedMain, mainOnly]],
    ["continuation callee with the canonical caller shape", ado, "verified", []],
    ["publication-commit with a default value", replaceFixtureOnce(ado, "        required: false", "        required: false\n        default: main"), "refused", [], /publication-commit must be an optional string without a default value/],
    ["publication-commit that is not a string", replaceFixtureOnce(ado, "type: string", "type: boolean"), "refused", [], /publication-commit must be an optional string without a default value/],
    ["publication-commit that is required", replaceFixtureOnce(ado, "        required: false", "        required: true"), "refused", [], /publication-commit must be an optional string without a default value/],
    ["a ref guard wider than main", replaceFixtureOnce(ado, canonicalGuard, "      release-enabled: ${{ github.ref_name == 'main' }}"), "refused", [], /release-enabled rejects operand/],
    ["a weakened approval-variable check", replaceFixtureOnce(ado, canonicalGuard, "      release-enabled: ${{ vars.PM_RELEASE_APPROVED == 'false' }}"), "refused", [], /release-enabled rejects operand/],
    ["an unpinned reusable workflow reference", ado.replace(continuationSha + " ", "main "), "refused", [], /full commit SHA/],
    ["a zero placeholder SHA", ado.replace(continuationSha, "0".repeat(40)), "refused", [], /full commit SHA/],
    ["a fork-only SHA", ado.replace(continuationSha, "f".repeat(40)), "refused", [], /exact canonical pm-ops release tag/],
  ] as const) {
    const result = inspectReleaseCaller(source, resolve);
    assert.equal(result.status, status, name + ": " + result.errors.join("; "));
    assert.deepEqual(result.notes ?? [], notes, name);
    if (error !== undefined) assert.match(result.errors.join("\n"), error, name);
  }
});

test("metadata refresh reads each callee through the documented transport pair", () => {
  const preWorkflowSha = "a".repeat(40), fallbackSha = "b".repeat(40), curlMissingSha = "c".repeat(40);
  const brokenSha = "d".repeat(40), unknownSha = "e".repeat(40), continuationSha = "f".repeat(40);
  const root = mkdtempSync(join(tmpdir(), "legacy-callee-fetch-"));
  const previousPath = process.env.PATH;
  try {
    const gh = join(root, "gh"), curl = join(root, "curl");
    const content = [baseCallee, continuationCallee].map(source => JSON.stringify({ content: Buffer.from(source).toString("base64") }));
    writeFileSync(gh, `#!/bin/sh
case "$*" in
  *\\?ref=${preWorkflowSha}*) printf '%s\\n' '{"message":"Not Found","status":404}'; exit 1 ;;
  *) printf '%s\\n' '{"message":"Server Error","status":500}'; exit 1 ;;
esac
`);
    writeFileSync(curl, `#!/bin/sh
cat > "$CALLEE_READ_HEADERS"
case "$*" in
  *\\?ref=${curlMissingSha}*) printf '%s\\n' 'curl: (22) The requested URL returned error: 404' >&2; exit 22 ;;
  *\\?ref=${brokenSha}*) printf '%s\\n' '{"content":null}' ;;
  *\\?ref=${continuationSha}*) printf '%s\\n' '${content[1]}' ;;
  *\\?ref=${fallbackSha}*) printf '%s\\n' '${content[0]}' ;;
  *) exit 7 ;;
esac
`);
    chmodSync(gh, 0o755);
    chmodSync(curl, 0o755);
    process.env.PATH = `${root}:${previousPath}`;
    const headers = join(root, "headers");
    process.env.CALLEE_READ_HEADERS = headers;
    assert.deepEqual(deriveWorkflowCapabilities({
      "v2026.10.01": preWorkflowSha, "v2026.05.01": fallbackSha, "v2026.12.03": continuationSha, "v2026.10.02": curlMissingSha,
    }), {
      [preWorkflowSha]: null,
      [fallbackSha]: noTagDispatch,
      [curlMissingSha]: null,
      [continuationSha]: { tagDispatch: true, checksRead: true, nativeNode: true },
    });
    const tag = "v2099.01.01";
    for (const [sha, status, diagnostic] of [
      [preWorkflowSha, "refused", /no reusable daily-release.yml/],
      [curlMissingSha, "refused", /no reusable daily-release.yml/],
      [unknownSha, "unverified-offline", /canonical daily-release.yml could not be read/],
      [continuationSha, "verified", /^$/],
    ] as const) {
      const pin = caller.replace(releasedSha, sha).replace("v2026.10.21", tag);
      const result = inspectReleaseCaller(pin, () => ({ [tag]: sha }));
      assert.equal(result.status, status);
      assert.match(result.errors.join("\n"), diagnostic);
    }
    assert.throws(() => deriveWorkflowCapabilities({ "v2026.10.03": brokenSha }), /unavailable/);
    assert.throws(() => deriveWorkflowCapabilities({ "v2026.10.04": unknownSha }), /Command failed/);
    // The public fallback forwards the same credential as the tag enumeration.
    const previousToken = { GH_TOKEN: process.env.GH_TOKEN, GITHUB_TOKEN: process.env.GITHUB_TOKEN };
    try {
      process.env.GH_TOKEN = "synthetic-token";
      assert.deepEqual(deriveWorkflowCapabilities({ "v2026.05.01": fallbackSha }), { [fallbackSha]: noTagDispatch });
      assert.equal(readFileSync(headers, "utf8"), "Authorization: Bearer synthetic-token\n");
      for (const key of ["GH_TOKEN", "GITHUB_TOKEN"]) delete process.env[key];
      assert.deepEqual(deriveWorkflowCapabilities({ "v2026.05.01": fallbackSha }), { [fallbackSha]: noTagDispatch });
      assert.equal(readFileSync(headers, "utf8"), "");
    } finally {
      for (const [key, value] of Object.entries(previousToken)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  } finally {
    process.env.PATH = previousPath;
    delete process.env.CALLEE_READ_HEADERS;
    rmSync(root, { recursive: true, force: true });
  }
});


test("metadata refresh refuses an overflowing callee read instead of retrying it", () => {
  const root = mkdtempSync(join(tmpdir(), "callee-overflow-"));
  const previousPath = process.env.PATH;
  try {
    writeOverflowingGh(root);
    process.env.PATH = `${root}:${previousPath}`;
    const sha = "a".repeat(40), tag = "v2099.01.01";
    assert.throws(() => deriveWorkflowCapabilities({ [tag]: sha }), CaptureRefusal);
    const pin = caller.replace(releasedSha, sha).replace("v2026.10.21", tag);
    const result = inspectReleaseCaller(pin, () => ({ [tag]: sha }));
    assert.equal(result.status, "refused");
    assert.match(result.errors[0], /output_limit/);
  } finally {
    process.env.PATH = previousPath;
    rmSync(root, { recursive: true, force: true });
  }
});

test("the caller CLI prints accepted legacy-shape notes as informational lines", () => {
  const sha = "dc317700e79eaf4865b98588a6004a6dd8395544", tag = "v2026.12.04";
  const root = mkdtempSync(join(tmpdir(), "caller-cli-notes-"));
  api.setTags({ [tag]: sha });
  try {
    const source = replaceFixtureOnce(caller.replace(releasedSha, sha).replace("v2026.10.21", tag), [
      "      publication-commit:",
      "        description: Protected merge SHA supplied by automated tag continuation",
      "        type: string",
      "        required: false",
      "",
    ].join("\n"), "");
    const path = join(root, "release.yml");
    writeFileSync(path, source);
    const lines: string[] = [];
    assert.equal(runReleaseCaller(path, line => lines.push(line)), true);
    assert.deepEqual(lines, ["release-caller: moved-main continuation is unavailable for this caller: it declares no publication-commit workflow_dispatch input; adopting the released caller template opts in"]);
  } finally {
    api.setTags(canonical);
    rmSync(root, { recursive: true, force: true });
  }
});

test("metadata refresh fails closed when the callee read cannot run at all", () => {
  const previousPath = process.env.PATH;
  try {
    process.env.PATH = mkdtempSync(join(tmpdir(), "no-callee-reader-"));
    assert.throws(() => deriveWorkflowCapabilities({ "v2026.10.01": "a".repeat(40) }), /ENOENT/);
  } finally {
    process.env.PATH = previousPath;
  }
});

/** Pin a caller at a SHA outside the bundled snapshot and install transports that only record calls. */
function offlineCalleeSpy(root: string, sha: string, tag: string) {
  const log = join(root, "transport-calls");
  for (const command of ["gh", "curl"]) {
    writeFileSync(join(root, command), `#!/bin/sh\nprintf '%s %s\\n' '${command}' "$*" >> '${log}'\nexit 99\n`);
    chmodSync(join(root, command), 0o755);
  }
  const previous = { PATH: process.env.PATH, PM_OPS_OFFLINE: process.env.PM_OPS_OFFLINE };
  process.env.PATH = `${root}:${previous.PATH}`;
  process.env.PM_OPS_OFFLINE = "1";
  return {
    log, source: caller.replace(releasedSha, sha).replace("v2026.10.21", tag),
    restore: () => {
      for (const key of ["PATH", "PM_OPS_OFFLINE"] as const) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("offline inspection verifies from a supplied callee and defers without one, starting no transport", () => {
  const sha = "e".repeat(40), tag = "v2099.01.01";
  const f = offlineCalleeSpy(mkdtempSync(join(tmpdir(), "offline-callee-")), sha, tag);
  try {
    const resolve = () => ({ [tag]: sha });
    let reads = 0;
    const supplied = (expected: string) => { reads++; assert.equal(expected, sha); return continuationCallee; };
    assert.deepEqual(inspectReleaseCaller(f.source, resolve), {
      status: "unverified-offline", errors: ["unverified-offline: canonical daily-release.yml could not be read; retry online to verify the callee"],
    }, "offline without a local or bundled callee keeps the deferred result");
    const transports = () => existsSync(f.log) ? readFileSync(f.log, "utf8") : "";
    assert.equal(transports(), "", "no gh or curl transport may start while offline");
    assert.deepEqual(inspectReleaseCaller(f.source, resolve, supplied), { status: "verified", errors: [] });
    assert.equal(reads, 1);
    assert.match(inspectReleaseCaller(f.source, resolve, () => null).errors.join("\n"), /no reusable daily-release\.yml/);
    assert.match(inspectReleaseCaller(f.source, resolve, () => "jobs: [").errors.join("\n"), /invalid YAML/);
    assert.equal(inspectReleaseCaller(f.source, resolve, () => "on: push").status, "refused");
    assert.equal(transports(), "", "a supplied callee is never replaced by a transport");
  } finally { f.restore(); }
});

test("a supplied callee is consulted only after the exact tag check and never replaces a bundled callee", () => {
  const sha = "e".repeat(40), tag = "v2099.01.01";
  const source = caller.replace(releasedSha, sha).replace("v2026.10.21", tag);
  let reads = 0;
  const supplied = () => { reads++; return continuationCallee; };
  assert.match(inspectReleaseCaller(source, () => ({ [tag]: "f".repeat(40) }), supplied).errors.join("\n"), /must match the exact canonical/);
  assert.equal(inspectReleaseCaller(source, () => { throw new Error("synthetic offline transport"); }, supplied).status, "unverified-offline");
  assert.equal(reads, 0, "a tag mismatch or an unresolved tag never consults the callee");
  assert.deepEqual(inspectReleaseCaller(caller, undefined, supplied), { status: "verified", errors: [] });
  assert.equal(reads, 0, "a bundled callee is used as before");
});
