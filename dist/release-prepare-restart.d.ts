/** Bounded admission of fresh preparation; a verified artifact is never retargeted. */
export interface PrepareRestartInput {
    /** The trigger or prepared base rejected by the workflow's unchanged lease check. */
    baseSha: string;
    /** Freshly read main, used only to decide whether another preparation is needed. */
    mainSha: string;
    /** Preparation used a UTC heading day that has elapsed even if main is unchanged. */
    headingDayChanged?: boolean;
    /** Bot dispatches already created today for this caller workflow. */
    botDispatchCount: number;
    /** Live publication dates in the configured timezone enforce the daily cap. */
    publishedToday: boolean;
    /** Recovery schedules never admit fresh preparation. */
    reconcileOnly: boolean;
    /** Explicit retirement remains a separate operator transition. */
    retireUnpublished: boolean;
    /** Reconciliation found an open unmerged candidate whose prepared base is no longer live main. */
    staleCandidate?: boolean;
}
/** Permit at most two bot-dispatched preparations per caller and release day. */
export declare function decidePrepareRestart(input: PrepareRestartInput): "restart" | "fail" | "stop";
//# sourceMappingURL=release-prepare-restart.d.ts.map