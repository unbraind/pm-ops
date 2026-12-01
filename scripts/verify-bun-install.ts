/** Post-install check for an exact Bun-installed release in a disposable project. */
import { collectPackageExtensionDirectories, readPmPackageManifest } from "@unbrained/pm-cli/sdk/authoring";
import { readFileSync, realpathSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { valid } from "semver";
import { execFileSync } from "../subprocess.ts";

/** Run one check and leave the underlying command diagnostics visible. */
function run(command: string, args: string[], env = process.env): void {
  execFileSync(command, args, { env, stdio: "inherit", timeout: 120_000 });
}

/** Verify the standalone executable declared by this artifact. */
function smokeBin(packageDir: string, manifest: { bin?: unknown }, name: string, binary: string): void {
  const { bin } = manifest;
  const entries = typeof bin === "string" ? { [basename(name)]: bin } : bin;
  const entry = entries && typeof entries === "object" && Object.hasOwn(entries, binary)
    ? (entries as Record<string, unknown>)[binary]
    : undefined;
  if (typeof entry !== "string") throw new Error(`No bin entry declared for ${binary}`);
  const root = realpathSync(packageDir);
  const path = realpathSync(resolve(root, entry));
  if (!path.startsWith(root + sep)) {
    throw new Error(`Bin entry ${binary} must resolve to a file inside the installed package`);
  }
  run(path, ["--help"]);
}

/** Activate and health-check an extension using the consumer project's installed CLI. */
function activate(cwd: string, packageDir: string): void {
  const env = {
    ...process.env,
    PM_AUTHOR: "pm-ops-release-verifier",
    PM_PATH: join(cwd, ".agents", "pm"),
    PM_GLOBAL_PATH: join(cwd, ".pm-global"),
  };
  const cli = join(cwd, "node_modules", ".bin", "pm");
  run("bun", ["--no-install", cli, "init", "--defaults", "--agent-guidance", "skip", "--prefix", "release"], env);
  run("bun", ["--no-install", cli, "package", "install", packageDir, "--project"], env);
  run("bun", ["--no-install", cli, "health", "--strict-exit", "--json"], env);
}

let phase = "bun-install";
try {
  const [name, version, option, binary, ...extra] = process.argv.slice(2);
  if (!name || !/^(?:@[a-z\d][\w.-]*\/)?[a-z\d][\w.-]*$/u.test(name)
    || !version || valid(version) !== version || extra.length
    || (option !== undefined && (option !== "--bin" || !binary))) {
    throw new Error("Usage: verify-bun-install.ts <npm-name> <exact-version> [--bin <name>]");
  }
  const cwd = process.cwd();
  const packageDir = join(cwd, "node_modules", ...name.split("/"));
  const manifest: { name?: unknown; version?: unknown; bin?: unknown } = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  if (manifest?.name !== name || manifest.version !== version) {
    throw new Error(`Installed manifest does not match ${name}@${version}`);
  }

  phase = "pm-activation";
  const metadata = await readPmPackageManifest(packageDir);
  const declared = metadata.resources.extensions?.length;
  if (declared || (await collectPackageExtensionDirectories(packageDir)).length > 0) {
    // A declared extension must reach the CLI even when its manifest is missing.
    activate(cwd, packageDir);
    console.log(`Verified ${name}@${version} with PM activation`);
  } else {
    phase = "bun-library-smoke";
    if (binary) smokeBin(packageDir, manifest, name, binary);
    else run("bun", ["--no-install", "--eval", `import ${JSON.stringify(name)};`]);
    console.log(`Verified ${name}@${version} with a Bun library smoke check`);
  }
} catch (error) {
  console.error(`${phase}: ${String(error)}`);
  process.exitCode = 1;
}
