/** Inspect every command in bootstrap steps rather than exempting the whole script. */
import assert from "node:assert/strict";
import { commandArguments, commandName, tokenizeCommands, withoutRedirections, type ShellCommand, type ShellToken } from "../shell-scan.ts";

/** Operand behavior for npm 11 configuration names and shorthand expansions. */
type NpmOption = "value" | "string" | "strings" | "call" | "flag" | "fixed" | "browser" | "color" | "nullable" |
  "package" | "short-p" | "yes" | "no-yes" | "no-install" | "removed-flag" | "removed-value";

/** Canonical npm 11.21.0 names, aliases with a leading hyphen, and npx-only handling. */
const NPM_OPTIONS = new Map<string, NpmOption>([
  ...[
    "access", "allow-directory", "allow-file", "allow-git", "allow-remote", "also", "audit-level", "auth-type", "before",
    "cache", "cache-max", "cache-min", "cafile", "depth", "diff-unified", "expect-result-count", "expires", "fetch-retries",
    "fetch-retry-factor", "fetch-retry-maxtimeout", "fetch-retry-mintimeout", "fetch-timeout", "globalconfig", "https-proxy",
    "include", "init-author-url", "init-module", "init-version", "init.author.url", "init.module", "init.version",
    "install-strategy", "local-address", "location", "lockfile-version", "loglevel", "logs-dir", "logs-max", "maxsockets",
    "min-release-age", "node-gyp", "omit", "only", "orgs-permission", "packages-and-scopes-permission", "prefix",
    "provenance-file", "proxy", "registry", "sbom-format", "sbom-type", "searchlimit", "searchstaleness", "umask",
    "userconfig", "which",
    "-C", "-L", "-reg", "-enjoy-by",
  ].map((name): [string, NpmOption] => [name, "value"]),
  ...[
    "diff-dst-prefix", "diff-src-prefix", "editor", "git", "heading", "init-author-email", "init-author-name",
    "init-license", "init-type", "init.author.email", "init.author.name", "init.license", "message", "pack-destination",
    "preid", "save-prefix", "scope", "searchexclude", "searchopts", "shell", "tag", "tag-version-prefix", "user-agent",
    "viewer", "-m",
  ].map((name): [string, NpmOption] => [name, "string"]),
  ...[
    "_auth", "allow-scripts", "ca", "cert", "cidr", "cpu", "diff", "key", "libc", "min-release-age-exclude", "name",
    "node-options", "noproxy", "orgs", "os", "otp", "packages", "password", "replace-registry-host", "scopes",
    "script-shell", "token-description", "workspace", "-w",
  ].map((name): [string, NpmOption] => [name, "strings"]),
  ...[
    "all", "allow-same-version", "allow-scripts-pending", "allow-scripts-pin", "audit", "bin-links", "bypass-2fa",
    "commit-hooks", "dangerously-allow-all-scripts", "description", "dev", "diff-ignore-all-space", "diff-name-only",
    "diff-no-prefix", "diff-text", "dry-run", "engine-strict", "force", "foreground-scripts", "format-package-lock",
    "fund", "git-tag-version", "global", "global-style", "if-present", "ignore-scripts", "include-attestations",
    "include-staged", "include-workspace-root", "init-private", "install-links", "json", "legacy-bundling",
    "legacy-peer-deps", "link", "long", "offline", "omit-lockfile-registry-resolved", "package-lock",
    "package-lock-only", "packages-all", "parseable", "prefer-dedupe", "prefer-offline", "prefer-online", "progress",
    "provenance", "read-only", "rebuild-bundle", "save", "save-bundle", "save-dev", "save-exact", "save-optional",
    "save-peer", "save-prod", "shrinkwrap", "sign-git-commit", "sign-git-tag", "strict-allow-scripts", "strict-peer-deps",
    "strict-ssl", "timing", "unicode", "update-notifier", "usage", "version", "versions", "workspaces-update",
    "-?", "-B", "-D", "-E", "-H", "-O", "-P", "-S", "-a", "-f", "-g", "-h", "-l", "-v",
    "-desc", "-help", "-iwr", "-porcelain", "-readonly", "-local",
  ].map((name): [string, NpmOption] => [name, "flag"]),
  ...["-d", "-dd", "-ddd", "-q", "-s", "-quiet", "-silent", "-verbose"].map((name): [string, NpmOption] => [name, "fixed"]),
  ...["expect-results", "optional", "production", "workspaces", "-ws"].map((name): [string, NpmOption] => [name, "nullable"]),
  ["browser", "browser"],
  ["color", "color"],
  ["call", "call"],
  ["-c", "call"],
  ["package", "package"],
  ["-p", "short-p"], // npx --package, npm --parseable
  ["yes", "yes"],
  ["-y", "yes"],
  ["-no", "no-yes"],
  ["-n", "no-yes"],
  ["-no-install", "no-install"], // npx translates this to --yes=false
  ...["always-spawn", "ignore-existing", "shell-auto-fallback"].map((name): [string, NpmOption] => ["npx:" + name, "removed-flag"]),
  ...["npm", "node-arg", "n"].map((name): [string, NpmOption] => ["npx:" + name, "removed-value"]),
]);

