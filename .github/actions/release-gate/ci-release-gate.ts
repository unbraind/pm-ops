/** Run standalone CI release checks with invocation-owned scratch. */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { removeScratchTree } from "../../../scratch-cleanup.ts";

/** Read a bounded storage probe, leaving the gate result independent of probe availability. */
function readStorage(command: "df" | "du", args: string[]): string {
  try {
    return execFileSync(command, args, {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 4096, timeout: 15_000, killSignal: "SIGKILL",
    });
  } catch {
    return "";
  }
}

/** Read free runner capacity on the filesystem backing the scratch directory. */
function freeSpace(root: string) {
  const output = readStorage("df", ["--block-size=1", "--output=avail,iavail", "--", root]);
  const [, bytes = "unavailable", inodes = "unavailable"] = /\n\s*(\d{1,20})\s+(\d{1,20})\s*$/.exec(output) ?? [];
  return { bytes, inodes };
}

/** Measure allocated scratch blocks or inodes on the scratch filesystem. */
function scratchUsage(scratch: string, units: "--block-size=1" | "--inodes"): string {
  const output = readStorage("du", ["-sx", units, "--", scratch]);
  return /^\d{1,20}(?=\t)/.exec(output)?.[0] ?? "unavailable";
}

/** Scope temp and both default caches to the child, then reclaim only its directory. */
function runWithScratch(label: "npm" | "bun" | "release-lock", command: string, args: string[]): number {
  const root = process.env.RUNNER_TEMP || tmpdir();
  const before = freeSpace(root);
  const scratch = mkdtempSync(join(root, "pm-ci-release-"));
  const npmCache = join(scratch, "npm-cache");
  let status = 1;
  try {
    const inherited = { ...process.env };
    // npm treats environment configuration keys as case-insensitive.
    for (const key of Object.keys(inherited)) {
      if (key.toLowerCase() === "npm_config_cache") delete inherited[key];
    }
    const result = spawnSync(command, args, {
      stdio: "inherit",
      env: {
        ...inherited,
        TMPDIR: scratch, TMP: scratch, TEMP: scratch,
        NPM_CONFIG_CACHE: npmCache, npm_config_cache: npmCache,
        BUN_INSTALL_CACHE_DIR: join(scratch, "bun-cache"),
      },
    });
    if (result.error) throw result.error;
    status = result.status ?? (result.signal ? 128 + constants.signals[result.signal] : 1);
  } finally {
    const bytes = scratchUsage(scratch, "--block-size=1");
    const inodes = scratchUsage(scratch, "--inodes");
    try {
      // Package scripts and Bash bodies can leave descendants using these paths.
      removeScratchTree(scratch);
    } catch {
      console.error("Could not reclaim CI release gate scratch");
      if (status === 0) status = 1;
    } finally {
      const after = freeSpace(root);
      console.log(`CI release gate storage ${label} scratch_bytes=${bytes} scratch_inodes=${inodes} free_before_bytes=${before.bytes} free_before_inodes=${before.inodes} free_after_bytes=${after.bytes} free_after_inodes=${after.inodes}`);
    }
  }
  return status;
}

/** Execute an explicit package script or the workflow's Bash lock-install body. */
function runStep(mode: string, command: string): number {
  if (mode === "release-lock" && command.trim()) {
    return runWithScratch("release-lock", "bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", command]);
  }
  if (mode !== "release") throw new Error("Expected release mode or release-lock mode with a Bash command");
  const [manager, verb, script, ...rest] = command.trimEnd().split(" ");
  if ((manager !== "npm" && manager !== "bun") || verb !== "run" || !/^[a-zA-Z0-9_][a-zA-Z0-9_.:-]*$/.test(script ?? "") || rest.length !== 0) {
    throw new Error("Expected npm or bun followed by run and a package script name");
  }
  return runWithScratch(manager, manager, [verb, script]);
}

process.exitCode = runStep(process.argv[2], process.argv[3]);
