/**
 * Tokenises shell text into the commands it would actually run.
 *
 * A guard that decides "does any publish here omit `--provenance`" is only as
 * good as its idea of what a command is. The previous scan answered that
 * question with a regular expression: it blanked every quoted span so an
 * advisory `echo "npm publish"` could not read as an invocation, then split the
 * remainder on `&&`, `||`, `;` and a space-surrounded `|`.
 *
 * Both halves of that shortcut are wrong in the same direction -- they make the
 * gate report a pass it has not earned:
 *
 * - Blanking quoted spans deletes the argument being audited. `npm publish
 *   "--provenance"` runs with an attestation but scans as one without, and the
 *   reverse case is worse: `eval "npm publish"` and `bash -c 'npm publish'` are
 *   real unattested publishes that vanish entirely, leaving a conventional
 *   attested sibling elsewhere in the file to carry the audit to green.
 * - Splitting on three operators misses a backgrounding `&`, a pipe written
 *   without surrounding spaces (`true|npm publish`), and command substitution.
 *
 * So the text is tokenised the way a shell does it -- quotes resolved rather
 * than erased, operators recognised as operators, `$(...)`, backticks, `eval`
 * and `sh -c` payloads recursed into -- and each command records whether its
 * words were quoted. Nothing downstream has to guess.
 *
 * This is deliberately not a shell. It resolves only provably literal scalar
 * and array bindings, preserves unknown expansions, and removes redirections
 * when locating command words; it does not expand globs or arithmetic. It
 * exists to enumerate candidate command invocations for auditing, where
 * missing one is a security failure and inventing one is merely noise.
 *
 * @packageDocumentation
 */
import { type ReleaseShellClass, type ReleaseShellScope } from "./release-shell-constructs.ts";
/** One word of a command, after quote resolution. */
export interface ShellToken {
    /** The word's text with its quoting removed. */
    value: string;
    /** True when any part of the word came from inside quotes. */
    quoted: boolean;
    /**
     * True when the word contains expansion whose result cannot be proven.
     *
     * Auditors need this provenance after tokenisation: an empty command
     * substitution and a literal empty word have the same value but radically
     * different security meaning in command position.
     */
    unresolved?: boolean;
    /** True when unresolved expansion can produce multiple arguments despite some quoting. */
    multipleWords?: true;
    /** Literal reserved word in shell command position, as identified by the release lexer. */
    releaseKeyword?: true;
    /**
     * True when the word's FIRST character came from inside quotes.
     *
     * `quoted` alone cannot tell an assignment apart from a literal that merely
     * looks like one. `NPM_CONFIG_REGISTRY="https://example"` is a real
     * assignment whose value happens to be quoted, while `"FOO=bar"` is a single
     * quoted word that the shell does not treat as an assignment at all. Both set
     * `quoted`; only the second starts inside quotes.
     */
    startsQuoted: boolean;
}
/** One simple command: the words it would run, in order. */
export type ShellCommand = ShellToken[];
/** Recognize Bash combined output redirection across physical line continuations. */
export declare function isCombinedOutputRedirect(source: string, index: number): boolean;
/** Whether this operator continues a literal redirection after shell line joining. */
export declare function isRedirectionSuffix(source: string, start: number, end: number): boolean;
/** Record operators from the original source, where quoting and escapes are still visible. */
export declare function recordShellRedirection(token: ShellToken, source: string, start: number, end: number): void;
/** The literal shell operator and whether its destination is part of this word. */
export declare function shellRedirection(token: ShellToken): {
    operator: string;
    joined: boolean;
} | undefined;
/** A literal option name followed by an equals sign and a single-word expansion. */
export declare function fixedOptionName(token: ShellToken): string | undefined;
/** Whether this program's shell text is scanned recursively. */
export declare function isShellEvaluator(program: string): boolean;
/** Whether a conditional marker is a complete, unquoted shell word at this boundary. */
export declare function isShellConditionalToken(source: string, index: number, marker: "[[" | "]]"): boolean;
/** Update the current pattern depth, or return -1 for a conditional grouping delimiter. */
export declare function conditionalPatternDepth(depth: number, character: string, previous: string | undefined, regexOperand: boolean): number;
/** A lexical child region, before any parent binding is expanded. */
interface ShellChildRegion {
    /** First character of the opening delimiter. */
    start: number;
    /** First character after the closing delimiter, or end of truncated input. */
    end: number;
    /** Child source after the backtick escape layer is removed. */
    text: string;
    /** Arithmetic operands contain substitutions but are not shell commands. */
    arithmetic: boolean;
    /** Standalone subshells have no unresolved output word in their parent. */
    subshell?: true;
    /** This command substitution began inside a double-quoted word. */
    doubleQuoted?: boolean;
}
/**
 * Split shell text into the simple commands it contains.
 *
 * Command substitutions are scanned as well as the command containing them,
 * because `VERSION=$(npm publish)` runs a publish however unusual that is, and a
 * gate that only looked at the outer assignment would miss it.
 *
 * `eval`, `bash -c` and their siblings receive the same treatment one level
 * deeper: their string argument is re-tokenised, so a publish smuggled through
 * an interpreter is enumerated alongside a plain one. Recursion is bounded --
 * shell text that nests evaluators more than a handful of levels deep is not
 * something this repository writes, and an unbounded walk over hostile input is
 * a denial of service rather than a stronger audit.
 *
 * @param text - Shell text, typically one file or one manifest script body.
 * @param depth - Current evaluator recursion depth; callers pass nothing.
 * @returns Every simple command found, outermost first.
 */
