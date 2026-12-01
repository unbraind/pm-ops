/** Inspect every command in bootstrap steps rather than exempting the whole script. */
import assert from "node:assert/strict";
import { commandArguments, commandName, tokenizeCommands, type ShellCommand, type ShellToken } from "../shell-scan.ts";

/** How an npm option consumes argv, including options that affect exec acquisition. */
type NpmOption = "value" | "flag" | "fixed" | "browser" | "color" | "nullable" | "package" | "short-p" |
  "yes" | "no-yes" | "no-install";

/** npm 11 configuration names and shorthand expansions, grouped by operand behavior. */
const NPM_OPTIONS = new Map<string, NpmOption>([
  ...[
    "access", "allow-directory", "allow-file", "allow-git", "allow-remote", "allow-scripts", "also", "archive",
    "audit-level", "auth-type", "before", "ca", "cache", "cache-max", "cache-min", "cafile", "call", "cert", "cidr",
    "cpu", "depth", "diff", "diff-dst-prefix", "diff-src-prefix", "diff-unified", "editor", "expect-result-count", "expires",
    "fetch-retries", "fetch-retry-factor", "fetch-retry-maxtimeout", "fetch-retry-mintimeout", "fetch-timeout",
    "from", "git", "globalconfig", "heading", "https-proxy", "_auth", "include", "init-author-email", "init-author-name",
    "init-author-url", "init-license", "init-module", "init-type", "init-version", "init.author.email", "init.author.name",
    "init.author.url", "init.license", "init.module", "init.version", "install-strategy", "key", "libc", "local-address",
    "location", "lockfile-version", "loglevel", "logs-dir", "logs-max", "maxsockets", "max-sockets", "message",
    "min-release-age", "min-release-age-exclude", "name", "node-gyp", "node-options", "noproxy", "omit", "only", "orgs",
    "orgs-permission", "os", "otp", "pack-destination", "packages", "packages-and-scopes-permission", "password",
    "prefix", "preid", "provenance-file", "proxy", "registry", "replace-registry-host", "save-prefix", "sbom-format",
    "sbom-type", "scope", "scopes", "script-shell", "searchexclude", "searchlimit", "searchopts", "searchstaleness",
    "shell", "tag", "tag-version-prefix", "to", "token-description", "umask", "user-agent", "userconfig", "viewer",
    "which", "workspace",
  ].map((name): [string, NpmOption] => ["--" + name, "value"]),
  ...[
    "-C", "-L", "-c", "-m", "-w", "-reg", "--reg", "-enjoy-by", "--enjoy-by",
  ].map((name): [string, NpmOption] => [name, "value"]),
  ...[
    "--all", "--audit", "--dry-run", "--engine-strict", "--force", "--fund", "--global", "--ignore-scripts",
    "--json", "--legacy-peer-deps", "--offline", "--package-lock", "--parseable", "--silent", "--strict-peer-deps",
    "--usage", "--version",
    "-?", "-B", "-D", "-E", "-H", "-O", "-P", "-S", "-a", "-f", "-g", "-h", "-l", "-v",
    "-desc", "--desc", "-help", "--help", "-iwr", "--iwr", "-porcelain", "--porcelain",
    "-readonly", "--readonly", "-local", "--local",
  ].map((name): [string, NpmOption] => [name, "flag"]),
  ...[
    "-d", "-dd", "-ddd", "-q", "-s", "-quiet", "--quiet", "-silent", "--silent", "-verbose", "--verbose",
  ].map((name): [string, NpmOption] => [name, "fixed"]),
  ["--browser", "browser"],
  ["--no-browser", "browser"],
  ["--color", "color"],
  ["--no-color", "color"],
  ["--workspaces", "nullable"],
  ["--no-workspaces", "nullable"],
  ["-ws", "nullable"],
  ["--ws", "nullable"],
  ["--expect-results", "nullable"],
  ["--no-expect-results", "nullable"],
  ["--optional", "nullable"],
  ["--no-optional", "nullable"],
  ["--production", "nullable"],
  ["--no-production", "nullable"],
  ["--package", "package"],
  ["-p", "short-p"], // npx --package, npm --parseable
  ["--yes", "yes"],
  ["-y", "yes"],
  ["--no-yes", "no-yes"],
  ["--no", "no-yes"],
  ["-no", "no-yes"],
  ["-n", "no-yes"],
  ["--no-install", "no-install"], // npx translates this to --yes=false
]);

/** Install aliases also used as bare target names in the protected workflow corpus. */
const INSTALL_SUBCOMMANDS = new Set([
  "install", "i", "in", "ins", "inst", "insta", "instal", "isnt", "isnta", "isntal", "isntall", "add",
  "ci", "ic", "clean-install", "install-clean", "isntall-clean", "install-test", "installt", "it",
  "install-ci-test", "cit", "sit", "clean-install-test",
]);

/** npm update and its aliases also acquire packages. */
const UPDATE_SUBCOMMANDS = new Set(["update", "up", "u", "upgrade", "udpate"]);

/** An npm argument and the shell token it originated from. */
interface NpmArgument {
  value: string;
  argumentIndex: number;
}

/** Acquisition by this npm invocation or the arguments passed to its child. */
type NpmInvocation = { installs: true } | { installs: false; child?: NpmArgument[] };

/** Normalize npm's camel-case command aliases. */
function normalizeSubcommand(word: string): string {
  return word.replace(/[A-Z]/g, letter => "-" + letter.toLowerCase());
}

