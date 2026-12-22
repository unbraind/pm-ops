/**
 * Shared gate-boundary fixtures for the duplication gate's test suites.
 *
 * The duplication gate enforces a 0% threshold over the tests themselves, so
 * the exit sentinel, the success and failure log collectors and the package
 * fixture builder live here once instead of being copied between test files.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { runDuplicationGate } from "../../duplication.ts";

/** Exit sentinel used to assert the duplication gate's non-zero contract. */
export class GateExit extends Error {
  /** Requested process status. */
  readonly code: number;

  /** Preserve the status in the catchable test error. */
  constructor(code: number) {
    super(`gate exited ${code}`);
    this.code = code;
  }
}

/**
 * Run the duplication gate on a repository, assert it requests exit code 1
 * through the gate exit boundary, and return its collected output.
 */
export async function gateFailureOutput(
  repoRoot: string,
  options: { readonly globs?: readonly string[] } = {},
): Promise<{ logs: string; errors: string }> {
  const logs: string[] = [];
  const errors: string[] = [];
  await assert.rejects(
    runDuplicationGate({
      repoRoot,
      globs: options.globs,
      log: (message) => logs.push(message),
      error: (message) => errors.push(message),
      exit: (code) => {
        throw new GateExit(code);
      },
    }),
    (error: unknown) => error instanceof GateExit && error.code === 1,
  );
  return { logs: logs.join("\n"), errors: errors.join("\n") };
}

/**
 * Run the duplication gate expecting success and return its collected logs.
 * The injected exit boundary keeps a gate failure a catchable test error
 * instead of the real process.exit(1) ending the whole suite.
 */
export async function gatePassOutput(repoRoot: string): Promise<string> {
  const logs: string[] = [];
  await runDuplicationGate({
    repoRoot,
    log: (message) => logs.push(message),
    exit: (code) => {
      throw new GateExit(code);
    },
  });
  return logs.join("\n");
}

/**
 * Create a package fixture with the requested duplication configuration.
 * A `null` or `undefined` gate writes the malformed manifests the failure
 * paths assert on.
 */
export function duplicationPackageFixture(
  root: string,
  name: string,
  duplicationGate: Record<string, unknown> | null | undefined,
): string {
  const directory = join(root, name);
  mkdirSync(join(directory, "src"), { recursive: true });
  const manifest = duplicationGate === undefined ? {} : { duplicationGate };
  writeFileSync(join(directory, "package.json"), `${JSON.stringify(manifest)}\n`);
  return directory;
}