export declare function tokenizeCommands(text: string, depth?: number): ShellCommand[];
/** Half-open source offsets for a shell word before quote removal. */
export interface ShellTokenSpan {
    /** The first source character of the word. */
    start: number;
    /** The first source character after the word. */
    end: number;
}
/**
 * Find commands and retain source offsets for words that can be edited in place.
 * Words reconstructed from evaluator arguments or decoded escapes may have no
 * direct source span. The commands are still returned for verification.
 * Opt in to pathname patterns when checking argv in a shell that may enable extglob.
 */
export declare function tokenizeCommandsWithSpans(text: string, depth?: number, pathnamePatterns?: boolean): {
    commands: ShellCommand[];
    spans: WeakMap<ShellToken, ShellTokenSpan>;
};
/** Expose the shell command beneath command and builtin prefixes. */
export declare function unwrapShellBuiltin(words: ShellCommand): ShellCommand | undefined;
/** Read literal shell builtins with their own arguments through shell-only wrappers. */
export declare function releaseShellBuiltin(words: ShellCommand): ShellCommand | undefined;
/** Classify exec before peeling the wrapper or interpreting the program it would run. */
export declare function releaseShellExec(words: ShellCommand): "replace" | "redirects" | undefined;
/** Recognize commands that can stop the current shell or script. */
export declare function releaseShellTerminator(words: ShellCommand): "exit" | "return" | "exec" | undefined;
/** Whether the shell performs redirects without invoking an executable. */
export declare function redirectOnly(words: ShellCommand): boolean;
/** Classify a shell command's parameter and brace expansions before option decisions. */
export declare function shellExpansionSplits(parameter: string, quoted: boolean): boolean;
/** Record brace expansion in one pass over the unquoted, unescaped word. */
export declare function recordBraceExpansion(word: ShellToken, unquoted: string): void;
/** Whether this token has an unquoted shell brace expansion. */
export declare function hasBraceExpansion(word: ShellToken): boolean;
/** Whether the shell may expand one option operand into several argv entries. */
export declare function shellWordMayExpandToMultiple(word: ShellToken): boolean;
/** Destination of a descriptor relative to the shell's original streams. */
type ShellStream = number | "file" | "unavailable" | "unknown" | "pipe-in" | "pipe-out";
/** Descriptor edits relative to the streams inherited by the shell. */
export type ShellDescriptors = ReadonlyMap<number, ShellStream>;
/** Read a descriptor, assuming only the three standard streams begin open. */
export declare function shellStream(descriptors: ShellDescriptors, fd: number): ShellStream;
/** Apply redirections left to right, or return no state if a redirect may fail. */
export declare function redirectShellDescriptors(words: ShellCommand, inherited: ShellDescriptors): ShellDescriptors | undefined;
/** Whether the command no longer writes to inherited stdout. */
export declare function redirectsShellStdout(words: ShellCommand): boolean;
/** Whether the command no longer reads from inherited stdin. */
export declare function redirectsShellStdin(words: ShellCommand): boolean;
/** Keep only descriptor facts that agree on both paths of a conditional exec. */
export declare function joinShellDescriptors(before: ShellDescriptors, after: ShellDescriptors): ShellDescriptors;
/** Read the shell mode from an executable command, including shell builtin wrappers. */
export declare function unsupportedShellSemantics(words: ShellCommand, evaluatorShell?: string): string | undefined;
/** Check for a literal pipefail operand at a set option boundary. */
export declare function releaseCommandUsesPipefail(words: ShellCommand): boolean;
/** Identify the first out-of-corpus form in a participating release body. */
export declare function releaseHookConstructProblem(commands: readonly ShellCommand[], text: string, spans: WeakMap<ShellToken, ShellTokenSpan>, hook: string, scope: ReleaseShellScope, relevant?: (words: ShellCommand) => boolean): {
    words: ShellCommand;
    construct: string;
    kind: ReleaseShellClass;
    problem: string;
} | undefined;
/**
 * Protect lexical child state from parent structural scans and expansion.
 *
 * The shared scanner supplies the exact substitution boundaries. Neutral
 * placeholders preserve outer unresolved words and line indexing. Callers
 * audit each returned child independently; inherited bindings are unproven.
 */
