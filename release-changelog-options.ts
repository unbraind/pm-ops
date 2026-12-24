/**
 * Canonical release hooks are lists of direct pm-changelog commands, local
 * npm/bun/pnpm script forwards, literal checks and ordinary helper commands.
 * Newlines, &&, || and ; sequence commands. A pipeline audits each command.
 * timeout, nice, env, command, exec, stdbuf and package runners have
 * explicit argv boundaries. npm runs pre/main/post with argv only on main.
 * Source spans belong to the script that wrote each word. Shell evaluation,
 * unknown wrappers and ambiguous policies require a canonical invocation.
 */
import { describeUnsupportedReleaseHook, isShellAssignment, ReleaseShellSubsetError, unsupportedReleaseConstruct, type ReleaseShellScope } from "./release-shell-constructs.ts";
import { basename, posix } from "node:path";
import {
  hasBraceExpansion, isShellEvaluator, redirectOnly, releaseCommandUsesPipefail, RELEASE_CONTEXT_VARIABLE, RELEASE_PROJECT_OPTION, releaseHookCommand, releaseShellBuiltin, releaseShellTerminator, shellRedirection, shellWordMayExpandToMultiple, unwrapShellBuiltin, withoutRedirections,
  type ReleaseContextChange, type ShellCommand, type ShellToken, type ShellTokenSpan,
} from "./shell-scan.ts";
import {
  describeReleaseContextChange, followingReleaseOperator, hookSyntaxProblem, inspectReleaseHookSubset, inheritedVariable, isContinuedDescriptor, isIsolatedReleaseCommand, isReleaseCommandStateLocal, releasePipelineStage, releasePipelineValue, type ReleasePipelineStage,
  isReleaseIterationHeader, isReleaseLoopCondition, literalEvaluatorCommands, literalOptionName, mentionsGenerator, parseReleaseHook, refuseHook, releaseCommandsWithHiddenStdout, releaseEvaluatorLaunch, releaseHookUsesRipgrepConfig, releaseLoopScope, releaseOutputProducer, unconditionalReleaseCommands,
} from "./release-hook-grammar.ts";

/** The flag that makes an untagged heading version-derived. */
export const DATE_FLAG = "--date-from-version";

/** The option that pins the heading day of a resumed release. */
export const FALLBACK_DATE_FLAG = "--date-fallback";

const OVERRIDE_DATE_FLAG = "--date";
const UNTIL_FLAG = "--until";
const PACKAGE_VERSION_FLAG = "--release-version-from-package";
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
/** Match executables and registry package specifiers left by package runner prefixes. */
const GENERATOR_TARGET = /^pm-changelog@[^/]+$|(?:^|\/)(?:pm-changelog(?:\.ts)?|dist\/cli\.js)$/;
/** The three generator inputs that bind a heading to a release. */
export const VERSION_INPUTS = [PACKAGE_VERSION_FLAG, "--release-version", "--version"] as const;
/**
 * Options only the generator parses. A non-data command with an unrecognized
 * executable receiving one is treated as a possible generator launch. Node
 * and Bun also need an entry the audit can resolve.
 */
const GENERATOR_ONLY_FLAGS = [PACKAGE_VERSION_FLAG, "--since-previous-tag", "--until-release-tag"] as const;
/** The runtime launchers whose entry-file rules the audit models. */
const AUDITED_LAUNCHERS = new Set(["node", "node.exe", "bun"]);
/** Identity distinguishes the workflow's argument from an existing copy in a script. */
const PUBLICATION_CHECK_FLAG: ShellToken = { value: "--check-pending", quoted: false, startsQuoted: false };
/** Additional fleet Node entry points whose contract forwards the generator argv. */
const PUBLICATION_CHECK_WRAPPERS = /(?:^|\/)scripts\/(?:changelog|generate-changelog|project-changelog)\.ts$/;
const INDIRECT_RELEASE_OPTIONS = new Set<string>([...VERSION_INPUTS, DATE_FLAG, FALLBACK_DATE_FLAG, UNTIL_FLAG]);

