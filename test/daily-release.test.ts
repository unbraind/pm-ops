/** Behavioral regressions for the decisions executed by the shared workflow. */
import assert from "node:assert/strict";
import test from "node:test";
import { assertReleaseHeadingDate } from "../release-continuation.ts";
import { decideDailyRelease, ownsReleasePullRequest, selectReleasePullRequests, latestReleaseTag, stampCargoVersion, releaseVersion, stampExtensionVersion, verifyPublishedProvenance, type DailyReleaseInput, type ReleasePullRequest } from "../daily-release.ts";

/** Make a GitHub-shaped owned PR, overriding individual security facts per case. */
function pr(number: number, headRefName = "release/2026.10.18", extra: Partial<ReleasePullRequest> = {}): ReleasePullRequest {
  return { number, headRefName, author: { login: "app/github-actions" }, isCrossRepository: false, ...extra };
}

/** Independent release facts, with main advanced since yesterday's published tag. */
function facts(extra: Partial<DailyReleaseInput> = {}): DailyReleaseInput {
  const today = extra.today ?? "2026.10.19";
  const day = today === "invalid" ? "2026-10-19" : today.split(".").map(part => part.padStart(2, "0")).join("-");
  return { today, expectedCommitTimestamp: day + "T03:00:00Z", mainSha: "new-main", lastRelease: { tag: "v2026.10.18", sha: "old-main" }, existingPrs: [], hasChanges: true, releaseTags: ["v2026.10.18"], ...extra };
}

test("ownership refuses forks, missing authors, humans, lookalike bots, and non-date release branches", () => {
  assert.equal(ownsReleasePullRequest(pr(1)), true);
  assert.equal(ownsReleasePullRequest(pr(9, "release/2026.10.19-2")), true);
  for (const candidate of [pr(2, undefined, { isCrossRepository: true }), pr(3, undefined, { author: null }), pr(4, undefined, { author: { login: "github-actions[bot]" } }), pr(5, undefined, { author: { login: "human" } }), pr(6, "release/2026.10.19/payload"), pr(7, "release/latest"), pr(8, "release/2026.10.19\n"), pr(10, "release/2026.10.19-2/payload")]) {
    assert.equal(ownsReleasePullRequest(candidate), false, JSON.stringify(candidate));
  }
});

test("selection finds eligible PRs beyond 30 and orders numeric dates then PR numbers without mutating input", () => {
  const input = [...Array.from({ length: 35 }, (_, n) => pr(n + 1, "feature/unrelated")), pr(200, "release/2026.9.30"), pr(50), pr(70), pr(80, "release/2026.11.1"), pr(60, "release/2027.1.1")];
  const copy = JSON.stringify(input);
  assert.deepEqual(selectReleasePullRequests(input).map(p => p.number), [60, 80, 70, 50, 200]);
  assert.equal(JSON.stringify(input), copy);
  assert.deepEqual(selectReleasePullRequests([...input].reverse()).map(p => p.number), [60, 80, 70, 50, 200]);
});

test("stale release PRs are rebuilt from current main; superseded cleanup lists only owned PRs", () => {
  const plan = decideDailyRelease(facts({ existingPrs: [pr(30, "release/2026.10.17"), pr(99, "release/2026.10.19", { isCrossRepository: true }), pr(50), pr(51, undefined, { author: { login: "human" } })] }));
  assert.deepEqual(plan, { should_release: true, recovery_tag: "", action: "refresh", tag: "v2026.10.19", npm_version: "2026.10.19", heading_date: "", base_sha: "new-main", release_branch: "release/2026.10.18", pr_number: 50, superseded_pr_numbers: "30" });
});