/** Find the npm subcommand and exec target while consuming only npm-owned options. */
function classifyNpm(program: "npm" | "npx", args: string[]): NpmInvocation {
  const isNpx = program === "npx";
  let subcommand = isNpx ? "exec" : undefined;
  let optionsEnded = false;
  let explicitPackage = false;
  let allowImplicit: boolean | undefined;
  const words: NpmArgument[] = args.map((value, argumentIndex) => ({ value, argumentIndex }));
  const child: NpmArgument[] = [];
  for (let index = 0; index < words.length; index++) {
    const { value: word, argumentIndex } = words[index]!;
    if (!optionsEnded && word === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && word.startsWith("-") && word !== "-") {
      const equals = word.indexOf("=");
      const name = equals < 0 ? word : word.slice(0, equals);
      const inline = equals < 0 ? undefined : word.slice(equals + 1);
      const option = NPM_OPTIONS.get(name);
      if (option === undefined && /^-[A-Za-z]{2,}$/.test(name)) {
        const group = Array.from(name.slice(1), letter => "-" + letter);
        if (group.every(short => NPM_OPTIONS.has(short))) {
          if (inline !== undefined) group[group.length - 1] += "=" + inline;
          words.splice(index, 1, ...group.map(value => ({ value, argumentIndex })));
          index--;
          continue;
        }
      }
      const next = words[index + 1]?.value;
      const takesPackage = option === "package" || (option === "short-p" && isNpx);
      if (takesPackage || option === "value") {
        explicitPackage ||= takesPackage;
        if (inline === undefined && next !== undefined && next !== "--") index++;
      } else {
        // The npx front end inserts its delimiter before the word following
        // a known switch. Negated config names can still reach npm's parser
        // as a pair, except for npx's own no-install rewrite.
        const npxSwitch = isNpx && option !== "no-yes" &&
          (!name.startsWith("--no-") || option === "no-install");
        const operand = inline ?? (npxSwitch ? undefined : next);
        const takesOptionalValue = option !== "fixed" && (operand === "true" || operand === "false" ||
          (option === "browser" && operand !== undefined && (inline !== undefined || operand !== "--") && !/^-[^-]/.test(operand)) ||
          (option === "color" && operand === "always") ||
          ((option === "nullable" || option === "yes" || option === "no-yes") && operand === "null"));
        const value = takesOptionalValue ? operand : undefined;
        if (inline === undefined && takesOptionalValue) index++;
        // npm splits an attached value before checking its type. An operand
        // the option cannot take is still parsed as its own argument.
        if (inline !== undefined && !takesOptionalValue && option !== undefined && !(isNpx && option === "no-install")) {
          words.splice(index + 1, 0, { value: inline, argumentIndex });
        }
        if (option === "yes") allowImplicit = value !== "false";
        if (option === "no-yes") allowImplicit = value === "false";
        if (option === "no-install" && isNpx) allowImplicit = false;
      }
      continue;
    }
    if (subcommand === undefined) {
      subcommand = normalizeSubcommand(word);
      if (subcommand !== "exec" && subcommand !== "x") {
        return { installs: INSTALL_SUBCOMMANDS.has(subcommand) || UPDATE_SUBCOMMANDS.has(subcommand) };
      }
      continue;
    }
    child.push({ value: word, argumentIndex });
    if (isNpx) {
      for (let tail = index + 1; tail < words.length; tail++) child.push(words[tail]!);
      break;
    }
  }
  if (subcommand === undefined) return { installs: false };
  const target = child[0]?.value;
  // The protected historical corpus accepts a single install-alias target
  // without a delimiter or opt-in. Explicit requests always override it.
  const legacyAlias = !isNpx && !optionsEnded && allowImplicit === undefined &&
    child.length === 1 && target !== undefined && INSTALL_SUBCOMMANDS.has(normalizeSubcommand(target));
  if (explicitPackage || (target !== undefined && allowImplicit !== false && !legacyAlias)) return { installs: true };
  return { installs: false, child };
}

/** Retain runner names that the shared shell walker would otherwise unwrap. */
function protectProgram(token: ShellToken, originalWords: Map<ShellToken, string>): ShellToken {
  const program = /(?:^|[\\/])(npm|npx|timeout)(?:\.cmd)?$/.exec(token.value)?.[1];
  if (program === undefined) return token;
  const protectedToken = { ...token, value: `npm-check-${program}` };
  originalWords.set(protectedToken, token.value);
  return protectedToken;
}

/** Follow shell wrappers and installed runners until an invocation acquires packages. */
function installingCommand(command: ShellCommand, originalWords: Map<ShellToken, string>): string[] | undefined {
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
    if (name !== "npm-check-npm" && name !== "npm-check-npx") return undefined;
    const program = name === "npm-check-npm" ? "npm" : "npx";
    const words = args.map(token => originalWords.get(token) ?? token.value);
    const classification = classifyNpm(program, words);
    if (classification.installs) return [program, ...words];
    if (classification.child === undefined) return undefined;
    executing = classification.child.map(({ value, argumentIndex }) => {
      const token = args[argumentIndex]!;
      return value === words[argumentIndex] ? token : protectProgram({ ...token, value }, originalWords);
    });
  }
  return undefined;
}

/** Enumerate npm installation commands across shell separators and install aliases. */
export function npmInstalls(script: string): string[][] {
  const installs: string[][] = [];
  for (const command of tokenizeCommands(script)) {
    // Keep npm and npx in command position instead of letting the shared
    // shell scanner consume their runner prefixes. Printed arguments stay inert.
    const originalWords = new Map<ShellToken, string>();
    const protectedCommand = command.map(token => protectProgram(token, originalWords));
    const install = installingCommand(protectedCommand, originalWords);
    if (install !== undefined) installs.push(install);
  }
  return installs;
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
