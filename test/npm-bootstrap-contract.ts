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
    "-readonly", "--readonly", "-ws", "--ws",
  ].map((name): [string, NpmOption] => [name, "flag"]),
  ...[
    "-d", "-dd", "-ddd", "-q", "-s", "-quiet", "--quiet", "-silent", "--silent", "-verbose", "--verbose",
    "-local", "--local",
  ].map((name): [string, NpmOption] => [name, "fixed"]),
  ["--browser", "browser"],
  ["--no-browser", "browser"],
  ["--color", "color"],
  ["--no-color", "color"],
  ["--workspaces", "nullable"],
  ["--no-workspaces", "nullable"],
  ["--expect-results", "nullable"],
  ["--package", "package"],
  ["-p", "short-p"], // npx --package and the contract's legacy exec short form
  ["--yes", "yes"],
  ["-y", "yes"],
  ["--no-yes", "no-yes"],
  ["--no", "no-yes"],
  ["-no", "no-yes"],
  ["-n", "no-yes"],
  ["--no-install", "no-install"], // npx translates this to --yes=false
]);

/** npm subcommands that install packages. */
const INSTALL_SUBCOMMANDS = new Set([
  "install", "i", "in", "ins", "inst", "insta", "instal", "isnt", "isnta", "isntal", "isntall", "add",
  "ci", "ic", "clean-install", "install-clean", "isntall-clean", "install-test", "installt", "it",
  "install-ci-test", "cit", "sit", "clean-install-test", "update", "up", "u", "upgrade", "udpate",
]);

/** Acquisition by this npm invocation, or the child position for a runner that can be inspected separately. */
type NpmInvocation = { installs: true } | { installs: false; childIndex?: number };

/** Find the npm subcommand and exec target while consuming only npm-owned options. */
function classifyNpm(program: "npm" | "npx", args: string[]): NpmInvocation {
  const isNpx = program === "npx";
  let subcommand = isNpx ? "exec" : undefined;
  let optionsEnded = false;
  let explicitPackage = false;
  let allowImplicit = true;
  const words = args.map((value, argumentIndex) => ({ value, argumentIndex }));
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
      const takesPackage = option === "package" || (option === "short-p" && subcommand !== undefined);
      if (takesPackage || option === "value") {
        explicitPackage ||= takesPackage;
        if (inline === undefined && next !== undefined && next !== "--") index++;
      } else if (option !== "fixed") {
        const takesOptionalValue = next === "true" || next === "false" ||
          (option === "browser" && next !== undefined && next !== "--" && !/^-[^-]/.test(next)) ||
          (option === "color" && next === "always") ||
          ((option === "nullable" || option === "yes" || option === "no-yes") && next === "null");
        const value = inline ?? (takesOptionalValue ? next : undefined);
        if (inline === undefined && takesOptionalValue) index++;
        if (option === "yes") allowImplicit = value !== "false";
        if (option === "no-yes") allowImplicit = value === "false";
        if (option === "no-install" && isNpx) allowImplicit = false;
      }
      continue;
    }
    if (subcommand !== undefined) {
      // npx stops at its first target. The workflow contract also counts
      // positional npm exec targets after an explicit option delimiter.
      // The legacy undelimited npm exec/x corpus still allows bare targets.
      if (explicitPackage || ((isNpx || optionsEnded) && allowImplicit)) return { installs: true };
      return { installs: false, childIndex: argumentIndex };
    }
    subcommand = word.replace(/[A-Z]/g, letter => "-" + letter.toLowerCase());
    if (subcommand !== "exec" && subcommand !== "x") {
      return INSTALL_SUBCOMMANDS.has(subcommand) ? { installs: true } : { installs: false };
    }
  }
  return subcommand !== undefined && explicitPackage ? { installs: true } : { installs: false };
}

/** Follow shell wrappers and installed runners until an invocation acquires packages. */
function installingCommand(command: ShellCommand, originalWords: ReadonlyMap<ShellToken, string>): string[] | undefined {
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
    if (classification.childIndex === undefined) return undefined;
    executing = args.slice(classification.childIndex);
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
    const protectedCommand = command.map(token => {
      const program = /(?:^|[\\/])(npm|npx|timeout)(?:\.cmd)?$/.exec(token.value)?.[1];
      const value = program === undefined ? token.value : `npm-check-${program}`;
      const protectedToken = { ...token, value };
      originalWords.set(protectedToken, token.value);
      return protectedToken;
    });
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
