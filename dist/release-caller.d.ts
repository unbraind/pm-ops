/** Resolve canonical release tags, or only one exact tag, including annotated tag peeling. */
export declare function fetchCanonicalReleaseTags(run?: (args: string[]) => string, tag?: string): Record<string, string>;
/** Explicit provenance outcome; unavailable fresh evidence never counts as approval. */
export interface ReleaseCallerResult {
    /** Whether canonical provenance was verified, refused, or deferred offline. */
    status: "verified" | "refused" | "unverified-offline";
    /** Structural or provenance diagnostics, including an explicit offline deferral. */
    errors: string[];
    /** Accepted legacy-shape observations, each naming an unavailable continuation capability. */
    notes?: string[];
}
/** Whether PM_OPS_OFFLINE disables every networked canonical tag lookup.
 *
 * Every path that resolves canonical release tags offline shares this check, so the
 * documented offline mode behaves identically in policy runs, attestation audits and the CLI.
 */
export declare function isPmOpsOffline(): boolean;
/** Returns why a lookup failed, in parentheses: the last line the program wrote, or the message of the error. */
export declare function failureReason(error: unknown): string;
/** Default resolver: never contacts the canonical API while PM_OPS_OFFLINE is set. */
export declare function defaultCanonicalTagResolver(tag?: string): Readonly<Record<string, string>>;
/** Read the callee a canonical release commit deploys, or null when it deploys none. */
export type ReleaseCalleeReader = (sha: string) => string | null;
/**
 * Verify a SHA-pinned caller with no embedded jobs, private steps, or inherited secrets.
 *
 * Beyond the tag resolver, a caller with a preloaded Git store can supply the callee
 * workflow. It is consulted only after the exact tag/SHA check and only for a commit
 * outside the bundled snapshot; its missing or invalid result refuses the inspection.
 */
export declare function inspectReleaseCaller(source: string, resolveTags?: ((tag: string) => Readonly<Record<string, string>>), readCallee?: ReleaseCalleeReader): ReleaseCallerResult;
/** Compatibility diagnostics; use inspectReleaseCaller to distinguish offline deferral from refusal. */
export declare function checkReleaseCaller(source: string, releaseTags?: Readonly<Record<string, string>>): string[];
//# sourceMappingURL=release-caller.d.ts.map