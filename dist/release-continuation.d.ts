export { assertReleaseHeadingDate } from "./release-changelog-options.ts";
/** Enumerate common and supplied spellings, with the canonical unpadded v-tag first. */
export declare function releaseTagSpellings(coordinate: string): string[];
/** Match observed release tags without imposing a maximum suffix padding width. */
export declare function sameReleaseTagCoordinate(coordinate: string, observed: string): boolean;
/** Immutable candidate prepared by a trusted default-branch workflow. */
export interface ReleaseCandidate {
    schema: 1;
    repository: string;
    defaultBranch: string;
    baseSha: string;
    headSha: string;
    tree: string;
    version: string;
    tag: string;
    packageName: string;
    packageSha256: string;
    packageIntegrity: string;
    notesSha256: string;
    cliVersion: string;
    opsVersion: string;
    /** Exact trusted tool commit; absent only on legacy receipts. */
    toolsSha?: string;
    /** Effective npm lifecycle execution used to verify the prepared hooks. */
    npmLifecycle?: boolean | "unknown";
    /** Fallback lifecycle execution prepared for nested npm calls. */
    npmLifecycleConfigured?: boolean | "unknown";
    /** Digest of the full resolved npm lifecycle evidence, including aliases. */
    npmLifecycleEvidence?: string;
    /** UTC squash day used to prepare npm hooks and changelog, including version-derived headings. */
    headingDay?: string;
    runId: number;
    runAttempt: number;
    workflow: string;
    configDigest: string;
    npmPublish: boolean;
}
/** Authoritative current PR identity; a list/search result alone never authorizes mutation. */
export interface ContinuationPr {
    number: number;
    author: string;
    repository: string;
    headRepository: string;
    base: string;
    branch: string;
    head: string;
    state: string;
    merged: boolean;
    mergedSha: string | null;
}
/** Live metadata proof for planning; downloaded bytes are verified separately by verifyReleaseHandoff. */
export interface ContinuationEvidence {
    repository: string;
    defaultBranch: string;
    mainSha: string;
    triggerSha: string;
    /** A fresh comparison of the exact merge and main object IDs proves continued reachability. */
    mergeIsAncestorOfMain?: boolean;
    workflow: string;
    configDigest: string;
    pr: ContinuationPr;
    /** Source run identity and successful prepare-job conclusion from its exact attempt. */
    run: {
        repository: string;
        branch: string;
        sha: string;
        workflow: string;
        event: string;
        conclusion: string;
        attempt: number;
    };
    artifactAvailable: boolean;
    mergedTree: string;
    mergedParents: string[];
    requiredChecks: string[];
    reviewDecision: string;
    version: string;
    tagSha: string | null;
    releaseSha: string | null;
    registry: "absent" | "verified" | "unverified";
    /** Registry publication predates the trusted preparation run, so this candidate cannot own it. */
    registryPredatesPreparation?: boolean;
    attempted: boolean;
    /** Millisecond timestamps for the latest bound npm attempt and the start of the live registry read. */
    retirementTiming?: {
        lastAttemptAt: number;
        registryCheckedAt: number;
    };
    publishedToday: boolean;
    /** Explicit operator-only recovery; never grants publication permission. */
    retireUnpublished?: boolean;
}
/** Hash exact bytes for the artifact, notes, candidate and caller-configuration bindings. */
export declare function releaseDigest(value: string | Uint8Array): string;
/** Bind the caller configuration without depending on input key order. */
export declare function releaseConfigDigest(inputs: Record<string, unknown>): string;
/** Read an explicit Cargo package version without crossing into a dependency or workspace table. */
export declare function cargoPackageVersion(text: string): string;
/** Prove ownership before refreshing or closing a PR; use the same predicate on both paths. */
export declare function ownsContinuationPr(pr: ContinuationPr, repository: string, base: string): boolean;
/** Refuse malformed durable input before it reaches paths, shell arguments or remote effects. */
export declare function validateReleaseCandidate(candidate: ReleaseCandidate): void;
/** Bind downloaded handoff bytes before any publication, recovery, hook or completion effect. */
export declare function verifyReleaseHandoff(candidate: ReleaseCandidate, manifest: string, notes: Uint8Array, packageBytes: Uint8Array): void;
/** Evidence for explicit retirement, where any visible npm version blocks cancellation. */
export type RetirementEvidence = Pick<ContinuationEvidence, "repository" | "defaultBranch" | "workflow" | "pr" | "attempted" | "tagSha" | "releaseSha" | "retireUnpublished" | "retirementTiming"> & {
    registry: ContinuationEvidence["registry"] | "present";
    receiptState?: "active" | "retired";
    /** Fresh evidence for a direct tag ref, independent of the current workflow blobs. */
    orphanTag?: {
        sha: string;
        settled: boolean;
        unreferenced: boolean;
        unreadablePr?: number;
    };
    /** Exact merge SHA from the authenticated candidate's pre-delete record. */
    pendingTagRemoval?: string;
    /** Recorded post-delete observation that this plan's exact tag was confirmed absent. */
    confirmedTagAbsence?: string;
};
/** Match the ten-minute npm visibility window in the daily publish workflow. */
export declare const publicationSettleMs: number;
/** The same planning result governs first-time retirement, an interrupted close and a restored-tag abort. */
export type RetirementDecision = {
    kind: "retire";
    removeTag?: {
        tag: string;
        sha: string;
    };
    recoveredTag?: {
        tag: string;
        sha: string;
    };
} | {
    kind: "abort-removal";
} | {
    kind: "resume-close" | "no-op";
} | {
    kind: "refuse";
    reason: string;
};
/** Read the first matching row. An already-closed retired PR needs no publication check or write. */
export declare function decideUnpublishedRetirement(c: ReleaseCandidate, e: RetirementEvidence): RetirementDecision;
/** Verdict on a caller's dispatch declarations, including accepted legacy shapes. */
export interface PublicationDispatchAudit {
    /** Refusals for declarations no released callee runs or that weaken a publication guard. */
    errors: string[];
    /** Accepted legacy-shape observations, each naming an unavailable continuation capability. */
    notes: string[];
}
/**
 * Audit the dispatch declarations and receipt-bound inputs one caller hands to its callee.
 *
 * The strict mode is the exact-ref handoff contract: the caller is about to receive a
 * bot tag dispatch carrying only publication-commit, so both legacy shapes are refused
 * before any tag is created. The static caller contract instead accepts exactly what the
 * pinned callee still runs and records the unavailable capability as a note: a missing
 * publication-commit input means moved-main continuation cannot reach this caller, and a
 * main-only release-enabled guard is strictly narrower than the main-or-release-tag guard,
 * so a continuation tag dispatch fails the caller approval step instead of publishing.
 * Every other shape is refused identically in both modes.
 *
 * @param trigger The caller's raw workflow_dispatch node.
 * @param withBlock The caller's reusable workflow `with` mapping.
 * @param strict Whether the caller must accept an automated tag dispatch now.
 * @param tagDispatch Whether the callee supports tag dispatch and needs a compatible configuration.
 * @returns Refusals and accepted legacy-shape capability notes.
 */
export declare function auditPublicationDispatch(trigger: unknown, withBlock: unknown, strict: boolean, tagDispatch?: boolean): PublicationDispatchAudit;
/**
 * Validate the entire caller contract for a tag dispatch that sends only publication-commit.
 * The approval operands have the same meaning on main and the release tag. The mode forms
 * evaluate false on the tag because it is a dispatch and the retirement input defaults to false.
 */
export declare function publicationDispatchErrors(trigger: unknown, withBlock: unknown): string[];
/** Plan from authoritative metadata; verifyReleaseHandoff binds bytes before executing the plan. */
export declare function decideReleaseContinuation(c: ReleaseCandidate, e: ContinuationEvidence): "pending" | "refresh" | "publish" | "recover" | "complete" | "stranded" | "retire" | "occupied" | "resume";
//# sourceMappingURL=release-continuation.d.ts.map