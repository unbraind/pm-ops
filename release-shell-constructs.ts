/** Shared shell classifications for release hooks and executable workflow bodies. */

/** The environments in which release shell source is inspected. */
export type ReleaseShellScope = "hook" | "workflow";

/** Shell features whose support depends on their execution context. */
type ReleaseConstruct = "case arms" | "shell negation" | "pipefail" | "container job";

/** Identify a construct outside the grammar in its current execution context. */
export function unsupportedReleaseConstruct(
  construct: ReleaseConstruct, scope: ReleaseShellScope, shell = "bash",
): boolean {
  if (construct === "pipefail") return shell === "sh";
  return construct === "container job" ? scope === "workflow" : scope === "hook";
}

/** Stable diagnostic code for package hook grammar refusals. */
export const UNSUPPORTED_RELEASE_HOOK = "release_hook_unsupported_construct";

/** Report a grammar refusal with owning hook and migration advice. */
export function describeUnsupportedReleaseHook(construct: string, hook: string): string {
  if (construct === "time prefix") construct += " is not supported in release hooks or publish steps; remove it or time the step from the workflow";
  return `${UNSUPPORTED_RELEASE_HOOK}: ${construct} in hook ${JSON.stringify(hook)}. Simplify the hook to the supported forms, or move the logic into a script file.`;
}

/** A shell prefix requires an unquoted identifier. The env utility accepts any nonempty name. */
export function isShellAssignment(word: { value: string; startsQuoted?: boolean }, utility = false): boolean {
  if (utility) return /^[^=]+=/.test(word.value);
  const raw = literalWords.get(word);
  return /^[A-Za-z_]\w*\+?=/.test(raw === undefined ? word.startsQuoted ? "" : word.value : raw);
}