test("daily decisions skip same-day spelling variants and suffixes, unchanged trees and unchanged heads", () => {
  for (const extra of [
    { releaseTags: ["v2026.010.19"] }, { releaseTags: ["v2026.10.19-1"] },
    { hasChanges: false }, { mainSha: "old-main" },
  ]) {
    assert.equal(decideDailyRelease(facts(extra)).should_release, false);
    assert.equal(decideDailyRelease(facts(extra)).action, "skip");
  }
  assert.equal(releaseVersion("v2026.08.09-2"), "2026.8.9");
  assert.equal(decideDailyRelease(facts({ lastRelease: null, releaseTags: [] })).action, "create");
  assert.equal(decideDailyRelease(facts()).release_branch, "release/2026.10.19");
  assert.equal(decideDailyRelease(facts()).pr_number, "");
});

test("untagged main metadata resumes its exact version across midnight while tagged spellings and daily caps still win", () => {
  for (const [version, tag] of [["2026.10.18", "v2026.10.18"], ["2026.8.9-2", "v2026.08.09-2"]]) {
    const plan = decideDailyRelease(facts({ currentPackageVersion: version, releaseTags: ["v2026.08.08"] }));
    assert.equal(plan.should_release, true);
    assert.equal(plan.npm_version, version);
    assert.equal(plan.tag, tag);
  }
  for (const [version, tag] of [["2026.8.9", "v2026.08.09"], ["2026.8.9-2", "v2026.08.09-2"]]) {
    assert.equal(decideDailyRelease(facts({ currentPackageVersion: version, releaseTags: [tag] })).npm_version, "2026.10.19");
  }
  assert.equal(decideDailyRelease(facts({ currentPackageVersion: "invalid" })).npm_version, "2026.10.19");
  assert.equal(decideDailyRelease(facts({ currentPackageVersion: "2026.10.17", packageVersion: "2026.10.12" })).npm_version, "2026.10.12");
  assert.equal(decideDailyRelease(facts({ currentPackageVersion: "2026.10.17", releaseTags: ["v2026.10.19"] })).should_release, false);
  assert.equal(decideDailyRelease(facts({ currentPackageVersion: "2026.10.17", publishedToday: true })).should_release, false);
});

test("a padded numeric suffix occupies both pending and explicitly selected release coordinates", () => {
  const version = "2026.11.6-2";
  for (const suffix of ["02", "002"]) {
    const releaseTags = [`v2026.11.06-${suffix}`];
    const pending = decideDailyRelease(facts({ currentPackageVersion: version, releaseTags }));
    assert.equal(pending.npm_version, "2026.10.19");
    assert.equal(pending.should_release, true);
    assert.equal(decideDailyRelease(facts({ packageVersion: version, releaseTags })).should_release, false);
  }
  assert.equal(decideDailyRelease(facts({ packageVersion: version, releaseTags: ["v2026.11.06-03"] })).should_release, true);
});

test("only unpublished untagged versions resume; registry-held versions use today's coordinate", () => {
  for (const version of ["2026.10.17", "2026.8.9-2"]) {
    for (const registryHasCurrentVersion of [true, false]) {
      const input = facts({ currentPackageVersion: version, registryHasCurrentVersion });
      const plan = decideDailyRelease(input);
      assert.equal(plan.npm_version, registryHasCurrentVersion ? "2026.10.19" : version);
      assert.equal(plan.should_release, true);
      assert.equal(decideDailyRelease({ ...input, packageVersion: "2026.10.12" }).npm_version, "2026.10.12");
      assert.equal(decideDailyRelease({ ...input, releaseTags: ["v2026.10.19"] }).should_release, false);
      assert.equal(decideDailyRelease({ ...input, publishedToday: true }).should_release, false);
      assert.equal(decideDailyRelease({ ...input, hasChanges: false }).should_release, false);
      assert.equal(decideDailyRelease({ ...input, mainSha: "old-main" }).recovery_tag, "v2026.10.18");
    }
  }
  for (const registryHasCurrentVersion of [true, false]) {
    const input = facts({ currentPackageVersion: "2026.8.9-2", releaseTags: ["v2026.08.09-2"], registryHasCurrentVersion });
    assert.equal(decideDailyRelease(input).npm_version, "2026.10.19");
  }
});

