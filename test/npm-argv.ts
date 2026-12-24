/** Locate the independently installed pinned npm for the argv contract oracle. */
import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, join, resolve } from "node:path";
import { compileFunction } from "node:vm";
import { npmCli } from "../scripts/release-runtime.ts";
import type { NpmValueKind } from "../npm-option-data.ts";

/** Accept only an npm-cli.js in a distribution with the exact package identity. */
function npmRootForCli(candidate: string | undefined, packageManager: string): string | undefined {
  if (!candidate || !existsSync(candidate)) return undefined;
  const cli = realpathSync(candidate);
  if (!/[\\/]bin[\\/]npm-cli\.js$/.test(cli)) return undefined;
  const root = resolve(dirname(cli), "..");
  const { name, version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { name: string; version: string };
  return name + "@" + version === packageManager ? root : undefined;
}

/** Locate the distribution already installed by the npm bootstrap. */
function pinnedNpmRoot(): string {
  const { packageManager } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { packageManager: string };
  const override = process.env.PM_OPS_TEST_NPM_CLI;
  if (override !== undefined) {
    const pinned = npmRootForCli(override, packageManager);
    assert.ok(pinned, `PM_OPS_TEST_NPM_CLI must point to ${packageManager}'s bin/npm-cli.js`);
    return pinned;
  }
  const active = npmRootForCli(process.env.npm_execpath, packageManager);
  if (active) return active;

  if (process.platform === "win32") {
    // The verified stock launcher can select a configured prefix outside PATH.
    let launcherCli: string | undefined;
    try { launcherCli = npmCli(true); } catch { /* Continue with the directly discoverable installations. */ }
    const pinned = npmRootForCli(launcherCli, packageManager);
    if (pinned) return pinned;
  }

  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    for (const candidate of [join(dir, "npm"), join(dir, "../npm/bin/npm-cli.js"), join(dir, "node_modules/npm/bin/npm-cli.js")]) {
      const pinned = npmRootForCli(candidate, packageManager);
      if (pinned) return pinned;
    }
  }
  assert.fail(`Bootstrap contract tests require ${packageManager} on PATH, in npm_execpath, or in PM_OPS_TEST_NPM_CLI`);
}

export const npmRoot = pinnedNpmRoot();
const fromNpm = createRequire(join(npmRoot, "package.json"));
const { definitions, shorthands } = fromNpm("@npmcli/config/lib/definitions") as {
  definitions: Record<string, { type: unknown }>;
  shorthands: Record<string, string[]>;
};
// Loading Config also installs npm's type validators into its bundled nopt.
const { getTypesFromDefinitions } = fromNpm("@npmcli/config") as {
  getTypesFromDefinitions(defs: typeof definitions): { types: Record<string, unknown> };
};
export const npmOptionTypes = getTypesFromDefinitions(definitions).types;
export const npmShorthands = shorthands;
/** npm's command registry and aliases, used for regeneration and oracle comparisons. */
export const npmCommands = fromNpm("./lib/utils/cmd-list.js") as {
  commands: string[];
  aliases: Record<string, string>;
  deref: (name: string) => string | undefined;
};
/** The type validators and aliases bundled with the pinned CLI. */
export const npmNopt = fromNpm("nopt") as (
  types: typeof npmOptionTypes, aliases: typeof npmShorthands, args: string[], slice: number,
) => { argv: { remain: string[]; cooked: string[] }; yes?: boolean | null; package?: string[]; call?: string; global?: boolean; location?: string };

const npxFile = join(npmRoot, "bin/npx-cli.js");
const runNpx = compileFunction(readFileSync(npxFile, "utf8"), ["require", "process", "console"]);
const fromNpx = createRequire(npxFile);

/** Run just the bundled npx frontend, intercepting the handoff to npm. */
export function upstreamNpx(args: string[]): string[] {
  const proc = { argv: ["node", npxFile, ...args] };
  const requireStub = (name: string) => {
    if (name === "../lib/cli.js") return () => {};
    assert.equal(name, "@npmcli/config/lib/definitions");
    return fromNpx(name) as unknown;
  };
  runNpx(Object.assign(requireStub, { resolve: fromNpx.resolve }), proc, { error: () => {} });
  return proc.argv.slice(2);
}

/** Project npm validators onto the kinds that can change operand ownership. */
export function pinnedNpmOptionKinds(): Record<string, NpmValueKind[]> {
  const primitive = new Map<unknown, NpmValueKind>([[Boolean, "boolean"], [String, "string"], [Number, "number"], [null, "null"]]);
  return Object.fromEntries(Object.entries(npmOptionTypes).map(([name, type]) => {
    const kinds: unknown[] = Array.isArray(type) ? type : [type];
    // npm builds this enum from the current host's network interfaces.
    const stable = name === "local-address" ? kinds.filter(kind => typeof kind !== "string") : kinds;
    const projected = stable.map((kind): NpmValueKind =>
      typeof kind === "string" ? `=${kind}` : primitive.get(kind) ?? "value");
    if (name === "local-address") projected.push("host-value");
    return [name, projected];
  }));
}
