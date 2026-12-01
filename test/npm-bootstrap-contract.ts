/** Inspect every command in bootstrap steps rather than exempting the whole script. */
import assert from "node:assert/strict";
import { commandArguments, commandName, tokenizeCommands } from "../shell-scan.ts";

/** How an npm option consumes argv, including options that affect exec acquisition. */
type NpmOption = "value" | "flag" | "fixed" | "package" | "short-p" | "yes" | "no-yes" | "no-install";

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
    "--usage", "--version", "--workspaces",
    "-?", "-B", "-D", "-E", "-H", "-O", "-P", "-S", "-a", "-f", "-g", "-h", "-l", "-v",
    "-desc", "--desc", "-help", "--help", "-iwr", "--iwr", "-porcelain", "--porcelain",
    "-readonly", "--readonly", "-ws", "--ws",
  ].map((name): [string, NpmOption] => [name, "flag"]),
  ...[
    "-d", "-dd", "-ddd", "-q", "-s", "-quiet", "--quiet", "-silent", "--silent", "-verbose", "--verbose",
    "-local", "--local",
  ].map((name): [string, NpmOption] => [name, "fixed"]),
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

/** Find the npm subcommand and exec target while consuming only npm-owned options. */
function acquiresPackages(program: string, args: string[]): boolean {
  const isNpx = program === "npx";
  let subcommand = isNpx ? "exec" : undefined;
  let optionsEnded = false;
  let explicitPackage = false;
  let allowImplicit = true;
  const words = [...args];
  for (let index = 0; index < words.length; index++) {
    const word = words[index]!;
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
          words.splice(index, 1, ...group);
          index--;
          continue;
        }
      }
      const takesPackage = option === "package" || (option === "short-p" && subcommand !== undefined);
      if (takesPackage || option === "value") {
        explicitPackage ||= takesPackage;
        if (inline === undefined && words[index + 1] !== undefined && words[index + 1] !== "--") index++;
      } else if (option !== "fixed") {
        const next = words[index + 1];
        const value = inline ?? (next === "true" || next === "false" ? words[++index] : undefined);
        if (option === "yes") allowImplicit = value !== "false";
        if (option === "no-yes" || (option === "no-install" && isNpx)) allowImplicit = false;
      }
      continue;
    }
    if (subcommand !== undefined) {
      // npx stops at its first target. The workflow contract also counts
      // positional npm exec targets after an explicit option delimiter.
      // The legacy undelimited npm exec/x corpus still allows bare targets.
      return explicitPackage || ((isNpx || optionsEnded) && allowImplicit) ||
        (isNpx && /(?:^|[\\/])npm(?:\.cmd)?$/.test(word) && acquiresPackages("npm", words.slice(index + 1)));
    }
    subcommand = word.replace(/[A-Z]/g, letter => "-" + letter.toLowerCase());
    if (subcommand !== "exec" && subcommand !== "x") return INSTALL_SUBCOMMANDS.has(subcommand);
  }
  return subcommand !== undefined && explicitPackage;
}

/** Enumerate npm installation commands across shell separators and install aliases. */
export function npmInstalls(script: string): string[][] {
  const installs: string[][] = [];
  for (const command of tokenizeCommands(script)) {
    // Keep npm and npx in command position instead of letting the shared
    // shell scanner consume their runner prefixes. Printed arguments stay inert.
    const originalWords = new Map<object, string>();
    const protectedCommand = command.map(token => {
      const program = /(?:^|[\\/])(npm|npx|timeout)(?:\.cmd)?$/.exec(token.value)?.[1];
      const value = program === undefined ? token.value : `npm-check-${program}`;
      const protectedToken = { ...token, value };
      originalWords.set(protectedToken, token.value);
      return protectedToken;
    });
    let executing = protectedCommand;
    // timeout has one duration operand after its options; consume it before
    // asking the shared prefix walker about the program it actually launches.
    while (commandName(executing) === "npm-check-timeout") {
      const args = commandArguments(executing);
      let index = 0;
      while (args[index]?.value.startsWith("-")) {
        const flag = args[index++].value;
        if (flag === "--") break;
        if (["-s", "--signal", "-k", "--kill-after"].includes(flag)) index++;
      }
      executing = args.slice(index + 1);
    }
    const name = commandName(executing);
    if (name !== "npm-check-npm" && name !== "npm-check-npx") continue;
    const program = name.slice("npm-check-".length);
    const args = commandArguments(executing).map(token => originalWords.get(token) ?? token.value);
    if (acquiresPackages(program, args)) installs.push([program, ...args]);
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
