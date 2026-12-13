/** Persist the date and empty-section policies used by release changelog hooks. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  changelogArguments, DATE_FLAG, FALLBACK_DATE_FLAG, includeEmptyCustomHook, includeEmptyForwardedGenerators,
  type NpmLifecyclePolicy, optionPositions, resolveChangelogHooks, rewriteReleaseHookDates, visitChangelogScriptCommands,
} from "../release-changelog-options.ts";
import { assertProjectNpmScriptShell, npmLifecycleEvidence, projectNpmLifecyclePolicy } from "./project-npm-lifecycle.ts";
import { appendReleaseReceipts, assertDistinctReleaseReceipt, plainReleasePath, writeFileWithReceipts } from "./release-file-receipts.ts";

/** Recognize the managed date policy on the optional manual entry point and its forwards. */
function hasManualChangelogDatePolicy(scripts: ReadonlyMap<string, string>, lifecycle: NpmLifecyclePolicy): boolean {
  let managed = false;
  visitChangelogScriptCommands(scripts, ({ configuredHook, effective, name, names }) => {
    if (managed || !configuredHook) return;
    try {
      const args = changelogArguments(effective, names, name) ?? [];
      managed = optionPositions(args).some(index => {
        const [flag] = args[index].value.split("=", 1);
        return flag === DATE_FLAG || flag === FALLBACK_DATE_FLAG;
      });
    } catch {
      // The date verifier reports ambiguous invocations in optional scripts.
    }
  }, undefined, undefined, new Set(["changelog"]), { lifecycle });
  return managed;
}

try {
  const manifest = resolve("package.json");
  const output = process.argv[2];
  if (output) assertDistinctReleaseReceipt(manifest, output);
  else plainReleasePath(manifest);
  const pkg = JSON.parse(readFileSync(manifest, "utf8"));
  const headingDate = (process.env.RELEASE_HEADING_DATE || "").trim();
  let changed = false;
  const hooks = [process.env.CHANGELOG_SCRIPT!, process.env.CHANGELOG_CHECK_SCRIPT!, process.env.NOTES_SCRIPT!];
  const lifecycle = projectNpmLifecyclePolicy(".");
  const resolved = resolveChangelogHooks(pkg.scripts, hooks, lifecycle);
  assertProjectNpmScriptShell(".", resolved, hooks, lifecycle);
  const allScripts = new Map(Object.entries(pkg.scripts).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  // The manual prepend entry point shares the heading policy of the release hooks.
  const dateHooks = new Set(hooks);
  if (allScripts.get("changelog")?.trim() && hasManualChangelogDatePolicy(allScripts, lifecycle)) {
    dateHooks.add("changelog");
  }
  const datedHooks = rewriteReleaseHookDates(allScripts, [...dateHooks], headingDate, lifecycle, pkg.version);
  // The date visitor has no commands to edit in a comment-only hook.
  const forwardedHooks = includeEmptyForwardedGenerators(new Map([...allScripts, ...datedHooks]), hooks, lifecycle);
  const preparedScripts = new Map([...resolved, ...datedHooks]);
  for (const [name, dated] of preparedScripts) {
    if (dated !== allScripts.get(name)) {
      const policy = headingDate ? "pins the heading to " + headingDate : "restores the version-derived heading policy";
      console.log(`::notice::Release commit ${policy} in package.json script "${name}".`);
    }
    const prepared = forwardedHooks.get(name) ?? dated;
    if (prepared !== dated) {
      console.log(`::notice::Release commit adds --include-empty to generator invocations in package.json script "${name}" so later changelog checks agree with this dependency-only release.`);
    }
    preparedScripts.set(name, prepared);
  }
  const configured = new Set(hooks);
  const completed = new Set<string>();
  /** Prepare configured callees before selecting where the caller's flag goes. */
  function prepareCustomHook(name: string): void {
    if (completed.has(name)) return;
    completed.add(name);
    let hasGenerator = false;
    visitChangelogScriptCommands(resolved, ({ name: target, effective, names }) => {
      if (target !== name && configured.has(target)) prepareCustomHook(target);
      if (changelogArguments(effective, names, target)) hasGenerator = true;
    }, [name], undefined, undefined, { lifecycle, mainOnly: true });
    const prepared = preparedScripts.get(name)!;
    const statusOnlyCheck = name === hooks[1] && name !== hooks[2];
    const custom = includeEmptyCustomHook(prepared, preparedScripts, hasGenerator, statusOnlyCheck, name);
    if (custom !== prepared) console.log(`::notice::Release commit adds --include-empty to custom package.json script "${name}".`);
    preparedScripts.set(name, custom);
  }
  for (const hook of configured) prepareCustomHook(hook);
  for (const [name, prepared] of preparedScripts) {
    if (prepared !== allScripts.get(name)) {
      pkg.scripts[name] = prepared;
      changed = true;
    }
  }
  /** Record the policy used by the saved manifest. */
  const writeReceipt = (path: string, append: typeof appendReleaseReceipts) => append([{
    path, records: true, text: "npm_lifecycle=" + lifecycle.active + "\nnpm_lifecycle_configured=" + lifecycle.configured + "\nnpm_lifecycle_evidence=" + npmLifecycleEvidence(lifecycle) + "\n",
  }]);
  if (changed) {
    const prepared = JSON.stringify(pkg, null, 2) + "\n";
    writeFileWithReceipts(manifest, prepared, output ? append => writeReceipt(output, append) : undefined);
  } else if (output) writeReceipt(output, appendReleaseReceipts);
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
