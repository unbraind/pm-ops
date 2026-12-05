/** Reusable deterministic release identities, independent of transports. */
import type { ReleaseCandidate, ContinuationEvidence } from "../release-continuation.ts";

/** One immutable artifact identity from the trusted preparation run. */
export function candidateFixture(): ReleaseCandidate {
  return { schema: 1, repository: "example/package", defaultBranch: "main", baseSha: "a".repeat(40), headSha: "b".repeat(40), tree: "c".repeat(40),
    version: "2026.11.6", tag: "v2026.11.06", packageName: "fixture-package", packageSha256: "d".repeat(64), packageIntegrity: `sha512-${Buffer.alloc(64).toString("base64")}`,
    notesSha256: "e".repeat(64), cliVersion: "2026.11.2", opsVersion: "2026.11.5", toolsSha: "f".repeat(40), runId: 10, runAttempt: 1, workflow: ".github/workflows/release.yml", configDigest: "f".repeat(64), npmPublish: true };
}

/** Complete fresh evidence for the protected squash-merged candidate. */
export function evidenceFixture(): ContinuationEvidence {
  const c = candidateFixture(), merged = "1".repeat(40);
  return { repository: c.repository, defaultBranch: "main", mainSha: merged, triggerSha: merged, workflow: c.workflow, configDigest: c.configDigest,
    pr: { number: 42, author: "github-actions[bot]", repository: c.repository, headRepository: c.repository, base: "main", branch: "release/2026.11.06", head: c.headSha, state: "closed", merged: true, mergedSha: merged },
    run: { repository: c.repository, branch: "main", sha: c.baseSha, workflow: c.workflow, event: "schedule", conclusion: "success", attempt: 1 },
    artifactAvailable: true, mergedTree: c.tree, mergedParents: [c.baseSha], requiredChecks: ["SUCCESS", "SUCCESS"], reviewDecision: "APPROVED", version: c.version,
    tagSha: null, releaseSha: null, registry: "absent", attempted: false, publishedToday: false };
}
/** Public metadata from pm-ops#358 and the repositories' commit, PR and run records. */
export const orphanedBranchReplays = [
  {
    repository: "unbraind/pm-reduce", version: "2026.11.24", head: "29788524a1a9a88d445ada699b52355dc5bf3616",
    parent: "1620259f27e54022cda15a72e998fb4275712741", committedAt: "2026-11-25T16:09:11Z",
    preparationRun: 45650204716, preparedAt: "2026-11-25T16:09:12Z",
    main: "210b617cd73152528470bc4a94056582d3788e5c", retiredAt: "2026-12-02T09:35:59Z", retirementRun: 46852614885,
    toolsSha: "6fa60e56331d0fd831421f2221d46d038d4a2360",
    prs: [{ number: 30, head: "0c8591698b37b59dd9c31d789cc68b7718b6f2a5", retiredAt: "2026-11-24T19:04:55Z" }],
  },
  {
    repository: "unbraind/pm-linear", version: "2026.11.27", head: "75d805d7766b055deed75865f7eb42a70c4e1df8",
    parent: "794cf409cbc846d982f1b7d8b582ef4d235547a0", committedAt: "2026-11-29T13:09:59Z",
    preparationRun: 46260318648, preparedAt: "2026-11-29T13:10:01Z",
    main: "b6fed495f47818814f22b9e0a73e135662b23d2b", retiredAt: "2026-12-02T09:35:56Z", retirementRun: 46852605232,
    toolsSha: "c46a2419c63af3b348e6b559b0733ab0d9942cc7",
    prs: [
      { number: 245, head: "4da2f522a32795d564917c24d7379af3c4e27148", retiredAt: "2026-11-27T19:38:38Z" },
      { number: 247, head: "411f86772f171279f121e97c85272201a6545f16", retiredAt: "2026-11-28T19:07:14Z" },
    ],
  },
] as const;
