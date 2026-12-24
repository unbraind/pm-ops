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

import { describeUnsupportedReleaseHook, hasShellContinuation, inShellCasePattern, isDoubleQuotedShellEscape, isReleaseCompoundStart, isReleaseGroupBrace, isShellAssignment, readShellCaseWord, readShellLogicalLine, shellCaseTerminator, recordReleaseShellWord, releaseCommandConstructs, releaseShellWordSource, unsupportedReleaseShellMode, type ReleaseShellClass, type ReleaseShellScope, type ShellCaseState } from "./release-shell-constructs.ts";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { classifyNpmArgv } from "./npm-argv.ts";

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

const fixedOptionNames = new WeakMap<ShellToken, string>();
const redirections = new WeakMap<ShellToken, { operator: string; joined: boolean }>();
const REDIRECTION = /^(?:[0-9]*(?:>>|>\||<>|<<<|<<-?|[<>])&?|&>>?)/;

/** Recognize Bash combined output redirection across physical line continuations. */
export function isCombinedOutputRedirect(source: string, index: number): boolean {
  return source.startsWith("&>", index);
}

/** Whether this operator continues a literal redirection after shell line joining. */
export function isRedirectionSuffix(source: string, start: number, end: number): boolean {
  const operator = source[end];
  if (operator !== "&" && operator !== "|") return false;
  const prefix = source.slice(start, end);
  return operator === "&" ? /^[0-9]*[<>]>?$/.test(prefix) : /^[0-9]*>$/.test(prefix);
}

/** A file redirect ends an attached word except after a literal descriptor or an incomplete operator. */
function startsFileRedirect(source: string, start: number, end: number, character: "<" | ">"): boolean {
  const prefix = source.slice(start, end);
  const continuation = character === ">" ? /^(?:[0-9]*[<>]?|&>?)$/ : /^[0-9]*<{0,2}$/;
  return !continuation.test(prefix);
}

/** Record operators from the original source, where quoting and escapes are still visible. */
export function recordShellRedirection(token: ShellToken, source: string, start: number, end: number): void {
  if (!REDIRECTION.test(token.value)) return;
  const raw = source.slice(start, end);
  const operator = REDIRECTION.exec(raw)?.[0];
  if (operator !== undefined) redirections.set(token, { operator, joined: raw.length > operator.length });
}

/** The literal shell operator and whether its destination is part of this word. */
export function shellRedirection(token: ShellToken): { operator: string; joined: boolean } | undefined {
  return redirections.get(token);
}

/** A literal option name followed by an equals sign and a single-word expansion. */
export function fixedOptionName(token: ShellToken): string | undefined {
  return fixedOptionNames.get(token);
}

/**
 * Words that precede a command without being the command.
 *
 * `env FOO=bar npm publish` runs npm, not env, so a scan that reads the first
 * word as the command name would classify it as an `env` invocation and let the
 * publish through unaudited.
 *
 * The package runners (`npx`, `bunx`, `pnpx`) belong here for the same reason,
 * and they bring their own options: `npx --yes npm publish` runs npm behind two
 * words, not one. Option words following a prefix are therefore skipped too --
 * see `skipCommandPrefix`, which is where that rule is applied and bounded.
 *
 * Runners spelled as two words live in `TWO_WORD_PREFIXES` instead, because
 * their head word is only a wrapper in combination with the word after it.
 */
const COMMAND_PREFIXES = new Set([
  "env",
  "exec",
  "nohup",
  "command",
  "builtin",
  "sudo",
  "doas",
  "nice",
  "ionice",
  "time",
  "stdbuf",
  "timeout",
  "setsid",
  "xargs",
  "parallel",
  "bunx",
  "pnpx",
  // Shell keywords introduce a command rather than being one. `if npm publish`
  // runs npm; a scan that reads `if` as the program audits nothing.
  "if",
  "then",
  "else",
  "elif",
  "while",
  "until",
  "do",
  "!",
  "{",
  "(",
]);

/**
 * Wrappers spelled as two words, mapped to the second word that completes them.
 *
 * `pnpm dlx npm publish` runs npm, but `pnpm publish` runs pnpm's own publish
 * and `pnpm install` runs no wrapper at all. Consuming the head word
 * unconditionally would therefore re-point an unrelated `pnpm` command at its
 * first argument, so the pair is only consumed when the second word matches.
 */
const TWO_WORD_PREFIXES = new Map([
  ["pnpm", new Set(["dlx", "exec"])],
  ["yarn", new Set(["dlx", "exec"])],
  ["bun", new Set(["x", "run"])],
]);

/**
 * Wrappers that run a NAMED program with an argument list the scanner cannot
 * resolve.
 *
 * `env npm publish` and `sudo npm publish` carry their arguments on the same
 * line, so a literal `publish` word is still there to be found. `xargs npm` and
 * `parallel npm` do not: the program's arguments arrive on stdin (or via
 * `-a`/`--arg-file`), so the word `publish` is never on the command line at
 * all. A scanner that dismisses the command unless it sees a literal `publish`
 * lets an unattested publish run behind the wrapper while an attested sibling
 * elsewhere in the file carries the audit to green.
 *
 * This is the same property as an unresolved PROGRAM position one level down:
 * the program is named, but its arguments are not, so the invocation cannot be
 * shown not to be a publish and is audited without requiring a literal
 * subcommand. `xargs` under its own flags (`-n`, `-I{}`, `-0`, `-P`, `-a`,
 * `--arg-file`) is still a spawning wrapper -- the flags are skipped as wrapper
 * options, not mistaken for the program -- so the set holds the wrapper name,
 * not a flag-by-flag enumeration. The check never depends on a pipe being
 * present: `xargs npm < file` draws its arguments from a redirection instead.
 */
/**
 * Options of a command prefix that consume the NEXT word as their operand.
 *
 * Keyed by the prefix, because the same spelling means different things:
 * `sudo -u` takes a user, `env -u` takes a variable name, and `nice -n` takes a
 * number. Only the separated forms are listed -- `--unset=NAME` carries its own
 * operand and needs no lookahead.
 *
 * Without this the walk skipped a dash option but left its operand in place, so
 * the operand was read as the program. `env -u parallel npm --version` set the
 * spawning-wrapper flag from `parallel` -- which is `-u`'s operand, not a
 * command -- and `npm --version` was then audited as a possible publish. That
 * is a false FAILURE, and this gate blocks releases across the fleet, so it
 * costs an outage rather than a missed publish.
 */
const PREFIX_OPTIONS_WITH_OPERAND = new Map([
  ["npx", new Set(["-p", "--package", "--cache", "--userconfig", "--registry"])],
  ["npm", new Set(["-p", "--package", "--workspace", "-w", "--prefix", "--cache", "--userconfig", "--registry"])],
  ["pnpm", new Set(["--package", "--filter", "-C", "--dir"])],
  ["yarn", new Set(["-p", "--package", "--cwd"])],
  ["bunx", new Set(["-p", "--package"])],
  ["env", new Set(["-u", "--unset", "-C", "--chdir"])],
  ["exec", new Set(["-a"])],
  ["sudo", new Set(["-u", "--user", "-g", "--group", "-p", "--prompt", "-h", "--host", "-r", "--role", "-t", "--type", "-C", "--close-from", "-D", "--chdir", "-R", "--chroot", "-U", "--other-user"])],
  ["doas", new Set(["-u", "-C"])],
  ["nice", new Set(["-n", "--adjustment"])],
  ["ionice", new Set(["-c", "--class", "-n", "--classdata", "-p", "--pid"])],
  ["timeout", new Set(["-s", "--signal", "-k", "--kill-after"])],
  ["stdbuf", new Set(["-i", "--input", "-o", "--output", "-e", "--error"])],
  ["xargs", new Set(["-n", "--max-args", "-I", "--replace", "-a", "--arg-file", "-d", "--delimiter", "-E", "-L", "--max-lines", "-P", "--max-procs", "-s", "--max-chars"])],
  ["parallel", new Set(["-j", "--jobs", "-a", "--arg-file", "-N", "-L", "--max-lines", "-S", "--sshlogin"])],
]);

const SPAWNING_WRAPPERS = new Set(["xargs", "parallel"]);

/**
 * Reduce a program word to the name it runs.
 *
 * `/usr/local/bin/npm publish` runs npm, so a check against the whole word
 * would miss it. `String.prototype.split` always yields at least one element,
 * including for the empty string, so no fallback is needed or reachable here.
 *
 * @param word - The program word as written.
 * @returns The final path segment.
 */
function basename(word: string): string {
  const segments = word.split("/");
  return segments[segments.length - 1]!;
}

/**
 * Commands whose string argument is shell text to scan recursively.
 * Keep shell names aligned with the attestation evaluator/interpreter sets.
 * The command-prefix scan exposes BusyBox sh/ash applets as these shell names.
 */
const SHELL_EVALUATORS = new Set(["eval", "bash", "sh", "dash", "zsh", "ksh", "mksh", "ash", "yash", "posh"]);

/** Whether this program's shell text is scanned recursively. */
export function isShellEvaluator(program: string): boolean {
  return SHELL_EVALUATORS.has(program);
}

/** True when the character ends a word outside of quotes. */
function isOperatorStart(character: string): boolean {
  return character === ";"
    || character === "&"
    || character === "|"
    || character === "\n"
    || character === "("
    || character === ")"
    || character === "{"
    || character === "}";
}

/**
 * Whether the character after a brace forces the brace to be a complete word.
 *
 * `{` and `}` are reserved WORDS, not metacharacters, so they delimit a brace
 * group only when they stand alone. A brace is a complete word when the next
 * character is whitespace, end-of-input, or a metacharacter that itself always
 * ends a word -- but NOT another brace, because `{}` is one literal word, not an
 * empty group followed by a closer.
 *
 * @param character - The character following a `{` or `}`, or undefined.
 * @returns True when the brace is a standalone word rather than part of a larger one.
 */
function isBraceBoundary(character: string | undefined): boolean {
  if (character === undefined) return true;
  return character === " " || character === "\t" || character === "\r"
    || character === ";" || character === "&" || character === "|"
    || character === "\n" || character === "(" || character === ")";
}

/** Whether a conditional marker is a complete, unquoted shell word at this boundary. */
export function isShellConditionalToken(source: string, index: number, marker: "[[" | "]]"): boolean {
  const next = source[index + marker.length];
  return source.startsWith(marker, index) && (isBraceBoundary(next) || next === "<" || next === ">");
}

/** Update the current pattern depth, or return -1 for a conditional grouping delimiter. */
export function conditionalPatternDepth(depth: number, character: string, previous: string | undefined, regexOperand: boolean): number {
  if (character === "(") return regexOperand || depth > 0 || /[?*+@!$<>]/.test(previous ?? "") ? depth + 1 : -1;
  if (character === ")") return depth - 1;
  return depth;
}

/**
 * Read a command/process substitution or backtick and return its inner text.
 *
 * Nesting is counted so `$(echo $(npm publish))` yields the whole inner body
 * rather than stopping at the first `)`; a truncated body would drop the
 * invocation it contains.
 *
 * @param text - The full text being scanned.
 * @param start - Index of the character that opens the substitution.
 * @param prefixLength - Opening width; standalone subshells use one character.
 * @returns The inner text and the index just past the closing delimiter.
 */
function readSubstitution(text: string, start: number, prefixLength = 2): { inner: string; end: number } {
  if (text[start] === "`") {
    /** Decoded child source, with precisely one backtick escape layer removed. */
    let inner = "";
    for (let index = start + 1; index < text.length; index += 1) {
      /** Current source character and its possible escape operand. */
      const character = text[index]!;
      if (character === "`") return { inner, end: index + 1 };
      /** Only shell-special backtick escapes are removed. */
      const next = text[index + 1];
      // Backtick evaluation removes one escape layer before parsing its body.
      // An escaped delimiter therefore belongs to that child, not this close.
      if (character === "\\" && (next === "`" || next === "$" || next === "\\" || next === "\n")) {
        if (next !== "\n") inner += next;
        index += 1;
      } else inner += character;
    }
    return { inner, end: text.length };
  }
  // A parenthesis inside quotes is a literal, not a delimiter. Counting it
  // closes the substitution early and truncates the body, so
  // `$(echo ")" && npm publish)` loses the publish entirely.
  let depth = 1;
  let index = start + prefixLength;
  let single = false;
  let double = false;
  while (index < text.length && depth > 0) {
    const character = text[index]!;
    if (character === "\\" && !single) index += 2;
    else if (character === "`" && !single) index = readSubstitution(text, index).end;
    else {
      // Bash keeps quoted newlines in the same word. Only a matching quote
      // closes that region; the other quote kind remains literal prose.
      if (character === "'" && !double) single = !single;
      else if (character === '"' && !single) double = !double;
      else if (!single && !double && character === "(") depth += 1;
      else if (!single && !double && character === ")") depth -= 1;
      if (depth === 0) break;
      index += 1;
    }
  }
  return { inner: text.slice(start + prefixLength, index), end: Math.min(index + 1, text.length) };
}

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

