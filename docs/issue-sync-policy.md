# GitHub issue sync policy

The scheduled sync uses the pinned pm-github importer with `--atomic --gate`.
The importer creates or edits the tracker item, then finalizes the source status
and timestamps through the SDK operation recorded as `import`. A label refresh
on an existing closed mirror runs through `update` before finalization. Changing
tags triggers the host's required-field checks, and GitHub can close an issue
without providing structured reproduction steps, expected behavior, or a
resolution.

The pm-ops tracker scopes `completeness-issue` and `fleet-closed-resolution` to
`create`, `close`, `restore`, and `normalize`. A native `pm close` or
`pm update --status closed` still requires all three fields for an Issue.
The host routes the latter command through `close`. The two rules permit edits
to an already closed item through `update`, including edits to evidence fields.
[pm-github#392](https://github.com/unbraind/pm-github/issues/392) tracks giving
mirror refreshes a separate policy operation so the tracker can guard ordinary
updates again.

`pm schema policies` reports the selectors in JSON and TOON.
`npm run verify:lifecycle-policy` and `bun run verify:lifecycle-policy` check the
installed declaration against the pm-ops tracker contract. The SDK checks
operation-scoped rules at mutation time. The standalone completeness check
audits rules that depend only on stored state. Other trackers can use the
published fleet defaults from `pm-ops/lifecycle-policy`.

## Changelog check

The sync leaves `CHANGELOG.md` untouched. Its caller check invokes
`pm-changelog --check` with the repository's release windows and item selection.
Imported closures can add Unreleased entries or update completion dates and
release assignments. The check accepts pending changes and verifies published
sections against the notes committed for those releases. The release job
generates `CHANGELOG.md` when it prepares a release. Both the writer and checker
use `No changes.` for a new empty release. Published notes keep their original
wording.
