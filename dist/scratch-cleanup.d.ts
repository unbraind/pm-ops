/** Retry the full tree walk after late writes. Node 22 retries only the final rmdir. */
export declare function removeScratchTree(path: string): void;
/** Run synchronous cleanup on either outcome, preserving the original exception if both fail. */
export declare function withCleanup<T>(run: () => T, cleanup: () => void): T;
//# sourceMappingURL=scratch-cleanup.d.ts.map