const nestedHeredocs = new WeakSet<ShellCommand>();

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
export function tokenizeCommands(text: string, depth = 0): ShellCommand[] {
  return scanShellCommands(joinContinuations(text), depth, false);
}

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
export function tokenizeCommandsWithSpans(text: string, depth = 0, pathnamePatterns = false): {
  commands: ShellCommand[];
  spans: WeakMap<ShellToken, ShellTokenSpan>;
} {
  const spans = new WeakMap<ShellToken, ShellTokenSpan>();
  const logical = logicalShellSource(text);
  const commands = scanShellCommands(logical.text, depth, false, undefined, spans, 0, pathnamePatterns);
  if (logical.offsets) for (const word of commands.flat()) {
    const span = spans.get(word);
    if (span) spans.set(word, { start: logical.offsets[span.start], end: logical.offsets[span.end] });
  }
  return { commands, spans };
}

/** Expose the shell command beneath command and builtin prefixes. */
export function unwrapShellBuiltin(words: ShellCommand): ShellCommand | undefined {
  let command = releaseHookCommand(words);
  while (command?.[0].value === "builtin") {
    command = releaseHookCommand(command.slice(command[1]?.value === "--" ? 2 : 1));
  }
  return command;
}

/** Identify the shell builtin and whether Bash's builtin wrapper owns its redirects. */
function shellBuiltinInvocation(words: ShellCommand): { argv: ShellCommand; viaBuiltin: boolean } | undefined {
  const argv = withoutRedirections(words);
  let index = argv.findIndex(word => !word.releaseKeyword && !isShellAssignment(word));
  let viaBuiltin = false;
  while (argv[index]?.value === "command" || argv[index]?.value === "builtin") {
    const command = argv[index].value === "command";
    viaBuiltin ||= !command;
    index++;
    if (command && argv[index]?.value === "-p") index++;
    if (argv[index]?.value === "--") index++;
  }
  return argv[index] && !argv[index].unresolved ? { argv: argv.slice(index), viaBuiltin } : undefined;
}

/** Read literal shell builtins with their own arguments through shell-only wrappers. */
export function releaseShellBuiltin(words: ShellCommand): ShellCommand | undefined {
  return shellBuiltinInvocation(words)?.argv;
}

/** Bash exec short options and whether they consume a process name. */
const EXEC_OPTION_TAKES_NAME = new Map([["a", true], ["c", false], ["l", false]]);

/** Classify exec before peeling the wrapper or interpreting the program it would run. */
export function releaseShellExec(words: ShellCommand): "replace" | "redirects" | undefined {
  const invocation = shellBuiltinInvocation(words);
  if (invocation?.argv[0].value !== "exec") return undefined;
  const { argv, viaBuiltin } = invocation;
  let index = 1;
  for (; index < argv.length; index++) {
    const flag = argv[index];
    if (flag.unresolved) return "replace";
    if (flag.value === "--") { index++; break; }
    if (!/^-[^-]/.test(flag.value)) break;
    for (let offset = 1; offset < flag.value.length; offset++) {
      const takesName = EXEC_OPTION_TAKES_NAME.get(flag.value[offset]);
      if (takesName === undefined) return "replace";
      if (!takesName) continue;
      if (offset === flag.value.length - 1) {
        const name = argv[++index];
        if (!name || (name.unresolved && (!name.quoted || name.multipleWords))) return "replace";
      }
      break;
    }
  }
  if (index < argv.length) return "replace";
  // Bash restores the descriptor changes made through a builtin wrapper.
  return viaBuiltin ? undefined : "redirects";
}

/** Recognize commands that can stop the current shell or script. */
export function releaseShellTerminator(words: ShellCommand): "exit" | "return" | "exec" | undefined {
  const argv = releaseShellBuiltin(words);
  const name = argv?.[0].value;
  if (name === "exit" || name === "return") return name;
  return name === "exec" && releaseShellExec(words) === "replace" ? name : undefined;
}

/** Whether the shell performs redirects without invoking an executable. */
export function redirectOnly(words: ShellCommand): boolean {
  return words.some(word => shellRedirection(word)) &&
    withoutRedirections(words).every(word => word.releaseKeyword || isShellAssignment(word));
}