test("canonical release names pad single-digit months and days on the first run", () => {
  const plan = decideDailyRelease(facts({ today: "2026.8.9", releaseTags: ["v2026.08.08"] }));
  assert.equal(plan.tag, "v2026.08.09");
  assert.equal(plan.release_branch, "release/2026.08.09");
  assert.equal(plan.npm_version, "2026.8.9");
});

test("canonical release names preserve a resumed numeric suffix", () => {
  const plan = decideDailyRelease(facts({ currentPackageVersion: "2026.8.9-2", releaseTags: ["v2026.08.08"] }));
  assert.equal(plan.tag, "v2026.08.09-2");
  assert.equal(plan.release_branch, "release/2026.08.09-2");
  assert.equal(plan.npm_version, "2026.8.9-2");
  const refreshed = decideDailyRelease(facts({ currentPackageVersion: plan.npm_version, existingPrs: [pr(30, "release/2026.08.09-1"), pr(20, plan.release_branch), pr(10, "release/2026.08.09-10")] }));
  assert.equal(refreshed.pr_number, 10);
  assert.equal(refreshed.release_branch, "release/2026.08.09-10");
});

test("canonical release names resume a legacy untagged version across the calendar rollover", () => {
  const plan = decideDailyRelease(facts({ currentPackageVersion: "2026.8.9", releaseTags: ["v2026.08.08"] }));
  assert.equal(plan.should_release, true);
  assert.equal(plan.tag, "v2026.08.09");
  assert.equal(plan.release_branch, "release/2026.08.09");
  assert.equal(plan.npm_version, "2026.8.9");
});

test("canonical release names are byte-identical for the first run and resume", () => {
  const first = decideDailyRelease(facts({ today: "2026.10.05", releaseTags: ["v2026.10.04"], currentPackageVersion: "2026.10.4" }));
  const resume = decideDailyRelease(facts({ today: "2026.10.06", releaseTags: ["v2026.10.04"], currentPackageVersion: first.npm_version }));
  assert.deepEqual(Buffer.from(resume.tag), Buffer.from(first.tag));
  assert.equal(first.tag, "v2026.10.05");
  assert.equal(resume.release_branch, first.release_branch);
});

test("a resumed version is stamped with the tag day; a current version keeps its own day", () => {
  // Same-day releases keep the version-derived heading: no pinned date is
  // written, so the standing policy (and its gate) applies unchanged.
  for (const version of ["2026.10.19", "2026.10.19-2", "invalid"]) {
    assert.equal(decideDailyRelease(facts({ currentPackageVersion: version })).heading_date, "", version);
  }
  assert.equal(decideDailyRelease(facts({ currentPackageVersion: "2026.10.18" })).heading_date, "", "a tagged version is not resumed");
  // A resumed version's day has passed, so its heading must carry the day the
  // release step tags - today, padded ISO, from any coordinate spelling.
  const resumed = decideDailyRelease(facts({ today: "2026.10.06", releaseTags: ["v2026.10.04"], currentPackageVersion: "2026.10.5" }));
  assert.equal(resumed.heading_date, "2026-10-06");
  const unpadded = decideDailyRelease(facts({ today: "2026.8.9", releaseTags: ["v2026.08.08"], currentPackageVersion: "2026.8.8-2" }));
  assert.equal(unpadded.heading_date, "2026-08-09");
  const reviewed = decideDailyRelease(facts({ packageVersion: "2026.10.12" }));
  assert.equal(reviewed.heading_date, "2026-10-19", "a maintainer-reviewed old version is tagged today");
  const scheduleOnly = decideDailyRelease(facts({ packageVersion: "2026.10.12", expectedCommitTimestamp: undefined }));
  assert.equal(scheduleOnly.npm_version, "2026.10.12");
  assert.equal(scheduleOnly.heading_date, "");
});