/** Whether a backslash introduces an escape inside double quotes. */
export function isDoubleQuotedShellEscape(next: string): boolean {
  return /["$`\\\n]/.test(next);
}

/** The current position within each nested shell case. */
export type ShellCaseState = "subject" | "in" | "pattern" | "pattern-data" | "body";

/** A case can read its next pattern or the remaining words in a started pattern. */
export function inShellCasePattern(state: ShellCaseState | undefined): boolean {
  return state === "pattern" || state === "pattern-data";
}

/** Classify case words before a scanner treats them as executable argv. */
export function readShellCaseWord(
  stack: ShellCaseState[], value: string, literal: boolean, commandStart: boolean,
): "open" | "header" | "pattern" | "close" | undefined {
  const state = stack.at(-1);
  if (inShellCasePattern(state)) {
    if (state === "pattern" && literal && value === "esac") {
      stack.pop();
      return "close";
    }
    stack[stack.length - 1] = "pattern-data";
    return "pattern";
  }
  if (state === "subject") {
    stack[stack.length - 1] = "in";
    return "header";
  }
  if (state === "in" && literal && value === "in") {
    stack[stack.length - 1] = "pattern";
    return "header";
  }
  if (commandStart && literal && value === "case") {
    stack.push("subject");
    return "open";
  }
  if (state === "body" && commandStart && literal && value === "esac") {
    stack.pop();
    return "close";
  }
  return undefined;
}

const literalWords = new WeakMap<object, string>();

/** Shell control prefixes that can be followed by a reserved word. */
const CONTROL_PREFIX = /^(?:\(+|\{|!|if|then|elif|else|do|while|until)$/;

/** Recognize a standalone brace reserved word at a command boundary. */
export function isReleaseGroupBrace(brace: string, words: readonly object[]): boolean {
  return brace === "}" ? words.length === 0 : isReleaseCompoundStart(words);
}

/** Recognize a compound-command boundary from literal shell prefixes. */
export function isReleaseCompoundStart(words: readonly object[]): boolean {
  const source = words.map(word => literalWords.get(word));
  // Bash accepts a function header with no parentheses before the group.
  const prefix = source.at(-2) === "function" ? source.slice(0, -2) : source;
  return prefix.every(raw => raw !== undefined && CONTROL_PREFIX.test(raw));
}

/** Preserve lexical spelling before quote removal, including words inside an evaluator. */
export function recordReleaseShellWord(word: object, raw: string): void {
  literalWords.set(word, raw);
}

/** Read the lexical spelling, even when a reconstructed evaluator word has no outer source span. */
export function releaseShellWordSource(word: object): string | undefined {
  return literalWords.get(word);
}

/** Classify lexical command prefixes without tracking their execution scopes. */
export function releaseCommandConstructs<Command extends ReadonlyArray<{ releaseKeyword?: boolean }>>(
  commands: readonly Command[], scope: ReleaseShellScope,
): Map<Command, string> {
  const problems = new Map<Command, string>();
  for (const command of commands) {
    const source = command.filter(word => !word.releaseKeyword);
    const words = source.map(word => literalWords.get(word));
    const construct = unsupportedReleaseCommand(words, scope);
    if (construct) problems.set(command, construct);
  }
  return problems;
}

/** Find an unsupported reserved word in unquoted command position. */
function unsupportedReleaseCommand(words: Iterable<string | undefined>, scope: ReleaseShellScope): string | undefined {
  let negation: string | undefined;
  for (const raw of words) {
    if (raw === undefined) break;
    if (/^\(*time$/.test(raw)) return "time prefix";
    if (/^\(*!$/.test(raw)) {
      if (unsupportedReleaseConstruct("shell negation", scope)) negation = "shell negation";
      continue;
    }
    if (CONTROL_PREFIX.test(raw)) continue;
    if (/^\(*case$/.test(raw) && unsupportedReleaseConstruct("case arms", scope)) return "case arms";
    break;
  }
  return negation;
}

/** Count the physical source characters occupied by a case arm terminator. */
export function shellCaseTerminator(text: string, index: number): number {
  const match = /^;(?:\\\n)*(?:;(?:\\\n)*&|;|&)/.exec(text.slice(index));
  return match?.[0].length ?? 0;
}

/** Read one logical shell line and retain its physical end for edits. */
export function readShellLogicalLine(text: string, start: number, joins: (line: string) => boolean): { value: string; end: number; lines: number } {
  let end = start;
  let value = "";
  let lines = 0;
  do {
    const newline = text.indexOf("\n", end);
    const line = text.slice(end, newline < 0 ? text.length : newline).replace(/\r$/, "");
    end = newline < 0 ? text.length : newline + 1;
    lines++;
    if (!joins(line) || newline < 0) return { value: value + line, end, lines };
    value += line.slice(0, -1);
  } while (true);
}

/** An odd final backslash escapes the newline after the literal pairs. */
export function hasShellContinuation(line: string): boolean {
  return /(?<!\\)(?:\\\\)*\\$/.test(line);
}

/** Shell capability required by a modeled mode. */
type ShellOptionRequirement = "portable" | "bash";

const SET_OPTION_SHELLS = new Map<string, ShellOptionRequirement>([
  ["errexit", "portable"], ["nounset", "portable"], ["pipefail", "bash"],
]);
const LAUNCH_OPTION_SHELLS = new Map<string, ShellOptionRequirement>([
  ["--noprofile", "bash"], ["--norc", "bash"],
]);

/** Unknown options refuse, and known shell requirements are enforced when supplied. */
function shellOptionProblem(spelling: string, requiredShell: ShellOptionRequirement | undefined, evaluatorShell?: string): string | undefined {
  if (!requiredShell) return spelling;
  if (requiredShell !== "portable" && evaluatorShell !== undefined && evaluatorShell !== requiredShell) {
    return spelling + " (requires " + requiredShell + ", evaluator shell is " + evaluatorShell + ")";
  }
  return undefined;
}

/** Check a long launch switch against the explicit evaluator shell. */
export function unsupportedEvaluatorLaunchOption(flag: string, evaluatorShell: string): string | undefined {
  return shellOptionProblem(flag, LAUNCH_OPTION_SHELLS.get(flag), evaluatorShell);
}

/** Find the first switch the hook grammar or known evaluator shell cannot support. */
function unsupportedSetSwitch(args: readonly { value: string; unresolved?: boolean }[], evaluatorShell?: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag.unresolved) return "set " + flag.value;
    if (flag.value === "--" || !/^[+-]./.test(flag.value)) break;
    if (/^[+-][eu]+$/.test(flag.value)) continue;
    if (!/^[+-][eu]*o[eu]*$/.test(flag.value)) return "set " + flag.value;
    const option = args[++i];
    if (option?.unresolved) return "set " + flag.value;
    if (option) {
      const problem = shellOptionProblem("set " + flag.value + " " + option.value, SET_OPTION_SHELLS.get(option.value), evaluatorShell);
      if (problem) return problem;
    }
  }
  return undefined;
}

/** Unsupported modes change parsing, builtin lookup, or pipeline isolation. */
export function unsupportedReleaseShellMode(
  [program, ...args]: readonly { value: string; unresolved?: boolean }[], evaluatorShell?: string,
): string | undefined {
  if (program.value === "set") return unsupportedSetSwitch(args, evaluatorShell);
  return /^(?:shopt|enable|alias|source|\.)$/.test(program.value) ? program.value : undefined;
}

/** One contract for the lexer, the generated reference and cross-audit tests. */
export const RELEASE_SHELL_SUBSET = {
  command: { syntax: "Simple commands, leading scalar assignments and literal command names", policy: "Supported. Context-changing builtins and dynamic command selection require a committed script." },
  list: { syntax: "&&, ||, ; and logical newlines", policy: "Supported. An executable backslash-newline joins the commands' physical lines." },
  pipeline: { syntax: "Ordinary pipeline stages and modeled output filters", policy: "Supported. Pipeline ends are distinct from inherited streams. A stage redirecting stdin cuts off incoming notes output. Redirected compound stages are refused." },
  redirect: { syntax: "Simple file and descriptor redirects", policy: "Supported with a classified destination. An unresolved file destination or a copy from a closed or unproved descriptor prevents notes output proof even if a later redirect restores stdout. Duplications follow earlier redirects. A move onto itself preserves the stream. An unresolved redirect-only command and persistent exec inside a redirected group are refused." },
  word: { syntax: "Literal, escaped, single-quoted and double-quoted words", policy: "Supported. Quoted braces and expansion text in single quotes are data." },
  scalar: { syntax: "Plain variables and scalar parameter expansions", policy: "Supported as data in operands with a provable boundary. Release selectors and control options stay literal." },
  invocation: { syntax: "Direct generator or modeled Node, npm, pnpm and Bun invocation", policy: "Supported with literal executable and script selection and the modeled argument separators. Diagnostics for forwarded commands identify the source of the command token." },
  control: { syntax: "Modeled conditionals, loop lists and unredirected compound pipeline stages", policy: "Supported where the release reader can establish control flow. The initial if condition runs before branch selection. Exit, return and exec with a command can stop later commands in the same shell, even when the exec operand is a wrapper with no child. Commandless exec changes descriptors for subsequent commands in the same shell. A notes renderer that may be skipped is not proof of output." },
  conditional: { syntax: "Bash [[ expression ]] tests, including the =~ regex operand", policy: "Supported. Conditional operands do not undergo brace expansion, globbing, or word splitting. Internal operators are not shell command boundaries. Grouping parentheses may touch neighboring words without splitting regex or glob patterns." },
  evaluator: { syntax: "Literal eval or shell -c bodies", policy: "Checked recursively using the executing shell. Eval inherits its enclosing shell. A participating eval body cannot replace the audited shell with exec or change its persistent descriptors. Unresolved or unsupported evaluator arguments are refused." },
  braceExpansion: { syntax: "Unquoted brace expansion, including nested groups or empty alternatives", policy: "Refused. Quote brace text when it is data." },
  arrayExpansion: { syntax: "Shell arrays and array parameter expansions, including quoted operands", policy: "Refused in changelog and notes hooks. The publish workflow audit can accept arrays only when its separate argument reader proves the effective flags." },
  groupedPipelineRedirect: { syntax: "Redirects in or on a compound pipeline stage", policy: "Literal commandless exec redirects can persist inside their stage. Other grouped redirects require a committed script." },
  shellMode: { syntax: "Shell modes and builtin changes", policy: "Unmodeled changes are refused. Bash-only launch flags and named options such as pipefail require an explicit Bash evaluator. Top-level npm hook options still use the npm shell probe." },
  opaque: { syntax: "Background execution, malformed tokens, process substitution and other opaque syntax", policy: "Refused in hook rewriting when the shell reader cannot classify their effect. Workflow publication also uses its binding-aware verifier for Bash syntax it already models." },
} as const;

/** Stable category for a release-shell decision. */
export type ReleaseShellClass = keyof typeof RELEASE_SHELL_SUBSET;

/** Typed refusal preserving the originating hook and character offset. */
export class ReleaseShellSubsetError extends Error {
  /** Stable diagnostic type shared by auditing and preparation. */
  readonly code = UNSUPPORTED_RELEASE_HOOK;

  /** Subset entry owning the refusal. */
  readonly kind: ReleaseShellClass;
  /** Human-readable syntax or shell mode that led the audit to refuse the hook. */
  readonly construct: string;
  /** Script name or workflow source location. */
  readonly hook: string;
  /** Zero-based source offset in the owning shell body. */
  readonly offset: number;

  constructor(kind: ReleaseShellClass, construct: string, hook: string, offset: number) {
    super(describeUnsupportedReleaseHook(construct, hook) + " Shell offset " + offset + ". Use a direct pm-changelog invocation when possible.");
    this.kind = kind;
    this.construct = construct;
    this.hook = hook;
    this.offset = offset;
    this.name = "ReleaseShellSubsetError";
  }
}

/** Render the checked-in shell reference from the same contract used by tests. */
export function renderReleaseShellSubset(): string {
  const rows = Object.entries(RELEASE_SHELL_SUBSET).map(([kind, { syntax, policy }]) => "| `" + kind + "` | " + syntax.replaceAll("|", "\\|") + " | " + policy + " |");
  return [
    "# Release-hook shell subset", "", "<!-- Generated from release-shell-constructs.ts. -->", "",
    "Preparation, heading-date verification, and the participating workflow audit use this shell subset.",
    "A refusal identifies the construct, owning hook, and its character offset. This is a static audit, not a shell.", "",
    "| Class | Syntax | Decision |", "| --- | --- | --- |", ...rows, "",
  ].join("\n");
}
