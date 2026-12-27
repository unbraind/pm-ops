/** Command-line entry for checking a consumer release.yml without running it. */
import { readRegularText } from "../regular-input.ts";
import { deriveWorkflowCapabilities } from "../canonical-workflow.ts";
import { existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import metadata from "../release-metadata.json" with { type: "json" };
import { failureReason, inspectReleaseCaller, fetchCanonicalReleaseTags } from "../release-caller.ts";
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
    let content: string;
    try {
      const tags = fetchCanonicalReleaseTags();
      content = JSON.stringify({ repository: "unbraind/pm-ops", tags, workflows: deriveWorkflowCapabilities(tags, undefined, metadata.workflows) }, null, 2) + "\n";
    } catch (error) {
      // Only a program that failed or never answered is an outage; it carries an exit status. An older list then just means
      // that newer pins need the network, so the release goes on. An answer that is not valid stays an error.
      if (!(error instanceof Error && "status" in error) || !existsSync(target)) throw error;
      console.error(`release-caller: kept the list in ${argv[3]}, because the releases could not be read${failureReason(error)}`);
      return;
    }
    writeFileSync(target, content);
    return;
  }
  const path = resolve(argv[2] ?? ".github/workflows/release.yml");
  if (runReleaseCaller(path, console.error) === false) process.exitCode = 1;
}
releaseCallerMain(process.argv, import.meta.url);
