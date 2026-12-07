/** Command-line entry for checking a consumer release.yml without running it. */
import { readRegularText } from "../regular-input.ts";
import { execFileSync } from "../subprocess.ts";
import { writeFileSync } from "node:fs";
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

/** Read the reusable workflow file a canonical release commit actually deploys. */
function readCanonicalWorkflow(sha: string): string {
  let content: string;
  try {
    content = execFileSync("gh", ["api", "--hostname", "github.com",
      `repos/unbraind/pm-ops/contents/.github/workflows/daily-release.yml?ref=${sha}`, "--jq", ".content"],
    { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    // A release predating the reusable workflow deploys no callee at all, so it
    // cannot consume the input; every other transport failure stays fatal.
    if (String((error as { stdout?: string }).stdout ?? "").includes("404")) return "";
    throw error;
  }
  return Buffer.from(content.trim(), "base64").toString("utf8");
}

/** Derive the legacy callee set from the canonical tags themselves.
 *
 * Legacy status is a property of each release, not a hand-kept allowlist: a canonical
 * release whose reusable workflow cannot consume the publication-commit dispatch input
 * never dispatches its caller at a tag, so callers pinned there are legacy by construction.
 * Every later release supports moved-main continuation and is excluded.
 *
 * @param tags Canonical release tags with their peeled commit SHAs.
 * @param readWorkflow Reads the daily-release.yml deployed at one commit SHA.
 * @returns The sorted commit SHAs of every canonical release without continuation support.
 */
export function deriveLegacyWorkflowShas(tags: Readonly<Record<string, string>>, readWorkflow: (sha: string) => string = readCanonicalWorkflow): string[] {
  const legacy = new Set<string>();
  for (const sha of new Set(Object.values(tags))) {
    if (!readWorkflow(sha).includes("publication-commit")) legacy.add(sha);
  }
  return [...legacy].sort();
}

/** Execute only for the process entry point so the suite can exercise both paths. */
export function releaseCallerMain(argv: string[], moduleUrl: string): void {
  if (!isMainInvocation(argv, moduleUrl)) return;
  if (argv[2] === "--write-metadata") {
    const tags = fetchCanonicalReleaseTags();
    writeFileSync(resolve(argv[3]), JSON.stringify({ repository: "unbraind/pm-ops", tags, legacyWorkflowShas: deriveLegacyWorkflowShas(tags) }, null, 2) + "\n");
    return;
  }
  const path = resolve(argv[2] ?? ".github/workflows/release.yml");
  if (runReleaseCaller(path, console.error) === false) process.exitCode = 1;
}
releaseCallerMain(process.argv, import.meta.url);