export declare function isolateShellChildren(source: string, depth?: number, arithmetic?: boolean): {
    parent: string;
    children: ShellChildRegion[];
};
/**
 * Drop redirections from argv. Match the operator first so only a bare
 * operator consumes a separate target, even when a joined target is numeric.
 *
 * @param command - One simple command's tokens.
 * @returns The command without its redirections.
 */
export declare function withoutRedirections(command: ShellCommand): ShellCommand;
/** The index of a command's program word and whether a spawning wrapper precedes it. */
interface PrefixScan {
    /** The index past the consumed prefix, or the command's length when there is none. */
    readonly index: number;
    /** How a spawning wrapper can change the eventual argv. */
    readonly input?: "append" | "substitute";
    /** Whether the remainder is lookup data, not candidate executable argv. */
    readonly lookup?: true;
}
/**
 * Check for shell expansions that can change argv before npm sees it.
 * The shared tokenizer leaves brace and pathname expansion to the caller.
 */
export declare function npmShellWordMaySplit(token: ShellToken, raw?: string): boolean;
/** Identify native npm programs and decoded Windows command launchers. */
export declare function npmLauncher(word: ShellToken): "npm" | "npx" | undefined;
/** Read npm through its real argv boundary, retaining shell-word metadata by index. */
export declare function npmShellInvocation(command: ShellCommand): {
    positional: import("./npm-argv.ts").NpmArgument[];
    options: import("./npm-argv.ts").NpmOption[];
    ambiguous: boolean;
    leadingAmbiguous: boolean;
    endOfOptions: boolean;
    yes?: boolean | null;
    packages: string[];
    verb: import("./npm-argv.ts").NpmArgument | undefined;
    name: string | undefined;
    canonical: string | undefined;
    child: import("./npm-argv.ts").NpmArgument[] | undefined;
    childUnresolved: boolean;
    call: import("./npm-argv.ts").NpmArgument | undefined;
    conflictingCall: boolean;
    program: "npm" | "npx";
} | undefined;
/**
 * Name the program a command runs, or nothing when it runs none.
 *
 * Leading `NAME=value` assignments and wrapper words are skipped, and a path is
 * reduced to its basename so `/usr/local/bin/npm publish` is recognised. The
 * distinction this exists to draw is command *position*: `echo npm publish`
 * prints three words and publishes nothing, while the previous scan searched
 * the whole line for the word `npm` and counted it as an invocation.
 *
 * @param command - One simple command's tokens.
 * @returns The program's basename, or undefined for an empty or assignment-only command.
 */
