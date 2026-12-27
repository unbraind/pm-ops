/** Independent requirements of a deployed daily-release workflow. */
export interface WorkflowCapabilities {
    /** The callee reads the caller's dispatch SHA. */
    tagDispatch: boolean;
    /** A callee job needs checks: read on its execution path. */
    checksRead: boolean;
    /** A callee job runs the native continuation runtime. */
    nativeNode: boolean;
}
/**
 * Read a public GitHub API path with curl, for machines where gh is missing or not signed in.
 *
 * Failures that usually pass, such as a timeout, a lost connection or HTTP 503, are tried twice more.
 *
 * @throws When the path leads to another host, because the request carries the token.
 */
export declare function readGitHubApi(path: string): string;
/** Read the reusable workflow file a canonical release commit actually deploys. */
export declare function readCanonicalWorkflow(sha: string): string | null;
/** Identify the deployed behavior, ignoring YAML comments and unrelated text. */
export declare function workflowCapabilities(source: string): WorkflowCapabilities;
/**
 * Snapshot each distinct release SHA, retaining missing callees as explicit negative evidence.
 *
 * @param tags - Release tags and their commits.
 * @param readWorkflow - Reads the workflow of a commit.
 * @param known - Results for commits read before, which cannot change. Leave it out after a change to {@link workflowCapabilities}.
 */
export declare function deriveWorkflowCapabilities(tags: Readonly<Record<string, string>>, readWorkflow?: typeof readCanonicalWorkflow, known?: Readonly<Partial<Record<string, WorkflowCapabilities | null>>>): Record<string, WorkflowCapabilities | null>;
//# sourceMappingURL=canonical-workflow.d.ts.map