/** Index exact names and unique prefixes without guessing at ambiguous spellings. */
function optionPrefixes(names: string[]): ReadonlyMap<string, string | undefined> {
  const prefixes = new Map<string, string | undefined>();
  for (const name of names) {
    for (let length = 1; length <= name.length; length++) {
      const prefix = name.slice(0, length);
      prefixes.set(prefix, prefixes.has(prefix) ? undefined : name);
    }
  }
  for (const name of names) prefixes.set(name, name);
  return prefixes;
}

const CONFIG_PREFIXES = optionPrefixes([...NPM_OPTIONS.keys()].filter(name => !name.startsWith("-") && !name.startsWith("npx:")));
const ALIAS_PREFIXES = optionPrefixes([...NPM_OPTIONS.keys()].filter(name => name.startsWith("-")).map(name => name.slice(1)));

/** Resolve npm config names before shorthand prefixes, with negation kept separate from operand type. */
function npmOption(name: string): { option?: NpmOption; negated?: boolean; abbreviated: boolean } {
  const key = name.replace(/^-+/, "");
  const exact = key.startsWith("npx:") ? undefined : NPM_OPTIONS.get(key) ?? NPM_OPTIONS.get("-" + key);
  if (exact !== undefined) return { option: exact, abbreviated: false };
  let canonical = key;
  let negated: boolean | undefined;
  while (canonical.toLowerCase().startsWith("no-")) {
    canonical = canonical.slice(3);
    negated = !negated;
  }
  const config = CONFIG_PREFIXES.get(canonical);
  const alias = negated === undefined ? ALIAS_PREFIXES.get(key) : undefined;
  const option = config !== undefined ? NPM_OPTIONS.get(config) : NPM_OPTIONS.get("-" + (alias ?? ""));
  return { option, negated, abbreviated: config !== canonical };
}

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