export declare function commandName(input: ShellCommand): string | undefined;
/**
 * Enumerate every reading of a command that could name a program.
 *
 * `commandName` answers "what does this command run" and answers it once. That
 * is right for reporting and wrong for auditing, because a wrapper's options
 * are not all known. The common ones are: {@link PREFIX_OPTIONS_WITH_OPERAND}
 * enumerates the value-taking options of each prefix, and the prefix walk
 * consumes those operands, so `sudo -u root npm publish` no longer offers a
 * reading starting at `root`. That precision is what stops an operand being
 * mistaken for the program.
 *
 * That map cannot be exhaustive, though, and each omission would be a publish
 * that disappears from the audit. So once a wrapper has been consumed, every
 * later word is ALSO offered as a possible program, with the words after it as
 * its arguments. An auditor asking "does any publish here lack an attestation"
 * then cannot miss one behind a wrapper option nobody has enumerated:
 * `sudo --zzz npm publish` is still found.
 *
 * The cost is noise, never a miss. For a gate whose failure mode is an
 * unattested release, a spurious finding an operator dismisses is the cheaper
 * error -- but only for options nobody knows about, which is why enumerating
 * the ones we do know is worth doing rather than relying on noise alone.
 *
 * A command with no wrapper yields exactly one reading, so ordinary commands
 * are unaffected.
 *
 * @param input - One simple command's tokens.
 * @returns Each candidate reading, the command's own first.
 */
export declare function commandCandidates(input: ShellCommand): ShellCommand[];
/** Keep wrapper state with each executable, including alternatives inside npm runners. */
export declare function commandReadings(input: ShellCommand): {
    argv: ShellCommand;
    input?: PrefixScan["input"];
}[];
/** Read the first executable command, retaining Bun's run subcommand so callers can resolve scripts. */
export declare function packageScriptCommand(input: ShellCommand): ShellCommand | undefined;
/** Options that can select a project other than the release hook's own manifest. */
export declare const RELEASE_PROJECT_OPTION: RegExp;
/** Environment names whose values can change npm or the generator's behavior. */
export declare const RELEASE_CONTEXT_VARIABLE: RegExp;
/** A context change discovered at a wrapper, runner, or shell boundary. */
export interface ReleaseContextChange {
    /** The option or command to name in the refusal. */
    construct: string;
    /** The command can select a manifest beyond the one available to the resolver. */
    directory?: boolean;
}
/** Locate a release command using only wrappers with explicit argv boundaries. */
export declare function releaseHookCommand(input: ShellCommand, context?: ReleaseContextChange[], assignments?: ShellToken[]): ShellCommand | undefined;
/**
 * List a command's arguments -- everything after its program name.
 *
 * @param command - One simple command's tokens.
 * @returns The argument tokens, in order.
 */
export declare function commandArguments(input: ShellCommand): ShellToken[];
/** A tracked file's path and contents. */
export interface SourceFile {
    /** Repository-relative path. */
    file: string;
    /** File contents. */
    text: string;
}
/**
 * Collapse shell and YAML line continuations so one logical command is one string.
 *
 * A backslash at end of line joins the next line; without this every multi-line
 * invocation looks like a set of fragments, none of which carries both the
 * version input and the date flag.
 *
 * @param text - Raw file contents.
 * @returns The same text with continuations joined.
 */
export declare function joinContinuations(text: string): string;
/** Fold executable continuations once and map logical token positions to physical source. */
export declare function logicalShellSource(source: string): {
    text: string;
    offsets?: number[];
};
/**
 * Strip the YAML block indentation from `run:` block scalars.
 *
 * GitHub Actions takes a `run:` block's text, removes the indentation YAML
 * gave it, and hands the result to bash — so the shell never sees the leading
 * whitespace the raw workflow file carries. The scanner reads the raw file,
 * and exactly one of its rules is whitespace-sensitive: a heredoc terminator
 * is recognised only at the start of the line the shell sees. A terminator
 * compared against a YAML-indented line therefore never matches, the heredoc
 * swallows the rest of the file, every later assignment is payload, and a
 * `$NPM publish` after the heredoc is omitted from the audit while an
 * attested sibling elsewhere satisfies the non-vacuity guard — the scan
 * reports clean over an unattested publish.
 *
 * Dedenting the block content restores the text bash actually receives. Every
 * other rule in the scanner already tolerates leading whitespace
 * (`STANDALONE_ASSIGNMENT` opens with `^[ \t]*`, control closers and function
 * openers are matched against trimmed syntax, a comment starts after any
 * separator or whitespace, and `bashArrays` uses a whitespace boundary), so
 * this function changes nothing else about what the scanner sees.
 *
 * Only `run:` blocks are dedented, because `run` is the key GitHub Actions
 * executes; a block scalar under any other key is data no shell runs, and
 * stripping its indentation would be rewriting prose. The block's indentation
 * is learned from its first non-blank line, as YAML itself learns it, a line
 * keeps any indentation beyond the block's own, and the block ends at the
 * first non-blank line indented less — which is where YAML ends it too. A
 * `run:`-shaped line inside another block's content is content, not a header,
 * because the scanner walks the file once, forward, consuming each block
 * before looking for the next.
 *
 * @param text - A workflow file's raw contents.
 * @returns The same text with each `run:` block's content dedented.
 */
