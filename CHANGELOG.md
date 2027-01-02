# Changelog

## 2027.1.2 - 2027-01-02

### Fixed

- Require pm 2026.11.23, because with older versions a command started through the SDK can wait forever ([ops-minimum-pm](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-minimum-pm.toon))
- A backend test depends on how the SDK reads an item in a list ([ops-backend-read-order-test](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-backend-read-order-test.toon))

### Dependencies

- Bump tar and @unbrained/pm-cli ([#596](https://github.com/unbraind/pm-ops/pull/596))

## 2027.1.1 - 2027-01-01

### Fixed

- Tests expect a version of the year 2026 ([ops-year-rollover-tests](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-year-rollover-tests.toon))
- npm ci of npm 10 rejects the lock of pm-ops ([ops-lock-npm-10](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-lock-npm-10.toon))

### Dependencies

- Bump the pm-toolchain group across 1 directory with 3 updates ([#594](https://github.com/unbraind/pm-ops/pull/594))
- Bump jscpd ([#595](https://github.com/unbraind/pm-ops/pull/595))

## 2026.12.31 - 2026-12-31

### Security

- New advisories for glob stop the release of pm-ops ([ops-glob-15-advisories](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-glob-15-advisories.toon))

### Other

- Keep README install commands working ([ops-38dw](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/tasks/ops-38dw.toon))

## 2026.12.30 - 2026-12-30

### Fixed

- The release tools bring a minimatch version with a known weakness ([ops-minimatch-advisory](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-minimatch-advisory.toon))
- One 503 from GitHub turns a release run red ([ops-github-read-retry](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-read-retry.toon))
- Run the Bun gate of CI Deep at quick depth ([ops-pm-ops-quick-bun-gate](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-pm-ops-quick-bun-gate.toon))

### Closed

- Closed: Daily gated issue sync is failing ([ops-github-db3225403a4b-328](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-328.toon)) (recorded late, declared release v2026.12.15)

## 2026.12.29 - 2026-12-29

### Fixed

- Audit changelog generators written into a script and executed later ([ops-release-generated-hook-paths](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-release-generated-hook-paths.toon)) (recorded late, declared release v2026.12.03)
- Check release dates for generators selected through npm script environment bindings ([ops-release-indirect-generator](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-release-indirect-generator.toon)) (recorded late, declared release v2026.12.03)
- Retry release runtime fixture cleanup when Windows still locks Node ([ops-windows-runtime-cleanup](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-windows-runtime-cleanup.toon)) (recorded late, declared release v2026.11.20)
- Separate artifact-reader startup time from the bounded input-refusal deadline ([ops-input-startup-timeout](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-input-startup-timeout.toon)) (recorded late, declared release v2026.11.20)
- A command that ends early fails with its own message ([ops-subprocess-early-exit](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-subprocess-early-exit.toon))

### Other

- Use the unbrained commit identity ([ops-pm-ops-identity-unbrained](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/chores/ops-pm-ops-identity-unbrained.toon)) (recorded late, declared release v2026.11.20)
- Tell pm which options a command needs ([ops-needed-options](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/tasks/ops-needed-options.toon))

### Closed

- Closed: Reconciliation proves an artifact is attested but never that it came from the commit about to be tagged ([ops-uizs](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-uizs.toon)) (recorded late, declared release v2026.12.03)

## 2026.12.28 - 2026-12-28

### Fixed

- The docstring check sees declarations that follow an exported interface ([ops-docstrings-after-interfaces](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-docstrings-after-interfaces.toon))
- Release checks depend on the network for every pm-ops release after 6 December ([ops-current-release-list](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-current-release-list.toon))

### Closed

- Closed: A release waits for hours when npm hangs on exit ([ops-npm-hang-limit](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-npm-hang-limit.toon))

### Dependencies

- Bump the pm-toolchain group with 3 updates ([#576](https://github.com/unbraind/pm-ops/pull/576))

## 2026.12.27 - 2026-12-27

### Added

- The lint gate refuses authored JavaScript and HTML ([ops-typescript-only-gate](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/features/ops-typescript-only-gate.toon))

### Fixed

- npm install succeeds in a checkout without Git ([ops-prepare-without-git](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-prepare-without-git.toon))
- The lint gate leaves files alone that .gitignore names ([ops-lint-generated-files](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-lint-generated-files.toon))
- pm ops docstrings names a repository it could not scan instead of reporting violations ([ops-docstrings-not-scanned](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-docstrings-not-scanned.toon))
- A day on which only tracker records changed no longer publishes a release ([ops-tracker-only-window](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-tracker-only-window.toon))

### Other

- End the tests of an outdated commit at once ([ops-cancel-outdated-tests](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/chores/ops-cancel-outdated-tests.toon))
- Run the merge-driver launcher tests on Windows ([ops-launcher-windows-tests](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/chores/ops-launcher-windows-tests.toon))

### Closed

- Closed: Node 22 frozen install blocks gated closeout on the current lockfile ([ops-github-db3225403a4b-277](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-277.toon))
- Closed: Roll out UTC heading rollover recovery to pinned Daily Release callers ([ops-github-db3225403a4b-510](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-510.toon))

### Dependencies

- Bump the pm-github-workflows group with 2 updates ([#569](https://github.com/unbraind/pm-ops/pull/569))
- Bump taiki-e/install-action from 2.91.3 to 2.91.7 ([#570](https://github.com/unbraind/pm-ops/pull/570))

## 2026.12.26 - 2026-12-26

### Fixed

- Read npm arguments the way npm does in the publish and global npm checks ([ops-github-db3225403a4b-353](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-353.toon))
- Read npm arguments the way npm does in the publish and global npm checks ([ops-github-db3225403a4b-397](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-397.toon))

## 2026.12.25 - 2026-12-25

### Fixed

- Explain why a changelog check reports stale notes ([ops-explain-stale-changelog](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-explain-stale-changelog.toon))
- Classify npm operands in the publish and global npm guards ([ops-github-db3225403a4b-353](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-353.toon))
- Release-hook exec classification: builtin exec redirects and attached -a names ([ops-github-db3225403a4b-397](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-397.toon))

### Dependencies

- Bump pm-changelog ([#557](https://github.com/unbraind/pm-ops/pull/557))

## 2026.12.24 - 2026-12-24

### Fixed

- Tag continuation rejects its own release because publication-commit changes the config digest ([ops-tag-continuation-config-digest](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-tag-continuation-config-digest.toon))
- Repair releases built from their tag or published without gitHead ([ops-github-db3225403a4b-341](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-341.toon))
- Protect CI Deep runs, list comment-backed release candidates and inspect callers offline ([ops-github-db3225403a4b-512](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-512.toon))
- Protect CI Deep runs, list comment-backed release candidates and inspect callers offline ([ops-github-db3225403a4b-349](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-349.toon))
- Protect CI Deep runs, list comment-backed release candidates and inspect callers offline ([ops-github-db3225403a4b-322](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-322.toon))
- Daily preparation that crosses midnight UTC strands its candidate with the previous day's heading ([ops-github-db3225403a4b-509](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-509.toon))

### Closed

- Closed: Adopt opaque Node and Bun entry checks in vendored changelog-date verifiers ([ops-github-db3225403a4b-487](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-487.toon))
- Closed: Migrate vendored changelog-date probes to exact-version and UTC-safe controls ([ops-github-db3225403a4b-484](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-484.toon))
- Closed: Roll out the published empty-tracker verifier fix to shared launchers ([ops-github-db3225403a4b-504](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-504.toon))
- Closed: Adopt the pm-changelog CRLF fix for direct engine consumers ([ops-github-db3225403a4b-346](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-346.toon))
- Closed: Adopt the prepend changelog date fix in pm-starter and pm-todos ([ops-github-db3225403a4b-448](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-448.toon))
- Closed: Roll out separate npm OIDC 404 diagnostics to fleet release callers ([ops-github-db3225403a4b-345](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-345.toon))

### Dependencies

- Bump the pm-toolchain group with 2 updates ([#550](https://github.com/unbraind/pm-ops/pull/550))

## 2026.12.23 - 2026-12-23

### Added

- Run opt-in npm and Bun coverage shards on the prepared daily release ([ops-release-check-shards](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/features/ops-release-check-shards.toon))

### Fixed

- Support TypeScript 7.1 and jscpd 5.4.4 in the docstring and duplication gates ([ops-l0tw](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-l0tw.toon))

### Dependencies

- Bump the pm-toolchain group with 2 updates ([#546](https://github.com/unbraind/pm-ops/pull/546))

## 2026.12.22 - 2026-12-22

### Dependencies

- Bump the pm-toolchain group with 2 updates ([#541](https://github.com/unbraind/pm-ops/pull/541))

## 2026.12.21 - 2026-12-21

### Dependencies

- Bump the pm-toolchain group with 2 updates ([#537](https://github.com/unbraind/pm-ops/pull/537))

## 2026.12.20 - 2026-12-20

### Dependencies

- Bump the pm-github-workflows group with 2 updates ([#532](https://github.com/unbraind/pm-ops/pull/532))
- Bump taiki-e/install-action from 2.90.18 to 2.91.3 ([#533](https://github.com/unbraind/pm-ops/pull/533))
- Bump the codeql-actions group with 2 updates ([#531](https://github.com/unbraind/pm-ops/pull/531))

## 2026.12.19 - 2026-12-19

### Fixed

- A reconcile-only run that decides refresh leaves the stale candidate armed ([ops-rb3h](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-rb3h.toon)) ([ops-github-db3225403a4b-525](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-525.toon))

## 2026.12.18 - 2026-12-18

No changes.

## 2026.12.17 - 2026-12-17

### Fixed

- Preserve --fail-on-omitted in repository changelog adapter checks ([ops-github-db3225403a4b-516](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-516.toon))
- Support pm-changelog 2026.12.16 and pm-github 2026.12.15: two new renderer switches and changed section rendering fail the toolchain bump ([ops-github-db3225403a4b-515](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-515.toon))

## 2026.12.16 - 2026-12-16

### Fixed

- Release date verifier probes fail when the tracker has no visible closed items ([ops-github-db3225403a4b-500](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-500.toon))

### Closed

- Closed: Carry empty-tracker date probes into downstream release verifiers ([ops-github-db3225403a4b-501](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-501.toon))

## 2026.12.15 - 2026-12-15

### Fixed

- Merge release coverage counters incrementally so CI Deep stays within the heap ([ops-github-db3225403a4b-491](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-491.toon))
- Refuse compound changelog-check hooks at the Daily Release publication boundary ([ops-github-db3225403a4b-447](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-447.toon))
- Require current pending notes at the Daily Release publication boundary ([ops-github-db3225403a4b-444](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-444.toon))
- Release prepare pins --date-fallback in changelog:full/check and release:notes but leaves the prepend 'changelog' script on --date-from-version ([ops-github-db3225403a4b-440](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-440.toon))
- Release planner refuses PM Changelog's boolean --check-links (and any boolean switch missing from RENDERER_SWITCHES) in custom renderer hooks ([ops-github-db3225403a4b-439](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-439.toon))
- Release retirement follow-ups from \#405: record absence when observed, crash tests at later writes, main re-read before abort, restore docs ([ops-github-db3225403a4b-407](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-407.toon))
- Isolate npm and Bun verification storage in Daily Release ([ops-github-db3225403a4b-355](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-355.toon))
- Changelog date verifier: opaque Node/Bun entries carrying generator-only flags still audit nothing ([ops-github-db3225403a4b-423](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-423.toon))
- Changelog date probe: suffix-only control headings pass, and a UTC rollover can fail the next-day probe pair (\#428 follow-ups) ([ops-github-db3225403a4b-429](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-429.toon))
- Align tagged changelog headings with the configured release timezone ([ops-release-generator-timezone](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-release-generator-timezone.toon))
- Reconcile the v2026.11.18 heading in the PR merge commit ([ops-release-1118-merge-heading](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-release-1118-merge-heading.toon))
- Refresh and verify quoted release changelog option names ([ops-release-quoted-pin-rewrite](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-release-quoted-pin-rewrite.toon))
- Refuse unsupported Bash lastpipe mode in release changelog hooks ([ops-release-bash-lastpipe](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-release-bash-lastpipe.toon))
- Scheduled closeout refuses three delivered Issue items for missing reproduction steps ([ops-wiw5](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-wiw5.toon))
- Deep CI fails the release section gate when a release tag lands while a queued run holds an older main snapshot ([ops-tdot](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-tdot.toon))
- Allow operator retirement after failed npm publish attempts ([ops-retire-failed-publish-attempt](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-retire-failed-publish-attempt.toon))
- Repair scheduled GitHub issue sync failure ([ops-issue-sync-1116](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-issue-sync-1116.toon))
- Parallel jobs must not replace the shared global npm ([ops-3wrp](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-3wrp.toon))
- Keep sigstore updates compatible with the Node 22.18 floor ([ops-sigstore-floor-1117](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-sigstore-floor-1117.toon))
- Restart daily prepare when main advances before request ([ops-restart-prepare](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-restart-prepare.toon))

### Other

- Verify inherited artifact-reader tracker history before merge ([ops-startup-history-prefix](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/tasks/ops-startup-history-prefix.toon))
- Adopt pm-cli 2026.11.24 and refresh pm-ops tooling ([ops-sdk-host-alignment-1122](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/chores/ops-sdk-host-alignment-1122.toon))
- Refresh tracker closure PR \#294 ([ops-closure-1122](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/chores/ops-closure-1122.toon))
- Keep published dependency updates in the generated changelog ([ops-tcn1](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/chores/ops-tcn1.toon))

### Closed

- Closed: Require current pending notes in package-owned publication lifecycles ([ops-github-db3225403a4b-445](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-445.toon))

### Dependencies

- Bump the dependencies group with 2 updates ([#498](https://github.com/unbraind/pm-ops/pull/498))
- Bump the pm-toolchain group with 2 updates ([#497](https://github.com/unbraind/pm-ops/pull/497))

## 2026.12.14 - 2026-12-14

### Fixed

- Report permanent cleanup failure after staging release file receipts ([ops-github-db3225403a4b-476](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-476.toon))
- Preserve subprocess failures during cleanup in other scratch-owning components ([ops-github-db3225403a4b-472](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-472.toon))
- Coordinate release-gate action adoption in pm-context, pm-github and pm-changelog ([ops-github-db3225403a4b-465](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-465.toon))
- Harden cleanup of runtime scratch directories populated by subprocesses ([ops-github-db3225403a4b-469](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-469.toon))
- Packed compatibility acceptance teardown races a late telemetry write (ENOTEMPTY) ([ops-github-db3225403a4b-468](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-468.toon))
- Isolate release-gate scratch in a reusable composite action ([ops-github-db3225403a4b-462](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-462.toon))
- Reclaim release-lock CI scratch on failed installs ([ops-github-db3225403a4b-459](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-459.toon))
- Isolate full release gate scratch in standalone CI workflows ([ops-github-db3225403a4b-452](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-452.toon))

### Dependencies

- Bump @types/node ([#482](https://github.com/unbraind/pm-ops/pull/482))
- Bump pm-github ([#481](https://github.com/unbraind/pm-ops/pull/481))

## 2026.12.13 - 2026-12-13

### Closed

- Closed: Daily gated issue sync is failing ([ops-github-db3225403a4b-328](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-328.toon))

### Dependencies

- Bump taiki-e/install-action from 2.90.12 to 2.90.18 ([#457](https://github.com/unbraind/pm-ops/pull/457))
- Bump the codeql-actions group with 2 updates ([#455](https://github.com/unbraind/pm-ops/pull/455))
- Bump the pm-github-workflows group with 2 updates ([#456](https://github.com/unbraind/pm-ops/pull/456))

## 2026.12.12 - 2026-12-12

### Fixed

- Restore gated GitHub issue sync under the tracker lifecycle policy ([ops-issue-sync-policy-328](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-issue-sync-policy-328.toon))
- Track redirect failure and exec shell effects in release notes hooks ([ops-s4mq](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-s4mq.toon))
- Classify npm bootstrap glob words and preserve cloned source spans ([ops-ytio](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-ytio.toon))
- Require explicit daily release continuation action allowlists ([ops-release-action-allowlists](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-release-action-allowlists.toon))
- Release-hook shell subset follow-ups ([ops-followup-386](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-followup-386.toon))
- npm option table follow-ups ([ops-followup-383](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-followup-383.toon))
- Model acquisition options from the pinned npm argv parser ([ops-npm-argv-contract](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-npm-argv-contract.toon))
- Retire unpublished release candidates with or without auto-merge ([ops-retire-unpublished-auto-merge](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-retire-unpublished-auto-merge.toon))
- Harden release continuation checks: null thread entries, legacy retirement body on close, fixture URL and repository binding ([ops-github-db3225403a4b-364](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-364.toon))
- Harden release-hook audit edge cases and test controls ([ops-release-hook-minor-followup](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-release-hook-minor-followup.toon))
- Root dev graph still resolves advisory-affected glob and minimatch versions (unaudited) ([ops-github-db3225403a4b-356](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-356.toon))
- Unblock private release-runtime audit for GHSA-qxr8-q827-836c ([ops-github-db3225403a4b-350](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-350.toon))
- Daily Release: resume initial candidate PR creation after the branch was pushed ([ops-github-db3225403a4b-343](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-343.toon))
- Changelog wrapper rejects a CRLF-only checkout after rendering ([ops-github-db3225403a4b-338](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-338.toon))
- Release reconciliation reports a CLEAN PR as settling after a forbidden squash request ([ops-github-db3225403a4b-337](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-337.toon))
- Distinguish npm OIDC exchange 404 from public package lookup in both release preflights ([ops-github-db3225403a4b-336](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-336.toon))
- A merged release PR is retired unpublished when main moves before the next scheduled run, and the run ends green (pm-changelog v2026.11.27 never shipped) ([ops-github-db3225403a4b-334](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-334.toon))
- Gated issue sync has failed for 30 days: the tracker's workflow policy refuses every import (repro_steps, expected_result, resolution) ([ops-github-db3225403a4b-329](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-329.toon))
- Journal each npm publish retry before dispatch ([ops-publication-attempts-321](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-publication-attempts-321.toon))
- Daily Release: a candidate refresh interrupted between the force-push and the receipt update blocks the release, and retire-unpublished cannot clear it ([ops-github-db3225403a4b-320](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-320.toon))
- Resume interrupted unpublished release retirement ([ops-retirement-retry-314](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-retirement-retry-314.toon))
- Classify npm argv in the bootstrap contract with one option table instead of piecemeal token checks ([ops-github-db3225403a4b-263](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-263.toon))
- Verify Bun-installed libraries without requiring PM extension activation ([ops-github-db3225403a4b-304](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-304.toon))

### Closed

- Closed: Changelog date verifier export: adopt the vendored same-day probe and control-heading shape checks ([ops-github-db3225403a4b-425](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-425.toon))
- Closed: Changelog date verifier: fail closed on unknown launchers, trust dist/cli.js only in pm-changelog, linear workflow selector ([ops-github-db3225403a4b-418](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-418.toon))
- Closed: Export the changelog date verifier so consumers stop carrying copies that refuse the pinned --date-fallback day (16 repositories) ([ops-github-db3225403a4b-415](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-415.toon))
- Closed: Release planner refuses custom changelog renderers that end with --dependency-updates ([ops-github-db3225403a4b-412](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-412.toon))
- Closed: Caller contract still refuses 19 deployed release callers: accept the bare main-only guard on legacy pins (follow-up to \#395) ([ops-github-db3225403a4b-409](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-409.toon))
- Closed: Release caller contract refuses callers the pinned workflow still runs, blocking pm-ops \>= 2026.12.4 toolchain bumps ([ops-github-db3225403a4b-395](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-395.toon))
- Closed: Operator retirement refuses a candidate whose recorded publish attempts all failed before npm accepted the tarball ([ops-github-db3225403a4b-302](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-302.toon))
- Closed: Resumed daily release commits a changelog heading the tagged release no longer generates (changelog:check red on main) ([ops-github-db3225403a4b-292](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-292.toon))
- Closed: Daily release resumes an untagged version that npm already holds (hand-published first versions never release) ([ops-github-db3225403a4b-290](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-290.toon))
- Closed: Daily release: restart read-only prepare at the new main head instead of losing the day when a PR merges during preparation ([ops-github-db3225403a4b-286](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-286.toon))
- Closed: Parallel Deep jobs fail while replacing the global npm CLI ([ops-github-db3225403a4b-284](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-284.toon))
- Closed: Release provenance uses preparation workflow pin as publishing signer, rejecting resumed local publication ([ops-github-db3225403a4b-270](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-270.toon))
- Closed: Release preparation refuses every run when a review bot appends a summary after the candidate receipt in a bot PR body ('Malformed candidate receipt', pm-ops releases failing since 11-11) ([ops-github-db3225403a4b-269](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-269.toon))
- Closed: Release step blames workflow approval for every timed-out release PR: the awaiting_approval flag is sticky, so failed CI, BEHIND and DIRTY are misreported ([ops-github-db3225403a4b-268](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-268.toon))
- Closed: Point the npm homepage at the package's website and link the author ([ops-github-db3225403a4b-209](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-209.toon))
- Closed: Diagnostic plan input can block indefinitely on a FIFO before resource budgets ([ops-github-db3225403a4b-195](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-195.toon))
- Closed: Publish-attestation scanner: \[\[ =~ regex \]\] operands and array assignments with quoted parentheses read as unresolved publish paths ([ops-github-db3225403a4b-172](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-172.toon))
- Closed: Publish-attestation scanner: a multi-line quoted string inside a command substitution is misread as an unprovable executable expansion ([ops-github-db3225403a4b-170](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-170.toon))
- Closed: Canonical publish-attestation auditor misses publishes routed through aliases, forwarding functions and xargs ([ops-github-db3225403a4b-149](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-149.toon))
- Closed: prepare-merge-driver template mutates .git/config during npm pack ([ops-github-db3225403a4b-148](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-148.toon))
- Closed: prepare-merge-driver probe: lstatSync only suppresses ENOENT, so an unreadable or looping ancestor node_modules crashes the prepare hook with a raw fs error ([ops-github-db3225403a4b-135](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-135.toon))
- Closed: Docstring and duplication gates silently skip .tsx sources (walker filters .ts; jscpd runs --format typescript only) ([ops-github-db3225403a4b-128](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-128.toon))

### Dependencies

- Bump the pm-toolchain group across 1 directory with 2 updates ([#422](https://github.com/unbraind/pm-ops/pull/422))

## 2026.12.11 - 2026-12-11

### Fixed

- Changelog date verifier export: probe the same-day follow-up version and bound the control heading ([ops-changelog-date-probe-425](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-changelog-date-probe-425.toon))
- Harden the changelog date verifier: unknown launchers fail closed, pm-changelog-only dist fallback, linear selector scan ([ops-a6x8](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-a6x8.toon))

## 2026.12.10 - 2026-12-10

### Fixed

- Export the changelog date verifier as pm-ops/release-changelog-date ([ops-00aq](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-00aq.toon))
- Accept pm-changelog's --dependency-updates switch in custom release renderers ([ops-renderer-dependency-updates-412](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-renderer-dependency-updates-412.toon))
- Accept the bare main-only release guard on legacy pins ([ops-release-main-only-409](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-release-main-only-409.toon))
- Release retirement follow-ups from \#401: restore docs, main recheck after probes, single-delete assertion ([ops-github-db3225403a4b-404](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-404.toon))
- Release caller contract accepts legacy pins whose main-only guard keeps the repository and approval checks (bare main-only guard: \#409) ([ops-a08s](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-a08s.toon))
- A tag read-back race plus a later workflow change strands a merged release: reconcile and retire-unpublished refuse each other ([ops-github-db3225403a4b-400](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-400.toon))

## 2026.12.9 - 2026-12-09

No tracked changes.

## 2026.12.7 - 2026-12-08

### Dependencies

- Bump the dependencies group with 2 updates ([#385](https://github.com/unbraind/pm-ops/pull/385))
- Bump pm-changelog from 2026.11.20 to 2026.12.3 in the pm-toolchain group across 1 directory ([#371](https://github.com/unbraind/pm-ops/pull/371))
- Bump the codeql-actions group across 1 directory with 2 updates ([#325](https://github.com/unbraind/pm-ops/pull/325))
- Bump the dependencies group across 1 directory with 2 updates ([#352](https://github.com/unbraind/pm-ops/pull/352))
- Bump the pm-github-workflows group with 2 updates ([#374](https://github.com/unbraind/pm-ops/pull/374))
- Bump taiki-e/install-action from 2.90.6 to 2.90.12 ([#375](https://github.com/unbraind/pm-ops/pull/375))

## 2026.12.6 - 2026-12-06

No tracked changes.

## 2026.12.5 - 2026-12-05

### Fixed

- Release archiving follow-ups: padded suffix tags, retirement artifacts across rerun attempts, cutoff equality test ([ops-release-archiving-367](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-release-archiving-367.toon))
- Archive orphaned Daily Release candidates after retirement ([ops-release-orphaned-candidate](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-release-orphaned-candidate.toon))

## 2026.12.4 - 2026-12-04

No tracked changes.

## 2026.12.3 - 2026-12-03

### Fixed

- Verify the clean trusted release-tool build before daily release planning ([ops-b2bs](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-b2bs.toon))

### Dependencies

- Bump cross-spawn from 7.0.6 to 7.1.2 ([#360](https://github.com/unbraind/pm-ops/pull/360))

## 2026.11.27 - 2026-11-27

### Fixed

- Skip registry-held pending versions and retire stale release candidates ([ops-pending-version-registry](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-pending-version-registry.toon))
- Daily release coverage gate fails: continuation tests inherit the release job's NPM_PROJECT_PATH ([ops-hg5r](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-hg5r.toon))

## 2026.11.24 - 2026-11-25

### Other

- Keep published dependency bullets when releases also have tracker items ([ops-changelog-dependency-updates](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/chores/ops-changelog-dependency-updates.toon))

## 2026.11.22 - 2026-11-22

### Dependencies

- Bump unbraind/pm-github/.github/workflows/pm-github-sync.yml ([#312](https://github.com/unbraind/pm-ops/pull/312))
- Bump unbraind/pm-github/.github/workflows/pm-github-closeout.yml ([#311](https://github.com/unbraind/pm-ops/pull/311))
- Bump taiki-e/install-action from 2.90.4 to 2.90.6 ([#310](https://github.com/unbraind/pm-ops/pull/310))

## 2026.11.20 - 2026-11-20

No tracked changes.

## 2026.11.19 - 2026-11-19

No tracked changes.

## 2026.11.18 - 2026-11-18

### Fixed

- Global npm update guard mistakes comment words and redirect targets for packages ([ops-global-update-operands](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-global-update-operands.toon))

### Dependencies

- Bump taiki-e/install-action from 2.90.3 to 2.90.4 ([#299](https://github.com/unbraind/pm-ops/pull/299))

## 2026.11.17 - 2026-11-17

### Dependencies

- Bump the dependencies group across 1 directory with 2 updates ([#296](https://github.com/unbraind/pm-ops/pull/296))

## 2026.11.15 - 2026-11-16

### Other

- Split quick PR CI from exhaustive local deep gates ([ops-ci-v2](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/tasks/ops-ci-v2.toon))

### Dependencies

- Bump taiki-e/install-action from 2.90.1 to 2.90.3 ([#280](https://github.com/unbraind/pm-ops/pull/280))
- Bump unbraind/pm-github/.github/workflows/pm-github-closeout.yml ([#278](https://github.com/unbraind/pm-ops/pull/278))
- Bump unbraind/pm-github/.github/workflows/pm-github-sync.yml ([#279](https://github.com/unbraind/pm-ops/pull/279))

## 2026.11.14 - 2026-11-14

### Fixed

- Parse the candidate receipt independently of surrounding bot summaries ([ops-release-receipt-boundary](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-release-receipt-boundary.toon))
- Derive provenance signer from the actual publishing workflow ref ([ops-release-publishing-signer](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-release-publishing-signer.toon))
- Report current release blockers instead of remembered approval ([ops-release-current-diagnosis](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-release-current-diagnosis.toon))

### Dependencies

- Bump jscpd ([#267](https://github.com/unbraind/pm-ops/pull/267))

## 2026.11.11 - 2026-11-11

### Fixed

- Release and CI install Dependabot locks with the same pinned npm ([ops-release-npm-runtime](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-release-npm-runtime.toon))
- Release continuation frees the runner while protected PR checks run ([ops-release-continuation](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-release-continuation.toon))

### Other

- Release runtime discovers a non-adjacent npm CLI and pins the caller's Node for the matched CLI ([ops-3jck](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/tasks/ops-3jck.toon))

### Dependencies

- Bump the pm-toolchain group across 1 directory with 2 updates ([#261](https://github.com/unbraind/pm-ops/pull/261))
- Bump unbraind/pm-github/.github/workflows/pm-github-closeout.yml ([#257](https://github.com/unbraind/pm-ops/pull/257))
- Bump taiki-e/install-action from 2.88.0 to 2.90.1 ([#258](https://github.com/unbraind/pm-ops/pull/258))
- Bump unbraind/pm-github/.github/workflows/pm-github-sync.yml ([#259](https://github.com/unbraind/pm-ops/pull/259))
- Bump the codeql-actions group across 1 directory with 2 updates ([#256](https://github.com/unbraind/pm-ops/pull/256))
- Bump @unbrained/pm-cli ([#254](https://github.com/unbraind/pm-ops/pull/254))

## 2026.11.6 - 2026-11-06

### Dependencies

- Bump semver ([#252](https://github.com/unbraind/pm-ops/pull/252))
- Bump @unbrained/pm-cli ([#251](https://github.com/unbraind/pm-ops/pull/251))

## 2026.11.5 - 2026-11-05

### Dependencies

- Bump @unbrained/pm-cli ([#247](https://github.com/unbraind/pm-ops/pull/247))

## 2026.11.4 - 2026-11-04

### Dependencies

- Bump the pm-toolchain group with 2 updates ([#245](https://github.com/unbraind/pm-ops/pull/245))

## 2026.11.3 - 2026-11-03

### Dependencies

- Bump eslint ([#242](https://github.com/unbraind/pm-ops/pull/242))
- Bump @unbrained/pm-cli ([#241](https://github.com/unbraind/pm-ops/pull/241))

## 2026.11.2 - 2026-11-02

### Dependencies

- Bump @types/node ([#239](https://github.com/unbraind/pm-ops/pull/239))
- Bump the pm-toolchain group with 2 updates ([#238](https://github.com/unbraind/pm-ops/pull/238))
- Bump unbraind/pm-github/.github/workflows/pm-github-sync.yml ([#234](https://github.com/unbraind/pm-ops/pull/234))
- Bump unbraind/pm-github/.github/workflows/pm-github-closeout.yml ([#233](https://github.com/unbraind/pm-ops/pull/233))
- Bump taiki-e/install-action from 2.87.30 to 2.88.0 ([#235](https://github.com/unbraind/pm-ops/pull/235))

## 2026.10.31 - 2026-10-31

### Dependencies

- Bump the pm-toolchain group with 2 updates ([#229](https://github.com/unbraind/pm-ops/pull/229))

## 2026.10.29 - 2026-10-29

### Added

- Choose the cheapest approved checks to re-verify stale claims ([ops-reverification](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/features/ops-reverification.toon))

### Other

- Recover the historical 2026.10.20 GitHub Release with verified release evidence ([ops-release-1020-recovery](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/tasks/ops-release-1020-recovery.toon))

### Dependencies

- Bump the pm-toolchain group with 2 updates ([#227](https://github.com/unbraind/pm-ops/pull/227))

## 2026.10.28 - 2026-10-28

### Added

- Explain joint compatibility constraints with minimal reason chains ([ops-compatibility-reasons](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/features/ops-compatibility-reasons.toon))

### Fixed

- Keep release changelog bytes stable when the pending version becomes a tag ([ops-release-changelog-stability](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-release-changelog-stability.toon))

### Other

- Stop Hound from linting generated dist/ output ([ops-hound-generated-dist](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/chores/ops-hound-generated-dist.toon))

### Dependencies

- Bump the pm-toolchain group across 1 directory with 2 updates ([#221](https://github.com/unbraind/pm-ops/pull/221))
- Bump @types/semver ([#222](https://github.com/unbraind/pm-ops/pull/222))
- Bump the pm-toolchain group across 1 directory with 2 updates ([#212](https://github.com/unbraind/pm-ops/pull/212))

## 2026.10.27 - 2026-10-27

### Other

- Use SDK corpus reads for backend assurance and diagnostics ([ops-sdk-adoption-1025](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/tasks/ops-sdk-adoption-1025.toon))

## 2026.10.26 - 2026-10-26

### Added

- Reduce diagnostic failures to minimal shared input witnesses ([ops-minimal-witnesses](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/features/ops-minimal-witnesses.toon))

### Fixed

- Every published release needs exactly one changelog section, including releases with no tracked items ([ops-changelog-sections](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-changelog-sections.toon))

### Other

- Point the npm homepage at the package catalog and link the author ([ops-dyh7](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/chores/ops-dyh7.toon))

### Dependencies

- Bump jscpd ([#213](https://github.com/unbraind/pm-ops/pull/213))

## 2026.10.25 - 2026-10-25

### Added

- Run reviewed read-only diagnostic plans within explicit budgets ([ops-diagnostic-plans](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/features/ops-diagnostic-plans.toon))
- Invalidate only operational claims whose evidence expires or whose scoped versions change ([ops-evidence-expiry](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/features/ops-evidence-expiry.toon))
- Report verified backend SDK capabilities without tracker writes ([ops-backend-capability](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/features/ops-backend-capability.toon))

### Fixed

- Refuse unsafe diagnostic and artifact inputs before reading ([ops-bounded-input](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-bounded-input.toon))
- Honor metrics JSON format and document verified registry activation ([ops-install-routes-1022](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-install-routes-1022.toon))

### Dependencies

- Bump taiki-e/install-action from 2.87.29 to 2.87.30 ([#203](https://github.com/unbraind/pm-ops/pull/203))
- Bump unbraind/pm-github/.github/workflows/pm-github-closeout.yml ([#202](https://github.com/unbraind/pm-ops/pull/202))
- Bump unbraind/pm-github/.github/workflows/pm-github-sync.yml ([#201](https://github.com/unbraind/pm-ops/pull/201))
- Bump the codeql-actions group with 2 updates ([#200](https://github.com/unbraind/pm-ops/pull/200))

## 2026.10.24 - 2026-10-24

### Dependencies

- Bump the pm-toolchain group across 1 directory with 2 updates ([#191](https://github.com/unbraind/pm-ops/pull/191))

## 2026.10.23 - 2026-10-23

### Added

- Freeze the merge-driver launcher and accept every released launcher revision ([ops-m82r](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/features/ops-m82r.toon))
- One reusable daily release workflow for fleet packages ([ops-reusable-daily-release](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/features/ops-reusable-daily-release.toon))

### Changed

- Enable the gated pm-github issue sync and remove the braces chain ([ops-gated-issue-sync](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/chores/ops-gated-issue-sync.toon))
- Adopt pm-github 2026.10.16: default-branch-safe gated sync and daily gated closeout PRs ([ops-l7gb](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/chores/ops-l7gb.toon))

### Fixed

- A release run bumped and committed a new version every night while publishing was impossible, because the only externally-failable step runs last ([ops-e9g6](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-e9g6.toon))
- Self-hosted pm-changelog is reported not ready because it does not depend on itself ([ops-pksh](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-pksh.toon))
- Adding a source file breaks the coverage gate in three places, and none of them says so ([ops-cl0o](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-cl0o.toon))
- Recognize third-party publish wrappers (semantic-release, np, release-it, lerna publish, changeset publish) in the canonical attestation auditor ([ops-third-party-publish-wrappers](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-third-party-publish-wrappers.toon))
- The release completeness audit reported a published version and its GitHub Release as missing, turning a successful release into a failed one ([ops-fcow](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-fcow.toon))
- Guarded merge-driver launcher: omit-dev clone installs complete instead of failing on the devDependency import ([ops-mqdi](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-mqdi.toon))
- Duplication gate scans generated PM extension copies ([ops-to4t](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-to4t.toon))
- ops verify-release times out on real full package gate after five minutes ([ops-3xyb](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-3xyb.toon))
- Preserve launcher resolution errors when presence probes fail ([ops-85at](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-85at.toon))
- Keep multi-line quoted strings open in the publish-attestation scanner ([ops-attestation-multiline-quotes](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-attestation-multiline-quotes.toon))
- The release job authenticated with a stored npm token that expired, so publishing stopped while every other gate stayed green ([ops-cenj](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-cenj.toon))

### Other

- Enable GitHub CodeQL code scanning ([ops-jasw](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/chores/ops-jasw.toon))
- Characterize pre-existing fleet workflow scanner refusals ([ops-0u7l](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/tasks/ops-0u7l.toon))

### Closed

- Closed: Fix release publish-before-protected-main-push ordering ([ops-gitr](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-gitr.toon))
- Closed: A parenthesised command inside a case arm is read as an arm label, refusing a publish the shell attests ([ops-vkvy](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-vkvy.toon))
- Closed: A hardcoded fixture date aged out of the seven day window and broke the daily release ([ops-i2iz](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-i2iz.toon))

## 2026.10.21 - 2026-10-21

No tracked changes.

## 2026.10.20 - 2026-10-20

### Dependencies

- Bump eslint ([#185](https://github.com/unbraind/pm-ops/pull/185))
- Bump the pm-toolchain group with 2 updates ([#184](https://github.com/unbraind/pm-ops/pull/184))

## 2026.10.19 - 2026-10-19

### Dependencies

- Bump the pm-toolchain group with 2 updates ([#181](https://github.com/unbraind/pm-ops/pull/181))

## 2026.10.18 - 2026-10-18

### Dependencies

- Bump the codeql-actions group with 2 updates ([#179](https://github.com/unbraind/pm-ops/pull/179))

## 2026.10.17 - 2026-10-17

No tracked changes.

## 2026.10.16 - 2026-10-16

### Dependencies

- Bump pm-changelog ([#174](https://github.com/unbraind/pm-ops/pull/174))

## 2026.10.15 - 2026-10-15

### Security

- Remove the unpatched braces chain with built-in fs.glob and jscpd 5 only ([ops-braces-audit](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-braces-audit.toon))

### Dependencies

- Bump @types/node ([#166](https://github.com/unbraind/pm-ops/pull/166))

## 2026.10.14 - 2026-10-14

### Fixed

- Reject unresolved alias and function publish indirection in canonical attestation auditor ([ops-publish-indirection](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-publish-indirection.toon))
- Keep merge-driver prepare read-only during npm pack and publish ([ops-pack-prepare](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-pack-prepare.toon))

## 2026.10.13 - 2026-10-13

### Dependencies

- Bump the dependencies group with 3 updates ([#159](https://github.com/unbraind/pm-ops/pull/159))

## 2026.10.12 - 2026-10-12

### Added

- Repair an incomplete release triple, instead of only reporting it every day ([ops-3j1z](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/features/ops-3j1z.toon))

### Fixed

- Make historical Windows proof evidence available in fresh clones ([ops-kw02](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-kw02.toon))

### Other

- Certify pm-ops on PM CLI/SDK 2026.10.10 with linear declaration scanner ([ops-hiee](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/chores/ops-hiee.toon))

### Dependencies

- Bump the codeql-actions group across 1 directory with 2 updates ([#154](https://github.com/unbraind/pm-ops/pull/154))
- Bump pm-changelog ([#153](https://github.com/unbraind/pm-ops/pull/153))

## 2026.10.6 - 2026-10-06

### Dependencies

- Bump eslint ([#146](https://github.com/unbraind/pm-ops/pull/146))

## 2026.10.5 - 2026-10-05

### Fixed

- Cover .tsx, .mts and .cts sources in the docstring and duplication gates, excluding ambient .d.mts/.d.cts declarations ([ops-zq8c](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-zq8c.toon))

### Other

- Auto-merge green Dependabot updates and group the pm toolchain into one daily PR ([ops-k1lf](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/tasks/ops-k1lf.toon))

## 2026.10.4 - 2026-10-04

No tracked changes.

## 2026.9.29 - 2026-09-29

### Fixed

- Release completeness audit fails a release it just created because the GitHub Release list lags creation ([ops-eys5](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-eys5.toon))

## 2026.9.28 - 2026-09-28

### Fixed

- Hoisted broken pm-ops can bypass merge-driver install guard ([ops-jzp5](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-jzp5.toon))

## 2026.9.26 - 2026-09-26

### Fixed

- A publish that npm accepts late is reported as failed and the GitHub Release is skipped on bun mirror lag ([ops-ssnr](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-ssnr.toon))
- The guarded launcher template reads a pm-ops directory without package.json as an omit-dev install and skips the merge drivers ([ops-eyi8](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-eyi8.toon))

### Other

- Certify pm CLI 2026.9.23 and adopt the guarded pm-ops merge-driver launcher ([ops-me3v](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/chores/ops-me3v.toon))

## 2026.9.23 - 2026-09-23

### Dependencies

- Bump @types/node from 26.6.1 to 26.6.2 ([#116](https://github.com/unbraind/pm-ops/pull/116))

## 2026.9.18 - 2026-09-18

### Added

- Ship canonical strict ESLint and duplication gates from pm-ops ([ops-4phd](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/features/ops-4phd.toon))
- Ship the merge-driver install step as the canonical pm-ops/merge-driver export ([ops-crgk](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/features/ops-crgk.toon))

### Fixed

- pm CLI 2026.9.11 drops every pm-ops command, because its new core ops group collides at group level ([ops-k9iv](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-k9iv.toon))

### Other

- Certify pm CLI 2026.9.17 ([ops-xz9q](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/chores/ops-xz9q.toon))

### Dependencies

- Bump pm-changelog from 2026.9.6 to 2026.9.13 ([#107](https://github.com/unbraind/pm-ops/pull/107))
- Bump @types/node from 26.4.1 to 26.5.1 ([#108](https://github.com/unbraind/pm-ops/pull/108))
- Bump the codeql-actions group across 1 directory with 2 updates ([#109](https://github.com/unbraind/pm-ops/pull/109))

## 2026.9.13 - 2026-09-13

No tracked changes.

## 2026.9.11 - 2026-09-11

### Added

- Publish the canonical lifecycle policy contract every fleet repo enforces ([ops-xgdt](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/features/ops-xgdt.toon))

### Fixed

- A retroactive completeness contract induced twelve placeholder evidence fields and then locked them in ([ops-utza](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-utza.toon))
- Lifecycle policy gate measures nothing: 23 of 23 fleet repos declare zero policies ([ops-66ew](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-66ew.toon))
- Fix pm-ops multi-repo path parsing and toolchain alignment ([ops-f4vp](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/tasks/ops-f4vp.toon))

### Other

- Align Node engine with pm CLI runtime ([ops-45xp](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/tasks/ops-45xp.toon))
- Refresh pm-ops to latest pm CLI and changelog toolchain ([ops-xfit](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/tasks/ops-xfit.toon))
- Output rendering via renderer-override marker ([ops-kmjq](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/decisions/ops-kmjq.toon))
- Real-data test suite against pm fleet ([ops-hadw](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/tasks/ops-hadw.toon))
- CI + daily release workflow setup ([ops-8d93](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/tasks/ops-8d93.toon))
- Implement ops report command ([ops-u5t3](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/tasks/ops-u5t3.toon))
- Implement ops verify-release command ([ops-621x](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/tasks/ops-621x.toon))
- Implement ops policy command ([ops-b9rl](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/tasks/ops-b9rl.toon))
- Implement ops scan command ([ops-jxpd](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/tasks/ops-jxpd.toon))

## 2026.9.9 - 2026-09-09

### Other

- Approve pm-cli 2026.9.7 as the development host, and track the merge rule it changes ([ops-f4uj](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/chores/ops-f4uj.toon))

## 2026.9.8 - 2026-09-08

### Closed

- Closed: An assignment the scanner cannot read leaves the previous binding standing, so a replaced provenance flag still attests the publish ([ops-3wbz](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-3wbz.toon))

### Dependencies

- Bump @types/node from 26.4.0 to 26.4.1 ([#91](https://github.com/unbraind/pm-ops/pull/91))

## 2026.9.7 - 2026-09-07

### Fixed

- An option's operand was read as the program in two places, once failing open and once failing closed ([ops-55sh](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-55sh.toon))
- The release completeness audit has never executed because its gh calls carry no token ([ops-j46h](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-j46h.toon))
- The auditor shell-tokenised every shebang file, so a Node script failed the gate on a template literal ([ops-3o3w](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-3o3w.toon))
- Audit xargs/parallel spawning wrappers that leave the publish argument list unresolved ([ops-3xs4](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-3xs4.toon))

### Security

- Confirm CodeQL closes both shell-injection alerts on a scan of main, rather than assuming the rewrite closed them ([ops-7qhw](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/tasks/ops-7qhw.toon))

### Other

- A same-day re-release is blocked because the pinned pm-changelog rejects the -N version suffix ([ops-tk0h](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/chores/ops-tk0h.toon))

### Dependencies

- Bump pm-changelog to 2026.9.2 so a same-day re-release can publish ([#97](https://github.com/unbraind/pm-ops/pull/97))

## 2026.9.6 - 2026-09-06

### Fixed

- Fail closed on unresolved publish command positions ([ops-9onb](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-9onb.toon))

## 2026.9.5 - 2026-09-05

### Closed

- Closed: The merge-driver test builds a shell command from an environment-controlled path, which is the pattern this repository asks every other one to stop using ([ops-6no1](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-6no1.toon))

## 2026.9.2 - 2026-09-02

### Added

- Publish the canonical attestation scanner as pm-ops exports ([ops-4b34](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/features/ops-4b34.toon))
- A release-completeness gate that requires every release tag to have a matching npm version and GitHub Release ([ops-i8yp](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/features/ops-i8yp.toon))

### Fixed

- Repaired the ops-5jp6 history drift that had blocked two stacked release pull requests ([ops-yxej](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-yxej.toon))
- Three shell-scope and quoting fail-opens attest unproven npm publishes ([ops-p9lb](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-p9lb.toon))
- A malformed npm reply crashed the release audit, and the docstring already promised it would not ([ops-f5m7](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-f5m7.toon))
- The revert-proof test read its vulnerable fixture from origin/main, so merging it would have turned it red ([ops-9ktn](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-9ktn.toon))
- The paginated release listing was posted rather than fetched, because gh api switches to POST as soon as a parameter is present ([ops-eugo](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-eugo.toon))
- P2: GitHub Release history truncated by gh release list -L 500 (a capped read misses older releases) ([ops-ud1m](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-ud1m.toon))
- P2: exit 0 inside the retry loop instead of returning status to loop-level termination ([ops-emii](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-emii.toon))
- P1: Completeness gate makes a partial release permanent (release:check blocks repair) ([ops-94me](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-94me.toon))
- The bun install verification retried a cached negative manifest, so published versions were never observed ([ops-i3ie](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-i3ie.toon))
- Finish shell-accurate heredoc and unset handling in publish attestation ([ops-62d1](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-62d1.toon))

### Security

- An arm that opens a nested case skipped the sibling reset, so a publish could borrow a flag from a mutually exclusive arm ([ops-rsbn](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-rsbn.toon))
- A tracked executable whose name merely ends in package.json has its publish hidden from the audit ([ops-fnbd](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-fnbd.toon))
- A case opener sharing a segment with its first arm leaks that arm's binding past esac ([ops-csop](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-csop.toon))
- Branch-local and compound-line publish bindings let an unattested npm publish pass the attestation gate ([ops-brsc](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-brsc.toon))
- Security: repository-host check matches too loosely (notgithub.com accepted as GitHub) ([ops-042o](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-042o.toon))
- A heredoc body and a discarded binding both let an unattested publish pass the attestation gate ([ops-5jp6](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-5jp6.toon))

### Other

- Converge the pinned pm-cli on 2026.8.31 and repair history hashes ([ops-uulf](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/chores/ops-uulf.toon))

### Closed

- Closed: Four more fail modes in the canonical gate: an arm pattern read as an opener, an escaped run key read as data, a sequence marker missing from the indent, and composite actions unscanned ([ops-cxrx](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-cxrx.toon))
- Closed: Attributing a case arm label by presence rather than position refused an attested publish, and a quoted key hid a phantom one ([ops-setc](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-setc.toon))
- Closed: Skipping the sibling-arm reset for any depth-increasing segment let a later arm borrow the previous arm's binding ([ops-narm](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-narm.toon))
- Closed: A case opener sharing its first arm cleared the outer scope and refused a genuinely attested publish ([ops-cout](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-cout.toon))

## 2026.8.31 - 2026-08-31

### Closed

- Closed: The release changelog remained Unreleased after the release tag was created ([ops-3ete](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-3ete.toon))

### Dependencies

- Bump @types/node from 26.2.0 to 26.4.0 ([#72](https://github.com/unbraind/pm-ops/pull/72))

## 2026.8.29 - 2026-08-29

### Fixed

- Escaped shell metacharacter in scalar value bypasses the attestation gate ([ops-5mv7](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-5mv7.toon))
- A multi-line fixture joined with a literal backslash-n made the array-flag case pass without exercising it ([ops-xmb6](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-xmb6.toon))
- Prevent a failed provenance publish from silently falling back to an unattested publish ([ops-w3ke](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-w3ke.toon))

### Closed

- Closed: Harden literal scalar assignment parsing ([ops-mjnd](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-mjnd.toon))
- Closed: Shell scalar assignments were read from raw text, so a comment could make an unattested publish pass the attestation gate ([ops-q6wi](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-q6wi.toon))

## 2026.8.28 - 2026-08-28

### Fixed

- Escaping a markdown cell's pipes without its backslashes shifts every column after it ([ops-pzjp](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-pzjp.toon))
- The publish-attestation scan judged shell text with a regular expression, so real unattested publishes scanned clean ([ops-jhc8](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-jhc8.toon))
- The changelog gate stamps an untagged version with the current date, so its verdict flips every midnight with no commit ([ops-vll0](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-vll0.toon))
- Canonicalize fleet metric reads and enforce the pm 2026.8.20 host contract ([ops-3w9m](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-3w9m.toon))

### Closed

- Closed: The identity gate deadlocks the one remediation its own failure message prescribes ([ops-wsi9](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-wsi9.toon))

### Dependencies

- Bump pm-changelog from 2026.8.16 to 2026.8.17 ([#58](https://github.com/unbraind/pm-ops/pull/58))

## 2026.8.17 - 2026-08-17

### Fixed

- A truncated list-all answer corrupts fleet throughput and cycle-time metrics ([ops-x3wc](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-x3wc.toon))
- The pm CLI compatibility floor was declared only in peerDependencies, which only npm enforces, and not in manifest.json pm_min_version, which is the field the CLI enforces ([ops-zl7a](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-zl7a.toon))

### Closed

- Closed: merge-receipts labels two canonical fence patterns as stale, inviting someone to delete extension merge protection ([ops-github-db3225403a4b-44](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-github-db3225403a4b-44.toon))

## 2026.8.16 - 2026-08-16

### Added

- Measure the fleet's coverage and docstring quality as audited assurance bounds via a pm-ops quality measurement provider ([ops-a367](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/features/ops-a367.toon))

## 2026.8.10 - 2026-08-10

### Fixed

- The docstring gate scanned installed extension artifacts, so it disagreed with itself across machines ([ops-x8fk](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-x8fk.toon))

## 2026.8.8 - 2026-08-08

### Added

- Adopt pm CLI 2026.8.7 merge fences and release tooling ([ops-8wyb](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/features/ops-8wyb.toon))
- Raise pm-ops enforced source coverage to 100/100/100/100 ([ops-q6ki](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/features/ops-q6ki.toon))

## 2026.8.7 - 2026-08-07

### Fixed

- Gate durable PM project health in CI on pm CLI 2026.8.6 ([ops-54ed](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-54ed.toon))

### Other

- Clear author-attribution health warning for \_workspace history event ([ops-whzj](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/chores/ops-whzj.toon))

## 2026.8.5 - 2026-08-05

### Other

- Declare renderer ownership so the host enforces scoping the package only applied at runtime ([ops-rozk](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/tasks/ops-rozk.toon))

## 2026.8.4 - 2026-08-04

### Other

- Resolve pm-changelog to the release that derives release dates in UTC ([ops-70qk](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/chores/ops-70qk.toon))

## 2026.8.3 - 2026-08-03

### Dependencies

- Bump pm-changelog from 2026.7.29-1 to 2026.7.29 ([#35](https://github.com/unbraind/pm-ops/pull/35))

## 2026.8.1 - 2026-08-01

### Added

- Docstring coverage gate: a lexer-backed, fail-closed documentation gate the fleet can share ([ops-073p](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/features/ops-073p.toon))

### Fixed

- Brace-ending initializers consume following ASI declarations and members ([ops-cqyv](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-cqyv.toon))
- Prevent symlink cycles during docstring source traversal ([ops-hkxb](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-hkxb.toon))
- Semicolon-free exported variables consume following declarations ([ops-aun4](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-aun4.toon))
- Sanitize Node test-runner context before release verification ([ops-hq5u](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-hq5u.toon))
- The docstrings command writes JSON on the failure path under the default toon format ([ops-k6wq](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-k6wq.toon))
- Semicolon-free class fields bypass docstring evaluation ([ops-6wen](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-6wen.toon))
- The docstring gate is fail-open for exported bindings it cannot decompose ([ops-f25k](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-f25k.toon))

### Other

- Expose the analyzer as a pm ops subcommand and a package subpath export ([ops-qvbu](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/tasks/ops-qvbu.toon))
- Build the lexer-backed docstring analyzer and its negative controls ([ops-w8n4](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/tasks/ops-w8n4.toon))

## 2026.7.31 - 2026-07-31

No tracked changes.

## 2026.7.29 - 2026-07-29

### Added

- Enforce a real coverage gate by running tests against TypeScript sources ([ops-vtit](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/features/ops-vtit.toon))

### Other

- Adopt pm-cli 2026.7.29 ([ops-j6i7](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/chores/ops-j6i7.toon))

## 2026.7.28 - 2026-07-28

### Added

- Add an ops merge-receipts gate over sdk/merge that fails while any clone-local merge decision receipt is pending ([ops-hdoy](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/features/ops-hdoy.toon))

### Fixed

- All eight ops commands fail to register on pm-cli 2026.7.27 because each redeclares the host-owned --json global ([ops-61n2](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-61n2.toon))
- The merge-receipts gate never read warn-only or include-reconciled, and failed the gate on repos with no pm tracker ([ops-rzb2](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-rzb2.toon))

### Other

- Adopt pm-cli 2026.7.28 ([ops-obv0](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/chores/ops-obv0.toon))

## 2026.7.27 - 2026-07-27

### Removed

- Adopt pm-cli 2026.7.26 typed authoring contracts and remove the any-cast defineExtension shim ([ops-l8bf](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/tasks/ops-l8bf.toon))

## 2026.7.26 - 2026-07-26

### Other

- Enable governance duplicate-detection advisory mode and adopt pm-cli 2026.7.25 ([ops-73km](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/chores/ops-73km.toon))

### Dependencies

- Bump @unbrained/pm-cli from 2026.7.25 to 2026.7.26 ([#24](https://github.com/unbraind/pm-ops/pull/24))

## 2026.7.25 - 2026-07-25

### Other

- Adopt --respect-item-release in changelog scripts and bump pm-changelog to 2026.7.24 ([ops-g3br](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/chores/ops-g3br.toon))

## 2026.7.23 - 2026-07-23

### Other

- Adopt pm field-aware merge driver for multi-agent branch-merge safety ([ops-3ype](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/chores/ops-3ype.toon))

### Closed

- Closed: Recommend pm merge reconcile (2026.7.22) over raw history-repair in Multi-agent merge safety docs ([ops-owhy](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-owhy.toon))

## 2026.7.22 - 2026-07-22

No tracked changes.

## 2026.7.20 - 2026-07-20

### Dependencies

- Bump @unbrained/pm-cli from 2026.7.13 to 2026.7.19 ([#14](https://github.com/unbraind/pm-ops/pull/14))
- Bump actions/setup-node from 6 to 7 ([#13](https://github.com/unbraind/pm-ops/pull/13))
- Bump pm-changelog from 2026.7.14-1 to 2026.7.18 ([#15](https://github.com/unbraind/pm-ops/pull/15))

## 2026.7.19 - 2026-07-19

### Other

- pm-ops v0.1: initial production-ready package ([ops-bfg9](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/epics/ops-bfg9.toon))

## 2026.7.14-1 - 2026-07-14

### Added

- Add 'ops metrics' Prometheus exporter for pm workspace health ([ops-6p89](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/features/ops-6p89.toon))

## 2026.7.14 - 2026-07-14

### Fixed

- Restore --repos routing for every fleet command ([ops-ab8i](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/issues/ops-ab8i.toon))

## 2026.7.11-1 - 2026-07-11

### Other

- Production hardening and fleet-operations safety pass 2026-07-09 ([ops-b2aa](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/tasks/ops-b2aa.toon))
- Address bot review feedback on PR \#1 (gemini+cubic+coderabbit) ([ops-81x9](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/tasks/ops-81x9.toon))

## 2026.7.11 - 2026-07-11

### Dependencies

- Bump @types/node from 26.1.0 to 26.1.1 ([#8](https://github.com/unbraind/pm-ops/pull/8))
- Bump typescript from 6.0.3 to 7.0.2 ([#9](https://github.com/unbraind/pm-ops/pull/9))

## 2026.7.10-1 - 2026-07-10

### Other

- SDK 2026.7.10 alignment and production readiness pass ([ops-9zcn](https://github.com/unbraind/pm-ops/blob/main/.agents/pm/tasks/ops-9zcn.toon))

## 2026.7.10 - 2026-07-10

No tracked changes.

## 2026.7.7 - 2026-07-07

No tracked changes.

## 2026.7.6 - 2026-07-06

No tracked changes.
