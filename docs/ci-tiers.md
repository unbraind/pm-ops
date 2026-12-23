# CI tiers

Required checks remain `test (22)` and `test (26)`. PRs and dispatch run on
GitHub-hosted Ubuntu with quick deterministic depth and a 30-minute ceiling.
Superseded PR runs cancel across all jobs. Extra platform jobs keep their names.

| Check | Code PR 22 | Code PR 26 | Docs/tracker PR | Deep |
| --- | --- | --- | --- | --- |
| npm ci, pinned npm 11.21.0 | yes | yes | yes | all four legs |
| Strict pm health / merge drivers | — | yes | both required checks | all four legs |
| Build, build:test, tests | quick | quick coverage | applicable docs tests | full |
| Typecheck, lint, duplication, docstrings | — | yes | — | full gate |
| Coverage: 100% statements/lines/branches/functions | — | quick | — | full |
| Production and release-tool audits | — | yes | — | full gate |
| [Root dev dependency audit](dependency-contract.md#development-audit-in-pr-ci) | — | yes | Node 26 | — |
| Pack file list / dry-run | — | yes | both | full gate |
| Changelog, sections, date, publish attestation | — | yes | both | full gate |
| Lifecycle policy / tracker schema | — | yes | both | full gate |
| Identity audit, reusable permission docs, release docs contracts | suite | suite | both | full suite |
| Private provenance runtime | release-lock floor | yes | — | all four legs |
| Compatibility packed npm/Bun local/global/npx/bunx | — | yes | both (docs example input) | all four legs |
| Bun graph install smoke | — | yes | — | all four legs |
| Windows consumers: pack prepare, native npm/Bun, runtime, proof history, refusal proofs | separate Windows 22/26 jobs | same | skipped | retained PR platform contract |
| Both committed release locks, exact npm install, strict floor engines | separate release-lock 22.18.0/26 | same | skipped | retained PR install contract |
| CodeQL | separate workflow | separate workflow | filtered | weekly scan + matching main pushes |

The docs path includes changelog, identity, lifecycle policy, publish attestation,
pack file-list and documentation consumers. The compatibility acceptance reads
`docs/examples/compatibility.json`, so it also runs on docs changes with Bun
available; this applicable packaging gate is intentionally more expensive. Executable tracker files select code.
Windows and lock jobs perform checkout/detection only on docs changes. Their
assertions retain exact engine floors, install ordering and native contracts.

Deep runs main pushes, dispatch and daily at 02:11 UTC, separate from release
and weekly CodeQL. Four jobs `deep (22, npm)`, `deep (22, bun)`,
`deep (26, npm)`, `deep (26, bun)` each run one original full release gate.
Each has a 120-minute ceiling, full depth and time scale 3. All three
triggers share one concurrency group per ref. GitHub admits one running and one
pending run per group, and a newer pending run replaces an older pending one. A
newer main push or a manual run cancels the running matrix; a scheduled wake never
does. When the daily wake finds its SHA already admitted, it waits as the single
pending run and then runs once more after that matrix finishes, so an unfinished
matrix keeps all four lanes and no backlog builds. A newer push replaces that
waiting wake. A matrix with cancelled lanes is not complete coverage.
The local pool is selected unless `PM_LOCAL_DEEP=off`. Dependency setup can
reuse the local npm cache and preinstalled Bun. Hosted fallback uses setup Bun
and npm cache restoration. The Bun version is always logged.

Quick npm and Deep npm/Bun each give the release gate its own directory under
the runner's temp directory, including the default npm and Bun caches. The
composite action accepts the original command as an input and runs it from the
caller checkout. Cleanup runs before the gate step returns on success or failure.
Coverage and build outputs stay in the checkout for later steps. Each invocation
logs one storage line with scratch bytes and inodes measured before cleanup and
free runner capacity measured before the gate and after cleanup.

Both package managers use the same coverage script. c8 reads and filters each
process's V8 counters before adding them to the accumulated report. Large
subprocess suites can emit counters for dependencies and Node internals that
fall outside the measured source files. The gate checks all four 100% thresholds
per file before publishing the LCOV report.

The release-lock job uses the action's `release-lock` mode for its fresh root
and private runtime lock installs. The runner measures the copied projects and
npm cache together before reclaiming the step's directory, even if an install fails.

Fleet callers on Linux can use the same action after checkout, `setup-node`
(Node 22.18.0 or newer), and Bun setup when running a Bun gate. Pin it to a
merged pm-ops commit SHA with its version comment. The default `release` mode
accepts a single `npm run <script>` or `bun run <script>` command, so jobs
with separate coverage steps can wrap each package script independently.

```yaml
- name: Quick npm release gate
  uses: unbraind/pm-ops/.github/actions/release-gate@<40-character-commit-sha> # vYYYY.MM.DD
  with:
    command: npm run release:check
```

Pass workflow-owned command text to the action. The `release-lock` mode
executes its input as Bash source.

Unset depth retains all 500 cases. Quick retains the first 50 without changing
seeds, assertions, or coverage thresholds. Watchdogs use validated positive finite
scales and integer milliseconds; product deadlines remain unchanged. Linear-time
parser regression harnesses have scaled budgets for slow instrumented hardware.
Compatibility packed acceptance explicitly proves Bun local/global and bunx paths,
so the quick tier needs only a Bun graph install smoke after npm's gate.

The previous PR tier ran four full release gates (two Node versions, npm and
Bun). Owner fleet measurements were 39,929 runner-minutes/day and 45–90 minutes
PR wall time including about 28 minutes queueing. The successful main run
43729447430 required the logs archive API after the CLI returned no content.
Its slowest tests were real tarball mutation fuzz (42.2 s), installed CLI
routing (27.2 s), publish indirection (26.6 s), and the 500-case witness
sequence (26.3 s). The quick witness sequence measured 13.2 s on this host;
these are individual test durations on different hosts, not a gate speedup.
Full depth is deliberately not run on the overloaded development host. New PR
wall time and quick coverage are recorded separately in the tracker/PR when available.
The reusable daily release and release caller/verifier files are unchanged.