export declare function dedentRunBlocks(text: string): string;
/** One supported array declaration with its lexical source extent. */
interface BashArrayDeclaration {
    /** Assigned array name. */
    name: string;
    /** Literal source operands with whitespace collapsed. */
    value: string;
    /** First character of the assigned name, excluding preceding whitespace. */
    start: number;
    /** First character following the closing parenthesis. */
    end: number;
}
/**
 * Enumerate literal declarations with original UTF-16 extents in source order.
 *
 * Candidates start at input start or after ECMAScript whitespace, with an ASCII
 * identifier immediately followed by `=(`. Bare inner parentheses are rejected;
 * quotes and backslash pairs preserve literal source, including substitutions
 * inside quotes. This helper does not filter enclosing comments or shell scopes.
 *
 * Backward tables record the exclusive closing offset (zero means failure) for
 * each suffix entered bare, single-quoted or double-quoted. Every transition
 * uses an already computed later suffix, so malformed candidates never rescan
 * quotes or remaining input. The forward name scan advances monotonically;
 * successful extents do not overlap, so their total projection cost is linear.
 * Time and auxiliary storage are O(text.length), including malformed recovery.
 *
 * @param text - Exact source text; continuations are not joined here.
 * @returns Literal operands with whitespace collapsed and non-overlapping extents.
 */
export declare function bashArrayDeclarations(text: string): BashArrayDeclaration[];
/**
 * Index bash array assignments so a shared options array can be expanded.
 *
 * The release workflows declare `common=( ... )` once and pass `"${common[@]}"`
 * to each invocation, precisely so the invocations cannot drift. A scan that
 * reads only the invocation line therefore sees none of the shared flags.
 * Quoted or escaped closing parentheses are members, not array boundaries; an
 * unsupported array shape is left unknown so verification fails closed.
 *
 * @param text - File contents with continuations already joined.
 * @returns Array name mapped to the flag text it holds.
 */
export declare function bashArrays(text: string): Map<string, string>;
/**
 * Count the declaration tokens an assignment command opens with.
 *
 * The keyword itself and the option words that follow it (`declare -x E=eval`)
 * are declaration syntax rather than assignments, so a caller scanning a
 * command's tokens for `NAME=value` bindings starts at the returned offset. A
 * command that opens with no declaration builtin returns 0, so callers that
 * treat 0 as "no prefix to skip" keep their existing behavior. The option
 * words are skipped without knowing each builtin's option table: an unknown
 * option's operand can only delay where the binding scan starts, and a later
 * start cannot invent a binding, only miss one -- which the callers pair with
 * their own fail-closed refusal.
 *
 * @param command - One simple command's tokens.
 * @param start - Index of the first token to consider as the possible keyword.
 * @returns The number of leading declaration tokens, 0 when there is none.
 */
export declare function declarationPrefixLength(command: ShellCommand, start?: number): number;
/**
 * Read persistent literal assignments from one control-operator-delimited segment.
 *
 * The line segmenter has already separated `;`, `&&`, and `||`. Shell keywords
 * and grouping operators can still precede an assignment in the remaining text:
 * `then NPM=npm`, `do FLAG=--provenance`, and `( NPM=npm` are all assignment-only
 * commands. Tokenising finds command position without an anchored text pattern.
 *
 * The ordinary line-opening parser remains the more permissive path for quoted
 * and escaped literal values. A compound-position assignment is read only when
 * its token was wholly unquoted and substitution-free.
 *
 * Declaration builtins ({@link DECLARATION_BUILTINS}) and their option words
 * are stepped over wherever an assignment run reaches them, because
 * `export E=eval` and `readonly E=eval` bind `E` exactly as a bare `E=eval`
 * does. Stopping at the keyword would leave the binding unread, and a binding
 * the value scanner cannot see is the one a routed `$E` publish hides behind.
 *
 * Uncertainty is reported, never dropped. An assignment whose value cannot be
 * read maps its name to `undefined`, which says the shell replaced the binding
 * with something unknown. Omitting such an assignment instead -- as reporting
 * only literals did -- makes a replaced binding indistinguishable from a line
 * that assigned nothing, and so leaves the OLD value standing: a `--provenance`
 * the shell no longer passes goes on attesting the publish that expands it.
 *
 * @param segment - One segment returned by {@link segmentShellLine}.
 * @returns Every name this segment binds, mapped to its literal value, or to
 *   `undefined` when the assigned value could not be read.
 */