/** Find the npm subcommand and exec target while consuming only npm-owned options. */
function classifyNpm(program: "npm" | "npx", args: string[]): NpmInvocation {
  const isNpx = program === "npx";
  let subcommand = isNpx ? "exec" : undefined;
  let optionsEnded = false;
  let explicitPackage = false;
  let allowImplicit: boolean | undefined;
  let call: NpmArgument | undefined;
  const words: NpmArgument[] = args.map((value, argumentIndex) => ({ value, argumentIndex }));
  const child: NpmArgument[] = [];
  for (let index = 0; index < words.length; index++) {
    const { value: word, argumentIndex } = words[index]!;
    if (!optionsEnded && /^-{2,}$/.test(word)) {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && word.startsWith("-") && word !== "-") {
      const equals = word.indexOf("=");
      const name = equals < 0 ? word : word.slice(0, equals);
      const inline = equals < 0 ? undefined : word.slice(equals + 1);
      const key = name.replace(/^-+/, "");
      // npx strips retired switches from the original argv before npm
      // expands groups or parses values. A later synthetic token is npm-owned.
      const removed = isNpx && word === args[argumentIndex] ? NPM_OPTIONS.get("npx:" + key) : undefined;
      if (removed === "removed-flag" || removed === "removed-value") {
        if (removed === "removed-value" && inline === undefined && words[index + 1] !== undefined) index++;
        continue;
      }
      const { option, negated, abbreviated } = npmOption(name);
      if ((option === undefined || abbreviated) && key.length > 1) {
        const group = Array.from(key, letter => "-" + letter);
        if (group.every(short => NPM_OPTIONS.has(short))) {
          if (inline !== undefined) group[group.length - 1] += "=" + inline;
          words.splice(index, 1, ...group.map(value => ({ value, argumentIndex })));
          index--;
          continue;
        }
      }
      const next = words[index + 1]?.value;
      const takesPackage = option === "package" || (option === "short-p" && isNpx);
      const scalarString = option === "string" || option === "call";
      if (negated === undefined && (takesPackage || scalarString || option === "value" || option === "strings")) {
        explicitPackage ||= takesPackage;
        const operand = inline ?? next;
        const consumes = operand !== undefined && !/^-{2,}$/.test(operand) &&
          (!scalarString || !/^-{1,2}[^-]+/.test(operand));
        if (option === "call") {
          call = consumes ? { value: operand, argumentIndex: inline === undefined ? words[index + 1]!.argumentIndex : argumentIndex } : undefined;
        }
        if (consumes && inline === undefined) index++;
        if (!consumes && inline !== undefined) words.splice(index + 1, 0, { value: inline, argumentIndex });
      } else {
        // The npx front end inserts its delimiter before the word following
        // a known switch. Negated config names can still reach npm's parser
        // as a pair, except for npx's own no-install rewrite.
        const npxSwitch = isNpx && !abbreviated && negated === undefined && option !== "no-yes";
        const operand = inline ?? (npxSwitch ? undefined : next);
        const optionalString = option === "browser" ||
          (negated !== undefined && (option === "strings" || option === "package"));
        const takesOptionalValue = option !== "fixed" && (operand === "true" || operand === "false" ||
          (optionalString && operand !== undefined && (inline !== undefined || !/^-{2,}$/.test(operand)) && !/^-[^-]/.test(operand)) ||
          (option === "color" && operand === "always") ||
          ((option === "nullable" || option === "yes" || option === "no-yes") && operand === "null"));
        const value = takesOptionalValue ? operand : undefined;
        if (inline === undefined && takesOptionalValue) index++;
        // npm splits an attached value before checking its type. An operand
        // the option cannot take is still parsed as its own argument.
        if (inline !== undefined && !takesOptionalValue && (option !== undefined || negated !== undefined) &&
          !(isNpx && option === "no-install")) {
          words.splice(index + 1, 0, { value: inline, argumentIndex });
        }
        if (option === "yes") allowImplicit = negated ? value === "false" : value !== "false";
        if (option === "no-yes") allowImplicit = value === "false";
        if (option === "no-install" && isNpx) allowImplicit = false;
        if (option === "package" && value !== undefined) explicitPackage = true;
        if (option === "call") call = undefined;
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
  // npm's exec prompt gate refuses to install every missing spec, explicitly
  // requested or positional, once prompts are disabled, so an explicit
  // request follows the same allowImplicit rule as a target. Only a directory
  // target stays acquired because the exec cache links local directories
  // into a run command even with prompts disabled.
  if (explicitPackage ? allowImplicit !== false
    : target !== undefined && !legacyAlias && (allowImplicit !== false || isDirectorySpec(target))) {
    return { installs: true };
  }
  return { installs: false, child, call };
}

/** Replace only the basename so shell assignments, options and redirections keep their role. */
function protectProgram(token: ShellToken, originalWords: Map<ShellToken, string>): ShellToken {
  // The shared walker splits basenames on slashes. Normalize the final
  // separator while preserving the original argv for the contract result.
  const value = token.value.replace(/(^|[\\/])(npm|npx|timeout)(?:\.cmd)?$/,
    (_match, separator: string, program: string) => (separator ? "/" : "") + "npm-check-" + program);
  if (value === token.value) return token;
  const protectedToken = { ...token, value };
  originalWords.set(protectedToken, token.value);
  return protectedToken;
}

/** Follow shell wrappers and installed runners to an install or an exec shell payload. */
function installingCommand(command: ShellCommand, originalWords: Map<ShellToken, string>, depth: number): string[][] {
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
    const words = args.map(token => originalWords.get(token) ?? token.value);
    const classification = classifyNpm(program, words);
    if (classification.installs) return [[program, ...words]];
    if (classification.call !== undefined) {
      // The shared shell tokenizer stops after eight evaluation levels.
      // Refuse an unreadable call rather than treating it as install-free.
      if (args[classification.call.argumentIndex]?.unresolved) return [[program, ...words]];
      if (classification.call.value) {
        return depth >= 8 ? [[program, ...words]] : scanNpmInstalls(classification.call.value, depth + 1);
      }
    }
    if (classification.child === undefined) return [];
    executing = classification.child.map(({ value, argumentIndex }) => {
      const token = args[argumentIndex]!;
      return value === words[argumentIndex] ? token : protectProgram({ ...token, value }, originalWords);
    });
  }
  return [];
}

/** Inspect top-level and exec shell payloads with the shell scanner's depth budget. */
function scanNpmInstalls(script: string, depth: number): string[][] {
  const installs: string[][] = [];
  for (const tokens of tokenizeCommands(script, depth)) {
    // Redirection words are not npm arguments (`npm run x > notes.md`).
    const command = withoutRedirections(tokens);
    // Keep npm and npx in command position instead of letting the shared
    // shell scanner consume their runner prefixes. Printed arguments stay inert.
    const originalWords = new Map<ShellToken, string>();
    const protectedCommand = command.map(token => protectProgram(token, originalWords));
    installs.push(...installingCommand(protectedCommand, originalWords, depth));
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
