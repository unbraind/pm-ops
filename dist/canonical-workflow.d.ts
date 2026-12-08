/** Independent requirements of a deployed daily-release workflow. */
export interface WorkflowCapabilities {
    /** The callee reads the caller's dispatch SHA. */
    tagDispatch: boolean;
    /** A callee job needs checks: read on its execution path. */
    checksRead: boolean;
    /** A callee job runs the native continuation runtime. */
    nativeNode: boolean;
}
/** Read the reusable workflow file a canonical release commit actually deploys. */
export declare function readCanonicalWorkflow(sha: string): string | null;
/** Identify the deployed behavior, ignoring YAML comments and unrelated text. */
export declare function workflowCapabilities(source: string): WorkflowCapabilities;
/** Snapshot each distinct release SHA, retaining missing callees as explicit negative evidence. */
export declare function deriveWorkflowCapabilities(tags: Readonly<Record<string, string>>, readWorkflow?: typeof readCanonicalWorkflow): Record<string, WorkflowCapabilities | null>;
//# sourceMappingURL=canonical-workflow.d.ts.map