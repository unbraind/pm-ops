/** Identity required for the already-verified candidate's published artifact. */
export interface ProvenanceIdentity {
    repository: string;
    workflow: string;
    ref: string;
    commit: string;
    integrity: string;
    /** Authenticated executing reusable workflow; omitted for a legacy direct caller. */
    signerWorkflow?: string;
}
/** Match digest and commit claims; callers must authenticate the bundle separately. */
export declare function verifyPublishedProvenance(bundle: unknown, commit: string, integrity: string): boolean;
/** Bind authenticated certificate source claims independently of attacker-controlled signed JSON. */
export declare function verifyCertificateSource(certificate: {
    oids?: {
        oid: {
            id: number[];
        } | undefined;
        value: Buffer;
    }[];
} | undefined, expected: ProvenanceIdentity): void;
/** Resolve only a local private or development Sigstore installation, with a clear missing-runtime diagnostic. */
export declare function sigstoreRuntimePath(root?: string): string;
/** Verify Fulcio identity, signature, transparency evidence and authenticated signing time. */
export declare function verifySigstoreBundle(bundle: unknown, identity: ProvenanceIdentity): Promise<void>;
/** Exact dispatch branch for signing the protected merge after the default branch advances. */
export declare function publicationBranch(commit: string): string;
/** Select the signed source ref only from the two legal identities for this exact commit. */
export declare function publicationIdentity(bundle: unknown, identity: ProvenanceIdentity): ProvenanceIdentity;
/** Resolve a reusable signer from the original publication run; decoded claims are only a read-only lookup hint. */
export declare function originalPublicationSigner(bundle: unknown, identity: ProvenanceIdentity, readRun: (path: string) => Promise<unknown>): Promise<string>;
/** Accept only cryptographically verified SLSA from the exact repository, workflow and ref. */
export declare function verifyRegistryProvenance(bundle: unknown, identity: ProvenanceIdentity, verify?: typeof verifySigstoreBundle): Promise<boolean>;
//# sourceMappingURL=release-provenance.d.ts.map