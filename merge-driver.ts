/**
 * Canonical installer for pm's field-aware Git merge drivers.
 *
 * Git never clones `.git/config`, so every fleet package has to run
 * `pm merge install` from its npm `prepare` script or concurrent agents
 * conflict on tracker files. Twelve repositories vendored a byte-identical
 * untyped JavaScript hook for that step. This module is the typed, tested
 * replacement those packages import as `pm-ops/merge-driver`.
 *
 * Absence of `pm` is a supported production-install state and skips with a
 * one-line notice. So are a folder outside any Git checkout and a machine
 * without Git: no Git merge can happen there, and pm packages work without
 * Git. A present but broken CLI fails loudly so an install cannot
 * pretend it configured merge safety when it did not. Windows PATH quoting,
 * PATHEXT shims, and the `execFile` `.cmd` limitation are honoured through an
 * injectable process boundary so the POSIX path is never faked.
 *
 * @packageDocumentation
 */

import { execFileSync } from "node:child_process";
import { accessSync, constants, lstatSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * Process boundary that runs `pm merge install` at a resolved launcher path.
 *
 * Tests inject this to prove Windows hands cmd.exe only the constant command
 * `pm merge install` (never an interpolated path) without executing a POSIX
 * binary under a fake Windows PATH. Production uses
 * `execFileSync` so a broken CLI's status and output reach the npm prepare hook.
 */
export type MergeInstaller = (
  executable: string,
  arguments_: string[],
  options: { stdio: "inherit"; env: NodeJS.ProcessEnv; shell: boolean },
) => unknown;

/**
 * Return whether `path` is a regular file the current platform would execute.
 *
 * POSIX requires the executable bit. Windows keys executability off PATHEXT,
 * so a regular file is enough; directories, missing paths, and (on POSIX)
 * mode-000 files are rejected without turning an ordinary absent-CLI install
 * into a failure.
 */
export function isExecutableFile(path: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (platform === "win32") return true;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve the exact launcher of `command` on the supplied PATH, or `null` if none.
 *
 * Inspection never executes a candidate, so a present-but-broken CLI is not
 * mistaken for absence. Empty POSIX components mean the current directory;
 * Windows ignores them, may quote directories that contain spaces, and appends
 * each PATHEXT suffix (defaulting to `.COM;.EXE;.BAT;.CMD` when unset).
 */
function commandOnPath(command: string, environment: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  const directories = (environment.PATH ?? "")
    .split(platform === "win32" ? ";" : ":")
    .map((entry) =>
      platform === "win32" && entry.startsWith('"') && entry.endsWith('"')
        ? entry.slice(1, -1)
        : entry === "" && platform !== "win32"
        ? "."
        : entry
    )
    .filter((entry) => entry !== "");
  const extensions = platform === "win32"
    ? (environment.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").map((entry) => entry.trim()).filter((
      entry,
    ) => entry.length > 0)
    : [""];
  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = join(directory, `${command}${extension}`);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return null;
}

/** Resolve the exact `pm` launcher on the supplied PATH, or `null` if none. */
export function pmOnPath(environment: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  return commandOnPath("pm", environment, platform);
}

/**
 * Return whether the absolute path `directory` or one of its parents holds a `.git` entry, or
 * `GIT_DIR` names a repository. An entry that cannot be inspected counts as
 * present, so a damaged checkout still fails instead of being skipped.
 */
function insideGitCheckout(directory: string, environment: NodeJS.ProcessEnv): boolean {
  if (environment.GIT_DIR) return true;
  try {
    if (lstatSync(join(directory, ".git"), { throwIfNoEntry: false }) !== undefined) return true;
  } catch {
    return true;
  }
  const parent = dirname(directory);
  return parent !== directory && insideGitCheckout(parent, environment);
}

/** Name what makes merge drivers impossible or pointless here, or return `null`. */
function skipReason(environment: NodeJS.ProcessEnv, platform: NodeJS.Platform, directory: string): string | null {
  if (!insideGitCheckout(resolve(directory), environment)) return "this is not a Git checkout";
  return commandOnPath("git", environment, platform) === null ? "git is not on PATH" : null;
}

/**
 * Install clone-local merge drivers when `pm`, Git and a checkout are available.
 *
 * @returns `0` when installation ran or one of them was absent (a one-line
 * notice is printed on skip). A present CLI whose `pm merge install` fails returns that
 * command's numeric status, or `1` when the failure has no status.
 */
export function runPrepareMergeDriver(
  environment: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  install: MergeInstaller = execFileSync,
  directory: string = process.cwd(),
): number {
  const executable = pmOnPath(environment, platform);
  if (executable === null) {
    console.error("pm is not on PATH; skipping merge-driver install");
    return 0;
  }
  const reason = skipReason(environment, platform, directory);
  if (reason !== null) {
    console.error(`${reason}; skipping merge-driver install`);
    return 0;
  }
  try {
    // Node cannot execFile a Windows .cmd shim, so Windows has to go through
    // cmd.exe. Only the constant command `pm merge install` may cross that
    // boundary: interpolating the resolved path would let a PATH directory
    // containing spaces split the command line, or one containing cmd
    // metacharacters (`&`, `|`, `^`, `%`) inject into it. cmd resolves `pm`
    // from the same PATH and PATHEXT that discovery just validated. POSIX
    // executes the validated absolute path directly, with no shell at all.
    //
    // cmd.exe also searches the CURRENT directory before PATH, so a `pm.cmd`
    // committed at the repository root (the prepare hook's cwd) would replace
    // the validated launcher (CWE-426). NoDefaultCurrentDirectoryInExePath
    // turns that search off for the child; any case variant already in the
    // environment is dropped first, because Windows treats names
    // case-insensitively and a stale `nodefaultcurrentdirectoryinexepath=`
    // could otherwise shadow the one set here.
    const windows = platform === "win32";
    install(windows ? "pm" : executable, ["merge", "install"], {
      stdio: "inherit",
      env: windows
        ? {
          ...Object.fromEntries(
            Object.entries(environment).filter(([name]) =>
              name.toLowerCase() !== "nodefaultcurrentdirectoryinexepath"
            ),
          ),
          NoDefaultCurrentDirectoryInExePath: "1",
        }
        : environment,
      shell: windows,
    });
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    if (
      typeof error === "object" && error !== null && "status" in error &&
      typeof error.status === "number"
    ) {
      return error.status;
    }
    return 1;
  }
}
