/**
 * Launcher for the shared changelog-date verifier against this repository.
 *
 * The rules live in the published `pm-ops/release-changelog-date` export, so
 * the fleet's consumers audit their own repositories with the same
 * per-invocation checks instead of carrying diverged copies; only the entry
 * point, its main guard and this repository's root are local. The re-export
 * below keeps every rule importable from the same path the suite used before
 * the implementation moved, so the gate's behaviour is unchanged.
 *
 * @packageDocumentation
 */
import { resolve } from "node:path";
import { isMainInvocation } from "./main-invocation.ts";
import { main } from "../release-changelog-date.ts";

export * from "../release-changelog-date.ts";

/**
 * Verify and report, but only when this module is the process entry point.
 *
 * The guard is a function rather than a bare `if` at module scope so the suite
 * can execute both answers. A bare `if` leaves its own body unreachable from
 * any in-process test, which is how an entry point quietly stops running.
 *
 * @param argv - The process argv to judge.
 * @param moduleUrl - This module's `import.meta.url`.
 * @param root - Repository root to verify.
 * @param today - Today's date as `YYYY-MM-DD`.
 * @returns True when the verifier ran.
 */
export function runIfMain(argv: string[], moduleUrl: string, root: string, today: string): boolean {
  if (!isMainInvocation(argv, moduleUrl)) return false;
  main(root, today);
  return true;
}

// Run only as main, so the suite can import the rules above and execute them
// against fixtures rather than only against this repository.
runIfMain(process.argv, import.meta.url, resolve(import.meta.dirname, ".."), new Date().toISOString().slice(0, 10));