test("heading-date comparisons handle year and month rollovers, future days and non-calendar inputs", () => {
  for (const [version, today, expected] of [
    ["2025.12.31", "2026.1.1", "2026-01-01"],
    ["2027.1.1", "2026.12.31", "2026-12-31"],
    ["2026.9.30", "2026.10.1", "2026-10-01"],
    ["2028.2.29", "2028.3.1", "2028-03-01"],
    ["2026.11.1", "2026.10.31", "2026-10-31"],
    ["2026.10.20", "2026.10.19", "2026-10-19"],
    ["1.2.3", "2026.10.19", ""],
    ["2026.10.18", "invalid", ""],
  ]) {
    const plan = decideDailyRelease(facts({ packageVersion: version, today: today! }));
    assert.equal(plan.heading_date, expected, `${version} against ${today}`);
  }
});

test("the heading pin uses the expected committer day on either side of the release-calendar date", () => {
  for (const [today, timestamp, version, pin] of [
    ["2026.11.7", "2026-11-06T23:30:00Z", "2026.11.5", "2026-11-06"],
    ["2026.11.7", "2026-11-06T23:30:00Z", "2026.11.6", ""],
    ["2026.11.7", "2026-11-06T23:30:00Z", "2026.11.7", "2026-11-06"],
    ["2026.11.6", "2026-11-07T00:30:00Z", "2026.11.6", "2026-11-07"],
  ]) {
    assert.equal(decideDailyRelease(facts({ today, expectedCommitTimestamp: timestamp, packageVersion: version })).heading_date, pin);
  }
});

test("heading-date planning rejects calendar coordinates on nonexistent days", () => {
  assert.throws(() => decideDailyRelease(facts({ packageVersion: "2026.2.30" })), /invalid calendar day.*2026\.2\.30/i);
  assert.throws(() => decideDailyRelease(facts({ currentPackageVersion: "2026.2.30" })), /invalid calendar day.*2026\.2\.30/i);
  assert.throws(() => decideDailyRelease(facts({ today: "2026.2.30" })), /invalid calendar day.*2026\.2\.30/i);
  assert.throws(() => decideDailyRelease(facts({ expectedCommitTimestamp: "2026-02-30T23:30:00Z" })), /expected a committer timestamp/i);
});

test("canonical release names format the reviewed package coordinate instead of today's date", () => {
  const plan = decideDailyRelease(facts({ packageVersion: "2026.8.9-2" }));
  assert.equal(plan.tag, "v2026.08.09-2");
  assert.equal(plan.release_branch, "release/2026.08.09-2");
  assert.equal(plan.npm_version, "2026.8.9-2");
});

test("extension stamping changes the descriptor and preserves unrelated version data", () => {
  const source = `const unrelated = { version: "leave" };\nexport default defineExtension({ name: "x", version: 'old', other: { version: "nested" } });\ndefineExtension(); defineExtension(variable); defineExtension({ version: variable, ...rest, other: "x" });\ndefineExtension({ "version": "another" });`;
  const result = stampExtensionVersion(source, "2026.10.19");
  assert.match(result, /unrelated = \{ version: "leave" \}/);
  assert.match(result, /name: "x", version: "2026.10.19", other: \{ version: "nested" \}/);
  assert.match(result, /"version": "2026.10.19"/);
  assert.equal(stampExtensionVersion(result, "2026.10.19"), result);
  assert.equal(stampExtensionVersion("export default {};", "x"), "export default {};");
});

test("extension stamping ignores a version token outside a property-key position", () => {
  const ternary = `defineExtension({ name: "x", channel: isDev ? version : "stable", version: "old" });`;
  const stamped = stampExtensionVersion(ternary, "2026.10.19");
  assert.match(stamped, /channel: isDev \? version : "stable"/);
  assert.match(stamped, /version: "2026.10.19" \}\);$/);
  const parenthesized = `defineExtension({ channel: (isDev ? version : "stable"), list: [version, "x"] });`;
  assert.equal(stampExtensionVersion(parenthesized, "2026.10.19"), parenthesized);
});

