# Self-syncing development dependencies

`package.json` owns the exact development CLI version. The compatibility suite and packed npm/Bun acceptance read it through `developmentCliVersion` in `test/dependency-contract.ts`. A dependency-only update needs no second version edit in a test or consumer fixture.

The reader fails unless the lockfile root declaration, locked CLI package and installed CLI metadata equal that exact pin. It also requires the npm peer floor and extension manifest floor to agree and invokes the real public SDK compatibility checker for version bounds and supported manifest keys. A range, stale installation, inconsistent lock or incompatible manifest still fails. The independent numeric floor checks remain in the compatibility suite.

`test/dependency-contract.test.ts` initializes and writes a disposable tracker through the installed CLI. It links the real installed SDK rather than mocking its behavior. Ten metadata corruption cases cover missing/ranged pins, both lock mismatches, stale installation, inconsistent floors, a consistent floor above the host, an incompatible maximum and an unsupported manifest key. Child Node test runners clear `NODE_TEST_CONTEXT` so their assertions execute independently of their parent runner.

The native Windows proof previously required commits from a branch that was squashed into main, so fetching all of main's history could not make them available. `test/fixtures/historical-windows-proof.ts` (from #156) vendors the original `execute` and `run` functions and the earlier proof source, and `replaceFunction` transplants only those function bodies while keeping the current assertions and metadata checks. The remaining historical reference is main-reachable commit `3fca1f2`. When that commit is absent, `test/windows-proof-history.test.ts` checks that the proof refuses with a fetch-depth diagnostic instead of skipping. Native Windows execution remains required for Windows launcher acceptance.

PR #151 is already closed. Its SDK update from 2026.10.4 to 2026.10.5 originally failed a duplicated approved-version assertion. Main subsequently moved its SDK pin to 2026.10.10 in PR #152. Replaying the original package delta now deliberately exercises the historical SDK 2026.10.5, a downgrade from current main; it is a local compatibility experiment, not a proposed dependency change. PR #153 updates pm-changelog from 2026.10.4 to 2026.10.5 without changing the current SDK pin. Dependency overlays are restored after validation. The historical downgrade still fails the existing unaudited receipt-settlement assertion: SDK 2026.10.5 treats a state mark as reconciliation without proving its audited history. That semantic refusal remains required; removing duplicate version literals does not promise acceptance of an SDK that violates the release contract. The separate receipt-history assurance floor is tracked in `ops-sdk-settlement-floor`.

Real tracker fixtures launch the locally installed CLI with explicit tracker context. Their subprocess deadlines allow for startup and scheduling delays on a shared runner. Parser complexity checks retain their 2000ms budget but measure CPU consumed by parsing; an outer child deadline still bounds execution. Semantic assertions, incompatible-metadata refusals, stale-report invalidation and release coverage thresholds remain intact.

Validation keeps the release thresholds unchanged:

- `npm run release:check`
- `bun run release:check`
- `env HOME=$(mktemp -d) GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 npm run release:check`
- `node --test test/dependency-contract.test.ts test/compatibility-floor.test.ts test/windows-proof-history.test.ts`

The PM item records exact heads, replay scenarios, function reverts, pass/fail counts and remaining evidence limits.

## Root development overrides

These overrides apply only to the root npm lock, not to consumers or the
[private release runtime](../.github/release-runtime/README.md).

| Override | Why it remains |
| --- | --- |
| `glob: 15.0.20` | Sigstore's transitive `cacache` requests glob 13.x or 14.x, and the coverage tool's `test-exclude` requests `^13.0.6`. Every version up to 15.0.13 is affected by [GHSA-c2rc-mfgr-7g6v](https://github.com/advisories/GHSA-c2rc-mfgr-7g6v), [GHSA-hp5p-9wvv-f553](https://github.com/advisories/GHSA-hp5p-9wvv-f553), [GHSA-ph72-6qx5-m2gq](https://github.com/advisories/GHSA-ph72-6qx5-m2gq) and [GHSA-w4g8-mp59-hhc3](https://github.com/advisories/GHSA-w4g8-mp59-hhc3). glob 15 supports Node 22.18.0. One override for the whole tree, because npm 10 rejects a lock that npm 11 wrote for the same override below single packages. |
| `minimatch: ^11.0.31` | Multiple dev dependencies still request earlier major versions. This floor clears [GHSA-cf2h-pxjq-68xw](https://github.com/advisories/GHSA-cf2h-pxjq-68xw), [GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4) and [GHSA-hqmv-qgp3-jx75](https://github.com/advisories/GHSA-hqmv-qgp3-jx75) and [GHSA-p9q2-3w37-w9wr](https://github.com/advisories/GHSA-p9q2-3w37-w9wr), and it is the version that glob 15.0.20 asks for. |

Remove overrides when the upstream ranges can resolve to patched releases,
then regenerate the root lock and verify both `npm ls glob minimatch --all`
and `npm audit --include=dev`.

## Development audit in PR CI

The existing hosted Node 26 job runs `npm run audit:dev` once per CI run.
It audits the root lock with dev dependencies included and blocks high or
critical findings. Lower severities are reported in the summary. Registry
errors and incomplete reports fail the check. The production-only
`audit:prod` and the private `audit:release-tools` remain unchanged.

Prefer upgrading a dependency to making an exception. When an exception is
needed, add one entry to
[`.github/audit-dev-allowlist.json`](../.github/audit-dev-allowlist.json)
with `package` and the exact advisory `url` reported by npm, a nonblank
`reason`, and an `expires` date in `YYYY-MM-DD` format. Include the reason
the finding can temporarily remain and the tracked removal plan in `reason`.
An exception stops applying at 00:00 UTC on its expiry date. Expired entries
fail CI even if unused, so remove them when the fix lands. An exception for
one advisory does not suppress other advisories for the same package.
