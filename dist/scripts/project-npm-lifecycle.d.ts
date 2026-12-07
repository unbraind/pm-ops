import { type NpmLifecycle, type NpmLifecyclePolicy } from "../release-changelog-options.ts";
/** Decode a scalar written by the npm probe or verified release receipt. */
export declare function parseNpmLifecycle(value: string | undefined): NpmLifecycle;
/** Retain the config that nested npm commands reload after clearing the exported setting. */
export declare function projectNpmLifecyclePolicy(cwd: string, env?: NodeJS.ProcessEnv): Extract<NpmLifecyclePolicy, object>;
/** Bind the effective policy without recording raw npm environment values in a receipt. */
export declare function npmLifecycleEvidence(policy: Extract<NpmLifecyclePolicy, object>): string;
/** Re-establish the complete decision evidence against the verified project. */
export declare function verifiedNpmLifecyclePolicy(cwd: string, evidence: string): Extract<NpmLifecyclePolicy, object>;
/** Prove that a hook requiring pipefail uses a shell available to both release jobs. */
export declare function assertProjectNpmScriptShell(cwd: string, scripts: ReadonlyMap<string, string>, hooks: readonly string[], lifecycle: NpmLifecyclePolicy): void;
/** Model clearing npm's canonical key before a nested invocation reloads configuration. */
export declare function npmLifecycleFallbackEnvironment(env: NodeJS.ProcessEnv, platform?: NodeJS.Platform): NodeJS.ProcessEnv;
//# sourceMappingURL=project-npm-lifecycle.d.ts.map