/** Shared shell classifications for release hooks and executable workflow bodies. */
/** The environments in which release shell source is inspected. */
export type ReleaseShellScope = "hook" | "workflow";
/** Shell features whose support depends on their execution context. */
type ReleaseConstruct = "case arms" | "shell negation" | "pipefail" | "container job";
/** Identify a construct outside the grammar in its current execution context. */
export declare function unsupportedReleaseConstruct(construct: ReleaseConstruct, scope: ReleaseShellScope, shell?: string): boolean;
/** Stable diagnostic code for package hook grammar refusals. */
export declare const UNSUPPORTED_RELEASE_HOOK = "release_hook_unsupported_construct";
/** Report a grammar refusal with owning hook and migration advice. */
export declare function describeUnsupportedReleaseHook(construct: string, hook: string): string;
/** A shell prefix requires an unquoted identifier. The env utility accepts any nonempty name. */
export declare function isShellAssignment(word: {
    value: string;
    startsQuoted?: boolean;
}, utility?: boolean): boolean;
/** Whether a backslash introduces an escape inside double quotes. */
export declare function isDoubleQuotedShellEscape(next: string): boolean;
/** The current position within each nested shell case. */
export type ShellCaseState = "subject" | "in" | "pattern" | "pattern-data" | "body";
/** A case can read its next pattern or the remaining words in a started pattern. */
export declare function inShellCasePattern(state: ShellCaseState | undefined): boolean;
/** Classify case words before a scanner treats them as executable argv. */
export declare function readShellCaseWord(stack: ShellCaseState[], value: string, literal: boolean, commandStart: boolean): "open" | "header" | "pattern" | "close" | undefined;
/** Recognize a standalone brace reserved word at a command boundary. */
export declare function isReleaseGroupBrace(brace: string, words: readonly object[]): boolean;
/** Recognize a compound-command boundary from literal shell prefixes. */
export declare function isReleaseCompoundStart(words: readonly object[]): boolean;
/** Preserve lexical spelling before quote removal, including words inside an evaluator. */
export declare function recordReleaseShellWord(word: object, raw: string): void;
/** Read the lexical spelling, even when a reconstructed evaluator word has no outer source span. */
export declare function releaseShellWordSource(word: object): string | undefined;
/** Classify lexical command prefixes without tracking their execution scopes. */
export declare function releaseCommandConstructs<Command extends ReadonlyArray<{
    releaseKeyword?: boolean;
}>>(commands: readonly Command[], scope: ReleaseShellScope): Map<Command, string>;
/** Count the physical source characters occupied by a case arm terminator. */
export declare function shellCaseTerminator(text: string, index: number): number;
/** Read one logical shell line and retain its physical end for edits. */
export declare function readShellLogicalLine(text: string, start: number, joins: (line: string) => boolean): {
    value: string;
    end: number;
    lines: number;
};
/** An odd final backslash escapes the newline after the literal pairs. */
export declare function hasShellContinuation(line: string): boolean;
/** Check a long launch switch against the explicit evaluator shell. */
export declare function unsupportedEvaluatorLaunchOption(flag: string, evaluatorShell: string): string | undefined;
/** Unsupported modes change parsing, builtin lookup, or pipeline isolation. */
export declare function unsupportedReleaseShellMode([program, ...args]: readonly {
    value: string;
    unresolved?: boolean;
}[], evaluatorShell?: string): string | undefined;
/** One contract for the lexer, the generated reference and cross-audit tests. */
export declare const RELEASE_SHELL_SUBSET: {
    readonly command: {
        readonly syntax: "Simple commands, leading scalar assignments and literal command names";
        readonly policy: "Supported. Context-changing builtins and dynamic command selection require a committed script.";
    };
    readonly list: {
        readonly syntax: "&&, ||, ; and logical newlines";
        readonly policy: "Supported. An executable backslash-newline joins the commands' physical lines.";
    };
    readonly pipeline: {
        readonly syntax: "Ordinary pipeline stages and modeled output filters";
        readonly policy: "Supported. Pipeline ends are distinct from inherited streams. A stage redirecting stdin cuts off incoming notes output. Redirected compound stages are refused.";
    };
    readonly redirect: {
        readonly syntax: "Simple file and descriptor redirects";
        readonly policy: "Supported with a classified destination. An unresolved file destination or a copy from a closed or unproved descriptor prevents notes output proof even if a later redirect restores stdout. Duplications follow earlier redirects. A move onto itself preserves the stream. An unresolved redirect-only command and persistent exec inside a redirected group are refused.";
    };
    readonly word: {
        readonly syntax: "Literal, escaped, single-quoted and double-quoted words";
        readonly policy: "Supported. Quoted braces and expansion text in single quotes are data.";
    };
    readonly scalar: {
        readonly syntax: "Plain variables and scalar parameter expansions";
        readonly policy: "Supported as data in operands with a provable boundary. Release selectors and control options stay literal.";
    };
    readonly invocation: {
        readonly syntax: "Direct generator or modeled Node, npm, pnpm and Bun invocation";
        readonly policy: "Supported with literal executable and script selection and the modeled argument separators. Diagnostics for forwarded commands identify the source of the command token.";
    };
    readonly control: {
        readonly syntax: "Modeled conditionals, loop lists and unredirected compound pipeline stages";
        readonly policy: "Supported where the release reader can establish control flow. The initial if condition runs before branch selection. Exit, return and exec with a command can stop later commands in the same shell, even when the exec operand is a wrapper with no child. Commandless exec changes descriptors for subsequent commands in the same shell. A notes renderer that may be skipped is not proof of output.";
    };
    readonly conditional: {
        readonly syntax: "Bash [[ expression ]] tests, including the =~ regex operand";
        readonly policy: "Supported. Conditional operands do not undergo brace expansion, globbing, or word splitting. Internal operators are not shell command boundaries. Grouping parentheses may touch neighboring words without splitting regex or glob patterns.";
    };
    readonly evaluator: {
        readonly syntax: "Literal eval or shell -c bodies";
        readonly policy: "Checked recursively using the executing shell. Eval inherits its enclosing shell. A participating eval body cannot replace the audited shell with exec or change its persistent descriptors. Unresolved or unsupported evaluator arguments are refused.";
    };
    readonly braceExpansion: {
        readonly syntax: "Unquoted brace expansion, including nested groups or empty alternatives";
        readonly policy: "Refused. Quote brace text when it is data.";
    };
    readonly arrayExpansion: {
        readonly syntax: "Shell arrays and array parameter expansions, including quoted operands";
        readonly policy: "Refused in changelog and notes hooks. The publish workflow audit can accept arrays only when its separate argument reader proves the effective flags.";
    };
    readonly groupedPipelineRedirect: {
        readonly syntax: "Redirects in or on a compound pipeline stage";
        readonly policy: "Literal commandless exec redirects can persist inside their stage. Other grouped redirects require a committed script.";
    };
    readonly shellMode: {
        readonly syntax: "Shell modes and builtin changes";
        readonly policy: "Unmodeled changes are refused. Bash-only launch flags and named options such as pipefail require an explicit Bash evaluator. Top-level npm hook options still use the npm shell probe.";
    };
    readonly opaque: {
        readonly syntax: "Background execution, malformed tokens, process substitution and other opaque syntax";
        readonly policy: "Refused in hook rewriting when the shell reader cannot classify their effect. Workflow publication also uses its binding-aware verifier for Bash syntax it already models.";
    };
};
/** Stable category for a release-shell decision. */
export type ReleaseShellClass = keyof typeof RELEASE_SHELL_SUBSET;
/** Typed refusal preserving the originating hook and character offset. */
export declare class ReleaseShellSubsetError extends Error {
    /** Stable diagnostic type shared by auditing and preparation. */
    readonly code = "release_hook_unsupported_construct";
    /** Subset entry owning the refusal. */
    readonly kind: ReleaseShellClass;
    /** Human-readable syntax or shell mode that led the audit to refuse the hook. */
    readonly construct: string;
    /** Script name or workflow source location. */
    readonly hook: string;
    /** Zero-based source offset in the owning shell body. */
    readonly offset: number;
    constructor(kind: ReleaseShellClass, construct: string, hook: string, offset: number);
}
/** Render the checked-in shell reference from the same contract used by tests. */
export declare function renderReleaseShellSubset(): string;
export {};
//# sourceMappingURL=release-shell-constructs.d.ts.map