/** Wrap a synthetic SLSA payload in the registry attestation response format. */
function provenance(statement: unknown): unknown {
  return { attestations: [{ predicateType: "https://slsa.dev/provenance/v1", bundle: { dsseEnvelope: { payload: Buffer.from(JSON.stringify(statement)).toString("base64") } } }] };
}

test("registry provenance must name both the expected commit and the published digest", () => {
  const valid = { subject: [{ digest: { sha512: "abcd" } }], predicate: { buildDefinition: { resolvedDependencies: [{ digest: { gitCommit: "merged" } }] } } };
  assert.equal(verifyPublishedProvenance(provenance(valid), "merged", "sha512-q80="), true);
  assert.equal(verifyPublishedProvenance(provenance(valid), "trigger", "sha512-q80="), false);
  assert.equal(verifyPublishedProvenance(provenance(valid), "merged", "sha512-AAAA"), false);
  for (const bad of [null, [], {}, { attestations: [] }, { attestations: [null, { predicateType: "other" }, { predicateType: "https://slsa.dev/provenance/v1" }, { predicateType: "https://slsa.dev/provenance/v1", bundle: { dsseEnvelope: { payload: "invalid JSON" } } }] }, provenance(null), provenance({ subject: [], predicate: valid.predicate }), provenance({ subject: valid.subject }), provenance({ subject: valid.subject, predicate: { buildDefinition: { resolvedDependencies: [] } } })]) {
    assert.equal(verifyPublishedProvenance(bad, "merged", "sha512-q80="), false);
  }
  for (const integrity of ["sha256-q80=", "sha512-"]) assert.equal(verifyPublishedProvenance(provenance(valid), "merged", integrity), false);
});

test("reviewed version policy waits for a new approved version and still caps actual publication dates", () => {
  const plan = decideDailyRelease(facts({ packageVersion: "2026.10.12" }));
  assert.equal(plan.npm_version, "2026.10.12");
  assert.equal(plan.tag, "v2026.10.12");
  assert.equal(plan.should_release, true);
  assert.equal(decideDailyRelease(facts({ packageVersion: "2026.10.18" })).should_release, false);
  assert.equal(decideDailyRelease(facts({ packageVersion: "2026.10.12", publishedToday: true })).should_release, false);
});


test("a tagged unchanged head can repair its missing GitHub Release without another publish", () => {
  assert.equal(decideDailyRelease(facts({ mainSha: "old-main", hasChanges: false })).recovery_tag, "v2026.10.18");
  assert.equal(decideDailyRelease(facts({ hasChanges: false })).recovery_tag, "");
});


test("last release selection compares padded and unpadded dates numerically", () => {
  const tags = ["v2026.09.30", "v2026.8.31", "v2026.9.30-2", "v2026.9.30-1", "v2025.12.31"];
  assert.equal(latestReleaseTag(tags), "v2026.9.30-2");
  assert.equal(latestReleaseTag([...tags].reverse()), "v2026.9.30-2");
  assert.equal(latestReleaseTag([]), "");
  assert.equal(latestReleaseTag(["v2026.08.01"]), "v2026.08.01");
});

test("Cargo stamping preserves dependency and metadata versions and refuses inherited or absent versions", () => {
  const source = '[package]\nname = "fixture"\nversion = "2026.8.1" # release\n[package.metadata]\nversion = "keep"\n[dependencies]\nother = { version = "1.0.0" }\n';
  const stamped = stampCargoVersion(source, "2026.10.19");
  assert.equal(stamped, source.replace('version = "2026.8.1"', 'version = "2026.10.19"'));
  assert.equal(stampCargoVersion(stamped, "2026.10.19"), stamped);
  assert.equal(stampCargoVersion("[package]\nversion = 'old'\n", "2026.10.19"), '[package]\nversion = "2026.10.19"\n');
  assert.throws(() => stampCargoVersion('[workspace]\nversion = "x"\n', "x"), /no package table/);
  assert.throws(() => stampCargoVersion('[package]\nversion.workspace = true\n[dependencies]\nversion = "wrong table"\n', "x"), /no literal version/);
});