export declare function scalarAssignmentEvents(segment: string): Map<string, string | undefined>;
/**
 * Read persistent literal assignments from one control-operator-delimited segment.
 *
 * The literal projection of {@link scalarAssignmentEvents}: the names whose new
 * value could be read. A caller maintaining a binding map must NOT use this
 * alone, because the assignments it drops are the ones that retire a binding.
 *
 * @param segment - One segment returned by {@link segmentShellLine}.
 * @returns Literal scalar bindings made by assignment-only commands.
 */
export declare function literalScalarAssignments(segment: string): Map<string, string>;
/**
 * Report which lines of a file are heredoc *body* rather than shell source.
 *
 * A heredoc body is data on a command's stdin. It cannot bind a variable in the
 * shell that reads it, so indexing `FLAG=--provenance` out of one invents a
 * binding the shell never makes, and an unattested `npm publish $FLAG` then
 * borrowed that flag and passed the attestation gate. Every heredoc spelling
 * hid a binding the same way: the plain `<<EOF`, the space- and tab-separated
 * `<<  EOF`, the quoted `<<'EOF'` and `<<"EOF"`, the tab-stripping `<<-EOF`,
 * and one written after another redirection (`cat > f <<EOF`).
 *
 * Only *binding* is suppressed here, never publish detection. A heredoc can
 * carry a script that is written to a file and executed later, so an
 * `npm publish` inside one remains a publish path this scan must report. Both
 * halves of that split fail closed: an unindexed name leaves `$FLAG`
 * unresolved, so the publish reads as unattested and the gate fails, and a
 * publish written into a heredoc still has to carry the flag itself.
 *
 * Several heredocs may open on one line (`cat <<A <<B`); bash reads their
 * bodies in the order the redirections appear, which is the order kept here. A
 * body whose delimiter never arrives runs to the end of the file, exactly as
 * the shell would read it.
 *
 * @param lines - The file's lines, with continuations already joined.
 * @returns One flag per line, true where that line is heredoc body.
 */
export declare function heredocBodyLines(lines: string[]): boolean[];
/**
 * Report body-data lines on which Bash performs parameter expansion.
 *
 * Quote removal still applies to every delimiter, but quoting any part of that
 * delimiter suppresses expansion in its body. Terminator lines never expand.
 *
 * @param lines - The file's lines, with continuations already joined.
 * @returns One flag per line, true only for expandable heredoc body data.
 */
export declare function heredocExpansionLines(lines: string[]): boolean[];
/**
 * Parse the scalar names one command unsets, or nothing.
 *
 * `unset FLAG` after `FLAG=--provenance` leaves the shell passing no flag at
 * all, so retaining the binding let an unattested publish borrow `--provenance`
 * and pass the gate. Commands are read through the tokeniser rather than an
 * anchored whole-line pattern, because `echo ready; unset FLAG` unsets exactly
 * as effectively as a line holding nothing else.
 *
 * An unset the parent shell would not actually perform -- inside `$(...)`, or
 * one the tokeniser surfaces from a nested body -- is honoured too, because the
 * two directions of error are not symmetric. Dropping a binding can only make a
 * later `$FLAG` unresolve, which reads as an unattested publish and *fails* the
 * gate; keeping one the shell discarded is what lets an unattested publish
 * pass. Erring toward the false alarm is the only direction that cannot ship an
 * unattested artifact.
 *
 * Leading environment assignments and the `command unset` / `builtin unset`
 * wrapper forms all reach the same builtin and therefore remove the same
 * bindings.
 *
 * `-v` selects the variable namespace, which is what this map models. `-f`
 * unsets a shell function and touches no variable, so such a command is left to
 * bind nothing.
 *
 * @param command - One tokenised command.
 * @returns The scalar names unset, empty when the command unsets none.
 */
