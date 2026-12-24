import { type ShellCommand, type ShellToken, type ShellTokenSpan } from "./shell-scan.ts";
import { ReleaseShellSubsetError, type ReleaseShellScope } from "./release-shell-constructs.ts";
/** Return the producing command upstream of a supported output filter. */
export declare function releaseOutputProducer(command: ShellCommand): ShellCommand;
/** Return the separator for an AND-list, fallback, or pipeline stage. */
export declare function followingReleaseOperator(command: ShellCommand): "and" | "or" | "pipe" | undefined;
/** One compound pipeline process and the shell process containing it. */
export interface ReleasePipelineStage {
    first: ShellCommand;
    last: ShellCommand;
    input: boolean;
    output: boolean;
    parent?: ReleasePipelineStage;
}
/** Identify the compound pipeline process that owns these shell words. */
export declare function releasePipelineStage(words: ShellCommand): ReleasePipelineStage | undefined;
/** Inherit state from the nearest enclosing pipeline process with its own value. */
export declare function releasePipelineValue<T>(states: ReadonlyMap<ReleasePipelineStage | undefined, T>, stage?: ReleasePipelineStage): T | undefined;
/** Trace stdout redirects back through pipeline stages and enclosing shell lists. */
export declare function releaseCommandsWithHiddenStdout(commands: readonly ShellCommand[], unconditional?: ReadonlySet<ShellCommand>): ReadonlySet<ShellCommand>;
/** Whether shell edits in this command are local to a pipeline stage or subshell. */
export declare function isIsolatedReleaseCommand(words: ShellCommand): boolean;
/** Whether the command's edits are local even within its surrounding compound stage. */
export declare function isReleaseCommandStateLocal(words: ShellCommand): boolean;
/** Whether the command belongs to the condition list of a while or until loop. */
export declare function isReleaseLoopCondition(words: ShellCommand): boolean;
/** Whether these words supply loop values without invoking a command. */
export declare function isReleaseIterationHeader(words: ShellCommand): boolean;
/** Find the outermost loop that can execute this command again. */
export declare function releaseLoopScope(words: ShellCommand): ShellToken | undefined;
/** Whether the shell joined source lines inside a descriptor redirection. */
export declare function isContinuedDescriptor(word: ShellToken): boolean;
/** Return the first unsupported construct in the command. */
export declare function hookSyntaxProblem(words: ShellCommand): string | undefined;
/** Literal or indirect generator references, including opaque shell input. */
export declare function mentionsGenerator(word: ShellToken): boolean;
/** Return the variable expanded by this word that is inherited from a script runner. */
export declare function inheritedVariable(word: ShellToken, bindings: ReadonlySet<string>): string | undefined;
/** A fixed option name with a quoted, single-word dynamic value. */
export declare function literalOptionName(word: ShellToken): string | undefined;
/** One actionable diagnostic across verification, preparation and continuation. */
export declare function refuseHook(construct: string): never;
/** Describe a context the release manifest cannot represent. */
export declare function describeReleaseContextChange(construct: string): string;
/** Whether the hook can load external ripgrep options from its text or environment. */
export declare function releaseHookUsesRipgrepConfig(words: ShellCommand): boolean;
/** Split on unquoted shell list operators without executing or guessing dynamic payloads. */
export declare function parseReleaseHook(source: string, scope?: ReleaseShellScope, inheritedRipgrepConfig?: boolean, configDepth?: number): {
    commands: ShellCommand[];
    spans: WeakMap<ShellToken, ShellTokenSpan>;
    heredocBodies: Map<ShellCommand, ShellToken>;
    ripgrepConfig: boolean;
};
/** Locate executable source and argv for the additive check, independently of legacy mode refusals. */
export declare function releaseEvaluatorLaunch(words: ShellCommand): {
    program: ShellToken;
    source?: {
        body: string;
        words: ShellCommand;
    };
    argv: ShellCommand;
} | undefined;
/** Walk executable commands in literal evaluator bodies without interpreting quoted data elsewhere. */
export declare function literalEvaluatorCommands(words: ShellCommand, depth?: number): Generator<ShellCommand>;
/** Publish workflows also have a binding-aware attestation reader for effective argv. */
type ReleaseShellAudit = ReleaseShellScope | "publish" | "manifest";
/** Argument words appended at the script runner's one lexical recipient. */
interface ReleaseForwardedWords {
    /** Command in the original shell body that receives the arguments. */
    recipient: ShellCommand;
    /** Words parsed in the caller, including their quote and expansion facts. */
    args: readonly ShellToken[];
}
/** Read the actual status command name through its wrappers. */
export declare function rendererStatusName(words: ShellCommand): string | undefined;
/** A refusal retains the actual source words and their typed diagnostic. */
type ReleaseShellInspection = {
    words: ShellCommand;
    problem: string;
    refusal: ReleaseShellSubsetError;
};
/** The one decision point for the supported release-shell subset. */
export declare function inspectReleaseHookSubset(parsed: ReturnType<typeof parseReleaseHook>, source: string, hook: string, audit: ReleaseShellAudit, relevant?: (words: ShellCommand) => boolean, forward?: ReleaseForwardedWords): ReleaseShellInspection | undefined;
/** Commands on the unconditional path through the list, excluding branches and loop bodies. */
export declare function unconditionalReleaseCommands(commands: readonly ShellCommand[]): ReadonlySet<ShellCommand>;
export {};
//# sourceMappingURL=release-hook-grammar.d.ts.map