/** Detect option expansions whose literal prefix could name a version input. */
function unresolvedVersionOption(word: ShellToken): boolean {
  if (!word.unresolved || !word.value.startsWith("-")) return false;
  const prefix = word.value.split(/[$`*?[]/, 1)[0];
  return VERSION_INPUTS.some(flag => flag.startsWith(prefix));
}

/** Explain the version and date policy required in place of an expanded option name. */
function refuseUnresolvedVersionOption(word: ShellToken): never {
  refuseHook(`Unresolved option name ${JSON.stringify(word.value)} could select a release version. Spell the version input literally and use ${DATE_FLAG} or ${FALLBACK_DATE_FLAG} <YYYY-MM-DD>`);
}

/** True when a command supplies an explicit release version. */
export function hasVersionInput(args: readonly ShellToken[]): boolean {
  return optionPositions(args).some(index => {
    const word = args[index];
    return (word.unresolved && !word.value.startsWith("-"))
      || unresolvedVersionOption(word)
      || VERSION_INPUTS.some(flag => word.value === flag || word.value.startsWith(flag + "="));
  });
}

/**
 * Find the generator-only option this command carries, if any.
 *
 * Matching whole words (or `flag=value` prefixes) keeps a flag quoted inside a
 * longer literal -- prose, a commit message, a heredoc body -- out of scope:
 * those are data, while an exact option word is argv the executable parses.
 *
 * @param args - One command's arguments, with quoting removed.
 * @param rendererOperands - Whether the renderer contract can identify separate value operands.
 * @param rendererSeparator - Whether an initial dash-leading operand run is known to be data.
 * @param packageRun - Whether an explicit run separator delegates the rest of argv to a script.
 * @returns The carried generator-only option, or undefined when there is none.
 */
function carriedGeneratorOnlyFlag(args: ShellCommand, rendererOperands: boolean, rendererSeparator: boolean, packageRun: boolean): string | undefined {
  let readingRendererOptions = rendererOperands;
  let leadingOperands = false;
  for (let index = 0; index < args.length; index++) {
    const word = args[index];
    if (leadingOperands) {
      if (!word.unresolved && word.value.startsWith("-")) continue;
      leadingOperands = false;
    }
    if (readingRendererOptions && !word.unresolved) {
      if (word.value === "--") {
        if (packageRun) return undefined;
        readingRendererOptions = false;
        leadingOperands = rendererSeparator;
      }
      else if (VALUE_OPTIONS.has(word.value)) {
        index++;
        continue;
      }
    }
    for (const flag of GENERATOR_ONLY_FLAGS) {
      if (word.value === flag || word.value.startsWith(flag + "=")) return flag;
    }
  }
  return undefined;
}
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const NPM_DEFAULT_SCRIPTS = new Set(["start", "restart"]);
const NPM_LIFECYCLE_COMMAND = /^(?:start|stop|restart|test)$/;
const SCRIPT_RUNNERS = new Set(["npm", "pnpm", "bun"]);
/** Bun dispatches its own subcommands before package scripts with the same name. */
const BUN_SUBCOMMANDS = new Set([
  "a", "add", "audit", "auth", "build", "bun", "c", "ci", "cloud", "completions", "config", "create", "deploy",
  "discord", "exec", "getcompletes", "help", "i", "info", "init", "install", "link", "list", "login", "logout",
  "outdated", "patch", "patch-commit", "pm", "prune", "publish", "r", "remove", "repl", "rm", "run", "test",
  "uninstall", "unlink", "update", "upgrade", "use", "whoami", "why", "x",
]);
const BUN_SOURCE_FILE = /^(?:\.\/|\/)|\.(?:[cm]?[jt]s|[jt]sx)$/;
const BUN_LOCAL_RUN_SWITCHES = new Set([
  "-b", "--bun", "--silent", "--watch", "--hot", "--no-clear-screen",
  "--smol", "--no-install", "--prefer-offline", "--prefer-latest",
]);
const NPM_LOCAL_RUN_SWITCH = /^(?:-[sq]|-d{1,3}|--silent|--quiet|--verbose|--(?:no-)?(?:ignore-scripts|foreground-scripts)(?:=(?:true|false))?)$/;
const NPM_LOG_LEVEL = /^(?:silent|error|warn|notice|http|info|verbose|silly)$/;
const NPM_BOOLEAN = /^--(no-)?(if-present|ignore-scripts)(?:=(true|false))?$/;
const BOOLEAN_VALUE = /^(?:true|false)$/;
const PACKAGE_ADMIN_COMMANDS = new Set([
  "add", "audit", "ci", "dedupe", "explain", "i", "info", "install", "list", "ls", "outdated",
  "remove", "rm", "search", "show", "uninstall", "update", "upgrade", "view", "why",
]);
const DATA_CONSUMERS = new Set(["echo", "printf", "test", "[", "[[", "command", "which", "type", "ls", "grep"]);
const BARE_SEARCH_AND_PRINT = new Set(["grep", "egrep", "fgrep", "echo", "printf"]);
const RG_EXECUTION_SWITCHES = new Set(["--pre", "--hostname-bin", "--search-zip"]);
// Each entry in these tables takes a value, not merely an optional =value.
// rg(1): https://man.archlinux.org/man/extra/ripgrep/rg.1.en
const RG_SEARCH_VALUES = new Set([
  "-e", "--regexp", "-f", "--file", "--in", "--in0", "-g", "--glob", "-G", "--glob-not", "--iglob", "--pre-glob",
  "-t", "--type", "-T", "--type-not", "--type-add", "--type-clear", "--ignore-file",
  "-A", "--after-context", "-B", "--before-context", "-C", "--context", "-m", "--max-count", "-M", "--max-columns",
  "-d", "--max-depth", "--maxdepth", "--max-filesize", "--max-bytes", "-j", "--threads", "-E", "--encoding",
  "-r", "--replace", "--engine", "--sort", "--sortr", "--color", "--colors", "--path-separator",
  "--context-separator", "--field-match-separator", "--field-context-separator",
  "--dfa-size-limit", "--regex-size-limit", "--hyperlink-format", "--generate",
]);
// git-grep(1): https://git-scm.com/docs/git-grep
const GIT_GREP_VALUES = new Set([
  "-e", "-f", "-A", "--after-context", "-B", "--before-context", "-C", "--context",
  "-m", "--max-count", "--max-depth", "--threads", "--parent-basename",
]);
const GIT_SEARCH_GLOBAL_SWITCHES = new Set(["--no-pager", "-P", "--no-replace-objects", "--literal-pathspecs"]);

/** An option's value must not expand into additional switches. */
function searchValueMaySplit(word: ShellToken | undefined): boolean {
  return word !== undefined && shellWordMayExpandToMultiple(word);
}

/** Git accepts unambiguous long option abbreviations, but --text is an exact data switch. */
function gitGrepExecutionSwitch(option: string): boolean {
  return option !== "--text" && option.length >= 4
    && ["--open-files-in-pager", "--textconv"].some(name => name.startsWith(option));
}

/** Reject execution switches or expandable options before an actual search terminator. */
function searchCanExecute(args: ShellCommand, gitGrep: boolean, ripgrepConfig = false): boolean {
  const values = gitGrep ? GIT_GREP_VALUES : RG_SEARCH_VALUES;
  const executableShort = gitGrep ? "O" : "z";
  for (let index = 0; index < args.length; index++) {
    const word = args[index];
    const { value } = word;
    if (value === "--" && !word.unresolved) break;
    if (shellWordMayExpandToMultiple(word)) return true;
    if (value.startsWith("--")) {
      const equals = value.indexOf("=");
      const option = equals < 0 ? value : value.slice(0, equals);
      if (gitGrep ? gitGrepExecutionSwitch(option) : RG_EXECUTION_SWITCHES.has(option)) return true;
      if (word.unresolved && (!values.has(option) || literalOptionName(word) !== option)) return true;
      if (value === "--no-config") ripgrepConfig = false;
      if (values.has(option) && equals < 0 && searchValueMaySplit(args[++index])) return true;
    } else {
      if (word.unresolved) return true;
      if (!value.startsWith("-") || value.length === 1) continue;
      for (let offset = 1; offset < value.length; offset++) {
        const letter = value[offset];
        if (letter === executableShort) return true;
        if (values.has("-" + letter)) {
          if (offset + 1 === value.length && searchValueMaySplit(args[++index])) return true;
          break;
        }
      }
    }
  }
  return ripgrepConfig;
}

/** A command lookup treats its target as data, unlike a command prefix. */
function isCommandLookup(program: ShellToken, args: ShellCommand): boolean {
  const lookup = args.find(word => word.value !== "-p");
  return lookup !== undefined && !program.unresolved && !lookup.unresolved && /^-p*[vV][pvV]*$/.test(lookup.value);
}

/** Exempt bare data programs only from the added flag check, never from the legacy audit. */
function literalDataCommand(program: ShellToken, args: ShellCommand, words: ShellCommand): boolean {
  if (BARE_SEARCH_AND_PRINT.has(program.value)) return true;
  if (hookSyntaxProblem(words)) return false;
  if (program.value === "rg") return !searchCanExecute(args, false, releaseHookUsesRipgrepConfig(words));
  if (program.value === "git") {
    let index = 0;
    while (args[index] && !args[index].unresolved && GIT_SEARCH_GLOBAL_SWITCHES.has(args[index].value)) index++;
    const subcommand = args[index];
    return subcommand?.value === "grep" && !subcommand.unresolved && !searchCanExecute(args.slice(index + 1), true);
  }
  return program.value === "command" ? isCommandLookup(program, args) : DATA_CONSUMERS.has(program.value);
}

/** Node's explicit separator can select a literal script without proving it is the generator. */
function nodeHasLiteralEntryAfterSeparator(invocation: ShellCommand): boolean {
  const separator = generatorEntryIndex(invocation);
  const entry = invocation[separator + 1];
  return invocation[separator]?.value === "--" && entry !== undefined && !entry.unresolved && !entry.value.startsWith("-");
}

/** The flag and executable behind a launch the audit cannot classify. */
type GeneratorOnlyLaunch = { flag: string; program: ShellToken; entry?: ShellToken };

/** Find the unresolved script entry of a supported runtime carrying a generator-only flag. */
function opaqueRuntimeLaunch(invocation: ShellCommand, name: string, program: ShellToken): GeneratorOnlyLaunch | undefined {
  const args = invocation.slice(1);
  let index = interpretedHookFileIndex(name, args);
  if (name === "bun" && index !== undefined && args[index]?.value === "run") {
    index = interpretedHookFileIndex(name, args, index + 1);
  }
  if (index === undefined) return undefined;
  const entry = args[index];
  if (!entry?.unresolved) return undefined;
  const flag = carriedGeneratorOnlyFlag(args.slice(index + 1), false, false, false);
  return flag === undefined ? undefined : { flag, program, entry };
}

/** Identify an unsupported potential generator launch. */
function generatorOnlyLaunch(invocation: ShellCommand, words: ShellCommand): GeneratorOnlyLaunch | undefined {
  const [program, ...args] = invocation;
  const name = basename(program.value);
  const auditedLauncher = AUDITED_LAUNCHERS.has(name);
  if (program.unresolved || GENERATOR_TARGET.test(program.value) || isPackageAdmin(program, args)) return undefined;
  if (auditedLauncher && (name === "bun" || !nodeHasLiteralEntryAfterSeparator(invocation))) {
    return opaqueRuntimeLaunch(invocation, name, program);
  }
  const evaluator = isShellEvaluator(name) || name === "builtin" ? releaseEvaluatorLaunch(words) : undefined;
  if (evaluator) {
    const flag = carriedGeneratorOnlyFlag(evaluator.argv, false, false, false);
    return flag === undefined ? undefined : { flag, program: evaluator.program };
  }
  const rendererOperands = !auditedLauncher && name !== "git" && name !== "rg" && !BARE_SEARCH_AND_PRINT.has(name) && !DATA_CONSUMERS.has(name);
  const packageManager = PACKAGE_MANAGERS.has(name);
  const packageRun = packageManager && args[0]?.value === "run" && literalScriptName(args[1]) !== undefined;
  const flag = carriedGeneratorOnlyFlag(args, rendererOperands, !packageManager, packageRun);
  return flag !== undefined && !literalDataCommand(program, args, words) ? { flag, program } : undefined;
}

/** Apply the same additive rule to executable commands in literal evaluator bodies. */
function generatorOnlyLaunchIn(words: ShellCommand, invocation: ShellCommand): ReturnType<typeof generatorOnlyLaunch> {
  const direct = generatorOnlyLaunch(invocation, words);
  if (direct) return direct;
  for (const nested of literalEvaluatorCommands(words)) {
    const command = releaseHookCommand(nested);
    const offender = command && generatorOnlyLaunch(command, nested);
    if (offender) return offender;
  }
  return undefined;
}

/** Distinguish an unknown launcher from a generator that merely runs in the wrong project. */
class UnsupportedGeneratorLauncher extends Error {}
/** Options that accept a separate operand in the pinned pm-changelog CLI. */
const VALUE_OPTIONS = new Set([
  "--audit-receipts", "-i", "-o", "--body-preview", OVERRIDE_DATE_FLAG, FALLBACK_DATE_FLAG, "--exclude-tag", "--exclude-tags",
  "--format", "--group-by", "--input", "--item-ref-style", "--item-url-base", "--limit", "--mode", "--output",
  "--pm-arg", "--pm-bin", "--pm-cwd", "--pm-root", "--release-tag-pattern", "--release-version", "--entry-from",
  "--section-by", "--since", "--since-version", "--status", "--statuses", "--title", UNTIL_FLAG, "--version",
]);
const INCLUDE_EMPTY_FLAG = "--include-empty";
const MAX_SCRIPT_FORWARDS = 8;
const RETIRE_UNPUBLISHED = "Refusing to publish. Manually dispatch the workflow with retire-unpublished set to retire the unpublished candidate.";
const SCRIPT_FILE_ADVICE = ". Move the logic into a script file";
const CHANGELOG_TRAVERSAL = "Path traversal in a redirection destination writes CHANGELOG.md" + SCRIPT_FILE_ADVICE;
// These runtime switches take a separate operand before the entry. Inline
// values travel in the same word and are skipped as switches.
const NODE_OPTION_OPERANDS = new Set([
  "-C", "-r", "--allow-fs-read", "--allow-fs-write", "--build-snapshot-config", "--conditions", "--cpu-prof-dir",
  "--cpu-prof-interval", "--cpu-prof-name", "--debug-port", "--diagnostic-dir", "--disable-proto", "--disable-warning",
  "--dns-result-order", "--env-file", "--env-file-if-exists", "--experimental-config-file", "--experimental-loader",
  "--experimental-sea-config", "--heap-prof-dir", "--heap-prof-interval", "--heap-prof-name", "--heapsnapshot-near-heap-limit",
  "--heapsnapshot-signal", "--icu-data-dir", "--import", "--input-type", "--inspect-port", "--inspect-publish-uid", "--loader",
  "--localstorage-file", "--max-http-header-size", "--max-old-space-size-percentage", "--network-family-autoselection-attempt-timeout",
  "--openssl-config", "--redirect-warnings", "--report-dir", "--report-directory", "--report-filename", "--report-signal",
  "--require", "--secure-heap", "--secure-heap-min", "--snapshot-blob", "--experimental-test-isolation",
  "--experimental-test-tag-filter", "--test-concurrency", "--test-coverage-branches", "--test-coverage-exclude",
  "--test-coverage-functions", "--test-coverage-include", "--test-coverage-lines", "--test-global-setup", "--test-isolation",
  "--test-name-pattern", "--test-random-seed", "--test-reporter", "--test-reporter-destination", "--test-rerun-failures",
  "--test-shard", "--test-skip-pattern", "--test-timeout", "--title", "--tls-cipher-list", "--tls-keylog",
  "--trace-event-categories", "--trace-event-file-pattern", "--trace-require-module", "--unhandled-rejections",
  "--use-largepages", "--v8-pool-size", "--watch-kill-signal", "--watch-path",
]);
const BUN_OPTION_OPERANDS = new Set([
  "-F", "-c", "-d", "-l", "-r", "--conditions", "--config", "--console-depth", "--cpu-prof-dir", "--cpu-prof-interval",
  "--cpu-prof-name", "--cron-period", "--cron-title", "--cwd", "--define", "--disable-warning", "--dns-result-order",
  "--drop", "--elide-lines", "--env-file", "--extension-order", "--feature", "--fetch-preconnect", "--filter",
  "--heap-prof-dir", "--heap-prof-interval", "--heap-prof-name", "--import", "--install", "--jsx-factory", "--jsx-fragment",
  "--jsx-import-source", "--jsx-runtime", "--loader", "--main-fields", "--max-http-header-size", "--port", "--preload",
  "--redirect-warnings", "--require", "--shell", "--title", "--tsconfig-override", "--unhandled-rejections", "--user-agent",
  "--watch-kill-signal",
]);

/** Whether a YYYY-MM-DD string names an existing day, including years 0–99. */
export function isRealCalendarDay(day: string): boolean {
  if (!ISO_DAY.test(day)) return false;
  const [year, month, date] = day.split("-").map(Number);
  const round = new Date(0);
  round.setUTCFullYear(year, month - 1, date);
  return round.getUTCFullYear() === year && round.getUTCMonth() === month - 1 && round.getUTCDate() === date;
}

/** Mirror pm-changelog by preserving the date prefix of the committer timestamp. */
export function releaseCommitDay(timestamp: string): string {
  const day = timestamp.slice(0, 10);
  if (!isRealCalendarDay(day)) throw new Error("Expected a committer timestamp with a real YYYY-MM-DD day");
  return day;
}

/** Recognize package-manager commands that run a script in the same manifest. */
function isScriptForward(program: string, subcommand: string | undefined): boolean {
  return (program === "npm" && NPM_LIFECYCLE_COMMAND.test(subcommand ?? "")) || (subcommand === "run" && SCRIPT_RUNNERS.has(program)) || ((program === "npm" || program === "pnpm") && subcommand === "run-script");
}

/** Skip local npm switches and retain the last explicit optional-script setting. */
function afterNpmRunOptions(tokens: readonly ShellToken[], start: number, optional = false, lifecycle?: boolean) {
  let index = start;
  for (;;) {
    const option = tokens[index];
    if (!option || option.unresolved) return { index, optional, lifecycle };
    const setting = NPM_BOOLEAN.exec(option.value);
    if (setting) {
      let value = setting[3];
      const operand = tokens[index + 1]?.value;
      if (value === undefined && BOOLEAN_VALUE.test(operand ?? "")) {
        value = operand;
        index++;
      }
      const enabled = setting[1] ? value === "false" : value !== "false";
      if (setting[2] === "if-present") optional = enabled;
      else lifecycle = !enabled;
      index++;
    } else if (NPM_LOCAL_RUN_SWITCH.test(option.value)
      || (option.value.startsWith("--loglevel=") && NPM_LOG_LEVEL.test(option.value.slice("--loglevel=".length)))) {
      index++;
    } else if (option.value === "--loglevel" && NPM_LOG_LEVEL.test(tokens[index + 1]?.value ?? "")) {
      index += 2;
    } else {
      return { index, optional, lifecycle };
    }
  }
}

/** Read a script target only when the command supplies its literal name. */
function literalScriptName(target: ShellToken | undefined): string | undefined {
  return target?.value && !target.unresolved && !target.value.startsWith("-") ? target.value : undefined;
}

/** Skip runner flags that appear before the subcommand or script name. */
function afterRunOptions(program: string, tokens: readonly ShellToken[], start: number, optional = false, lifecycle?: boolean): { index: number; optional: boolean; lifecycle?: boolean } {
  if (program === "npm") return afterNpmRunOptions(tokens, start, optional, lifecycle);
  let index = start;
  for (;;) {
    const option = tokens[index];
    if (!option || option.unresolved) return { index, optional };
    if (option.value === "--if-present") optional = true;
    else if (program !== "bun" || !BUN_LOCAL_RUN_SWITCHES.has(option.value)) return { index, optional };
    index++;
  }
}

/** Locate the target and optionality of a package-script forward. */
function scriptForward(program: string, parameters: readonly ShellToken[], scriptNames?: ReadonlySet<string>): {
  target: string | undefined; optional: boolean; runner: string; lifecycle?: NpmLifecycle; unsupported?: string; args: readonly ShellToken[]; forwardedSeparator?: ShellToken;
  npmSeparator?: ShellToken;
} | undefined {
  const command = afterRunOptions(program, parameters, 0);
  const subcommand = parameters[command.index]?.value;
  if (!isScriptForward(program, subcommand)) return undefined;
  const entry = afterRunOptions(program, parameters, command.index + 1, command.optional, command.lifecycle);
  const named = subcommand === "run" || subcommand === "run-script";
  const target = named ? literalScriptName(parameters[entry.index]) : subcommand;
  // Bun also runs source files and local binaries when there is no named script.
  if (program === "bun" && target !== undefined && !scriptNames?.has(target)
    && (BUN_SOURCE_FILE.test(target) || GENERATOR_TARGET.test(target))) return undefined;
  const tail = parameters.slice(named ? entry.index + 1 : entry.index);
  if (program !== "npm") {
    const separator = tail[0]?.value === "--" ? tail[0] : undefined;
    if (program === "pnpm") return { target, runner: program, optional: entry.optional, args: tail, forwardedSeparator: separator };
    return { target, runner: program, optional: entry.optional, args: separator ? tail.slice(1) : tail };
  }
  const separator = tail.findIndex(token => token.value === "--" && !token.unresolved);
  // An older preparation saved this flag on npm itself. npm consumes it,
  // so it contributes no generator argv until preparation repairs the hook.
  const legacyFlag = separator < 0 && tail.at(-1)?.value === INCLUDE_EMPTY_FLAG;
  const flags = separator < 0 ? (legacyFlag ? tail.slice(0, -1) : tail)
    : tail.slice(0, separator).filter(token => token.value !== INCLUDE_EMPTY_FLAG);
  const settings = afterNpmRunOptions(flags, 0, entry.optional, entry.lifecycle);
  return { target, runner: program, lifecycle: settings.lifecycle, optional: settings.optional && !NPM_DEFAULT_SCRIPTS.has(target ?? ""), unsupported: flags[settings.index]?.value,
    args: separator < 0 ? [] : tail.slice(separator + 1), npmSeparator: tail[separator] };
}

/** Whether npm automatically runs the named script's pre/post scripts. */
export type NpmLifecycle = boolean | "unknown";

/** The active setting and the fallback after npm clears its exported ignore-scripts key. */
export type NpmLifecyclePolicy = NpmLifecycle | {
  /** Policy at the entry point, before per-command overrides. */
  active: NpmLifecycle;
  /** Effective policy with the lowercase npm_config_ignore_scripts entry removed. */
  configured: NpmLifecycle;
  /** A proven configuration value independent of inherited lifecycle aliases. */
  withoutAliases?: NpmLifecycle;
  /** Inherited aliases with a known spelling, excluding npm's canonical key. */
  aliases?: Readonly<Record<string, unknown>>;
};

/** Read the active setting from either a simple policy or the richer npm environment. */
export function activeNpmLifecycle(policy: NpmLifecyclePolicy): NpmLifecycle {
  return typeof policy === "object" ? policy.active : policy;
}

/** Read the policy npm falls back to when it clears its exported environment key. */
function configuredNpmLifecycle(policy: NpmLifecyclePolicy): NpmLifecycle {
  return typeof policy === "object" ? policy.configured : policy;
}

/** Read proven configuration that survives clearing all inherited aliases. */
function projectFallback(policy: NpmLifecyclePolicy): NpmLifecycle | undefined {
  return typeof policy === "object" ? policy.withoutAliases : undefined;
}

/** Return aliases that npm does not erase with its canonical environment key. */
export function npmLifecycleAliases(environment: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(environment).filter(([name, value]) =>
    name !== "npm_config_ignore_scripts" && /^npm_config_ignore[-_]scripts$/i.test(name) && value !== ""));
}

/** Convert npm's literal ignore-scripts setting into lifecycle execution. */
function lifecycleSetting(value: unknown): NpmLifecycle {
  if (value === true || value === "true") return false;
  if (value === false || value === "false") return true;
  return "unknown";
}

/** Collect the nonempty environment aliases npm can read as ignore-scripts. */
export function npmLifecycleEnvironmentValues(environment: Readonly<Record<string, unknown>>): unknown[] {
  return Object.entries(environment).filter(([name, value]) => /^npm_config_ignore[-_]scripts$/i.test(name) && value !== "")
    .map(([, value]) => value);
}

/** Resolve CLI-independent npm configuration from the workflow env and project .npmrc. */
export function npmLifecycle(
  projectConfig: string | undefined, environment: Readonly<Record<string, unknown>> = {},
): NpmLifecycle {
  const settings = npmLifecycleEnvironmentValues(environment).map(lifecycleSetting);
  if (settings.length > 0) return settings.every(setting => setting === settings[0]) ? settings[0] : "unknown";

  // npm keeps U+2028/U+2029 inside a line, but its key, value and comment rules treat them
  // differently, so a config containing either is not judged here: refuse instead (fail closed).
  if (projectConfig !== undefined && /[\u2028\u2029]/.test(projectConfig)) return "unknown";
  let setting: NpmLifecycle = "unknown";
  // Split lines exactly as npm's ini parser does (/[\r\n]+/); like ini, the last assignment wins.
  let inSection = false;
  for (const line of projectConfig?.split(/[\r\n]+/) ?? []) {
    const text = line.trim();
    if (text === "" || text.startsWith(";") || text.startsWith("#")) continue;
    // ini recognizes a section only at the very start of a line, and the keys after it are
    // nested in that section. Every section name is still a top-level key that npm expands
    // `${VAR}` in and ini splits on dots, so one that may name ignore-scripts (ini then
    // replaces the setting with an object) is not judged.
    const section = /^\[([^\]]*)\]\s*$/.exec(line);
    if (section) {
      const name = section[1]!.trim();
      if (!PLAIN_NPMRC_KEY.test(name) || mentionsIgnoreScripts(name)) return "unknown";
      inSection = true;
      continue;
    }
    if (inSection) continue;
    const certain = certainIgnoreScripts(text);
    if (certain !== undefined) {
      setting = certain;
      continue;
    }
    // Any other line is judged only when its key is plainly another key. ini JSON-unescapes
    // double-quoted keys and npm expands `${VAR}` in keys, so a key that is not plain may still
    // be ignore-scripts. ini also folds `ignore-scripts[]` and later assignments into an array,
    // and a dotted `ignore-scripts.x=null` into an object after every line is read: refuse
    // rather than guess (fail closed). npm also exports every setting to the scripts it runs as
    // `npm_config_<key with - as _, lowercased>`, so `ignore_scripts` or `IGNORE-SCRIPTS` sets
    // the value a nested npm reads. A plain ignore-scripts line with any other value is unknown
    // until a later certain line overrides it, as in ini.
    const key = text.split("=", 1)[0]!.split(/[;#]/, 1)[0]!.trim();
    if (!PLAIN_NPMRC_KEY.test(key)) return "unknown";
    if (key === "ignore-scripts") setting = "unknown";
    else if (mentionsIgnoreScripts(key)) return "unknown";
  }
  return setting;
}

/** Whether a key may reach ignore-scripts, in any spelling npm's environment export merges. */
function mentionsIgnoreScripts(key: string): boolean {
  return key.replace(/-/g, "_").toLowerCase().includes("ignore_scripts");
}

/** A key npm reads verbatim: no quotes, escapes, `${VAR}` references or comment characters. */
const PLAIN_NPMRC_KEY = /^[\w@/:.~+-]+(?:\[\])?$/;

/** Exact ignore-scripts lines whose meaning under npm's ini parser is certain. */
const CERTAIN_IGNORE_SCRIPTS = [
  /^ignore-scripts(?:\s*[;#][^=]*)?$/,
  /^(["'])ignore-scripts\1$/,
  /^(["']?)ignore-scripts\1\s*=\s*(true|false)(?:\s*[;#].*)?$/,
  /^(["']?)ignore-scripts\1\s*=\s*(["'])(true|false)\2$/,
];

/** Resolve one trimmed line that certainly sets ignore-scripts, or undefined for any other line. */
function certainIgnoreScripts(text: string): NpmLifecycle | undefined {
  for (const form of CERTAIN_IGNORE_SCRIPTS) {
    const match = form.exec(text);
    if (match) return lifecycleSetting(match[3] ?? match[2] ?? true);
  }
  return undefined;
}

/** Read command-prefix npm settings, including aliases that survive clearing the canonical key. */
function lifecycleEnvironment(assignments: readonly ShellToken[]) {
  const entries = new Map<string, string>();
  for (const token of assignments) {
    const match = /^(npm_config_ignore[-_]scripts)=(.*)$/is.exec(token.value);
    if (match) entries.set(match[1], match[2]);
  }
  // Reassignment preserves the original environment entry's position. npm
  // skips empty entries and then normalizes the spelling of each key.
  const ordered = [...entries].reverse();
  const active = ordered.find(([, value]) => value !== "");
  if (entries.size === 0) return undefined;
  const aliases = ordered.filter(([name, value]) => name !== "npm_config_ignore_scripts" && value !== "");
  const portable = aliases.find(([name]) => !name.includes("-"));
  return {
    active: active && lifecycleSetting(active[1]),
    clearsCanonical: entries.get("npm_config_ignore_scripts") === "",
    aliasEdits: Object.fromEntries([...entries].filter(([name]) => name !== "npm_config_ignore_scripts")),
    clearsAlias: ordered.some(([name, value]) => name !== "npm_config_ignore_scripts" && value === ""),
    alias: aliases[0] && lifecycleSetting(aliases[0][1]),
    portableAlias: portable && lifecycleSetting(portable[1]),
  };
}

/** Resolve this npm command and the environment it exports to its scripts. */
function forwardedLifecycle(
  override: NpmLifecycle | undefined, inherited: NpmLifecycle, inheritedFallback: NpmLifecycle,
  environment?: ReturnType<typeof lifecycleEnvironment>, withoutAliases: NpmLifecycle = "unknown",
  inheritedAliases?: Readonly<Record<string, unknown>>,
): { enabled: NpmLifecycle; nested: NpmLifecycle; configured: NpmLifecycle; withoutAliases: NpmLifecycle;
    aliases: Readonly<Record<string, unknown>> | undefined } {
  // Some script shells drop environment names containing hyphens.
  const clearsFallback = environment?.clearsAlias;
  const remaining = clearsFallback && inheritedAliases && Object.fromEntries(Object.entries(inheritedAliases)
    .filter(([name]) => !Object.hasOwn(environment.aliasEdits, name)));
  const fallback = !clearsFallback ? inheritedFallback : !remaining ? "unknown"
    : Object.keys(remaining).length ? npmLifecycle(undefined, remaining) : withoutAliases;
  const aliases = inheritedAliases && npmLifecycleAliases({ ...inheritedAliases, ...environment?.aliasEdits });
  const retained = environment?.alias ?? fallback;
  const portable = environment?.portableAlias ?? fallback;
  const configured = retained === portable ? portable : "unknown";
  const ambient = environment?.active ?? (environment?.clearsCanonical ? configured : environment?.clearsAlias ? "unknown" : inherited);
  // npm exports ignore-scripts=true. An override back to false writes
  // an empty value unless the environment already supplied false.
  if (override !== true || ambient === true) return { enabled: override ?? ambient, nested: override ?? ambient, configured, withoutAliases, aliases };
  return { enabled: true, nested: ambient === "unknown" && configured !== true ? "unknown" : configured, configured, withoutAliases, aliases };
}

/** Resolve the same graph used by preparation and continuation, including comment-only hooks. */
export function resolveChangelogHooks(
  scripts: Record<string, unknown> | undefined, hooks: readonly string[], lifecycle: NpmLifecyclePolicy = "unknown",
): Map<string, string> {
  const all = new Map(Object.entries(scripts ?? {}).map(([key, value]) => [key, typeof value === "string" ? value : ""]));
  const resolved = new Map<string, string>();
  visitChangelogScriptCommands(all, ({ effective, names, name }) => { changelogInvocation(effective, names, name); }, hooks, resolved, undefined, { lifecycle });
  return resolved;
}

/** Administrative package operands are dependency names rather than commands. */
function isPackageAdmin(program: ShellToken, parameters: ShellCommand): boolean {
  const name = basename(program.value);
  if (program.unresolved || !PACKAGE_MANAGERS.has(name)) return false;
  const subcommand = parameters[afterRunOptions(name, parameters, 0).index];
  return subcommand !== undefined && !subcommand.unresolved && PACKAGE_ADMIN_COMMANDS.has(subcommand.value)
    && (name !== "bun" || BUN_SUBCOMMANDS.has(subcommand.value));
}

/** Detect a literal script runner and generator-writing target inside an opaque command. */
function scriptReferenceWords(words: ShellCommand): string[] {
  const nested = words.flatMap(word => word.value.split(/[^\w.:-]+/));
  const runner = nested.some(word => SCRIPT_RUNNERS.has(word)) && nested.some(word => word === "run" || word === "run-script");
  return runner || (nested.includes("npm") && nested.some(word => NPM_LIFECYCLE_COMMAND.test(word))) ? nested : [];
}

/** Preserve exact script names in argv and in literal payloads of opaque commands. */
function candidateScriptRunners(words: ShellCommand): ShellCommand[] {
  const commands = [words];
  for (const command of commands) {
    for (const word of command) {
      if (word.quoted && !word.unresolved && /\b(?:npm|pnpm|bun)\b/.test(word.value)) {
        commands.push(...parseReleaseHook(word.value).commands);
      }
    }
  }
  return commands.flatMap(command => command.flatMap((word, index) =>
    !word.unresolved && SCRIPT_RUNNERS.has(basename(word.value)) ? [command.slice(index)] : []));
}

/** A Bun subcommand can name a local script without an explicit run keyword. */
function bunShorthand(program: ShellToken, args: ShellCommand): string | undefined {
  if (basename(program.value) !== "bun") return undefined;
  const target = literalScriptName(args[afterRunOptions("bun", args, 0).index]);
  return target && !BUN_SUBCOMMANDS.has(target) ? target : undefined;
}

/** Follow script references even in a chain that contains opaque commands. */
function referencesWriter(words: ShellCommand, scriptNames?: ReadonlySet<string>, seen?: Set<string>): boolean {
  if (!(scriptNames instanceof HookScriptNames)) return false;
  return candidateScriptRunners(words).some(([program, ...args]) => {
    const target = scriptForward(basename(program.value), args, scriptNames)?.target ?? bunShorthand(program, args);
    return target !== undefined && scriptNames.mayInvoke(target, seen);
  }) || scriptReferenceWords(words).some(word => scriptNames.mayInvoke(word, seen));
}

/** Locate the executable or the file selected by a supported Node/Bun adapter. */
function generatorEntryIndex([program, ...parameters]: ShellCommand): number {
  const name = basename(program.value);
  if (!AUDITED_LAUNCHERS.has(name)) return 0;
  let index = name === "bun" ? afterRunOptions(name, parameters, 0).index : 0;
  if (name === "bun" && parameters[index]?.value === "run") index = afterRunOptions(name, parameters, index + 1).index;
  while (parameters[index]?.value === "--enable-source-maps" || BUN_LOCAL_RUN_SWITCHES.has(parameters[index]?.value)) index++;
  return index + 1;
}

/** Recognize direct generator invocations and the supported Node/Bun adapters. */
function generatorCommand(invocation: ShellCommand): ShellCommand | undefined {
  const index = generatorEntryIndex(invocation);
  const file = invocation[index];
  return file && !file.unresolved && GENERATOR_TARGET.test(file.value) ? invocation.slice(index) : undefined;
}

/** Check whether a copy can resolve to the root changelog, including directory targets. */
function copyWritesChangelog(args: ShellCommand): boolean {
  const operands: ShellToken[] = [];
  let options = true;
  let directory: ShellToken | undefined;
  let directoryValue = "";
  let noTargetDirectory = false;
  let backups = false;
  let backupMode: string | undefined;
  let suffix: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const word = args[index];
    if (options && /^-.+/.test(word.value)) {
      if (word.value === "--") options = false;
      // The first short option that takes a value consumes the rest of its word.
      const operandOption = /^-[^-St]*[St]/.exec(word.value)?.[0];
      const equals = word.value.indexOf("=");
      const name = equals < 0 ? word.value : word.value.slice(0, equals);
      const suffixOption = name.startsWith("--su") && "--suffix".startsWith(name);
      const backupOption = name.startsWith("--b") && "--backup".startsWith(name);
      const directoryOption = name.startsWith("--t") && "--target-directory".startsWith(name)
        ? (equals < 0 ? name : word.value.slice(0, equals + 1))
        : (operandOption?.endsWith("t") ? operandOption : undefined);
      if (directoryOption) {
        const inline = directoryOption.endsWith("=") || directoryOption.length < word.value.length;
        directory = inline ? word : args[++index];
        if (!directory) return false;
        directoryValue = inline ? word.value.slice(directoryOption.length) : directory.value;
      } else if (suffixOption || operandOption?.endsWith("S")) {
        backups = true;
        const offset = operandOption?.length ?? (equals < 0 ? word.value.length : equals + 1);
        const inline = (suffixOption && equals >= 0) || word.value.length > offset;
        const value = inline ? word : args[++index];
        if (!value) return false;
        suffix = value.unresolved || hasBraceExpansion(value) ? undefined
          : inline ? word.value.slice(offset) : value.value;
      }
      if (backupOption || /^-[^-]*b/.test(operandOption ?? word.value)) backups = true;
      if (backupOption && equals >= 0) backupMode = word.value.slice(equals + 1);
      if (word.value === "--no-target-directory" || /^-[^-St]*T/.test(operandOption ?? word.value)) noTargetDirectory = true;
    } else operands.push(word);
  }
  const simpleBackup = backups && !/^(?:none|off|numbered|t)$/.test(backupMode ?? "");
  const writes = (path: string) => posix.normalize(path) === "CHANGELOG.md"
    || (simpleBackup && (suffix === undefined ? "CHANGELOG.md".startsWith(posix.normalize(path))
      : posix.normalize(path + (suffix || "~")) === "CHANGELOG.md"));
  if (directory) return copyDirectoryWritesChangelog(directory, directoryValue, operands, writes);
  const destination = operands.at(-1);
  return operands.length >= 2 && (destination!.unresolved || hasBraceExpansion(destination!)
    || writes(destination!.value)
    || (!noTargetDirectory && copyDirectoryWritesChangelog(destination!, destination!.value, operands.slice(0, -1), writes)));
}

/** A directory copy uses each source basename under its target directory. */
function copyDirectoryWritesChangelog(directory: ShellToken, value: string, sources: ShellCommand, writes: (path: string) => boolean): boolean {
  return (directory.unresolved || hasBraceExpansion(directory) || (value !== "" && posix.join(value, "CHANGELOG.md") === "CHANGELOG.md"))
    && sources.some(source => source.unresolved || hasBraceExpansion(source) || writes(posix.basename(source.value)));
}

/** Look for a reachable generator without interpreting an opaque command as executable argv. */
export function canReachGenerator(
  words: ShellCommand, names?: ReadonlySet<string>, seen?: Set<string>, writing = false, lifecycle: NpmLifecycle = "unknown",
  configured = lifecycle,
): boolean {
  if (writing && redirectsChangelog(words)) return true;
  const assignments: ShellToken[] = [];
  const invocation = releaseHookCommand(words, undefined, assignments);
  if (!invocation) return words.some(mentionsGenerator);
  const [program, ...parameters] = invocation;
  const name = basename(program.value);
  if (writing && name === "tee") {
    return parameters.some(word => word.unresolved || hasBraceExpansion(word) || posix.normalize(word.value) === "CHANGELOG.md");
  }
  if (writing && name === "cp") return copyWritesChangelog(parameters);
  if (isPackageAdmin(program, parameters)) return false;
  if (DATA_CONSUMERS.has(name)) return generatorOnlyLaunchIn(words, invocation) !== undefined;
  const forward = scriptForward(name, parameters, names);
  if (forward?.target && names instanceof HookScriptNames) {
    const isNpm = forward.runner === "npm";
    const environment = isNpm ? lifecycleEnvironment(assignments) : undefined;
    const policy = forwardedLifecycle(forward.lifecycle, lifecycle, configured, environment);
    return names.sequence(forward.target, !isNpm || policy.enabled !== false).some(target =>
      names.canGenerate(target, seen, writing, target === forward.target ? forward.args : [], policy.nested, policy.configured))
      || (!writing && forward.args.some(mentionsGenerator));
  }
  const generator = generatorCommand(invocation);
  if (generator) return !writing || writesChangelog(generator);
  return words.some(mentionsGenerator) || referencesWriter(words, names, seen)
    || generatorOnlyLaunchIn(words, invocation) !== undefined;
}

/** Find definite or possible Bash writes to the changelog, including on helper commands. */
function redirectsChangelog(words: ShellCommand, traversalOnly = false): boolean {
  return words.some((word, index) => {
    const redirect = shellRedirection(word);
    if (!redirect?.operator.includes(">")) return false;
    const target = redirect.joined ? word : words[index + 1];
    if (target && (target.unresolved || hasBraceExpansion(target))) return !traversalOnly;
    const destination = redirect.joined ? word.value.slice(redirect.operator.length) : target?.value ?? "";
    return posix.normalize(destination) === "CHANGELOG.md"
      && (!traversalOnly || destination.split("/").includes(".."));
  });
}

/** Read file redirects without confusing their operands with executable argv. */
function* hookRedirects(words: ShellCommand): Generator<{ operator: string; path: string }> {
  for (let index = 0; index < words.length; index++) {
    const word = words[index];
    const redirect = shellRedirection(word);
    if (!redirect) continue;
    const target = redirect.joined ? word : words[index + 1];
    if (!target || (!redirect.joined && shellRedirection(target))) continue;
    const path = redirect.joined ? target.value.slice(redirect.operator.length) : target.value;
    if (!redirect.joined) index++;
    if (path) yield { operator: redirect.operator, path: hookFilePath(path, target.unresolved) };
  }
}

/** Give relative path aliases and the two simple variable spellings the same identity. */
function hookFilePath(path: string, unresolved?: boolean): string {
  return posix.normalize(unresolved ? path.replace(/\$\{([A-Za-z_]\w*)\}/g, "$$$1") : path);
}

/** Locate an interpreter's entry operand, or undefined when it uses a non-file execution mode. */
function interpretedHookFileIndex(name: string, args: ShellCommand, start = 0): number | undefined {
  const shell = name !== "eval" && isShellEvaluator(name);
  const bun = name === "bun";
  let index = start;
  for (; args[index]?.value.startsWith("-"); index++) {
    const flag = args[index].value;
    if (flag === "--") { index++; break; }
    if (flag === "-") break;
    if (shell) {
      if (/^-[^-]*[cn]/.test(flag)) return undefined;
      if (/^-[^-]*s/.test(flag)) { index = args.length; break; }
      if (/^-[^-]*[oO]$/.test(flag)) index++;
    } else {
      if ((bun ? BUN_OPTION_OPERANDS : NODE_OPTION_OPERANDS).has(flag)) index++;
      else if (/^(?:-[ep]|--(?:eval|print)(?:=|$))/.test(flag)
        || /^(?:-[hv]|--(?:help|revision|version|v8-options))$/.test(flag)
        || (!bun && /^(?:-c|--check(?:=|$))/.test(flag))) return undefined;
    }
  }
  return index;
}

/** Locate the script file an interpreter reads before any of the script's own arguments. */
function interpretedHookFile(name: string, args: ShellCommand, words: ShellCommand): string | undefined {
  const index = interpretedHookFileIndex(name, args);
  if (index === undefined) return undefined;
  const file = args[index];
  if (file && file.value !== "-") return hookFilePath(file.value, file.unresolved);
  const input = [...hookRedirects(words)].reverse().find(({ operator }) => /^(?:0)?</.test(operator));
  return input && /^(?:0)?(?:<|<>)$/.test(input.operator) ? input.path : undefined;
}

/** npm supplies an environment-printing body when the manifest declares none. */
function isImplicitNpmEnv(forward: { runner: string; target?: string }, body: string | undefined): boolean {
  return forward.runner === "npm" && forward.target === "env" && !body;
}

/** Detect file execution while allowing a committed helper to read paths as ordinary arguments. */
function executedHookFile(words: ShellCommand, written: ReadonlySet<string>): string | undefined {
  const invocation = releaseHookCommand(words);
  if (!invocation) return undefined;
  const [program, ...args] = invocation;
  if (program.value.includes("/")) {
    const file = hookFilePath(program.value, program.unresolved);
    if (!posix.isAbsolute(file) || written.has(file)) return file;
  }
  const name = basename(program.value);
  if (program.value === "source" || program.value === ".") {
    const file = args[args[0]?.value === "--" ? 1 : 0];
    return file && hookFilePath(file.value, file.unresolved);
  }
  if (name === "node" || name === "node.exe" || (name !== "eval" && isShellEvaluator(name))) return interpretedHookFile(name, args, words);
  return undefined;
}

/** Refuse a redirect-to-execution path, including paths spanning loop iterations. */
function generatedHookProblem(words: ShellCommand, written: Set<string>, recordWrites = true, loopReads?: Set<string>): string | undefined {
  const problem = (file: string) => "Cannot execute generated release hook file " + JSON.stringify(file) + ". Commit the script to the repository instead";
  if (written.size || loopReads) {
    const file = executedHookFile(words, written);
    if (file !== undefined) {
      if (written.has(file)) return problem(file);
      loopReads?.add(file);
    }
  }
  if (!recordWrites) return undefined;
  for (const { operator, path } of hookRedirects(words)) {
    if (/^(?:\d*(?:>>?|>\||<>)|&>>?)$/.test(operator) || (operator === ">&" && !/^(?:\d+|-)$/.test(path))) {
      if (loopReads?.has(path)) return problem(path);
      written.add(path);
    }
  }
  return undefined;
}

type HookWriteBranch = { condition: Set<string>; completed: Set<string> };

/** Executions in one loop can follow writes from any of its iterations. */
function repeatedHookReads(words: ShellCommand, loops: Map<ShellToken, Set<string>>): Set<string> | undefined {
  const scope = releaseLoopScope(words);
  if (!scope) return undefined;
  let reads = loops.get(scope);
  if (!reads) {
    reads = new Set();
    loops.set(scope, reads);
  }
  return reads;
}

/** Keep alternative bodies independent while retaining condition and joined writes. */
function advanceHookWriteBranches(words: ShellCommand, written: Set<string>, branches: HookWriteBranch[]): void {
  for (const word of words) {
    if (!word.releaseKeyword) continue;
    if (word.value === "if") {
      branches.push({ condition: new Set(written), completed: new Set() });
      continue;
    }
    const branch = branches.at(-1);
    if (!branch) continue;
    if (word.value === "then") {
      branch.condition = new Set(written);
    } else if (word.value === "elif" || word.value === "else") {
      for (const path of written) branch.completed.add(path);
      written.clear();
      for (const path of branch.condition) written.add(path);
    } else if (word.value === "fi") {
      branches.pop();
      for (const path of branch.completed) written.add(path);
    }
  }
}

/** Outside a release hook, trace only redirects carrying a generator or a known script forward. */
export function generatedWriterProblem(
  words: ShellCommand, written: Set<string>, heredoc?: ShellToken, names?: ReadonlySet<string>, seen?: Set<string>,
): string | undefined {
  const payload = heredoc ? [heredoc] : ["echo", "printf"].includes(words[0].value) ? words : [];
  const writer = payload.some(mentionsGenerator) || referencesWriter(payload, names, seen);
  return generatedHookProblem(words, written, writer);
}

/** Classify only the generator outputs that may write the changelog. */
function writesChangelog([program, ...args]: ShellCommand): boolean {
  const { output, outputWord, invalidOption, check, stdout, positions } = changelogOutputTarget(args);
  const summary = !program.value.endsWith("pm-changelog.ts") && positions.some(index => args[index].value === "--summary");
  return !summary && !check && !stdout
    && (invalidOption !== undefined || output.unresolved === true || (outputWord !== undefined && hasBraceExpansion(outputWord))
      || /(?:^|\/)CHANGELOG\.md$/.test(posix.normalize(output.value)));
}

/** Project selectors on runners precede the delimiter that separates generator arguments. */
function runnerProjectOption([program, ...args]: ShellCommand): string | undefined {
  const name = basename(program.value);
  if (!SCRIPT_RUNNERS.has(name)) return undefined;
  const separator = args.findIndex(word => word.value === "--");
  const flags = separator < 0 ? args : args.slice(0, separator);
  if (!flags.some(word => isScriptForward(name, word.value) || (name === "npm" && word.value === "exec"))) return undefined;
  return flags.find(word => RELEASE_PROJECT_OPTION.test(word.value))?.value;
}

/** Find pipefail on the same effective argv used to validate the hook. */
export function releaseHookUsingPipefail(
  scripts: ReadonlyMap<string, string>, hooks: readonly string[], lifecycle: NpmLifecyclePolicy,
): string | undefined {
  let result: string | undefined;
  visitChangelogScriptCommands(scripts, ({ name, effective }) => {
    if (result === undefined && releaseCommandUsesPipefail(effective)) result = name;
  }, hooks, undefined, undefined, { lifecycle });
  return result;
}

/** Locate the command after any shell list introducers. */
function shellCommandStart(words: ShellCommand): number {
  const inCondition = isReleaseLoopCondition(words);
  return words.findIndex(word => word.quoted || (!/^(?:if|then|elif|else|do|\{|!)$/.test(word.value)
    && !(inCondition && /^(?:while|until)$/.test(word.value))));
}

/** Shell edits apply to later commands in this script and to their descendants. */
function shellContextChange(words: ShellCommand): ReleaseContextChange | undefined {
  const first = shellCommandStart(words);
  if (first < 0) return undefined;
  const inner = withoutRedirections(words.slice(first));
  const head = inner[0];
  if (!head) return undefined;
  const command = /^(?:builtin$|command$|[A-Za-z_]\w*\+?=)/.test(head.value) ? unwrapShellBuiltin(inner) ?? inner : inner;
  const [program, ...args] = command;
  const name = basename(program.value);
  if (/^(?:cd|pushd|popd)$/.test(name)) return { construct: name, directory: true };
  if (/^(?:export|unset|declare|typeset|readonly|local)$/.test(name)) {
    if (/^(?:declare|typeset|readonly|local)$/.test(name) && args.some(word => /^-[a-zA-Z]*p[a-zA-Z]*$/.test(word.value))) return undefined;
    const variable = args.map(word => RELEASE_CONTEXT_VARIABLE.exec(word.value)?.[0]).find(Boolean);
    if (variable) return { construct: name + " " + variable };
  }
  if (command.every(word => isShellAssignment(word))) {
    const variable = RELEASE_CONTEXT_VARIABLE.exec(program.value)?.[0]
      ?? args.map(word => RELEASE_CONTEXT_VARIABLE.exec(word.value)?.[0]).find(Boolean);
    if (variable) return { construct: variable + " assignment" };
  }
  return undefined;
}

/** Find context changes made for a single invocation. */
function commandContextChanges(words: ShellCommand): ReleaseContextChange[] {
  const context: ReleaseContextChange[] = [];
  const assignments: ShellToken[] = [];
  const invocation = releaseHookCommand(words, context, assignments);
  // The npm forward resolver models this assignment, including dynamic values.
  if (invocation && basename(invocation[0].value) === "npm" && scriptForward("npm", invocation.slice(1))) {
    const known = lifecycleEnvironment(assignments);
    if (known !== undefined) {
      const setting = /^(?:env )?npm_config_ignore[-_]scripts assignment$/i;
      for (let i = context.length - 1; i >= 0; i--) if (setting.test(context[i].construct)) context.splice(i, 1);
    }
  }
  const project = invocation && runnerProjectOption(invocation);
  if (project) context.push({ construct: project, directory: true });
  const generator = invocation && generatorCommand(invocation);
  if (generator) {
    const args = generator.slice(1);
    if (optionPositions(args).some(index => args[index].value.split("=", 1)[0] === "--pm-cwd")) context.push({ construct: "--pm-cwd", directory: true });
  }
  return context;
}

/** Carry shell context along each pipeline process and inherit it at nested entries. */
class ReleaseShellContext {
  private readonly changes = new Map<ReleasePipelineStage | undefined, ReleaseContextChange>();

  /** Read the context for the current command. */
  read(words: ShellCommand): ReleaseContextChange | undefined {
    return releasePipelineValue(this.changes, releasePipelineStage(words));
  }

  /** Record persistent edits and prefer directory changes over variable changes. */
  advance(words: ShellCommand, effective = words): void {
    if (isReleaseCommandStateLocal(words)) return;
    const change = shellContextChange(effective);
    if (change && (change.directory || !this.read(words))) this.changes.set(releasePipelineStage(words), change);
  }
}

/** Apply one context rule to the shell path and the effective argv at each script depth. */
function releaseContextProblem(
  words: ShellCommand, names?: ReadonlySet<string>, preceding?: ReleaseContextChange, hookPath = true,
): string | undefined {
  if (hookPath) {
    if (words.some(isContinuedDescriptor)) return "Continued descriptor redirection" + SCRIPT_FILE_ADVICE;
    const loopChange = isReleaseLoopCondition(words) && !isReleaseCommandStateLocal(words) ? shellContextChange(words) : undefined;
    if (loopChange?.directory) return "Directory change " + loopChange.construct + " in a loop condition" + SCRIPT_FILE_ADVICE;
  }
  const changes = commandContextChanges(words);
  if (preceding) changes.unshift(preceding);
  const change = changes.find(context => context.directory ? needsReleaseProject(words, names) : canReachGenerator(words, names));
  return change && describeReleaseContextChange(change.construct);
}

/** Return the generator word and arguments, or refuse a possible hook behind an unknown wrapper. */
function changelogInvocation(words: ShellCommand, scriptNames?: ReadonlySet<string>, hook = "standalone", audit = false): ShellCommand | undefined {
  const invocation = releaseHookCommand(words);
  const offender = invocation && generatorOnlyLaunchIn(words, invocation);
  if (offender?.entry) {
    const entry = JSON.stringify(offender.entry.value);
    const program = JSON.stringify(offender.program.value);
    throw new UnsupportedGeneratorLauncher(describeUnsupportedReleaseHook(
      `opaque entry ${entry} for ${program} carries generator-only option ${offender.flag}`, hook,
    ) + " Use a literal path to the pm-changelog CLI.");
  }
  const mentions = words.some(mentionsGenerator);
  const problem = hookSyntaxProblem(words);
  if (problem && (mentions || referencesWriter(words, scriptNames))) {
    const generatorArgs = invocation && generatorCommand(invocation)?.slice(1);
    const versionName = generatorArgs && optionPositions(generatorArgs).map(index => generatorArgs[index]).find(unresolvedVersionOption);
    if (versionName) refuseUnresolvedVersionOption(versionName);
    const dynamicOption = words.some(word => word.unresolved && word.value.startsWith("-"));
    if (dynamicOption && invocation && GENERATOR_TARGET.test(invocation[0].value) && !hasVersionInput(invocation.slice(1))
      && !words.some(word => word.value.startsWith("--date-"))) return undefined;
    refuseHook(dynamicOption ? "Unresolved option word: " + problem : problem);
  }
  if (!invocation) {
    if (mentions && words.some(word => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word.value))) refuseHook("Incomplete wrapper before pm-changelog");
    return undefined;
  }
  const [program, ...parameters] = invocation;
  const name = basename(program.value);
  const shorthand = bunShorthand(program, parameters);
  if (shorthand && scriptNames instanceof HookScriptNames && scriptNames.mayInvoke(shorthand)) {
    refuseHook(`Ambiguous Bun shorthand for local release script. Use bun run ${shorthand}`);
  }
  const forward = scriptForward(name, parameters, scriptNames);
  if (forward?.runner === "pnpm" && forward.target && scriptNames instanceof HookScriptNames
    && ["pre", "post"].some(prefix => scriptNames.canGenerate(prefix + forward.target))) {
    refuseHook("Configuration-dependent pnpm lifecycle writer for " + JSON.stringify(forward.target));
  }
  if (forward?.unsupported && (mentions || (forward.target && scriptNames instanceof HookScriptNames && scriptNames.mayInvoke(forward.target)))) {
    refuseHook("Unsupported npm run option or positional argument " + JSON.stringify(forward.unsupported) + " before --");
  }
  if (forward && (!audit || (forward.target !== undefined && (forward.optional || scriptNames!.has(forward.target))))) return undefined;
  const [subcommand] = parameters;
  if (isPackageAdmin(program, parameters)) return undefined;
  if (program.unresolved && mentionsGenerator(program)) refuseHook("Indirect pm-changelog executable " + JSON.stringify(program.value));
  const generator = generatorCommand(invocation);
  if (generator) {
    const args = generator.slice(1);
    assertSingleWordGeneratorOperands(args);
    return generator;
  }
  if (name === "npm" && subcommand?.value === "exec" && mentions) {
    refuseHook("Unsupported npm exec options before pm-changelog. Use npm exec -- pm-changelog in the current project");
  }
  if (name === "command" && isCommandLookup(program, parameters)) return undefined;
  if ((name === "command" || !DATA_CONSUMERS.has(name)) && (mentions || referencesWriter(words, scriptNames))) refuseHook(describeUnsupportedReleaseHook(`Unrecognized wrapper or executable ${JSON.stringify(program.value)} before possible pm-changelog command`, hook)
    + " Use a direct pm-changelog invocation.");
  if (offender) {
    throw new UnsupportedGeneratorLauncher(describeUnsupportedReleaseHook(
      `generator-only option ${offender.flag} passed to unrecognized executable ${JSON.stringify(offender.program.value)}`, hook,
    ));
  }
  return undefined;
}

/** Check indirect references inside unknown wrappers only for dependencies that can reach a generator. */
class HookScriptNames extends Set<string> {
  private readonly scripts: ReadonlyMap<string, ParsedReleaseScript>;
  private readonly allowUnresolvedProjects: boolean;

  private readonly configuredHooks: ReadonlySet<string>;

  constructor(scripts: ReadonlyMap<string, ParsedReleaseScript>, allowUnresolvedProjects = true, configuredHooks: ReadonlySet<string> = new Set()) {
    super(scripts.keys());
    this.scripts = scripts;
    this.allowUnresolvedProjects = allowUnresolvedProjects;
    this.configuredHooks = configuredHooks;
  }

  /** npm skips empty implicit lifecycle scripts and passes args only to main. */
  sequence(name: string, lifecycle: boolean): string[] {
    return lifecycle ? [`pre${name}`, name, `post${name}`].filter(script => script === name || this.scripts.get(script)?.text.trim()) : [name];
  }

  /** An opaque npm invocation may run the named script and both lifecycle siblings. */
  mayInvoke(name: string, seen = new Set<string>()): boolean {
    return this.has(name) && this.sequence(name, true).some(script => this.canGenerate(script, seen));
  }

  /** Follow literal script references without recursively evaluating the wrapper's shell payload. */
  canGenerate(
    name: string, seen = new Set<string>(), writing = false, args: readonly ShellToken[] = [], lifecycle: NpmLifecycle = "unknown",
    configured = lifecycle,
  ): boolean {
    if (this.configuredHooks.has(name)) return true;
    if (!this.has(name) || seen.has(name)) return false;
    const ancestors = new Set(seen).add(name);
    const { text, commands, spans, heredocBodies } = this.scripts.get(name)!;
    const written = new Set<string>();
    const recipient = args.length ? commandReceivingArguments(text, commands, spans) : undefined;
    const shellContext = new ReleaseShellContext();
    for (const command of commands) {
      const words = command === recipient ? [...command, ...args] : command;
      if (generatedWriterProblem(words, written, heredocBodies.get(command), this, ancestors) || canReachGenerator(words, this, ancestors, writing, lifecycle, configured)) return true;
      if (!this.allowUnresolvedProjects) continue;
      if ((shellContext.read(command)?.directory || commandContextChanges(words).some(context => context.directory))
        && maySelectUnresolvedScript(words, this)) return true;
      shellContext.advance(command, words);
    }
    return false;
  }
}

/** A project change can resolve a literal script missing from the inspected manifest. */
function maySelectUnresolvedScript(words: ShellCommand, names?: ReadonlySet<string>): boolean {
  const invocation = releaseHookCommand(words);
  if (!invocation) return false;
  const [program, ...parameters] = invocation;
  if (DATA_CONSUMERS.has(basename(program.value)) || isPackageAdmin(program, parameters)) return false;
  return candidateScriptRunners(words).some(command => {
    const [program, ...args] = command;
    const forward = scriptForward(basename(program.value), args, names);
    return (forward?.target !== undefined && !names?.has(forward.target)) || runnerProjectOption(command) !== undefined;
  });
}

/** Whether a non-root step could run a generator or delegate to its local package scripts. */
export function needsReleaseProject(words: ShellCommand, names?: ReadonlySet<string>): boolean {
  return canReachGenerator(words, names) || maySelectUnresolvedScript(words, names);
}

/** Prefer the launcher refusal when changing the working directory would not make it auditable. */
export function nestedReleaseContextProblem(words: ShellCommand, directory: unknown, hook: string): string {
  try {
    changelogInvocation(words, undefined, hook);
  } catch (error) {
    if (error instanceof UnsupportedGeneratorLauncher) return error.message;
  }
  return describeReleaseContextChange(`working-directory ${JSON.stringify(directory)}`);
}

/** Read generator arguments during an audit, where only declared forwards are trusted. */
export function changelogArguments(words: ShellCommand, scriptNames: ReadonlySet<string>, hook = "standalone"): ShellToken[] | undefined {
  return changelogInvocation(words, scriptNames, hook, true)?.slice(1);
}

/** One command in a decoded manifest script, with its source and effective argv. */
export interface ChangelogScriptCommand {
  /** Script forwards leading to this invocation, from the root to its caller. */
  parents: readonly string[];
  /** Name of the script that supplied the command. */
  name: string;
  /** Local script names available to this command. */
  names: ReadonlySet<string>;
  /** Source text before shell tokenization. */
  text: string;
  /** Original command words, including any wrappers. */
  words: ShellCommand;
  /** Command words with inherited package-script arguments appended. */
  effective: ShellCommand;
  /** pnpm delimiters that reached this command as literal arguments. */
  forwardedSeparators: ShellToken[];
  /** Source offsets for editable words from this script. */
  spans: WeakMap<ShellToken, ShellTokenSpan>;
  /** Context refusal for an audit that collects diagnostics instead of throwing. */
  contextProblem?: string;
  /** The invocation belongs to an explicitly configured release hook. */
  configuredHook?: boolean;
  /** Whether stdout reaches the caller instead of a redirection. */
  stdoutVisible?: boolean;
}

/** Identify the original command that would receive argv appended by a script runner. */
function commandReceivingArguments(
  text: string, commands: ShellCommand[], spans: WeakMap<ShellToken, ShellTokenSpan>,
): ShellCommand | undefined {
  const marker = "__pm_ops_forwarded_argument__";
  const appended = parseReleaseHook(text + " " + marker);
  const recipient = appended.commands.find(words => words.length > 1 && words.at(-1)!.value === marker
    && !(words.length === 2 && words[0].releaseKeyword)
    && appended.spans.get(words.at(-1)!)?.start === text.length + 1);
  if (!recipient) return undefined;
  const start = appended.spans.get(recipient[0])!.start;
  return commands.find(words => spans.get(words[0])?.start === start);
}

/** Static inputs for one workflow step in the release-hook audit. */
export interface WorkflowReleaseStep {
  /** User-facing workflow source location. */
  label: string;
  /** Environment policy at the start of the step. */
  lifecycle: NpmLifecyclePolicy;
  /** Container job which cannot supply release lifecycle evidence. */
  containerJob?: string;
  /** The workflow can supply an external ripgrep options file to the step. */
  ripgrepConfig?: boolean;
}

/** Lifecycle inputs for direct npm hooks and standalone workflow shell bodies. */
interface NpmLifecycleInputs {
  /** Configuration inherited by the configured hooks. */
  lifecycle: NpmLifecyclePolicy;
  /** Inspect only explicitly invoked scripts when classifying the configured main command. */
  mainOnly?: boolean;
  /** Require a single command to receive the Daily Release check argument at each hop. */
  publicationCheck?: { selfHosted: boolean };
  /** Count stdout as notes only when the generator runs unconditionally. */
  unconditionalOutput?: boolean;
  /** Hooks also invoked by a reusable release caller under the project configuration. */
  projectEntryPoints?: ReadonlySet<string>;
  /** Static environment of each standalone workflow step. */
  workflowSteps?: ReadonlyMap<string, WorkflowReleaseStep>;
}

/** A nested npm call can reload configuration after earlier script code ran. */
interface NpmConfigState {
  /** The environment may leave npm to read its configured fallback. */
  reloadable: boolean;
  /** An earlier command or lifecycle body may have changed that fallback. */
  mayHaveChanged: boolean;
}

const HEADING_ONLY_ARGUMENT = /^(?:--release-version-from-package|--date-from-version|--date-fallback(?:=\d{4}-\d{2}-\d{2})?|--include-empty|--stdout|\d{4}-\d{2}-\d{2})$/;

/** A standard generator with default paths and arguments leaves npm configuration alone. */
function mayChangeNpmConfig([program, ...args]: ShellCommand): boolean {
  if (args.length === 0 && /^(?::|true|false)$/.test(program.value)) return false;
  return program.value !== "pm-changelog" || args.some(arg => !HEADING_ONLY_ARGUMENT.test(arg.value));
}

/** Find versioned generator options on a command that expands an inherited assignment. */
function forwardedBindingProblem(words: ShellCommand, bindings: ReadonlySet<string>): string | undefined {
  if (!bindings.size) return undefined;
  const invocation = releaseHookCommand(words);
  if (!invocation) return undefined;
  const entry = generatorEntryIndex(invocation);
  const args = invocation.slice(entry + 1);
  const positions = optionPositions(args);
  const selectors: ShellToken[] = [];
  if (positions.some(index => INDIRECT_RELEASE_OPTIONS.has(args[index].value.split("=", 1)[0]))) {
    selectors.push(...invocation.slice(0, 1), ...invocation.slice(entry, entry + 1));
  }
  if (generatorCommand(invocation)) {
    for (const index of positions) {
      const word = args[index];
      const policy = INDIRECT_RELEASE_OPTIONS.has(word.value.split("=", 1)[0]);
      if (policy || (word.unresolved && !literalOptionName(word))) selectors.push(word);
      if (policy && VALUE_OPTIONS.has(word.value) && args[index + 1]) selectors.push(args[index + 1]);
    }
  }
  const binding = selectors.map(word => inheritedVariable(word, bindings)).find(Boolean);
  return binding && ("Generator binding through variable assignment " + binding + " crosses an npm run forward" + SCRIPT_FILE_ADVICE);
}

/** One parsed body shared by reachability, policy rewriting, and date verification. */
type ParsedReleaseScript = ReturnType<typeof parseReleaseHook> & { text: string; scope: ReleaseShellScope };

/** Require the workflow's appended flag to reach a direct generator or a supported Node entry point. */
function assertPublicationCheckRecipient(words: ShellCommand, selfHosted: boolean): void {
  const invocation = releaseHookCommand(words);
  const problem = "The appended --check-pending argument does not reach a supported pm-changelog invocation";
  if (!invocation) refuseHook(problem);
  const node = ["node", "node.exe"].includes(basename(invocation[0].value));
  const index = node ? generatorEntryIndex(invocation) : 0;
  const entry = invocation[index];
  const recognized = entry && !entry.unresolved && (node
    ? PUBLICATION_CHECK_WRAPPERS.test(entry.value)
      || (generatorCommand(invocation) && (!entry.value.endsWith("/cli.js")
        || /(?:^|\/)pm-changelog\/dist\/cli\.js$/.test(entry.value)
        || (selfHosted && /^(?:\.\/)?dist\/cli\.js$/.test(entry.value))))
    : /^pm-changelog(?:@[^/]+)?$/.test(basename(entry.value)));
  if (!recognized) refuseHook(problem);
  const args = invocation.slice(index + 1);
  const positions = optionPositions(args);
  if (!positions.some(index => args[index] === PUBLICATION_CHECK_FLAG)
    || positions.some(index => args[index].value === "--")) {
    refuseHook(problem);
  }
}

/** Enforce the single-invocation contract for the configured Daily Release check hook. */
export function assertPublicationChangelogCheck(
  scripts: ReadonlyMap<string, string>, hook: string, lifecycle: NpmLifecyclePolicy, selfHosted: boolean,
): void {
  try {
    visitChangelogScriptCommands(scripts, () => {}, [hook], undefined, undefined, { lifecycle, publicationCheck: { selfHosted } });
  } catch (error) {
    throw new Error(`Daily Release changelog-check-script hook ${JSON.stringify(hook)} must resolve to a single pm-changelog invocation. Use pm-changelog directly, npm run <script> -- ... delegation, or a supported argv-forwarding Node wrapper. ${(error as Error).message}`, { cause: error });
  }
}

/** Scan local scripts in invocation order and join forwarded argv at its actual destination. */
export function visitChangelogScriptCommands(
  scripts: ReadonlyMap<string, string>, inspect: (entry: ChangelogScriptCommand) => void, hooks?: readonly string[],
  resolved?: Map<string, string>, entryPoints: ReadonlySet<string> = new Set(), npm: NpmLifecycleInputs = { lifecycle: "unknown" },
): void {
  const parsed = new Map<string, ParsedReleaseScript>([...scripts].map(([name, text]) => {
    const scope = npm.workflowSteps?.has(name) ? "workflow" : "hook";
    return [name, { text, scope, ...parseReleaseHook(text, scope, npm.workflowSteps?.get(name)?.ripgrepConfig) }];
  }));
  const names = new HookScriptNames(parsed);
  const releasePaths = new HookScriptNames(parsed, false, entryPoints);
  const knownWriters = new HookScriptNames(parsed, false);
  const targeted = new Set<string>();

  /** Read the local script target, arguments, and command-prefix assignments. */
  function forwardToScript(words: ShellCommand) {
    const assignments: ShellToken[] = [];
    const command = releaseHookCommand(words, undefined, assignments);
    if (!command) return undefined;
    const [program, ...parameters] = command;
    const forward = scriptForward(basename(program.value), parameters, names);
    if (!forward) return undefined;
    return { ...forward, bindings: assignments.map(word => word.value.split(/[+=]/, 1)[0]),
      environment: forward.runner === "npm" ? lifecycleEnvironment(assignments) : undefined };
  }

  // Workflow invocations supply their own lifecycle even when a hook must
  // also be checked as a standalone entry with no forwarded arguments.
  type InvocationLifecycle = ReturnType<typeof forwardedLifecycle>;
  const entryLifecycles = new Map<string, InvocationLifecycle[]>();
  const visited = new Set<string>();
  const reportedConstructs = new Set<string>();
  type CachedVisit = { depth: number; written: readonly string[] };
  const withoutArgs = new Map<string, CachedVisit>();
  const recipients = new Map<string, ShellCommand | undefined>();
  const forwardedSeparators = new WeakSet<ShellToken>();

  /** Walk one invocation, preserving token identity back to each supplying script. */
  function visit(
    name: string, args: readonly ShellToken[], parents: readonly string[], policy: NpmLifecyclePolicy, releasePath: boolean,
    bindings: ReadonlySet<string> = new Set(), uncertainLifecycle = false,
    config: NpmConfigState = { reloadable: activeNpmLifecycle(policy) !== false, mayHaveChanged: false },
    written = new Set<string>(), inheritedLoopReads?: Set<string>, configuredHook = false, inheritedStdout = true,
  ): void {
    const lifecycle = activeNpmLifecycle(policy);
    const configured = configuredNpmLifecycle(policy);
    const withoutAliases = projectFallback(policy);
    const aliases = typeof policy === "object" ? policy.aliases : undefined;
    const chain = [...parents, name].join(" -> ");
    if (parents.includes(name)) {
      if (hooks) refuseHook("Changelog script forward cycle: " + chain);
      return;
    }
    if (hooks && parents.length > MAX_SCRIPT_FORWARDS) refuseHook(`Changelog script forward depth exceeds ${MAX_SCRIPT_FORWARDS}: ${chain}`);
    const script = parsed.get(name);
    if (!script?.text.trim()) {
      if (!hooks) return;
      refuseHook(parents.length === 0 ? "Missing changelog hook: " + name
        : "Cannot resolve changelog script forward " + chain + ": missing or empty package.json script");
    }
    const { text, commands, spans, scope } = script;
    const step = npm.workflowSteps?.get(name);
    const job = step?.containerJob;
    const containerCommand = job !== undefined && unsupportedReleaseConstruct("container job", scope)
      && commands.find(words => needsReleaseProject(words, releasePaths));
    const unprovedLifecycle = uncertainLifecycle && knownWriters.canGenerate(name, undefined, true, [], lifecycle, configured);
    let recipient: ShellCommand | undefined;
    if (args.length > 0) {
      if (!recipients.has(name)) recipients.set(name, commandReceivingArguments(text, commands, spans));
      recipient = recipients.get(name);
    }
    if (npm.publicationCheck && (commands.length !== 1 || isIsolatedReleaseCommand(commands[0]) || recipient !== commands[0])) {
      refuseHook(`Script ${JSON.stringify(name)} must be one shell command that receives the appended argument. Compound lists, pipelines, subshells, and trailing commands are unsupported`);
    }
    const audit = releasePath || scope === "workflow" ? scope : "manifest";
    const shellConstruct = !unprovedLifecycle && inspectReleaseHookSubset(script, text, step?.label ?? name, audit, words => {
      if (releasePath) return true;
      return canReachGenerator(words, releasePaths);
    }, recipient ? { recipient, args } : undefined);
    const refusal = containerCommand && new ReleaseShellSubsetError(
      "opaque", "container job " + JSON.stringify(job), forwardToScript(containerCommand)?.target ?? job!, spans.get(containerCommand[0])!.start,
    );
    const construct = refusal ? { words: containerCommand!, problem: refusal.message, refusal } : shellConstruct;
    if (construct) {
      if (hooks) throw construct.refusal;
      if (!reportedConstructs.has(name)) {
        const { words, problem: contextProblem } = construct;
        inspect({ parents, name, names, text, words, effective: words, spans, forwardedSeparators: [], contextProblem });
        reportedConstructs.add(name);
      }
      visited.add(name);
      return;
    }
    const reachable = step ? releasePaths : knownWriters;
    const checkContext = releasePath || reachable.canGenerate(name)
      || (recipient !== undefined && canReachGenerator([...recipient, ...args], reachable));
    visited.add(name);
    if (step && !checkContext) return;
    const writtenCount = written.size;
    const cacheKey = args.length === 0 && !inheritedLoopReads
      ? JSON.stringify([checkContext, configuredHook, inheritedStdout, withoutAliases, aliases, lifecycle, configured, uncertainLifecycle, config, name, [...bindings].sort(), [...written].sort()])
      : undefined;
    let memo: CachedVisit | undefined;
    if (cacheKey !== undefined) {
      const depth = hooks ? parents.length : 0;
      const cached = withoutArgs.get(cacheKey);
      if (cached && cached.depth >= depth) {
        for (const file of cached.written) written.add(file);
        return;
      }
      memo = { depth, written: [] };
      withoutArgs.set(cacheKey, memo);
    }
    const invocationNames = checkContext ? names : knownWriters;
    if (unprovedLifecycle) {
      const lifecycleProblem = `Cannot determine npm ignore-scripts for lifecycle hook ${JSON.stringify(name)} that may write CHANGELOG.md. Set npm_config_ignore_scripts on the consuming step or use an explicit npm --ignore-scripts=true/false option. A project .npmrc applies when no environment override is present; user/global npm config and external env are uncertain`;
      const contextProblem = commands.some(words => redirectsChangelog(words, true)) ? lifecycleProblem + ". " + CHANGELOG_TRAVERSAL : lifecycleProblem;
      if (hooks) refuseHook(contextProblem);
      const words = commands[0];
      inspect({ parents, name, names, text, words, effective: words, spans, forwardedSeparators: [], contextProblem });
      return;
    }
    resolved?.set(name, text);
    const shellContext = new ReleaseShellContext();
    let mayHaveChanged = config.mayHaveChanged;
    const branches: HookWriteBranch[] = [];
    const loops = new Map<ShellToken, Set<string>>();
    const unconditional = npm.unconditionalOutput ? unconditionalReleaseCommands(commands) : undefined;
    const hiddenOutputs = releaseCommandsWithHiddenStdout(commands, unconditional);
    for (const words of commands) {
      // Different branches can both run across separate loop iterations.
      const loopReads = checkContext ? inheritedLoopReads ?? repeatedHookReads(words, loops) : undefined;
      if (checkContext && !loopReads) advanceHookWriteBranches(words, written, branches);
      const previouslyRan = mayHaveChanged;
      const effective = words === recipient ? [...words, ...args] : words;
      mayHaveChanged ||= mayChangeNpmConfig(effective);
      const forward = forwardToScript(effective);
      if (npm.publicationCheck) {
        if (!forward) assertPublicationCheckRecipient(effective, npm.publicationCheck.selfHosted);
        else if (forward.runner !== "npm" || !forward.target || !names.has(forward.target)
          || forward.unsupported || !forward.args.includes(PUBLICATION_CHECK_FLAG)) {
          refuseHook(`Script ${JSON.stringify(name)} must forward --check-pending through a declared npm script using --`);
        }
      }
      const implicitEnv = forward && isImplicitNpmEnv(forward, parsed.get("env")?.text);
      const implicitEnvProblem = implicitEnv && (checkContext || configuredHook || step)
        ? describeUnsupportedReleaseHook("npm's implicit env", step?.label ?? name) : undefined;
      // pnpm passes its delimiter through verbatim. A nested runner can consume
      // it, but the generator only accepts named options.
      const separators = effective.filter(token => forwardedSeparators.has(token));
      const contextProblem = implicitEnvProblem ?? (checkContext ? generatedHookProblem(effective, written, true, loopReads) : undefined)
        ?? forwardedBindingProblem(effective, bindings)
        ?? (checkContext ? releaseContextProblem(effective, names, shellContext.read(words)) : undefined);
      if (checkContext) shellContext.advance(words, effective);
      if (contextProblem) {
        if (hooks) refuseHook(contextProblem);
        inspect({ parents, name, names, text, words, effective, spans, forwardedSeparators: separators, contextProblem });
        return;
      }
      const stdoutVisible = inheritedStdout && !hiddenOutputs.has(words) && (!unconditional || unconditional.has(words));
      inspect({ parents, name, names: invocationNames, text, words, effective, spans, forwardedSeparators: separators, configuredHook, stdoutVisible });
      if (forward) {
        if (forward.target === undefined) {
          if (hooks) refuseHook(`Cannot resolve changelog script forward in ${JSON.stringify(name)}: expected a literal package.json script name`);
          continue;
        }
        if (forward.forwardedSeparator) forwardedSeparators.add(forward.forwardedSeparator);
        const isNpm = forward.runner === "npm";
        const clearsCanonical = forward.environment?.clearsCanonical;
        const fallback = clearsCanonical && previouslyRan ? "unknown" : configured;
        const policy = forwardedLifecycle(forward.lifecycle, lifecycle, fallback, forward.environment,
          previouslyRan ? "unknown" : withoutAliases, aliases);
        if (implicitEnv) continue;
        if (!names.has(forward.target) && (forward.optional || !hooks)) {
          if (!forward.optional && checkContext && isNpm && NPM_DEFAULT_SCRIPTS.has(forward.target)) {
            const contextProblem = describeUnsupportedReleaseHook("missing npm " + forward.target + " script", step?.label ?? name);
            inspect({ parents, name, names, text, words, effective, spans, forwardedSeparators: separators, contextProblem });
          }
          continue;
        }
        const inheritsSetting = forward.lifecycle === undefined && forward.environment === undefined;
        // An implicit reload can enable a sibling that preparation skipped.
        if (isNpm && checkContext && !npm.mainOnly && lifecycle === false && config.reloadable && previouslyRan && inheritsSetting
          && names.sequence(forward.target, true).length > 1) {
          const problem = `Cannot verify nested npm lifecycle for ${JSON.stringify(forward.target)} after an earlier command may have changed npm configuration. Use an explicit npm --ignore-scripts=true/false option`;
          if (hooks) refuseHook(problem);
          inspect({ parents, name, names, text, words, effective, spans, forwardedSeparators: separators, contextProblem: problem });
          return;
        }
        if (isNpm && entryPoints.has(forward.target) && collectingWorkflowEntries) {
          const settings = entryLifecycles.get(forward.target) ?? [];
          settings.push(policy);
          entryLifecycles.set(forward.target, settings);
        }
        const ambient = forward.environment?.active ?? lifecycle;
        const reloadable = isNpm
          ? clearsCanonical === true || (forward.lifecycle === true && ambient !== true) || (inheritsSetting && config.reloadable)
          : config.reloadable;
        visitSequence(forward.target, [...parents, name], policy, checkContext, isNpm, forward.args,
          isNpm && forward.bindings.length ? new Set([...bindings, ...forward.bindings]) : bindings,
          { reloadable, mayHaveChanged: previouslyRan }, written, loopReads,
          configuredHook || (scope === "workflow" && entryPoints.has(forward.target)), stdoutVisible);
      }
    }
    // A cached visit must still leave its possible writes visible to the caller.
    if (memo && written.size !== writtenCount) memo.written = [...written];
  }

  /** Take the implicit siblings from this invocation, and pass its exported policy into their bodies. */
  function visitSequence(
    target: string, parents: readonly string[], policy: InvocationLifecycle,
    releasePath: boolean, isNpm: boolean, args: readonly ShellToken[] = [], bindings?: ReadonlySet<string>,
    config: NpmConfigState = { reloadable: policy.nested !== false, mayHaveChanged: false },
    written = new Set<string>(), loopReads?: Set<string>, configuredHook = releasePath && parents.length === 0, inheritedStdout = true,
  ): void {
    for (const name of names.sequence(target, !npm.mainOnly && (!isNpm || policy.enabled !== false))) {
      const main = name === target;
      visit(name, main ? args : [], parents, { active: policy.nested, configured: policy.configured, withoutAliases: policy.withoutAliases, aliases: policy.aliases }, releasePath, bindings,
        isNpm && !main && policy.enabled === "unknown", config, written, loopReads, configuredHook, inheritedStdout);
      if ((main && args.length > 0) || parsed.get(name)!.commands.some(mayChangeNpmConfig)) config = { ...config, mayHaveChanged: true };
    }
  }

  const { lifecycle, workflowSteps } = npm;
  let collectingWorkflowEntries = true;
  for (const [step, { lifecycle }] of workflowSteps ?? []) visit(step, [], [], lifecycle, false);
  collectingWorkflowEntries = false;
  const projectPolicy = { enabled: activeNpmLifecycle(lifecycle), nested: activeNpmLifecycle(lifecycle),
    configured: configuredNpmLifecycle(lifecycle), withoutAliases: projectFallback(lifecycle) ?? "unknown",
    aliases: typeof lifecycle === "object" ? lifecycle.aliases : undefined };
  for (const hook of hooks ?? entryPoints) {
    if (!hooks && !names.has(hook)) continue;
    const stepPolicies = entryLifecycles.get(hook) ?? [];
    if (stepPolicies.length === 0 || npm.projectEntryPoints?.has(hook)) {
      visitSequence(hook, [], projectPolicy, true, true, npm.publicationCheck ? [PUBLICATION_CHECK_FLAG] : []);
    }
    for (const policy of stepPolicies) {
      visitSequence(hook, [], policy, true, true);
    }
  }
  if (hooks) return;
  for (const { commands } of parsed.values()) {
    for (const words of commands) {
      const forward = forwardToScript(words);
      if (forward?.target) targeted.add(forward.target);
    }
  }
  for (const name of names) {
    if (!entryPoints.has(name) && !targeted.has(name)) visit(name, [], [], workflowSteps?.get(name)?.lifecycle ?? lifecycle, false);
  }
  // A disconnected cycle has no root. Its own commands still need auditing.
  for (const name of names) {
    if (!visited.has(name)) visit(name, [], [], workflowSteps?.get(name)?.lifecycle ?? lifecycle, false);
  }
}

/** Check standalone commands against the same context rule before reading their options. */
function* standaloneHookCommands(commands: ShellCommand[], names?: ReadonlySet<string>): Generator<ShellCommand> {
  const hookPath = commands.some(words => needsReleaseProject(words, names));
  const shellContext = new ReleaseShellContext();
  const written = new Set<string>();
  const branches: HookWriteBranch[] = [];
  const loops = new Map<ShellToken, Set<string>>();
  for (const words of commands) {
    const loopReads = repeatedHookReads(words, loops);
    if (!loopReads) advanceHookWriteBranches(words, written, branches);
    const problem = generatedHookProblem(words, written, true, loopReads) ?? releaseContextProblem(words, names, shellContext.read(words), hookPath);
    if (problem) refuseHook(problem);
    yield words;
    shellContext.advance(words);
  }
}

type DateOption =
  | { kind: "version"; first: ShellToken; last: ShellToken }
  | { kind: "pin"; first: ShellToken; last: ShellToken; day: string }
  | { kind: "missing-day"; first: ShellToken; last: ShellToken }
  | { kind: "invalid-day"; first: ShellToken; last: ShellToken; day: string };

type ValidDateOption = Extract<DateOption, { kind: "version" | "pin" }>;

/** Preserve option/operand boundaries, including option-shaped --pm-arg data. */
export function optionPositions(args: readonly Pick<ShellToken, "value">[], allowOptionOperands = false): number[] {
  const positions: number[] = [];
  for (let i = 0; i < args.length; i++) {
    positions.push(i);
    const flag = args[i].value;
    if (VALUE_OPTIONS.has(flag) && args[i + 1] && (allowOptionOperands || flag === "--pm-arg" || !args[i + 1].value.startsWith("--"))) i++;
  }
  return positions;
}

/** A split option operand could inject a release option even in an otherwise unversioned invocation. */
function assertSingleWordGeneratorOperands(args: readonly ShellToken[]): void {
  for (const index of optionPositions(args)) {
    const flag = args[index].value;
    if (flag === "--version" || flag === "--release-version") continue; // The date-policy reader has a dedicated diagnostic.
    if (VALUE_OPTIONS.has(flag) && args[index + 1]?.multipleWords) {
      refuseHook("Unquoted or multiword expansion in the operand of " + flag);
    }
  }
}

/** Resolve the output, inspection flags, and argv consumed by the changelog adapter. */
export function changelogOutputTarget<T extends Pick<ShellToken, "value" | "unresolved">>(args: readonly T[]) {
  let output: Pick<ShellToken, "value" | "unresolved"> = { value: "CHANGELOG.md" };
  let outputWord: T | undefined;
  let invalidOption: string | undefined;
  let check = false;
  let stdout = false;
  const consumed = new Set<number>();
  const positions = optionPositions(args);
  for (const index of positions) {
    const word = args[index];
    if (word.value === "--check" || word.value === "--stdout") {
      check ||= word.value === "--check";
      stdout ||= word.value === "--stdout";
      consumed.add(index);
      continue;
    }
    const match = /^(-o|--output)(?:=(.*))?$/s.exec(word.value);
    if (!match) continue;
    const target = match[2] === undefined ? args[index + 1] : { value: match[2], unresolved: word.unresolved };
    if (!target?.value || target.value.startsWith("--")) {
      invalidOption ??= match[1];
      continue;
    }
    output = target;
    outputWord = match[2] === undefined ? args[index + 1] : word;
    consumed.add(index);
    if (match[2] === undefined) consumed.add(index + 1);
  }
  return { output, outputWord, invalidOption, check, stdout, consumed, positions };
}

/** Decode literal date options and retain their shell words for edits. */
export function readReleaseDateOptions(args: readonly ShellToken[]): DateOption[] {
  const options: DateOption[] = [];
  for (const index of optionPositions(args)) {
    const token = args[index];
    if (unresolvedVersionOption(token)) refuseUnresolvedVersionOption(token);
    const flag = token.value.split("=", 1)[0];
    if (flag === "--pm-arg") {
      const separate = token.value === flag;
      const operand = separate ? args[index + 1]?.value : token.value.slice(flag.length + 1);
      if (!operand) refuseHook("--pm-arg requires a value");
      const equals = operand.indexOf("=");
      if (separate && equals > 0 && VALUE_OPTIONS.has(operand.slice(0, equals))) {
        refuseHook("--pm-arg splits this separate option operand. Use the --pm-arg=<value> form");
      }
    }
    if (flag === "--") refuseHook("Unexpected delimiter -- in generator arguments");
    if (flag === OVERRIDE_DATE_FLAG) refuseHook("Explicit --date overrides the release heading. Remove --date and use a single release date policy");
    if ((flag === "--version" || flag === "--release-version") && (token.unresolved || (token.value === flag && args[index + 1]?.unresolved))) {
      refuseHook(`Unresolved ${flag} operand. Use --release-version-from-package or supply a literal release version`);
    }
    if (flag === "--version" || flag === "--release-version") {
      const value = token.value === flag ? args[index + 1]?.value : token.value.slice(flag.length + 1);
      if (!value || value.startsWith("--")) refuseHook(flag + " requires a value");
    }
    if (token.unresolved) {
      const name = literalOptionName(token);
      if (name !== undefined && name !== DATE_FLAG && name !== FALLBACK_DATE_FLAG && name !== PACKAGE_VERSION_FLAG) continue;
      refuseHook(`Unresolved option word in pm-changelog hook: ${JSON.stringify(token.value)}`);
    }
    if ((flag === DATE_FLAG || flag === PACKAGE_VERSION_FLAG) && token.value !== flag) {
      refuseHook("Unexpected value on the boolean " + flag);
    }
    if (token.value === DATE_FLAG) {
      options.push({ kind: "version", first: token, last: token });
      continue;
    }
    const separate = token.value === FALLBACK_DATE_FLAG;
    if (!separate && !token.value.startsWith(FALLBACK_DATE_FLAG + "=")) continue;
    const operand = separate ? args[index + 1] : token;
    const day = separate ? operand?.value : token.value.slice(FALLBACK_DATE_FLAG.length + 1);
    if (day === undefined || operand?.unresolved || !ISO_DAY.test(day)) {
      options.push({ kind: "missing-day", first: token, last: token });
      continue;
    }
    options.push({ kind: isRealCalendarDay(day) ? "pin" : "invalid-day", first: token, last: operand!, day });
  }
  if (options.some(option => option.kind === "version") && options.some(option => option.kind !== "version")) {
    refuseHook(`Mutually exclusive ${DATE_FLAG} and ${FALLBACK_DATE_FLAG}`);
  }
  return options;
}

/** Validate date options on the effective generator argv before editing or checking the heading. */
function hookDateOptions(args: readonly ShellToken[]): ValidDateOption[] {
  if (!hasVersionInput(args) && !args.some(({ value }) => /^--date(?:[-=]|$)/.test(value))) return [];
  const options = readReleaseDateOptions(args);
  if (!options.length) refuseHook("Versioned pm-changelog invocation without a date policy");
  return options.map(option => {
    if (option.kind === "missing-day" || option.kind === "invalid-day") refuseHook("Invalid --date-fallback operand, expected a real YYYY-MM-DD day");
    return option;
  });
}

/** Normalize calendar padding while preserving the release's sequence suffix. */
function calendarRelease(version: string | undefined): { day: string; suffix: string } {
  const match = version?.trim().match(/^v?(\d{4})\.(\d{1,2})\.(\d{1,2})(-\d+)?$/i);
  if (match) {
    const [, year, month, date, suffix = ""] = match;
    const day = `${year}-${month.padStart(2, "0")}-${date.padStart(2, "0")}`;
    // The generator validates with Date.UTC, which shifts years 0 to 99.
    if (Number(year) >= 100 && isRealCalendarDay(day)) return { day, suffix };
  }
  throw new Error(`Cannot verify the prepared release heading for calendar version ${JSON.stringify(version)}. A valid calendar version is required. ${RETIRE_UNPUBLISHED}`);
}

/** Read the last explicit version option, which takes precedence over the manifest. */
function literalReleaseVersion(args: ShellCommand, positions: readonly number[]): string | undefined {
  let version: string | undefined;
  for (const i of positions) {
    const word = args[i].value;
    const equals = word.indexOf("=");
    const flag = equals === -1 ? word : word.slice(0, equals);
    if (flag === "--version" || flag === "--release-version") {
      version = equals === -1 ? args[i + 1].value : word.slice(equals + 1);
    }
  }
  return version;
}

/** Ensure a literal version selects the same release as the stamped manifest. */
function assertReleaseCoordinate(explicit: string | undefined, packageVersion: string | undefined, advice = ""): void {
  if (explicit === undefined || packageVersion === undefined) return;
  const actual = calendarRelease(explicit);
  const expected = calendarRelease(packageVersion);
  if (actual.day + actual.suffix !== expected.day + expected.suffix) {
    throw new Error(`Prepared release version ${JSON.stringify(explicit)} does not match package release version ${JSON.stringify(packageVersion)}.${advice}`);
  }
}

/** Compare the options on one generator command with the verified merge day and release coordinate. */
function assertHeadingOptions(words: ShellCommand, mergeDay: string, packageVersion?: string, names?: ReadonlySet<string>, hook?: string): void {
  const args = changelogInvocation(words, names, hook)?.slice(1) ?? [];
  const positions = optionPositions(args);
  const option = hookDateOptions(args).at(-1);
  if (option) {
    const explicit = literalReleaseVersion(args, positions);
    const day = option.kind === "version" ? calendarRelease(explicit ?? packageVersion).day : option.day;
    if (day !== mergeDay) throw new Error(`Prepared release heading day ${day} differs from verified merge commit day ${mergeDay}. ${RETIRE_UNPUBLISHED}`);
    assertReleaseCoordinate(explicit, packageVersion, " " + RETIRE_UNPUBLISHED);
  }
  assertAllTagsCutoff(args, positions, mergeDay, packageVersion, " " + RETIRE_UNPUBLISHED);
}

/** Refuse suppression of the pending heading in a versioned all-tags release. */
export function assertPendingRelease(args: ShellCommand, positions: readonly number[] = optionPositions(args), advice = ""): void {
  if (hasVersionInput(args) && positions.some(i => args[i].value === "--all-release-tags")
    && positions.some(i => /^--no-pending-release(?:=|$)/.test(args[i].value))) {
    throw new Error("--no-pending-release suppresses the candidate heading. Remove it from the versioned --all-release-tags release hook." + advice);
  }
}

/** Read a cutoff operand with the pinned CLI's value boundary. */
function allTagsCutoffOperand(args: ShellCommand, index: number): string | undefined {
  const word = args[index];
  const separate = word.value === UNTIL_FLAG;
  const operand = separate ? args[index + 1] : word;
  const value = separate ? operand?.value : word.value.slice(UNTIL_FLAG.length + 1);
  return value && !value.startsWith("--") && !operand?.unresolved ? value : undefined;
}

/** All-tags generation uses an explicit cutoff as the pending release timestamp. */
export function assertAllTagsCutoff(
  args: ShellCommand, positions: readonly number[] = optionPositions(args), headingDate?: string, packageVersion?: string, advice = "",
): void {
  assertPendingRelease(args, positions, advice);
  if (!hasVersionInput(args) || !positions.some(i => args[i].value === "--all-release-tags")) return;
  const cutoffs = positions.filter(i => args[i].value === UNTIL_FLAG || args[i].value.startsWith(UNTIL_FLAG + "="));
  const index = cutoffs.pop();
  if (index === undefined) return;
  // npm can forward a later cutoff, but the generator must still parse each
  // earlier operand successfully before it applies the last one.
  for (const earlier of cutoffs) {
    if (!allTagsCutoffOperand(args, earlier)) throw new Error("--until requires a value." + advice);
  }
  const cutoff = allTagsCutoffOperand(args, index);
  const day = headingDate === undefined ? undefined
    : headingDate || calendarRelease(literalReleaseVersion(args, positions) ?? packageVersion).day;
  if (!cutoff || !isRealCalendarDay(cutoff)) {
    const remedy = day === undefined ? "Remove --until or specify a calendar day." : "Remove --until or set it to " + day + ".";
    throw new Error("Invalid --until operand for a versioned --all-release-tags hook, expected a real YYYY-MM-DD day. " + remedy + advice);
  }
  if (day !== undefined && cutoff !== day) {
    throw new Error(`The --until day ${cutoff} overrides the prepared release heading day ${day}. Remove --until or set it to ${day}.${advice}`);
  }
}

/** Refuse publication when a standalone generator's heading differs from the verified merge day. */
export function assertReleaseHeadingDate(scripts: readonly string[], mergeDay: string, packageVersion?: string, scriptNames?: ReadonlySet<string>): void {
  for (const script of scripts) {
    for (const words of standaloneHookCommands(parseSupportedReleaseHook(script).commands, scriptNames)) assertHeadingOptions(words, mergeDay, packageVersion, scriptNames);
  }
}

/** Verify the complete generator argv from each release hook before publication. */
export function assertReleaseHookHeadingDate(
  scripts: ReadonlyMap<string, string>, hooks: readonly string[], mergeDay: string, packageVersion?: string, lifecycle: NpmLifecyclePolicy = "unknown",
): void {
  visitChangelogScriptCommands(scripts, ({ effective, names, name }) => assertHeadingOptions(effective, mergeDay, packageVersion, names, name), hooks,
    undefined, undefined, { lifecycle });
}

type HookEdit = ShellTokenSpan & { text: string };

/** Apply source edits back to front so their offsets stay valid. */
function applyHookEdits(script: string, edits: Iterable<HookEdit>): string {
  for (const { start, end, text } of [...edits].sort((a, b) => b.start - a.start)) {
    script = script.slice(0, start) + text + script.slice(end);
  }
  return script;
}

/** Enable empty sections on each generator while preserving shell operators and redirections. */
export function includeEmptyReleaseSections(script: string, scriptNames?: ReadonlySet<string>): string {
  const { commands, spans } = parseSupportedReleaseHook(script);
  const edits = new Map<number, HookEdit>();
  for (const words of standaloneHookCommands(commands, scriptNames)) {
    const invocation = changelogInvocation(words, scriptNames);
    if (invocation === undefined || optionPositions(invocation.slice(1)).some(i => invocation[i + 1].value === INCLUDE_EMPTY_FLAG)) continue;
    const edit = generatorEmptyFlagEdit(invocation, spans);
    edits.set(edit.start, edit);
  }
  return applyHookEdits(script, edits.values());
}

/** Insert before an open option so it can still receive a forwarded operand. */
function generatorEmptyFlagEdit(invocation: ShellCommand, spans: WeakMap<ShellToken, ShellTokenSpan>): HookEdit {
  const local = invocation.filter(token => spans.has(token));
  const tail = local.at(-1)!;
  const span = spans.get(tail)!;
  const args = invocation.slice(1);
  const before = VALUE_OPTIONS.has(tail.value) && optionPositions(args).includes(args.indexOf(tail));
  const offset = before ? span.start : span.end;
  return { start: offset, end: offset, text: before ? INCLUDE_EMPTY_FLAG + " " : " " + INCLUDE_EMPTY_FLAG };
}

/** A standalone literal redirect has no executable that can render notes. */
function literalRedirectOnly(words: ShellCommand): boolean {
  return redirectOnly(words) && !hookSyntaxProblem(words) && words.every((word, index) => {
    const redirect = shellRedirection(word);
    if (!redirect) return true;
    const target = redirect.joined ? word : words[index + 1];
    return target && (redirect.joined || !shellRedirection(target)) && !target.unresolved && !hasBraceExpansion(target);
  });
}

/** Find possible final renderers, including those retained when an OR fallback masks a failed AND-list. */
function finalHookCommands(commands: ShellCommand[]): { last: ShellCommand[]; skippedByLoopControl: ReadonlySet<ShellCommand> } {
  type ShellTerminator = ReturnType<typeof releaseShellTerminator>;
  const alternatives: Array<{
    before: ShellCommand[]; branches: ShellCommand[]; skipped: ShellCommand[];
    hasElse: boolean; beforeExit: ShellTerminator; branchExit: ShellTerminator;
  }> = [];
  const loopEntries: Array<{ before: ShellCommand[]; maySkipRenderer?: boolean }> = [];
  const skippedByLoopControl = new Set<ShellCommand>();
  let last: ShellCommand[] = [];
  let skipped: ShellCommand[] = [];
  let skippedInPreviousList: ShellCommand[] = [];
  let afterOr = false;
  let afterAnd = false;
  let statusOnlyList = true;
  let terminated: ShellTerminator;
  let currentStage: ReleasePipelineStage | undefined;
  const terminations = new Map<ReleasePipelineStage | undefined, ShellTerminator>();
  for (const words of commands) {
    const stage = releasePipelineStage(words);
    if (stage !== currentStage) {
      terminations.set(currentStage, terminated);
      terminated = releasePipelineValue(terminations, stage);
      currentStage = stage;
    }
    let completedBranch = false;
    const startsLoop = isReleaseIterationHeader(words)
      || words.some(word => word.releaseKeyword && /^(?:while|until)$/.test(word.value));
    if (startsLoop && !afterAnd && !afterOr) last = [...new Set([...last, ...skippedInPreviousList])];
    for (const word of words) {
      if (!word.releaseKeyword) break;
      if (word.value === "do") loopEntries.push({ before: [...new Set([...last, ...skippedInPreviousList])] });
      if (word.value === "done") {
        const loop = loopEntries.pop();
        if (loop) last = [...new Set([...loop.before, ...last])];
      }
      if (word.value === "if") {
        // A successful conditional can mask the preceding list's failure.
        // An arm that renders again will replace these candidates.
        if (!afterAnd && !afterOr) last = [...new Set([...last, ...skippedInPreviousList])];
        alternatives.push({
          before: last, branches: [], skipped: [], hasElse: false, beforeExit: terminated, branchExit: undefined,
        });
      }
      const branch = alternatives.at(-1);
      if (branch && (word.value === "elif" || word.value === "else")) {
        branch.branches.push(...last);
        branch.skipped.push(...skippedInPreviousList);
        branch.hasElse = word.value === "else";
        last = branch.before;
        branch.branchExit ??= terminated;
        terminated = branch.beforeExit;
      }
      if (branch && word.value === "fi") {
        alternatives.pop();
        last = [...new Set([...branch.branches, ...last, ...(branch.hasElse ? [] : branch.before)])];
        terminated ??= branch.branchExit;
        skippedInPreviousList = [...branch.skipped, ...skippedInPreviousList];
        completedBranch = true;
      }
    }
    if (isReleaseIterationHeader(words)) continue;
    if (terminated && releaseHookCommand(words)) {
      const effect = terminated === "exec" ? "exec replaces the shell"
        : terminated === "return" ? "return leaves the script" : "exit terminates the shell";
      refuseHook("Cannot select a later renderer after " + effect + ". Use a single script entry point");
    }
    const terminator = isReleaseCommandStateLocal(words) ? undefined : releaseShellTerminator(words);
    terminated ??= terminator;
    if (terminator === "exit" && !afterAnd && overridesFailureWithSuccess(words)) {
      last = [...new Set([...last, ...skippedInPreviousList])];
    }
    const following = followingReleaseOperator(words);
    if (following === "pipe") continue;
    const producer = releaseOutputProducer(words);
    const status = rendererStatusName(producer);
    if ((status === "break" || status === "continue") && !isReleaseCommandStateLocal(producer)) {
      const level = Number(releaseShellBuiltin(producer)?.[1]?.value ?? 1);
      const scopes = Number.isInteger(level) && level > 0 ? loopEntries.slice(-level) : loopEntries;
      for (const loop of scopes) loop.maySkipRenderer = true;
    } else if (!status && releaseHookCommand(producer) && loopEntries.some(loop => loop.maySkipRenderer)) {
      skippedByLoopControl.add(producer);
    }
    const isStatus = status !== undefined;
    const redirectOnly = literalRedirectOnly(words);
    // A separate list can succeed even when an earlier AND-list skipped its last renderer.
    const masksPreviousFailure = !afterAnd && !afterOr && !terminator && skippedInPreviousList.length > 0
      && (redirectOnly || isStatus && status !== "false");
    if (masksPreviousFailure) last = [...new Set([...last, ...skippedInPreviousList])];
    if (afterOr && (redirectOnly || (isStatus && (status !== "false" || producer !== words)))) {
      last = [...new Set([...last, ...skipped])];
    }
    // A separate status-only list preserves the renderers already selected.
    // It may still make a skipped renderer observable by masking a prior failure.
    const preservesEarlierRenderers = isStatus && !terminator && statusOnlyList
      && loopEntries.length === 0 && alternatives.length === 0 && last.length > 0;
    if (preservesEarlierRenderers) last = [...new Set([...last, ...skippedInPreviousList])];
    if ((!words[0].releaseKeyword || words.length > 1)
      && terminator !== "exit" && terminator !== "return"
      && !redirectOnly
      && !preservesEarlierRenderers && !masksPreviousFailure
      && !((alternatives.length > 0 || loopEntries.length > 0 || isReleaseLoopCondition(words)
        || afterOr || (afterAnd && following !== undefined)) && isStatus)) {
      const prior = afterOr ? last.filter(command => !rendererStatusCommand(releaseOutputProducer(command))) : [];
      if (afterAnd) skipped.push(...last.filter(command => !rendererStatusCommand(releaseOutputProducer(command))));
      if (afterOr) skipped = [];
      last = [...prior, words];
      statusOnlyList &&= isStatus;
    }
    if (following === undefined) {
      if (!completedBranch) skippedInPreviousList = skipped;
      skipped = [];
      statusOnlyList = true;
    }
    afterOr = following === "or";
    afterAnd = following === "and";
  }
  return { last, skippedByLoopControl };
}

/** Refuse a selected renderer that might be skipped by loop control. */
function assertLoopRendererReachable(renderers: ShellCommand[], skippedByLoopControl: ReadonlySet<ShellCommand>): void {
  if (skippedByLoopControl.size && renderers.some(words => skippedByLoopControl.has(releaseOutputProducer(words)))) {
    refuseHook("Cannot select a later renderer after loop control. Use a single script entry point");
  }
}

/** Apply the same construct refusal to standalone options and renderer selection. */
function parseSupportedReleaseHook(text: string, hook = "standalone", args: readonly ShellToken[] = []) {
  const parsed = parseReleaseHook(text);
  const recipient = args.length ? commandReceivingArguments(text, parsed.commands, parsed.spans) : undefined;
  const construct = inspectReleaseHookSubset(parsed, text, hook, "hook", undefined, recipient ? { recipient, args } : undefined);
  if (construct) throw construct.refusal;
  return { ...parsed, recipient };
}

/** Require a set of prepared alternatives to agree on the renderer kind. */
function allPreparedRenderers(
  last: ShellCommand[], scripts: ReadonlyMap<string, string>, names: ReadonlySet<string>, hasGenerator: boolean, depth: number, hook: string,
  recipient?: ShellCommand, args: readonly ShellToken[] = [],
): "generator" | "custom" | undefined {
  if (depth > MAX_SCRIPT_FORWARDS) return undefined;
  let common: "generator" | "custom" | undefined;
  for (const words of last) {
    const producer = releaseOutputProducer(words);
    const command = releaseHookCommand(producer === recipient ? [...producer, ...args] : producer);
    if (!command) return undefined;
    const forward = scriptForward(basename(command[0].value), command.slice(1), names);
    let kind: "generator" | "custom" | undefined;
    if (hasGenerator && generatorCommand(command)) kind = "generator";
    else if (!forward) kind = customRendererOptions(command, hook).options.length > 0 ? "custom" : undefined;
    else if (forward.target && scripts.has(forward.target)) {
      const body = scripts.get(forward.target)!;
      const { commands, recipient: nextRecipient } = parseSupportedReleaseHook(body, forward.target, forward.args);
      const { last: next, skippedByLoopControl } = finalHookCommands(commands);
      assertLoopRendererReachable(next, skippedByLoopControl);
      kind = allPreparedRenderers(next, scripts, names, hasGenerator, depth + 1, forward.target, nextRecipient, forward.args);
    }
    if (!kind || (common && common !== kind)) return undefined;
    common = kind;
  }
  return common;
}

/** No-operand PM Changelog options, checked against the pinned CLI in release-renderer-switches.test.ts. */
const RENDERER_SWITCHES = new Set([
  "-h", "--all-release-tags", "--audit-evidence", "--breaking-changes", "--changelog-json", "--check",
  "--check-links", "--check-pending", "--check-preview", "--contributors", "--conventional", DATE_FLAG,
  "--dependency-updates", "--emoji-prefix", "--explain", "--fail-on-omitted", "--github-output", "--github-step-summary", "--help",
  INCLUDE_EMPTY_FLAG, "--include-links", "--include-metadata", "--json", "--milestones", "--no-check-diff",
  "--no-dependency-updates", "--no-links", "--no-pending-release", "--no-verify-remote-release-tags", PACKAGE_VERSION_FLAG, "--respect-item-release",
  "--set-output", "--since-previous-tag", "--stdin", "--stdout", "--suggest-semver", "--summary", "--until-release-tag",
]);

/** Find both the separator and actual flags with the same renderer operand rules. */
function customRendererOptions(invocation: ShellCommand, hook: string): { terminator?: ShellToken; options: ShellToken[] } {
  const args = invocation.slice(generatorEntryIndex(invocation) + 1);
  const options: ShellToken[] = [];
  for (const index of optionPositions(args, true)) {
    const token = args[index];
    if (hasBraceExpansion(token) || (token.unresolved && !literalOptionName(token))) {
      refuseHook(describeUnsupportedReleaseHook("dynamic custom renderer option", hook));
    }
    if (token.value === "--") return { terminator: token, options };
    if (token.value === INCLUDE_EMPTY_FLAG) options.push(token);
    const next = args[index + 1];
    if (VALUE_OPTIONS.has(token.value)) {
      if (!next) refuseHook(describeUnsupportedReleaseHook("Missing custom renderer operand for " + token.value, hook));
      if (token.value === "--title" && shellWordMayExpandToMultiple(next)) {
        refuseHook(describeUnsupportedReleaseHook("non-scalar custom renderer --title operand", hook));
      }
    } else if (/^--?[a-z]/i.test(token.value) && !token.value.includes("=") && !RENDERER_SWITCHES.has(token.value)
      && (!next || next.value === INCLUDE_EMPTY_FLAG || next.value === "--")) {
      refuseHook(describeUnsupportedReleaseHook("Ambiguous custom renderer operand for " + token.value, hook));
    }
  }
  return { options };
}

const RENDERER_STATUS_COMMANDS = new Set(["git", "test", "[", "[[", "true", "false", ":"]);

/** Read the actual status command name through its wrappers. */
function rendererStatusName(words: ShellCommand): string | undefined {
  const builtin = releaseShellBuiltin(words)?.[0].value;
  if (builtin === "break" || builtin === "continue" || (builtin === "exit" && !isReleaseCommandStateLocal(words))) return builtin;
  const command = releaseHookCommand(words);
  const name = command && basename(command[0].value);
  if (name === "echo" && stderrRendererLog(words)) return "stderr log";
  return name && RENDERER_STATUS_COMMANDS.has(name) ? name : undefined;
}

/** Determine whether a literal logging command sends stdout to stderr. */
function stderrRendererLog(words: ShellCommand): boolean {
  // Duplicating a descriptor refers to its current destination, so walk left to right.
  let stdout = false;
  let stderr = true;
  for (const [index, token] of words.entries()) {
    const redirect = shellRedirection(token);
    if (!redirect) continue;
    const { operator, joined } = redirect;
    const match = /^([12]?)(>|>>|>\||>&)$/.exec(operator);
    if (operator === "&>" || operator === "&>>") {
      stdout = false;
      stderr = false;
    }
    if (!match) continue;
    const target = joined ? token.value.slice(operator.length) : words[index + 1]?.value;
    const toStderr: boolean = match[2] === ">&" ? target === "2" ? stderr : target === "1" && stdout : target === "/dev/stderr" && stderr;
    if (match[1] === "2") stderr = toStderr;
    else stdout = toStderr;
  }
  return stdout;
}

/** Identify bookkeeping or stderr logging after rendering. */
function rendererStatusCommand(words: ShellCommand): boolean {
  return rendererStatusName(words) !== undefined;
}

/** An explicit exit operand can turn a failed preceding list into a successful hook. */
function overridesFailureWithSuccess(words: ShellCommand): boolean {
  const args = releaseShellBuiltin(words)!;
  const operand = args[args[1]?.value === "--" ? 2 : 1];
  return operand !== undefined && (Boolean(operand.unresolved)
    || (/^[+-]?\d+$/.test(operand.value) && BigInt(operand.value) % 256n === 0n));
}

/** Alternatives need no custom argument when all of their terminal generators receive the flag directly. */
function finalHookCommand(
  commands: ShellCommand[], hasGenerator: boolean, scripts: ReadonlyMap<string, string>, allowStatusOnly: boolean, hook: string,
): ShellCommand | undefined {
  const { last, skippedByLoopControl } = finalHookCommands(commands);
  assertLoopRendererReachable(last, skippedByLoopControl);
  if (last.length > 1) {
    if (allPreparedRenderers(last, scripts, new Set(scripts.keys()), hasGenerator, 0, hook)) return undefined;
    refuseHook("Custom hook has alternative renderers. Use a single script entry point");
  }
  const terminal = last.at(-1) ?? [];
  if (isIsolatedReleaseCommand(terminal) && hookSyntaxProblem(terminal) === "Shell grouping or substitution") {
    refuseHook("Cannot edit a renderer inside shell grouping. Use a single script entry point");
  }
  const producer = releaseOutputProducer(terminal);
  const status = rendererStatusCommand(producer);
  const program = releaseHookCommand(producer)?.[0].value;
  if (!status && (hasGenerator || (program && basename(program)) !== "echo")) return terminal;
  const candidates = [...new Set(commands.map(releaseOutputProducer))].filter(words =>
    !isReleaseIterationHeader(words) && releaseHookCommand(words) && !rendererStatusCommand(words));
  if (!status) {
    if (candidates.some(candidate => candidate !== producer)) {
      refuseHook(describeUnsupportedReleaseHook("ambiguous output from trailing " + program, hook));
    }
    return terminal;
  }
  // A trailing status command can belong to the same list as its renderer.
  // A separate status-only list still needs the rest of the hook for context.
  const end = commands.indexOf(terminal);
  let start = end;
  while (start > 0 && followingReleaseOperator(commands[start - 1]) !== undefined) start--;
  const list = new Set(commands.slice(start, end).map(releaseOutputProducer));
  const listRenderers = candidates.filter(words => list.has(words));
  const renderers = listRenderers.length === 0 ? candidates : listRenderers;
  assertLoopRendererReachable(renderers, skippedByLoopControl);
  if (renderers.length === 0 && allowStatusOnly) return undefined;
  if (renderers.length === 1) return renderers[0];
  if (allPreparedRenderers(renderers, scripts, new Set(scripts.keys()), hasGenerator, 0, hook)) return undefined;
  refuseHook("Cannot identify one renderer before the trailing status command. Use a single script entry point");
}

/** Count npm option boundaries between a configured custom hook and its final executable. */
function customForwardDelimiters(
  invocation: ShellCommand, scripts: ReadonlyMap<string, string>, hasGenerator: boolean, allowStatusOnly: boolean, rendersNotes: () => boolean, hook: string, locations: WeakMap<ShellToken, ShellTokenSpan>,
): { count: number; terminator?: ShellToken; options?: ShellToken[] } | undefined {
  const names = new Set(scripts.keys());
  let count = 0;
  let blockedTarget: string | undefined;
  const sources = [{ hook, spans: locations }];
  for (let depth = 0; depth <= MAX_SCRIPT_FORWARDS; depth++) {
    const program = basename(invocation[0].value);
    const forward = scriptForward(program, invocation.slice(1), names);
    if (!forward) {
      // Preserve a generator's trailing status checks, logging and Git steps.
      if (hasGenerator && (generatorCommand(invocation) || DATA_CONSUMERS.has(program)
        || [":", "true", "false", "git"].includes(program))) return undefined;
      const { terminator, options } = customRendererOptions(invocation, hook);
      if (blockedTarget && options.length === 0) refuseHook("Custom script " + JSON.stringify(blockedTarget) + " cannot receive forwarded arguments. Move the logic into a script file");
      return { count, terminator, options };
    }
    const text = scripts.get(forward.target!);
    if (isImplicitNpmEnv(forward, text)) refuseHook(describeUnsupportedReleaseHook("npm's implicit env", hook));
    if (forward.optional && !text) {
      if (!allowStatusOnly && !rendersNotes()) {
        // A wrapper can consume its own program and run a token that came
        // from the caller's forwarded argv. Report the source that owns it.
        const token = invocation[0];
        const source = sources.find(({ spans }) => spans.has(token))!;
        throw new ReleaseShellSubsetError("control", "missing optional renderer " + forward.target +
          " without an unconditional notes generator", source.hook, source.spans.get(token)!.start);
      }
      return undefined;
    }
    if (forward.unsupported) {
      refuseHook(describeUnsupportedReleaseHook("Custom renderer argument " + JSON.stringify(forward.unsupported) + " before npm's --", hook));
    }
    if (forward.runner === "npm" && !forward.npmSeparator) count++;
    if (!text) refuseHook(describeUnsupportedReleaseHook("missing renderer " + forward.target, hook));
    hook = forward.target!;
    const { commands, spans, recipient: attached } = parseSupportedReleaseHook(text, hook, forward.args);
    sources.push({ hook, spans });
    const recipient = attached ?? commandReceivingArguments(text, commands, spans);
    const terminal = finalHookCommand(commands, hasGenerator, scripts, allowStatusOnly, hook);
    if (!terminal) return undefined;
    const producer = releaseOutputProducer(recipient && releaseHookCommand(recipient) && !rendererStatusCommand(recipient) ? recipient : terminal);
    if (producer !== recipient) blockedTarget = forward.target;
    const next = releaseHookCommand(producer === recipient ? [...producer, ...forward.args] : producer);
    if (!next) refuseHook("Custom script " + JSON.stringify(forward.target) + " cannot receive forwarded arguments. Move the logic into a script file");
    invocation = next;
  }
  refuseHook("Custom script forward depth exceeds " + MAX_SCRIPT_FORWARDS);
}

/** A generator writing files or redirected stdout is not the notes renderer. */
function hookGeneratorRendersNotes(script: string, scripts: ReadonlyMap<string, string>, hook: string): boolean {
  const inputs = new Map(scripts).set(hook, script);
  let renders = false;
  visitChangelogScriptCommands(inputs, ({ stdoutVisible, effective, names, name }) => {
    const args = changelogArguments(effective, names, name);
    if (stdoutVisible && args && changelogOutputTarget(args).stdout) {
      renders = true;
    }
  }, [hook], undefined, undefined, { lifecycle: true, mainOnly: true, unconditionalOutput: true });
  return renders;
}

/** Save the flag and any npm delimiters on the root caller, preserving shared target scripts. */
export function includeEmptyCustomHook(
  script: string, scripts: ReadonlyMap<string, string>, hasGenerator = false, allowStatusOnly = false, hook = "release:notes",
): string {
  const { commands, spans } = parseSupportedReleaseHook(script, hook);
  const terminal = finalHookCommand(commands, hasGenerator, scripts, allowStatusOnly, hook);
  const invocation = terminal && releaseHookCommand(releaseOutputProducer(terminal));
  if (!invocation) return script;
  const [program, ...args] = invocation;
  const separator = scriptForward(basename(program.value), args)?.npmSeparator;
  const boundary = separator ? args.indexOf(separator) : -1;
  const rendersNotes = () => hasGenerator && hookGeneratorRendersNotes(script, scripts, hook);
  const route = customForwardDelimiters(invocation, scripts, hasGenerator, allowStatusOnly, rendersNotes, hook, spans);
  if (!route) return script; // The generator receives the flag in its own script.
  const { count, terminator, options = [] } = route;
  const redundant = args.slice(0, Math.max(0, boundary)).filter(word => word.value === INCLUDE_EMPTY_FLAG);
  // Removal requires evidence that both the local token and the one supplied
  // by a callee are flags. Preserve historical placement for saved argv.
  if (options.some(word => !spans.has(word))) redundant.push(...options.filter(word => spans.has(word)));
  const edits: HookEdit[] = [];
  for (const word of redundant) {
    const { start, end } = spans.get(word)!;
    const padding = /^[ \t]*/.exec(script.slice(end))![0].length;
    edits.push({ start, end: end + padding, text: "" });
  }
  if (options.length) return applyHookEdits(script, edits);
  if (terminator && !spans.has(terminator)) {
    refuseHook("Custom renderer ends option parsing in a shared script. Use a single script entry point");
  }
  // Reuse a saved flag still blocked by an npm boundary. If all boundaries are
  // open, the effective argv already showed that this text is only an operand.
  const flag = count > 0 ? args.slice(boundary + 1).find(word => word.value === INCLUDE_EMPTY_FLAG) : undefined;
  const before = flag ?? terminator;
  const offset = before ? spans.get(before)!.start : spans.get(invocation.at(-1)!)!.end;
  const option = "-- ".repeat(count) + INCLUDE_EMPTY_FLAG;
  const text = flag ? "-- ".repeat(count) : terminator ? option + " " : " " + option;
  edits.push({ start: offset, end: offset, text });
  return applyHookEdits(script, edits);
}

/** An empty replacement restores the standing version policy. */
function validateReplacementDay(headingDate: string): void {
  if (headingDate && !isRealCalendarDay(headingDate)) {
    refuseHook("Release heading date must be YYYY-MM-DD and name a real calendar day, received " + JSON.stringify(headingDate));
  }
}

/** Refresh the inline pins, or restore the standing policy for a current version. */
export function rewriteReleaseHeadingDate(script: string, headingDate: string, scriptNames?: ReadonlySet<string>): string {
  validateReplacementDay(headingDate);
  const { commands, spans } = parseSupportedReleaseHook(script);
  const source = { text: script, spans, edits: new Map<number, HookEdit>() };
  const options = [...standaloneHookCommands(commands, scriptNames)].flatMap(words => hookDateOptions(changelogInvocation(words, scriptNames)?.slice(1) ?? []));
  rewriteDateOptions(options, headingDate, () => source);
  return applyHookEdits(script, source.edits.values());
}

type EditableScript = Pick<ChangelogScriptCommand, "text" | "spans"> & { edits: Map<number, HookEdit> };

/** Allocate a flag once per effective generator argv, including its npm arguments. */
export function includeEmptyForwardedGenerators(
  scripts: ReadonlyMap<string, string>, hooks: readonly string[], lifecycle: NpmLifecyclePolicy,
): Map<string, string> {
  const sources = new Map<string, EditableScript>();
  const owners = new WeakMap<ShellToken, EditableScript>();
  const invocations = new Map<ShellToken, { argv: ShellCommand; flags: ShellToken[]; direct: boolean }[]>();
  visitChangelogScriptCommands(scripts, ({ name, names, text, spans, words, effective }) => {
    const source = sources.get(name) ?? { text, spans, edits: new Map<number, HookEdit>() };
    sources.set(name, source);
    for (const word of words) owners.set(word, source);
    const argv = changelogInvocation(effective, names, name);
    if (!argv) return;
    const [entry, ...args] = argv;
    const flags = optionPositions(args).map(index => args[index]).filter(word => word.value === INCLUDE_EMPTY_FLAG);
    const cases = invocations.get(entry) ?? [];
    cases.push({ argv, flags, direct: source.spans.has(entry) });
    invocations.set(entry, cases);
  }, hooks, undefined, undefined, { lifecycle });
  for (const [entry, cases] of invocations) {
    const owner = owners.get(entry)!;
    const needsFlag = cases.find(call => call.flags.length === 0);
    const retained = cases[0].flags.find(flag => owner.spans.has(flag) && cases.every(call => call.flags.includes(flag)));
    if (!needsFlag && !retained) continue;
    if (needsFlag) {
      const edit = needsFlag.direct ? generatorEmptyFlagEdit(needsFlag.argv, owner.spans) : {
        start: owner.spans.get(entry)!.end, end: owner.spans.get(entry)!.end, text: " " + INCLUDE_EMPTY_FLAG,
      };
      owner.edits.set(edit.start, edit);
    }
    for (const { flags } of cases) for (const flag of flags) {
      if (flag === retained) continue;
      const source = owners.get(flag)!;
      const { start, end } = source.spans.get(flag)!;
      const padding = /^[ \t]*/.exec(source.text.slice(end))![0].length;
      source.edits.set(start, { start, end: end + padding, text: "" });
    }
  }
  return new Map([...sources].map(([name, { text, edits }]) => [name, applyHookEdits(text, edits.values())]));
}

/** Pin or restore the original words, even when a caller supplied the date operand. */
function rewriteDateOptions(options: ValidDateOption[], headingDate: string, sourceOf: (token: ShellToken) => EditableScript): void {
  const replacement = headingDate ? FALLBACK_DATE_FLAG + " " + headingDate : DATE_FLAG;
  for (const option of options) {
    if (option.kind === "version" && !headingDate) continue;
    const firstSource = sourceOf(option.first);
    const lastSource = sourceOf(option.last);
    const first = firstSource.spans.get(option.first)!;
    const last = lastSource.spans.get(option.last)!;

    // A redirection between the option and its operand can be dropped from
    // argv by commandCandidates. Preserve it when rewriting the source.
    if (firstSource !== lastSource && headingDate) {
      lastSource.edits.set(last.start, { ...last, text: headingDate });
    } else if (firstSource !== lastSource || (option.first !== option.last
      && !/^(?:[ \t\r]|\\\n)*$/.test(firstSource.text.slice(first.end, last.start)))) {
      lastSource.edits.set(last.start, { ...last, text: "" });
      firstSource.edits.set(first.start, { ...first, text: replacement });
    } else {
      firstSource.edits.set(first.start, { start: first.start, end: last.end, text: replacement });
    }
  }
}

/** Rewrite all heading options received by the manifest's resolved release hooks. */
export function rewriteReleaseHookDates(
  scripts: ReadonlyMap<string, string>, hooks: readonly string[], headingDate: string, lifecycle: NpmLifecyclePolicy = "unknown",
  packageVersion?: string,
): Map<string, string> {
  validateReplacementDay(headingDate);
  type ScriptSource = EditableScript & { name: string };
  const sources = new Map<string, ScriptSource>();
  const owners = new WeakMap<ShellToken, ScriptSource>();
  const changedContracts = new Set<string>();
  visitChangelogScriptCommands(scripts, ({ parents, name, names, text, spans, words, effective, forwardedSeparators }) => {
    let source = sources.get(name);
    if (!source) {
      source = { name, text, spans, edits: new Map() };
      sources.set(name, source);
    }
    for (const token of words) owners.set(token, source);
    const received = changelogInvocation(effective, names, name)?.slice(1) ?? [];
    // Preparation can repair a delimiter from an older pnpm hook at its source.
    // A separator consumed as --pm-arg data must remain in the command.
    const separators = optionPositions(received).map(i => received[i]).filter(token => forwardedSeparators.includes(token));
    const args = received.filter(token => !separators.includes(token));
    const options = hookDateOptions(args);
    const positions = optionPositions(args);
    if (options.length) assertReleaseCoordinate(literalReleaseVersion(args, positions), packageVersion);
    assertAllTagsCutoff(args, positions, headingDate, packageVersion);
    if (!headingDate) {
      for (const { first, last } of options) {
        const caller = owners.get(last)!;
        if (owners.get(first) === caller) continue;
        const path = [...parents, name];
        for (const target of path.slice(path.indexOf(caller.name) + 1)) changedContracts.add(target);
      }
    }
    rewriteDateOptions(options, headingDate, token => owners.get(token)!);
    if (options.length > 0) {
      for (const separator of separators) {
        const owner = owners.get(separator)!;
        const span = owner.spans.get(separator)!;
        const space = /^[ \t]*/.exec(owner.text.slice(span.end))![0];
        owner.edits.set(span.start, { start: span.start, end: span.end + space.length, text: "" });
      }
    }
  }, hooks, undefined, undefined, { lifecycle });
  if (changedContracts.size) {
    for (const [name, text] of scripts) {
      if (sources.has(name)) continue;
      for (const words of parseReleaseHook(text).commands) {
        const invocation = releaseHookCommand(words);
        if (invocation && DATA_CONSUMERS.has(basename(invocation[0].value)) && !hookSyntaxProblem(words)) continue;
        const callers = candidateScriptRunners(words);
        if (callers.some(([runner, ...args]) => {
          const forward = scriptForward(basename(runner.value), args);
          const target = forward?.target ?? bunShorthand(runner, args);
          return (forward && !target) || (target && changedContracts.has(target));
        }) || scriptReferenceWords(words).some(word => changedContracts.has(word))) {
          refuseHook("Restoring a forwarded date operand would change the argument contract used by " + JSON.stringify(name));
        }
      }
    }
  }
  return new Map([...sources].map(([name, { text, edits }]) => [name, applyHookEdits(text, edits.values())]));
}
