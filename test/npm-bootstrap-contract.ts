/** Inspect every command in bootstrap steps rather than exempting the whole script. */
import assert from "node:assert/strict";
import { commandArguments, commandName, hasBraceExpansion, recordBraceExpansion, shellWordMayExpandToMultiple, tokenizeCommandsWithSpans, withoutRedirections, type ShellCommand, type ShellToken } from "../shell-scan.ts";
import { releaseShellWordSource } from "../release-shell-constructs.ts";

import { npxFrontend, parseNpmArgv, type NpmArgument } from "./npm-argv.ts";

/** npm subcommands that install dependencies. */
const INSTALL_SUBCOMMANDS = new Set([
  "install", "i", "in", "ins", "inst", "insta", "instal", "isnt", "isnta", "isntal", "isntall", "add",
  "ci", "ic", "clean-install", "install-clean", "isntall-clean", "install-test", "installt", "it",
  "install-ci-test", "cit", "sit", "clean-install-test",
]);

/** npm update and its aliases also acquire packages. */
const UPDATE_SUBCOMMANDS = new Set(["update", "up", "u", "upgrade", "udpate"]);

/** Acquisition by this npm invocation or the arguments passed to its child. */
type NpmInvocation = { installs: true } | { installs: false; child?: NpmArgument[]; call?: NpmArgument };

/** Normalize npm's camel-case command aliases. */
function normalizeSubcommand(word: string): string {
  return word.replace(/[A-Z]/g, letter => "-" + letter.toLowerCase());
}

