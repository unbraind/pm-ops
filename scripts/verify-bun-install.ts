/** Post-install check for an exact Bun-installed release in a disposable project. */
import {
  collectPackageExtensionDirectories, PM_PACKAGE_CONVENTIONAL_RESOURCE_ROOTS, readPmPackageManifest,
} from "@unbrained/pm-cli/sdk/authoring";
import {
  closeSync, lstatSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync,
  realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "semver";
import { execFileSync } from "../subprocess.ts";

/** Run one check and leave the underlying command diagnostics visible. */
function run(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): void {
  execFileSync(command, args, { ...options, stdio: "inherit", timeout: 120_000 });
}

/** Preserve every identifier in a strict SemVer coordinate, including build metadata. */
function isExactVersion(version: string): boolean {
  const parsed = parse(version);
  if (!parsed) return false;
  const build = parsed.build.length ? `+${parsed.build.join(".")}` : "";
  return version === `${parsed.version}${build}`;
}

/** Bind a resolver result to the verified artifact after following links. */
function artifactPath(root: string, path: string, subject: string): string {
  const canonical = realpathSync(path);
  if (!canonical.startsWith(root + sep)) throw new Error(`${subject} resolves outside the installed package`);
  return canonical;
}

/** Resolve the artifact's public root with Bun and import only the bound file. */
function smokeImport(cwd: string, root: string, name: string): void {
  const probe = mkdtempSync(join(tmpdir(), "pm-ops-bun-smoke-"));
  const flags = ["--no-install", "--no-env-file", "--eval"];
  try {
    // The probe shares the installed graph, without the caller's project aliases.
    writeFileSync(join(probe, "tsconfig.json"), "{}");
    writeFileSync(join(probe, "package.json"), '{"private":true,"type":"module"}');
    symlinkSync(join(cwd, "node_modules"), join(probe, "node_modules"), "junction");
    const resolved = execFileSync("bun", [...flags, `console.log(import.meta.resolve(${JSON.stringify(name)}));`], {
      cwd: probe, encoding: "utf8", timeout: 120_000,
    }).trim();
    const entry = artifactPath(root, fileURLToPath(resolved), `Bun entry for ${name}`);
    run("bun", [...flags, `import ${JSON.stringify(pathToFileURL(entry).href)};`], { cwd: probe });
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

/** Look for the required PM identity and entry fields before inferring an extension. */
function hasPmManifest(path: string): boolean {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return false;
  const contents = readFileSync(path, "utf8");
  let document: unknown;
  try {
    document = JSON.parse(contents);
  } catch {
    return false;
  }
  if (!document || typeof document !== "object") return false;
  const fields = document as Record<string, unknown>;
  return [fields.name, fields.version, fields.entry].every(value => typeof value === "string" && value.trim().length > 0);
}

/** Preserve explicit activation and find conventional manifests by content within the artifact. */
async function extensionSource(root: string): Promise<string | undefined> {
  const { resources } = await readPmPackageManifest(root);
  const declared = resources.extensions ?? [];
  const rootManifest = join(root, "manifest.json");
  if (hasPmManifest(rootManifest)) return root;
  const rootFile = lstatSync(rootManifest, { throwIfNoEntry: false });
  if (declared.length && rootFile?.isSymbolicLink()) artifactPath(root, rootManifest, "PM extension manifest");
  if (declared.length && !rootFile) {
    // Let the installer retain its normal diagnostics for explicit declarations.
    for (const candidate of await collectPackageExtensionDirectories(root)) {
      artifactPath(root, candidate, "PM extension directory");
      artifactPath(root, join(candidate, "manifest.json"), "PM extension manifest");
    }
    return root;
  }

  const sources = new Set<string>();
  for (const resource of declared.length ? declared : PM_PACKAGE_CONVENTIONAL_RESOURCE_ROOTS.extensions) {
    const directory = resolve(root, resource);
    if (directory !== root && !directory.startsWith(root + sep)) throw new Error("Declared extension path resolves outside the installed package");
    const manifest = join(directory, "manifest.json");
    if (declared.length && lstatSync(manifest, { throwIfNoEntry: false })) {
      artifactPath(root, manifest, "PM extension manifest");
      sources.add(directory === root ? root : artifactPath(root, directory, "PM extension directory"));
      continue;
    }
    if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const child of readdirSync(directory, { withFileTypes: true })) {
      const source = join(directory, child.name);
      if (child.isDirectory() && hasPmManifest(join(source, "manifest.json"))) {
        sources.add(artifactPath(root, source, "PM extension directory"));
      }
    }
  }
  if (sources.size > 1) throw new Error("Installed package contains multiple PM extension manifests");
  const [source] = sources;
  if (!source && declared.length) throw new Error("Unable to locate a pm extension manifest in the declared package source");
  return source;
}

/** Resolve a declared bin to its canonical path within the installed artifact. */
function resolveBin(packageDir: string, manifest: { bin?: unknown }, name: string, binary: string): string {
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
  return path;
}

/** Identify Bun source files, including extensionless Node and Bun entry points. */
function isScriptBin(path: string): boolean {
  if (/\.(?:[cm]?[jt]s|[jt]sx)$/iu.test(path)) return true;
  const header = Buffer.alloc(256);
  const file = openSync(path, "r");
  try {
    const length = readSync(file, header, 0, header.length, 0);
    return /^#![ \t]*(?:\S*[/\\])?(?:env(?:[ \t]+-S)?[ \t]+)?(?:bun|node)(?=[ \t\r\n]|$)/u.test(header.toString("utf8", 0, length));
  } finally {
    closeSync(file);
  }
}

/** Launch runtime scripts portably and invoke other executables directly. */
function smokeBin(path: string): void {
  if (isScriptBin(path)) run("bun", ["--no-install", path, "--help"]);
  else run(path, ["--help"]);
}

/** Activate and health-check an extension using the consumer project's installed CLI. */
function activate(cwd: string, packageDir: string): void {
  const env = {
    ...process.env,
    PM_AUTHOR: "pm-ops-release-verifier",
    PM_PATH: join(cwd, ".agents", "pm"),
    PM_GLOBAL_PATH: join(cwd, ".pm-global"),
  };
  const cliRoot = join(cwd, "node_modules", "@unbrained", "pm-cli");
  const cliManifest: { bin?: unknown } = JSON.parse(readFileSync(join(cliRoot, "package.json"), "utf8"));
  const cli = resolveBin(cliRoot, cliManifest, "@unbrained/pm-cli", "pm");
  run("bun", ["--no-install", cli, "init", "--defaults", "--agent-guidance", "skip", "--prefix", "release"], { env });
  run("bun", ["--no-install", cli, "package", "install", packageDir, "--project"], { env });
  run("bun", ["--no-install", cli, "health", "--strict-exit", "--json"], { env });
}

let phase = "bun-install";
try {
  const [name, version, option, binary, ...extra] = process.argv.slice(2);
  if (!name || !/^(?:@[a-z\d][\w.-]*\/)?[a-z\d][\w.-]*$/u.test(name)
    || !version || !isExactVersion(version) || extra.length
    || (option !== undefined && (option !== "--bin" || !binary))) {
    throw new Error("Usage: verify-bun-install.ts <npm-name> <exact-version> [--bin <name>]");
  }
  const cwd = process.cwd();
  const packageDir = realpathSync(join(cwd, "node_modules", ...name.split("/")));
  const manifest: { name?: unknown; version?: unknown; bin?: unknown } = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  if (manifest?.name !== name || manifest.version !== version) {
    throw new Error(`Installed manifest does not match ${name}@${version}`);
  }

  phase = "pm-activation";
  const source = await extensionSource(packageDir);
  if (source) {
    activate(cwd, source);
    console.log(`Verified ${name}@${version} with PM activation`);
  } else {
    phase = "bun-library-smoke";
    if (binary) smokeBin(resolveBin(packageDir, manifest, name, binary));
    else smokeImport(cwd, packageDir, name);
    console.log(`Verified ${name}@${version} with a Bun library smoke check`);
  }
} catch (error) {
  console.error(`${phase}: ${String(error)}`);
  process.exitCode = 1;
}