test("continuation refuses a pinned heading when the merge day follows preparation", () => {
  const standing = "pm-changelog --release-version-from-package --date-from-version";
  assertReleaseHeadingDate([
    standing,
    'pm-changelog --item-url-base "https://example.test/ --date-fallback=2026-10-24"',
    'echo "--date-fallback" 2026-10-24',
  ], "2026-10-25", "2026.10.25");
  for (const nameQuote of ["", '"', "'"]) for (const valueQuote of ["", '"', "'"]) for (const separator of [" ", "="]) {
    const script = `pm-changelog ${nameQuote}--date-fallback${nameQuote}${separator}${valueQuote}2026-10-24${valueQuote}`;
    assertReleaseHeadingDate([script], "2026-10-24");
    assert.throws(() => assertReleaseHeadingDate([standing, script], "2026-10-25", "2026.10.25"), /2026-10-24.*2026-10-25.*Refusing to publish. Manually dispatch the workflow with retire-unpublished/);
    assert.throws(() => assertReleaseHeadingDate([script + " && pm-changelog --date-fallback 2026-10-23"], "2026-10-24"), /retire-unpublished/);
  }
});

test("continuation detects stale dates immediately followed by shell separators", () => {
  assert.throws(() => assertReleaseHeadingDate(["pm-changelog --date-fallback 2026-10-23|cat"], "2026-10-24"), /unsupported_construct:.*cat/);
  for (const suffix of ["&&true", ";true", "|head"]) {
    assert.throws(() => assertReleaseHeadingDate(["pm-changelog --date-fallback 2026-10-23" + suffix], "2026-10-24"), /2026-10-23.*2026-10-24.*retire-unpublished/);
  }
});

test("continuation rejects a stale pin on a version-qualified generator", () => {
  const script = 'npx --yes pm-changelog@2026.11.6 --release-version-from-package "--date-fallback"=2026-11-16';
  assertReleaseHeadingDate([script], "2026-11-16");
  assert.throws(() => assertReleaseHeadingDate([script], "2026-11-17"), /2026-11-16.*2026-11-17.*retire-unpublished/);
});

test("continuation checks wrapped changelog hooks against the merge day", () => {
  for (const wrapper of ["timeout 60", "timeout --signal=KILL 5m", "nice -n 5"]) {
    const script = `${wrapper} pm-changelog --release-version-from-package --date-fallback 2026-11-16`;
    assertReleaseHeadingDate([script], "2026-11-16");
    assert.throws(() => assertReleaseHeadingDate([script], "2026-11-17"), /2026-11-16.*2026-11-17.*retire-unpublished/);
  }
  assert.throws(() => assertReleaseHeadingDate(["custom-wrapper pm-changelog --date-from-version"], "2026-11-17"),
    /unrecognized wrapper/i);
});

test("continuation refuses an unresolved changelog option even when the apparent pin matches", () => {
  const script = 'pm-changelog --release-version-from-package --date-fallback$(printf x) 2026-11-16';
  assert.throws(() => assertReleaseHeadingDate([script], "2026-11-16"), /unsupported_construct:.*printf/);
  assert.throws(() => assertReleaseHeadingDate([script.replace("printf", "echo")], "2026-11-16"), /unresolved option word/i);
});

test("continuation accepts quoted values on fixed non-date options", () => {
  const script = 'pm-changelog --date-fallback 2026-11-16 --item-url-base="$ITEM_URL_BASE"';
  assertReleaseHeadingDate([script], "2026-11-16");
  assert.throws(() => assertReleaseHeadingDate([script], "2026-11-17"), /2026-11-16.*2026-11-17.*retire-unpublished/);
});