/** Classify a shell command's parameter and brace expansions before option decisions. */
export function shellExpansionSplits(parameter: string, quoted: boolean): boolean {
  return !quoted || /^(?:\{@|@|\{![A-Za-z_]\w*@\})/.test(parameter);
}

const braceExpansions = new WeakSet<ShellToken>();
const BRACE_RANGE = /^(?:-?\d+\.\.-?\d+|[A-Za-z]\.\.[A-Za-z])(?:\.\.-?\d+)?$/;

/** Record brace expansion in one pass over the unquoted, unescaped word. */
export function recordBraceExpansion(word: ShellToken, unquoted: string): void {
  const groups: Array<{ open: number; comma: boolean; parameter: boolean; nested: boolean }> = [];
  for (let index = 0; index < unquoted.length; index++) {
    const character = unquoted[index];
    const group = groups.at(-1);
    if (character === "{") {
      if (group) group.nested = true;
      groups.push({ open: index, comma: false, parameter: group?.parameter === true || unquoted[index - 1] === "$", nested: false });
    } else if (group && character === "}") {
      groups.pop();
      if (!group.parameter && (group.comma || !group.nested && BRACE_RANGE.test(unquoted.slice(group.open + 1, index)))) {
        braceExpansions.add(word);
        return;
      }
    } else if (group && character === ",") group.comma = true;
  }
}

/** Whether this token has an unquoted shell brace expansion. */
export function hasBraceExpansion(word: ShellToken): boolean {
  return braceExpansions.has(word);
}

/** Whether the shell may expand one option operand into several argv entries. */
export function shellWordMayExpandToMultiple(word: ShellToken): boolean {
  return word.multipleWords === true || hasBraceExpansion(word);
}

/** Destination of a descriptor relative to the shell's original streams. */
type ShellStream = number | "file" | "unavailable" | "unknown" | "pipe-in" | "pipe-out";

/** Descriptor edits relative to the streams inherited by the shell. */
export type ShellDescriptors = ReadonlyMap<number, ShellStream>;

/** Read a descriptor, assuming only the three standard streams begin open. */
export function shellStream(descriptors: ShellDescriptors, fd: number): ShellStream {
  return descriptors.get(fd) ?? (fd <= 2 ? fd : "unavailable");
}

/** Apply redirections left to right, or return no state if a redirect may fail. */
export function redirectShellDescriptors(words: ShellCommand, inherited: ShellDescriptors): ShellDescriptors | undefined {
  const streams = new Map(inherited);
  for (const [index, word] of words.entries()) {
    const redirect = shellRedirection(word);
    if (!redirect) continue;
    const { operator, joined } = redirect;
    const source = /^\d*/.exec(operator)![0];
    const operation = operator.slice(source.length);
    const fd = source ? Number(source) : operation.startsWith("<") ? 0 : 1;
    const target = joined ? word : words[index + 1];
    if (!target || (!joined && shellRedirection(target))) return undefined;
    const destination = joined ? word.value.slice(operator.length) : target.value;
    const copying = operation === ">&" || operation === "<&";
    const content = /^<<[<-]?$/.test(operation);
    if (!content && (!destination || target.unresolved || hasBraceExpansion(target))) return undefined;
    const duplicate = copying ? /^(\d+)(-?)$/.exec(destination) : null;
    if (duplicate) {
      const from = Number(duplicate[1]);
      const stream = shellStream(streams, from);
      // A failed copy prevents command execution, even if a later redirect
      // would restore the stream we were looking for.
      if (stream === "unavailable" || stream === "unknown") return undefined;
      streams.set(fd, stream);
      if (duplicate[2] && from !== fd) streams.set(from, "unavailable");
    } else if (copying && destination === "-") {
      streams.set(fd, "unavailable");
    } else {
      // Only stdout accepts a file operand to descriptor duplication in Bash.
      const combined = operation.startsWith("&>") || (operation === ">&" && fd === 1);
      if (copying && !combined) return undefined;
      streams.set(fd, "file");
      if (combined) streams.set(2, "file");
    }
  }
  return streams;
}

/** Check a standard descriptor against the streams initially inherited by a command. */
function replacesShellDescriptor(words: ShellCommand, fd: 0 | 1): boolean {
  const descriptors = redirectShellDescriptors(words, new Map());
  return !descriptors || shellStream(descriptors, fd) !== fd;
}

/** Whether the command no longer writes to inherited stdout. */
export function redirectsShellStdout(words: ShellCommand): boolean {
  return replacesShellDescriptor(words, 1);
}

/** Whether the command no longer reads from inherited stdin. */
export function redirectsShellStdin(words: ShellCommand): boolean {
  return replacesShellDescriptor(words, 0);
}

/** Keep only descriptor facts that agree on both paths of a conditional exec. */
export function joinShellDescriptors(before: ShellDescriptors, after: ShellDescriptors): ShellDescriptors {
  const streams = new Map(before);
  // A transfer starts with a copy of the input, so it only adds or changes entries.
  for (const [fd, stream] of after) if (shellStream(before, fd) !== stream) streams.set(fd, "unknown");
  return streams;
}

/** Detect a redirect-only command whose destination can expand at runtime. */
function unresolvedRedirectOnly(words: ShellCommand): boolean {
  return redirectOnly(words) && words.some((word, index) => {
    const redirect = shellRedirection(word);
    const target = redirect && (redirect.joined ? word : words[index + 1]);
    return target && (target.unresolved || hasBraceExpansion(target));
  });
}

/** Read the shell mode from an executable command, including shell builtin wrappers. */
export function unsupportedShellSemantics(words: ShellCommand, evaluatorShell?: string): string | undefined {
  const command = unwrapShellBuiltin(words);
  return command && unsupportedReleaseShellMode(command, evaluatorShell);
}

/** Check for a literal pipefail operand at a set option boundary. */
export function releaseCommandUsesPipefail(words: ShellCommand): boolean {
  const command = unwrapShellBuiltin(words);
  if (command?.[0].value !== "set") return false;
  for (let index = 1; index < command.length; index++) {
    const flag = command[index].value;
    if (flag === "--" || !/^[+-]./.test(flag)) break;
    if (/^[+-][eu]*o[eu]*$/.test(flag) && command[++index]?.value === "pipefail") return true;
  }
  return false;
}

/** Identify the first out-of-corpus form in a participating release body. */
export function releaseHookConstructProblem(
  commands: readonly ShellCommand[], text: string, spans: WeakMap<ShellToken, ShellTokenSpan>, hook: string, scope: ReleaseShellScope,
  relevant: (words: ShellCommand) => boolean = () => true,
): { words: ShellCommand; construct: string; kind: ReleaseShellClass; problem: string } | undefined {
  for (const [words, construct] of releaseCommandConstructs(commands, scope)) {
    if (commands.some(relevant)) return { words, construct, kind: "opaque", problem: describeUnsupportedReleaseHook(construct, hook) };
  }
  const redirect = scope === "hook" && commands.find(unresolvedRedirectOnly);
  if (redirect) return { words: redirect, construct: "unresolved redirect-only command", kind: "redirect", problem: describeUnsupportedReleaseHook("unresolved redirect-only command", hook) };
  if (commands.every(words => words.every(word => spans.has(word)))) {
    const lines = text.split("\n");
    const bodies = heredocBodyLines(lines);
    const executable = lines.map((line, index) => bodies[index] ? " ".repeat(line.length) : line).join("\n");
    const scanned = tokenizeCommandsWithSpans(executable);
    const constructs = releaseCommandConstructs(scanned.commands, scope);
    for (const words of scanned.commands) {
      if (nestedHeredocs.has(words)) constructs.set(words, "here-document in a double-quoted command substitution");
      else if (scope === "hook") {
        const program = unwrapShellBuiltin(words)?.[0].value;
        if (program && /^(?:printf|cat)$/.test(basename(program))) constructs.set(words, program);
      }
    }
    for (const [words, construct] of constructs) {
      if (!commands.some(relevant) && !scanned.commands.some(relevant)) continue;
      for (const word of words) {
        const span = scanned.spans.get(word);
        spans.set(word, span ?? { start: 0, end: text.length });
      }
      return { words, construct, kind: "opaque", problem: describeUnsupportedReleaseHook(construct, hook) };
    }
  }
  return undefined;
}

/**
 * Scan public tokens or collect lexical children without entering their scopes.
 * Arithmetic mode suppresses operand commands while retaining executable children.
 * The public entry retains its existing signature and token object contract.
 */
function scanShellCommands(
  text: string,
  depth: number,
  arithmetic: boolean,
  children?: ShellChildRegion[],
  spans?: WeakMap<ShellToken, ShellTokenSpan>,
  offset = 0,
  pathnamePatterns = false,
): ShellCommand[] {
  if (depth > 8) return [];
  const commands: ShellCommand[] = [];
  /** Child extents collected in lexical order before outer-first recursion. */
  const nested: ShellChildRegion[] = [];
  let command: ShellCommand = [];
  let value = "";
  let quoted = false;
  let unresolvedAt: number | undefined;
  let multipleWords = false;
  let startsQuoted = false;
  let started = false;
  let wordStart = 0;
  /** An incomplete quoted word cannot prove the remaining executable source. */
  let unterminated = false;
  /** Conditional operands are words, including regex metacharacters. */
  let conditional = false;
  /** The word following an unquoted =~ retains a literal regex end anchor. */
  let regexOperand = false;
  let patternDepth = 0;
  /** Bash extended glob parentheses belong to an argument, not a command list. */
  let pathnamePatternDepth = 0;
  /** Compound assignments keep element words out of command position. */
  let arrayAssignment = false;
  /** Case subjects and patterns expand words, while each arm body runs commands. */
  const cases: ShellCaseState[] = [];
  // Monotone delimiter caches make quoted parameter classification linear:
  // each search resumes past its last match, including an absent end sentinel.
  let parameterClose = -1;
  let parameterAt = -1;

  const endWord = (end: number): void => {
    if (!started) return;
    const token: ShellToken = unresolvedAt === undefined ? { value, quoted, startsQuoted } : { value, quoted, unresolved: true, startsQuoted };
    recordShellRedirection(token, text, wordStart, end);
    recordReleaseShellWord(token, text.slice(wordStart, end));
    if (quoted && multipleWords) token.multipleWords = true;
    if (unresolvedAt !== undefined && quoted && !multipleWords) {
      const name = /^(-{1,2}[A-Za-z0-9_-]+)=/.exec(value.slice(0, unresolvedAt))?.[1];
      if (name !== undefined) fixedOptionNames.set(token, name);
    }
    spans?.set(token, { start: offset + wordStart, end: offset + end });
    const inPattern = inShellCasePattern(cases.at(-1));
    const controlWord = token.value === "case" || token.value === "esac";
    const keyword = (controlWord || token.value === "in") && !token.quoted && token.unresolved !== true
      && text.slice(wordStart, end) === token.value;
    readShellCaseWord(cases, token.value, keyword, controlWord && keyword && commandName(command) === undefined);
    if (!inPattern) command.push(token);
    regexOperand = conditional && text.slice(wordStart, end) === "=~";
    patternDepth = 0;
    value = "";
    quoted = false;
    unresolvedAt = undefined;
    multipleWords = false;
    startsQuoted = false;
    started = false;
  };
  const endCommand = (end: number): void => {
    endWord(end);
    if (command.length > 0) commands.push(command);
    command = [];
  };

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]!;
    if (!started) wordStart = index;
    if (!started && isShellConditionalToken(text, index, "[[")
      && commandName(command) === undefined) {
      conditional = true;
      value = "[[";
      started = true;
      endWord(index + 2);
      index += 1;
      continue;
    }
    if (conditional && !started && isShellConditionalToken(text, index, "]]")) {
      value = "]]";
      started = true;
      endCommand(index + 2);
      conditional = false;
      index += 1;
      continue;
    }
    if (character === "#" && !started) {
      const newline = text.indexOf("\n", index);
      index = newline === -1 ? text.length : newline;
      endCommand(index);
      continue;
    }
    if (character === "\\") {
      const next = text[index + 1];
      index += 1;
      if (next === undefined) break;
      value += next;
      if (!started) startsQuoted = false;
      started = true;
      continue;
    }
    if (character === "'") {
      const close = text.indexOf("'", index + 1);
      if (close === -1) unterminated = true;
      const end = close === -1 ? text.length : close;
      value += text.slice(index + 1, end);
      quoted = true;
      if (!started) startsQuoted = true;
      started = true;
      index = end;
      continue;
    }
    if (character === '"') {
      index += 1;
      while (index < text.length && text[index] !== '"') {
        const inner = text[index]!;
        if (inner === "\\") {
          const next = text[index + 1];
          if (next !== undefined) {
            if (next !== "\n") value += next;
            index += 2;
            continue;
          }
          index += 1;
          continue;
        }
        if (inner === "`" || (inner === "$" && text[index + 1] === "(")) {
          const { inner: body, end } = readSubstitution(text, index);
          // Arithmetic text is an operand, while command substitutions inside
          // it still execute. Retain that mode instead of inventing commands.
          nested.push({ start: index, end, text: body, arithmetic: inner !== "`" && text[index + 2] === "(",
            doubleQuoted: inner === "$" });
          unresolvedAt ??= value.length;
          index = end;
          continue;
        }
        if (inner === "$") {
          unresolvedAt ??= value.length;
          if (text[index + 1] === "@") multipleWords = true;
          else if (text[index + 1] === "{") {
            if (parameterClose < index + 2) {
              const found = text.indexOf("}", index + 2);
              parameterClose = found === -1 ? text.length : found;
            }
            if (parameterAt < index + 2) {
              const found = text.indexOf("@", index + 2);
              parameterAt = found === -1 ? text.length : found;
            }
            if (parameterClose < text.length && parameterAt < parameterClose) multipleWords = true;
          }
        }
        value += inner;
        index += 1;
      }
      quoted = true;
      if (!started) startsQuoted = true;
      started = true;
      if (index >= text.length) unterminated = true;
      continue;
    }
    if (character === "`" || ((character === "$" || character === "<" || character === ">") && text[index + 1] === "(")) {
      const { inner, end } = readSubstitution(text, index);
      // Unquoted process substitutions execute in every word context too.
      // Only dollar-prefixed arithmetic expansions suppress operand commands.
      nested.push({ start: index, end, text: inner, arithmetic: character === "$" && text[index + 2] === "(" });
      unresolvedAt ??= value.length;
      multipleWords = true;
      index = end - 1;
      if (!started) startsQuoted = false;
      started = true;
      continue;
    }
    if (character === "$" && text[index + 1] === "{") {
      // Braces delimit a parameter expansion, not a brace-group command. Keep
      // the whole unresolved word together so command-position provenance is
      // not shattered into `$`, a variable name, and a literal argument.
      let end = index + 2;
      let depth = 1;
      /** Quotes local to the parameter word protect its literal delimiters. */
      let parameterSingle = false;
      /** Double-quoted default operands still permit executable substitutions. */
      let parameterDouble = false;
      while (end < text.length && depth > 0) {
        /** Current parameter character before substitution-aware advancement. */
        const parameter = text[end]!;
        if (parameter === "\\" && !parameterSingle) end += 2;
        else if (parameter === "'" && !parameterDouble) { parameterSingle = !parameterSingle; end += 1; }
        else if (parameter === '"' && !parameterSingle) { parameterDouble = !parameterDouble; end += 1; }
        else if (!parameterSingle && (parameter === "`" || (parameter === "$" && text[end + 1] === "("))) {
          /** Consume a whole child before counting the parameter's own braces. */
          const substitution = readSubstitution(text, end);
          nested.push({ start: end, end: substitution.end, text: substitution.inner, arithmetic: parameter !== "`" && text[end + 2] === "(",
            doubleQuoted: parameter === "$" && parameterDouble });
          end = substitution.end;
        }
        else {
          if (!parameterSingle && !parameterDouble) {
            if (parameter === "{") depth += 1;
            else if (parameter === "}") depth -= 1;
          }
          end += 1;
        }
      }
      unresolvedAt ??= value.length;
      value += text.slice(index, end);
      multipleWords = true;
      if (!started) startsQuoted = false;
      started = true;
      index = end - 1;
      continue;
    }
    if (character === "(" && !conditional && !arrayAssignment && !startsQuoted
      && /^[A-Za-z_][A-Za-z0-9_]*\+?=$/u.test(value)) {
      arrayAssignment = true;
      value += character;
      continue;
    }
    if (arrayAssignment) {
      value += character;
      if (character === ")") arrayAssignment = false;
      continue;
    }
    if (character === "$" && (!regexOperand || /[A-Za-z0-9_@*#$?!-]/u.test(text[index + 1] ?? ""))) {
      unresolvedAt ??= value.length;
      multipleWords = true;
    }
    if (pathnamePatterns && !conditional && !inShellCasePattern(cases.at(-1))
      && /[?*+@!]/.test(character) && text[index + 1] === "("
      && (character !== "!" || started || !couldStartNegatedSubshell(command))) {
      pathnamePatternDepth++;
      value += character + "(";
      started = true;
      index++;
      continue;
    }
    if (pathnamePatternDepth > 0) {
      if (character === "(") pathnamePatternDepth++;
      if (character === ")") pathnamePatternDepth--;
      value += character;
      continue;
    }
    if (conditional) {
      patternDepth = conditionalPatternDepth(patternDepth, character, started ? text[index - 1] : undefined, regexOperand);
      if (patternDepth < 0) {
        endWord(index);
        wordStart = index;
        value = character;
        started = true;
        endWord(index + 1);
        continue;
      }
    }
    if ((character === " " || character === "\t" || character === "\r") && patternDepth === 0) {
      endWord(index);
      continue;
    }
    if (conditional && isOperatorStart(character)) {
      // Conditional control operators separate operands, never commands.
      if (!regexOperand && patternDepth === 0 && (character === "&" || character === "|")) {
        endWord(index);
        continue;
      }
      // Only substitutions above introduce executable children in [[ ... ]].
      value += character;
      started = true;
      continue;
    }
    if (cases.at(-1) === "pattern" && value === "esac" && !quoted && isOperatorStart(character)) endWord(index);
    if (inShellCasePattern(cases.at(-1))) {
      if (character === ")") {
        endCommand(index);
        cases[cases.length - 1] = "body";
      } else if (character === "(" && !started) {
        cases[cases.length - 1] = "pattern-data";
      } else if (character === "|" || character === "\n") endWord(index);
      else {
        value += character;
        started = true;
      }
      continue;
    }
    const armEnd = cases.at(-1) === "body" && character === ";" ? shellCaseTerminator(text, index) : 0;
    if (armEnd) {
      endCommand(index);
      cases[cases.length - 1] = "pattern";
      index += armEnd - 1;
      continue;
    }
    if (started && (character === "<" || character === ">") && startsFileRedirect(text, wordStart, index, character)) {
      endWord(index);
      wordStart = index;
    }
    if (isOperatorStart(character)) {
      if (children !== undefined && !arithmetic && character === "(" && !started
        && command.every(/** Only shell control words can precede a standalone subshell. */ (token) => ["if", "then", "else", "do", "!"].includes(token.value))) {
        /** Standalone child groups are isolated only for lexical-state consumers. */
        const child = readSubstitution(text, index, 1);
        nested.push({ start: index, end: child.end, text: child.inner, arithmetic: text[index + 1] === "(", subshell: true });
        index = child.end - 1;
        endCommand(index);
        continue;
      }
      // `{` and `}` are reserved WORDS, not metacharacters: they delimit a
      // brace group only as a complete standalone word in command position.
      // A brace embedded in a larger word (`xargs -I{}`) is a literal, and a
      // brace paired with no boundary (`{}`) is the literal word `{}` rather
      // than an empty brace group -- treating the `{` as a command separator
      // there shattered `xargs -I{}` into `xargs -I` and an empty group,
      // leaving the named publisher `npm` as a separate command with no
      // wrapper prefix and no literal `publish`, so the spawning wrapper
      // escaped the audit. A brace is an operator only at a word start
      // followed by a real metacharacter or whitespace, never by another brace.
      // The other operator characters are metacharacters that always end a word.
      if (character === "{" || character === "}") {
        if (started || !isBraceBoundary(text[index + 1]) || !isReleaseGroupBrace(character, command)) {
          value += character;
          if (!started) startsQuoted = false;
          started = true;
          continue;
        }
      }
      if (isCombinedOutputRedirect(text, index)) {
        endWord(index);
        wordStart = index;
        value = character;
        started = true;
        continue;
      }
      // Keep descriptor duplication and clobber redirections in the same
      // command. A quoted or escaped operator prefix cannot introduce them.
      if (isRedirectionSuffix(text, wordStart, index)) {
        value += character;
        started = true;
        continue;
      }
      endCommand(index);
      if (character === "|" && (text[index + 1] === "|" || text[index + 1] === "&")) index++;
      continue;
    }
    value += character;
    if (!started) startsQuoted = false;
    started = true;
  }
  endCommand(text.length);
  if (unterminated || conditional || arrayAssignment || cases.length > 0) commands.push([{ value: "$", quoted: false, unresolved: true, startsQuoted: false }]);

  if (arithmetic) commands.length = 0;
  if (children !== undefined) {
    children.push(...nested);
    return commands;
  }
  for (const body of nested) {
    const backquoted = text[body.start] === "`";
    const start = body.start + (backquoted ? 1 : 2);
    const end = body.end - Number(text[body.end - 1] === "`");
    const childSpans = !backquoted || text.slice(start, end) === body.text ? spans : undefined;
    const inner = scanShellCommands(body.text, depth + 1, body.arithmetic, undefined, childSpans, offset + start, pathnamePatterns);
    if (body.doubleQuoted) for (const words of inner) {
      if (words.some(word => /^\d*<<-?$/.test(shellRedirection(word)?.operator ?? ""))) nestedHeredocs.add(words);
    }
    commands.push(...inner);
  }
  const scanEvaluatorBody = (body: string) => scanShellCommands(joinContinuations(body), depth + 1, false,
    undefined, undefined, 0, pathnamePatterns);
  for (const found of [...commands]) {
    // A YAML key's value is shell text, and it may arrive as ONE quoted word:
    // `run: "npm publish"` leaves a single token holding the whole command, so
    // the value has to be re-scanned rather than read as a program name.
    // A leading `- ` list marker may sit before the key.
    const keyAt = found[0]?.value === "-" ? 1 : 0;
    const key = found[keyAt];
    const bodyToken = found[keyAt + 1];
    const quotedBody = bodyToken?.quoted === true && /[\s;&|]/.test(bodyToken.value);
    if (key !== undefined && !key.startsQuoted && quotedBody && /^[A-Za-z_][A-Za-z0-9_-]*:$/.test(key.value)) {
      const body = found.slice(keyAt + 1).map((token) => token.value).join(" ");
      if (body.length > 0) commands.push(...scanEvaluatorBody(body));
    }
    // Every reading, not just the first: `sudo -u root bash -c '…'` resolves to
    // `root` on the primary reading, so recursing only there never reaches the
    // evaluator at all.
    for (const candidate of commandCandidates(found)) {
      const name = commandName(candidate);
      if (name === undefined || !isShellEvaluator(name)) continue;
      const words = candidate.slice(1).map((argument) => argument.value);
      // The shell joins an evaluator's words with a space and evaluates the
      // result, so `eval "npm pub" "lish"` runs a publish that scanning each
      // argument alone never sees. The join keeps the OPTION words too: drop
      // them and `eval "npm" "publish" "--provenance"` reconstructs as an
      // unattested publish and fails a workflow that is in fact attested.
      const bodies = new Set([...words.filter((word) => !word.startsWith("-")), words.join(" ")]);
      for (const body of bodies) {
        commands.push(...scanEvaluatorBody(body));
      }
    }
  }
  return commands;
}

/** Keep ! followed by a subshell readable as shell control when extglob may be off. */
function couldStartNegatedSubshell(command: ShellCommand): boolean {
  let timeOptions = false;
  const prefix = command.filter(word => {
    const raw = releaseShellWordSource(word);
    if (raw === "time") { timeOptions = true; return false; }
    if (timeOptions && (raw === "-p" || raw === "--")) return false;
    timeOptions = false;
    return true;
  });
  return isReleaseCompoundStart(prefix);
}

/**
 * Protect lexical child state from parent structural scans and expansion.
 *
 * The shared scanner supplies the exact substitution boundaries. Neutral
 * placeholders preserve outer unresolved words and line indexing. Callers
 * audit each returned child independently; inherited bindings are unproven.
 */
export function isolateShellChildren(source: string, depth = 0, arithmetic = false): { parent: string; children: ShellChildRegion[] } {
  const text = joinContinuations(source);
  /** Direct lexical children; nested children are inspected by the caller. */
  const children: ShellChildRegion[] = [];
  scanShellCommands(text, depth, arithmetic, children);
  /** Parent shell source with neutral child placeholders. */
  let parent = "";
  /** First unrendered source character, advancing monotonically. */
  let offset = 0;
  for (const child of children) {
    /** Keep physical line indexing after removing the child's structural effects. */
    const newlines = text.slice(child.start, child.end).match(/\n/g)?.join("") ?? "";
    parent += text.slice(offset, child.start) + (child.subshell === true ? "(:)" : child.arithmetic ? "$((0))" : "$(:)") + newlines;
    offset = child.end;
  }
  parent += text.slice(offset);
  return { parent: arithmetic ? "" : parent, children };
}

/**
 * Drop redirections from argv. Match the operator first so only a bare
 * operator consumes a separate target, even when a joined target is numeric.
 *
 * @param command - One simple command's tokens.
 * @returns The command without its redirections.
 */
export function withoutRedirections(command: ShellCommand): ShellCommand {
  const kept: ShellCommand = [];
  for (let index = 0; index < command.length; index += 1) {
    const token = command[index]!;
    const redirect = shellRedirection(token);
    if (!redirect) kept.push(token);
    else if (!redirect.joined) index += 1;
  }
  return kept;
}

/** The index of a command's program word and whether a spawning wrapper precedes it. */
interface PrefixScan {
  /** The index past the consumed prefix, or the command's length when there is none. */
  readonly index: number;
  /** How a spawning wrapper can change the eventual argv. */
  readonly input?: "append" | "substitute";
  /** Whether the remainder is lookup data, not candidate executable argv. */
  readonly lookup?: true;
}

/** Prefix state at an option whose next word might be its operand. */
interface PrefixCursor {
  index: number;
  input?: PrefixScan["input"];
  sawPrefix: boolean;
  lastPrefix?: string;
}

/**
 * Walk the words that precede the program a command runs.
 *
 * Three kinds of word are not the program: a leading `NAME=value` assignment, a
 * wrapper listed in `COMMAND_PREFIXES`, and -- only once a wrapper has been
 * seen -- that wrapper's own options. The last rule is what reaches the publish
 * in `npx --yes npm publish`; it stays behind the wrapper condition so that a
 * command whose own first word is an option is still reported as written rather
 * than silently re-pointed at one of its arguments.
 *
 * An option's separate value is skipped only when the prefix that introduced it
 * is known to take one -- see {@link PREFIX_OPTIONS_WITH_OPERAND}, which is
 * keyed by prefix because the same spelling differs by command (`sudo -u` takes
 * a user, `env -u` a variable name, `nice -n` a number). Leaving a known
 * operand in place let it be read as the program: `env -u parallel npm
 * --version` set the spawning-wrapper flag from `parallel`, which is `-u`'s
 * operand rather than a command, and audited `npm --version` as a publish.
 *
 * The value of an option NOT in that map is still left in place, because
 * guessing wrong about an unknown option would move the reported program.
 * The audit can also continue from the cursor that consumes that value.
 *
 * A {@link SPAWNING_WRAPPERS} wrapper (`xargs`, `parallel`) is consumed like any
 * other prefix but also flagged: the program it names draws its arguments from
 * stdin or a file rather than the command line, so a literal `publish` word is
 * never present. That flag is what lets an auditor treat the argument list as
 * unresolved without a parallel mechanism -- the prefix walk already knows the
 * wrapper class.
 *
 * @param command - One simple command's tokens.
 * @param preserveBunRun - Keep Bun script execution available to package-script callers.
 * @param cursor - Resume just after a possible wrapper option operand.
 * @param offer - Save the other reading of an unknown option.
 * @returns The program index and whether a spawning wrapper was consumed.
 */
function scanCommandPrefix(command: ShellCommand, preserveBunRun = false, cursor?: PrefixCursor, offer?: (reading: PrefixCursor) => void): PrefixScan {
  let { index, sawPrefix, input, lastPrefix } = cursor ?? { index: 0, sawPrefix: false };
  while (index < command.length) {
    const token = command[index]!;
    if (isShellAssignment(token, lastPrefix === "env")) {
      index += 1;
      continue;
    }
    const base = basename(token.value);
    if (SPAWNING_WRAPPERS.has(base)) {
      input = base === "parallel" || input === "substitute" ? "substitute" : "append";
      sawPrefix = true;
      lastPrefix = base;
      index += 1;
      continue;
    }
    // A command lookup consumes its operands as names. Only the execution
    // form of the builtin is a wrapper around the next program.
    if (base === "command") {
      let option = index + 1;
      while (command[option]?.value === "-p") option += 1;
      if (/^-p*[vV][pvV]*$/.test(command[option]?.value ?? "")) return { index, input, lookup: true };
    }
    if (COMMAND_PREFIXES.has(base)) {
      sawPrefix = true;
      lastPrefix = base;
      index += 1;
      continue;
    }
    const second = command[index + 1];
    // BusyBox selects its shell with an applet operand. Consume only the
    // router so sh/ash remains the evaluator, including its -c payload.
    if (base === "busybox" && (second?.value === "sh" || second?.value === "ash")) {
      sawPrefix = true;
      index += 1;
      continue;
    }
    if (base.toLowerCase() === "call" && second && npmLauncher(second)) {
      sawPrefix = true;
      index += 1;
      continue;
    }
    if (second !== undefined && TWO_WORD_PREFIXES.get(base)?.has(second.value) === true
      && !(preserveBunRun && base === "bun" && second.value === "run")) {
      sawPrefix = true;
      lastPrefix = base;
      index += 2;
      continue;
    }
    if (sawPrefix && (!token.startsQuoted || lastPrefix === "timeout" || lastPrefix === "exec") && token.value.startsWith("-")) {
      // Consume the option's operand too when the prefix that introduced it
      // takes one, so the operand is never mistaken for the program. `env -u
      // parallel npm --version` must not read `parallel` as a spawning wrapper.
      index += 1;
      const replacement = lastPrefix === "xargs" && /^(?:-I(.*)|-i(.*)|--replace(?:=(.*))?)$/u.exec(token.value);
      if (replacement) {
        const separate = token.value === "-I";
        const marker = separate ? command[index++]?.value : replacement[1] || replacement[2] || replacement[3] || "{}";
        if (marker && command.slice(index).some(word => word.value.includes(marker))) input = "substitute";
      } else if (lastPrefix !== undefined && PREFIX_OPTIONS_WITH_OPERAND.get(lastPrefix)?.has(token.value) === true) {
        index += 1;
      } else if (lastPrefix && token.value !== "--" && !token.value.includes("=") && !RELEASE_WRAPPERS[lastPrefix]?.test(token.value)) {
        offer?.({ index: index + 1, input, sawPrefix, lastPrefix });
      }
      continue;
    }
    // timeout consumes one positional duration after its options, then the
    // command begins. The duration can itself come from a shell expansion.
    if (lastPrefix === "timeout") {
      lastPrefix = undefined;
      index += 1;
      continue;
    }
    // The YAML `run` key carries executable shell text as its value:
    // `run: npm publish` runs npm, and reading `run:` as the program audits
    // nothing. No other key is consumed: treating metadata such as
    // `node-version: ${{ matrix.node-version }}` as shell would turn its value
    // into a phantom unresolved command position. A list marker may precede
    // the run key on the same line: `- run: npm publish`.
    if (index === 0 && !token.startsQuoted && token.value === "-") {
      sawPrefix = true;
      index += 1;
      continue;
    }
    if (index <= 1 && !token.startsQuoted && token.value === "run:") {
      sawPrefix = true;
      index += 1;
      continue;
    }
    return { index, input };
  }
  return { index, input };
}

/**
 * Mask quoted and escaped text, so only braces and globs the shell can expand remain.
 * `'echo {a,b}'` masks to `x`, whereas `{echo,npm}' ci'` keeps its brace group.
 */
function expansionSkeleton(raw: string): string {
  let skeleton = "";
  for (let index = 0; index < raw.length; index++) {
    const character = raw[index];
    if (character === "\\") { skeleton += "x"; index++; }
    else if (character === "'") {
      const close = raw.indexOf("'", index + 1);
      skeleton += "x"; index = close < 0 ? raw.length : close;
    } else if (character === '"') {
      let close = index + 1;
      while (close < raw.length && raw[close] !== '"') close += raw[close] === "\\" ? 2 : 1;
      skeleton += "x"; index = close;
    } else skeleton += character;
  }
  return skeleton;
}

/**
 * Check for shell expansions that can change argv before npm sees it.
 * The shared tokenizer leaves brace and pathname expansion to the caller.
 */
export function npmShellWordMaySplit(token: ShellToken, raw = releaseShellWordSource(token) ?? ""): boolean {
  if (shellWordMayExpandToMultiple(token) || (token.unresolved && !token.quoted)) return true;
  if (!/[*?{[(]/.test(raw)) return false;
  const skeleton = expansionSkeleton(raw);
  if (/[*?]|[+@!]\(/.test(skeleton)) return true;
  const bracket = skeleton.indexOf("[");
  if (bracket !== -1 && skeleton.indexOf("]", bracket + 1) !== -1) return true;
  const probe: ShellToken = { ...token };
  recordBraceExpansion(probe, skeleton);
  return hasBraceExpansion(probe);
}

/** Identify native npm programs and decoded Windows command launchers. */
export function npmLauncher(word: ShellToken): "npm" | "npx" | undefined {
  const raw = releaseShellWordSource(word);
  const windowsPath = raw && word.startsQuoted && /^["'](?:[a-z]:\\|\\\\)/iu.test(raw)
    ? raw.slice(1, -1) : word.value;
  const name = /\.cmd$/iu.test(windowsPath) ? windowsPath.split(/[\\/]/u).at(-1)?.slice(0, -4).toLowerCase()
    : basename(word.value);
  return name === "npm" || name === "npx" ? name : undefined;
}

/** Read npm through its real argv boundary, retaining shell-word metadata by index. */
export function npmShellInvocation(command: ShellCommand) {
  const program = command[0] && npmLauncher(command[0]);
  if (!program) return undefined;
  const args = command.slice(1);
  return { program, ...classifyNpmArgv(program, args.map((word, argumentIndex) => ({
    value: word.value,
    argumentIndex,
    unresolved: word.unresolved,
    maySplit: npmShellWordMaySplit(word),
  }))) };
}

/** Recover the child argv only when the npm invocation and its boundary are proved. */
function npmChildCommand(argv: ShellCommand, npm: ReturnType<typeof npmShellInvocation>, input: PrefixScan["input"]): ShellCommand | undefined {
  if (!npm?.child || npm.ambiguous || npm.verb?.unresolved || npm.call || npm.childUnresolved ||
    (input && (input === "substitute" || !npm.endOfOptions || !npm.child.length))) return undefined;
  const child = npm.child.map(({ argumentIndex, value }) => {
    const word = argv[argumentIndex + 1]!;
    return word.value === value ? word : { ...word, value };
  });
  const executable = child[0];
  if (executable && /^npm@[^/]+$/.test(basename(executable.value))) {
    child[0] = { ...executable, value: "npm" };
  }
  return child;
}

/** Unwrap npm runners only when their executable boundary can be proved. */
function scanExecutable(command: ShellCommand, preserveBunRun = false): ShellCommand {
  const scan = scanCommandPrefix(command, preserveBunRun);
  const argv = command.slice(scan.index);
  const child = npmChildCommand(argv, npmShellInvocation(argv), scan.input);
  return child ? scanExecutable(child, preserveBunRun) : argv;
}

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
export function commandName(input: ShellCommand): string | undefined {
  const token = scanExecutable(withoutRedirections(input))[0];
  return token === undefined ? undefined : basename(token.value);
}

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
export function commandCandidates(input: ShellCommand): ShellCommand[] {
  return commandReadings(input).map(({ argv }) => argv);
}

/** Keep wrapper state with each executable, including alternatives inside npm runners. */
export function commandReadings(input: ShellCommand): { argv: ShellCommand; input?: PrefixScan["input"] }[] {
  const readings: { argv: ShellCommand; input?: PrefixScan["input"] }[] = [];
  const seen = new Set<string>();
  const append = (argv: ShellCommand, input: PrefixScan["input"]) => {
    const key = JSON.stringify([input, argv]);
    if (seen.has(key)) return;
    seen.add(key);
    readings.push({ argv, input });
  };
  const visit = (command: ShellCommand, inheritedInput?: PrefixScan["input"]): void => {
    const pending: (PrefixCursor | undefined)[] = [undefined];
    const visited = new Set<string>();
    for (const cursor of pending) {
      const { index: start, lookup, input: wrapperInput } = scanCommandPrefix(command, false, cursor, alternative => {
        const key = JSON.stringify(alternative);
        if (visited.has(key)) return;
        visited.add(key);
        pending.push(alternative);
      });
      const argv = command.slice(start);
      if (!argv.length) continue;
      const input = wrapperInput ?? inheritedInput;
      const npm = npmShellInvocation(argv);
      const child = npmChildCommand(argv, npm, input);
      if (child) visit(child, input);
      else append(argv, input);
      if (cursor || lookup || npm || start === 0) continue;
      // Preserve the legacy foreign-program fallback. Npm candidates come
      // only from the actual prefix readings above.
      for (let index = start + 1; index < command.length; index++) {
        if (command[index]!.value.startsWith("-")) continue;
        const remaining = command.slice(index);
        const reading = scanCommandPrefix(remaining);
        if (npmShellInvocation(remaining.slice(reading.index))) break;
        append(remaining, input);
      }
    }
  };
  visit(withoutRedirections(input));
  return readings;
}

/** Read the first executable command, retaining Bun's run subcommand so callers can resolve scripts. */
export function packageScriptCommand(input: ShellCommand): ShellCommand | undefined {
  const argv = scanExecutable(withoutRedirections(input), true);
  return argv.length ? argv : undefined;
}

/** Canonical release wrappers and the option spellings that take no separate operand. */
const RELEASE_WRAPPERS: Readonly<Record<string, RegExp>> = {
  timeout: /^(?:--(?:foreground|preserve-status|verbose)|-[pv])$/,
  nice: /^-\d+$/,
  env: /^(?:-i|--ignore-environment)$/,
  command: /^-p$/,
  exec: /^-[cl]+$/,
  stdbuf: /^-[ioe].+$/,
  time: /^-p$/,
  npx: /^(?:-y|--yes|--no-install)$/,
  bunx: /^(?:--bun|--no-install)$/,
  npm: /^(?:-y|--yes)$/,
};

/** Options that can select a project other than the release hook's own manifest. */
export const RELEASE_PROJECT_OPTION = /^(?:-[Cw]|--(?:prefix|cwd|dir|chdir|filter|workspace|(?:no-)?workspaces|(?:no-)?include-workspace-root)(?:=|$))/;

/** Environment names whose values can change npm or the generator's behavior. */
export const RELEASE_CONTEXT_VARIABLE = /^(?:npm_config_[\w-]+|pm_\w+)(?=\+?=|$)/i;

/** A context change discovered at a wrapper, runner, or shell boundary. */
export interface ReleaseContextChange {
  /** The option or command to name in the refusal. */
  construct: string;
  /** The command can select a manifest beyond the one available to the resolver. */
  directory?: boolean;
}

/** Locate a release command using only wrappers with explicit argv boundaries. */
export function releaseHookCommand(input: ShellCommand, context?: ReleaseContextChange[], assignments?: ShellToken[]): ShellCommand | undefined {
  const words = withoutRedirections(input);
  let i = 0;
  while (words[i]?.releaseKeyword) i++;
  while (i < words.length && isShellAssignment(words[i])) {
    const assignment = words[i++];
    assignments?.push(assignment);
    const variable = RELEASE_CONTEXT_VARIABLE.exec(assignment.value)?.[0];
    if (variable) context?.push({ construct: variable + " assignment" });
  }
  while (i < words.length) {
    const token = words[i];
    const name = basename(token.value);
    const pair = (name === "npm" && words[i + 1]?.value === "exec") || (name === "bun" && words[i + 1]?.value === "x");
    const wrapper = pair && name === "bun" ? "bunx" : name;
    if (!Object.hasOwn(RELEASE_WRAPPERS, wrapper) || (name === "npm" && !pair) || token.unresolved) break;
    const start = i;
    i += pair ? 2 : 1;
    while (i < words.length && words[i].value.startsWith("-")) {
      const flag = words[i++].value;
      if (flag === "--") break;
      if ((wrapper === "env" || wrapper === "npm" || wrapper === "npx" || wrapper === "bunx") && RELEASE_PROJECT_OPTION.test(flag)) {
        context?.push({ construct: (wrapper === "npm" ? "npm exec" : wrapper) + " " + flag, directory: true });
        return words.slice(start);
      }
      if ((wrapper === "env" && /^(?:-$|-[iu]|--(?:ignore-environment|unset)(?:=|$))/.test(flag))
        || (wrapper === "exec" && RELEASE_WRAPPERS.exec.test(flag) && flag.includes("c"))) {
        context?.push({ construct: wrapper + " " + flag });
      }
      const options = PREFIX_OPTIONS_WITH_OPERAND.get(wrapper);
      if (options?.has(flag)) i++;
      else if (!options?.has(flag.split("=")[0]) && !RELEASE_WRAPPERS[wrapper].test(flag)) return words.slice(start);
    }
    if (wrapper === "env") {
      while (i < words.length && isShellAssignment(words[i], true)) {
        const assignment = words[i++];
        assignments?.push(assignment);
        const variable = RELEASE_CONTEXT_VARIABLE.exec(assignment.value)?.[0];
        if (variable) context?.push({ construct: "env " + variable + " assignment" });
      }
    }
    if (wrapper === "timeout") i++;
  }
  return i < words.length ? words.slice(i) : undefined;
}

/**
 * List a command's arguments -- everything after its program name.
 *
 * @param command - One simple command's tokens.
 * @returns The argument tokens, in order.
 */
export function commandArguments(input: ShellCommand): ShellToken[] {
  return scanExecutable(withoutRedirections(input)).slice(1);
}

/** A tracked file's path and contents. */
export interface SourceFile {
  /** Repository-relative path. */
  file: string;
  /** File contents. */
  text: string;
}

/** Shell quoting and word position carried across physical source lines. */
interface ShellLineState {
  /** The quote that still surrounds the next character. */
  quote: string;
  /** A hash begins a comment at an unquoted word boundary. */
  wordStart: boolean;
  /** A dollar before a removed newline can introduce a substitution. */
  pendingDollar?: boolean;
  /** An open substitution has its own command quotes and parenthesis depth. */
  substitutions: Array<{ quote: string; wordStart: boolean; depth: number }>;
}

/** Read source quoting before deciding whether a last backslash joins the next line. */
function joinsShellSourceLine(line: string, state: ShellLineState): boolean {
  let current = state.substitutions.at(-1) ?? state;
  if (state.pendingDollar) line = "$" + line;
  state.pendingDollar = false;
  for (let index = 0; index < line.length; index++) {
    const character = line[index];
    if (character === "\\" && current.quote !== "'") {
      if (index === line.length - 1) return true;
      if (!current.quote || isDoubleQuotedShellEscape(line[index + 1])) index++;
      current.wordStart = false;
    } else if (character === "$" && current.quote !== "'" && index + 2 === line.length && line[index + 1] === "\\") {
      state.pendingDollar = true;
      return true;
    } else if (character === "$" && line[index + 1] === "(" && current.quote !== "'") {
      current.wordStart = false;
      const nested = { quote: "", wordStart: true, depth: 1 };
      state.substitutions.push(nested);
      current = nested;
      index++;
    } else if (character === current.quote) {
      current.quote = "";
      current.wordStart = false;
    } else if (!current.quote) {
      if (character === "#" && current.wordStart) break;
      if (character === "'" || character === '"') current.quote = character;
      const nested = state.substitutions.at(-1);
      if (nested && character === "(") nested.depth++;
      if (nested && character === ")" && --nested.depth === 0) {
        state.substitutions.pop();
        current = state.substitutions.at(-1) ?? state;
        continue;
      }
      current.wordStart = /[\s;&|<>()]/.test(character);
    }
  }
  current.wordStart = !current.quote;
  return false;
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
export function joinContinuations(text: string): string {
  return logicalShellSource(text).text;
}

/** Fold executable continuations once and map logical token positions to physical source. */
export function logicalShellSource(source: string): { text: string; offsets?: number[] } {
  if (!/\\\r?\n/.test(source)) return { text: source };
  const lines = source.split("\n");
  const states = heredocLineStates(lines);
  const offsets: number[] = [];
  let start = 0;
  const text = lines.map((line, index) => {
    const value = states[index].continued ? line.replace(/\\\r?$/, "") : line + (index + 1 < lines.length ? "\n" : "");
    for (let i = 0; i < value.length; i++) offsets.push(start + i);
    start += line.length + 1;
    return value;
  }).join("");
  offsets.push(source.length);
  return { text, offsets };
}

/**
 * A `run:` block-scalar header: the key, an indicator, and nothing else.
 *
 * YAML allows a block scalar to carry an explicit indentation indicator (a
 * digit `1`–`9`) alongside the chomping indicator (`+` or `-`), in either
 * order — `|2`, `|-2`, `|2-` are all valid. When present, the digit tells the
 * parser exactly how many spaces of indentation the content carries relative
 * to the parent key, so the scanner can strip that exact width instead of
 * inferring it from the first non-blank line. The capture group for the digit
 * is used by {@link dedentRunBlocks} to dedent precisely; without it the
 * content's YAML indentation would remain and a heredoc terminator would never
 * match at line start.
 */
const BLOCK_SCALAR_HEADER =
  /^([ \t]*)((?:-[ \t]+)*)("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[A-Za-z_][\w.-]*):[ \t]*([|>])(?:[+-]?([1-9])?[+-]?)?(?:[ \t]+#.*)?\r?$/;

/**
 * Decode a hex escape to its character, or `undefined` when it names no code point.
 *
 * `String.fromCodePoint` throws on a value above the Unicode maximum or on a
 * surrogate half. Inside the key decoder a throw would abort the entire
 * attestation scan, so a malformed escape would become a way to stop the gate
 * running rather than a key that simply is not `run`.
 *
 * @param hex - The escape's hex digits, or `undefined` when this alternative did not match.
 * @returns The decoded character, or `undefined` when there is nothing to decode.
 */
function codePoint(hex: string | undefined): string | undefined {
  if (hex === undefined) return undefined;
  const value = Number.parseInt(hex, 16);
  if (value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) return undefined;
  return String.fromCodePoint(value);
}

/**
 * Strip the quotes YAML allows around a mapping key.
 *
 * Executability is decided by comparing this to `run`, rather than by a second
 * matcher that only recognises the unquoted spelling. Two matchers that must
 * agree is exactly how `"run": |` came to be read as data by one and as a block
 * by the other - which hides a real publish in one direction and admits a
 * phantom one in the other.
 *
 * @param key - The key exactly as written, possibly quoted.
 * @returns The key without surrounding quotes.
 */
function unquoteKey(key: string): string {
  const quoted = /^(["'])(.*)\1$/u.exec(key);
  if (quoted === null) return key;
  const [, quote, body] = quoted as unknown as [string, string, string];
  // A single-quoted YAML scalar has exactly one escape: a doubled quote.
  if (quote === "'") return body.replaceAll("''", "'");
  // A double-quoted scalar supports the full escape set, so comparing the raw
  // text to `run` reads `"r\u0075n"` as data - and its body then never reaches
  // the shell scan, hiding a publish that GitHub Actions really does execute.
  // `\U` (eight hex digits) is part of the same escape set as `\u` and `\x`, and
  // leaving it undecoded reads an executable key as data - the same fail-open
  // in a third spelling. Matched before `\u` only because the alternation is
  // ordered; the two are distinct escapes, not case variants.
  return body.replace(
    /\\(?:U([0-9A-Fa-f]{8})|u([0-9A-Fa-f]{4})|x([0-9A-Fa-f]{2})|(.))/gu,
    (_match, wide?: string, unicode?: string, hex?: string, single?: string) => {
      // An escape may name a code point that does not exist. `fromCodePoint`
      // throws on those, and a throw here would abort the whole attestation
      // scan - turning a malformed key into a way to stop the gate running at
      // all. An unusable escape is left as written, which cannot equal `run`.
      const decoded = codePoint(wide ?? unicode ?? hex);
      if (decoded !== undefined) return decoded;
      if (wide !== undefined || unicode !== undefined || hex !== undefined) return _match;
      const simple: Record<string, string> = { n: "\n", t: "\t", r: "\r", "0": "\0", "\\": "\\", '"': '"', "/": "/" };
      return simple[single!] ?? single!;
    },
  );
}

/** Leading whitespace, which YAML never mixes between a block and its parent. */
const LEADING_WHITESPACE = /^[ \t]*/;

/** A line that is blank, including the carriage return a CRLF file leaves. */
const BLANK_LINE = /^[ \t\r]*$/;

/**
 * Apply YAML folding to the already-dedented body of a `>` block scalar.
 *
 * A folded block joins consecutive lines with a single space before the value
 * ever reaches the shell, so a publish whose `--provenance` sits on the next
 * line is one command by the time bash sees it. Scanning the lines separately
 * reads that flag as absent and refuses a release that is in fact attested.
 *
 * Folding stops at the two boundaries YAML honours: a blank line, which
 * becomes a line break, and a more-indented line, which is kept literally.
 *
 * @param lines - The block's body, already stripped of its block indentation.
 * @returns The body with foldable runs joined by single spaces.
 */
function foldScalarLines(lines: readonly string[]): string[] {
  const folded: string[] = [];
  let run: string[] = [];
  const flush = (): void => {
    if (run.length > 0) folded.push(run.join(" "));
    run = [];
  };
  for (const line of lines) {
    const literal = BLANK_LINE.test(line) || LEADING_WHITESPACE.exec(line)![0].length > 0;
    if (literal) {
      flush();
      folded.push(line);
      continue;
    }
    run.push(line.replace(/\r$/u, ""));
  }
  flush();
  return folded;
}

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
export function dedentRunBlocks(text: string): string {
  const lines = text.split("\n");
  const output: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const header = BLOCK_SCALAR_HEADER.exec(lines[index]!);
    if (header === null) {
      output.push(lines[index]!);
      index += 1;
      continue;
    }
    // The sequence-item marker is part of the parent node's indentation: in
    // `      - run: |4` the key sits at column 8, not 6, so the content the
    // indicator counts from starts at 12. Omitting the marker's width strips
    // two columns too few and leaves residual indentation, which is enough to
    // stop a heredoc terminator matching at the shell line start.
    const parentIndent = header[1]!.length + header[2]!.length;
    const executable = unquoteKey(header[3]!) === "run";
    const folded = header[4] === ">";
    // The block's indentation comes from its first non-blank line, so blank
    // lines between the header and the content decide nothing here.
    let content = index + 1;
    while (content < lines.length && BLANK_LINE.test(lines[content]!)) content += 1;
    // An explicit indentation indicator (e.g. `|2`) tells the YAML parser the
    // content is indented exactly that many spaces beyond the parent key, so
    // the scanner strips that exact width rather than guessing from the first
    // non-blank line — which matters when the content itself starts with extra
    // leading spaces that are data, not structural indentation.
    const explicitIndent = header[5] !== undefined ? parentIndent + Number(header[5]) : undefined;
    // Without an explicit indicator the block's indentation is learned from
    // its first non-blank line, as YAML itself learns it.
    const detected = content < lines.length ? LEADING_WHITESPACE.exec(lines[content]!)![0] : "";
    const indent = explicitIndent !== undefined ? " ".repeat(explicitIndent) : detected;
    // A header with no more-indented line after it holds an empty block: YAML
    // ends it immediately, and so does this scan.
    if (explicitIndent === undefined && indent.length <= parentIndent) {
      output.push(lines[index]!);
      index += 1;
      continue;
    }
    output.push(lines[index]!);
    index += 1;
    // Collect the body first. A non-executable block is emitted exactly as
    // written — it is data, and dedenting it would only make its contents
    // easier to mistake for shell — but it is still CONSUMED here so nothing
    // inside it is scanned as a header on the next pass.
    const body: string[] = [];
    while (index < lines.length) {
      const line = lines[index]!;
      // A blank line is block content YAML keeps as an empty line; anything
      // else must carry the block's own indentation to belong to it.
      if (!BLANK_LINE.test(line) && !line.startsWith(indent)) break;
      body.push(line);
      index += 1;
    }
    if (!executable) {
      // Replaced by blank lines rather than kept: the body of a non-`run`
      // block scalar is data GitHub Actions never executes, so a publish
      // written inside one is a phantom. Left in the text it is discovered as
      // a real invocation, and an attested phantom is enough to satisfy the
      // audit's non-vacuity guard — the exact shape that makes this gate read
      // as covered while something else publishes unattested. Blank lines keep
      // the line count, and with it every line-indexed scan downstream.
      output.push(...body.map(() => ""));
      continue;
    }
    const dedented = body.map((line) => (BLANK_LINE.test(line) ? line : line.slice(indent.length)));
    output.push(...(folded ? foldScalarLines(dedented) : dedented));
  }
  return output.join("\n");
}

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
export function bashArrayDeclarations(text: string): BashArrayDeclaration[] {
  const bare = new Uint32Array(text.length + 2);
  const single = new Uint32Array(text.length + 2);
  const double = new Uint32Array(text.length + 2);
  for (let index = text.length - 1; index >= 0; index -= 1) {
    const character = text[index]!;
    single[index] = character === "'" ? bare[index + 1]! : single[index + 1]!;
    double[index] = character === '"' ? bare[index + 1]!
      : character === "\\" ? double[index + 2]! : double[index + 1]!;
    if (character === ")") bare[index] = index + 1;
    else if (character === "(") bare[index] = 0;
    else if (character === "\\") bare[index] = bare[index + 2]!;
    else if (character === "'") bare[index] = single[index + 1]!;
    else if (character === '"') bare[index] = double[index + 1]!;
    else bare[index] = bare[index + 1]!;
  }

  const declarations: BashArrayDeclaration[] = [];
  let index = 0;
  while (index < text.length) {
    if ((index > 0 && !/\s/.test(text[index - 1]!)) || !/[A-Za-z_]/.test(text[index]!)) {
      index += 1;
      continue;
    }
    const start = index;
    index += 1;
    while (index < text.length && /[A-Za-z0-9_]/.test(text[index]!)) index += 1;
    if (text[index] !== "=" || text[index + 1] !== "(") continue;
    const body = index + 2;
    const end = bare[body]!;
    if (end === 0) continue;
    declarations.push({
      name: text.slice(start, index), value: text.slice(body, end - 1).replace(/\s+/g, " ").trim(), start, end,
    });
    index = end;
  }
  return declarations;
}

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
export function bashArrays(text: string): Map<string, string> {
  const arrays = new Map<string, string>();
  for (const declaration of bashArrayDeclarations(text)) {
    arrays.set(declaration.name, declaration.value);
  }
  return arrays;
}

/**
 * One assignment the shell performs, and the value it leaves behind when that
 * value can be read.
 *
 * An absent `value` is not "no assignment happened". It is the stronger
 * statement that the shell REPLACED the binding with something this scanner
 * cannot evaluate -- `FLAG=$OTHER`, `FLAG=$(cat file)`, a value carrying a
 * metacharacter the tokeniser would act on. The distinction exists because the
 * two states demand opposite handling: an unread assignment must retire the
 * previous binding, while a line that assigns nothing must leave it standing.
 */
interface ScalarAssignment {
  /** Name on the left of the `=`. */
  name: string;
  /** The literal the shell binds, or undefined when it cannot be read. */
  value?: string;
}

/** The tracked single- and double-quote state of one shell word scan. */
interface TrackedQuotes {
  single: boolean;
  double: boolean;
}

/** The next character of a shell word scan that quoting itself does not consume. */
interface NextBareChar {
  /** The processable character, or undefined when quoting consumes the rest of the line. */
  readonly char: string | undefined;
  /** The scan index of `char`, or past the line's end at end of line. */
  readonly index: number;
}

/**
 * Advance a shell word scan past the characters quoting itself consumes.
 *
 * A backslash outside single quotes consumes the character after it, and
 * each quote character toggles its own state while the other quote kind is
 * inactive; both loops that read shell words advance over exactly these
 * characters and read everything else themselves.
 *
 * @param quotes - The mutable quote state of the word scan.
 * @param line - The line being scanned.
 * @param index - The scan index to advance from.
 * @returns The first character quoting does not consume, and its index.
 */
function nextBareChar(quotes: TrackedQuotes, line: string, index: number): NextBareChar {
  while (index < line.length) {
    const char = line[index]!;
    if (char === "\\" && !quotes.single) {
      index += 2;
      continue;
    }
    if (char === "'" && !quotes.double) {
      quotes.single = !quotes.single;
      index += 1;
      continue;
    }
    if (char === '"' && !quotes.single) {
      quotes.double = !quotes.double;
      index += 1;
      continue;
    }
    return { char, index };
  }
  return { char: undefined, index };
}

/**
 * Parse the run of assignments a line opens with, reading each value that is a
 * fully literal shell word.
 *
 * Bash persists EVERY assignment of an assignment-only command, so
 * `NOOP=x FLAG=$(true)` binds both names -- and leaves `FLAG` empty, not at
 * whatever it held before. Reading only the first word missed the second and
 * left the earlier binding standing, which is the same fail-open this parse
 * exists to close, one word further along.
 *
 * The scan runs to the end of the assigned word even once the value is known to
 * be unreadable, because the word's end decides something independent of the
 * value: text after it makes this an environment prefix (`FLAG=x npm publish`),
 * which binds nothing in the parent shell, while nothing after it makes the
 * assignment persist. Returning early on the first `$` would conflate those.
 *
 * Command substitutions are tracked to their closing delimiter for the same
 * reason. A `;` or space inside `$( ... )` or backticks belongs to the
 * substitution, not to the enclosing command, so breaking on it would leave the
 * remainder looking like a trailing command and suppress the assignment event
 * entirely -- the precise shape whose suppression this parse exists to avoid.
 *
 * @param line - Text that may open with assignments.
 * @returns Every assignment the line's opening words make, in order; empty when
 *   it opens with none, or when a command word follows and makes them that
 *   command's environment rather than the shell's own bindings.
 */
function leadingAssignments(line: string): ScalarAssignment[] {
  const found: ScalarAssignment[] = [];
  let index = 0;
  let unterminated = false;
  for (;;) {
    const head = /^[ \t]*(?:(?:export|readonly|declare|typeset|local)(?:[ \t]+--?[A-Za-z0-9]*)*[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)=/.exec(line.slice(index));
    if (head === null) break;
    index += head[0].length;
    const start = index;
    const quotes: TrackedQuotes = { single: false, double: false };
    let backtick = false;
    let substitutionDepth = 0;
    let readable = true;
    for (; index < line.length; index += 1) {
      const next = nextBareChar(quotes, line, index);
      index = next.index;
      if (next.char === undefined) break;
      const char = next.char;
      // Inside single quotes bash resolves nothing: no substitution opens, no
      // delimiter closes, no separator ends the word.
      if (quotes.single) continue;
      if (char === "`") {
        backtick = !backtick;
        readable = false;
        continue;
      }
      if (char === "$" && line[index + 1] === "(") {
        substitutionDepth += 1;
        readable = false;
        index += 1;
        continue;
      }
      if (char === "$") readable = false;
      if (substitutionDepth > 0) {
        // A parenthesis inside quotes is literal text of the substituted
        // command, not its delimiter. Counting one would close the
        // substitution early and put the rest of the word outside it.
        if (!quotes.double) {
          if (char === "(") substitutionDepth += 1;
          else if (char === ")") substitutionDepth -= 1;
        }
        continue;
      }
      if (backtick) continue;
      // Inside double quotes a separator is part of the value.
      if (quotes.double) continue;
      if (/\s/.test(char) || char === ";") break;
      if (/[()]/.test(char)) readable = false;
    }
    if (quotes.single || quotes.double || backtick || substitutionDepth > 0) {
      // The word's own extent is a guess, so neither its value nor what follows
      // it can be read.
      readable = false;
      unterminated = true;
    }
    const raw = line.slice(start, index);
    found.push(readable ? { name: head[1]!, value: literalShellWord(raw) } : { name: head[1]! });
    if (unterminated) break;
  }
  // A word whose extent could not be found makes the "is a command word next"
  // question unanswerable. Reporting the assignments as unreadable retires the
  // names, which is the fail-closed reading; reporting none would leave a
  // replaced binding standing, the defect this whole parse exists to close.
  if (unterminated) return found.map((assignment) => ({ name: assignment.name }));
  const rest = line.slice(index).replace(/^[ \t]*/, "");
  // A word that is not an assignment makes every preceding one that command's
  // environment, which the parent shell never sees.
  if (!/^(?:[;#]|\r?$)/.test(rest)) return [];
  return found;
}

/**
 * A bound value the scanner may inline, or undefined when inlining it would
 * change what the command means.
 *
 * The scanner proves attestation by substituting a binding into the command
 * text and re-reading it. That is only sound while the substituted text is one
 * shell word. A value carrying an operator or delimiter is not: bash binds
 * `FLAG=--provenance\;` to the single literal word `--provenance;` and passes
 * that one unknown argument to npm, but inlining it produces text the tokeniser
 * splits at the `;`, leaving a clean `npm publish --provenance` and a phantom
 * second command. The publish then reads as attested by a flag npm never
 * received.
 *
 * The same characters the tokeniser treats as operators or structural
 * delimiters are therefore refused, after escapes and quotes have been
 * resolved: what matters is the text that would be re-tokenised, not the text
 * as written.
 *
 * @param value - A resolved assignment value, or undefined when the assignment
 *   was already unreadable.
 * @returns The value when it is safe to inline, otherwise undefined.
 */
function readableValue(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return /[$`"'(){};&|<>#]/u.test(value) ? undefined : value;
}

/**
 * Declaration builtins that prefix assignments without changing what is bound.
 *
 * `export E=eval`, `readonly E=eval`, `declare E=eval`, `typeset E=eval` and
 * `local E=eval` all bind `E` exactly as a bare `E=eval` does; the builtin only
 * adds properties such as export or immutability. A binding scan that stops at
 * the first non-assignment word therefore reads none of them, and the binding
 * is the evidence that later refuses `$E` as a routed evaluator. `local` and
 * `typeset` bind in a function scope in real shells, but recording that
 * conservatively in the enclosing scan is fail-closed, while skipping the
 * word leaves the binding invisible to every consumer of the scan.
 */
const DECLARATION_BUILTINS = new Set(["export", "readonly", "declare", "typeset", "local"]);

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
export function declarationPrefixLength(command: ShellCommand, start = 0): number {
  if (!DECLARATION_BUILTINS.has(command[start]?.value ?? "")) return 0;
  let end = start + 1;
  while (command[end]?.value.startsWith("-")) end += 1;
  return end - start;
}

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
export function scalarAssignmentEvents(segment: string): Map<string, string | undefined> {
  const assignments = new Map<string, string | undefined>();
  /** Append and indexed writes replace usable evidence with unprovable state. */
  const mutation = /^\s*(?:(?:then|do|else|export|declare|readonly|local)\s+)?([A-Za-z_][A-Za-z0-9_]*)(?:\+|\[[^\]\n]*\]\+?)=/u.exec(segment);
  if (mutation !== null) assignments.set(mutation[1]!, undefined);
  for (const opening of leadingAssignments(segment)) {
    assignments.set(opening.name, readableValue(opening.value));
  }
  if (segment.includes("$(") || segment.includes("`")) return assignments;
  const commands = tokenizeCommands(segment);
  const direct = commands.length === 1 ? commands[0] : undefined;
  if (direct !== undefined && direct.length > 1 && commandName(direct) === undefined) {
    // An assignment-only simple command persists every binding. In contrast,
    // the same words before a real command are only that command's environment
    // and must not enter the parent shell's scalar map.
    for (const token of direct) {
      const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u.exec(token.value);
      if (match === null) continue;
      const unreadable = token.startsQuoted || token.unresolved === true;
      assignments.set(match[1]!, unreadable ? undefined : readableValue(match[2]!));
    }
  }
  for (let commandIndex = 0; commandIndex < commands.length; commandIndex += 1) {
    const command = commands[commandIndex]!;
    let index = 0;
    const leadingControl = ["then", "do", "else"].includes(command[0]!.value);
    while (["then", "do", "else"].includes(command[index]?.value ?? "")) index += 1;
    index += declarationPrefixLength(command, index);
    const grouped = segment.trimStart().startsWith("(") || segment.trimStart().startsWith("{");
    if (!leadingControl && !grouped && commandIndex === 0) continue;
    const token = command[index];
    if (token === undefined || token.quoted || index !== command.length - 1) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u.exec(token.value);
    if (match === null) continue;
    assignments.set(match[1]!, readableValue(match[2]!));
  }
  return assignments;
}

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
export function literalScalarAssignments(segment: string): Map<string, string> {
  const literal = new Map<string, string>();
  for (const [name, value] of scalarAssignmentEvents(segment)) {
    if (value !== undefined) literal.set(name, value);
  }
  return literal;
}

/** Resolve the quote and escape rules of one substitution-free shell word. */
function literalShellWord(raw: string): string {
  let value = "";
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index]!;
    if (char === "'") {
      const close = raw.indexOf("'", index + 1);
      value += raw.slice(index + 1, close);
      index = close;
      continue;
    }
    if (char === '"') {
      index += 1;
      while (index < raw.length && raw[index] !== '"') {
        if (raw[index] === "\\" && /[$`"\\]/.test(raw[index + 1]!)) index += 1;
        value += raw[index]!;
        index += 1;
      }
      continue;
    }
    if (char === "\\") {
      value += raw[index + 1]!;
      index += 1;
      continue;
    }
    value += char;
  }
  return value;
}

/**
 * Find the heredocs one line opens, reading only positions the shell would
 * treat as source.
 *
 * A `<<EOF` written inside a comment or a quoted argument opens nothing. Matching
 * it anyway marked the following lines as heredoc body, and because a body is
 * skipped for binding, a real `unset` inside that phantom body was skipped too.
 * The discarded binding then survived and attested a publish the shell runs
 * unattested -- a bypass, reachable from nothing more than a comment mentioning
 * a heredoc. Quote state and the start of a comment are therefore tracked
 * before the operator is looked for.
 *
 * The delimiter itself may be any shell word, including numeric, punctuation,
 * concatenated quoted fragments, or backslash quoting. It is parsed through the
 * end of that word and quote removal produces the terminator Bash compares.
 *
 * `<<<` is a herestring and opens no body. It is rejected by refusing a match
 * whose operator is followed by a third `<`; the scan then steps past all three,
 * so the second and third cannot be read as an operator of their own.
 *
 * @param line - One source line, with continuations already joined.
 * @returns The heredocs opened, in the order bash will read their bodies.
 */
function heredocOpenersIn(line: string, quote: string): Array<{ delimiter: string; stripTabs: boolean; expand: boolean }> {
  const openers: Array<{ delimiter: string; stripTabs: boolean; expand: boolean }> = [];
  let single = quote === "'";
  let double = quote === '"';
  let arithmeticDepth = 0;
  let wordStart = quote === "";
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index]!;
    if (arithmeticDepth > 0) {
      if (character === "(") arithmeticDepth += 1;
      if (character === ")") arithmeticDepth -= 1;
      continue;
    }
    if (character === "\\" && !single) {
      wordStart = false;
      index += 1;
      continue;
    }
    if (character === "'" && !double) {
      wordStart = false;
      single = !single;
      continue;
    }
    if (character === '"' && !single) {
      wordStart = false;
      double = !double;
      continue;
    }
    if (!single && character === "$" && line[index + 1] === "(" && line[index + 2] === "(") {
      arithmeticDepth = 2;
      wordStart = false;
      index += 2;
      continue;
    }
    if (!single && !double && character === "(" && line[index + 1] === "(") {
      arithmeticDepth = 2;
      wordStart = true;
      index += 1;
      continue;
    }
    if (single || double) continue;
    // A `#` opens a comment only at the start of a word, which is how bash
    // reads it: `foo#bar` is one word, not a command and a comment.
    if (character === "#" && wordStart) break;
    wordStart = /[\s;&|<>()]/.test(character);
    if (character !== "<" || line[index + 1] !== "<") continue;
    if (line[index + 2] === "<") {
      // A herestring. Step past all three so the pair inside it is not read as
      // an operator on the next iteration.
      index += 2;
      continue;
    }
    let cursor = index + 2;
    const stripTabs = line[cursor] === "-";
    if (stripTabs) cursor += 1;
    while (line[cursor] === " " || line[cursor] === "\t") cursor += 1;
    let delimiter = "";
    let delimiterQuote: "'" | '"' | undefined;
    let consumed = false;
    let quoted = false;
    for (; cursor < line.length; cursor += 1) {
      const part = line[cursor]!;
      if (part === "\\" && delimiterQuote !== "'"
        && (delimiterQuote === undefined || isDoubleQuotedShellEscape(line[cursor + 1] ?? ""))) {
        const escaped = line[cursor + 1];
        if (escaped === undefined) break;
        delimiter += escaped;
        consumed = true;
        quoted = true;
        cursor += 1;
        continue;
      }
      if ((part === "'" || part === '"') && (delimiterQuote === undefined || delimiterQuote === part)) {
        delimiterQuote = delimiterQuote === undefined ? part : undefined;
        consumed = true;
        quoted = true;
        continue;
      }
      if (delimiterQuote === undefined && (/\s/.test(part) || /[;&|<>]/.test(part))) break;
      delimiter += part;
      consumed = true;
    }
    if (!consumed || delimiterQuote !== undefined) continue;
    openers.push({ delimiter, stripTabs, expand: !quoted });
    wordStart = false;
    index = cursor - 1;
  }
  return openers;
}

/** Per-line heredoc body classification state. */
interface HeredocLineState {
  /** The executable line joins the next physical line. */
  continued?: boolean;
  /** The line is body data or a terminator, not parent-shell source. */
  body: boolean;
  /** The shell expands substitutions on this body-data line. */
  expand: boolean;
}

/** Classify heredoc body lines while retaining delimiter quote behavior. */
function heredocLineStates(lines: string[]): HeredocLineState[] {
  const states: HeredocLineState[] = lines.map(() => ({ body: false, expand: false }));
  const text = lines.join("\n");
  const pending: ReturnType<typeof heredocOpenersIn> = [];
  const state: ShellLineState = { quote: "", wordStart: true, substitutions: [] };
  let offset = 0;
  for (let index = 0; index < lines.length;) {
    const delimiter = pending[0];
    const quote = state.quote;
    const line = readShellLogicalLine(text, offset, delimiter
      ? value => delimiter.expand && hasShellContinuation(value)
      : value => joinsShellSourceLine(value, state));
    offset = line.end;
    if (delimiter) {
      const candidate = delimiter.stripTabs ? line.value.replace(/^\t+/, "") : line.value;
      const terminator = candidate === delimiter.delimiter;
      states.fill({ body: true, expand: delimiter.expand && !terminator }, index, index + line.lines);
      if (terminator) pending.shift();
    } else {
      for (let i = 1; i < line.lines; i++) states[index + i - 1].continued = true;
      pending.push(...heredocOpenersIn(line.value, quote));
    }
    index += line.lines;
  }
  return states;
}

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
export function heredocBodyLines(lines: string[]): boolean[] {
  return heredocLineStates(lines).map((state) => state.body);
}

/**
 * Report body-data lines on which Bash performs parameter expansion.
 *
 * Quote removal still applies to every delimiter, but quoting any part of that
 * delimiter suppresses expansion in its body. Terminator lines never expand.
 *
 * @param lines - The file's lines, with continuations already joined.
 * @returns One flag per line, true only for expandable heredoc body data.
 */
export function heredocExpansionLines(lines: string[]): boolean[] {
  return heredocLineStates(lines).map((state) => state.expand);
}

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
export function unsetNames(command: ShellCommand): string[] {
  const words = withoutRedirections(command);
  let commandIndex = 0;
  while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[commandIndex]?.value ?? "")) commandIndex += 1;
  if (words[commandIndex]?.value === "command") {
    commandIndex += 1;
    while (words[commandIndex]?.value.startsWith("-")) commandIndex += 1;
  } else if (words[commandIndex]?.value === "builtin") {
    commandIndex += 1;
  }
  if (words[commandIndex]?.value !== "unset") return [];
  const names: string[] = [];
  for (const token of words.slice(commandIndex + 1)) {
    if (token.value === "-f") return [];
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(token.value)) continue;
    names.push(token.value);
  }
  return names;
}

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
export function segmentShellLine(line: string): string[] {
  const segments: string[] = [];
  let value = "";
  let quote: "'" | '"' | undefined;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index]!;
    if (character === "\\" && quote !== "'") {
      value += character + (line[index + 1] ?? "");
      index += 1;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = quote === undefined ? character : quote === character ? undefined : quote;
      value += character;
      continue;
    }
    if (quote === undefined && character === "#"
      && (index === 0 || /[\s;&|()]/.test(line[index - 1]!))) {
      value += line.slice(index);
      break;
    }
    if (quote === undefined && (character === ";" || character === "&" || character === "|")) {
      if (value !== "") segments.push(value);
      const doubled = line[index + 1] === character && character !== ";";
      segments.push(doubled ? character + character : character);
      if (doubled) index += 1;
      value = "";
      continue;
    }
    value += character;
  }
  if (value !== "") segments.push(value);
  return segments;
}

/**
 * Strip quoted spans and a trailing comment, leaving the line's shell syntax.
 *
 * @param line - One already-continuation-joined source line.
 * @returns The line's unquoted characters, comment removed.
 */
function unquotedText(line: string): string {
  let bare = "";
  const quotes: TrackedQuotes = { single: false, double: false };
  for (let index = 0; index < line.length; index += 1) {
    const next = nextBareChar(quotes, line, index);
    index = next.index;
    if (next.char === undefined) break;
    if (quotes.single || quotes.double) continue;
    if (next.char === "#" && (next.index === 0 || /\s/u.test(line[next.index - 1]!))) break;
    bare += next.char;
  }
  return bare;
}

/** Block openers and closers, matched as words outside quotes. */
const BLOCK_OPENERS = /(?:^|[\s;&|(])(?:if|for|while|until|case|select)(?=[\s;&|]|$)/gu;
const BLOCK_CLOSERS = /(?:^|[\s;&|])(?:fi|done|esac)(?=[\s;&|)]|$)/gu;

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
export function caseDepthChange(line: string): number {
  const bare = unquotedText(line);
  return (bare.match(/(?:^|[\s;&|(])case(?=[\s;&|]|$)/gu) ?? []).length
    - (bare.match(/(?:^|[\s;&|])esac(?=[\s;&|)]|$)/gu) ?? []).length;
}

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
export function startsEnclosingCaseArm(line: string): boolean {
  const bare = unquotedText(line);
  // A segment opens the `case` whose first arm it also carries only when it
  // BEGINS with the `case` keyword. That is an anchored test with one bounded
  // quantifier and a literal between it and the next - no adjacency, so no
  // polynomial overlap. An earlier attempt matched the full `case <word> in`
  // shape anywhere in the segment; CodeQL flagged it as a high-severity ReDoS,
  // and it bought nothing this does not.
  //
  // The trailing whitespace matters: `case)` is an arm whose PATTERN is the
  // word `case`, not an opener.
  // A brace group may precede the keyword (`{ case "$X" in ...`). Braces are
  // unambiguous here - `{` is never an arm pattern - so allowing one is safe.
  // A leading `(` is NOT allowed through: `(case  in )` is a legal arm pattern
  // and `( case "$Y" in` a grouped opener, and nothing in one segment tells
  // them apart, so the parenthesis keeps its conservative reading below.
  //
  // Written as an optional single prefix rather than a repeated one: nesting a
  // whitespace quantifier inside a repeated group is the polynomial shape this
  // file has already been bitten by once.
  const opensCase = /^[ \t]*(?:\{[ \t]+)?case[ \t]/u.test(bare);
  // Everything else carrying an arm label is a sibling of a previous arm, and
  // that includes a parenthesised pattern - whose contents may themselves read
  // like an opener (`(case  in )`). Deciding by position inside such a pattern
  // is guesswork; treating it as a sibling is the fail-CLOSED direction, since
  // the only consequence of resetting is that a binding stops being visible.
  //
  // The leading `(` of an arm pattern is the pattern's own opener, not a group,
  // so it is consumed here rather than paired with the `)` that is the label.
  const armText = bare.replace(/^([ \t]*)\(/u, "$1 ");
  let groups = 0;
  let label = -1;
  for (let index = 0; index < armText.length; index += 1) {
    const character = armText[index]!;
    if (character === "(") groups += 1;
    else if (character === ")" && groups === 0) { label = index; break; }
    else if (character === ")") groups -= 1;
  }
  if (label < 0) return false;
  // A segment can BEGIN with `case ` and still be an arm rather than an opener:
  // `case foo)` is an arm whose pattern is two words, the first of which is the
  // keyword. What separates the two is the `in` keyword, which a real opener
  // must carry before its first arm label. Searched only in the text before the
  // label, and with a single-character alternation on either side of a literal,
  // so there is nothing to backtrack over.
  if (opensCase && /(?:^|[\s;&|])in(?=[\s;&|]|$)/u.test(armText.slice(0, label))) return false;
  return true;
}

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
export function startsCaseArm(line: string): boolean {
  const bare = unquotedText(line);
  let groups = 0;
  for (const character of bare) {
    if (character === "(") groups += 1;
    else if (character === ")" && groups === 0) return true;
    else if (character === ")") groups -= 1;
  }
  return false;
}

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
export function blockDepthChange(line: string, insideCase = false): number {
  const bare = unquotedText(line);
  let depth = 0;
  let open = 0;
  for (const char of bare) {
    if (char === "{" || char === "(") { depth += 1; open += 1; continue; }
    if (char !== "}" && char !== ")") continue;
    // Inside a `case`, a `)` with nothing open on this line is an arm label, not
    // a group close. Counting it would tag an assignment in an untaken arm as
    // file-scoped and let it attest a publish after `esac`.
    if (insideCase && open === 0) continue;
    depth -= 1;
    open -= 1;
  }
  depth += (bare.match(BLOCK_OPENERS) ?? []).length;
  depth -= (bare.match(BLOCK_CLOSERS) ?? []).length;
  return depth;
}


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
export function shellScalarsByLine(text: string): Array<Map<string, string>> {
  const lines = text.split("\n");
  const bodies = heredocBodyLines(lines);
  const scalars = new Map<string, string>();
  return lines.map((line, index) => {
    if (!bodies[index]!) {
      for (const [name, value] of scalarAssignmentEvents(line)) {
        // An assignment always retires the previous binding, and only a value
        // this scanner can read establishes a new one. Skipping an unreadable
        // assignment instead would leave the OLD value in the map, so a
        // `FLAG=--provenance` replaced by `FLAG=$OTHER` would go on attesting
        // `npm publish $FLAG` with a flag the shell has stopped passing.
        //
        // A value carrying a metacharacter never arrives readable; see
        // readableValue for why inlining one is unsound.
        if (value === undefined) scalars.delete(name);
        else scalars.set(name, value);
      }
      for (const command of tokenizeCommands(line)) {
        for (const name of unsetNames(command)) scalars.delete(name);
      }
    }
    // A copy per line: the map keeps mutating, and an invocation must be read
    // against the bindings that stood where it runs, not the file's end state.
    return new Map(scalars);
  });
}

/**
 * The scalar bindings standing at the end of a file.
 *
 * @param text - File contents with continuations already joined.
 * @returns Variable name mapped to the literal text it holds.
 */
export function shellScalars(text: string): Map<string, string> {
  const perLine = shellScalarsByLine(text);
  // `String.prototype.split` never returns an empty array, so there is always a
  // final line to read the closing state from.
  return perLine[perLine.length - 1]!;
}

/** Decide whether shell quoting permits expansion at one source offset. */
function isExpandableReference(line: string, offset: number): boolean {
  let precedingBackslashes = 0;
  for (let index = offset - 1; index >= 0 && line[index] === "\\"; index -= 1) precedingBackslashes += 1;
  if (precedingBackslashes % 2 === 1) return false;

  let singleQuoted = false;
  let doubleQuoted = false;
  for (let index = 0; index < offset; index += 1) {
    const character = line[index]!;
    if (character === "\\" && !singleQuoted) {
      index += 1;
      continue;
    }
    if (character === "'" && !doubleQuoted) singleQuoted = !singleQuoted;
    else if (character === '"' && !singleQuoted) doubleQuoted = !doubleQuoted;
  }
  return !singleQuoted;
}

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
export function expandScalars(line: string, scalars: Map<string, string>): string {
  // One of the two alternatives always captures the name, so there is no
  // nameless match to guard against.
  return line.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (whole, braced: string | undefined, bare: string | undefined, offset: number) => {
      if (!isExpandableReference(line, offset)) return whole;
      const value = scalars.get(braced ?? bare!);
      // The decoded value is inserted back into shell source. Double literal
      // backslashes so tokenisation preserves them as argument characters rather
      // than consuming them as fresh source-level escapes.
      return value?.replace(/\\/g, "\\\\") ?? whole;
    });
}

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
export function expandArrays(line: string, arrays: Map<string, string>): string {
  return line.replace(/"?\$\{([A-Za-z_][A-Za-z0-9_]*)\[@\]\}"?/g,
    (whole, name: string, offset: number) => isExpandableReference(line, offset)
      ? arrays.get(name) ?? whole
      : whole);
}

/** The outcome of one verifier run. */
export interface VerifierResult {
  /** Reasons the run failed; empty means it passed. */
  failures: string[];
  /** Lines describing what was checked, for the operator. */
  notes: string[];
}

/** Whether the primary executable gets arguments from a spawning wrapper. */
export function spawnedAsCommand(input: ShellCommand): boolean {
  const command = withoutRedirections(input);
  const prefix = scanCommandPrefix(command);
  if (prefix.input) return true;
  const argv = command.slice(prefix.index);
  const child = npmChildCommand(argv, npmShellInvocation(argv), prefix.input);
  return child ? spawnedAsCommand(child) : false;
}