/** Directory package specs can populate the exec cache even with prompts disabled. */
function isDirectorySpec(target: string): boolean {
  const named = /^(?:@[^/]+\/[^@/]+|[^/@\\:]+)@(.+)$/.exec(target);
  const spec = named?.[1] ?? target;
  if (/\.(?:tgz|tar\.gz|tar)$/i.test(spec)) return false;
  if (/^(?:file:|[.]|~[/\\]|[/\\]|[a-z]:)/i.test(spec)) return true;
  // An unscoped owner/repository shorthand is git, whereas a deeper
  // filesystem path or a path with a trailing slash is a directory.
  return !spec.startsWith("@") && !/^[a-z][a-z+.-]*:/i.test(spec) && /[/\\]/.test(spec) &&
    !/^[^/\\]+\/[^/\\]+$/.test(spec);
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
function mayExpandToMultipleWords(token: ShellToken, raw: string): boolean {
  if (shellWordMayExpandToMultiple(token)) return true;
  const skeleton = expansionSkeleton(raw);
  if (/[*?]|[+@!]\(/.test(skeleton)) return true;
  const bracket = skeleton.indexOf("[");
  if (bracket !== -1 && skeleton.indexOf("]", bracket + 1) !== -1) return true;
  const probe: ShellToken = { ...token };
  recordBraceExpansion(probe, skeleton);
  return hasBraceExpansion(probe);
}

/** Find the npm subcommand and exec target while consuming only npm-owned options. */
function classifyNpm(program: "npm" | "npx", words: NpmArgument[]): NpmInvocation {
  const { positional, yes, packages, call } = parseNpmArgv(program === "npx" ? npxFrontend(words) : words);
  const subcommand = program === "npx" ? "exec" : normalizeSubcommand(positional.shift()?.value ?? "");
  if (subcommand !== "exec" && subcommand !== "x") {
    return { installs: INSTALL_SUBCOMMANDS.has(subcommand) || UPDATE_SUBCOMMANDS.has(subcommand) };
  }

  // The parsed call is a usage conflict before acquisition or child execution.
  // An expanded option can consume an otherwise positional word, and braces
  // or globs can turn an apparent positional into options, so only a fully
  // resolved argv with one argument per word proves an early refusal.
  if (call?.value && positional.length && words.every(word => !word.unresolved)) {
    return { installs: false };
  }

  // npm refuses missing packages only for a literal false. Null (including
  // negated boolean aliases with a null operand) is not an acquisition veto.
  // npm forces yes only when it resolves a directory as the positional
  // command, not when that same directory is requested via --package.
  const target = positional[0]?.value;
  const acquires = packages.length > 0 ? yes !== false
    : target !== undefined && (yes !== false || isDirectorySpec(target));
  return acquires ? { installs: true } : { installs: false, child: positional, call };
}

/** Keep the source token and npm argv spelling when the walker needs a protected token. */
type OriginalWords = Map<ShellToken, { source: ShellToken; value: string }>;

/** Replace only the basename so shell assignments, options and redirections keep their role. */
function protectProgram(token: ShellToken, originals: OriginalWords, spelling = token.value): ShellToken {
  // The shared walker splits basenames on slashes. Normalize the final
  // separator while preserving the original argv for the contract result.
  const value = spelling.replace(/(^|[\\/])(npm|npx|timeout)(?:\.cmd)?$/,
    (_match, separator: string, program: string) => (separator ? "/" : "") + "npm-check-" + program);
  if (value === token.value) return token;
  const protectedToken = { ...token, value };
  originals.set(protectedToken, { source: originals.get(token)?.source ?? token, value: spelling });
  return protectedToken;
}

/** Follow shell wrappers and installed runners to an install or an exec shell payload. */
function installingCommand(
  command: ShellCommand, originals: OriginalWords, depth: number, source: (token: ShellToken) => string,
): string[][] {
  let executing = command;
  while (executing.length > 0) {
    const name = commandName(executing);
    const args = commandArguments(executing);
    if (name === "npm-check-timeout") {
      // timeout has one duration operand after its options.
      let index = 0;
      while (args[index]?.value.startsWith("-")) {
        const flag = args[index++].value;
        if (flag === "--") break;
        if (["-s", "--signal", "-k", "--kill-after"].includes(flag)) index++;
      }
      executing = args.slice(index + 1);
      continue;
    }
    if (name !== "npm-check-npm" && name !== "npm-check-npx") return [];
    const program = name === "npm-check-npm" ? "npm" : "npx";
    const rawArgs = args.map(token => originals.get(token) ?? { source: token, value: token.value });
    const words = rawArgs.map(word => word.value);
    // An expanding word cannot prove the argument boundary or a readable call.
    const classification = classifyNpm(program, rawArgs.map(({ source: token, value }, argumentIndex) => ({
      value, argumentIndex, unresolved: token.unresolved || mayExpandToMultipleWords(token, source(token)) || undefined,
    })));
    if (classification.installs) return [[program, ...words]];
    if (classification.call !== undefined) {
      // The shared shell tokenizer stops after eight evaluation levels.
      // Refuse an unreadable call rather than treating it as install-free.
      if (classification.call.unresolved) return [[program, ...words]];
      if (classification.call.value) {
        return depth >= 8 ? [[program, ...words]] : scanNpmInstalls(classification.call.value, depth + 1);
      }
    }
    if (classification.child === undefined) return [];
    executing = classification.child.map(({ value, argumentIndex }) => {
      const token = args[argumentIndex]!;
      return value === words[argumentIndex] ? token : protectProgram(token, originals, value);
    });
  }
  return [];
}

/** Inspect top-level and exec shell payloads with the shell scanner's depth budget. */
function scanNpmInstalls(script: string, depth: number): string[][] {
  const installs: string[][] = [];
  const { commands, spans } = tokenizeCommandsWithSpans(script, depth, true);
  const source = (token: ShellToken): string => {
    const span = spans.get(token);
    return releaseShellWordSource(token) ?? (span ? script.slice(span.start, span.end) : token.value);
  };
  for (const tokens of commands) {
    // Redirection words are not npm arguments (`npm run x > notes.md`).
    const command = withoutRedirections(tokens);
    // Keep npm and npx in command position instead of letting the shared
    // shell scanner consume their runner prefixes. Printed arguments stay inert.
    const originals: OriginalWords = new Map();
    const protectedCommand = command.map(token => protectProgram(token, originals));
    installs.push(...installingCommand(protectedCommand, originals, depth, source));
  }
  return installs;
}

/** Enumerate npm installation commands across shell separators and install aliases. */
export function npmInstalls(script: string): string[][] {
  return scanNpmInstalls(script, 0);
}

/** Keep every metadata-only reconciliation step free of dependency installation. */
export function assertNoNpmInstalls(script: string): void {
  assert.deepEqual(npmInstalls(script), [], "reconciliation must not install npm packages");
}

/** Permit exactly the pinned npm bootstrap into a job-local prefix. */
export function assertPinnedNpmBootstrap(script: string): void {
  const installs = npmInstalls(script);
  assert.equal(installs.length, 1, "only the pinned npm install is allowed");
  assert.deepEqual(installs[0], ["npm", "install", "--prefix", "$RUNNER_TEMP/npm-11.21.0", "npm@11.21.0", "--ignore-scripts", "--no-audit", "--no-fund"], "only the pinned npm install is allowed");
}
