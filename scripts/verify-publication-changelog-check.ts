/** Validate the Daily Release check before the planner writes a prepared manifest. */
import { readFileSync } from "node:fs";
import { assertPublicationChangelogCheck } from "../release-changelog-options.ts";
import { projectNpmLifecyclePolicy } from "./project-npm-lifecycle.ts";

try {
  const hook = process.env.CHANGELOG_CHECK_SCRIPT ?? "";
  const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { name?: string; scripts?: Record<string, unknown> };
  const scripts = new Map(Object.entries(pkg.scripts ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  assertPublicationChangelogCheck(scripts, hook, projectNpmLifecyclePolicy("."), pkg.name === "pm-changelog");
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
