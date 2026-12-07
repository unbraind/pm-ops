import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { assertNoNpmInstalls, assertPinnedNpmBootstrap, npmInstalls } from "./npm-bootstrap-contract.ts";

/** The release workflow source, read once and asserted against as text. */
const workflow = readFileSync(
  resolve(import.meta.dirname, "../.github/workflows/daily-release.yml"),
  "utf-8"
);

/**
 * Locate a named workflow step so tests can assert on ordering between steps.
 *
 * Offsets are taken against the raw source rather than a comment-stripped copy:
 * removing text shifts every index after it, which would silently corrupt the
 * ordering comparisons these offsets exist to support.
 *
 * @param name - The exact `- name:` value of the step.
 * @returns The character offset of that step within the workflow source.
 */
function stepIndex(name: string): number {
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(
    `^[ \\t]*-[ \\t]+name:[ \\t]+${escapedName}[ \\t]*(?:#[^\\r\\n]*)?$`,
    "m"
  ).exec(workflow);
  assert.ok(match, `release workflow should contain the exact ${name} step`);
  return match.index;
}

test("npm publication authenticates by OIDC, with no stored token anywhere in the workflow", () => {
  // A stored npm token is what silently broke the whole fleet: it was rejected
  // from 2026-08-17 onward, every release job failed at the publish step with a
  // registry E404 on PUT, and main kept bumping the version regardless. Trusted
  // publishing removes the credential that can expire, so this test fails closed
  // if a token is ever reintroduced.
  const withoutComments = workflow.replace(/^[ \t]*#[^\r\n]*$/gm, "");

  assert.doesNotMatch(withoutComments, /NODE_AUTH_TOKEN/);
  assert.doesNotMatch(withoutComments, /NPM_TOKEN/);
  assert.doesNotMatch(withoutComments, /secrets\.NPM/);
});


/** Strip whole-line comments so a commented-out directive can never satisfy an
 * assertion that the directive is present. Applied to a slice, never used to
 * compute offsets — removing text shifts every index after it. */
function executable(source: string): string {
  return source.replace(/^[ \t]*#[^\r\n]*$/gm, "");
}

/**
 * Strip comments and the credential-scrub step's own deletion expressions.
 *
 * The scrub names every credential it removes, so a naive search for those names
 * matches the very code that deletes them. Removing `sed` deletion expressions
 * leaves only places a credential could actually be *configured*.
 *
 * @param source - Workflow source to filter.
 * @returns Source with comments and scrub deletion expressions removed.
 */
function withoutCredentialScrub(source: string): string {
  return executable(source)
    // Only the deletion fragments, never a whole line: a line such as
    // `sed -i'' -e '/_authToken/d' "$f"; printf '…_authToken=%s' "$S" >> "$f"`
    // deletes a credential and then restores one, and dropping the line would
    // hide the restore along with the deletion.
    .replace(/-e\s+'\/[^']*\/d'/g, "")
    .replace(/\bsed\s+-i(?:''|"")?/g, "");
}

/**
 * Extract the source of one workflow step, from its `- name:` line to the next.
 *
 * @param name - The exact `- name:` value of the step.
 * @returns That step's source alone, excluding neighbouring steps.
 */
function stepSource(name: string): string {
  const start = stepIndex(name);
  // Derive the boundary from the indentation of the step actually matched.
  // A fixed `^ {6}- name:` disagrees with stepIndex, which accepts any
  // indentation: if the workflow were reindented, the search would return -1,
  // stepSource would return the whole rest of the file, and every scoped
  // assertion would silently widen instead of failing.
  // stepIndex returns the offset of the line start, so the step's indentation is
  // the run of spaces at that offset.
  const indent = /^[ \t]*/.exec(workflow.slice(start))?.[0].length ?? 0;
  const rest = workflow.slice(start + 1);
  const next = rest.search(new RegExp(`^ {${indent}}- name:`, "m"));
  return next === -1 ? workflow.slice(start) : workflow.slice(start, start + 1 + next);
}

/**
 * Resolve the permissions block that actually applies to the `release` job.
 *
 * A job-level `permissions:` block REPLACES the workflow-level one for that job
 * rather than merging with it, so reading whichever is nearest is the only
 * answer that matches GitHub's semantics.
 *
 * @returns The effective permissions source for the release job.
 */
/**
 * The release job's own source, bounded by the next top-level job key.
 *
 * Slicing from `jobs:\n  release:` to end of file also swallows every LATER
 * job, so an assertion meant for the release job was silently being made about
 * `alert-on-release-failure` too - a false failure waiting on the next edit to
 * that job, reported against the wrong one.
 *
 * @returns The release job's source with comments removed.
 */
function releaseJobSource(): string {
  const jobsAt = workflow.indexOf("\n  release:");
  assert.ok(jobsAt >= 0, "release workflow should declare a jobs.release entry");
  const rest = workflow.slice(jobsAt + "\n  release:".length);
  // `[A-Za-z_]`, not `[A-Za-z]`: a job id may begin with an underscore, and a
  // slice that does not stop at one runs on into the next job -- letting an
  // `id-token: write` declared on `_audit` be read as the release job's own.
  const nextJob = rest.search(/^ {2}[A-Za-z_][\w-]*:/m);
  return executable(nextJob === -1 ? rest : rest.slice(0, nextJob));
}

function effectiveReleasePermissions(): string {
  const jobsAt = workflow.indexOf("\n  release:");
  const job = releaseJobSource();

  // `permissions: { id-token: write }` - a flow mapping is still an override.
  // Normalised to one entry per line, because every other branch here returns
  // block form and the caller anchors its assertion at end of line. Returned as
  // written, `{ id-token: write, contents: write }` put a `}` or a `,` after
  // `write`, so this branch could only ever produce a FALSE failure: a
  // correctly declared permission reported missing, in the one form the branch
  // exists to support.
  const inline = /^ {4}permissions:[ \t]*\{([^}]*)\}[ \t]*$/m.exec(job);
  if (inline) return inline[1].split(",").map((entry) => entry.trim()).filter(Boolean).join("\n");

  // `permissions: read-all` and friends are overrides that grant no id-token.
  const scalar = /^ {4}permissions:[ \t]*([A-Za-z][\w-]*)[ \t]*$/m.exec(job);
  if (scalar) return scalar[1];

  const jobBlock = /^ {4}permissions:\n((?: {6}\S[^\n]*\n)+)/m.exec(job);
  if (jobBlock) return jobBlock[1];

  const topBlock = /^permissions:\n((?: {2}\S[^\n]*\n)+)/m.exec(
    executable(workflow.slice(0, jobsAt))
  );
  assert.ok(topBlock, "release workflow should declare permissions the release job inherits");
  return topBlock[1];
}

test("the release job effectively holds id-token: write, and no comment can stand in for it", () => {
  // Matching /id-token: write/ against the whole file is satisfied by a comment
  // reading "# id-token: write", and by a permission on some other job. Neither
  // grants this job anything, and OIDC publication fails closed without it.
  assert.match(effectiveReleasePermissions(), /(?:^|[{,\s])id-token:\s*write\s*(?:#[^\n]*)?$/m);
});

test("the npm upgrade cannot be skipped and fails closed on the version it actually gets", () => {
  // Asserting that the install command appears is not enough: the step can be
  // disabled with `if: ${{ false }}` or its failure swallowed with `|| true`,
  // and npm 10 stays active while the assertion still passes. The workflow
  // checks the EFFECTIVE version and exits non-zero, and that is what is
  // asserted here.
  const step = executable(stepSource("Use an npm that supports trusted publishing"));

  // Pinned exactly, not a caret range: a privileged publish job that resolves a
  // different npm on every run is not reproducible, and an unreviewed 11.x could
  // change publishing behaviour between two identical release commits.
  // Prefix-local, never global: parallel jobs on one runner host share the
  // toolcache Node installation, and a global install replaces the shared npm
  // under a sibling job's feet mid-install. The pinned binary joins the job's
  // PATH only from the prefix it was just installed into.
  assert.match(step, /npm install --prefix "\$RUNNER_TEMP\/npm-11\.21\.0" npm@11\.21\.0(?!\S)/);
  assert.doesNotMatch(step, /npm\s+(?:install|i|add)\s+(?:-g|--global)\s+npm@/);
  assert.doesNotMatch(step, /npm install --prefix "\$RUNNER_TEMP\/npm-11\.21\.0" npm@[\^~]/);
  assert.match(step, /echo "\$RUNNER_TEMP\/npm-11\.21\.0\/node_modules\/.bin" >> "\$GITHUB_PATH"/);
  assert.match(step, /export PATH="\$RUNNER_TEMP\/npm-11\.21\.0\/node_modules\/.bin:\$PATH"/);
  assert.doesNotMatch(step, /^ *if:/m);
  assert.match(step, /npm --version/);
  assert.match(step, /sort -V/);
  assert.match(step, /exit 1/);
  assert.doesNotMatch(step, /\|\|\s*true/);
  assert.match(step, /set -euo pipefail/);
});

/** Exempt exactly one approved write, then inspect the entire publication interval. */
function assertOnlyPinnedPathWrite(interval: string): void {
  const approved = /^ *echo "\$RUNNER_TEMP\/npm-11\.21\.0\/node_modules\/\.bin" >> "\$GITHUB_PATH" *$/m;
  assert.match(interval, approved, "the approved bootstrap must publish its job-local bin directory");
  assert.doesNotMatch(interval.replace(approved, ""), /GITHUB_PATH/);
}

test("extra bootstrap GITHUB_PATH writes fail the publication contract", () => {
  const bootstrap = executable(stepSource("Use an npm that supports trusted publishing"));
  assertOnlyPinnedPathWrite(bootstrap);
  const extra = '          echo "/tmp/older-npm" >> "$GITHUB_PATH"\n';
  assert.throws(() => assertOnlyPinnedPathWrite(bootstrap + extra), /GITHUB_PATH/);
  assert.throws(() => assertOnlyPinnedPathWrite(bootstrap + bootstrap), /GITHUB_PATH/);
});

test("nothing between the upgrade and the publish step can put an older npm back", () => {
  // Keeping the 11.x upgrade and then installing npm 10 later leaves trusted
  // publishing broken while every check above still passes.
  const upgrade = stepIndex("Use an npm that supports trusted publishing");
  const publish = stepIndex("Publish npm package");
  assert.ok(upgrade < publish, "npm must be upgraded before the publish step runs");

  // Through the END of the publish step, not merely up to its start: the
  // runtime version gate is the publish step's first command, so an install
  // placed after it and before `npm publish` would satisfy every check while
  // still publishing with a downgraded npm.
  const publishEnd = publish + stepSource("Publish npm package").length;
  const between = executable(releaseJobSource().slice(releaseJobSource().indexOf("- name: Use an npm that supports trusted publishing"), releaseJobSource().indexOf("- name: Install optional hook dependencies")));
  const installs = npmInstalls(between).filter(words => words.some(word => /^npm@/.test(word)));
  assert.equal(
    installs.length,
    1,
    `exactly one pinned npm install may appear before publication completes, found ${installs.length}`
  );
  assert.ok(
    installs[0].includes("--prefix") && installs[0].includes("$RUNNER_TEMP/npm-11.21.0"),
    "the pinned npm install must target a job-local prefix, never the shared global npm"
  );
  assert.ok(
    installs.every(words => !words.includes("-g") && !words.includes("--global")),
    "no npm install before publication completes may be global"
  );
  assert.doesNotMatch(between, /corepack\s+(?:prepare|use)\s+npm@/);
  assert.doesNotMatch(between, /uses:\s*actions\/setup-node/);
  // Prepending a directory to GITHUB_PATH changes which npm later steps resolve
  // without installing anything, so it defeats an install-time check entirely.
  // Exempt only the single approved write, including the rest of the bootstrap
  // in the scan. Exempting that whole step would hide a second PATH prepend.
  assertOnlyPinnedPathWrite(between);
});

test("no run script in the release job interpolates workflow context", () => {
  // Every step here executes with `id-token: write`. Expanding `${{ … }}` into a
  // shell script splices attacker-influenceable text - `github.event.repository.name`
  // is repository metadata - into a privileged command line. Values reach the
  // shell through `env:` instead, where the runner quotes them.
  // Only `run:` script bodies. An `env:` entry is exactly where interpolation
  // belongs - the runner passes the value as an environment variable rather
  // than splicing it into a command line - so flagging those would be noise.
  const offenders: string[] = [];
  let inRunBlock = false;
  for (const line of releaseJobSource().split("\n")) {
    // Every block-scalar spelling, not just `run: |`. YAML also folds with `>`,
    // and both take the `-`/`+` chomping and an explicit indentation digit. A
    // guard that knew only `|` treated `run: >` as a one-line script, checked
    // that line alone, and never looked at the body it introduced.
    // Both indicator orders: YAML accepts `>-2` and `>2-` alike, and a matcher
    // that knew only one treated the other as a one-line script and never
    // scanned the body it introduced.
    if (/^ {8}run: [|>](?:[-+]?\d*|\d*[-+]?)\s*$/.test(line)) {
      inRunBlock = true;
      continue;
    }
    // A `run:` on one line is a script too, just not a block scalar.
    if (/^ {8}run: /.test(line)) {
      inRunBlock = false;
      if (line.includes("${{")) offenders.push(line.trim());
      continue;
    }
    if (/^ {0,8}\S/.test(line)) inRunBlock = false;
    if (inRunBlock && line.includes("${{")) offenders.push(line.trim());
  }
  assert.deepEqual(offenders, [], `run scripts must not interpolate workflow context:\n  ${offenders.join("\n  ")}`);
});

/** Permit the literal caller input and a whole command that only removes its shell setting. */
function assertRegistryNpmEnvironment(source: string): void {
  const npmEnvironment = source
    .replace(/^ {6}npm_config_script_shell: \$\{\{ inputs\.npm-script-shell \}\}$/gm, "")
    .replace(/^ {10}unset npm_config_script_shell NPM_CONFIG_SCRIPT_SHELL$/gm, "");
  for (const [, name] of npmEnvironment.matchAll(/\b(npm_config_[a-z0-9_]+|NPM_CONFIG_[A-Z0-9_]+)\b/gi)) {
    assert.equal(name.toUpperCase(), "NPM_CONFIG_USERCONFIG", `release workflow must not set ${name}, which can carry a registry credential`);
  }
}

test("no registry credential is configured, under any name or mechanism", () => {
  // Rejecting three literal token names is not enough: the credential can come
  // back as `secrets.PUBLISH_TOKEN` piped into an .npmrc `_authToken` line, or
  // through `npm login`, none of which mention NODE_AUTH_TOKEN. What matters is
  // that the publish step reaches the registry with no stored credential at all.
  const source = withoutCredentialScrub(workflow);

  // npm accepts a registry credential under several names, and rejecting only
  // the token spelling leaves the others open: `_auth` is basic auth,
  // `username`/`_password` is the legacy pair, and `certfile`/`keyfile` is mTLS.
  // Any one of them restores a stored credential the OIDC migration removed.
  for (const key of ["_authToken", "_auth", "username", "_password", "certfile", "keyfile"]) {
    assert.doesNotMatch(
      source,
      new RegExp(`${key}\\s*[=:]`),
      `release workflow must not configure the npm credential '${key}'`
    );
  }

  assert.doesNotMatch(source, /npm\s+(?:config\s+)?set\s+["']?\/\//i);
  assert.doesNotMatch(source, /npm\s+login/i);
  assert.doesNotMatch(source, /always-auth/i);
  // `npm config set //registry.npmjs.org/:_authToken value` separates key and
  // value with a space rather than `=`, which the key-plus-`=` checks miss.
  assert.doesNotMatch(source, /:(?:_authToken|_auth|username|_password|certfile|keyfile)\s+\S/i);


  // Enumerating what can sit BETWEEN `npm config set` and the credential key
  // has now been wrong three times: first no flags were allowed at all, then
  // `--global`, then `--location=global`; and `--registry <url> --location=project`
  // defeats all three, because the flag's value is a separate token that is not
  // itself flag-shaped. The axis was never the prefix - it is that a credential
  // key must not appear ANYWHERE in an npm command that writes configuration.
  //
  // So stop pattern-matching the prefix and inspect the tokens. A credential
  // written to the project location matters as much as a global one: the
  // publish step scrubs the user and global files, and reaches neither.
  const CREDENTIAL_KEYS = ["_authtoken", "_auth", "username", "_password", "certfile", "keyfile", "email"];
  // Continuations are joined FIRST. A backslash-newline is one command to the
  // shell but two lines to a newline split, and the half holding the credential
  // key then carries no `npm ... set` for the filter to match -- so a guard that
  // splits before joining reports clean on a command it never inspected.
  const executableSource = source.replace(/\\\r?\n\s*/g, " ");
  for (const command of executableSource.split(/[\n;&|]+/)) {
    if (!/\bnpm\b[^\n]*\bset\b/i.test(command)) continue;
    for (const token of command.trim().split(/\s+/)) {
      // Reduce a token to the config key it would set: strip quotes and a
      // leading `--`, take the part before any `=`, and take the part after the
      // last `:` so a registry-scoped key is judged by its key.
      const bare = token.replace(/^["']|["']$/g, "").replace(/^--/, "");
      const key = bare.includes("=") ? bare.slice(0, bare.indexOf("=")) : bare;
      const tail = key.includes(":") ? key.slice(key.lastIndexOf(":") + 1) : key;
      assert.ok(
        !CREDENTIAL_KEYS.includes(tail.toLowerCase()),
        `release workflow must not configure the npm credential '${tail}' (in: ${command.trim().slice(0, 120)})`
      );
    }
  }


  assertRegistryNpmEnvironment(source);
  const reset = "unset npm_config_script_shell NPM_CONFIG_SCRIPT_SHELL";
  assert.ok(source.includes(reset));
  assert.throws(() => assertRegistryNpmEnvironment(source.replace(reset, reset + "; export npm_config_script_shell=fixture")), /must not set/);

  // The publish step must carry no secret at all. Elsewhere in the job
  // `secrets.GITHUB_TOKEN` is legitimate (the gh CLI needs it), so this is
  // scoped rather than global.
  const publish = executable(stepSource("Publish npm package"));
  assert.doesNotMatch(publish, /secrets\s*(?:\.|\[)/);
});

test("the empty credential that setup-node generates is removed before publishing", () => {
  // `registry-url` makes setup-node write
  // `//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}` into the npm
  // userconfig. With no token in the environment that expands to an EMPTY
  // credential, and npm treats a configured-but-empty token as legacy auth -
  // which blocks the OIDC exchange and fails with the very registry 404 this
  // migration removes. Deleting the token env is therefore NOT sufficient on
  // its own; the generated line has to go too.
  // executable(), not raw source: this step's own comments mention _authToken
  // and NODE_AUTH_TOKEN, so deleting the scrub while keeping the comment would
  // leave every assertion below green against comment text.
  const publish = executable(stepSource("Publish npm package"));

  // Checking npm at install time does not bind at publish time: a later step can
  // prepend a directory to GITHUB_PATH and change which npm resolves here.
  assert.match(publish, /npm --version/);
  assert.match(publish, /sort -V/);
  assert.ok(
    publish.indexOf("npm --version") < publish.indexOf("npm publish"),
    "the effective npm must be re-verified before publication, not only at install time"
  );

  assert.match(publish, /NPM_CONFIG_USERCONFIG/);
  // A credential written with --global or --location=global lands in npm's
  // global config, which the userconfig scrub never touches.
  assert.match(publish, /npm config get globalconfig/);
  assert.match(publish, /sed -i/);

  // Deleting only the token spelling leaves basic auth, the legacy pair and the
  // mTLS pair in place - each of which npm will use instead of the exchange.
  // Asserting `publish.includes("_auth")` is satisfied by the `_authToken`
  // expression alone, so the loop passed while the basic-auth scrub could be
  // deleted outright. Each key is asserted in the DELIMITED form the scrub
  // actually uses, which no other key's expression can satisfy.
  assert.match(publish, /-e '\/_authToken\/d'/);
  for (const key of ["_auth", "username", "_password", "certfile", "keyfile"]) {
    assert.match(
      publish,
      new RegExp(`-e '/:${key}\\[\\[:space:\\]\\]\\*=/d'`),
      `the credential scrub must remove the registry-scoped '${key}'`
    );
    // npm honours an unscoped credential too, so removing only the scoped form
    // leaves legacy authentication configured.
    assert.match(
      publish,
      new RegExp(`-e '/\\^\\[\\[:space:\\]\\]\\*${key}\\[\\[:space:\\]\\]\\*=/d'`),
      `the credential scrub must remove the global '${key}'`
    );
  }
  // The strip must happen before the publish command, not after it.
  assert.ok(
    publish.indexOf("_authToken") < publish.indexOf("npm publish"),
    "the generated credential must be removed before npm publish runs"
  );
});

test("publication is proven possible before anything is mutated", () => {
  // The failure this guards against is not "publish broke" - it is "publish
  // broke and nothing said so". Because the bump and the release commit land
  // before the publish step, ten days of rejected credentials still advanced
  // main to a new version every night and published nothing. A preflight that
  // asks the registry for a credential up front converts that into a run that
  // fails immediately, having changed nothing.
  const refCheck = stepIndex("Check release ref");
  const preflight = stepIndex("Verify npm will accept this workflow's OIDC identity");
  const bump = stepIndex("Update release version");

  // The ref check must precede the preflight, not merely precede publication. A
  // workflow_dispatch from a feature branch would otherwise mint an id-token and
  // exchange it for a short-lived npm PUBLISH CREDENTIAL, and only then be
  // refused - obtaining a credential the run is forbidden to use. Refusing on
  // the ref is free; requesting a credential is not.
  assert.ok(
    refCheck < preflight,
    "the release ref must be checked before any credential is requested"
  );

  // The step check is not sufficient on its own. `npm ci` runs the checked-out
  // package's `prepare` hook, and it runs before any step-level refusal - with
  // this job's `id-token: write` held. A workflow_dispatch from a feature ref
  // would execute repository-controlled code with release privileges. The job
  // itself has to be gated.
  assert.match(releaseJobSource(), /if: inputs.release-enabled && \(github.ref == 'refs\/heads\/main' \|\| \(github.event_name == 'workflow_dispatch' && github.actor == 'github-actions\[bot\]'/);
  assert.match(executable(stepSource("Check release ref")), /refs\/heads\/main/);
  const publishing = releaseJobSource();
  const releasePreflight = publishing.indexOf("- name: Verify npm will accept this workflow's OIDC identity");
  const releasePublish = publishing.indexOf("- name: Publish npm package");
  assert.ok(releasePreflight >= 0 && releasePreflight < releasePublish, "the publishing job checks OIDC before publication");
  const releasePreflightEnd = publishing.indexOf("\n      - name:", releasePreflight);
  assert.ok(releasePreflightEnd > releasePreflight);
  assert.match(publishing.slice(releasePreflight, releasePreflightEnd), /^ *if: steps\.continue\.outputs\.action == 'publish' && inputs\.npm-publish$/m);
  const requestAt = stepIndex("Merge release metadata through protected PR");
  assert.ok(preflight < requestAt, "OIDC identity is checked before any remote release branch write");

  const step = executable(stepSource("Verify npm will accept this workflow's OIDC identity"));

  // It has to actually reach the registry: asserting only that an id-token was
  // minted would pass while npm still refuses the identity at publish time.
  assert.match(step, /oidc\/token\/exchange\/package\//);

  // A scoped name is not path-safe: @unbrained/pm-web must reach the registry as
  // %40unbrained%2Fpm-web, and sending it raw addresses a different path. The URL
  // must therefore be built from the ENCODED name, not from package.json's value.
  // npm's escapedName preserves the leading `@` and encodes only the separator,
  // so @unbrained/pm-web must address @unbrained%2fpm-web. encodeURIComponent
  // would percent-encode the `@` too and address a path npm does not know.
  assert.match(step, /replace\('\/', '%2f'\)/);
  assert.doesNotMatch(step, /encodeURIComponent/);

  // An unbounded curl in a release gate turns a hung registry into a hung job
  // rather than a failed one, and the job holds an id-token while it hangs.
  assert.equal(
    (step.match(/curl\b/g) ?? []).length,
    (step.match(/--max-time\b/g) ?? []).length,
    "every curl in the preflight must be bounded with --max-time"
  );

  // A registry outage is not an identity refusal, and must not send a maintainer
  // to reconfigure a trusted publisher that is already correct.
  assert.match(step, /-ge 500/);
  // Rate limiting says nothing about whether a trusted publisher is bound.
  assert.match(step, /"429"/);

  // Under `set -u` a bare ${ACTIONS_ID_TOKEN_*} aborts the step with "unbound
  // variable" before the diagnosis can print, so the operator is told nothing.
  // The whole purpose of this step is a legible failure.
  assert.doesNotMatch(step, /\$\{ACTIONS_ID_TOKEN_REQUEST_(?:URL|TOKEN)\}/);
  assert.match(step, /\$\{ACTIONS_ID_TOKEN_REQUEST_URL:-\}/);
  assert.match(step, /\$\{ACTIONS_ID_TOKEN_REQUEST_TOKEN:-\}/);

  // Under `set -e` an uncaptured non-zero curl aborts before the 000 branch can
  // classify it, making every message below unreachable on exactly the failure
  // they exist to describe. Each curl must run inside an `if !` capture.
  const curls = (step.match(/curl\b/g) ?? []).length;
  const captured = (step.match(/if ! \w+="\$\(curl\b/g) ?? []).length;
  assert.equal(
    captured,
    curls,
    `every curl must have its exit status captured for classification (${captured}/${curls})`
  );
  assert.match(step, /status="000"/);
  assert.match(step, /exchange\/package\/\$\{pkg_path\}/);
  assert.doesNotMatch(step, /exchange\/package\/\$\{pkg_name\}/);

  // npm answers 201 on a successful exchange. Accepting only 200 fails a release
  // whose trusted publisher is correctly configured - a preflight that blocks
  // correct releases is worse than the outage it exists to prevent.
  assert.doesNotMatch(step, /\[ "\$\{status\}" = "200" \]/);
  assert.match(step, /-ge 200/);
  assert.match(step, /-lt 300/);
  assert.match(step, /set -euo pipefail/);
  assert.match(step, /exit 1/);
  assert.doesNotMatch(step, /\|\|\s*true/);

  // Fails closed: no `continue-on-error`, which would restore the silent drift
  // while leaving every assertion above satisfied.
  assert.doesNotMatch(step, /continue-on-error/);

  // The step legitimately carries an `if:`, so "has no condition" is the wrong
  // assertion - but that is exactly the hole `if: ${{ false }}` walks through,
  // leaving the step present, ordered correctly, and never executed while the
  // bump, commit and publish steps still run. Pin the EXACT condition, and pin
  // it to the same one the mutating steps use.
  const preflightCondition = /^ *if: needs\.prepare\.outputs\.should_release == 'true' && inputs.npm-publish$/m;
  assert.match(step, preflightCondition);
  assert.equal(
    (step.match(/^ *if:/gm) ?? []).length,
    1,
    "the preflight must carry exactly one condition, so none can shadow the release condition"
  );
  assert.match(executable(stepSource("Update release version")), /^ *if: steps\.decide\.outputs\.should_release == 'true'$/m);

  // A second `trap ... EXIT` REPLACES the first, so appending one is enough to
  // keep the credential file on disk while every assertion above still passes.
  assert.equal(
    (step.match(/\btrap\b/g) ?? []).length,
    1,
    "exactly one EXIT trap may be installed, or a later one silently replaces the cleanup"
  );

  // The exchange response carries a publish credential. Capturing the status
  // separately from the body is what keeps it out of the log.
  assert.doesNotMatch(step, /echo\s+"?\$\{?id_token/);

  // The 200 response body IS a short-lived publish credential. Every later step
  // in this job runs as the same runner user, so leaving it on disk - and at a
  // predictable path - hands that credential to build, changelog and
  // release-check code that has no business holding it.
  assert.match(step, /response="\$\(mktemp\)"/);
  assert.match(step, /trap\s+'rm -f "\$\{response\}"'\s+EXIT/);
  assert.doesNotMatch(step, /-o\s+\/tmp\/[^\s"]+/);
  assert.match(step, /-o "\$\{response\}"/);
});

/**
 * Other package-manager installs a retry loop might re-run. npm commands use
 * the shared shell-aware installation scanner, including aliases and wrappers.
 * Whole words prevent an unrelated command such as `bun additional` matching.
 */
const INSTALL_COMMANDS =
  /\b(?:bun\s+add|pnpm\s+(?:add|install|i)|yarn\s+(?:add|install))\b/;

/**
 * Commands that clear a package-manager's cache between attempts. A clear
 * forces the next install to re-query the registry rather than re-reading a
 * cached negative manifest.
 */
const CACHE_INVALIDATIONS =
  /\b(?:bun\s+pm\s+cache\s+rm|npm\s+cache\s+(?:clean|verify|clear)|pnpm\s+store\s+prune|yarn\s+cache\s+clean)\b/;

/**
 * A fresh install or cache directory created per attempt and bound to a
 * cache- or install-root environment variable. A `mktemp` BEFORE the loop
 * runs once and is reused by every attempt, so only the loop BODY is inspected
 * for this signal: a fresh cache dir between attempts is what makes attempt
 * N+1 observe state attempt N did not.
 */
const FRESH_CACHE_DIR =
  /\b(?:BUN_INSTALL_CACHE_DIR|npm_config_cache|NPM_CONFIG_CACHE|XDG_CACHE_HOME|COREPACK_HOME|npm_config_prefix)\b[^=]*=\s*"?\$\(mktemp/;

/**
 * Extract the body of one workflow step's `run:` block from arbitrary workflow
 * source.
 *
 * The module-level {@link stepSource} is bound to the current {@link workflow};
 * this standalone copy works against any text (notably the `origin/main`
 * revision read with `git show`), so the vacuous-retry rule can be proven
 * against the exact text that shipped the defect rather than a paraphrase.
 *
 * @param source - Workflow YAML source.
 * @param name - The exact `- name:` value of the step.
 * @returns The `run:` block body, de-indented to its own leading column.
 */
function stepRunBody(source: string, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const nameMatch = new RegExp(
    `^([ \\t]*)-[ \\t]+name:[ \\t]+${escaped}[ \\t]*(?:#[^\\r\\n]*)?$`,
    "m",
  ).exec(source);
  assert.ok(nameMatch, `workflow should contain the ${name} step`);
  const stepIndent = nameMatch[1]!.length;
  const afterName = source.slice(nameMatch.index! + 1);
  const nextStep = new RegExp(`^ {${stepIndent}}- name:`, "m").exec(afterName);
  const stepText = nextStep
    ? source.slice(nameMatch.index!, nameMatch.index! + 1 + nextStep.index!)
    : source.slice(nameMatch.index!);
  const runMatch = /^([ \t]*)run:[ \t]*[|>]/m.exec(stepText);
  assert.ok(runMatch, `${name} step should declare a run: block`);
  const runIndent = runMatch[1]!.length;
  const bodyLines: string[] = [];
  for (const line of stepText.slice(runMatch.index! + runMatch[0].length).split("\n")) {
    if (line.trim().length === 0) {
      bodyLines.push(line);
      continue;
    }
    if (/^([ \t]*)/.exec(line)![1].length > runIndent) {
      bodyLines.push(line);
    } else {
      break;
    }
  }
  return bodyLines.join("\n");
}

/**
 * Return the body of the shell loop whose `do` begins at `afterDo`, tracking
 * nested `do`/`done` pairs so an inner loop does not end the outer one early.
 *
 * @param source - The shell source to scan.
 * @param afterDo - Offset just past the loop header's `do`.
 * @returns The loop body, or `undefined` when the `do` is never closed.
 */
function shellLoopBody(source: string, afterDo: number): string | undefined {
  let depth = 1;
  let i = afterDo;
  const doRe = /\bdo\b/g;
  const doneRe = /\bdone\b/g;
  while (i < source.length) {
    doRe.lastIndex = i;
    doneRe.lastIndex = i;
    const doMatch = doRe.exec(source);
    const doneMatch = doneRe.exec(source);
    const nextDo = doMatch ? doMatch.index : Infinity;
    const nextDone = doneMatch ? doneMatch.index : Infinity;
    if (nextDone === Infinity) return undefined;
    if (nextDo < nextDone) {
      depth += 1;
      i = doMatch!.index + doMatch![0].length;
    } else {
      depth -= 1;
      if (depth === 0) return source.slice(afterDo, doneMatch!.index);
      i = doneMatch!.index + doneMatch![0].length;
    }
  }
  return undefined;
}

/**
 * Find retry loops around a package-manager install that re-read the same
 * cached registry manifest on every attempt - a vacuous retry.
 *
 * A loop is vacuous when it retries an install command (`bun add`, `npm ci`,
 * `npm install`, `pnpm add`, `yarn add`) but its body neither clears the
 * package cache ({@link CACHE_INVALIDATIONS}) nor binds a fresh cache directory
 * per attempt ({@link FRESH_CACHE_DIR}). With neither, attempt N+1 re-reads the
 * negative manifest attempt N cached, so a version that appears between
 * attempts is never observed and the loop cannot succeed no matter how many
 * times it retries. The rule fails the workflow, not the run: a retry that
 * cannot observe new state is a defect in the workflow, not a transient
 * registry delay.
 *
 * Only the loop BODY is inspected. A cache clear or fresh directory created
 * BEFORE the loop runs once and is reused by every attempt, so it does not
 * un-vacuous a retry - it must happen between attempts, i.e. inside the body.
 *
 * @param source - A workflow step `run:` body, or any shell source.
 * @returns One defect description per vacuous retry loop found.
 */
function vacuousRetryLoops(source: string): string[] {
  const defects: string[] = [];
  for (const header of source.matchAll(/\b(?:for|while)\b[\s\S]*?\bdo\b/g)) {
    const body = shellLoopBody(source, header.index! + header[0].length);
    if (body === undefined) continue;
    if (!INSTALL_COMMANDS.test(body) && npmInstalls(body).length === 0) continue;
    if (CACHE_INVALIDATIONS.test(body) || FRESH_CACHE_DIR.test(body)) continue;
    defects.push(
      "retry loop re-runs a package-manager install without clearing its cache or binding a fresh cache directory between attempts",
    );
  }
  return defects;
}

test("a retry loop around a package-manager install must invalidate the cache or bind a fresh cache directory between attempts", () => {
  // The old `Verify bun install of published package` step retried `bun add`
  // five times in a fixed directory with no cache invalidation between
  // attempts, so attempts 2..5 re-read the same cached negative manifest and
  // could never observe a version that had since appeared. That left tags
  // v2026.08.28, v2026.08.29 and v2026.08.31 published to npm with no GitHub
  // Release for 14 days, because the step failed on every attempt while
  // `npm view` already returned the version, and the failure aborted the job
  // before `Create GitHub release` ran. The rule must fail the workflow text
  // that shipped that defect, and pass the text that fixes it.
  // The vulnerable step is checked in verbatim rather than read from
  // `origin/main`. Reading the ref made the test self-invalidating: the moment
  // this branch merges, `origin/main` IS the patched workflow, so the rule
  // correctly returns [] for it and this assertion fails on main — a green test
  // that turns red with no commit changing it, and a checkout without an
  // `origin/main` ref failed even earlier at `git show`. A fixture pins the
  // input the rule is supposed to reject, which is the only thing this
  // assertion is about.
  const oldStep = [
    'set -euo pipefail',
    'pkg_name="$(node -p "require(\'./package.json\').name")"',
    'mkdir -p /tmp/bun-verify',
    'cd /tmp/bun-verify',
    'rm -rf node_modules bun.lockb package.json',
    'bun init -y > /dev/null',
    '# Retry up to 5 times - npm registry can take ~60s to propagate',
    'for attempt in 1 2 3 4 5; do',
    '  if bun add "${pkg_name}@${NPM_VERSION}"; then',
    '    echo "bun add succeeded on attempt $attempt"',
    '    exit 0',
    '  fi',
    '  echo "bun add failed on attempt $attempt, sleeping 30s..."',
    '  sleep 30',
    'done',
    'echo "bun add failed after 5 attempts"',
    'exit 1',
  ].join("\n");
  assert.notDeepEqual(
    vacuousRetryLoops(oldStep),
    [],
    "the old workflow's retry loop is vacuous: it re-runs bun add without invalidating the cache",
  );

  const newStep = stepRunBody(workflow, "Verify bun install of published package");
  assert.deepEqual(
    vacuousRetryLoops(newStep),
    [],
    "the new workflow's retry loop clears bun's cache and binds a fresh BUN_INSTALL_CACHE_DIR per attempt",
  );
});

test("the reusable daily-release bun verification binds a fresh install cache on every retry", () => {
  const reusable = readFileSync(resolve(import.meta.dirname, "../.github/workflows/daily-release.yml"), "utf-8");
  const run = stepRunBody(reusable, "Verify bun install of published package");
  const header = /for attempt[^\n]*; do/.exec(run);
  assert.ok(header, "missing Bun retry loop");
  const body = shellLoopBody(run, header.index + header[0].length);
  assert.ok(body, "missing Bun loop body");
  const setup = body.split('if bun add')[0].replace(/^\s*#.*$/gm, "");
  assert.match(setup, /^\s*export BUN_INSTALL_CACHE_DIR="\$\(mktemp -d "\$RUNNER_TEMP\/bun-cache\.XXXXXX"\)"$/m);
  assert.match(setup, /^\s*bun pm cache rm > \/dev\/null 2>&1 \|\| true$/m);
  assert.ok(setup.indexOf("export BUN_INSTALL_CACHE_DIR=") < setup.indexOf("bun pm cache rm"));
  assert.deepEqual(
    vacuousRetryLoops(run),
    [],
    "the reusable workflow's retry loop must clear bun's cache and bind a fresh BUN_INSTALL_CACHE_DIR per attempt",
  );
});

test("vacuousRetryLoops flags a loop that only sleeps between install attempts and passes one that clears the cache", () => {
  // A minimal vacuous loop: install + sleep, no cache work. The rule must flag
  // it so the workflow-level guard is not the only thing standing between a
  // future edit and a re-introduced vacuous retry.
  const vacuous = [
    "set -euo pipefail",
    "for attempt in 1 2 3; do",
    "  if bun add pkg@1.0.0; then exit 0; fi",
    "  echo 'failed'",
    "  sleep 30",
    "done",
    "exit 1",
  ].join("\n");
  assert.equal(vacuousRetryLoops(vacuous).length, 1);

  // A loop that clears the npm cache between attempts is not vacuous.
  const cleared = [
    "for attempt in 1 2 3; do",
    "  npm cache clean --force",
    "  npm install pkg@1.0.0 && exit 0",
    "  sleep 30",
    "done",
  ].join("\n");
  assert.deepEqual(vacuousRetryLoops(cleared), []);

  // A loop that binds a fresh cache dir per attempt is not vacuous.
  const freshDir = [
    "for attempt in 1 2 3; do",
    "  export npm_config_cache=\"$(mktemp -d)\"",
    "  npm install pkg@1.0.0 && exit 0",
    "  sleep 30",
    "done",
  ].join("\n");
  assert.deepEqual(vacuousRetryLoops(freshDir), []);

  // A loop with no install command is not in scope.
  const noInstall = [
    "for attempt in 1 2 3; do",
    "  curl -sf https://example.com && exit 0",
    "  sleep 30",
    "done",
  ].join("\n");
  assert.deepEqual(vacuousRetryLoops(noInstall), []);

  // A cache clear BEFORE the loop does not un-vacuous a retry that reuses it.
  const staleSetup = [
    "npm cache clean --force",
    "for attempt in 1 2 3; do",
    "  npm install pkg@1.0.0 && exit 0",
    "  sleep 30",
    "done",
  ].join("\n");
  assert.equal(vacuousRetryLoops(staleSetup).length, 1);

  // A nested loop: the inner loop is vacuous and is flagged independently.
  const nested = [
    "for i in 1 2; do",
    "  export npm_config_cache=\"$(mktemp -d)\"",
    "  for attempt in 1 2 3; do",
    "    bun add pkg@1.0.0 && exit 0",
    "    sleep 30",
    "  done",
    "done",
  ].join("\n");
  assert.equal(vacuousRetryLoops(nested).length, 1);
});

test("the completeness audit runs after Create GitHub release, not in release:check, so detection does not block repair", () => {
  // The completeness gate was wired into `release:check` / `prepublishOnly`,
  // which run BEFORE the release job's Create-GitHub-release step. When a
  // predecessor published to npm and pushed its tag but failed before creating
  // its GitHub Release, the NEXT run hit the gate, was rejected for the
  // incomplete state, and aborted before it could create the missing GitHub
  // Release. The gate turned the exact 14-day outage it detects into an outage
  // with no automated way out. The audit must run AFTER the repair steps, not
  // before them, so detection is loud without blocking repair.
  const pkg = JSON.parse(
    readFileSync(resolve(import.meta.dirname, "../package.json"), "utf-8"),
  ) as { scripts: Record<string, string> };

  // release:check runs in the "Run release checks" and "Verify merged release"
  // workflow steps, both of which execute BEFORE "Create GitHub release".
  // The completeness gate must not be in that path.
  const releaseCheck = pkg.scripts["release:check"] ?? "";
  assert.doesNotMatch(
    releaseCheck,
    /verify:release-completeness/,
    "release:check must not include the completeness gate, which runs before the Create-GitHub-release step and would block repair of an incomplete predecessor",
  );

  // prepublishOnly is triggered by `npm publish`, which also runs before
  // "Create GitHub release". It must not include the gate directly either.
  const prepublishOnly = pkg.scripts["prepublishOnly"] ?? "";
  assert.doesNotMatch(
    prepublishOnly,
    /verify:release-completeness/,
    "prepublishOnly must not include the completeness gate directly",
  );

  // The verify:release-completeness script must still exist so the workflow
  // audit step can invoke it.
  assert.ok(
    pkg.scripts["verify:release-completeness"],
    "the verify:release-completeness script must still exist for the workflow audit step",
  );

  // The audit step must exist in the workflow and run AFTER "Create GitHub
  // release", so the current release is complete before the audit checks for
  // incomplete predecessors. This keeps detection without blocking repair:
  // the audit still fails the workflow (triggering alerts) when a predecessor
  // is incomplete, but it does not abort the run before the step that
  // completes the current release.
  const auditStep = stepIndex("Audit release completeness");
  const createRelease = stepIndex("Create GitHub release");
  assert.ok(
    auditStep > createRelease,
    "the completeness audit must run after the Create GitHub release step, not before it",
  );

  // The audit step must actually run the completeness verifier.
  const auditSource = executable(stepSource("Audit release completeness"));
  assert.match(pkg.scripts["release:audit"], /npm run verify:release-completeness -- --repair/, "the daily caller keeps its explicit repair contract");
  assert.match(
    auditSource,
    /npm run "\$AUDIT_SCRIPT"/,
    "the audit step must run the package-owned completeness verifier",
  );

  // The "Run release checks" step (which runs release:check) must run before
  // "Create GitHub release", confirming the ordering: release:check (without
  // the completeness gate) runs first, then publish, then the GitHub Release
  // is created, and only then does the audit run.
  const runChecks = stepIndex("Run release checks");
  assert.ok(
    runChecks < createRelease,
    "release:check runs before Create GitHub release, so it must not include the completeness gate",
  );
});

test("a probe called from inside a retry loop must only return status, not exit the step from within the loop", () => {
  // The successful `bun add` branch exited the step with `exit 0` from inside
  // the retry loop instead of returning status to loop-level termination. A
  // probe called from inside a retry loop must only return status; the loop
  // terminates normally on success via `break`, and the step exits after the
  // loop based on whether any attempt succeeded.
  const step = stepRunBody(workflow, "Verify bun install of published package");
  let foundInstallLoop = false;
  for (const header of step.matchAll(/\b(?:for|while)\b[\s\S]*?\bdo\b/g)) {
    const body = shellLoopBody(step, header.index! + header[0].length);
    if (body === undefined) continue;
    if (!INSTALL_COMMANDS.test(body) && npmInstalls(body).length === 0) continue;
    foundInstallLoop = true;
    // The loop body must not contain `exit` — the probe returns status to
    // loop-level termination (break), not to the step's exit. An `exit` inside
    // the loop body bypasses loop-level termination and prevents any cleanup
    // or post-loop logic from running.
    assert.doesNotMatch(
      body,
      /(?:^|[;\n])\s*exit\b/,
      "a retry loop probe must not exit the step from inside the loop; use break and exit after the loop",
    );
  }
  assert.ok(foundInstallLoop, "the Verify bun install step must contain a retry loop around a package-manager install");
});

test("retry guards reject every npm install family, including test and clean aliases", () => {
  for (const verb of ["it", "installt", "install-test", "installTest", "cit", "sit", "install-ci-test", "clean-install-test", "ic", "clean-install", "isntall-clean", "in", "ins", "inst", "insta", "instal", "isntall"]) {
    assert.equal(vacuousRetryLoops(`for attempt in 1 2; do npm ${verb} pkg; sleep 1; done`).length, 1, verb);
  }
  for (const verb of ["exec", "x"]) for (const flag of ["--package", "-p", "--package=pkg"]) {
    assert.equal(vacuousRetryLoops(`for attempt in 1 2; do npm ${verb} ${flag} pkg; sleep 1; done`).length, 1, `${verb} ${flag}`);
  }
});


test("npm install and retry guards distinguish every install alias from script and option operands", () => {
  const aliases = ["install", "i", "in", "ins", "inst", "insta", "instal", "isnt", "isnta", "isntal", "isntall", "add", "ci", "ic", "clean-install", "install-clean", "isntall-clean", "install-test", "installt", "it", "install-ci-test", "cit", "sit", "clean-install-test", "installTest", "installCiTest"];
  for (const alias of aliases) for (const prefix of ["npm", "npm.cmd", "command npm", "env CACHE=fixture npm", "npm --prefix fixture", "npm --cache=fixture", "npm -g", "npm --ignore-scripts true"]) {
    const installing = `${prefix} ${alias} pkg`;
    assert.equal(npmInstalls(installing).length, 1, installing);
    assert.equal(vacuousRetryLoops(`for attempt in 1 2; do ${installing}; done`).length, 1, installing);
    for (const verb of ["run", "run-script", "exec --no-yes", "x --no-yes", "view", "help", "config get"]) {
      const script = `${prefix} ${verb} ${alias}`;
      assert.deepEqual(npmInstalls(script), [], script);
      assert.doesNotThrow(() => assertNoNpmInstalls(script), script);
      assert.equal(vacuousRetryLoops(`for attempt in 1 2; do ${script}; done`).length, 0, script);
    }
    for (const verb of ["exec", "x"]) {
      const acquiring = `${prefix} ${verb} ${alias}`;
      assert.throws(() => assertNoNpmInstalls(acquiring), /must not install/, acquiring);
      assert.equal(vacuousRetryLoops(`for attempt in 1 2; do ${acquiring}; done`).length, 1, acquiring);
    }
    assert.deepEqual(npmInstalls(`npm --prefix ${alias} run ci`), [], alias);
  }
  // Explicit package requests also count as installs.
  for (const verb of ["exec", "x"]) for (const flag of ["--package", "-p", "--package=pkg", "-p=pkg"]) for (const prefix of ["npm", "npm --location global", "npm -L user", "npm --prefix fixture"]) {
    const acquiring = `${prefix} ${verb} ${flag} pkg`;
    assert.equal(npmInstalls(acquiring).length, 1, acquiring);
    assert.throws(() => assertNoNpmInstalls(acquiring), /must not install/);
  }
});

test("npm guards count repeated installs", () => {
  const bootstrap = 'npm install --prefix "$RUNNER_TEMP/npm-11.21.0" npm@11.21.0 --ignore-scripts --no-audit --no-fund';
  assert.doesNotThrow(() => assertPinnedNpmBootstrap(bootstrap));
  for (const separator of ["\n", "; ", " && "]) {
    assert.equal(npmInstalls(bootstrap + separator + bootstrap).length, 2);
    assert.throws(() => assertPinnedNpmBootstrap(bootstrap + separator + bootstrap), /only the pinned npm install/);
  }
});

test("npm guards allow printed package-acquiring commands", () => {
  for (const verb of ["exec", "x"]) {
    for (const prefix of ["echo", "printf '%s'", "npm run describe --", "command echo", "env CACHE=fixture echo", "command npm run describe --"]) {
      assert.doesNotThrow(() => assertNoNpmInstalls(`${prefix} npm ${verb} --package pkg`));
    }
    for (const prefix of ["", "command ", "env CACHE=fixture "]) {
      assert.equal(npmInstalls(`${prefix}npm ${verb} --package pkg`).length, 1);
    }
  }
});

test("npm guards detect timed installs without treating printed arguments as commands", () => {
  const bootstrap = 'npm install --prefix "$RUNNER_TEMP/npm-11.21.0" npm@11.21.0 --ignore-scripts --no-audit --no-fund';
  for (const wrapper of ["timeout 60", "timeout -s TERM -k 5 60", "timeout --foreground -- 1m", "command timeout 60", "env CACHE=fixture timeout 60", "timeout 60 timeout 30"]) {
    for (const install of ["npm ci", "npm exec --package pkg", "npm --location global install pkg"]) {
      assert.equal(npmInstalls(`${wrapper} ${install}`).length, 1);
      assert.throws(() => assertNoNpmInstalls(`${wrapper} ${install}`), /must not install/);
      assert.throws(() => assertPinnedNpmBootstrap(bootstrap + "\n" + wrapper + " " + install), /only the pinned npm/);
      assert.equal(vacuousRetryLoops(`for attempt in 1 2; do ${wrapper} ${install}; done`).length, 1);
    }
    for (const printed of ["echo npm ci", "echo npm exec --package pkg", "npm run describe -- npm exec --package pkg"]) {
      assert.doesNotThrow(() => assertNoNpmInstalls(`${wrapper} ${printed}`));
    }
  }
});

test("npm guards distinguish redirects from executable and printed npm arguments", () => {
  for (const prefix of ['2> install.log ', 'timeout 60 2> "install log" ', "2>&1 timeout 60 "]) {
    const install = prefix + "npm ci --ignore-scripts";
    assert.deepEqual(npmInstalls(install), [["npm", "ci", "--ignore-scripts"]]);
    assert.throws(() => assertNoNpmInstalls(install), /must not install/);
    assertNoNpmInstalls(prefix + "echo npm ci --ignore-scripts");
  }
});

test("Round HE npm bootstrap detection retains raw assignment spelling", () => {
  assertNoNpmInstalls('FO"O"=fixture npm ci');
  assertNoNpmInstalls('F\\OO=fixture npm ci');
  for (const prefix of ['FOO="fixture"', "env 'FOO=fixture'"]) {
    assert.deepEqual(npmInstalls(prefix + " npm ci"), [["npm", "ci"]]);
  }
});
