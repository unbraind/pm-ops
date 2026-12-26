# One daily release workflow

The shared workflow uses exact **npm 11.21.0** independently of the caller's `node-version` (default `22.18.0`). Jobs that install dependencies bootstrap npm with `--ignore-scripts` after setup-node and verify the active version first. Reconciliation defers bootstrap until a missing provenance runtime actually needs installation; empty and open-PR probes perform no npm installation. The metadata request job uses Node and HTTP directly without npm bootstrap. Bun mirror verification runs before npm bootstrap; only a configured caller bunx hook then bootstraps npm before its locked install. The root and private runtime `packageManager` declarations document the same pin; they do not replace the explicit setup. Hosted setup-node jobs bootstrap npm in their selected toolchain. Local on-demand recovery installs npm under a fresh writable temporary prefix, invokes its CLI explicitly with the current Node executable for every version probe, bootstrap and locked install, and removes the prefix after success or failure; it never modifies the global npm installation. The runtime resolves the adjacent npm CLI first, then standard npm installations on PATH (including POSIX symlink targets); it invokes the JavaScript CLI directly, including on Windows, and names the missing prerequisite if no CLI is available. PATH cannot switch the selected Node. Arbitrary binary shims and custom shell wrappers must expose a standard npm installation on PATH. Release jobs disable setup-node's implicit package-manager cache.

PR CI uses the same npm and tests Node `22.18.0` and `26` against fresh copies of both committed manifests/locks with the release tools' exact command: `npm ci --omit=dev --ignore-scripts --legacy-peer-deps --no-audit --no-fund`. The root dependencies and private provenance runtime also install with `--engine-strict` at their declared Node floor, independently of the exact-command check and the floating Node jobs. Dependabot lock updates must pass these gates before merging. Keep the pin, setup steps and lock gate aligned when upgrading npm; retain lifecycle suppression and the committed lock format.


`daily-release.yml` owns the release transaction. Callers own their schedule and package settings, pin one released pm-ops commit, and put its exact canonical release tag in the same `uses:` line as a comment (for example `# v2026.07.06` or `# v2026.07.06-2`). Preserve the `v` prefix, zero padding and any `-N` suffix. There is no second pm-ops version input. Dependabot's `github-actions` updater can update that SHA and comment together.

