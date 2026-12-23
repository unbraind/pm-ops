/** Execute review-sensitive workflow fragments and the published migration command. */
import { scratchRemovalOptions } from "./support/scratch.ts";
import { runBashFixture } from "./bash-fixture.ts";
import assert from "node:assert/strict";
import { type SpawnSyncReturns } from "node:child_process";
import { spawnSync } from "../subprocess.ts";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { releaseCallerFixture } from "./canonical-tags-fixture.ts";

/** Read a repository-owned text artifact. */
function read(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

test("OIDC refusal instructions identify the caller workflow and repository", () => {
  const workflow = parse(read(".github/workflows/daily-release.yml")) as {
    jobs: { release: { steps: { name: string; run?: string; env?: Record<string, string> }[] } };
  };
  const step = workflow.jobs.release.steps.find(s => s.name === "Verify npm will accept this workflow's OIDC identity")!;
  const root = mkdtempSync(join(tmpdir(), "release-oidc-guidance-"));
  try {
    writeFileSync(join(root, "package.json"), '{"name":"example-package"}\n');
    writeFileSync(join(root, "curl"), `#!/bin/sh
case "$*" in
  *token/exchange/package/*)
    while [ "$#" -gt 0 ]; do
      if [ "$1" = "-o" ]; then printf '%s' '{"message":"synthetic refusal"}' > "$2"; break; fi
      shift
    done
    printf '403' ;;
  *) printf '%s' '{"value":"synthetic-token"}' ;;
esac
`);
    chmodSync(join(root, "curl"), 0o755);
    for (const filename of ["publish-package.yaml", "release.yml"]) {
      const result = runBashFixture(step.run!, {
        cwd: root, encoding: "utf8", env: {
          ...process.env, PATH: `${root}:${process.env.PATH}`, GITHUB_REPOSITORY: "example-org/example-package",
          CALLER_WORKFLOW: step.env?.CALLER_WORKFLOW === "${{ github.workflow_ref }}"
            ? `example-org/example-package/.github/workflows/${filename}@refs/heads/main` : "",
          ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid/oidc?request=1",
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "synthetic-request-token",
        },
      });
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.ok(result.stdout.includes(`organization 'example-org', repository 'example-package', workflow '${filename}', no environment.`), result.stdout);
    }
  } finally { rmSync(root, scratchRemovalOptions); }
});

const oidcWorkflow = parse(read(".github/workflows/daily-release.yml")) as {
  jobs: Record<string, { steps: { name: string; run: string; "continue-on-error"?: boolean }[] }>;
};
const oidcPreflights = ["request", "release"].map(job => {
  const step = oidcWorkflow.jobs[job].steps.find(step => step.name === "Verify npm will accept this workflow's OIDC identity");
  assert.ok(step, `${job} must have an npm OIDC preflight`);
  return { job, step };
});

test("the request and release jobs use identical npm OIDC preflight scripts", () => {
  assert.equal(oidcPreflights[0].step.run, oidcPreflights[1].step.run);
});

for (const { job, step } of oidcPreflights) {
  const scenarios = [
    { name: "public hit", exchange: "404", metadata: "200", publicHit: true, expected: /Public npm metadata lookup returned HTTP 200.*package is public/ },
    { name: "public unpublished tombstone", exchange: "404", metadata: "200", packageName: "api-types",
      document: { versions: undefined, time: { unpublished: { time: "2020-09-27T15:31:17.123Z", versions: ["1.0.0", "1.0.1"] } } },
      expected: /HTTP 200.*package was unpublished.*Check npm's unpublish policy/ },
    { name: "public empty versions", exchange: "404", metadata: "200", document: { versions: {} },
      expected: /lookup was inconclusive \(HTTP 200.*Retry/ },
    { name: "public wrong package", exchange: "404", metadata: "200", document: { name: "another-package" },
      expected: /lookup was inconclusive \(HTTP 200.*Retry/ },
    { name: "public malformed JSON", exchange: "404", metadata: "200", rawDocument: "<html>registry proxy</html>",
      expected: /lookup was inconclusive \(HTTP 200.*Retry/ },
    { name: "public invalid version manifests", exchange: "404", metadata: "200",
      document: { versions: { "1.0.0": {}, "2.0.0": { name: "another-package", version: "2.0.0", dist: { tarball: "https://registry.npmjs.org/example.tgz" } } } },
      expected: /lookup was inconclusive \(HTTP 200.*Retry/ },
    { name: "public contradictory unpublish record", exchange: "404", metadata: "200",
      document: { time: { unpublished: { time: "2020-09-27T15:31:17.123Z", versions: ["1.0.0"] } } },
      expected: /lookup was inconclusive \(HTTP 200.*Retry/ },
    { name: "public miss", exchange: "404", metadata: "404", expected: /Public npm metadata lookup returned HTTP 404.*first public publish/ },
    { name: "public rate limit", exchange: "404", metadata: "429", expected: /Public npm metadata lookup was inconclusive \(HTTP 429\).*Retry/ },
    { name: "public outage", exchange: "404", metadata: "503", expected: /Public npm metadata lookup was inconclusive \(HTTP 503\).*Retry/ },
    { name: "public redirect", exchange: "404", metadata: "302", expected: /Public npm metadata lookup was inconclusive \(HTTP 302\).*Retry/ },
    { name: "public transfer fails after headers", exchange: "404", metadata: "200", failTransfer: true, expected: /Public npm metadata lookup was inconclusive \(no HTTP result\).*Retry/ },
    { name: "exchange success", exchange: "201", expected: /npm accepted this workflow's identity/ },
    { name: "exchange timeout", exchange: "000", expected: /Could not reach npm.*HTTP 000/ },
    { name: "exchange rate limit", exchange: "429", expected: /Could not reach npm.*HTTP 429/ },
    { name: "exchange outage", exchange: "503", expected: /Could not reach npm.*HTTP 503/ },
    { name: "invalid package path", exchange: "invalid-name", packageName: "@example-org/nested/package",
      expected: /npm package name contains more than one slash/ },
  ];

  for (const scenario of scenarios) {
    test(`${job} OIDC preflight handles ${scenario.name}`, () => {
      assert.equal(step["continue-on-error"], undefined);
      const root = mkdtempSync(join(tmpdir(), "release-oidc-lookup-"));
      try {
        const name = scenario.packageName ?? (job === "request" ? "example-package" : "@example-org/example-package");
        const registryPath = scenario.packageName ?? (job === "request" ? "example-package" : "@example-org%2fexample-package");
        const url = `https://registry.npmjs.org/${registryPath}`;
        writeFileSync(join(root, "package.json"), JSON.stringify({ name }));
        writeFileSync(join(root, "packument"), scenario.rawDocument ?? JSON.stringify({
          name,
          versions: { "1.0.0": { name, version: "1.0.0", dist: { tarball: "https://registry.npmjs.org/example.tgz" } } },
          ...scenario.document,
        }));
        writeFileSync(join(root, "curl"), `#!/bin/sh
: > curl-called
case "$*" in
  *example.invalid*) printf '%s' '{"value":"synthetic-identity"}' ;;
  *token/exchange/package/*)
    printf '%s\\n' "$@" > exchange-args
    if [ "$EXCHANGE_STATUS" = 000 ]; then exit 28; fi
    while [ "$1" != "-o" ]; do shift; done
    printf '%s' '{"message":"OIDC token exchange error - package not found","token":"synthetic-exchange-token"}' > "$2"
    printf '%s' "$EXCHANGE_STATUS" ;;
  *)
    printf '%s\\n' "$@" > public-args
    while [ "$1" != "-o" ]; do shift; done
    cat packument > "$2"
    printf '%s' "$METADATA_STATUS"
    exit "$METADATA_EXIT" ;;
esac
`, { mode: 0o755 });
        const result = runBashFixture(step.run, {
          cwd: root, encoding: "utf8", env: {
            ...process.env, PATH: `${root}:${process.env.PATH}`, GITHUB_REPOSITORY: "example-org/example-package",
            CALLER_WORKFLOW: "example-org/example-package/.github/workflows/publish-package.yaml@refs/heads/main",
            ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid/oidc?request=1",
            ACTIONS_ID_TOKEN_REQUEST_TOKEN: "synthetic-request-token",
            EXCHANGE_STATUS: scenario.exchange === "invalid-name" ? "404" : scenario.exchange,
            METADATA_STATUS: scenario.metadata ?? "",
            METADATA_EXIT: scenario.failTransfer ? "28" : "0",
          },
        });
        const output = result.stdout + result.stderr;
        assert.equal(result.status, scenario.exchange === "201" ? 0 : 1, output);
        assert.match(output, scenario.expected);
        assert.doesNotMatch(output, /synthetic-(?:identity|request-token|exchange-token)/);
        if (scenario.exchange === "invalid-name") {
          assert.throws(() => readFileSync(join(root, "curl-called")), { code: "ENOENT" });
          return;
        }
        const exchangeArgs = readFileSync(join(root, "exchange-args"), "utf8").trimEnd().split("\n");
        assert.ok(exchangeArgs.includes(`https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/${registryPath}`));
        const publicArgs = join(root, "public-args");
        if (scenario.exchange === "404") {
          assert.match(output, /npm OIDC token exchange refused .*\(HTTP 404\)/);
          assert.match(output, /before publication can proceed/);
          assert.doesNotMatch(output, /package not found/);
          const args = readFileSync(publicArgs, "utf8").trimEnd().split("\n");
          const responseFile = args[6];
          assert.ok(responseFile && responseFile !== "/dev/null");
          assert.deepEqual(args, ["-q", "-sS", "--max-time", "30", "--globoff", "-o", responseFile, "-w", "%{http_code}", "--", url]);
          assert.throws(() => readFileSync(responseFile), { code: "ENOENT" });
          if (scenario.publicHit) {
            assert.match(output, /Verify or configure a trusted publisher/);
            assert.match(output, /organization 'example-org', repository 'example-package', workflow 'publish-package.yaml', no environment/);
            assert.doesNotMatch(output, /first public publish/);
          } else {
            assert.doesNotMatch(output, /Verify or configure a trusted publisher/);
            assert.doesNotMatch(output, /The package is public/);
            if (scenario.metadata === "200") assert.doesNotMatch(output, /first public publish/);
          }
        } else {
          assert.throws(() => readFileSync(publicArgs), { code: "ENOENT" });
        }
      } finally { rmSync(root, scratchRemovalOptions); }
    });
  }
}

test("the shared release selector resolves only complete threads from explicitly trusted Bot accounts", () => {
  const trusted = ["sourcery-ai", "cubic-dev-ai", "coderabbitai"];
  /** Build one fetched comment, including unavailable author identities. */
  const comment = (login: string | null, type = "Bot") => ({ author: login === null ? null : { login, __typename: type } });
  const cases = [
    ...trusted.map(login => ({ id: login, isResolved: false, authors: [comment(login)], count: 1 })),
    { id: "trusted-mixed", isResolved: false, authors: trusted.map(login => comment(login)), count: 3 },
    { id: "unknown", isResolved: false, authors: [comment("untrusted-reviewer")], count: 1 },
    { id: "mixed-bots", isResolved: false, authors: [comment(trusted[0]), comment("untrusted-reviewer")], count: 2 },
    { id: "human", isResolved: false, authors: [comment(trusted[0]), comment("reviewer", "User")], count: 2 },
    { id: "trusted-name-human", isResolved: false, authors: [comment(trusted[0], "User")], count: 1 },
    { id: "missing-author", isResolved: false, authors: [comment(trusted[0]), comment(null)], count: 2 },
    { id: "missing-login", isResolved: false, authors: [{ author: { __typename: "Bot" } }], count: 1 },
    { id: "empty", isResolved: false, authors: [], count: 0 },
    { id: "truncated", isResolved: false, authors: [comment(trusted[0])], count: 101 },
    { id: "resolved", isResolved: true, authors: [comment(trusted[0])], count: 1 },
  ];
  const input = JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: cases.map(fixture => ({
    id: fixture.id, isResolved: fixture.isResolved, comments: { totalCount: fixture.count, nodes: fixture.authors },
  })) } } } } });
  for (const file of ["daily-release.yml"]) {
    const filter = /--jq '(\.data\.repository\.pullRequest\.reviewThreads[\s\S]*?)'/.exec(read(`.github/workflows/${file}`))?.[1];
    assert.ok(filter, `missing review selector in ${file}`);
    const result = spawnSync("jq", ["-r", filter], { input, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trim().split("\n"), [...trusted, "trusted-mixed"], file);

    const malformed = JSON.parse(input);
    malformed.data.repository.pullRequest.reviewThreads.nodes.push(null);
    const unreadable = spawnSync("jq", ["-r", filter], { input: JSON.stringify(malformed), encoding: "utf8" });
    assert.notEqual(unreadable.status, 0, "A null entry must invalidate the entire page");
    assert.match(unreadable.stderr, /Unreadable review thread entry/);
    assert.equal(unreadable.stdout, "", "An invalid page must not emit usable thread IDs");
  }
});

const { caller, releasedSha } = releaseCallerFixture();

test("documented consumer release gate requires verified provenance while CLI deferral remains successful", () => {
  const command = /```sh\n(node --input-type=module[^\n]*inspectReleaseCaller[^\n]*)\n```/.exec(read("docs/reusable-release.md"))?.[1];
  assert.ok(command, "missing executable migration gate");
  const root = mkdtempSync(join(tmpdir(), "release-doc-gate-"));
  try {
    mkdirSync(join(root, ".github/workflows"), { recursive: true });
    mkdirSync(join(root, "node_modules"));
    symlinkSync(new URL("..", import.meta.url), join(root, "node_modules/pm-ops"), "junction");
    for (const fixture of [
      { source: caller, status: "verified", exit: 0 },
      { source: caller.replace(releasedSha, "e".repeat(40)).replace("v2026.10.21", "v2099.12.25"), status: "unverified-offline", exit: 1 },
      { source: caller.replace(releasedSha, "f".repeat(40)), status: "refused", exit: 1 },
    ]) {
      writeFileSync(join(root, ".github/workflows/release.yml"), fixture.source);
      const result: SpawnSyncReturns<string> = runBashFixture(command, { cwd: root, encoding: "utf8", env: { ...process.env, PM_OPS_OFFLINE: "1" } });
      assert.match(result.stderr, new RegExp(fixture.status));
      assert.equal(result.status, fixture.exit, result.stdout + result.stderr);
      if (fixture.status === "unverified-offline") {
        const cli = spawnSync(process.execPath, [new URL("../scripts/release-caller.ts", import.meta.url).pathname], {
          cwd: root, encoding: "utf8", env: { ...process.env, PM_OPS_OFFLINE: "1" },
        });
        assert.equal(cli.status, 0, cli.stderr);
        assert.match(cli.stderr, /unverified-offline/);
      }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("caller guides use the current CLI contract without a removed online flag", () => {
  const files = ["README.md", ...readdirSync(new URL("../docs/", import.meta.url), { recursive: true })
    .map(String).filter(path => path.endsWith(".md")).map(path => `docs/${path}`)];
  for (const file of files) assert.doesNotMatch(read(file), /--online\b/, file);
});

test("every continuation caller example keeps cron customization guidance next to its comparison", () => {
  for (const file of ["docs/release-migration.md", "docs/reusable-release.md", "templates/release-caller.yml", ".github/workflows/release.yml"]) {
    const source = read(file);
    const examples = file.endsWith(".md") ? [...source.matchAll(/```yaml\n([\s\S]*?)```/g)].map(match => match[1]) : [source];
    let checked = 0;
    for (const example of examples) {
      if (!example.includes("      reconcile-only:")) continue;
      assert.match(example, /# Keep this comparison in sync with the hourly cron above when staggering schedules\.\n      reconcile-only:/, file);
      const workflow = parse(example) as { on: { schedule: { cron: string }[] }; jobs: { release: { with: { "reconcile-only": string } } } };
      const schedules = workflow.on.schedule.map(entry => entry.cron);
      const hourly = schedules.filter(cron => /^\d+ \* \* \* \*$/.test(cron));
      assert.equal(hourly.length, 1, file);
      assert.ok(workflow.jobs.release.with["reconcile-only"].includes(`github.event.schedule == '${hourly[0]}'`), file);
      checked++;
    }
    assert.ok(checked > 0, file);
  }
});

test("documented discovery count totals every page and refuses incomplete reads", () => {
  const command = read("docs/release-migration.md").split("\n").find(line => line.includes("gh api --paginate") && line.includes("--jq 'length'"));
  assert.ok(command, "missing executable discovery count command");
  for (const fixture of [
    { pages: "100\n100\n7\n", exit: 0, expected: "207\n" },
    { pages: "58\n", exit: 0, expected: "58\n" },
    { pages: "100\n".repeat(99) + "99\n", exit: 0, expected: "9999\n" },
    { pages: "100\n".repeat(100), exit: 0, expected: "10000\n" },
    { pages: "", exit: 0, expected: "0\n" },
    { pages: "100\n", exit: 7, expected: "" },
  ]) {
    const result = runBashFixture(`gh() {
  test "$#" -eq 7 && test "$1" = api && test "$2" = --paginate &&
    test "$3" = --hostname && test "$4" = github.com &&
    test "$5" = 'repos/OWNER/REPO/issues?state=all&creator=github-actions%5Bbot%5D&per_page=100' &&
    test "$6" = --jq && test "$7" = length || return 9
  printf '%s' "$DISCOVERY_PAGES"
  return "$DISCOVERY_EXIT"
}
${command}`, { encoding: "utf8", env: { ...process.env, DISCOVERY_PAGES: fixture.pages, DISCOVERY_EXIT: String(fixture.exit) } });
    assert.equal(result.status, fixture.exit, result.stderr);
    assert.equal(result.stdout, fixture.expected);
  }
});