export declare function unsetNames(command: ShellCommand): string[];
/**
 * Split one shell line into segments separated by control operators.
 *
 * Quoting and backslash escaping are respected so that operators inside quotes
 * or after a backslash do not split. Comments (`#` at a word boundary) absorb
 * the rest of the line into the preceding segment. The returned array
 * interleaves text segments with operator segments (`;`, `&`, `&&`, `|`, `||`).
 *
 * @param line - One line of shell source (continuations already joined).
 * @returns Segments where control operators are separate entries.
 */
export declare function segmentShellLine(line: string): string[];
/**
 * Net change in `case` nesting contributed by one line.
 *
 * Tracked separately from block depth because a `case` arm label ends in a bare
 * `)` that is not a parenthesis close. Without knowing a `case` is open, that
 * `)` decrements the depth counter and tags an assignment inside an untaken arm
 * as file-scoped, which then attests a publish after `esac`.
 *
 * @param line - One already-continuation-joined source line.
 * @returns +1 for each `case` opened, -1 for each `esac` closed.
 */
export declare function caseDepthChange(line: string): number;
/**
 * Report whether a segment's `case` arm label belongs to an ENCLOSING `case`.
 *
 * A segment can both close one arm and open a nested block, and the two cases
 * need opposite treatment. In `b) case "$Y" in` the label precedes the opener,
 * so it starts a sibling of the previous arm and that arm's bindings must be
 * cleared. In `case "$Y" in c) npm publish` the opener precedes the label, so
 * the label is the FIRST arm of the block this very segment opens - it has no
 * earlier sibling, and clearing there would discard a binding the enclosing arm
 * legitimately made, refusing a publish the shell does attest.
 *
 * Position is what separates them, which is why this compares indices rather
 * than asking the two questions independently.
 *
 * @param line - One shell segment.
 * @returns True when the segment opens an arm of a `case` it did not itself open.
 */
export declare function startsEnclosingCaseArm(line: string): boolean;
/**
 * Decide whether text starts a new `case` arm.
 *
 * An arm label ends at an unquoted `)` that does not close a parenthesis group.
 * Treating an uncertain bare close as an arm boundary is deliberately
 * conservative: it discards bindings from the preceding arm, which can only
 * make later attestation fail closed.
 *
 * @param line - One already-continuation-joined source segment inside a case.
 * @returns True when the segment contains a case-arm label terminator.
 */
export declare function startsCaseArm(line: string): boolean;
/**
 * Net change in block nesting contributed by one line.
 *
 * Counts shell keywords and brace/parenthesis groups outside quotes. This is a
 * nesting count, not a parse: it exists to tell "this assignment is inside
 * something conditional" from "this assignment is the file's own scope", which
 * is the distinction attestation depends on.
 *
 * @param line - One already-continuation-joined source line.
 * @param insideCase - Whether a `case` is open, so a bare `)` is an arm label
 *   rather than a group close.
 * @returns Positive when the line opens more blocks than it closes.
 */