The starting implementation is [pm-github #152](https://github.com/unbraind/pm-github/pull/152) at `14b533a3dc944b245af6787628883e475446800b`, including [#149](https://github.com/unbraind/pm-github/pull/149). The upstream recheck found #152 merged at main `5f169971d4a5f37d48795512c2c100ccf571c8d9`; its release workflow is byte-identical to that baseline.

## npm install runtime inventory

Before this fix, release defaults used Node 22.18.0 (bundled npm 10.9.3); caller overrides inherited their selected Node's npm until a late upgrade. After this fix, every row uses npm 11.21.0 with the same selected Node. CI retains its Node 22/26 matrix; the lock compatibility job additionally tests exact Node 22.18.0.

| Install site | npm before | npm after |
| --- | --- | --- |
| `daily-release.yml`: global npm bootstrap in prepare, request, release | Node-bundled npm installs 11.19.0, after early tool work | Node-bundled npm installs and verifies 11.21.0 after Node setup in five jobs, in each optional coverage job and after Bun mirror verification for a configured caller hook; reconciliation installs it on demand before a locked runtime install; metadata request needs no npm bootstrap |
| `scripts/release-runtime.ts`: `installReleaseTools` production `ci` at the trusted source commit (prepare, release, recover) | Node-bundled npm; 10.9.3 by default | 11.21.0 |
| `scripts/release-runtime.ts`: `ensureReleaseRuntime` production `ci` in the private provenance runtime | Node-bundled npm for early continuation/recovery; 11.19.0 after the late upgrade | 11.21.0 |
| `daily-release.yml`: prepare / Install dependencies (`npm ci`) | 11.19.0 | 11.21.0 |
| `prepare-coverage/action.yml`: shard and report jobs (`npm ci`) | New | 11.21.0 |
| `daily-release.yml`: release / Install optional hook dependencies (`npm ci --ignore-scripts`) | 11.19.0 | 11.21.0 |
| `daily-release.yml`: audit / Audit release completeness (`npm ci --ignore-scripts`) | Node-bundled npm; 10.9.3 by default | 11.21.0 |
| `daily-release.yml`: alert / Report release failure (`npm ci --ignore-scripts`) | Node-bundled npm; 10.9.3 by default | 11.21.0; failed setup skips dependency installation; a failed configured alert falls back to a dependency-free GitHub issue, deduplicated by run |
| `daily-release.yml`: verify_bun / optional caller bunx hook (`npm ci --ignore-scripts`) | Node-bundled npm; 10.9.3 by default | 11.21.0 |
| `ci.yml`: Linux and Windows global npm bootstrap | Node-bundled npm installs 11.21.0 | Same, plus active-version verification |
| `ci.yml`: Linux root `npm ci`, Windows root `npm ci --ignore-scripts` | 11.21.0 | 11.21.0 |
| `ci.yml`: private provenance `npm ci --prefix .github/release-runtime --omit=dev --ignore-scripts --engine-strict --no-audit --no-fund` | 11.21.0 | 11.21.0 |
| `ci.yml`: release-lock fresh root and private runtime production `ci` | Absent | 11.21.0 |
| `ci.yml`: release-lock strict-engine root and private runtime production `ci` at Node 22.18.0 | Absent | 11.21.0 |

`release.yml` delegates to the shared workflow and has no install commands of its own. There are no other npm install commands in the workflow/script corpus. Consumer acceptance subprocesses inherit CI's pinned npm; explicit old-npm refusal controls remain deliberate negative tests. Bun installs continue using Bun.

Custom changelog renderers can use PM Changelog's declared switches without an operand, including `--dependency-updates` and `--check-links`. Use `--fail-on-omitted` in check hooks to reject missing closed items. With `--all-release-tags`, `--no-verify-remote-release-tags` uses local tags without a remote read. The same rules apply to arguments forwarded by npm or Bun. For renderer-specific options with a value, use `--option=value` when a separate operand could be mistaken for `--include-empty` or the `--` separator.

### Not supported (refused by design)

The pinned fleet contains 142 release hooks and 144 reachable script bodies across 39 manifests. Package hooks use direct generators, Node scripts, npm forwarding, and Just recipes, with literal option positions and quoted, inline, and separate operands. The Git bookkeeping posthook uses grouped conditionals, stdout and descriptor redirections, and `&&` and `||`. Pinned workflow bodies also use loops with `break` and `continue`, `case` arms, top-level here-documents, here-strings, pipelines, `exit`, scalar assignments, command substitutions, and quoted `GITHUB_ENV` writes and reads.

| Construct | Diagnostic | What to do instead |
| --- | --- | --- |
| Command-position `time` anywhere in a release hook or participating release or publish step | `release_hook_unsupported_construct` names the step or hook | Remove the prefix or measure the step from the workflow. Argument text such as `echo time` is supported. |
| `npm run env` without an explicit nonempty script, or an absent `--if-present` target as the only notes renderer | `release_hook_unsupported_construct` names the hook | Declare a renderer in the manifest. Put unrelated diagnostics in their own workflow step. |
| Any `printf` or `cat` command in a package release hook, including literal logging and here-documents | `release_hook_unsupported_construct` names the command and hook | Move logging or input handling into a committed script. |
| A dynamic word in a custom renderer's option position | `release_hook_unsupported_construct` names the hook | Use literal option names and pass dynamic data as a known option's value. |
| A separate custom renderer `--title` value that shell expansion can split or remove | `release_hook_unsupported_construct` names the operand and hook | Quote the operand, for example `--title "$TITLE"`. |
| Redirect-only command with an unresolved destination in a package release hook | `release_hook_unsupported_construct` names the redirect and hook | Use a literal filename or move the redirection into a committed script. |
| A here-document opener inside a double-quoted command substitution in a participating release or publish body | `release_hook_unsupported_construct` names the construct and hook | Use a top-level here-document or move the substitution into a committed script. |
| Conditional directory changes that make the generator's project context ambiguous | `context change cd` (or the corresponding directory-changing command) | Leave directory changes outside the package hook or use a committed script. |
| `case` directly in a `while` or `until` condition in a workflow changelog hook | The date audit reports `Shell grouping or substitution` | Use an ordinary loop condition and move the `case` into the body or a script. |
| `bash -c` with a trailing positional word interpreted by the audit as a `time` prefix | `release_hook_unsupported_construct` names the timing prefix | Pass only the command string, or use a committed script when positional arguments are needed. |
| Date flags passed as `--pm-arg` data | Preparation reports a missing date policy on the unversioned shape. The PM CLI reports `unknown_option` when given that operand. | Pass release date flags to the generator and reserve `--pm-arg` for supported PM CLI arguments. |
| Changing npm's `script-shell` between changelog and notes hooks when notes require `pipefail` | The incompatible shell exits nonzero and generation stops | Keep the configured npm script shell stable through the release, or move shell-specific setup into a committed script. |
| `pipefail` in a hook run as an implicit npm workspace member when the shell probe reports `ENOWORKSPACES` | `release_hook_unsupported_construct` names `pipefail` and the hook | Use a standalone npm project for the hook, or move the shell option into a committed script. |
| A PATH-selected Node wrapper with behavior that depends on its symlink invocation path | The lifecycle probe reports `unknown` if the wrapper cannot run through its real path | Use the Node installation selected by the reusable workflow. |
| Changelog, manifest, or receipt destination with a symlink component, multiple hard links, a non-file target, or colliding receipt names | The error names the path and reason | Choose distinct filenames below existing real directories. An absent file or regular file with one link is supported. |

When changelog generation or manifest preparation reports that output and receipts
committed but staging cleanup failed, the command exits nonzero. All files that
the invocation intended to write are already committed. Verify those files,
restore removal access, then remove only the staging directories named in the error.
Retrying removal alone avoids appending another receipt. If a separate write or
rollback failed, use that diagnostic. Preserve any original file named for recovery.

## Diagnose an npm OIDC exchange 404

The `request` and `release` jobs fail when the authenticated npm OIDC token exchange returns HTTP 404. Each checks public package metadata separately with an unauthenticated GET. HTTP 200 confirms the registry returned a document. The document must identify the requested package and show a currently published version before the jobs advise checking trusted publishing.

| Public metadata result | What to check |
| --- | --- |
| HTTP 200 with a matching package and a published version entry | Verify or configure the npm trusted publisher for the caller's organization, repository, workflow filename and environment. Verify that it allows the `npm publish` action. |
| HTTP 200 with a matching package's unpublish record and no versions | Check npm's unpublish policy before selecting a package name or version. |
| HTTP 404 | The package is not visible publicly. Confirm the exact package name and intended visibility. For a new public package, arrange its first public publish before configuring trusted publishing. |
| HTTP 200 with incomplete, invalid, or conflicting metadata, any other status, or a transport error | The public lookup is inconclusive. Retry it when the registry is reachable. |

To inspect the registry's version and unpublish records locally, replace the example name with the package name. For scoped packages, keep the leading `@` and encode the single slash as `%2f`.

```sh
curl -q -fsS --max-time 30 --globoff -- 'https://registry.npmjs.org/@scope%2fpackage' |
  jq '{name, unpublished: .time.unpublished, versions: (.versions // {} | keys)}'
```

See the [npm unpublish policy](https://docs.npmjs.com/policies/unpublish/) for rules on reusing an unpublished package name or version.

## Inventory

Snapshot: 2026-10-19, freshly fetched `origin/main`. Each readable workflow was read with `git show origin/main:.github/workflows/release.yml` and hashed as raw bytes with MD5. The expected 29 large copies are not the current eligible corpus: **28** package workflows are readable, `pm-observer` has no workflow, and `pm-memory` has no fetchable origin. The core pm-cli repository is outside the authorized scope. No consumer checkout was edited. Several workflows have 134–626 lines, rather than 850–1,050.

[release-divergences.json](release-divergences.json) records every compared structural difference, its category, resolution, main SHA, raw MD5, and hashes of both compared values. The comparison unit is a top-level field, job field, whole named step, or step order; a missing field/step is included. Whole-step classifications describe their primary purpose; a package-specific step can also contain stale boilerplate. Raw MD5 retains whitespace/comment differences that YAML parsing removes. This is an inventory, not a claim that every nonbaseline line is defective.

- **(a)** Cosmetic or stale: names, repository names in prose/URLs, schedules, comments, ordering, and tool/runtime pin currency. The caller keeps the schedule; the shared workflow owns pinned actions and tools.
- **(b)** Package needs: approval guards, Cargo/just, source/version stamping, committed dist, full-window or self-hosted pm-changelog scripts, failure reporting, recovery, isolated artifact preparation, extra publish targets, bundles, and Postgres. These become the inputs below, maintained package scripts, or shared protections applied universally.
- **(c)** Defects: same-day suffix releases; stale PR snapshots; unsafe/fork/human branch adoption; capped or nondeterministic PR selection; blocking superseded cleanup; weak provenance reconciliation; stale dist; tag races; missing main gates; and Bun hiding or blocking a GitHub Release. These are centralized rather than copied.

28 readable package copies, 28 distinct MD5 values. The structural comparison records **123 cosmetic/stale (a), 318 package needs (b), 272 defect differences (c)**, 713 total. Counts are deltas, not mutually exclusive repository counts.

| Package | Main SHA | Lines | Raw MD5 | a/b/c deltas | Legitimate need or migration note |
| --- | --- | ---: | --- | ---: | --- |
| pm-ado | `60e82831e38c` | 855 | `7363ad9313ba52fab0dec2f0abafec33` | 1/4/7 | Approval variable; breaking-change changelog option |
| pm-beads | `90898c908fb9` | 935 | `e4e02c00da9304b0b46d33731916b616` | 1/9/7 | Failure issue reporting |
| pm-brand | `977976cfd929` | 134 | `12c16394e802fb38ed45500bdc3bae3d` | 10/22/14 | Approval variable; reviewed fixed-version policy; read-only artifact preparation |
| pm-brief | `b89eb224b15b` | 881 | `94822d2af745edaa400db5cadee285c5` | 1/10/7 | Failure issue reporting |
| pm-changelog | `d80fdea89c7b` | 950 | `3d48e8f35562c3ed90b49d0c7a78dc71` | 3/6/10 | Self-hosted changelog generator; src/extension.ts and committed dist; missing Release recovery |
| pm-context | `838e3d6c21e5` | 1050 | `c3c4f85dd505b634cdbd5419466bb2c6` | 1/13/8 | Resume prepared metadata without rewriting notes; failure issue reporting |
| pm-csv | `96c2c825800f` | 915 | `84e970e0f4864aca0fc42faa7735483a` | 1/9/8 | Failure issue reporting |
| pm-gantt-chart | `36e59128e6f9` | 904 | `1b5f05f05f5b1b2557986418b88f2f38` | 2/11/7 | Full-window notes; failure issue reporting |
| pm-github | `09412243e254` | 846 | `a76b274389ae687c8ec599dbbb58f94b` | 1/1/5 | Pure release planning baseline from #149; #152 is not yet on main |
| pm-graph | `a9175ac6b92c` | 890 | `306f7a6dcf1e381840de142ba8f48b1c` | 1/3/7 | Full-window notes |
| pm-jev | `ff792f54db5a` | 958 | `c7efe5d0804b07bce4e81c22332acb0c` | 13/36/16 | Approval variable; read-only artifact handoff; missing Release recovery |
| pm-jira | `48d2fa6cc14a` | 860 | `8915a8bf5dbc5dd8a9bb276fbbffe301` | 1/3/7 | Full-window notes |
| pm-linear | `61abe04bcd26` | 939 | `9bcf9ec52a31e319acb94c7af3bb4627` | 1/1/8 | None beyond common npm hooks |
| pm-lint | `66a2af13a7e1` | 958 | `d3f5a878ab279b15935fcc7e41ce5189` | 14/36/16 | Approval variable; read-only artifact handoff; missing Release recovery |
| pm-ops | `c3af218f2f05` | 949 | `8dd55cfa1ffc163143392d25496e6910` | 1/4/9 | Release completeness audit after publication |
| pm-presets | `35b08d4e26d0` | 853 | `db53f364f4789a7a9773e78007f8c6d9` | 1/3/7 | None beyond common npm hooks |
| pm-review | `7a3794a32c42` | 941 | `2f99a8e38a33ebf2a90e263bb71bdbdc` | 14/36/16 | Approval variable; read-only artifact handoff; missing Release recovery |
| pm-rl | `671509843010` | 626 | `6940aee163335796d68b63c73e8ce71e` | 2/4/12 | Approval variable |
| pm-rlm | `a82a55754425` | 958 | `a045ecca777c093ed15887d9786a1891` | 14/36/16 | Approval variable; read-only artifact handoff; missing Release recovery |
| pm-rust | `22f6243cc443` | 586 | `92859729b879af3f057fc30b015a103b` | 7/12/13 | Cargo/just toolchains, crate and justfile stamping; GitHub-only; locked parity oracle |
| pm-slack | `34e9e2023c12` | 853 | `bd0a5e9399d84c5e73c6d6051e56a3c0` | 1/3/8 | Committed dist |
| pm-slack-standup | `8b86e1f06f45` | 852 | `3785e4fc22307d663e6838d23c48db9e` | 4/3/7 | Committed dist |
| pm-starter | `d75b29b63646` | 852 | `49c6832913434dda3b8bb23e4c2d915b` | 1/3/7 | Committed dist |
| pm-swarm | `b92f8fff70da` | 958 | `c9a9d75958cda84e9a03b36c45ee76cd` | 14/36/16 | Approval variable; read-only artifact handoff; missing Release recovery |
| pm-todos | `e755d02c49b6` | 845 | `1a85ac747eea1c27474e3249f1762bb3` | 2/2/6 | release:update-version script |
| pm-ts-starter | `c883f363a12a` | 852 | `bcd1f265045091901a192fed4630e199` | 1/3/7 | Committed dist |
| pm-vcs | `7609e6c61980` | 613 | `bb5da946b51d2246feeba7205f74630d` | 5/4/12 | Self-host verification/bundle via package hooks; legacy fixed changelog date |
| pm-web | `8e9cc9713778` | 929 | `b03c39fefdfa4f5ffcffd1914202d5ab` | 5/5/9 | Postgres checks; src/index.ts and committed dist |

The inventory main snapshot predates #152; the implementation uses its audited PR head. The final fetched main workflow matches it exactly. The five newer artifact workflows (pm-jev, pm-lint, pm-review, pm-rlm, pm-swarm) and pm-brand demonstrate read-only preparation; that protection is shared by all callers here. pm-brand's reviewed fixed-version policy uses `version-policy: package`, retaining its existing release approval variable. Its version must change in a reviewed PR before another coordinate becomes eligible.

## Transaction and invariants

1. The `prepare` job has `contents: read` and `pull-requests: read`. It refreshes current main, resolves the workflow's own version, installs dependencies, and reads PR candidates through a file. Only same-repository PRs authored by `app/github-actions` with a complete `release/YYYY.M.D` branch name (optionally suffixed `-N`) are eligible. Numeric coordinate and PR number order decide selection. The 1,000-candidate guard fails closed if the CLI result might be truncated. No payload is exported through the environment.
2. `decideDailyRelease` blocks an existing daily tag and unchanged trees/heads. A tree in which only files below `.agents/pm` changed since the last release counts as unchanged: tracker records are no part of a package, and the daily issue sync alone would otherwise publish a version whose notes say "No changes.". Their changelog entries appear with the next release. It also checks actual GitHub Release publication dates in the configured timezone, so resuming an older version still counts toward today's cap. Reviewed-package mode refuses an already tagged package version. It refreshes a stale eligible PR from current main, never from that PR's old snapshot. It never generates a same-day `-N` release. Daily npm callers resume an untagged version already on main, including its existing suffix, across calendar-day rollover; padded and unpadded tags count as the same complete coordinate.
   For resumed releases, the verified merge commit’s committer day supersedes the `RELEASE_TIMEZONE` heading wording in issue #292. The release timezone governs scheduling, the version coordinate and the daily publication cap. Preparation uses the UTC day expected on GitHub's squash commit for the changelog heading and records it in the immutable npm candidate receipt. When that day differs from the version day, preparation writes the same `--date-fallback` pin in the configured hooks and the conventional prepend `changelog` script where they use the managed date policy. Before publishing new artifacts or creating a continuation tag, continuation checks the date policy in the configured `package.json` hooks against the literal date prefix of the verified merge commit's `%cI`, the same value the tagged generator uses. The changelog check and notes generation run during preparation. Receipts prepared by older workflow pins can still require explicit retirement after a heading mismatch. For a versioned `--all-release-tags` hook with a fixed cutoff, remove `--until` or update it to the new planned heading day in `package.json` before preparing again.
   Both first-run and resumed coordinates use the existing `npmVersionToTag` formatter: `2026.8.9-2` produces `v2026.08.09-2` and a new `release/2026.08.09-2` branch. PR titles, release commits and GitHub Releases consume that same planned tag. Refreshes retain the verified existing PR branch name, including legacy unpadded names.
3. Version stamping uses the existing TypeScript lexer for extension descriptors, not a regex matching the first arbitrary `version` property. npm projects update package/lock/manifest metadata, run the optional prepare hook, rebuild dist cleanly, generate/check CHANGELOG.md with package-owned pm-changelog scripts, and generate notes with the notes script. Rust updates Cargo and the committed justfile date, then uses the package's pinned just recipes. This preserves its changelog SDK pairing and locked parity oracle.
4. npm and Bun run the configured verification gate before preparation is accepted. Each invocation gets its own directory under `RUNNER_TEMP` for `TMPDIR`, `TMP`, `TEMP`, and the default npm and Bun caches. Put disposable fixtures in the platform temp directory and keep build products and release evidence in their usual locations. The adapter measures only its scratch, removes it on success or failure, and logs one line per invocation with allocated bytes and inodes and filesystem availability before the gate and after cleanup. Detached descendants can retain those temp and cache paths. The adapter retries the full removal up to three times on transient errors, retains a failed script's exit status and diagnostics, and fails an otherwise successful check if cleanup fails. The standalone CI release-gate action applies the same retry to its own scratch. The caller's checkout, `dist`, and the pack handoff are outside that cleanup. A failed gate stops preparation. Rust runs `just release-check`. A read-only job stamps `.github/pm-release-candidate.json` with version, base SHA, run/attempt and configuration digest before verification, then commits the verified local metadata and packs the verified npm artifact with lifecycle scripts disabled. When `npm-publish` and `bun-verify` are both enabled, the caller's `@unbrained/pm-cli` devDependency (or the release tools' fallback) must be an exact `YYYY.M.D` version with an optional numeric `-N` suffix before packing, matching the later Bun installation check; in that configuration ranges and tags stop preparation before publication. GitHub-only (`npm-publish: false`) and Bun-disabled callers skip this check and need no exact pin. A Git bundle, tree/commit identities, SHA-256 of the package, and notes cross the artifact boundary.
5. The `request` job verifies that handoff, checks npm OIDC identity before mutating a branch when `npm-publish: true`, verifies the base has not moved, and leases all branch writes. An existing unverified branch is refused. A retired merged bot branch may be reused only after its exact head and retired receipt are freshly revalidated; the push still uses the prepared lease. It persists the exact candidate receipt, then requests protected squash auto-merge with `--match-head-commit` and exits. There is no runner-held PR-check wait or timeout diagnosis. The request checks the receipt's heading day against the current UTC day before writing the candidate and again immediately before submitting protected squash. A rollover rejects the stale handoff and uses the existing bounded restart to run preparation again from current main, even when main has not advanced. The new run rewrites the hooks, regenerates the changelog and notes, reruns the gate and creates a fresh receipt. Any existing open candidate is updated through the same verified refresh journal and leased push. The initial request and refresh recovery run the same review cleanup before requesting a merge. It checks the bot-owned PR at the prepared head and resolves an open thread only when the paginated thread list reached its terminal page and the thread’s complete, nonempty comment set comes from `sourcery-ai`, `cubic-dev-ai`, or `coderabbitai` Bot accounts. Human replies, unknown bots, missing authors and truncated comment sets remain subject to GitHub branch protection. Superseded receipt retirement is persisted and confirmed before close, and every retirement/close failure fails visibly. Cosmetic metadata edits are best-effort; durable candidate persistence is mandatory before auto-merge. Merged branch deletion retains its prepared-head lease.
6. The caller runs an hourly reconciliation-only schedule and catches up before daily preparation. The `reconcile` job, whose continuation code uses only Node built-ins, loads tools at `job.workflow_sha`, reads the durable PR receipt and live GitHub/npm evidence, and exits without installing project dependencies when no candidate is pending; no npm bootstrap runs. Open PRs stay pending; a changed base permits fresh preparation. A reconcile-only run whose probe decides `refresh` first disables the open candidate's auto-merge, appends one workflow comment naming the prepared base and the live main SHA, and redispatches the caller on main without inputs under the same two-dispatch budget; the dispatched full run refreshes the candidate and re-arms protected squash, while an exhausted budget keeps the candidate disarmed and fails reconciliation so the configured alert reports it. If main moves before prepare admission or before request writes its branch, or if the request observes a UTC heading rollover, a dedicated `restart_prepare` job redispatches the same caller on main without inputs. It permits at most two bot dispatches per caller workflow and release calendar day, counting `triggering_actor.login` (falling back to `actor.login`) equal to `github-actions[bot]` in the caller's main-branch `workflow_dispatch` run history since the start of that day. Owner dispatches do not count. It reads live GitHub publication dates in the release timezone before dispatch and stops if `publishedToday` is true. Unreadable or incomplete history or publication evidence fails closed with a clear error. Exhaustion retains the refusal and the rejected run reports the reason. Every dispatched run repeats version stamping, build, changelog, verification and immutable candidate creation at its own exact trigger SHA; no existing artifact is retargeted. The rejected run remains failed and logs old head, new head and restart count in the restart job summary. Reconciliation-only dispatches a preparation restart only for that stale-candidate refresh; explicit retirement never dispatches one. An operator may explicitly retire open, manually closed or merged unpublished intent, including when preparation evidence has expired or been deleted. Cancellation still requires exact ownership/head and live absence of publication evidence; open intent is durably retired and its closure confirmed. Fresh preparation can reuse the exact retired head under its existing lease. If the branch points to an orphaned candidate, the request job follows the archive procedure in the migration guide. Later cleanup or audit failure does not invalidate a successful preparation job; missing, skipped, failed, ambiguous or truncated job proof is refused. A merged candidate enters `release` only after exact head/tree/run/artifact/configuration/protection checks. Preparation workflow paths normalize the [REST API’s documented `path@main` form](https://docs.github.com/en/rest/actions/workflow-runs), with same-repository and main-ref checks. New npm publication requires workflow trigger SHA = merged default-branch SHA, preserving provenance source identity. When main advances after the protected squash, reconciliation checks ancestry, creates the candidate tag at the merge commit and dispatches the caller on that tag. The child reads the active receipt, owned PR, live tag and event SHA before publishing the verified bytes. An automatic retirement of an unpublishable merged candidate records the reason and fails the run. Already attested npm publication may repair its exact tag/Release after main advances. A caller-configuration change can retire only untouched unpublished intent, including an open PR after disabling its auto-merge; publication evidence or a mismatched attempt journal requires operator reconciliation. The reconcile job uses `contents: write` to disable a live auto-merge request and `pull-requests: write` to record retirement and close the PR. If writing the receipt fails after cancellation, the open PR stays discoverable for the next reconciliation. No push or PR-closed notification is needed. The same `daily-release` concurrency group serializes schedules and manual retries; do not add a caller group with the same name. See [the migration and recovery contract](release-migration.md).
7. npm trusted publishing uses OIDC and `--provenance --ignore-scripts`. No stored npm token is accepted. The packed artifact is published; package scripts do not run in the privileged job by default. If a coordinate already exists, registry-served SLSA provenance must bind its SHA-512 artifact digest and source commit before it can be reconciled. The verifier authenticates its Sigstore signature, Fulcio executing-workflow identity and transparency evidence, independently checks the certificate source repository/commit/ref, and binds the signed repository, workflow path, source commit, artifact digest and admitted source ref. For provenance, the admitted source ref is main or the exact candidate release tag. Before the first publish request, a bot comment records the attempt identity. A later absent registry coordinate with an existing attempt is an explicit ambiguous-outcome refusal, never permission to republish. The publisher retains its bounded provenance visibility readback. A successful npm response alone does not bypass the provenance readback.
8. Extra publish hooks run before GitHub Release creation. A resumed npm release already has its dispatch tag. The remote tag must name the verified commit. A separate read-only job verifies Bun installation and bunx activation in a disposable tracker. Every Bun install attempt binds a fresh cache under runner temp and clears the configured cache before querying the registry. The library smoke import can leave a descendant with the probe as its working directory. Probe cleanup retries the full removal on transient errors, preserves the import failure, and reports a permanent removal failure after a successful import. Bun failure stays visible; the GitHub Release is already created after publication and tagging. Post-release hooks can upload self-host bundles. Their bot journal records attempt and completion, and the candidate receipt survives until completion. Recovery after GitHub Release creation runs a never-started hook; a completed hook is skipped. An interrupted attempt requires operator verification and is never blindly replayed. Set `audit-script` for package-owned completeness checks: its separate job runs after release, recovery and Bun verification, including days with no new release, and passes `GH_TOKEN` for explicit repair opt-in. Its failures feed the isolated alert job. Hooks are npm script names, passed through environment values, never interpolated shell source.
9. A tagged unchanged head may repair a missing GitHub Release using the read-only job's notes. The `recover` job has only `contents: write` and `actions: read` (to read the original publication run); it neither republishes npm nor changes a tag, and checks matching npm provenance first when npm publication is enabled. The optional `alert` job alone receives `issues: write`. It attempts the configured script even if npm bootstrap or dependency installation fails; a failed bootstrap skips locked installation. If the script fails, gh reports the failure without project dependencies, deduplicating against any issue that references the failed workflow run's ID, so an alert issue with any title that names the run suppresses the fallback. Callers should reference the workflow run (its ID is available as `GITHUB_RUN_ID`) in their alert issues for that deduplication. Failed issue lookup or creation remains visible.

The release job accepts `publish`, `recover`, and `complete` from reconciliation. The npm publisher, extra publish hook, and tag push accept only `publish` or `recover` from fresh verification. In `recover`, the publisher checks the already-published artifact's attestation before proceeding. Empty or unrecognized verification outputs do not admit publication. A `complete` decision skips those steps and installs hook dependencies only if a post-release hook is configured. The post-release hook and intent completion accept `complete` directly, or `publish`/`recover` after successful GitHub Release creation. Both recheck live evidence for `complete` before acting.

The audit job explicitly accepts the known probe actions other than `resume`, including an empty action on a no-receipt run. It uses `!cancelled()` so skipped or failed release/recovery dependencies do not impose the default success guard. GitHub documents both the [dependency skip rule](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idneeds) and the [recommended status-check expression](https://docs.github.com/en/actions/reference/workflows-and-actions/expressions#status-check-functions).

The self-pilot and external callers load planner tools from the exact trusted workflow commit and install only its locked planner dependencies without lifecycle scripts; provenance verification uses a separate private lockfile with audited transitive overrides. The declared pm-ops version need not exist on npm. External callers still resolve the canonical reusable workflow release tag; the candidate records the selected tools commit and publication replays that source after checking the original run's referenced workflows. The new continuation code always comes from the immutable workflow commit and imports only Node built-ins. Required-check enumeration on main uses contents-read REST branch data and the exact-head GraphQL check and review rollup. The main branch rules endpoint must confirm the absence of unsupported active rulesets. All actions use full commit SHA pins. Workflow-wide permissions are empty. Input paths are constrained to the workspace, including symlink resolution. npm hooks are optional, explicit package code; when configured, their dependencies are installed with lifecycle scripts disabled.

GitHub documents that [`job.workflow_sha`](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts#job-context) identifies the workflow defining the current job. The resolver matches that commit against public release tags, peels annotated tags, normalizes padded versions, rejects ambiguity and refuses an untagged commit. Caller context remains the calling repository. Caller permission checks require `checks: read` for new pins; only legacy workflow SHAs in `release-metadata.json` may omit it. Legacy status is derived, not hand-kept: a canonical release whose `daily-release.yml` cannot consume the `publication-commit` dispatch input never dispatches its caller at a tag, so every pin below it is legacy by construction. Each `--write-metadata` refresh recomputes that set from the canonical tags' own deployed callees, read through the same `gh api`/public-curl transport pair as the tag enumeration; a release that predates the reusable workflow deploys no callee at all. GitHub also documents that [reusable workflow permissions can only be maintained or reduced](https://docs.github.com/en/actions/reference/workflows-and-actions/reusing-workflow-configurations).

The reconciliation probe plans from live metadata: run/attempt, immutable artifact ID, availability and source/protection evidence. It does not download or hash the payload and its planned action does not authorize publication by itself. After download, every executing continuation transition (`verify`, `attempt`, `post-hook`, `complete`) calls `verifyReleaseHandoff` before remote reads or effects. That is the handoff byte-binding boundary: exact candidate JSON, notes SHA-256, package SHA-256 and package SHA-512 integrity must agree. TypeScript packages verify their tarball even with npm publication disabled; Rust verifies the canonical empty package payload recorded during preparation. Registry provenance remains an independent binding of already-published bytes.

The runtime bootstrap waits for each script-disabled npm command and then
attempts to remove both its private prefix and cache. Retirement verification
reads the private snapshot only after `gh run download` finishes extraction.
Removal failures are reported separately from npm or download failures and
stop the workflow when its command would otherwise have succeeded.

## Job permissions

These are the explicit job permission requests in `.github/workflows/daily-release.yml`. Workflow-wide permissions are empty; unspecified scopes have no grant. The caller remains the permission ceiling. See [GitHub's job permission reference](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idpermissions).

| Job | Permission requests | Purpose |
| --- | --- | --- |
| `reconcile` | `contents: write`, `pull-requests: write`, `actions: write`, `checks: read`, `issues: read` | Discover intent, inspect protection, retire owned intent, approve waiting CI, disarm a stale open candidate and redispatch its preparation. |
| `check_resume_heading` | `contents: read` | Check the prepared npm hooks at the verified merge before tag creation. |
| `resume_merged` | `contents: write`, `actions: write`, `pull-requests: read` | Recheck the owned merge, create or reuse its tag and dispatch its caller. |
| `prepare` | `contents: read`, `pull-requests: read` | Read source and candidate PRs; prepare verified artifacts. |
| `coverage_shard` | `contents: read` | Collect one index from the stamped tree. |
| `coverage_report` | `contents: read` | Validate and join one lane of coverage receipts. |
| `restart_prepare` | `contents: read`, `actions: write` | Redispatch only a rejected preparation, after checking the daily cap and two-restart bound. |
| `resume_refresh` | `actions: read`, `contents: write`, `pull-requests: write` | Read the recorded artifact and request protected auto-merge for an interrupted refresh. |
| `request` | `actions: read`, `contents: write`, `pull-requests: write`, `id-token: write` | Read retirement run evidence, archive verified orphaned heads and request protected auto-merge after the npm OIDC preflight. |
| `release` | `contents: write`, `pull-requests: write`, `actions: read`, `checks: read`, `issues: read`, `id-token: write` | Revalidate run, artifact and protection evidence; publish verified bytes and complete journals. |
| `audit` | `contents: write` | Run package-owned completeness repair. |
| `alert` | `contents: read`, `issues: write` | Read the alert hook and report release failures. |
| `recover` | `contents: write`, `actions: read` | Read the original publication run, verify provenance and repair the GitHub Release. |
| `verify_bun` | `contents: read` | Check the published package in a disposable Bun tracker. |

## Caller refs and credentials

Publication requires `release-enabled`. On a bot tag dispatch with approval disabled, reconciliation fails immediately and the configured alert reports the refusal.

| Caller ref | Jobs |
| --- | --- |
| Main only | `check_resume_heading`, `coverage_shard`, `coverage_report`, `prepare`, `recover`, `request`, `restart_prepare`, `resume_merged`, `resume_refresh` |
| Main or exact bot dispatch | `alert`, `reconcile`, `release`, `verify_bun` |
| Main or successful release | `audit` |

Main is `refs/heads/main`. An exact dispatch must be a `workflow_dispatch` by `github-actions[bot]` on `refs/tags/v<version>`, with the supplied `publication-commit` and the live tag target equal to the owned PR merge and `github.sha` and `retire-unpublished` disabled. An audit triggered off main requires a successful `release` job. The audit and alert jobs check out main to run their configured scripts.

The `resume_merged` job uses `GITHUB_TOKEN` to read the owned PR, create the release tag once, read its target back and request a tag dispatch. The release job uses npm OIDC. [GitHub dispatch event and SHA](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_dispatch)

## Inputs

| Input | Type | Default | Meaning |
| --- | --- | --- | --- |
| `reconcile-only` | boolean | `false` | Hourly recovery without admitting a fresh release |
| `release-enabled` | boolean | `true` | Approval gate; pass the existing repository variable comparison for unapproved packages |
| `npm-project-dir` | string | `.` | Relative npm project directory; Rust uses the crate root |
| `npm-script-shell` | string | `(empty)` | Overrides npm's script shell in the prepare, coverage, pre-dispatch heading check and release jobs. Hooks that use `pipefail` must use a supported shell from this input or a literal `script-shell` in the npm project's committed `.npmrc`. |
| `node-version` | string | `22.18.0` | Node runtime for release tools; npm is pinned separately to 11.21.0; semver selectors must admit a supported stable runtime |
| `retire-unpublished` | boolean | `false` | Explicit operator cancellation with reconcile-only enabled. Supports owned open, manually closed or merged intent, including failed npm attempts after the visibility window. See [operator retirement](#operator-retirement). |
| `release-timezone` | string | `Europe/Vienna` | Calendar timezone for the single daily release |
| `rust` | boolean | `false` | Use Cargo versioning and just release-check instead of npm project hooks |
| `rust-toolchain` | string | `1.90.0` | Rust stable toolchain including clippy and rustfmt |
| `rust-nightly` | string | `nightly-2026-08-06` | Rust coverage toolchain including llvm-tools-preview |
| `prepare-script` | string | `(empty)` | Optional npm script after version stamping, before the build |
| `build-script` | string | `build` | npm build script; empty skips the build |
| `verify-script` | string | `release:check` | Required npm gate for release preparation |
| `coverage-shards` | number | `0` | Optional [prepared-tree coverage](#prepared-tree-coverage) for npm projects. Use 1–128 shards per lane. |
| `changelog-script` | string | `changelog:full` | pm-changelog generation npm script |
| `changelog-check-script` | string | `changelog:check` | Single pm-changelog verification invocation. Preparation passes `--check-pending` to the selected hook. |
| `notes-script` | string | `release:notes` | pm-changelog release notes npm script |
| `publish-script` | string | `(empty)` | Optional npm hook for extra publish targets, after npm and before GitHub Release creation |
| `post-release-script` | string | `(empty)` | Optional npm hook after GitHub Release creation, e.g. upload self-host bundle |
| `audit-script` | string | `(empty)` | Optional completeness audit after release/recovery, including no-change days; grants contents write for package-owned explicit repair |
| `release-files` | string | `(empty)` | Additional newline-separated repository-relative files to commit (no globs) |
| `npm-publish` | boolean | `true` | Publish npm with OIDC; false for a GitHub-only crate release |
| `bun-verify` | boolean | `true` | Verify the published npm coordinate installs with Bun |
| `bunx-script` | string | `(empty)` | Optional npm script for package-specific bunx acceptance after installation |
| `postgres` | boolean | `false` | Provide the synthetic Postgres service required by pm-web release checks |
| `alert-script` | string | `(empty)` | Optional npm script for failure reporting in a separate issues-write job |
| `version-policy` | string | `daily` | daily bumps the date automatically; package preserves a maintainer-reviewed package.json version |

The reusable workflow's `recover` job can repair a missing GitHub Release using valid older direct-workflow provenance from main. For release-tag publications, it always reads the original bot dispatch and requires its canonical reusable signer, including when a signer was supplied explicitly. It uses the signed statement's invocation only as a lookup hint, then reads the original Actions run with actions-read permission. Repository, main or the exact candidate tag, published commit, caller workflow and attempt must match before the original canonical reusable signer is selected. The same cryptographic verifier then authenticates the complete bundle and certificate source identity; decoded claims or run metadata alone never authorize repair. Missing or ambiguous original-run evidence is refused. A later caller-pin update does not replace the original signer's identity. The standalone `release:audit --repair` parser still accepts only main-source provenance. Repair after a resumed release clears its receipt is tracked separately. [Historical repair #341](https://github.com/unbraind/pm-ops/issues/341)

For `release-files`, use exact repository-relative filenames, one per line. Modified tracked metadata, extension sources and committed dist in the selected project are included automatically; additional outputs need explicit paths. Keep generated binary/cache files ignored; a bundle upload hook should produce local artifacts and attach them to the existing GitHub Release, rather than commit them.

The `changelog-check-script` must resolve to one direct `pm-changelog`
invocation, a declared `npm run <script> -- ...` delegation, or a supported
Node wrapper that forwards argv and the generator's exit status. The supported
wrapper entry points are `scripts/changelog.ts`, `scripts/generate-changelog.ts`,
`scripts/pm-changelog.ts`, and `scripts/project-changelog.ts`. Preparation
refuses compound lists (`&&`, `||`, `;` or another command on a new line),
pipelines, subshells, and trailing commands in the selected script or any
delegated script. The forwarded `--check-pending` must arrive at the generator.

Preparation refuses hooks that require `pipefail` when npm selects a shell that differs from the durable release configuration. Values written to `GITHUB_ENV` apply only within their job.

The `prepare-script` hook covers pm-todos' `release:update-version` and other package metadata. `verify-script` retains pm-vcs' existing self-host acceptance; `post-release-script` can build/upload its bundle. pm-ops carries its completeness command through `audit-script`, preserving the existing explicit repair arguments and its unconditional daily schedule. pm-web sets `postgres: true`. A package whose changelog CLI is self-hosted keeps its scripts and uses `changelog-script`, `changelog-check-script`, and `notes-script`. Set `build-script: ''` only for a package without a dist build. Explicit approval-variable expressions must be carried into `release-enabled`; do not replace them with literal true during migration.

Daily Release runs the validated check with `--check-pending` before capturing release notes. The ordinary `changelog:check` can still accept drift confined to pending notes during issue sync.

GitHub documents that [`workflow_dispatch` creates a run even with `GITHUB_TOKEN`](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow#triggering-a-workflow-from-a-workflow), and the [dispatch endpoint requires Actions write](https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event). Redispatch covers the separate request runner queue without duplicating the preparation steps or requiring paid orchestration. The caller already grants that permission. The restart job never writes a release branch or publishes.

## Prepared-tree coverage

Leave `coverage-shards` at zero for the existing gate and receipt digest.
To split coverage, pin a release that includes this input and add two lines
under the existing call job’s `with` block. Keep the single reusable job.

```yml
coverage-shards: 8
verify-script: release:check:remaining
```

Define `release:check:remaining` to run every check except coverage. Keep the
standalone `release:check` complete. Preparation runs the selected script once
with npm and once with Bun before committing and packing. Leaving the full
gate selected would run coverage twice.

For a fresh main release, each lane collects indices zero through count minus
one. Each report runs after both lanes finish. The commands for count eight
are shown below. The package must provide both scripts and use a count that
assigns tests to every index.

```sh
npm run coverage:collect -- npm "$RUNNER_TEMP/coverage-shards" 8 "$SHARD_INDEX"
bun run coverage:collect bun "$RUNNER_TEMP/coverage-shards" 8 "$SHARD_INDEX"
npm run coverage:report -- npm "$RUNNER_TEMP/coverage-shards" 8
bun run coverage:report bun "$RUNNER_TEMP/coverage-shards" 8
```

The collector writes `<directory>/<lane>/<index>/raw/` and a sibling
`receipt.json` only after successful full-depth tests. Include the Git tree
as `tree`, `lane`, numeric `count` and `index`. Each report job verifies those
fields before handing the reassembled directories to the package. Its
`coverage:report` must check the file plan, runtime, absolute checkout root
and raw inventory for every receipt, then enforce the full coverage gate.
Pin an exact Node version so all jobs use the same runtime.

Both matrices have only `contents: read`. Each job restores the same tagged
bundle by preparation artifact ID. It verifies the commit, tree, run ID,
base and recorded preparation attempt, then sets `origin/main` to that base
locally. It installs with `npm ci`, restores the tracked merge-driver fence,
and runs the configured build hook. It checks lifecycle evidence and tracked
content before running the package script. The preparation run must identify
the trusted `daily-release.yml` workflow. Its optional `release-coverage.yml`
reference must resolve to the same SHA. Other pm-ops workflow references
are refused.

Coverage artifacts last one day and are scoped by run ID, preparation
attempt, tree, lane and index. **Re-run failed jobs** can reuse a successful
preparation, its successful shards, and any successful report jobs. A
re-uploaded shard replaces the artifact for that same index. **Re-run all
jobs** creates a fresh preparation and a separate set of shard artifacts.
The request continues to verify the original bundle and tarball. A moved
base or UTC heading rollover requires fresh preparation and both matrices.

Reconciliation-only runs, retirement, no-release decisions and tag
continuations skip both matrices. A missing shard or failed report blocks
the request. Each coverage job has a 90-minute timeout in release runs.

CI exercises both calls to `release-coverage.yml` on GitHub-hosted Ubuntu
using a stamped fixture with two indices per lane and a three-minute timeout
per job. The fixture runs on changes to the coverage handoff and on manual
CI runs. Node and Bun setup live at job level so their post steps still work
after the shell-only restore composite moves the tools out of the package
checkout.

## Caller check

`npm run release-caller -- path/to/release.yml` fails on a copied implementation, additional jobs/steps, unsafe triggers, inherited secrets, missing least-privilege grants, a non-SHA reference, a zero placeholder SHA, a missing version comment, or a second pm-ops version input. The exported `pm-ops/release-caller` function is also available to package gates.

Continuation accepts stable Node 22.18.0 and later within 22.x, and stable Node 23.6.0 and later. Caller checks evaluate the whole `node-version` semver range: `>=20 <21` is refused, while `20 || 24` and `^22.17.0` admit supported runtimes. Aliases remain resolved by setup-node, and the dependency-free runtime preflight checks the selected version before reconciliation. Pins whose callee predates the native runtime retain their older Node selector contract. A callee can require the native runtime and checks permission even when it predates tag dispatch. A continuation-capable callee still runs the legacy caller shapes: the checker accepts them with `status: verified` and a `notes` entry naming each unavailable capability.

The canonical publish-attestation auditor also recognizes this exact caller at `.github/workflows/release.yml`. Its result explicitly identifies delegation to the verified pm-ops workflow. Foreign or floating references, placeholder SHAs, private workflow logic and malformed callers do not satisfy the non-vacuity gate. Every adjacent local, foreign or unresolved publisher is still checked, and parse failures remain failures. The gate does not independently re-audit remote workflow contents.

The caller CLI, exported checker, policy and attestation auditor resolve canonical tag refs online by default, including annotated tag peeling. They query only the named tag and peel only that exact match; policy runs cache each requested tag once. Full tag enumeration is reserved for `--write-metadata`. They use `gh api`, falling back to the public GitHub matching-refs API through curl if gh is unavailable or unauthenticated. The fallback supports `GH_TOKEN` and `GITHUB_TOKEN` and also permits anonymous public reads. A successful canonical response is authoritative: a fork-only SHA or mismatched tag is refused even when bundled metadata says otherwise.

`release-metadata.json` records canonical tag provenance and the requirements of workflows at their immutable commit SHAs. A tag that predates the reusable workflow cannot verify, even when its SHA matches. A newer pin outside the snapshot must resolve both its tag and its reusable workflow online. With `PM_OPS_OFFLINE=1` the tag resolver is disabled and the callee read never starts a transport, so such a pin defers unless the caller supplies both: `inspectReleaseCaller(source, resolveTags, readCallee)` accepts a third function that returns the callee workflow text a canonical release commit deploys (or `null` when it deploys none), for example from a preloaded Git store. The supplied callee is consulted only after the exact tag/SHA check and only for a commit outside the snapshot; a supplied callee that is missing or invalid refuses the inspection instead of deferring it. A tag absent from the snapshot produces **`unverified-offline`**: caller CLI exit remains successful but reports deferral, policy returns `pass: false` with `status: "unverified-offline"` and excludes it from passed/failed counts, and attestation returns `recognition.kind: "unverified-offline"` with an explicit provenance-unverified note. No verified-delegation or attestation-success claim is emitted. Structural defects and adjacent unsafe publishers still fail. Strict policy does not turn deferred provenance into a hard failure. Retry online before treating a deferred result as approval.

The structured `inspectReleaseCaller` API distinguishes verified, refused and deferred outcomes. The compatibility `checkReleaseCaller` API returns diagnostic strings, including the offline deferral; callers must not infer approval from a successful CLI exit alone. Maintainers can refresh the offline fallback with `npm run release-caller -- --write-metadata release-metadata.json`. The newest release works online immediately after its canonical tag exists, without waiting for a later snapshot-bearing package. Never add guessed SHAs to the snapshot. GitHub documents the public [canonical matching-refs endpoint](https://docs.github.com/en/rest/git/refs#list-matching-references).

The same check is available as an opt-in pm-ops policy check:

```json
{"checks":[{"id":"release-caller","severity":"error"}]}
```

## Changelog date verifier export

`pm-ops/release-changelog-date` publishes the shared changelog-date verifier: `verify(root, today)` returns the per-invocation audit (it lists tracked files with `git ls-files`, so `root` must be a Git checkout; otherwise it throws Git's error instead of returning a result), `report(result)` prints it and sets the exit code, `main(root, today)` does both, and `VerifierResult` is the returned shape. The rules judge every generator invocation on its own -- including a generator launched by `node` or `bun` from the pm-changelog package (a `deno` launch fails closed as an unsupported wrapper) -- and accept `--date-from-version` or either pinned `--date-fallback <ISO day>` spelling the release preparation writes, while refusing a bare flag, a non-literal day and a nonexistent calendar day. Commands that only mention the generator, such as an `echo`, stay ignored. Nothing in the export assumes pm-ops' own layout, so a consumer calls it with its own repository root and replaces its copied `scripts/verify-release-changelog-date.ts` with a short launcher over its existing entry-point guard:

```ts
import { resolve } from "node:path";
import { main } from "pm-ops/release-changelog-date";
import { isMainInvocation } from "./main-invocation.ts";
if (isMainInvocation(process.argv, import.meta.url)) main(resolve(import.meta.dirname, ".."), new Date().toISOString().slice(0, 10));
```

The verifier runs the checkout's generator with and without `--date-from-version` for a base version and its same-day `-2` follow-up. It starts at `2026.1.2` and skips any day where either version has a local tag, because tag dates take precedence over the flag. It reads local tag refs directly so Git column settings do not affect selection. The scan recognises bare and `v`- or `V`-prefixed tags, padded and unpadded days, and `-2` and `-02` suffixes. The number of distinct tagged days plus two bounds the search, even in a long daily release history.

Selection also skips the supplied UTC day so a clock-derived control remains distinguishable. If UTC reaches the selected date during the probes, the verifier selects and runs both versions again using the new UTC day and reports that pair. The optional third argument to `verify(root, today, readToday)` supplies the clock for that second reading.

Both headings must name the exact probe version, including its `-2` when present. The flagged heading must show the version-derived date. The control may be bare or carry a different ISO-shaped date. Every probe passes `--include-empty` so an initialized tracker with no visible closed items still produces a section for each heading check. A generator failure still fails the gate. The hook audit accepts the same date policies with or without `--include-empty` on a release hook.

Use a literal script path for Node and Bun launches that carry `--release-version-from-package`, `--since-previous-tag`, or `--until-release-tag`. If a variable or command substitution supplies the entry, the verifier reports `release_hook_unsupported_construct` and asks for a literal path to the pm-changelog CLI. The entry must be literal even when that command or another invocation supplies a valid date.

pm-ops keeps its own gate unchanged: `scripts/verify-release-changelog-date.ts` is exactly such a launcher plus a re-export, and `verify:release-changelog-date` still runs `main` against this repository.

Run `npx pm ops policy --policy release-policy.json --repos . --strict`. It is opt-in until the fleet migration occurs: the pm-ops self-pilot uses a local call to release the first continuation version. Public fleet callers still require an immutable canonical tag SHA. Self-gating here means the new implementation/tests are part of the unchanged 100/100/100/100 release gate; it does not require pointing production at an unreleased workflow.

## Migration

**The pm-ops self-pilot calls the local workflow at the same trusted commit; other repositories remain unchanged.** The zero SHA in the template and examples is an explicit substitution marker and is rejected by the check. Resolve a real release SHA containing the continuation implementation after it is reviewed, merged and released by the orchestrator. Do not pin today's old release, the feature branch, or a nonexistent guessed future release.

First merge the automated Dependabot upgrade of the package's pm-ops dependency to the release introducing caller-delegation recognition (or newer). This is a one-time migration prerequisite for existing attestation shims; older versions correctly reject a caller with no local publisher. Do not hand-bump consumer dependencies in this PR. Once the caller contract is configured, routine workflow upgrades update the GitHub Actions SHA and canonical tag comment together. Preparation restarts require no new caller inputs or template changes: dispatch sends only `ref: main`, so `retire-unpublished` keeps its default `false` and the run performs full preparation. Caller configuration and its durable candidate digest are unchanged by a restart.

The wave script must resolve the first approved release tag containing this workflow, substitute that peeled SHA and exact canonical tag comment, including its `v` prefix, zero padding and any `-N` suffix, and verify that the workflow exists at that commit. Enable Dependabot's `github-actions` ecosystem for the repository. For `npm-publish: true`, configure npm trusted publishing for the caller repository and its actual workflow filename (`release.yml` in these examples), with the npm publish action enabled; [npm documents that reusable workflow validation uses the caller workflow identity](https://github.com/npm/documentation/blob/main/content/packages-and-modules/securing-your-code/trusted-publishers.mdx); the live OIDC preflight must still pass before enabling an npm-publishing pilot. GitHub-only callers need no npm trusted publisher and skip that preflight. No NPM_TOKEN is passed. Test the resulting caller with the check before committing it.

Legacy callers are valid: a caller without a `publication-commit` dispatch input, or with the main-only `release-enabled` form below, can still release from main when the pinned reusable workflow exists and its permission and Node requirements are met. The checker accepts these caller shapes with capability notes. Declaring `publication-commit` as an optional string dispatch input opts that repository into moved-main continuation on a callee that consumes it ([Fleet rollout #341](https://github.com/unbraind/pm-ops/issues/341) is per-repository and opt-in, not a toolchain precondition). The parent supplies the verified SHA. The reusable workflow admits main and bot release-tag dispatches. Keep job-level secrets absent.

Automated tag dispatch supplies only `publication-commit`. That input chooses what the run publishes, so it does not count as a change of the prepared release configuration. Other dispatch inputs must be optional or have a default. For npm callers, use context-free literals for receipt-bound inputs such as `npm-publish: true`, `node-version: "22.18.0"` and script names. The same configuration digest must hold on main and the release tag. The approval expressions below also preserve that digest.

`reconcile-only` and `retire-unpublished` stay outside the digest and must evaluate to `false` on automated tag dispatch. Omit them, set them to YAML `false`, or use the shipped caller expressions below. Those expressions require the boolean dispatch input `retire-unpublished` with `default: false`. Use the caller's hourly cron in the `github.event.schedule` comparison.

For both npm and GitHub-only callers, static inspection accepts the exact main-only operand `github.ref == 'refs/heads/main'` alone or joined with either or both of the repository and approval-variable operands below. Use each operand at most once and do not combine main-only with any other ref check. The checker reports that tag continuation is disabled because a tag dispatch cannot publish through this guard. The strict runtime handoff refuses main-only in every combination.

#### `release-enabled` grammar for npm tag dispatch

The shipped caller and self-pilot omit `release-enabled`, which uses the reusable workflow's default of `true`. Explicit YAML `true` is also accepted. To preserve caller approval checks, put one or more of these operands inside `${{ ... }}` and join them with `&&`. Each operand can appear at most once, in any order.

- `github.repository == 'OWNER/REPO'`, with the literal caller repository.
- `vars.PM_RELEASE_APPROVED == 'true'`, with the string value `'true'`.
- `(github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/v'))`, including the parentheses. This is the only ref check supported for tag dispatch and the only place to use `||`.

The caller validator and the handoff check the same grammar and dispatch declarations, with one deliberate difference: the validator accepts the legacy shapes the pinned callee still runs, while the handoff is about to dispatch at a tag and refuses them with the retirement remedy. Their diagnostics identify the unsupported value and the accepted forms. The handoff checks the caller YAML at the merge before creating the tag. An unsupported input leaves the receipt eligible for explicit retirement and fresh preparation after adoption. [Fleet rollout #341](https://github.com/unbraind/pm-ops/issues/341)

Exact pm-csv caller after those two mechanical pin substitutions:

```yaml
name: Daily Release
on:
  schedule:
    - cron: "23 3 * * *"
    - cron: "41 * * * *"
  workflow_dispatch:
    inputs:
      publication-commit:
        description: Protected merge SHA supplied by automated tag continuation
        type: string
        required: false
      retire-unpublished:
        description: Retire only owned untouched unpublished intent
        type: boolean
        default: false
permissions: {}
jobs:
  release:
    permissions:
      contents: write
      pull-requests: write
      actions: write
      checks: read
      id-token: write
      issues: write
    uses: unbraind/pm-ops/.github/workflows/daily-release.yml@0000000000000000000000000000000000000000 # v2026.12.03
    with:
      # Keep this comparison in sync with the hourly cron above when staggering schedules.
      reconcile-only: ${{ (github.event_name == 'schedule' && github.event.schedule == '41 * * * *') || inputs.retire-unpublished == true }}
      retire-unpublished: ${{ github.event_name == 'workflow_dispatch' && inputs.retire-unpublished == true }}
      alert-script: release:alert
```

The pm-csv migration must also convert its `verify:release-workflow` script and local workflow-shape tests to the caller contract. Keep the script name used by `release:check`, but have its implementation call the published `inspectReleaseCaller` API; replace assertions about local publisher steps with caller shape/input assertions. The release gate must fail for both refused and deferred provenance; the standalone CLI retains its diagnostic deferral behavior. For example, the npm script can use this command:

```sh
node --input-type=module -e "import {readFileSync} from 'node:fs'; import {inspectReleaseCaller} from 'pm-ops/release-caller'; const result = inspectReleaseCaller(readFileSync('.github/workflows/release.yml', 'utf8')); console.error(result.status, ...result.errors); if (result.status !== 'verified') process.exitCode = 1;"
```

Apply the same one-time conversion wherever consumer tests assert a private workflow's step names, including Rust workflow guards. Do not delete those checks without replacing them with caller assertions. The publisher implementation's regressions live in pm-ops and do not get copied back into consumers.

Preserve its current alert by adding the npm script `"release:alert": "bash scripts/alert-on-release-failure.sh"` in the same migration PR. The package's current `changelog:full`, `changelog:check` and `release:notes` scripts remain the pm-changelog contract. For other npm packages, use the same dispatch input when adopting `templates/release-caller.yml`, together with the documented inputs and any existing approval expression.

Exact pm-rust caller after the same pin substitutions:

```yaml
name: Daily Release
on:
  schedule:
    - cron: "23 3 * * *"
    - cron: "41 * * * *"
  workflow_dispatch:
    inputs:
      publication-commit:
        description: Protected merge SHA supplied by automated tag continuation
        type: string
        required: false
      retire-unpublished:
        description: Retire only owned untouched unpublished intent
        type: boolean
        default: false
permissions: {}
jobs:
  release:
    permissions:
      contents: write
      pull-requests: write
      actions: write
      checks: read
      id-token: write
      issues: write
    uses: unbraind/pm-ops/.github/workflows/daily-release.yml@0000000000000000000000000000000000000000 # v2026.12.03
    with:
      # Keep this comparison in sync with the hourly cron above when staggering schedules.
      reconcile-only: ${{ (github.event_name == 'schedule' && github.event.schedule == '41 * * * *') || inputs.retire-unpublished == true }}
      retire-unpublished: ${{ github.event_name == 'workflow_dispatch' && inputs.retire-unpublished == true }}
      release-enabled: ${{ vars.PM_RELEASE_APPROVED == 'true' }}
      rust: true
      rust-toolchain: "1.90.0"
      rust-nightly: "nightly-2026-08-06"
      node-version: "26"
      npm-publish: false
      bun-verify: false
```

Rust keeps its justfile recipes and repository approval guard. The GitHub-only path publishes a verified ancestor directly. The example declares `publication-commit` to satisfy the continuation caller contract. The caller template grants `issues: write` for the nested `alert` job, including for callers whose alert hook stays empty.

After pm-csv and pm-rust pass their own unchanged gates and a controlled daily-release run, migrate the remaining approved packages in waves. Keep unapproved packages disabled. Verify actual npm/GitHub publication, exact tag/provenance commit, Bun acceptance, alerts and retry behavior separately from local tests. Local gates do not establish live trusted-publisher acceptance.

## Verification

[Round 9 legacy safeguard audit](release-legacy-audit.md) compares every retry/verify/publish path in all 28 original copies plus pm-memory, with immutable source receipts and the disposition of each documented fix.

The new functions have behavioral regressions for ownership, numeric ordering, candidates beyond 30, stale PR refresh from main, unchanged trees, daily caps, reviewed versions, descriptor stamping and provenance binding. Tests parse YAML and check effective job permissions, full action pins, hook wiring, packed artifact publication, continuation commit checks, and failure-independent cleanup. Tests execute shell syntax checks and a failing superseded-close boundary. Revert proofs and exact full-gate counts are attached to `ops-reusable-daily-release`.

`actionlint` v1.7.12 predates GitHub's documented `job.workflow_sha` property. The narrow `-ignore 'property "workflow_sha" is not defined'` exception is necessary for that known analyzer gap; all other expression/schema checks remain enabled. Shell blocks are also parsed with `bash -n` by the suite. No releases, tags, merges or consumer deployments are performed by this task.


An untagged daily package version resumes only when npm returns E404 for that exact
coordinate. Registry errors fail preparation; Rust and reviewed `package` version
policies skip this pending-version lookup.

A merged candidate whose npm coordinate lacks matching provenance can be retired
automatically when registry publication history proves the version existed before
the trusted preparation run began. The probe checks candidate ownership, trusted
preparation, required checks and reviews, and the absence of a tag and GitHub
Release. If the protected squash landed on a different base, it can retire the
receipt only when the merge has one parent, the package name and version still
match, and there is no publication or post-hook attempt. A probe triggered at
current main emits a notice, preserves the exact receipt under the retired marker,
and permits fresh daily preparation. When the merge matches the prepared source,
the probe can retire a receipt with a recorded attempt because the immutable npm
coordinate predates that attempt. It never publishes, tags or deletes that
version. Missing, invalid or newer publication timestamps retain the existing
refusal: they cannot distinguish an unrelated artifact from delayed provenance
for this release.

### Interrupted candidate refresh

Before refreshing an open PR, the request job disables auto-merge and appends a
workflow-authored comment with the previous receipt, both branch heads, the
preparation run, the immutable artifact ID and the prepared heads of any
superseded PRs. It verifies the journal and
checks again that auto-merge is disabled before the leased push. The probe
selects the previous receipt if the push never happened. It selects the
journaled replacement when the lease lands and refuses an unrelated open head
even if someone removed the description markers.

The request and scheduled recovery check that live main still matches the
prepared base. They read live main, the PR and all journal pages together
before requesting exact-head squash. They verify the downloaded
manifest, release notes and packed package against the selected receipt. The
request confirms the initial receipt before reading review threads, so recovery
can select the PR if cleanup fails. Both paths require a complete review-thread
read before resolving eligible bot-only threads. Both jobs retry each resolution
up to three times and require GitHub to confirm it before proceeding to squash. Each attempt rechecks the thread
and confirms the PR is still open, unmerged, and at the prepared head before
resolving it. A human reply skips resolution. A failed thread or PR read uses
the same retry budget.
GitHub handles the read and resolution as separate requests. Scheduled recovery
repeats the request if squash auto-merge is still disabled. The journal stays
available through merge.
If review cleanup in a resumed refresh crosses midnight, that job forwards
the rejected heading day and the verified receipt base to the same bounded
restart. Reconciliation-only invocations leave fresh preparation to the
normal daily workflow.

GitHub may finish an already armed squash on a later UTC day. Reconciliation
checks the signed UTC committer timestamp on the verified squash against the
receipt before admitting publication or a continuation tag. When they differ,
a probe triggered at current main can retire the exact receipt after rechecking
that no tag, GitHub Release, npm publication, or attempt journal exists. The
next eligible daily preparation regenerates the heading with the same version
selection rules. An hourly reconciliation-only run can record the retirement.
It leaves preparation to the normal daily workflow. Already published or
attempted candidates follow the existing publication reconciliation rules.
Reconciliation and operator retirement use the authenticated receipt for the
merged head even when the description names the previous candidate. Staging,
receipt selection and squash confirmation leave the description available for
maintainer notes. Journaled publication and retirement append their final status
to the same PR conversation. A retirement recorded while a PR is open applies
when the PR closes unmerged.
If the PR merges first, reconciliation checks the merge for publication. An
explicit retirement of a verified unpublished merge records its exact merge SHA.
Rerunning only the request uses the attempt from the successful preparation outputs.

For an active-intent inventory, include workflow-authored comments alongside
legacy receipts in PR descriptions. A description-only count is a lower bound.
Check the recorded repository, PR, branch, candidate head and exact merge when
classifying each receipt. Exclude an archived candidate only with exact-head
terminal proof. For large histories, the workflow batches archived PRs and their
comment pages. It re-reads each live candidate before acting. Unreadable or incomplete pages block the inventory.
A terminal receipt stays terminal after a caller workflow rename. Active candidates
still require the current caller identity.

### Receipt transition matrix

The probe uses workflow-authenticated receipts from the same repository,
caller and release branch. The following tables apply to each observed
receipt and to the set of receipts found on a run.

| Fact | States |
| --- | --- |
| PR | Open, merged with an exact merge SHA, or closed without merge |
| Head | Prepared head H, or a staged target J authenticated by a journal from H. A head outside the receipt and journal is refused. |
| Outgoing push from the current head | None, in flight, expired with the exact ref verified, or expired without that proof |
| Supersession | No record, legacy PR number only, exact predecessor head, recorded source of a landed target, or a different head |
| Preparation artifact | Available for verification, missing or expired, or unread for inventory and explicit retirement |

| Inventory | Decision |
| --- | --- |
| Empty | No pending release. A tag dispatch requires an active receipt. |
| One active receipt | Select it and verify its current source and publication evidence. |
| Multiple receipts | Only a unique open or merged successor can lead. It must record each other active PR at its current head or at a journaled source of that head. A merged predecessor always requires independent reconciliation. |
| No unique successor | Refuse ambiguous intent. A legacy number-only plan never identifies a leader among competing receipts. |

The ordinary probe excludes closed-unmerged receipts. The operator probe
also sees them and can retire a manually closed PR. An open successor can lead
ordinary recovery after a predecessor's staged H-to-J push lands. With
competing receipts, operator retirement requires a merged successor. A merged
successor can lead either probe after that same advance. Supersession cleanup still requires the predecessor to be open at the
exact head recorded by a successor with confirmed squash auto-merge or a
merge. A predecessor that moved to J stays untouched by that cleanup. Each
write rechecks the successor and predecessor.

| Outgoing lease from the current head | Retirement for open, merged, and closed-unmerged PRs |
| --- | --- |
| None, including at a landed target with no further push staged | Eligible for exact-head retirement |
| In flight | Hold retirement |
| Expired, remote ref missing or different | Hold retirement |
| Expired, remote ref still at the current head | Eligible for exact-head retirement |

A merged retirement also requires the exact merge SHA. All retirements require
the applicable publication checks. An interrupted retirement of an open PR is
recorded before closing it. The close rechecks the head, lease and retirement
record. A push from the current head can expire more than 24 hours after
GitHub recorded its journal entry. This covers the hosted request job's
maximum token lifetime and time for an interrupted receive to settle. A new
request-job attempt renews an unused lease.

| Ordinary probe at an open head with a staged push | Decision |
| --- | --- |
| Available artifact, current `main` equals the prepared base | Pending. Skip fresh preparation. Resume squash only after the push lands or its lease expires and the exact ref is verified. |
| Available artifact, current `main` has advanced | Fresh preparation can refresh the PR under the exact head lease. |
| Missing artifact, trigger behind current `main` or lease still unverified | Hold. |
| Missing artifact, trigger at current `main` and expired lease verified | Verify that the exact candidate has no live publication, retire it, and admit fresh preparation. |

Explicit retirement can proceed without the original preparation artifact.
If an in-flight lease holds retirement and `main` has advanced, an open PR
can still admit fresh preparation under the exact head lease. A manually
closed or merged PR stays on hold until the lease check passes. Publication
and resumption require the original preparation artifact. Fresh preparation
can reuse a retired branch only under its exact head lease. If the initial
push succeeded but creating the PR failed, rerun the failed request job against
the same prepared artifact. The branch must still point to the exact prepared
head, with its matching preparation stamp and release commit, and no open PR
on the ref or historical PR at that head. A verified retirement for the
same release tag that postdates the prepared commit still blocks the retry.

| Release action | Required evidence |
| --- | --- |
| Arm protected squash | Owned open PR at the verified receipt head, current prepared base, and the downloaded artifact. Every outgoing lease from that head has settled. The final GitHub snapshot includes the journal timestamps and the branch target. |
| Disable auto-merge | An owned open PR at the exact receipt head with a live auto-merge request. Confirm the same PR remains open, unmerged, and unarmed before writing retirement. |
| Retire or close | Exact retirement evidence and a settled outgoing lease. Closing also requires an open PR and confirmation that retirement was recorded. |
| Resolve review threads | Fresh open PR ownership and the expected head, plus a complete recheck of the bot-only thread before the mutation. |
| Publish or reconcile publication | An exact merged receipt and the corresponding publication decision from fresh evidence. |
| Dispatch exact-commit publication | An owned merged receipt that matches the exact dispatch commit, with caller workflow, ancestry and tag checks. |

If an exact-head release PR is CLEAN, its required checks are green, no
auto-merge request is armed, and GitHub reports that squash merges are disabled,
hourly reconciliation fails with a settings remedy. It preserves the receipt
and does not retry the squash request. Failing checks and waiting workflow
approvals keep their own diagnostics.

### Operator retirement

Run the release caller with `reconcile-only: true` and `retire-unpublished: true`
to retire an owned unpublished candidate. This works even when the preparation
run or artifact is unavailable. Every `npm publish` call, including retries, has
its own journal entry. The live npm check for the exact version must start more
than ten minutes after the newest attempt (using the later of its recorded
timestamp and GitHub comment time) and return 404. Candidates without an attempt
have no waiting period.

If the check starts too soon, wait out the window and rerun retirement. If npm is
unavailable, retry when the exact version can be checked. If npm shows the
version, verify provenance and reconcile publication. If a tag, GitHub Release
or post-release hook journal exists, verify and reconcile the existing evidence.
For an orphaned handoff tag, see the [tag removal and manual restore procedure](release-migration.md#event-and-state-contract)
before retrying retirement. The retry can delete a manually restored tag and retire
the receipt if the first delete succeeded and the run stopped before recording absence.
If the attempt journal is unreadable or does not match the candidate, verify
the journal and its timestamp before retrying. Successful retirement preserves the
candidate receipt and allows fresh preparation on a later run. If GitHub did
not close an open PR after saving the retired receipt, dispatch the same
operator inputs again from current main. The retry rechecks live publication
evidence and closes the exact PR without rewriting the receipt. A retired
receipt is never eligible for publication.
