import { type ShellCommand, type ShellToken, type ShellTokenSpan } from "./shell-scan.ts";
import { ReleaseShellSubsetError, type ReleaseShellScope } from "./release-shell-constructs.ts";
/** Return the producing command upstream of a supported output filter. */
export declare function releaseOutputProducer(command: ShellCommand): ShellCommand;
/** Return the separator for an AND-list, fallback, or pipeline stage. */
export declare function followingReleaseOperator(command: ShellCommand): "and" | "or" | "pipe" | undefined;
/** Trace stdout redirects back through pipeline stages and enclosing shell lists. */
export declare function releaseCommandsWithHiddenStdout(commands: readonly ShellCommand[], unconditional?: ReadonlySet<ShellCommand>): ReadonlySet<ShellCommand>;
/** Whether shell edits in this command are local to a pipeline stage or subshell. */
export declare function isIsolatedReleaseCommand(words: ShellCommand): boolean;
/** Whether the command belongs to the condition list of a while or until loop. */
export declare function isReleaseLoopCondition(words: ShellCommand): boolean;
/** Whether these words supply loop values without invoking a command. */
export declare function isReleaseIterationHeader(words: ShellCommand): boolean;
/** Exempt only headers whose body uses have been resolved. */
export declare function isProvedIterationHeader(words: ShellCommand): boolean;
/** Literal values a loop can pass to this word, including its literal affixes. */
export declare function releaseIterationValues(word: ShellToken): readonly string[];
/** A local loop variable and the enclosing bindings it can shadow. */
interface IterationBinding {
    /** Header to re-audit if any use cannot be resolved. */
    header: ShellToken;
    /** Variable assigned from the header. */
    name: string;
    /** Candidate values, including values inherited from another loop. */
    values: readonly string[];
    /** Bindings visible before this loop started. */
    outer: IterationBinding | undefined;
}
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
/** Ripgrep options with separate or attached data operands. */
export declare const RG_SEARCH_VALUES: Set<string>;
/** Git grep options with separate or attached data operands. */
export declare const GIT_GREP_VALUES: Set<string>;
/** Git global switches that do not execute a helper. */
export declare const GIT_SEARCH_GLOBAL_SWITCHES: Set<string>;
/** Whether the hook can load external ripgrep options from its text or environment. */
export declare function releaseHookUsesRipgrepConfig(words: ShellCommand): boolean;
/** Split on unquoted shell list operators without executing or guessing dynamic payloads. */
export declare function parseReleaseHook(source: string, scope?: ReleaseShellScope, inheritedRipgrepConfig?: boolean, configDepth?: number, inheritedIteration?: IterationBinding): {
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
/** The one decision point for the supported release-shell subset. */
export declare function inspectReleaseHookSubset(parsed: ReturnType<typeof parseReleaseHook>, source: string, hook: string, audit: ReleaseShellAudit, relevant?: (words: ShellCommand) => boolean, forward?: ReleaseForwardedWords, depth?: number, evaluatorShell?: string, sharesHookShell?: boolean): {
    words: ShellCommand;
    problem: string;
    refusal: ReleaseShellSubsetError;
} | undefined;
/** Commands on the unconditional path through the list, excluding branches and loop bodies. */
export declare function unconditionalReleaseCommands(commands: readonly ShellCommand[]): ReadonlySet<ShellCommand>;
export {};
//# sourceMappingURL=release-hook-grammar.d.ts.map