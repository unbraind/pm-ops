/** Command-line entry for checking a consumer release.yml without running it. */
import { readRegularText } from "../regular-input.ts";
import { deriveWorkflowCapabilities } from "../canonical-workflow.ts";
import { existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import metadata from "../release-metadata.json" with { type: "json" };
import { inspectReleaseCaller, fetchCanonicalReleaseTags } from "../release-caller.ts";
import { isMainInvocation } from "./main-invocation.ts";

/** Report structural drift; file errors propagate and make the command fail closed.
 *
 * The default resolver applies PM_OPS_OFFLINE, so the CLI shares the checker's offline rule.
 * Accepted legacy shapes print their capability notes instead of failing.
 */
export function runReleaseCaller(path: string, write: (message: string) => void): boolean | undefined {
  const result = inspectReleaseCaller(readRegularText(path));
  for (const error of result.errors) write(`release-caller: ${error}`);
  for (const note of result.notes ?? []) write(`release-caller: ${note}`);
  return result.status === "unverified-offline" ? undefined : result.status === "verified";
}

/** Execute only for the process entry point so the suite can exercise both paths. */
export function releaseCallerMain(argv: string[], moduleUrl: string): void {
  if (!isMainInvocation(argv, moduleUrl)) return;
  if (argv[2] === "--write-metadata") {
    const target = resolve(argv[3]);
    try {
      const tags = fetchCanonicalReleaseTags();
      writeFileSync(target, JSON.stringify({ repository: "unbraind/pm-ops", tags, workflows: deriveWorkflowCapabilities(tags, undefined, metadata.workflows) }, null, 2) + "\n");
    } catch (error) {
      // An older list only means that newer pins need the network, so an outage must not stop a release.
      if (!existsSync(target)) throw error;
      console.error(`release-caller: kept the list in ${argv[3]}, because the releases could not be read: ${(error as Error).message.split("\n")[0]}`);
    }
    return;
  }
  const path = resolve(argv[2] ?? ".github/workflows/release.yml");
  if (runReleaseCaller(path, console.error) === false) process.exitCode = 1;
}
releaseCallerMain(process.argv, import.meta.url);