export declare function blockDepthChange(line: string, insideCase?: boolean): number;
/**
 * Index scalar assignments per line, so a command held in a variable can be
 * audited against the bindings that stand where it actually runs.
 *
 * `CMD="npm publish"` followed by `$CMD` runs a publish that no scan of the
 * invocation line can see, because the invocation line contains no publish. The
 * assignment is where the command actually is. `NPM=npm` followed by
 * `$NPM publish` hides one the same way, so unquoted values are indexed too.
 *
 * A name is taken only where a line OPENS with one assignment carrying a fully
 * literal value and holds nothing else before its end or a `;`. `NPM=npm; cmd`
 * therefore binds, because the semicolon ends the assignment and the shell keeps
 * it afterwards, while `NPM=npm cmd` does not, because that binding lasts only
 * for the command it precedes. Requiring the line to OPEN with the assignment is
 * what keeps a `;` inside a comment from exposing one. That single rule keeps
 * the scan from inventing
 * bindings the shell never makes, each of which let an unattested publish
 * borrow a flag and pass the gate:
 *
 * - `# FLAG=--provenance` is a comment, and a comment is not a line that is
 *   only an assignment.
 * - `echo "config NPM=npm"` is a command with an argument, not an assignment.
 * - `FLAG=--provenance some-command` binds only for that one command; the shell
 *   does not keep it afterwards, so neither does this map.
 * - `$(FLAG=--provenance)` binds inside a subshell that the outer shell never
 *   sees.
 * - `NPM=npm$SUFFIX` and `NPM=npm$(printf foo)` are not literal. The value must
 *   match to the end of the line, so a prefix is never mistaken for the whole
 *   value -- the mistake that let a scan analyse a different command from the
 *   one the shell runs.
 *
 * `export NPM=npm`, a trailing `# comment` and a CRLF line ending are all still
 * assignments: refusing them left `$NPM` unresolved, and an attested publish
 * elsewhere in the file then satisfied the non-vacuity guard, so being too
 * strict here passes an unattested publish just as being too loose does.
 *
 * Escapes are honoured outside single quotes, so `NPM=npm\\ publish` is one word
 * holding a command while `CMD='"'"'a\\b'"'"' keeps its backslash as the shell does.
 * A value that still carries a substitution, backtick, quote or parenthesis
 * after unescaping is refused: inlining `pkg_name="$(node -p …)"` injects an
 * unbalanced parenthesis into an unrelated command, and the scan then reports
 * invocations that are not there while losing the one that is -- a false
 * verdict in both directions, which is worse than not resolving the variable.
 * Shell metacharacters (`;`, `&`, `|`, `<`, `>`, `{`, `}`) are also refused
 * after unescaping: an escaped `\;` would become `;`, and the tokeniser would
 * split on it, so `FLAG=--provenance\;` would let an unattested publish borrow
 * a flag the shell passes as a literal `--provenance;` argument.
 *
 * Two things the shell does that a line-at-a-time reading missed both let an
 * unattested publish pass. A heredoc body is stdin data and binds nothing, yet
 * `FLAG=--provenance` inside one was indexed as an assignment; see
 * {@link heredocBodyLines}. And `unset FLAG` discards a binding, yet the map
 * kept it, so a later `npm publish $FLAG` borrowed a flag the shell no longer
 * passed; see the deletion below.
 *
 * Because `unset` makes a binding's lifetime positional, the result is one map
 * per line rather than one per file. Reading every invocation against the
 * file's end state would report an unattested publish for a flag that was
 * genuinely set where the publish runs and unset only afterwards.
 *
 * @param text - File contents with continuations already joined.
 * @returns One map per line: the bindings in effect once that line has run.
 */
export declare function shellScalarsByLine(text: string): Array<Map<string, string>>;
/**
 * The scalar bindings standing at the end of a file.
 *
 * @param text - File contents with continuations already joined.
 * @returns Variable name mapped to the literal text it holds.
 */
export declare function shellScalars(text: string): Map<string, string>;
/**
 * Expand unescaped, non-single-quoted scalar references against known bindings.
 *
 * An unknown name is left in place for the same reason an unknown array is:
 * erasing it would turn "not understood" into "carries no flags", which reads
 * as a pass.
 *
 * @param line - One logical command.
 * @param scalars - Scalar assignments from the same file.
 * @returns The command with expandable known scalar references inlined.
 */
export declare function expandScalars(line: string, scalars: Map<string, string>): string;
/**
 * Expand `"${name[@]}"` references against the file's array declarations.
 *
 * An unknown name is left untouched rather than erased: silently dropping it
 * would turn "this scan does not understand the command" into "this command has
 * no flags", which reads as a pass.
 *
 * @param line - One logical command.
 * @param arrays - Array declarations from the same file.
 * @returns The command with referenced array contents inlined.
 */
export declare function expandArrays(line: string, arrays: Map<string, string>): string;
/** The outcome of one verifier run. */
export interface VerifierResult {
    /** Reasons the run failed; empty means it passed. */
    failures: string[];
    /** Lines describing what was checked, for the operator. */
    notes: string[];
}
/** Whether the primary executable gets arguments from a spawning wrapper. */
export declare function spawnedAsCommand(input: ShellCommand): boolean;
export {};
//# sourceMappingURL=shell-scan.d.ts.map