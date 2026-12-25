/** Release-window cardinality properties and real CLI policy integration. */
import { scratchRemovalOptions } from "./support/scratch.ts";
import assert from "node:assert/strict";
import fs, { chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import path, { delimiter, dirname, join, resolve, sep, win32 } from "node:path";
import test, { type TestContext } from "node:test";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { assertDistinctReleaseReceipt, writeFileWithReceipts } from "../scripts/release-file-receipts.ts";
import { createChangelog, resolveReleaseTagWindows, type PmItem } from "pm-changelog";
import { parseImportOptions, runImport, type GhIssue } from "pm-github";
import { execFileSync, spawnSync } from "../subprocess.ts";
import { gitFixtureEnv } from "./git-fixture.ts";
import { committedReleaseNotes } from "../release-repair.ts";
import { normalizeChangelogMarkdown, runChangelog } from "../scripts/pm-changelog.ts";
import { npmCli } from "../scripts/release-runtime.ts";
import { verify as verifySections } from "../scripts/verify-release-changelog-sections.ts";
import { parse } from "yaml";
import { decideDailyRelease } from "../daily-release.ts";
import { runBashFixture, stepOutputs } from "./bash-fixture.ts";
import { parseReleaseHook } from "../release-hook-grammar.ts";
import { withoutRedirections } from "../shell-scan.ts";
import { assertReleaseHeadingDate, includeEmptyReleaseSections, optionPositions, resolveChangelogHooks, rewriteReleaseHeadingDate, rewriteReleaseHookDates } from "../release-changelog-options.ts";

/** Ordinary receipt fixtures start below a real directory even on a system with a linked temp root. */
const temporaryRoot = fs.realpathSync(tmpdir());
/** Read the actual repository commands so reverting their policy breaks the proof. */
const scripts = (JSON.parse(readFileSync(resolve("package.json"), "utf8")) as { scripts: Record<string, string> }).scripts;
/** Tags deliberately include consecutive empty windows and a same-day suffix. */
const tags = ["v2026.10.18", "v2026.10.19", "v2026.10.20", "v2026.10.20-1", "v2026.10.21", "v2026.10.22"];
/** CLI path remains pinned even when the fixture has no node_modules. */
const pm = resolve("node_modules/@unbrained/pm-cli/dist/cli.js");
/** Resolve the pinned generator used by the adapter. */
const nativeChangelogCli = createRequire(import.meta.url).resolve("pm-changelog/cli");
/** Read tag headings without counting the independent Unreleased window. */
function versions(markdown: string): string[] {
  return [...markdown.matchAll(/^## (\d[^ ]*) - /gm)].map(match => match[1]!);
}

/** Initialize a real tracker outside Git, with explicit isolated CLI settings. */
function tracker(prefix = "changelog-sections-"): { root: string; env: NodeJS.ProcessEnv } {
  const root = mkdtempSync(join(temporaryRoot, prefix));
  const env = {
    ...gitFixtureEnv(),
    PM_PATH: join(root, ".agents/pm"),
    PM_AUTHOR: "fixture-agent",
    PM_TELEMETRY_DISABLED: "1",
    PM_SENTRY_DISABLED: "1",
    GIT_CEILING_DIRECTORIES: dirname(root),
  };
  execFileSync(process.execPath, [pm, "init", "--defaults", "--agent-guidance", "skip", "--prefix", "sample"], { cwd: root, env });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "sample-changelog", version: "2026.10.22" }));
  return { root, env };
}

/** Create real, chronologically ordered Git release windows without touching the source repository. */
function releaseTags(root: string, env: NodeJS.ProcessEnv): void {
  execFileSync("git", ["init", "-q"], { cwd: root, env });
  tags.forEach((tag, index) => {
    const dated = { ...env, GIT_AUTHOR_DATE: `2026-10-${18 + index}T12:00:00Z`, GIT_COMMITTER_DATE: `2026-10-${18 + index}T12:00:00Z` };
    execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "Release fixture"], { cwd: root, env: dated });
    execFileSync("git", ["tag", "--no-sign", tag], { cwd: root, env });
  });
}

/** Reuse configured generator arguments while locating the pinned CLI in the source checkout. */
function args(name: string, command = scripts[name]!, pmPath = pm): string[] {
  const { commands } = parseReleaseHook(command);
  assert.equal(commands.length, 1, name + " must be one direct generator command");
  const words = withoutRedirections(commands[0]!);
  const argv = words.slice(words[0]?.value === "pm-changelog" ? 1 : 2).map(({ value }) => value);
  for (const index of fixtureOptionPositions(argv)) {
    if (argv[index] === "--pm-bin" && argv[index + 1] === "./node_modules/.bin/pm") argv[index + 1] = pmPath;
    if (argv[index] === "--pm-bin=./node_modules/.bin/pm") argv[index] = "--pm-bin=" + pmPath;
  }
  return argv;
}

/** Run the configured read-only check through the native generator CLI, exactly as `npm run changelog:check` does. */
function nativeCheck(root: string, env: NodeJS.ProcessEnv): number | null {
  const cli = createRequire(import.meta.url).resolve("pm-changelog/cli");
  return spawnSync(process.execPath, [cli, ...args("changelog:check")], { cwd: root, env, encoding: "utf8" }).status;
}

/** Match fixture tag and completion days to the date policy selected by preparation. */
function headingDay(version: string, command: string[]): string {
  const index = fallbackDateIndexes(command).at(-1);
  if (index !== undefined) {
    const flag = command[index];
    return flag === "--date-fallback" ? command[index + 1]! : flag.slice("--date-fallback=".length);
  }
  return version.split("-")[0]!.split(".").map((part, index) => part.padStart(index === 0 ? 4 : 2, "0")).join("-");
}

/** Walk fixture options without treating quoted option-shaped data as switches. */
function fixtureOptionPositions(command: readonly string[]): number[] {
  return optionPositions(command.map(value => ({ value })), true);
}

/** Find actual inline and separate fallback-date options in the fixture's argv. */
function fallbackDateIndexes(command: readonly string[]): number[] {
  return fixtureOptionPositions(command).filter(i => command[i] === "--date-fallback" || command[i].startsWith("--date-fallback="));
}

/** Remove the include-empty switches while preserving identically spelled operands. */
function withoutFixtureIncludeEmpty(command: readonly string[]): string[] {
  const flags = new Set(fixtureOptionPositions(command).filter(i => command[i] === "--include-empty"));
  return command.filter((_, index) => !flags.has(index));
}

/** Restore the standing date policy while each option is still a separate argument. */
function restoreFixtureDatePolicy(command: string[]): string[] {
  const fallbacks = fallbackDateIndexes(command);
  const first = fallbacks[0];
  if (first === undefined) return command;
  for (const index of fallbacks.reverse()) {
    command.splice(index, command[index] === "--date-fallback" ? 2 : 1);
  }
  if (!fixtureOptionPositions(command).some(index => command[index] === "--date-from-version")) command.splice(first, 0, "--date-from-version");
  return command;
}

/** Encode one argument for the fixture's shell, including literal apostrophes. */
function quoteFixtureArgument(argument: string): string {
  return "'" + argument.replaceAll("'", "'\\''") + "'";
}

const lifecycleOutputs = [
  ["PREPARED_NPM_LIFECYCLE", "npm_lifecycle"],
  ["PREPARED_NPM_LIFECYCLE_CONFIGURED", "npm_lifecycle_configured"],
  ["PREPARED_NPM_LIFECYCLE_EVIDENCE", "npm_lifecycle_evidence"],
] as const;

/** The workflow step this suite executes, read straight from the YAML so reverting its policy breaks the proof. */
function changelogStepScript(source = readFileSync(resolve(".github/workflows/daily-release.yml"), "utf8")): string {
  const workflow = parse(source) as { jobs: { prepare: { steps: { name?: string; id?: string; run?: string; env?: Record<string, string> }[] } } };
  const steps = workflow.jobs.prepare.steps;
  const preparation = steps.find(step => step.name === "Prepare npm changelog hooks");
  const generation = steps.find(step => step.name === "Generate changelog and release notes");
  assert.ok(preparation?.id && preparation.run);
  assert.ok(generation?.run);
  assert.equal(preparation.env?.RELEASE_HEADING_DATE, "${{ steps.decide.outputs.heading_date }}", "RELEASE_HEADING_DATE");
  for (const [key, output] of lifecycleOutputs) {
    assert.equal(generation.env?.[key], "${{ steps." + preparation.id + ".outputs." + output + " }}", key);
  }
  return preparation.run + `\nexport PREPARED_NPM_LIFECYCLE="$(sed -n 's/^npm_lifecycle=//p' "$GITHUB_OUTPUT" | tail -n 1)"
export PREPARED_NPM_LIFECYCLE_CONFIGURED="$(sed -n 's/^npm_lifecycle_configured=//p' "$GITHUB_OUTPUT" | tail -n 1)"
export PREPARED_NPM_LIFECYCLE_EVIDENCE="$(sed -n 's/^npm_lifecycle_evidence=//p' "$GITHUB_OUTPUT" | tail -n 1)"\n` + generation.run;
}

test("the generation fixture requires all lifecycle outputs to be wired in the workflow", () => {
  const source = readFileSync(resolve(".github/workflows/daily-release.yml"), "utf8");
  assert.doesNotThrow(() => changelogStepScript(source));
  for (const [key, output] of lifecycleOutputs) {
    const mapping = key + ": ${{ steps.changelog.outputs." + output + " }}";
    assert.ok(source.includes(mapping));
    assert.throws(() => changelogStepScript(source.replace(mapping, mapping.replace(key, "UNUSED_POLICY"))), new RegExp(key));
    assert.throws(() => changelogStepScript(source.replace(mapping, mapping.replace(output + " }}", "another_output }}"))), new RegExp(key));
  }
});

/** Fixture npm scripts that call this repository's generator with the standing policy. */
function releaseCommands(generator = resolve("scripts/pm-changelog.ts"), node = process.execPath): Record<string, string> {
  const entry = [node, generator].map(file => file.split(sep).join("/"));
  const pmPath = pm.split(sep).join("/");
  const commands = Object.fromEntries(["changelog:full", "changelog:check", "release:notes"].map(name => [name,
    [...entry, ...restoreFixtureDatePolicy(withoutFixtureIncludeEmpty(args(name, undefined, pmPath)))].map(quoteFixtureArgument).join(" ")
  ]));
  commands["release:check"] = "npm run changelog:check";
  return commands;
}

/** Release-step environment over one fixture tracker, with the resumed heading date when given. */
function releaseStepEnv(root: string, env: NodeJS.ProcessEnv, headingDate = ""): NodeJS.ProcessEnv {
  const clean = Object.fromEntries(Object.entries(gitFixtureEnv(env)).filter(([key]) => !/^npm_config_script[-_]shell$/i.test(key)));
  return { ...clean, IS_RUST: "false", GITHUB_OUTPUT: join(root, "step-outputs"), CONTINUATION_SCRIPT: resolve("scripts/release-continuation.ts"), CHANGELOG_SCRIPT: "changelog:full", CHANGELOG_CHECK_SCRIPT: "changelog:check", NOTES_SCRIPT: "release:notes", RELEASE_HEADING_DATE: headingDate, RUNNER_TEMP: root, GITHUB_STEP_SUMMARY: join(root, "summary.md"), NPM_CONFIG_USERCONFIG: devNull, npm_config_script_shell: fixtureScriptShell() };
}

/** Override the active policy and isolate the config that a nested npm call reloads. */
function isolatedNpmReleaseEnv(root: string, env: NodeJS.ProcessEnv, headingDate = ""): NodeJS.ProcessEnv {
  const clean = Object.fromEntries(Object.entries(env).filter(([key]) => !/^npm_config_/i.test(key)));
  return { ...releaseStepEnv(root, clean, headingDate), NPM_CONFIG_USERCONFIG: join(root, "user.npmrc"),
    NPM_CONFIG_GLOBALCONFIG: devNull, npm_config_ignore_scripts: "true" };
}

/** Use the same POSIX script shell for workflow steps and direct npm calls. */
function fixtureScriptShell(): string {
  return process.platform === "win32"
    ? resolve(execFileSync("git", ["--exec-path"], { env: gitFixtureEnv(), encoding: "utf8" }).trim(), "../../../bin/bash.exe")
    : "/bin/sh";
}

test("workflow npm uses the fixture shell even with inherited script-shell aliases", t => {
  const root = mkdtempSync(join(temporaryRoot, "release-fixture-shell-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture", scripts: { reset: "echo root" } }));
  for (const name of ["NPM_CONFIG_SCRIPT_SHELL", "npm_config_script-shell", "NpM_CoNfIg_ScRiPt_ShElL"]) {
    const env = releaseStepEnv(root, { ...process.env, [name]: "./missing-script-shell" });
    assert.deepEqual(Object.keys(env).filter(key => /^npm_config_script[-_]shell$/i.test(key)), ["npm_config_script_shell"]);
    const result = runBashFixture("npm run --silent reset", { cwd: root, env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "root");
  }
});

/** Invoke npm through Node while retaining the fixture shell through nested scripts. */
function npmRunArgs(hook: string, ...flags: string[]): string[] {
  return [npmCli(), "run", "--script-shell=" + fixtureScriptShell(), ...flags, hook];
}

/** Commit the prepared release files, and the tracker when asked, with a controlled committer timestamp. */
function commitPreparedRelease(root: string, env: NodeJS.ProcessEnv, day: string, withTracker = false): void {
  execFileSync("git", ["add", "--", "package.json", "CHANGELOG.md", ...(withTracker ? [".agents/pm"] : [])], { cwd: root, env });
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "Release fixture"], { cwd: root, env: { ...env, GIT_AUTHOR_DATE: day, GIT_COMMITTER_DATE: day } });
}

/** Commit and tag the prepared release on the given day. */
function commitAndTag(root: string, env: NodeJS.ProcessEnv, tag: string, day: string, withTracker = false): void {
  commitPreparedRelease(root, env, day, withTracker);
  execFileSync("git", ["tag", "--no-sign", tag], { cwd: root, env });
}

test("all 64 item-presence combinations retain one ordered section per real tag and satisfy repair's note check", () => {
  const { root, env } = tracker();
  try {
    releaseTags(root, env);
    const releaseWindows = resolveReleaseTagWindows({ cwd: root, pendingVersion: "2026.10.22" });
    for (let mask = 0; mask < 2 ** tags.length; mask++) {
      const items: PmItem[] = tags.flatMap((tag, index) => mask & (1 << index)
        ? [{ id: `sample-${index}`, title: `Tracked change ${index}`, status: "closed", release: tag, completed_at: "2026-10-25T00:00:00Z" }]
        : []);
      const generated = createChangelog({ items, releaseWindows, includeEmpty: withoutFixtureIncludeEmpty(args("changelog:full")).length !== args("changelog:full").length, respectItemRelease: true });
      const markdown = normalizeChangelogMarkdown(generated.markdown);
      assert.deepEqual(versions(markdown), [...tags].reverse().map(tag => tag.slice(1)), `mask ${mask}`);
      tags.forEach((tag, index) => {
        const notes = committedReleaseNotes(markdown, tag.slice(1));
        if (mask & (1 << index)) assert.match(notes, new RegExp(`Tracked change ${index}`));
        else assert.equal(notes, "No changes.\n");
      });
    }
  } finally { rmSync(root, scratchRemovalOptions); }
});

test("full, check, prepend, pending release and notes share the policy over a real tracker", () => {
  const { root, env } = tracker();
  try {
    releaseTags(root, env);
    for (const [id, release] of [["a", tags[0]!], ["b", tags[3]!]]) {
      execFileSync(process.execPath, [pm, "create", "task", `Tracked release ${id}`, "--id", `sample-${id}`, "--status", "closed", "--close-reason", "Fixture complete", "--release", release], { cwd: root, env });
    }
    assert.equal(runChangelog(args("changelog:full"), root, env), 0);
    const output = join(root, "CHANGELOG.md");
    const generated = readFileSync(output, "utf8");
    assert.deepEqual(versions(generated), [...tags].reverse().map(tag => tag.slice(1)));
    assert.equal(committedReleaseNotes(generated, "2026.10.19"), "No changes.\n");
    assert.match(committedReleaseNotes(generated, "2026.10.20-1"), /Tracked release b/);
    assert.equal(nativeCheck(root, env), 0);
    writeFileSync(output, generated + "drift\n");
    assert.equal(nativeCheck(root, env), 1);
    assert.equal(readFileSync(output, "utf8"), generated + "drift\n", "check must not write");
    writeFileSync(output, generated);
    assert.equal(runChangelog(args("changelog"), root, env), 0);
    assert.equal(runChangelog(args("changelog"), root, env), 0);
    assert.equal(readFileSync(output, "utf8"), generated, "prepend must be idempotent");
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "sample-changelog", version: "2026.10.23" }));
    assert.equal(runChangelog(args("changelog:full"), root, env), 0);
    assert.equal(committedReleaseNotes(readFileSync(output, "utf8"), "2026.10.23"), "No changes.\n");
    assert.equal(nativeCheck(root, env), 0, "an untagged empty release must pass the native check");
    const summary = join(root, "summary.md");
    const script = resolve("scripts/pm-changelog.ts");
    const notes = execFileSync(process.execPath, [script, ...args("release:notes")], { cwd: root, env: { ...env, GITHUB_STEP_SUMMARY: summary }, encoding: "utf8" });
    assert.equal(committedReleaseNotes(notes, "2026.10.23"), "No changes.\n");
    assert.equal(readFileSync(summary, "utf8"), notes);
  } finally { rmSync(root, scratchRemovalOptions); }
});

test("the adapter writes short and long output options to the same targets used by lifecycle detection", () => {
  const { root, env } = tracker();
  try {
    const generatorArgs = ["--pm-root", ".agents/pm", "--pm-bin", pm, "--include-empty", "--version", "2026.10.22"];
    const changelog = join(root, "CHANGELOG.md");
    writeFileSync(changelog, "original");
    for (const [filename, options] of [
      ["preview.md", ["-o", "preview.md"]],
      ["-o=preview.md", ["--output", "-o=preview.md"]],
      ["inline.md", ["-o=inline.md"]],
      ["last.md", ["--output=unused.md", "--output", "other.md", "-o", "last.md"]],
    ] as const) {
      const prehook = ["node scripts/pm-changelog.ts --date-from-version", ...options].join(" ");
      assert.ok(resolveChangelogHooks({ hook: "echo done", prehook }, ["hook"]).has("prehook"));
      assert.equal(runChangelog([...generatorArgs, ...options], root, env), 0);
      assert.match(readFileSync(join(root, filename), "utf8"), /^# Changelog/);
      assert.equal(runChangelog([...generatorArgs, ...options, "--check"], root, env), 0);
      writeFileSync(join(root, filename), "stale preview");
      assert.equal(runChangelog([...generatorArgs, ...options, "--check"], root, env), 1);
      assert.equal(readFileSync(join(root, filename), "utf8"), "stale preview");
      assert.equal(readFileSync(changelog, "utf8"), "original");
    }
  } finally { rmSync(root, scratchRemovalOptions); }
});

test("stdout JSON and step reports identify the selected file without changing it", t => {
  const { root, env } = tracker();
  t.after(() => rmSync(root, scratchRemovalOptions));
  const step = join(root, "outputs");
  for (const [file, options] of [["preview.md", ["-o", "preview.md"]], ["-o=preview.md", ["--output", "-o=preview.md"]], ["CHANGELOG.md", []]] as const) {
    const path = join(root, file);
    writeFileSync(path, "previous contents");
    writeFileSync(step, "");
    const report = execFileSync(process.execPath, [resolve("scripts/pm-changelog.ts"), "--pm-root", ".agents/pm",
      "--pm-bin", pm, "--include-empty", "--version", "2026.10.22", ...options, "--stdout", "--json", "--github-output"],
    { cwd: root, env: { ...env, GITHUB_OUTPUT: step }, encoding: "utf8" });
    assert.equal(JSON.parse(report).output, path);
    assert.ok(readFileSync(step, "utf8").split("\n").includes("output=" + path));
    assert.equal(readFileSync(path, "utf8"), "previous contents");
  }
});

test("prepend stdout preserves JSON reports and the plain Markdown policy", t => {
  const { root, env } = tracker();
  t.after(() => rmSync(root, scratchRemovalOptions));
  execFileSync(process.execPath, [pm, "create", "task", "Fixture summary item", "--id", "sample-summary"], { cwd: root, env });
  const path = join(root, "preview.md");
  const history = "# Changelog\n\n## 2026.1.1 - 2026-01-01\n\nPreview history.\n";
  writeFileSync(path, history);
  const common = ["--pm-root", ".agents/pm", "--pm-bin", pm, "--include-empty", "--version", "2026.10.22", "--stdout"];
  const run = (cli: string, flags: string[]) => execFileSync(process.execPath, [resolve(cli), ...common, ...flags],
    { cwd: root, env, encoding: "utf8" });
  for (const mode of [["--mode", "prepend"], ["--mode=prepend"]]) {
    const adapter = "scripts/pm-changelog.ts";
    const markdown = run(adapter, [...mode, "-o", "preview.md"]);
    assert.match(markdown, /No changes\./);
    assert.match(markdown, /Preview history\./);
    const expected = run("node_modules/pm-changelog/dist/cli.js", [...mode, "--output", path, "--json"]);
    assert.equal(JSON.parse(expected).mode, "prepend");
    assert.match(JSON.parse(expected).markdown, /Preview history\./);
    assert.equal(run(adapter, [...mode, "-o", "preview.md", "--json"]), expected);
    for (const report of [["--changelog-json"], ["--format=json"], ["--format", "json"], ["--format", " JSON "], ["--format= Json "]]) {
      const document = run("node_modules/pm-changelog/dist/cli.js", [...mode, "--output", path, ...report]);
      assert.ok(Array.isArray(JSON.parse(document).releases));
      assert.equal(run(adapter, [...mode, "-o", "preview.md", ...report]), document);
    }
    const summaryFlags = [...mode, "--summary", "--title", "Fixture report", "--status", "open"];
    const summary = run("node_modules/pm-changelog/dist/cli.js", [...summaryFlags, "--output", path]);
    assert.match(summary, /Fixture summary item/);
    assert.doesNotMatch(summary, /Preview history\./);
    assert.equal(run(adapter, [...summaryFlags, "-o", "preview.md"]), summary);
    assert.equal(run(adapter, [...mode, "-o", "preview.md", "--format=json", "--format", " MD "]), markdown);
    assert.equal(readFileSync(path, "utf8"), history);
  }
});

test("inline and separate prepend mode preserve the selected output history", () => {
  const { root, env } = tracker();
  try {
    const defaultHistory = "# Changelog\n\n## 2026.1.1 - 2026-01-01\n\nDefault history.\n";
    const previewHistory = defaultHistory.replace("Default history.", "Preview history.");
    writeFileSync(join(root, "CHANGELOG.md"), defaultHistory);
    for (const mode of [["--mode", "prepend"], ["--mode=prepend"]]) {
      const preview = join(root, "preview.md");
      writeFileSync(preview, previewHistory);
      runChangelog([...mode, "-o", "preview.md", "--pm-root", ".agents/pm", "--pm-bin", pm, "--include-empty", "--version", "2026.10.22"], root, env);
      const result = readFileSync(preview, "utf8");
      assert.match(result, /^## 2026\.10\.22$/m);
      assert.match(result, /Preview history/);
      assert.doesNotMatch(result, /Default history/);
      assert.equal(readFileSync(join(root, "CHANGELOG.md"), "utf8"), defaultHistory);
    }
    assert.throws(() => runChangelog(["--mode="], root, env), /--mode requires a value/);
  } finally { rmSync(root, scratchRemovalOptions); }
});

test("prepend uses the last requested title when history has no level-one heading", t => {
  const { root, env } = tracker();
  t.after(() => rmSync(root, scratchRemovalOptions));
  const path = join(root, "CHANGELOG.md");
  const history = "## 2026.1.1 - 2026-01-01\n\nExisting history.\n";
  const cli = ["--mode=prepend", "--pm-root", ".agents/pm", "--pm-bin", pm, "--include-empty", "--version", "2026.10.22"];
  for (const option of [["--title", "Release Notes"], ["--title=Release Notes"]]) {
    for (const heading of ["", "# Existing title\n\n"]) {
      writeFileSync(path, heading + history);
      assert.equal(runChangelog([...cli, "--title=Earlier title", ...option], root, env), 0);
      const markdown = readFileSync(path, "utf8");
      assert.ok(markdown.startsWith(heading || "# Release Notes\n\n"), markdown);
      assert.match(markdown, /Existing history\./);
    }
  }
});

test("Round GI prepend checks retained links before writing, while replace checks its own output", t => {
  const { root, env } = tracker();
  t.after(() => rmSync(root, scratchRemovalOptions));
  const base = "https://example.invalid/tracker";
  const path = join(root, "preview.md");
  const history = "# Changelog\n\n## 2026.1.1 - 2026-01-01\n\n[history](" + base + "/sample-history.toon)\n";
  const cliArgs = ["--pm-root", ".agents/pm", "--pm-bin", pm, "--include-empty", "--version", "2026.10.22",
    "--date-from-version", "--item-url-base", base, "--check-links", "-o", "preview.md"];
  writeFileSync(path, history);
  assert.throws(() => runChangelog([...cliArgs, "--mode=prepend"], root, env), /sample-history\.toon/);
  assert.equal(readFileSync(path, "utf8"), history);
  assert.equal(runChangelog([...cliArgs, "--mode=replace"], root, env), 0);
  assert.doesNotMatch(readFileSync(path, "utf8"), /sample-history/);
  writeFileSync(join(root, ".agents/pm/sample-history.toon"), "fixture link target\n");
  writeFileSync(path, history);
  assert.equal(runChangelog([...cliArgs, "--mode", "prepend"], root, env), 0);
  assert.match(readFileSync(path, "utf8"), /sample-history\.toon/);
  const implicitEnv = { ...env };
  delete implicitEnv.PM_PATH;
  const implicitArgs = cliArgs.slice(2);
  assert.equal(runChangelog([...implicitArgs, "--mode=prepend", "--check"], root, implicitEnv), 0);
  assert.equal(runChangelog([...implicitArgs, "--mode=prepend", "--check"], root, env), 0);
  assert.equal(runChangelog([...implicitArgs, "--mode=prepend", "--check", "--pm-cwd=.", "--pm-arg=--pm-path=.agents/pm"], root, implicitEnv), 0);
  rmSync(join(root, ".agents/pm/sample-history.toon"));
  const stdout = spawnSync(process.execPath, [resolve("scripts/pm-changelog.ts"), ...cliArgs, "--mode=prepend", "--stdout"],
    { cwd: root, env, encoding: "utf8" });
  assert.equal(stdout.status, 1);
  assert.equal(stdout.stdout, "");
  assert.match(stdout.stderr, /sample-history\.toon/);
});

test("Round GI the resumed heading fixture depends on the workflow's planner mapping", () => {
  const source = readFileSync(resolve(".github/workflows/daily-release.yml"), "utf8");
  const mapping = "RELEASE_HEADING_DATE: ${{ steps.decide.outputs.heading_date }}";
  assert.doesNotThrow(() => changelogStepScript(source));
  assert.ok(source.includes(mapping));
  assert.throws(() => changelogStepScript(source.replace(mapping, "UNUSED_HEADING_DATE: ''")), /RELEASE_HEADING_DATE/);
  assert.throws(() => changelogStepScript(source.replace(mapping, mapping.replace("heading_date", "other_date"))), /RELEASE_HEADING_DATE/);
});

test("each explicit adapter mode must be valid before the last valid mode wins", () => {
  const { root, env } = tracker();
  try {
    const path = join(root, "CHANGELOG.md");
    const history = "# Changelog\n\n## 2026.1.1 - 2026-01-01\n\nPrevious release.\n";
    const common = ["--pm-root", ".agents/pm", "--pm-bin", pm, "--include-empty", "--version", "2026.10.22"];
    writeFileSync(path, history);
    for (const invalid of [["--mode=typo"], ["--mode", "typo"]]) {
      assert.throws(() => runChangelog([...common, ...invalid, "--mode", "replace"], root, env), /--mode must be replace or prepend/);
      assert.equal(readFileSync(path, "utf8"), history);
    }
    assert.equal(runChangelog([...common, "--mode=replace", "--mode", "prepend"], root, env), 0);
    assert.match(readFileSync(path, "utf8"), /Previous release/);
    assert.equal(runChangelog([...common, "--mode", "prepend", "--mode=replace"], root, env), 0);
    assert.doesNotMatch(readFileSync(path, "utf8"), /Previous release/);
  } finally { rmSync(root, scratchRemovalOptions); }
});

for (const [mode, command] of [["replace", "changelog:check"], ["prepend", "changelog"]] as const) {
  test(`${mode} check accepts a CRLF-only checkout and rejects a release edit without writing`, t => {
    const { root, env } = tracker();
    try {
      releaseTags(root, env);
      const title = "Synthetic shipped feature";
      execFileSync(process.execPath, [pm, "create", "feature", title, "--status", "closed", "--close-reason", "Fixture complete", "--release", tags.at(-1)!], { cwd: root, env });
      assert.equal(runChangelog(args("changelog:full"), root, env), 0);
      const output = join(root, "CHANGELOG.md");
      const rendered = readFileSync(output, "utf8");
      assert.match(committedReleaseNotes(rendered, "2026.10.22"), /Synthetic shipped feature/);
      assert.equal(committedReleaseNotes(rendered, "2026.10.21"), "No changes.\n");

      const git = ["-c", "core.autocrlf=true", "-c", "core.safecrlf=false"];
      execFileSync("git", [...git, "add", "--", "CHANGELOG.md"], { cwd: root, env });
      rmSync(output);
      execFileSync("git", [...git, "checkout-index", "--", "CHANGELOG.md"], { cwd: root, env });
      const checkedOut = readFileSync(output);
      assert.notEqual(checkedOut.toString(), rendered);
      assert.deepEqual(checkedOut, Buffer.from(rendered.replaceAll("\n", "\r\n")));
      utimesSync(output, 0, 0);
      const checkoutMtime = statSync(output).mtimeMs;

      const check = () => mode === "prepend"
        ? runChangelog([...args(command), "--check"], root, env)
        : nativeCheck(root, env);
      assert.equal(check(), 0);
      assert.deepEqual(readFileSync(output), checkedOut);
      assert.equal(statSync(output).mtimeMs, checkoutMtime);

      const edited = Buffer.from(checkedOut.toString().replace(title, "Manually edited release"));
      writeFileSync(output, edited);
      utimesSync(output, 0, 0);
      const editedMtime = statSync(output).mtimeMs;
      const errors = t.mock.method(console, "error", () => {});
      assert.equal(check(), 1);
      // The adapter explains the difference itself. The native check runs in its own process.
      if (mode === "prepend") {
        const [verdict, drift] = errors.mock.calls.map(call => String(call.arguments[0]));
        assert.match(verdict!, /^Changelog is out of date: /);
        assert.match(drift!, /^Drift: .*sections changed: 1,.*\nSections: 2026\.10\.22\b/);
      }
      errors.mock.restore();
      assert.deepEqual(readFileSync(output), edited);
      assert.equal(statSync(output).mtimeMs, editedMtime);

      if (mode === "prepend") {
        assert.equal(runChangelog(args(command), root, env), 0);
        assert.equal(readFileSync(output, "utf8"), rendered, "prepend generation must use consistent line endings");
      }
      writeFileSync(output, checkedOut);
      const stepOutput = join(root, "step-output");
      const generateArgs = args(mode === "prepend" ? command : "changelog:full");
      assert.equal(runChangelog([...generateArgs, "--github-output"], root, { ...env, GITHUB_OUTPUT: stepOutput }), 0);
      assert.equal(readFileSync(output, "utf8"), rendered, "generation must use consistent line endings");
      assert.match(readFileSync(stepOutput, "utf8"), /^action=replaced\nchanged=true$/m);
    } finally { rmSync(root, scratchRemovalOptions); }
  });
}

test("tag generation refuses a plain tracker clearly while item generation works with no Git on PATH", () => {
  const { root, env } = tracker();
  try {
    assert.throws(() => runChangelog(args("changelog:full"), root, env), /need a git repository.*Generate from tracker items/);
    const bin = join(root, "bin");
    mkdirSync(bin);
    symlinkSync(process.execPath, join(bin, "node"));
    const noGit = { ...env, PATH: bin };
    assert.throws(() => runChangelog(args("changelog:full"), root, noGit), /need a git repository/);
    const itemArgs = ["--pm-root", ".agents/pm", "--pm-bin", pm, "--include-empty", "--version", "2026.10.22",
      "--title", "Changelog\r\n\r\nRelease history"];
    assert.equal(runChangelog(itemArgs, root, noGit), 0);
    const output = join(root, "CHANGELOG.md");
    const rendered = readFileSync(output, "utf8");
    assert.match(rendered, /^# Changelog\n\nRelease history\n\n/);
    assert.equal(committedReleaseNotes(rendered, "2026.10.22"), "No changes.\n");
    const crlf = rendered.replaceAll("\n", "\r\n");
    writeFileSync(output, crlf);
    assert.equal(runChangelog([...itemArgs, "--check"], root, noGit), 0);
    assert.equal(readFileSync(output, "utf8"), crlf);
    assert.deepEqual(verifySections(root, []).failures, [], "an explicit empty historical inventory still checks the pending version without Git");
    assert.match(verifySections(root).failures[0]!, /git repository/);
  } finally { rmSync(root, scratchRemovalOptions); }
});

/** Compare the same strict check through both executable entry points. */
function strictCheck(root: string, env: NodeJS.ProcessEnv, argv: readonly string[], ...flags: string[]) {
  const strict = [...argv, ...flags, "--fail-on-omitted", "--json"];
  const options = { cwd: root, env, encoding: "utf8" as const };
  const expected = spawnSync(process.execPath, [nativeChangelogCli, ...strict], options);
  const actual = spawnSync(process.execPath, [resolve("scripts/pm-changelog.ts"), ...strict], options);
  return { expected, actual };
}

test("strict changelog checks pass a matching plain tracker without touching the destination", t => {
  const { root, env } = tracker();
  t.after(() => rmSync(root, scratchRemovalOptions));
  const output = join(root, "preview.md");
  const common = ["--pm-bin", pm, "-o", "preview.md"];
  execFileSync(process.execPath, [nativeChangelogCli, ...common], { cwd: root, env });
  const previous = readFileSync(output);
  const modified = statSync(output).mtimeMs;
  for (const flags of [["--check"], ["--check-pending", "--mode=prepend"], ["--check-preview"]]) {
    const { expected, actual } = strictCheck(root, env, common, ...flags);
    assert.equal(expected.status, 0, expected.stderr);
    assert.equal(actual.status, expected.status, actual.stderr);
    assert.deepEqual(JSON.parse(actual.stdout), JSON.parse(expected.stdout));
    assert.deepEqual(readFileSync(output), previous);
    assert.equal(statSync(output).mtimeMs, modified);
  }
  const check = [...common, "--check", "--fail-on-omitted"];
  assert.equal(runChangelog(check, join(root, "no-such-directory"), env), 1);
  for (const [flag, variable] of [["--set-output", "GITHUB_OUTPUT"], ["--github-step-summary", "GITHUB_STEP_SUMMARY"]]) {
    assert.throws(() => runChangelog([...check, flag], root, { ...env, [variable]: output }), /same file/);
  }
  assert.deepEqual(readFileSync(output), previous);
});

test("strict changelog checks name a closed item omitted from a published section", t => {
  const { root, env } = tracker();
  t.after(() => rmSync(root, scratchRemovalOptions));
  execFileSync("git", ["init", "-q"], { cwd: root, env });
  const output = join(root, "CHANGELOG.md");
  const common = [...args("changelog:full"), "--no-verify-remote-release-tags"];
  execFileSync(process.execPath, [nativeChangelogCli, ...common], { cwd: root, env });
  commitAndTag(root, env, "v2026.10.22", "2026-10-22T12:00:00Z", true);
  execFileSync(process.execPath, [pm, "create", "task", "Omitted closed item", "--id", "sample-omitted",
    "--status", "closed", "--close-reason", "Fixture complete", "--release", "v2026.10.22",
    "--completed-at", "2026-10-22T10:00:00Z"], { cwd: root, env });
  const previous = readFileSync(output);
  const modified = statSync(output).mtimeMs;
  assert.doesNotMatch(previous.toString(), /Omitted closed item|sample-omitted/);
  for (const flag of ["--check", "--check-pending", "--check-preview"]) {
    const { expected, actual } = strictCheck(root, env, common, flag);
    assert.equal(expected.status, 1, flag + ": " + expected.stderr);
    assert.match(expected.stderr, /^\{"code":"closed_item_omitted"/, flag);
    const receipt = JSON.parse(expected.stderr) as { code: string; message: string };
    assert.equal(receipt.code, "closed_item_omitted");
    assert.match(receipt.message, /sample-omitted/);
    assert.equal(actual.status, expected.status, flag + ": " + actual.stderr);
    assert.equal(actual.stdout, "");
    assert.deepEqual(JSON.parse(actual.stderr), receipt);
    assert.deepEqual(readFileSync(output), previous);
    assert.equal(statSync(output).mtimeMs, modified);
  }
});

test("release commits stay current before and after tagging, including empty and same-day releases", () => {
  const { root, env } = tracker();
  try {
    releaseTags(root, env);
    for (const [version, completedTime, committedTime] of [
      ["2026.10.23", "13:00:00Z", "14:00:00Z"],
      ["2026.10.23-1", "15:00:00Z", "16:00:00Z"],
      ["2026.10.24", "", "18:00:00Z"],
    ]) {
      const completed = completedTime ? `${headingDay(version!, args("changelog:full"))}T${completedTime}` : "";
      const committed = `${headingDay(version!, args("changelog:full"))}T${committedTime}`;
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "sample-changelog", version }));
      if (completed) execFileSync(process.execPath, [pm, "create", "task", `Shipped in ${version}`, "--id", `sample-${version!.replaceAll(".", "-")}`, "--status", "closed", "--close-reason", "Fixture complete", "--completed-at", completed], { cwd: root, env });
      assert.equal(runChangelog(args("changelog:full"), root, env), 0);
      const before = readFileSync(join(root, "CHANGELOG.md"), "utf8");
      assert.equal(nativeCheck(root, env), 0, `${version} must pass before tagging`);
      commitAndTag(root, env, `v${version}`, committed, true);
      assert.equal(nativeCheck(root, env), 0, `${version} must pass after tagging`);
      assert.equal(runChangelog(args("changelog:full"), root, env), 0);
      assert.equal(readFileSync(join(root, "CHANGELOG.md"), "utf8"), before, "tagging must not change generated bytes");
      const expected = [...tags.map(tag => tag.slice(1)), "2026.10.23", "2026.10.23-1", "2026.10.24"];
      assert.deepEqual(versions(before), expected.slice(0, expected.indexOf(version!) + 1).reverse());
      assert.doesNotMatch(before, /^## Unreleased$/m);
      assert.match(committedReleaseNotes(before, version!), completed ? /Shipped in/ : /^No changes\.\n$/);
    }
    execFileSync(process.execPath, [pm, "create", "task", "Work completed after the tag", "--id", "sample-later", "--status", "closed", "--close-reason", "Fixture complete", "--completed-at", `${headingDay("2026.10.24", args("changelog:full"))}T19:00:00Z`], { cwd: root, env });
    assert.equal(runChangelog(args("changelog:full"), root, env), 0);
    const later = readFileSync(join(root, "CHANGELOG.md"), "utf8");
    assert.match(later, /^## Unreleased\n\n### Other\n\n- Work completed after the tag/m);
    assert.equal(nativeCheck(root, env), 0);
  } finally { rmSync(root, scratchRemovalOptions); }
});

test("the npm changelog check accepts gated mirrors and rejects edits to published notes", async (t) => {
  const { root, env } = tracker();
  t.after(() => rmSync(root, scratchRemovalOptions));
  releaseTags(root, env);
  const version = "2026.10.24";
  const shipped = "Task shipped before the release tag";
  const historicalId = "sample-github-db3225403a4b-128";
  const historicalTitle = "Docstring and duplication gates silently skip .tsx sources (walker filters .ts; jscpd runs --format typescript only)";
  const recordedCompletion = "2026-10-24T09:00:00Z";
  const manifest = join(root, "package.json");
  const checkScript = scripts["changelog:check"]!
    .replace("scripts/pm-changelog.ts", quoteFixtureArgument(resolve("scripts/pm-changelog.ts")))
    .replace("./node_modules/.bin/pm", quoteFixtureArgument(pm));
  writeFileSync(manifest, JSON.stringify({ name: "sample-changelog", version, scripts: { "changelog:check": checkScript } }));
  execFileSync(process.execPath, [pm, "create", "task", shipped, "--status", "closed",
    "--close-reason", "Fixture complete", "--completed-at", recordedCompletion], { cwd: root, env });
  execFileSync(process.execPath, [pm, "create", "issue", historicalTitle, "--id", historicalId, "--status", "closed",
    "--close-reason", "Fixture complete", "--completed-at", recordedCompletion,
    "--tags", "gh:unbraind/pm-ops#128", "--author", "pm-github"], { cwd: root, env });
  assert.equal(runChangelog(args("changelog:full"), root, env), 0);
  const changelog = join(root, "CHANGELOG.md");
  const published = readFileSync(changelog, "utf8");
  const releaseNotes = committedReleaseNotes(published, version);
  assert.match(releaseNotes, new RegExp(shipped));
  assert.ok(releaseNotes.includes(historicalId));
  const tagDate = "2026-10-24T12:00:00Z";
  commitAndTag(root, env, `v${version}`, tagDate, true);

  const npmEnv = { ...env, PATH: resolve("node_modules/.bin") + delimiter + env.PATH,
    NPM_CONFIG_USERCONFIG: devNull, npm_config_script_shell: fixtureScriptShell() };
  const check = () => spawnSync(process.execPath, npmRunArgs("changelog:check", "--silent"), { cwd: root, env: npmEnv, encoding: "utf8" });
  const clean = check();
  assert.equal(clean.status, 0, clean.stderr);
  // Public issue snapshot from pm-ops#329. Its closure is after the fixture's tag.
  const source: GhIssue = {
    number: 329,
    title: "Gated issue sync has failed for 30 days: the tracker's workflow policy refuses every import (repro_steps, expected_result, resolution)",
    state: "closed",
    state_reason: "completed",
    created_at: "2026-11-26T10:27:06Z",
    updated_at: "2026-11-26T21:19:20Z",
    closed_at: "2026-11-26T21:19:20Z",
    html_url: "https://github.com/unbraind/pm-ops/issues/329",
    assignee: null,
    milestone: null,
    body: null,
    labels: [],
  };
  // The recorded GitHub closure predates the locally attributed release.
  const historical: GhIssue = {
    ...source,
    number: 128,
    title: historicalTitle,
    created_at: "2026-09-27T10:37:24Z",
    updated_at: "2026-10-04T18:14:50Z",
    closed_at: "2026-10-04T18:14:50Z",
    html_url: "https://github.com/unbraind/pm-ops/issues/128",
  };
  const github = { resolveToken: () => undefined, fetchIssues: async () => [source, historical],
    fetchIssueTimeline: async () => [], fetchIssueComments: async () => [] };
  const flags = { state: "all", atomic: true, gate: true, "with-comments": true };
  const preview = await runImport("unbraind/pm-ops", env.PM_PATH!, parseImportOptions({ ...flags, "dry-run": true }), github);
  assert.ok("source_snapshot" in preview && preview.source_snapshot);
  const applied = await runImport("unbraind/pm-ops", env.PM_PATH!, parseImportOptions({ ...flags, "expect-source": preview.source_snapshot }), github);
  assert.ok("imported" in applied && "updated" in applied);
  assert.deepEqual({ imported: applied.imported, updated: applied.updated }, { imported: 1, updated: 1 });

  const rendered = execFileSync(process.execPath, [resolve("scripts/pm-changelog.ts"), ...args("changelog:full"), "--stdout"],
    { cwd: root, env, encoding: "utf8" });
  assert.match(committedReleaseNotes(rendered, "Unreleased"), /sample-github-db3225403a4b-329/);
  assert.equal(committedReleaseNotes(rendered, version), releaseNotes);
  const checked = check();
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(readFileSync(changelog, "utf8"), published);

  const edited = published.replace(shipped, "Edited after publication");
  writeFileSync(changelog, edited);
  const rejected = check();
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.match(rejected.stderr, /Changelog is out of date/);
  assert.equal(readFileSync(changelog, "utf8"), edited);

  writeFileSync(changelog, published);
  assert.equal(runChangelog(args("changelog:full"), root, env), 0);
  const regenerated = readFileSync(changelog, "utf8");
  assert.equal(committedReleaseNotes(regenerated, version), releaseNotes);
  assert.match(committedReleaseNotes(regenerated, "Unreleased"), /sample-github-db3225403a4b-329/);
  const regeneratedCheck = check();
  assert.equal(regeneratedCheck.status, 0, regeneratedCheck.stderr);
});

test("release workflow uses the same npm policy for generation, drift checking and notes", () => {
  const workflow = readFileSync(resolve(".github/workflows/daily-release.yml"), "utf8");
  const step = workflow.slice(workflow.indexOf("- name: Generate changelog"), workflow.indexOf("- name: Run release checks"));
  assert.match(step, /verify_lifecycle\s+npm run "\$CHANGELOG_SCRIPT"$/m);
  assert.match(step, /verify_lifecycle\s+npm run "\$CHANGELOG_CHECK_SCRIPT" -- --check-pending$/m);
  assert.match(step, /verify_lifecycle\s+npm run --silent "\$NOTES_SCRIPT" > [^\n]+\n\s+verify_lifecycle/);
});

test("publication refuses stale prepared notes that ordinary issue sync accepts", async t => {
  const version = "2026.10.24";
  const shipped = "Current prepared release note";
  const { root, env } = tracker("publication-pending-");
  t.after(() => rmSync(root, scratchRemovalOptions));
  releaseTags(root, env);
  const cli = createRequire(import.meta.url).resolve("pm-changelog/cli");
  /** Run the configured hook arguments with the pinned CLI in the fixture. */
  const nativeScript = (hook: string) => [process.execPath, cli, ...args(hook)]
    .map(argument => quoteFixtureArgument(argument.split(sep).join("/"))).join(" ");
  const direct = nativeScript("changelog:check");
  const manifest = join(root, "package.json");
  const changelog = join(root, "CHANGELOG.md");
  const generation = changelogStepScript();
  const workflowCheck = generation.match(/^\s*(npm run "\$CHANGELOG_CHECK_SCRIPT"[^\n]*)$/m)?.[1];
  assert.ok(workflowCheck, "the workflow must run the selected verification hook");
  const options = { cwd: root, env: releaseStepEnv(root, env), encoding: "utf8" } as const;
  /** Keep lifecycle output separate from the native check report. */
  const npm = (hook: string, ...argv: string[]) => spawnSync(process.execPath, [...npmRunArgs(hook, "--silent"), ...argv], options);
  /** Exercise the real prepublish chain with only the ordinary check as its preceding gate. */
  const writeScripts = (check: string) => writeFileSync(manifest, JSON.stringify({ name: "sample-changelog", version, scripts: {
    "changelog:full": nativeScript("changelog:full"), "changelog:check": check,
    "release:check": "npm run changelog:check", prepublishOnly: scripts.prepublishOnly,
  } }));
  writeScripts(direct);
  execFileSync(process.execPath, [pm, "create", "task", shipped, "--status", "closed",
    "--close-reason", "Fixture complete", "--completed-at", "2026-10-24T09:00:00Z"], { cwd: root, env });
  const generated = npm("changelog:full");
  assert.equal(generated.status, 0, generated.stderr);
  const fresh = readFileSync(changelog, "utf8");
  assert.ok(committedReleaseNotes(fresh, version).includes(shipped));
  const stale = fresh.replace(shipped, "Stale prepared release note");
  writeFileSync(changelog, stale);

  const sync = npm("changelog:check", "--", "--json");
  assert.equal(sync.status, 0, sync.stderr);
  assert.equal(JSON.parse(sync.stdout).classification, "pending_only");
  assert.equal(readFileSync(changelog, "utf8"), stale);

  /** Execute the selected check command from the Daily Release step. */
  const workflow = () => runBashFixture(workflowCheck, options);
  const cases = [
    { name: "Daily Release checks the direct hook", check: direct, run: workflow },
    { name: "Daily Release checks the delegating hook", check: "npm run changelog:full -- --check", run: workflow },
    { name: "npm prepublishOnly requires current pending notes", check: direct, run: () => npm("prepublishOnly") },
  ];
  if (spawnSync("bun", ["--version"], options).status === 0) {
    cases.push({ name: "Bun prepublishOnly requires current pending notes", check: direct,
      run: () => spawnSync("bun", ["run", "prepublishOnly"], options) });
  }
  for (const { name, check, run } of cases) {
    await t.test(name, () => {
      writeScripts(check);
      writeFileSync(changelog, stale);
      const rejected = run();
      assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr);
      assert.match(rejected.stderr, /Changelog is out of date/);
      assert.equal(readFileSync(changelog, "utf8"), stale);
      writeFileSync(changelog, fresh);
      const accepted = run();
      assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
      assert.equal(readFileSync(changelog, "utf8"), fresh);
    });
  }
});

test("dependency-only release windows support forwarded generators and custom notes hooks", () => {
  const { root, env } = tracker();
  try {
    releaseTags(root, env);
    const last = tags.at(-1)!;
    const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, env, encoding: "utf8" }).trim();
    writeFileSync(join(root, "dependency-lock.txt"), "Updated dependency integrity\n");
    execFileSync("git", ["add", "dependency-lock.txt"], { cwd: root, env });
    execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "build(deps): update dependency"], { cwd: root, env });
    const mainSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, env, encoding: "utf8" }).trim();
    const hasChanges = execFileSync("git", ["diff", "--name-only", last, "HEAD"], { cwd: root, env, encoding: "utf8" }).trim() !== "";
    const facts = { today: "2026.10.23", expectedCommitTimestamp: "2026-10-23T12:00:00Z", mainSha, lastRelease: { tag: last, sha: baseSha }, existingPrs: [], hasChanges, releaseTags: tags };
    assert.equal(decideDailyRelease(facts).should_release, true);
    assert.equal(decideDailyRelease({ ...facts, hasChanges: false }).should_release, false);
    assert.equal(decideDailyRelease({ ...facts, publishedToday: true }).should_release, false);
    const commands = {
      "changelog:full": "npm --if-present run before-changelog && npm run changes",
      "changelog:check": "npm run --silent changes -- --check",
      "release:notes": "npm --loglevel=silent run-script changes -- --stdout",
      "release:check": "npm run changelog:check",
      changes: releaseCommands()["changelog:full"]!,
    };
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "sample-changelog", version: "2026.10.23", scripts: commands }));
    const script = changelogStepScript();
    const releaseEnv = releaseStepEnv(root, env);
    const result = runBashFixture(script, { cwd: root, env: releaseEnv, encoding: "utf8" });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    for (const file of ["CHANGELOG.md", "RELEASE_NOTES.md"]) assert.match(committedReleaseNotes(readFileSync(join(root, file), "utf8"), "2026.10.23"), /^No (?:tracked )?changes\.\n$/);
    execFileSync(process.execPath, npmRunArgs("release:check"), { cwd: root, env: releaseEnv });
    const prepared = readFileSync(join(root, "package.json"), "utf8");
    assert.deepEqual(JSON.parse(prepared).scripts, { ...commands, changes: commands.changes + " --include-empty" });
    const invalidDate = runBashFixture(script, { cwd: root, env: { ...releaseEnv, RELEASE_HEADING_DATE: "tomorrow" }, encoding: "utf8" });
    assert.notEqual(invalidDate.status, 0);
    assert.match(invalidDate.stderr, /Release heading date must be YYYY-MM-DD/);
    assert.equal(readFileSync(join(root, "package.json"), "utf8"), prepared);
    assert.equal(runBashFixture(script, { cwd: root, env: releaseEnv, encoding: "utf8" }).status, 0);
    assert.equal(readFileSync(join(root, "package.json"), "utf8"), prepared, "preparation is idempotent");
    mkdirSync(join(root, "tools"));
    writeFileSync(join(root, "tools", "notes.mjs"),
      'if (process.argv.includes("--include-empty")) console.log("Dependency update.");\n');
    const custom = { ...commands, "release:notes": "node tools/notes.mjs" };
    const manifest = join(root, "package.json");
    writeFileSync(manifest, JSON.stringify({ name: "sample-changelog", version: "2026.10.23", scripts: custom }));
    const customResult = runBashFixture(script, { cwd: root, env: releaseEnv, encoding: "utf8" });
    assert.equal(customResult.status, 0, customResult.stdout + customResult.stderr);
    assert.equal(readFileSync(join(root, "RELEASE_NOTES.md"), "utf8"), "Dependency update.\n");
    const customPrepared = readFileSync(manifest, "utf8");
    assert.deepEqual(JSON.parse(customPrepared).scripts, {
      ...custom,
      "release:notes": custom["release:notes"] + " --include-empty",
      changes: commands.changes + " --include-empty",
    });
    assert.equal(runBashFixture(script, { cwd: root, env: releaseEnv, encoding: "utf8" }).status, 0);
    assert.equal(readFileSync(manifest, "utf8"), customPrepared, "the custom hook keeps one saved flag");
    for (const value of [undefined, "", " ", 42]) {
      const invalid = JSON.parse(prepared) as { scripts: Record<string, unknown> };
      invalid.scripts["release:notes"] = value;
      writeFileSync(join(root, "package.json"), JSON.stringify(invalid));
      const before = readFileSync(join(root, "package.json"), "utf8");
      const refused = runBashFixture(script, { cwd: root, env: releaseEnv, encoding: "utf8" });
      assert.notEqual(refused.status, 0);
      assert.match(refused.stderr, /Missing changelog hook: release:notes/);
      assert.equal(readFileSync(join(root, "package.json"), "utf8"), before, "invalid hooks fail before the policy is written");
    }
    writeFileSync(join(root, "package.json"), prepared);
    commitAndTag(root, env, "v2026.10.23", "2026-10-23T14:00:00Z");
    execFileSync(process.execPath, npmRunArgs("release:check"), { cwd: root, env: releaseEnv });
  } finally { rmSync(root, scratchRemovalOptions); }
});

test("package changelog entry points retain published dependency updates", () => {
  const entryPoints = ["changelog", "changelog:full", "changelog:check", "release:notes"];
  for (const name of entryPoints) {
    const command = scripts[name] ?? "";
    const delegated = /^npm run (\S+)/u.exec(command)?.[1];
    const optedIn = command.split(/\s+/u).includes("--dependency-updates")
      || (delegated !== undefined && (scripts[delegated]?.split(/\s+/u).includes("--dependency-updates") ?? false));
    assert.equal(optedIn, true, name);
  }
  for (const [name, command] of Object.entries(scripts)) {
    if (!/(?:^|[\s;|&])(?:pm-changelog|node\s+scripts\/pm-changelog\.ts)(?:\s|$)/u.test(command)) continue;
    assert.equal(command.split(/\s+/u).includes("--dependency-updates"), true, name);
  }
});

test("custom notes keep the saved option before shell terminators and comments", t => {
  const root = mkdtempSync(join(temporaryRoot, "custom-notes-shell-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const manifest = join(root, "package.json");
  const env = releaseStepEnv(root, process.env);
  const pathKey = process.platform === "win32" ? "Path" : "PATH";
  if (process.platform === "win32") {
    const inheritedKey = Object.keys(env).find(key => key.toLowerCase() === "path") ?? "PATH";
    const searchPath = env[inheritedKey];
    delete env[inheritedKey];
    env[pathKey] = searchPath;
  }
  const blocked = join(root, "no-launcher");
  mkdirSync(blocked);
  writeFileSync(join(blocked, "npm"), "#!/bin/sh\nexit 97\n", { mode: 0o755 });
  writeFileSync(join(blocked, "npm.cmd"), "@exit /b 97\r\n");
  const launchEnv = { ...env, [pathKey]: [blocked, env[pathKey]].join(delimiter) };
  const prepare = [resolve("scripts/prepare-release-changelog.ts")];
  writeFileSync(join(root, "notes.mjs"), 'console.log(JSON.stringify(process.argv.slice(2)));\n');
  for (const suffix of [";", "\n", "; # notes end\n"]) {
    const hooks = {
      "changelog:full": "# No changelog generation needed.",
      "changelog:check": "# No changelog check needed.",
      "release:notes": "node notes.mjs" + suffix,
    };
    writeFileSync(manifest, JSON.stringify({ scripts: hooks }));
    execFileSync(process.execPath, prepare, { cwd: root, env });
    const prepared = readFileSync(manifest, "utf8");
    assert.deepEqual(JSON.parse(prepared).scripts, { ...hooks, "release:notes": "node notes.mjs --include-empty" + suffix });
    for (const npmEnv of [env, launchEnv]) {
      assert.equal(execFileSync(process.execPath, npmRunArgs("release:notes", "--silent"), { cwd: root, env: npmEnv, encoding: "utf8" }), '["--include-empty"]\n');
    }
    execFileSync(process.execPath, prepare, { cwd: root, env });
    assert.equal(readFileSync(manifest, "utf8"), prepared);
  }
});

test("custom notes receive the saved argument through npm independently of pre/post generators", t => {
  const root = mkdtempSync(join(temporaryRoot, "custom-notes-argv-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const manifest = join(root, "package.json");
  const inherited = { ...process.env, npm_config_ignore_scripts: "false", NPM_CONFIG_IGNORE_SCRIPTS: "true" };
  const env = { ...isolatedNpmReleaseEnv(root, inherited), npm_config_ignore_scripts: "false" };
  assert.deepEqual(Object.keys(env).filter(key => /^npm_config_ignore[-_]scripts$/i.test(key)), ["npm_config_ignore_scripts"]);
  const prepare = [resolve("scripts/prepare-release-changelog.ts")];
  writeFileSync(join(root, "notes.mjs"), 'console.log(JSON.stringify(process.argv.slice(2)));');
  writeFileSync(join(root, "pm-changelog.ts"), 'const args = process.argv.slice(2); require("node:fs").writeFileSync(args[args.indexOf("--output") + 1], JSON.stringify(args));');
  const preview = "node pm-changelog.ts --version=2026.11.17 --date-from-version --output preview.md";
  for (const [main, expected, argv] of [
    [preview + "; node notes.mjs", preview + " --include-empty; node notes.mjs --include-empty", ["--include-empty"]],
    [preview.replace("preview.md", "CHANGELOG.md") + "; node notes.mjs",
      preview.replace("preview.md", "CHANGELOG.md") + " --include-empty; node notes.mjs --include-empty", ["--include-empty"]],
    ["npm run mixed", "npm run mixed -- --include-empty", ["--include-empty"]],
    ["node notes.mjs", "node notes.mjs --include-empty", ["--include-empty"]],
    ["npm run render", "npm run render -- --include-empty", ["--include-empty"]],
    ["npm run relay", "npm run relay -- -- --include-empty", ["--include-empty"]],
    ["npm run relay -- --include-empty", "npm run relay -- -- --include-empty", ["--include-empty"]],
    ["npm run ready", "npm run ready -- --include-empty", ["--include-empty"]],
    ["npm run render -- --title Notes", "npm run render -- --title Notes --include-empty", ["--title", "Notes", "--include-empty"]],
    ["npm run render --include-empty", "npm run render -- --include-empty", ["--include-empty"]],
    ["npm run render --include-empty -- --title Notes", "npm run render -- --title Notes --include-empty", ["--title", "Notes", "--include-empty"]],
    ['npm run render "--include-empty" -- --include-empty', "npm run render -- --include-empty", ["--include-empty"]],
    ["npm run relay --include-empty -- --include-empty", "npm run relay -- -- --include-empty", ["--include-empty"]],
  ] as const) {
    const lifecycleHook = main.startsWith("npm") ? "prerender" : "prerelease:notes";
    const embedded = main.startsWith("node pm-changelog.ts") || main === "npm run mixed";
    const previewFile = join(root, main.includes("--output CHANGELOG.md") ? "CHANGELOG.md" : "preview.md");
    const scripts = { "changelog:full": "# skip", "changelog:check": "# skip", ...(embedded ? {} : { [lifecycleHook]: preview }),
      "release:notes": main, mixed: preview + "; node notes.mjs", relay: "npm run render", ready: "npm run render --", render: "node notes.mjs" };
    writeFileSync(manifest, JSON.stringify({ scripts }));
    execFileSync(process.execPath, prepare, { cwd: root, env });
    const prepared = readFileSync(manifest, "utf8");
    assert.equal(JSON.parse(prepared).scripts["release:notes"], expected);
    rmSync(previewFile, { force: true });
    const output = execFileSync(process.execPath, npmRunArgs("release:notes", "--silent"), { cwd: root, env, encoding: "utf8" });
    assert.deepEqual(JSON.parse(output.trim().split("\n").at(-1)!), argv);
    assert.ok(JSON.parse(readFileSync(previewFile, "utf8")).includes("--include-empty"));
    if (main === "node notes.mjs") {
      rmSync(join(root, "preview.md"));
      execFileSync(process.execPath, npmRunArgs("release:notes", "--silent", "--ignore-scripts"), { cwd: root, env });
      assert.equal(existsSync(join(root, "preview.md")), false);
    }
    execFileSync(process.execPath, prepare, { cwd: root, env });
    assert.equal(readFileSync(manifest, "utf8"), prepared);
  }
});

test("preparation keeps a status-only changelog check and routes the flag to a renderer", t => {
  const root = mkdtempSync(join(temporaryRoot, "status-only-changelog-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const env = isolatedNpmReleaseEnv(root, process.env);
  const prepare = [resolve("scripts/prepare-release-changelog.ts")];
  const status = "git diff --check -- CHANGELOG.md";
  const generator = "node pm-changelog.ts --release-version-from-package --date-from-version";
  const manifest = join(root, "package.json");
  execFileSync("git", ["init", "-q"], { cwd: root, env });
  for (const file of ["pm-changelog.ts", "check.cjs"]) {
    writeFileSync(join(root, file), 'if (!process.argv.includes("--include-empty")) process.exitCode = 1;');
  }
  for (const [check, expected] of [
    [status, status], ["npm run status", "npm run status"],
    [generator + " && " + status, generator + " --include-empty && " + status],
    ["node check.cjs && " + status, "node check.cjs --include-empty && " + status],
  ]) {
    const scripts = { "changelog:full": generator, "changelog:check": check, "release:notes": generator, status };
    writeFileSync(manifest, JSON.stringify({ name: "fixture", version: "2026.11.17", scripts }));
    execFileSync(process.execPath, prepare, { cwd: root, env, stdio: "pipe" });
    const prepared = JSON.parse(readFileSync(manifest, "utf8")).scripts;
    assert.equal(prepared["changelog:check"], expected);
    assert.equal(prepared.status, status);
    assert.match(prepared["changelog:full"], /--include-empty/);
    execFileSync(process.execPath, npmRunArgs("changelog:check", "--silent"), { cwd: root, env });
  }
});

test("a notes generator pipes its output through filters without forwarding generator options to them", t => {
  const root = mkdtempSync(join(temporaryRoot, "notes-pipeline-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const env = releaseStepEnv(root, process.env);
  const generator = "node pm-changelog.ts --release-version-from-package --date-from-version --stdout";
  const pipeline = generator + " | head -n 1";
  writeFileSync(join(root, "pm-changelog.ts"), 'console.log(JSON.stringify(process.argv.slice(2)));');
  for (const main of [pipeline, "npm run writer"]) {
    const scripts = { "release:notes": main, "changelog:full": "# skip", "changelog:check": "# skip", writer: pipeline };
    const manifest = join(root, "package.json");
    writeFileSync(manifest, JSON.stringify({ scripts }));
    execFileSync(process.execPath, [resolve("scripts/prepare-release-changelog.ts")], { cwd: root, env });
    const prepared = JSON.parse(readFileSync(manifest, "utf8")).scripts;
    const changed = pipeline.replace(generator, generator + " --include-empty");
    assert.equal(prepared["release:notes"], main === pipeline ? changed : main);
    const result = spawnSync(process.execPath, npmRunArgs("release:notes", "--silent"), { cwd: root, encoding: "utf8", env: { ...env, npm_config_loglevel: "silent" } });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), [...generator.split(" ").slice(2), "--include-empty"]);
  }
});

test("prepare commits the heading its tag produces, for same-day and resumed releases", () => {
  const script = changelogStepScript();
  // The fixture starts from this repository's standing scripts, exactly as a
  // release candidate on main does: the workflow step rewrites the date
  // policy in place, and the release PR's own CI runs the rewritten scripts
  // while the candidate is untagged, then main runs them again once tagged.
  for (const [version, headingDate, tagDay] of [
    ["2026.10.23", "", "2026-10-23T14:00:00Z"],
    ["2026.10.23", "2026-10-24", "2026-10-26T23:30:00Z"],
  ] as const) {
    const { root, env } = tracker();
    try {
      const checkout = join(root, "generator's checkout");
      const bin = join(root, "node bin");
      const node = join(bin, "node.exe");
      symlinkSync(resolve("."), checkout, "junction");
      mkdirSync(bin);
      copyFileSync(process.execPath, node);
      assert.equal(lstatSync(node).isFile(), true);
      const commands = releaseCommands(join(checkout, "scripts", "pm-changelog.ts"), node);
      releaseTags(root, env);
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "sample-changelog", version, scripts: commands }));
      const releaseEnv = releaseStepEnv(root, env, headingDate);
      const result = runBashFixture(script, { cwd: root, env: releaseEnv, encoding: "utf8" });
      assert.equal(result.status, 0, `${version} ${headingDate}: ` + result.stdout + result.stderr);
      const prepared = readFileSync(join(root, "CHANGELOG.md"), "utf8");
      assert.match(prepared, new RegExp(`^## ${version} - ${headingDate || "2026-10-23"}$`, "m"));
      const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
      for (const name of ["changelog:full", "changelog:check", "release:notes"]) {
        assert.equal(pkg.scripts[name]!.includes("--date-fallback"), Boolean(headingDate), `${name} keeps the ${headingDate ? "pinned" : "standing"} date policy`);
        assert.ok(!pkg.scripts[name]!.includes("--date-from-version") || !headingDate, `${name} must not carry both date policies`);
      }
      if (headingDate) {
        // Retry the same untagged version after a day rolls over.
        const nextDay = tagDay.slice(0, 10);
        const quotedHooks = Object.fromEntries(Object.entries(pkg.scripts).map(([name, command]) => [
          name, command.replace("--date-fallback " + headingDate, name === "changelog:check"
            ? `'--date-fallback'="${headingDate}"` : `"--date-fallback" '${headingDate}'`),
        ]));
        writeFileSync(join(root, "package.json"), JSON.stringify({ ...pkg, version, scripts: quotedHooks }));
        const refreshed = runBashFixture(script, { cwd: root, env: { ...releaseEnv, RELEASE_HEADING_DATE: nextDay }, encoding: "utf8" });
        assert.equal(refreshed.status, 0, refreshed.stdout + refreshed.stderr);
        assert.match(committedReleaseNotes(readFileSync(join(root, "CHANGELOG.md"), "utf8"), version), /^No changes/);
        const heading = readFileSync(join(root, "CHANGELOG.md"), "utf8").split("\n").find(line => line.startsWith(`## ${version} -`));
        assert.equal(heading, `## ${version} - ${nextDay}`, "use the committer day across Vienna midnight");
      }
      // The release PR's gate runs while the candidate is untagged.
      execFileSync(process.execPath, npmRunArgs("release:check"), { cwd: root, env: releaseEnv });
      commitAndTag(root, env, `v${version}`, tagDay);
      const changelog = join(root, "CHANGELOG.md");
      const committed = execFileSync("git", ["show", "v" + version + ":CHANGELOG.md"], { cwd: root, env });
      // Main after tagging: the gate passes with no follow-up regeneration.
      execFileSync(process.execPath, npmRunArgs("release:check"), { cwd: root, env: releaseEnv });
      assert.deepEqual(readFileSync(changelog), committed, "the post-tag gate preserves the tagged changelog bytes");
      const timestamp = execFileSync("git", ["show", "-s", "--format=%cI", `v${version}`], { cwd: root, env, encoding: "utf8" });
      assert.ok(committed.toString("utf8").split("\n").includes(`## ${version} - ${timestamp.slice(0, 10)}`));
      execFileSync(process.execPath, npmRunArgs("changelog:full"), { cwd: root, env: releaseEnv });
      assert.deepEqual(readFileSync(changelog), committed, `${version} ${headingDate}: post-tag regeneration must equal the prepared bytes`);
      if (headingDate) {
        // The old fallback differs from the tag date. The tag must take precedence.
        const manifest = join(root, "package.json");
        const taggedManifest = readFileSync(manifest, "utf8");
        const taggedPackage = JSON.parse(taggedManifest);
        taggedPackage.scripts["changelog:full"] = taggedPackage.scripts["changelog:full"].replace(
          tagDay.slice(0, 10), headingDate,
        );
        assert.ok(taggedPackage.scripts["changelog:full"].includes("--date-fallback"));
        assert.ok(taggedPackage.scripts["changelog:full"].includes(headingDate));
        writeFileSync(manifest, JSON.stringify(taggedPackage));
        execFileSync(process.execPath, npmRunArgs("changelog:full"), { cwd: root, env: releaseEnv });
        assert.deepEqual(readFileSync(changelog), committed, "the tag date takes precedence over the older fallback");
        writeFileSync(manifest, taggedManifest);
        // A later same-day release restores the standing policy.
        const nextVersion = "2026.10.27";
        assert.equal(execFileSync("git", ["tag", "--list", "v" + nextVersion], { cwd: root, env, encoding: "utf8" }), "");
        writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), version: nextVersion }));
        const restored = runBashFixture(script, { cwd: root, env: { ...releaseEnv, RELEASE_HEADING_DATE: "" }, encoding: "utf8" });
        assert.equal(restored.status, 0, restored.stdout + restored.stderr);
        assert.ok(readFileSync(join(root, "CHANGELOG.md"), "utf8").split("\n").includes("## " + nextVersion + " - 2026-10-27"));
        const restoredScripts: Record<string, string> = JSON.parse(readFileSync(manifest, "utf8")).scripts;
        for (const name of ["changelog:full", "changelog:check", "release:notes"]) {
          assert.ok(restoredScripts[name]!.includes("--date-from-version"), `${name} must be restored to the standing policy`);
          assert.ok(!restoredScripts[name]!.includes("--date-fallback"), `${name} must not keep a stale pin`);
        }
      }
    } finally { rmSync(root, scratchRemovalOptions); }
  }
});

test("a resumed release passes preparation, continuation and post-tag checks across the Vienna midnight boundary", () => {
  const { root, env } = tracker();
  try {
    releaseTags(root, env);
    const preparation = "2026-10-24T23:30:00Z";
    const merge = "2026-10-24T23:40:00Z";
    const timezone = "Europe/Vienna";
    const releaseCalendar = new Intl.DateTimeFormat("sv-SE", { timeZone: timezone, dateStyle: "short" });
    const today = releaseCalendar.format(new Date(preparation)).replaceAll("-", ".");
    assert.equal(today, "2026.10.25");
    assert.equal(releaseCalendar.format(new Date(merge)), "2026-10-25");
    const plan = decideDailyRelease({
      today, expectedCommitTimestamp: preparation, mainSha: "main", lastRelease: null,
      existingPrs: [], hasChanges: true, releaseTags: tags, currentPackageVersion: "2026.10.23",
    });
    assert.equal(plan.heading_date, "2026-10-24");
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "sample-changelog", version: plan.npm_version, scripts: {
      ...releaseCommands(), "prerelease:notes": "pm-changelog --release-version-from-package --date-fallback 2026-10-23",
    } }));
    const releaseEnv: NodeJS.ProcessEnv = { ...isolatedNpmReleaseEnv(root, env, plan.heading_date), NPM_PROJECT_PATH: root, RELEASE_TIMEZONE: timezone };
    if (process.platform !== "win32") {
      const selectedNpm = npmCli();
      const [active, shadow] = ["active-npm", "shadow-npm"].map(dir => join(root, dir));
      for (const dir of [active, shadow]) mkdirSync(dir);
      symlinkSync(selectedNpm, join(active, "npm"));
      writeFileSync(join(shadow, "npm"), "#!/bin/sh\nexit 91\n", { mode: 0o755 });
      releaseEnv.PATH = [active, shadow, env.PATH].join(delimiter);
    }
    const prepared = runBashFixture(changelogStepScript(), { cwd: root, env: releaseEnv, encoding: "utf8" });
    assert.equal(prepared.status, 0, prepared.stdout + prepared.stderr);
    assert.match(readFileSync(join(root, "CHANGELOG.md"), "utf8"), /^## 2026\.10\.23 - 2026-10-24$/m);
    commitPreparedRelease(root, env, merge);
    const receipt = readFileSync(releaseEnv.GITHUB_OUTPUT!, "utf8").trim().split("\n");
    assert.deepEqual(receipt.slice(0, 2), ["npm_lifecycle=false", "npm_lifecycle_configured=unknown"]);
    assert.match(receipt[2], /^npm_lifecycle_evidence=[a-f0-9]{64}$/);
    const live: NodeJS.ProcessEnv = { ...releaseEnv, npm_config_ignore_scripts: "false" };
    delete live.PREPARED_NPM_LIFECYCLE;
    const verify = [releaseEnv.CONTINUATION_SCRIPT!, "heading-date"];
    execFileSync(process.execPath, verify, { cwd: root, env: {
      ...live, PREPARED_NPM_LIFECYCLE: receipt[0].split("=")[1], PREPARED_NPM_LIFECYCLE_CONFIGURED: receipt[1].split("=")[1],
    } });
    const refused = spawnSync(process.execPath, verify, { cwd: root, env: live, encoding: "utf8" });
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /2026-10-23 differs from verified merge commit day 2026-10-24/);
    execFileSync("git", ["tag", "--no-sign", plan.tag], { cwd: root, env });
    execFileSync(process.execPath, npmRunArgs("changelog:check"), { cwd: root, env: releaseEnv });
  } finally { rmSync(root, scratchRemovalOptions); }
});

test("preparation and continuation audit the generator reached through Bun and pnpm forwards", () => {
  const root = mkdtempSync(join(temporaryRoot, "bun-hook-forward-"));
  try {
    const day = "2026-10-24";
    const filename = join(root, "package.json");
    const hooks = {
      "changelog:full": "env bun run changes",
      "changelog:check": "bun --if-present run missing && bun run --silent --if-present check",
      "release:notes": "pnpm run --if-present absent && pnpm run --if-present notes",
      changes: "pm-changelog --date-from-version",
      check: "pm-changelog --date-from-version --check",
      notes: "pm-changelog --date-from-version --stdout",
    };
    const env = { ...releaseStepEnv(root, process.env, day), NPM_PROJECT_PATH: root };
    writeFileSync(filename, JSON.stringify({ version: "2026.10.23", scripts: hooks }));
    execFileSync(process.execPath, [resolve("scripts/prepare-release-changelog.ts")], { cwd: root, env });
    const prepared = JSON.parse(readFileSync(filename, "utf8")) as { version: string; scripts: Record<string, string> };
    assert.deepEqual(prepared.scripts, {
      ...hooks,
      changes: "pm-changelog --date-fallback 2026-10-24 --include-empty",
      check: "pm-changelog --date-fallback 2026-10-24 --check --include-empty",
      notes: "pm-changelog --date-fallback 2026-10-24 --stdout --include-empty",
    });
    execFileSync("git", ["init", "-q"], { cwd: root, env });
    writeFileSync(join(root, "CHANGELOG.md"), "");
    commitAndTag(root, env, "v2026.10.23", day + "T12:00:00Z");
    const verify = [resolve("scripts/release-continuation.ts"), "heading-date"];
    execFileSync(process.execPath, verify, { cwd: root, env });
    for (const script of ["changes", "check", "notes"] as const) {
      writeFileSync(filename, JSON.stringify({
        ...prepared,
        scripts: { ...prepared.scripts, [script]: prepared.scripts[script]!.replace(day, "2026-10-23") },
      }));
      const result = spawnSync(process.execPath, verify, { cwd: root, env, encoding: "utf8" });
      assert.notEqual(result.status, 0, script);
      assert.match(result.stderr, /2026-10-23 differs from verified merge commit day 2026-10-24/);
    }
  } finally { rmSync(root, scratchRemovalOptions); }
});

test("Bun execution switches preserve direct generator detection and package script resolution", () => {
  const hooks = {
    "changelog:full": "bun run --silent pm-changelog --date-from-version",
    "changelog:check": "bun run --bun ./scripts/pm-changelog.ts --date-from-version --check",
    "release:notes": "bun --silent run -b --if-present changes",
    changes: "pm-changelog --date-from-version --stdout",
  };
  const resolved = resolveChangelogHooks(hooks, ["changelog:full", "changelog:check", "release:notes"]);
  assert.deepEqual(Object.fromEntries(resolved), hooks);
  const day = "2026-10-24";
  for (const name of ["changelog:full", "changelog:check", "changes"] as const) {
    const pinned = rewriteReleaseHeadingDate(resolved.get(name)!, day);
    assert.equal(pinned, hooks[name].replace("--date-from-version", "--date-fallback " + day));
    assert.throws(() => assertReleaseHeadingDate([pinned], "2026-10-23"), /2026-10-24 differs.*2026-10-23/);
  }
  assert.throws(() => resolveChangelogHooks({ hook: 'bun run --silent "$TARGET"' }, ["hook"]), /expected a literal/);
  assert.throws(() => resolveChangelogHooks({ hook: "bun run --cwd elsewhere changes", changes: hooks.changes }, ["hook"]), /context change --cwd.*Use a direct/);
});

test("prepare pins forwarded options and continuation refuses their stale merge day", () => {
  const root = mkdtempSync(join(temporaryRoot, "forwarded-heading-"));
  try {
    const day = "2026-11-17";
    const filename = join(root, "package.json");
    const env = { ...releaseStepEnv(root, process.env, day), NPM_PROJECT_PATH: root };
    const scripts = {
      "changelog:full": 'npm run preflight && npm run changes -- "--date-from-version"',
      "changelog:check": "bun run changes -- --date-from-version --check",
      "release:notes": "pnpm run notes -- --date-from-version",
      preflight: "# No preparation needed in this package.",
      notes: "npm run changes -- --stdout",
      changes: "echo ready && pm-changelog --release-version-from-package",
    };
    const write = (scripts: Record<string, string>) =>
      writeFileSync(filename, JSON.stringify({ version: "2026.11.16", scripts }));
    write(scripts);
    execFileSync(process.execPath, [resolve("scripts/prepare-release-changelog.ts")], { cwd: root, env });
    const prepared = JSON.parse(readFileSync(filename, "utf8")).scripts as Record<string, string>;
    assert.deepEqual(prepared, {
      ...scripts,
      "changelog:full": `npm run preflight && npm run changes -- --date-fallback ${day}`,
      "changelog:check": `bun run changes -- --date-fallback ${day} --check`,
      "release:notes": `pnpm run notes --date-fallback ${day}`,
      changes: scripts.changes + " --include-empty",
    });
    execFileSync("git", ["init", "-q"], { cwd: root, env });
    writeFileSync(join(root, "CHANGELOG.md"), "");
    commitAndTag(root, env, "v2026.11.16", day + "T12:00:00Z");
    const verify = [resolve("scripts/release-continuation.ts"), "heading-date"];
    execFileSync(process.execPath, verify, { cwd: root, env });
    write({ ...prepared, "release:notes": prepared["release:notes"].replace(day, "2026-11-16") });
    const result = spawnSync(process.execPath, verify, { cwd: root, env, encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /2026-11-16 differs from verified merge commit day 2026-11-17/);
  } finally { rmSync(root, scratchRemovalOptions); }
});

test("release preparation pins the prepend, full, check and notes headings together", t => {
  const { root, env } = tracker();
  t.after(() => rmSync(root, scratchRemovalOptions));
  releaseTags(root, env);
  const version = "2026.11.16";
  const day = "2026-11-17";
  const manifest = join(root, "package.json");
  const changelog = join(root, "CHANGELOG.md");
  const hooks = releaseCommands();
  delete hooks["release:check"];
  const entry = [process.execPath, resolve("scripts/pm-changelog.ts")].map(file => file.split(sep).join("/"));
  hooks.changelog = [...entry, ...restoreFixtureDatePolicy(args("changelog"))].map(quoteFixtureArgument).join(" ");
  writeFileSync(manifest, JSON.stringify({ version, scripts: hooks }));
  const releaseEnv = isolatedNpmReleaseEnv(root, env, day);
  /** Prepare the fixture with a delayed or same-day release policy. */
  const prepare = (headingDate = day) => execFileSync(process.execPath, [resolve("scripts/prepare-release-changelog.ts")], {
    cwd: root, env: { ...releaseEnv, RELEASE_HEADING_DATE: headingDate },
  });
  /** Run a saved hook through npm and return its stdout. */
  const run = (hook: string) => execFileSync(process.execPath, npmRunArgs(hook, "--silent"), {
    cwd: root, env: releaseEnv, encoding: "utf8",
  });

  prepare();
  const prepared = readFileSync(manifest, "utf8");
  const saved = JSON.parse(prepared).scripts as Record<string, string>;
  const prepend = hooks.changelog.replace("'--date-from-version'", "--date-fallback " + day);
  assert.equal(saved.changelog, prepend);
  for (const name of ["changelog:full", "changelog:check", "release:notes"]) {
    assert.equal(saved[name], hooks[name].replace("'--date-from-version'", "--date-fallback " + day) + " --include-empty");
  }
  const heading = "## " + version + " - " + day;
  run("changelog");
  assert.ok(readFileSync(changelog, "utf8").split("\n").includes(heading));
  run("changelog:full");
  assert.ok(readFileSync(changelog, "utf8").split("\n").includes(heading));
  run("changelog:check");
  assert.ok(run("release:notes").split("\n").includes(heading));

  prepare();
  assert.equal(readFileSync(manifest, "utf8"), prepared);
  prepare("");
  assert.equal(JSON.parse(readFileSync(manifest, "utf8")).scripts.changelog,
    prepend.replace("--date-fallback " + day, "--date-from-version"));
});

test("prepend date preparation follows Bun forwards and preserves the caller check form", t => {
  const root = mkdtempSync(join(temporaryRoot, "prepend-hook-date-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const day = "2026-11-17";
  const manifest = join(root, "package.json");
  const hooks = {
    changelog: "bun run prepend -- --date-from-version",
    prepend: "pm-changelog --release-version-from-package --mode prepend --output CHANGELOG.md",
    "changelog:full": "npm run replace",
    "changelog:check": "npm run replace -- --include-empty --check",
    "release:notes": "npm run replace -- --stdout",
    replace: "pm-changelog --release-version-from-package --date-from-version --include-empty",
    preview: "pm-changelog --release-version-from-package --date-from-version --stdout",
  };
  const env = isolatedNpmReleaseEnv(root, process.env, day);
  /** Prepare a fresh manifest for each forwarding case and read its saved commands. */
  const prepare = (overrides: Partial<typeof hooks> = {}) => {
    writeFileSync(manifest, JSON.stringify({ version: "2026.11.16", scripts: { ...hooks, ...overrides } }));
    execFileSync(process.execPath, [resolve("scripts/prepare-release-changelog.ts")], { cwd: root, env });
    return JSON.parse(readFileSync(manifest, "utf8")).scripts;
  };
  const expected = {
    ...hooks,
    changelog: "bun run prepend -- --date-fallback " + day,
    "changelog:check": "npm run replace -- --check",
    replace: hooks.replace.replace("--date-from-version", "--date-fallback " + day),
  };
  assert.deepEqual(prepare(), expected);
  for (const changelog of [
    "bun run prepend -- --title 'Release preview'",
    "bun run prepend -- --pm-arg --date-from-version",
    "printf 'Generating changelog\\n' && node scripts/changelog.js",
    "node -- scripts/changelog.js --release-version-from-package --date-from-version",
  ]) {
    assert.deepEqual(prepare({ changelog }), { ...expected, changelog });
  }
});

test("preparation refuses a stale all-tags cutoff without writing any hooks", () => {
  const { root, env: trackerEnv } = tracker();
  try {
    const hooksPath = join(root, "hostile-hooks");
    const config = join(root, "hostile.gitconfig");
    mkdirSync(hooksPath);
    for (const name of ["pre-push", "pre-receive"]) {
      writeFileSync(join(hooksPath, name), "#!/bin/sh\necho unexpected fixture hook >&2\nexit 79\n", { mode: 0o755 });
    }
    execFileSync("git", ["config", "--file", config, "core.hooksPath", hooksPath], { cwd: root, env: trackerEnv });
    execFileSync("git", ["config", "--file", config, "core.autocrlf", "true"], { cwd: root, env: trackerEnv });
    const env = { ...trackerEnv, GIT_CONFIG_GLOBAL: config };
    releaseTags(root, env);
    const day = "2026-11-17";
    const stale = "2026-11-16";
    const filename = join(root, "package.json");
    const version = "2026.11.16";
    const hooks = releaseCommands();
    hooks["changelog:full"] += " --until " + stale;
    hooks["changelog:check"] += " --until=" + stale;
    const original = JSON.stringify({ version, scripts: hooks });
    writeFileSync(filename, original);
    const changelog = join(root, "CHANGELOG.md");
    const fallback = restoreFixtureDatePolicy(args("changelog:full")).filter(arg => arg !== "--date-from-version");
    assert.equal(runChangelog([...fallback, "--date-fallback", day, "--until", stale], root, env), 0);
    const rendered = readFileSync(changelog, "utf8");
    assert.match(rendered, /^## 2026\.11\.16 - 2026-11-16$/m);
    const prepare = [resolve("scripts/prepare-release-changelog.ts")];
    const releaseEnv = releaseStepEnv(root, env, day);
    const result = spawnSync(process.execPath, prepare, { cwd: root, env: releaseEnv, encoding: "utf8" });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /--until day 2026-11-16.*heading day 2026-11-17.*Remove --until or set it to 2026-11-17/);
    assert.equal(readFileSync(filename, "utf8"), original);
    assert.equal(readFileSync(changelog, "utf8"), rendered);
    const compatible = Object.fromEntries(Object.entries(hooks).map(([name, command]) => [name, command.replace(stale, day)]));
    writeFileSync(filename, JSON.stringify({ version, scripts: compatible }));
    execFileSync(process.execPath, prepare, { cwd: root, env: releaseEnv });

    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
    const create = (id: string, title: string, hour: string) => execFileSync(process.execPath, [
      pm, "create", "task", title, "--id", id, "--status", "closed", "--close-reason", "Fixture complete",
      "--completed-at", day + "T" + hour + ":00:00Z",
    ], { cwd: root, env });
    create("sample-ready", "Included before preparation", "09");
    execFileSync(process.execPath, npmRunArgs("changelog:full"), { cwd: root, env: releaseEnv });
    execFileSync(process.execPath, npmRunArgs("changelog:check"), { cwd: root, env: releaseEnv });
    const prepared = readFileSync(changelog, "utf8");
    assert.match(prepared, /^## 2026\.11\.16 - 2026-11-17$/m);
    assert.match(committedReleaseNotes(prepared, version), /Included before preparation/);
    git("add", "--", ".agents/pm");
    commitPreparedRelease(root, env, day + "T10:00:00Z");
    const candidate = git("rev-parse", "HEAD");
    const tree = git("rev-parse", "HEAD^{tree}");

    create("sample-late", "Completed after preparation", "11");
    git("add", "--", ".agents/pm");
    const tagTime = day + "T12:00:00Z";
    const dated = { ...env, GIT_AUTHOR_DATE: tagTime, GIT_COMMITTER_DATE: tagTime };
    const commit = (message: string) => execFileSync("git",
      ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "--allow-empty", "-qm", message], { cwd: root, env: dated });
    commit("Release tree changed after preparation");
    const changed = git("rev-parse", "HEAD");
    const remote = join(root, "origin.git");
    git("init", "--quiet", "--bare", remote);
    const emptyHooks = join(root, "empty-hooks");
    mkdirSync(emptyHooks);
    git("config", "--local", "core.hooksPath", emptyHooks);
    git("--git-dir", remote, "config", "--local", "core.hooksPath", emptyHooks);
    git("remote", "add", "origin", remote);
    git("-c", "push.gpgSign=false", "push", "--quiet", "origin", "HEAD:refs/heads/main");
    assert.equal(git("ls-remote", "--heads", "origin", "main"), changed + "\trefs/heads/main");

    const workflow = parse(readFileSync(resolve(".github/workflows/daily-release.yml"), "utf8"));
    const verify = workflow.jobs.release.steps.find((step: { name?: string }) => step.name === "Verify merged release");
    const verifyTree = (sha: string) => runBashFixture(verify.run, { cwd: root, encoding: "utf8",
      env: { ...env, MERGED_SHA: sha, VERIFIED_TREE: tree } });
    assert.equal(verifyTree(changed).status, 1, "a tracked update after preparation changes the verified tree");
    /** Preview the current release section without changing the saved changelog. */
    const preview = () => execFileSync(process.execPath, [...npmRunArgs("changelog:full", "--silent"), "--", "--stdout"],
      { cwd: root, env: releaseEnv, encoding: "utf8" });
    assert.match(committedReleaseNotes(preview(), version), /Completed after preparation/);
    git("tag", "--no-sign", "v" + version);
    const preparedNotes = committedReleaseNotes(prepared, version);
    assert.equal(committedReleaseNotes(preview(), version), preparedNotes);
    execFileSync(process.execPath, npmRunArgs("changelog:full"), { cwd: root, env: releaseEnv });
    assert.equal(committedReleaseNotes(readFileSync(changelog, "utf8"), version), preparedNotes);
    git("tag", "-d", "v" + version);

    git("config", "--local", "core.autocrlf", "false");
    git("checkout", "--detach", "--force", candidate);
    assert.equal(readFileSync(changelog, "utf8"), prepared);
    commit("Release merge retains the prepared tree");
    const merged = git("rev-parse", "HEAD");
    const verification = verifyTree(merged);
    assert.equal(verification.status, 0, verification.stdout + verification.stderr);
    git("tag", "--no-sign", "v" + version);
    const committed = git("show", "v" + version + ":CHANGELOG.md");
    execFileSync(process.execPath, npmRunArgs("changelog:check"), { cwd: root, env: releaseEnv });
    execFileSync(process.execPath, npmRunArgs("changelog:full"), { cwd: root, env: releaseEnv });
    assert.equal(committedReleaseNotes(readFileSync(changelog, "utf8"), version), committedReleaseNotes(committed, version));
    assert.doesNotMatch(committedReleaseNotes(committed, version), /Completed after preparation/);
  } finally { rmSync(root, scratchRemovalOptions); }
});

test("preparation keeps custom fallback renderers with an existing empty-section option", t => {
  const root = mkdtempSync(join(temporaryRoot, "release-prepared-fallback-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const env = isolatedNpmReleaseEnv(root, process.env);
  const manifest = join(root, "package.json");
  const prepare = [resolve("scripts/prepare-release-changelog.ts")];
  const primary = "node primary.mjs --include-empty";
  const fallback = "node fallback.mjs";
  writeFileSync(join(root, "primary.mjs"), "console.log(JSON.stringify(process.argv.slice(2))); process.exit(1);");
  writeFileSync(join(root, "fallback.mjs"), "console.log(JSON.stringify(process.argv.slice(2)));");
  for (const [notes, accepted] of [
    [primary + " || " + fallback + ' "--include-empty" > result', true],
    [primary + " || " + fallback + " -- --include-empty", false],
    [primary + " || " + fallback, false],
    ["node primary.mjs || " + fallback + " --include-empty", false],
  ] as const) {
    const original = JSON.stringify({ scripts: { "changelog:full": "# skip", "changelog:check": "# skip", "release:notes": notes } });
    writeFileSync(manifest, original);
    const result = spawnSync(process.execPath, prepare, { cwd: root, env, encoding: "utf8" });
    assert.equal(result.status, accepted ? 0 : 1, result.stderr);
    assert.equal(readFileSync(manifest, "utf8"), original);
    if (!accepted) {
      assert.match(result.stderr, /alternative renderers/);
      continue;
    }
    assert.equal(execFileSync(process.execPath, npmRunArgs("release:notes", "--silent"), { cwd: root, env, encoding: "utf8" }).trim(), '["--include-empty"]');
    assert.equal(readFileSync(join(root, "result"), "utf8").trim(), '["--include-empty"]');
  }
});

test("date edits retain source ownership when a caller supplies the fallback operand", () => {
  const scripts = new Map([
    ["hook", "pnpm run relay -- 2026-11-16 --check"],
    ["relay", "npm run changes"],
    ["changes", "pm-changelog --date-fallback"],
  ]);
  assert.deepEqual(Object.fromEntries(rewriteReleaseHookDates(scripts, ["hook"], "2026-11-17")), {
    hook: "pnpm run relay -- 2026-11-17 --check",
    relay: scripts.get("relay"),
    changes: "pm-changelog --date-fallback",
  });
  scripts.set("hook", "eval 'pnpm run changes -- --date-from-version'");
  scripts.set("changes", "pm-changelog");
  assert.throws(() => rewriteReleaseHookDates(scripts, ["hook"], ""), /Unrecognized wrapper.*eval.*Use a direct/);
});

test("normalization preserves release notes and invalid adapter options fail before writing", () => {
  const archive = "# Changelog\n\n## 1.0.0 - 2026-01-01\n\nNo tracked changes.\n";
  assert.equal(normalizeChangelogMarkdown(archive.replaceAll("\n", "\r\n")), archive);
  for (const invalid of [["--output"], ["--mode", "--check"], ["--mode", "invalid"]]) assert.throws(() => runChangelog(invalid));
  assert.throws(() => runChangelog(["--github-step-summary"], process.cwd(), {}), /requires GITHUB_STEP_SUMMARY/);
});


test("fixture heading days use the explicitly selected date policy", () => {
  assert.equal(headingDay("2026.10.23", ["--date-from-version"]), "2026-10-23");
  assert.equal(headingDay("2026.10.23", ["--date-fallback", "2026-10-24"]), "2026-10-24");
  assert.equal(headingDay("2026.10.23", ["--date-fallback=2026-10-25"]), "2026-10-25");
  for (const policy of [["--date-fallback", "2026-10-24"], ["--date-fallback=2026-10-24"], ["--date-from-version"]]) {
    assert.deepEqual(restoreFixtureDatePolicy([...policy, "--stdout"]), ["--date-from-version", "--stdout"]);
  }
  assert.deepEqual(restoreFixtureDatePolicy(["--date-fallback", "2026-10-24", "--stdout", "--date-fallback=2026-10-25"]),
    ["--date-from-version", "--stdout"]);
});

test("preparation rewrites every date policy without consuming a following flag", () => {
  const step = changelogStepScript();
  const script = step.split("\n").filter(line =>
    line.includes("RELEASE_TOOLS=") || line.includes('node "$RELEASE_TOOLS/')).join("\n");
  assert.match(script, /prepare-release-changelog\.ts/);
  for (const [policy, heading, expected] of [
    ["--date-from-version", "2026-10-24", "--date-fallback 2026-10-24"],
    ["--date-fallback 2026-10-22", "2026-10-24", "--date-fallback 2026-10-24"],
    ["--date-fallback=2026-10-22", "", "--date-from-version"],
    [`"--date-fallback" '2026-10-22'`, "2026-10-24", "--date-fallback 2026-10-24"],
    [`'--date-fallback'="2026-10-22"`, "", "--date-from-version"],
    [`"--date-fallback=2026-10-22"`, "2026-10-24", "--date-fallback 2026-10-24"],
    [`"--date-from-version"`, "2026-10-24", "--date-fallback 2026-10-24"],
    [`--item-url-base "https://example.test/ --date-fallback=2026-10-22" --date-from-version`, "2026-10-24",
      `--item-url-base "https://example.test/ --date-fallback=2026-10-22" --date-fallback 2026-10-24`],
    ...["&&true", ";true"].flatMap(suffix => [
      ["--date-fallback 2026-10-23" + suffix, "2026-10-24", "--date-fallback 2026-10-24" + suffix],
      ["--date-fallback 2026-10-23" + suffix, "", "--date-from-version" + suffix],
    ]),
    ...['"', "'"].flatMap(quote => [" ", "="].flatMap(separator => [
      [`--date-fallback${separator}${quote}2026-10-22${quote}`, "2026-10-24", "--date-fallback 2026-10-24"],
      [`--date-fallback${separator}${quote}2026-10-22${quote}`, "", "--date-from-version"],
    ])),
  ]) {
    const root = mkdtempSync(join(temporaryRoot, "hook-policy-"));
    try {
      const call = (flag: string) => `timeout --signal=KILL 5m pm-changelog --release-version-from-package --include-empty ${flag}`;
      const hooks = {
        "changelog:full": `${call(policy!)} && ${call(policy!)}`,
        "changelog:check": `${call("--date-from-version")} && ${call(policy!)}`,
        "release:notes": `${call(policy!)} --stdout`,
      };
      writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: hooks }));
      const result = runBashFixture(script, { cwd: root, env: releaseStepEnv(root, process.env, heading), encoding: "utf8" });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const prepared = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: typeof hooks };
      assert.equal(prepared.scripts["changelog:full"], `${call(expected!)} && ${call(expected!)}`);
      assert.equal(prepared.scripts["changelog:check"], `${call(heading ? "--date-fallback " + heading : "--date-from-version")} && ${call(expected!)}`);
      assert.equal(prepared.scripts["release:notes"], `${call(expected!)} --stdout`);
    } finally { rmSync(root, scratchRemovalOptions); }
  }
});

test("date edits preserve redirections and explicitly refuse evaluated shell", () => {
  const command = 'pm-changelog "--date-fallback" 2>/dev/null "2026-10-23"';
  assert.equal(rewriteReleaseHeadingDate(command, "2026-10-24"), 'pm-changelog --date-fallback 2026-10-24 2>/dev/null ');
  for (const source of [`heading=$(${command})`, `eval '${command}'`]) {
    assert.throws(() => rewriteReleaseHeadingDate(source, "2026-10-24"), /Use a direct pm-changelog/);
  }
});

test("preparation refreshes and restores the date policy of a version-qualified generator", () => {
  const command = "npx --yes pm-changelog@2026.11.6 --release-version-from-package";
  assert.equal(rewriteReleaseHeadingDate(`${command} "--date-from-version"`, "2026-11-17"),
    `${command} --date-fallback 2026-11-17`);
  const pinned = `${command} '--date-fallback'="2026-11-16"`;
  assert.equal(rewriteReleaseHeadingDate(pinned, "2026-11-17"), `${command} --date-fallback 2026-11-17`);
  assert.equal(rewriteReleaseHeadingDate(pinned, ""), `${command} --date-from-version`);
});

test("preparation pins and restores wrapped changelog hooks", () => {
  for (const wrapper of ["timeout 60", "timeout --signal=KILL 5m", "nice -n 5"]) {
    const command = `${wrapper} pm-changelog --release-version-from-package`;
    const standing = `${command} --date-from-version`;
    const pinned = `${command} --date-fallback 2026-11-17`;
    assert.equal(rewriteReleaseHeadingDate(standing, "2026-11-17"), pinned);
    assert.equal(rewriteReleaseHeadingDate(pinned, ""), standing);
  }
  assert.throws(() => rewriteReleaseHeadingDate("custom-wrapper pm-changelog --date-from-version", "2026-11-17"),
    /unrecognized wrapper/i);
});

test("preparation skips changelog lookup guards while preserving executing wrappers", () => {
  const bin = "./node_modules/.bin/pm-changelog";
  for (const guard of [
    `test -x ${bin}`, `[ -x ${bin} ]`, `[[ -x ${bin} ]]`, "command -v pm-changelog", "command -p -V pm-changelog",
    "which pm-changelog", "type pm-changelog", `ls ${bin}`,
  ]) {
    const prefix = `${guard} && command pm-changelog`;
    assert.equal(rewriteReleaseHeadingDate(`${prefix} --date-from-version`, "2026-11-17"),
      `${prefix} --date-fallback 2026-11-17`);
    assert.equal(includeEmptyReleaseSections(`${prefix} --date-from-version`),
      `${prefix} --date-from-version --include-empty`);
  }
  assert.throws(() => includeEmptyReleaseSections("command -p custom-wrapper pm-changelog"), /unrecognized wrapper/i);
  assert.equal(includeEmptyReleaseSections("command -p"), "command -p");
});

test("preparation adds empty-section policy to each generator and preserves shell text", () => {
  const root = mkdtempSync(join(temporaryRoot, "hook-empty-policy-"));
  try {
    const path = join(root, "package.json");
    const hooks = {
      "changelog:full": "pm-changelog --date-from-version 2> log && echo done",
      "changelog:check": "node scripts/pm-changelog.ts --check&&pm-changelog; echo '--include-empty'",
      "release:notes": 'pm-changelog --stdout "--include-empty" && echo done',
    };
    writeFileSync(path, JSON.stringify({ scripts: hooks }));
    execFileSync(process.execPath, [resolve("scripts/prepare-release-changelog.ts")], { cwd: root, env: releaseStepEnv(root, process.env) });
    const prepared = readFileSync(path, "utf8");
    assert.deepEqual(JSON.parse(prepared).scripts, {
      "changelog:full": "pm-changelog --date-from-version --include-empty 2> log && echo done",
      "changelog:check": "node scripts/pm-changelog.ts --check --include-empty&&pm-changelog --include-empty; echo '--include-empty'",
      "release:notes": hooks["release:notes"],
    });
    execFileSync(process.execPath, [resolve("scripts/prepare-release-changelog.ts")], { cwd: root, env: releaseStepEnv(root, process.env) });
    assert.equal(readFileSync(path, "utf8"), prepared);
  } finally { rmSync(root, scratchRemovalOptions); }
  assert.throws(() => includeEmptyReleaseSections("out=$(pm-changelog --stdout)"), /substitution.*Use a direct/i);
  assert.throws(() => includeEmptyReleaseSections("eval 'pm-changelog --stdout'"), /Unrecognized wrapper.*Use a direct/);
});

test("preparation follows two forwards and keeps an already-flagged shared generator unchanged", () => {
  const root = mkdtempSync(join(temporaryRoot, "hook-forward-policy-"));
  try {
    const path = join(root, "package.json");
    const env = releaseStepEnv(root, process.env);
    const prepare = [resolve("scripts/prepare-release-changelog.ts")];
    const hooks = {
      "changelog:full": "command -p; npm run before-full --if-present && bun run forward && echo done",
      "changelog:check": 'npm --no-if-present=false run before-check && npm run --if-present true before-check && pnpm run "pm-changelog" -- --check',
      "release:notes": "npm -s run-script --loglevel warn --if-present forward -- --stdout",
      forward: "pnpm run pm-changelog",
      "pm-changelog": "pm-changelog --date-from-version && echo done",
      unrelated: "pm-changelog --stdout",
    };
    writeFileSync(path, JSON.stringify({ scripts: hooks }));
    execFileSync(process.execPath, prepare, { cwd: root, env });
    const prepared = readFileSync(path, "utf8");
    assert.deepEqual(JSON.parse(prepared).scripts, {
      ...hooks,
      "pm-changelog": "pm-changelog --date-from-version --include-empty && echo done",
    });
    execFileSync(process.execPath, prepare, { cwd: root, env });
    assert.equal(readFileSync(path, "utf8"), prepared);
  } finally { rmSync(root, scratchRemovalOptions); }
});

test("preparation refuses unresolved, cyclic and overlong forwards before writing the manifest", () => {
  assert.throws(() => resolveChangelogHooks(undefined, ["changelog:full"]), /Missing changelog hook: changelog:full/);
  const root = mkdtempSync(join(temporaryRoot, "hook-forward-refusal-"));
  try {
    const path = join(root, "package.json");
    const env = releaseStepEnv(root, process.env);
    const script = changelogStepScript();
    const forwards = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [
      `hop${index}`, `npm run hop${index + 1}`,
    ]));
    const generator = "pm-changelog --date-from-version";
    const hooks = { "changelog:full": generator, "release:notes": generator };
    for (const [check, extra, diagnostic] of [
      ["npm run changes", { changes: "npm run changelog:check" }, /forward cycle: changelog:check -> changes -> changelog:check/],
      ["npm run changes", {}, /Cannot resolve changelog script forward changelog:check -> changes: missing or empty/],
      ['npm run "$CHANGELOG_TARGET"', {}, /Cannot resolve changelog script forward.*expected a literal/],
      ["npm run", {}, /Cannot resolve changelog script forward.*expected a literal/],
      ["npm run --loglevel", {}, /Cannot resolve changelog script forward.*expected a literal/],
      ["npm run --loglevel loud changes", {}, /Cannot resolve changelog script forward.*expected a literal/],
      ["npm run --loglevel=loud changes", {}, /Cannot resolve changelog script forward.*expected a literal/],
      ["npm run --prefix elsewhere changes", {}, /context change --prefix.*Use a direct/],
      ["npm run -- --check", {}, /Cannot resolve changelog script forward.*expected a literal/],
      ["npm --if-present run --no-if-present changes", {}, /Cannot resolve changelog script forward.*missing or empty/],
      ["npm --if-present false run changes", {}, /Cannot resolve changelog script forward.*missing or empty/],
      ["npm run changes -- --if-present", {}, /Cannot resolve changelog script forward.*missing or empty/],
      ['npm --if-present run "$CHANGELOG_TARGET"', {}, /Cannot resolve changelog script forward.*expected a literal/],
      ["npm --if-present run changes", { changes: "" }, /Cannot resolve changelog script forward.*missing or empty/],
      ["npm run hop0", { ...forwards, hop8: generator }, /forward depth exceeds 8/],
      ["npm run hop0", { ...forwards, hop8: generator, "changelog:full": "npm run hop1" }, /forward depth exceeds 8/],
    ] as const) {
      const before = JSON.stringify({ scripts: { ...hooks, "changelog:check": check, ...extra } });
      writeFileSync(path, before);
      const result = runBashFixture(script, { cwd: root, env, encoding: "utf8" });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, diagnostic);
      assert.equal(readFileSync(path, "utf8"), before);
    }
  } finally { rmSync(root, scratchRemovalOptions); }
});

test("the publication heading check validates standing calendar coordinates without changing pinned hooks", () => {
  const standing = "pm-changelog --release-version-from-package --date-from-version";
  assert.doesNotThrow(() => assertReleaseHeadingDate([standing], "2026-01-02", "2026.1.2-3"));
  for (const version of [undefined, "1.0.0", "0099.1.2", "2026.2.30"]) {
    assert.throws(() => assertReleaseHeadingDate([standing], "2026-01-02", version), /valid calendar version/);
  }
  assert.throws(() => assertReleaseHeadingDate(["pm-changelog --date-fallback"], "2026-01-02"), /Invalid --date-fallback/);
  assert.doesNotThrow(() => assertReleaseHeadingDate(["pm-changelog --date-fallback 2026-01-02"], "2026-01-02"));
});

test("preparation refuses an unresolved option instead of erasing the substitution", () => {
  const command = 'pm-changelog --release-version-from-package --date-fallback$(printf x) 2026-11-16';
  for (const day of ["2026-11-17", ""]) {
    assert.throws(() => rewriteReleaseHeadingDate(command, day), /unsupported_construct:.*printf/);
    assert.throws(() => rewriteReleaseHeadingDate(command.replace("printf", "echo"), day), /unresolved option word/i);
  }
});

test("preparation preserves a quoted expansion in a non-date option value", () => {
  const prefix = 'pm-changelog --release-version-from-package --item-url-base="$ITEM_URL_BASE"';
  assert.equal(rewriteReleaseHeadingDate(`${prefix} --date-from-version`, "2026-11-17"),
    `${prefix} --date-fallback 2026-11-17`);
});

test("shared date restoration distinguishes printed forwards from executable callers", () => {
  const base = { release: "npm run changes -- 2026-11-16", changes: "pm-changelog --date-fallback" };
  const restore = (help: string) => rewriteReleaseHookDates(new Map(Object.entries({ ...base, help })), ["release"], "");
  for (const help of ["echo npm run changes", 'env TITLE=x echo "npm run changes"', "command -v npm run changes", "TITLE=example"]) {
    assert.equal(restore(help).get("changes"), "pm-changelog --date-from-version");
  }
  for (const caller of ["command npm run changes", "echo npm run changes; npm run changes", 'echo "$(npm run changes)"']) {
    assert.throws(() => restore(caller), /argument contract/);
  }
});

test("shared writers keep preview date operands and refuse an incompatible restore before writing", () => {
  const root = mkdtempSync(join(temporaryRoot, "shared-heading-"));
  try {
    const manifest = join(root, "package.json");
    const scripts = { release: "npm run changes -- 2026-11-16", preview: "npm run changes -- 2026-10-01", changes: "pm-changelog --date-fallback" };
    writeFileSync(manifest, JSON.stringify({ scripts }));
    const env = { ...process.env, CHANGELOG_SCRIPT: "release", CHANGELOG_CHECK_SCRIPT: "release", NOTES_SCRIPT: "release", RELEASE_HEADING_DATE: "2026-11-17" };
    const prepare = [resolve("scripts/prepare-release-changelog.ts")];
    execFileSync(process.execPath, prepare, { cwd: root, env });
    const before = readFileSync(manifest, "utf8");
    const prepared = JSON.parse(before).scripts;
    assert.equal(prepared.changes, "pm-changelog --include-empty --date-fallback");
    assert.equal(prepared.preview, scripts.preview);
    assert.equal(prepared.release, "npm run changes -- 2026-11-17");
    const failed = spawnSync(process.execPath, prepare, { cwd: root, env: { ...env, RELEASE_HEADING_DATE: "" }, encoding: "utf8" });
    assert.match(failed.stderr, /forwarded date operand/i);
    assert.equal(failed.status, 1);
    assert.equal(readFileSync(manifest, "utf8"), before);
    for (const preview of ["bun changes", "npm run \"$SCRIPT\"", "npm run relay -- 2026-10-01"]) {
      const withPreview = { ...prepared, preview };
      if (preview.includes("relay")) {
        withPreview.release = "npm run relay -- 2026-11-17";
        withPreview.relay = "npm run changes --";
      }
      writeFileSync(manifest, JSON.stringify({ scripts: withPreview }));
      assert.throws(() => execFileSync(process.execPath, prepare, { cwd: root, env: { ...env, RELEASE_HEADING_DATE: "" } }), /forwarded date operand/);
    }
    delete prepared.preview;
    prepared.unrelated = null;
    prepared.other = "npm run helper";
    prepared.helper = "echo ready";
    writeFileSync(manifest, JSON.stringify({ scripts: prepared }));
    execFileSync(process.execPath, prepare, { cwd: root, env: { ...env, RELEASE_HEADING_DATE: "" } });
    assert.match(JSON.parse(readFileSync(manifest, "utf8")).scripts.changes, /--date-from-version$/);
  } finally { rmSync(root, scratchRemovalOptions); }
});

test("mixed generation and check hooks deliver the saved option to their finishing program", t => {
  const root = mkdtempSync(join(temporaryRoot, "mixed-release-hooks-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const env = releaseStepEnv(root, process.env);
  const generator = "node pm-changelog.ts --release-version-from-package --date-from-version";
  const scripts = { "changelog:full": generator + " && node finish.mjs", "changelog:check": generator + " && node finish.mjs", "release:notes": generator };
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts }));
  writeFileSync(join(root, "pm-changelog.ts"), "console.log(JSON.stringify(process.argv.slice(2)))");
  writeFileSync(join(root, "finish.mjs"), "console.log(JSON.stringify(process.argv.slice(2)))");
  execFileSync(process.execPath, [resolve("scripts/prepare-release-changelog.ts")], { cwd: root, env });
  for (const name of Object.keys(scripts)) {
    const lines = execFileSync(process.execPath, npmRunArgs(name, "--silent"), { cwd: root, env, encoding: "utf8" }).trim().split("\n");
    assert.deepEqual(JSON.parse(lines[0]), ["--release-version-from-package", "--date-from-version", "--include-empty"]);
    if (name !== "release:notes") assert.deepEqual(JSON.parse(lines[1]), ["--include-empty"]);
    else assert.equal(lines.length, 1);
  }
});

test("prepared lifecycle and notes hooks pass include-empty to a caller-supplied generator entrypoint", t => {
  const root = mkdtempSync(join(temporaryRoot, "forwarded-generator-entry-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const manifest = join(root, "package.json");
  const env = { ...isolatedNpmReleaseEnv(root, process.env), npm_config_ignore_scripts: "false" };
  mkdirSync(join(root, "scripts"));
  writeFileSync(join(root, "scripts", "pm-changelog.ts"), "console.log(JSON.stringify(process.argv.slice(2)))");
  const generator = "scripts/pm-changelog.ts --release-version-from-package --date-from-version --stdout";
  const hooks = {
    "changelog:full": "npm run complete",
    "changelog:check": "npm run writer -- " + generator + " --include-empty",
    "prerelease:notes": "npm run relay -- " + generator,
    "release:notes": "npm run writer -- " + generator,
    complete: "node " + generator,
    relay: "npm run writer --",
    writer: "node",
  };
  writeFileSync(manifest, JSON.stringify({ scripts: hooks }));
  const prepare = () => execFileSync(process.execPath, [resolve("scripts/prepare-release-changelog.ts")], { cwd: root, env });
  prepare();
  const prepared = readFileSync(manifest, "utf8");
  assert.equal(JSON.parse(prepared).scripts.writer, "node");
  assert.equal(JSON.parse(prepared).scripts["changelog:full"], hooks["changelog:full"]);
  assert.equal(JSON.parse(prepared).scripts.complete, hooks.complete + " --include-empty");
  assert.equal(JSON.parse(prepared).scripts["changelog:check"], hooks["changelog:check"]);
  prepare();
  assert.equal(readFileSync(manifest, "utf8"), prepared);
  for (const hook of ["changelog:full", "changelog:check", "release:notes"]) {
    const lines = execFileSync(process.execPath, npmRunArgs(hook, "--silent"), { cwd: root, env, encoding: "utf8" }).trim().split(/\r?\n/);
    assert.equal(lines.length, hook === "release:notes" ? 2 : 1);
    for (const line of lines) {
      const argv = JSON.parse(line) as string[];
      assert.deepEqual(argv.sort(), [...generator.split(" ").slice(1), "--include-empty"].sort(), hook);
    }
  }
  const commented = { ...hooks, "changelog:check": "# intentionally empty" };
  writeFileSync(manifest, JSON.stringify({ scripts: commented }));
  prepare();
  assert.equal(JSON.parse(readFileSync(manifest, "utf8")).scripts["changelog:check"], commented["changelog:check"]);
  const { "changelog:check": _absent, ...missing } = commented;
  const incomplete = JSON.stringify({ scripts: missing });
  writeFileSync(manifest, incomplete);
  assert.throws(prepare, /Missing changelog hook: changelog:check/);
  assert.equal(readFileSync(manifest, "utf8"), incomplete);
});

test("generation refuses lifecycle drift and preserves nested npm behavior under a stable policy", t => {
  const root = mkdtempSync(join(temporaryRoot, "prepared-notes-policy-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const config = join(root, "user.npmrc");
  const env = releaseStepEnv(root, { ...process.env, "NpM_cOnFiG_Ignore-Scripts": "true", NPM_CONFIG_IGNORE_SCRIPTS: "true" });
  for (const name of Object.keys(env)) if (/^npm_config_(?:ignore[-_]scripts|userconfig)$/i.test(name)) delete env[name];
  env.NPM_CONFIG_USERCONFIG = config;
  env.NPM_CONFIG_GLOBALCONFIG = devNull;
  writeFileSync(join(root, "flip.mjs"), 'import fs from "node:fs"; const p = process.env.NPM_CONFIG_USERCONFIG; fs.writeFileSync(p, fs.readFileSync(p, "utf8").includes("true") ? "ignore-scripts=false\\n" : "ignore-scripts=true\\n");');
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: {
    "changelog:full": "node flip.mjs", "changelog:check": "node check.mjs", "release:notes": "npm run --silent nested",
    "prerelease:notes": "node before.mjs", prenested: "node before.mjs", nested: "node notes.mjs",
  } }));
  writeFileSync(join(root, "check.mjs"), "");
  writeFileSync(join(root, "notes.mjs"), 'console.log("main")');
  writeFileSync(join(root, "before.mjs"), 'console.log("before")');
  const changer = readFileSync(join(root, "flip.mjs"), "utf8");
  for (const skip of [true, false, undefined]) {
    const setting = skip === undefined ? "" : "ignore-scripts=" + skip + "\n";
    const notes = join(root, "RELEASE_NOTES.md");
    rmSync(notes, { force: true });
    writeFileSync(config, setting);
    writeFileSync(join(root, "flip.mjs"), changer);
    const changed = runBashFixture(changelogStepScript(), { cwd: root, env, encoding: "utf8" });
    assert.notEqual(changed.status, 0);
    assert.match(changed.stdout + changed.stderr, /npm lifecycle policy changed/);
    assert.equal(existsSync(notes), false);

    writeFileSync(config, setting);
    writeFileSync(join(root, "flip.mjs"), "");
    const stable = runBashFixture(changelogStepScript(), { cwd: root, env, encoding: "utf8" });
    assert.equal(stable.status, 0, stable.stdout + stable.stderr);
    assert.equal(readFileSync(notes, "utf8").trim(), skip ? "main" : "before\nbefore\nmain");
  }
});

test("generation detects drift in the nested npm fallback with the active setting held fixed", t => {
  const root = mkdtempSync(join(temporaryRoot, "prepared-npm-fallback-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const env = isolatedNpmReleaseEnv(root, process.env);
  const config = env.NPM_CONFIG_USERCONFIG!;
  if (process.platform !== "win32") {
    const bin = join(root, "bin");
    mkdirSync(bin);
    symlinkSync(npmCli(), join(bin, "npm"));
    env.PATH = [bin, env.PATH].join(delimiter);
  }
  writeFileSync(join(root, "check.mjs"), "");
  writeFileSync(join(root, "notes.mjs"), 'if (process.argv.includes("--include-empty")) console.log("ready")');
  writeFileSync(join(root, "before.mjs"), 'console.log("unexpected prewriter")');
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture", scripts: {
    "changelog:full": "node change.mjs", "changelog:check": "node check.mjs",
    "release:notes": "npm --ignore-scripts=false --silent run bridge",
    bridge: "npm --silent run writer", writer: "node notes.mjs", prewriter: "node before.mjs",
  } }));
  const notes = join(root, "RELEASE_NOTES.md");
  for (const changed of [true, false]) {
    const next = changed ? "false" : "true";
    writeFileSync(config, "ignore-scripts=true\n");
    writeFileSync(join(root, "change.mjs"), 'import fs from "node:fs"; fs.writeFileSync(process.env.NPM_CONFIG_USERCONFIG, "ignore-scripts=' + next + '\\n");');
    rmSync(notes, { force: true });
    const result = runBashFixture(changelogStepScript(), { cwd: root, env, encoding: "utf8" });
    if (changed) {
      assert.notEqual(result.status, 0);
      assert.match(result.stdout + result.stderr, /npm lifecycle policy changed/);
      assert.equal(existsSync(notes), false);
    } else {
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(readFileSync(notes, "utf8").trim(), "ready");
    }
  }
});

test("notes preparation requires a definite nested lifecycle after a helper runs", t => {
  const root = mkdtempSync(join(temporaryRoot, "prepared-notes-nested-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const env = isolatedNpmReleaseEnv(root, process.env);
  writeFileSync(join(root, ".npmrc"), "ignore-scripts=true\n");
  writeFileSync(join(root, "check.mjs"), "");
  writeFileSync(join(root, "refresh.mjs"), "");
  writeFileSync(join(root, "notes.mjs"), 'if (process.argv.includes("--include-empty")) console.log("ready")');
  writeFileSync(join(root, "before.mjs"), 'console.log("before")');
  const scripts = {
    "changelog:full": "node check.mjs", "changelog:check": "node check.mjs",
    "release:notes": "npm --ignore-scripts=false --silent run bridge",
    writer: "node notes.mjs", prewriter: "node before.mjs",
  };
  const manifest = join(root, "package.json");
  const prepare = (bridge: string) => {
    const original = JSON.stringify({ name: "fixture", scripts: { ...scripts, bridge } });
    writeFileSync(manifest, original);
    const result = runBashFixture(changelogStepScript(), { cwd: root, env, encoding: "utf8" });
    return { result, original };
  };
  const refused = prepare("node refresh.mjs; npm --silent run writer");
  assert.notEqual(refused.result.status, 0);
  assert.match(refused.result.stdout + refused.result.stderr, /Cannot verify.*npm lifecycle.*writer/);
  assert.equal(readFileSync(manifest, "utf8"), refused.original);
  const notes = join(root, "RELEASE_NOTES.md");
  assert.equal(existsSync(notes), false);
  for (const [bridge, output] of [
    ["npm --silent run writer", "ready"],
    ["node refresh.mjs; npm --ignore-scripts=true --silent run writer", "ready"],
    ["node refresh.mjs; npm --ignore-scripts=false --silent run writer", "before\nready"],
  ]) {
    const { result } = prepare(bridge);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(readFileSync(notes, "utf8").trim(), output);
  }
});

test("Round GQ fixture commands decode quoted flags and operands", () => {
  const entry = "node scripts/pm-changelog.ts ";
  for (const options of [
    `"--date-fallback" '2026-10-24' --title "Release notes" --pm-bin "./node_modules/.bin/pm"`,
    `--date-fallback=2026-10-24 --title Release\\ notes --pm-bin ./node_modules/.bin/pm`,
  ]) {
    const decoded = args("release:notes", entry + options);
    assert.equal(headingDay("2026.10.23", decoded), "2026-10-24");
    assert.deepEqual(restoreFixtureDatePolicy(decoded), ["--date-from-version", "--title", "Release notes", "--pm-bin", pm]);
  }
});

test("Round GS preparation preserves its manifest when the lifecycle receipt cannot be written", t => {
  const root = mkdtempSync(join(temporaryRoot, "release-preparation-receipt-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const manifest = join(root, "package.json");
  const writer = "pm-changelog --release-version-from-package --date-from-version";
  const original = JSON.stringify({ name: "sample", version: "2026.11.22", scripts: {
    "changelog:full": writer, "changelog:check": writer + " --check", "release:notes": writer + " --stdout",
  } });
  writeFileSync(manifest, original);
  const prepare = resolve("scripts/prepare-release-changelog.ts");
  const env = { ...releaseStepEnv(root, process.env, "2026-11-23"), npm_config_ignore_scripts: "true" };
  const refused = spawnSync(process.execPath, [prepare, root], { cwd: root, env, encoding: "utf8" });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /expected regular file/);
  assert.equal(readFileSync(manifest, "utf8"), original);

  const receipt = join(root, "step-outputs");
  writeFileSync(receipt, "previous=value\n");
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    chmodSync(manifest, 0o444);
    try {
      const failedWrite = spawnSync(process.execPath, [prepare, receipt], { cwd: root, env, encoding: "utf8" });
      assert.equal(failedWrite.status, 1);
      assert.match(failedWrite.stderr, /EACCES|EPERM/);
      assert.equal(readFileSync(receipt, "utf8"), "previous=value\n");
      assert.equal(readFileSync(manifest, "utf8"), original);
    } finally {
      chmodSync(manifest, 0o644);
    }
  }
  execFileSync(process.execPath, [prepare, receipt], { cwd: root, env });
  const output = stepOutputs(readFileSync(receipt, "utf8"));
  assert.equal(output.previous, "value");
  assert.equal(output.npm_lifecycle, "false");
  assert.match(JSON.parse(readFileSync(manifest, "utf8")).scripts["changelog:full"],
    /--date-fallback 2026-11-23 --include-empty/);
});

test("Round GS GitHub output failure preserves the existing changelog", t => {
  const { root, env } = tracker();
  t.after(() => rmSync(root, scratchRemovalOptions));
  const destination = join(root, "CHANGELOG.md");
  const original = "# Changelog\n\nOriginal changelog.\n";
  const cli = ["--pm-root", ".agents/pm", "--pm-bin", pm, "--include-empty", "--version", "2026.10.22"];
  writeFileSync(destination, original);
  assert.throws(() => runChangelog([...cli, "--json", "--github-output"], root, { ...env, GITHUB_OUTPUT: root }), /expected regular file/);
  assert.equal(readFileSync(destination, "utf8"), original);

  const step = join(root, "step-output");
  const status = runChangelog([...cli, "--github-output"], root, { ...env, GITHUB_OUTPUT: step });
  assert.equal(status, 0);
  const written = readFileSync(destination, "utf8");
  assert.match(written, /No changes\./);
  assert.match(readFileSync(step, "utf8"), new RegExp("^bytes=" + Buffer.byteLength(written) + "$", "m"));
});

test("Round GS relative GitHub receipt paths resolve from the changelog project", t => {
  const { root, env } = tracker();
  t.after(() => rmSync(root, scratchRemovalOptions));
  const receipts = "changelog-receipts";
  mkdirSync(join(root, receipts));
  const output = join(receipts, "outputs");
  const summary = join(receipts, "summary");
  const cli = ["--pm-root", ".agents/pm", "--pm-bin", pm, "--include-empty", "--version", "2026.10.22"];
  for (const relative of [false, true]) {
    assert.equal(runChangelog([...cli, "--github-output"], root, { ...env, GITHUB_OUTPUT: relative ? output : join(root, output) }), 0);
    assert.equal(runChangelog([...cli, "--github-step-summary"], root,
      { ...env, GITHUB_STEP_SUMMARY: relative ? summary : join(root, summary) }), 0);
  }
  const markdown = readFileSync(join(root, "CHANGELOG.md"), "utf8");
  assert.equal(readFileSync(join(root, summary), "utf8"), markdown.repeat(2));
  const outputRecords = readFileSync(join(root, output), "utf8").split("\n");
  assert.equal(outputRecords.filter(line => line === "output=" + join(root, "CHANGELOG.md")).length, 2);
});

test("Round GQ GitHub file outputs report the written changelog", t => {
  const { root, env } = tracker("changelog-sections=output-");
  t.after(() => rmSync(root, scratchRemovalOptions));
  const destination = join(root, "CHANGELOG.md");
  const step = join(root, "step-outputs");
  const history = "# Changelog\n\n## 2026.1.1 - 2026-01-01\n\nRetained history.\n";
  const cli = ["--pm-root", ".agents/pm", "--pm-bin", pm, "--include-empty", "--version", "2026.10.22"];
  for (const [mode, flag] of [["replace", "--github-output"], ["prepend", "--github-output"], ["prepend", "--set-output"]]) {
    writeFileSync(destination, history);
    writeFileSync(step, "");
    assert.equal(runChangelog([...cli, "--mode=" + mode, flag], root, { ...env, GITHUB_OUTPUT: step }), 0);
    const markdown = readFileSync(destination, "utf8");
    assert.equal(markdown.includes("Retained history."), mode === "prepend");
    assert.deepEqual(stepOutputs(readFileSync(step, "utf8")), {
      output: destination, mode, action: mode === "prepend" ? "inserted" : "replaced",
      changed: "true", item_count: "0", excluded_non_change_count: "0", bytes: String(Buffer.byteLength(markdown)),
    });
  }
  const previous = readFileSync(destination, "utf8");
  const report = execFileSync(process.execPath, [resolve("scripts/pm-changelog.ts"), ...cli, "--mode=prepend",
    "--json", "--github-output", "--check"], { cwd: root, env: { ...env, GITHUB_OUTPUT: step }, encoding: "utf8" });
  const { mode, action, changed, bytes, check } = JSON.parse(report);
  assert.deepEqual({ mode, action, changed, bytes, check }, {
    mode: "prepend", action: "unchanged", changed: false, bytes: Buffer.byteLength(previous), check: true,
  });
  assert.match(readFileSync(step, "utf8"), /mode=prepend\naction=unchanged\nchanged=false/);
  const { GITHUB_OUTPUT: _output, ...withoutOutput } = env;
  assert.throws(() => runChangelog([...cli, "--github-output"], root, withoutOutput), /requires GITHUB_OUTPUT/);
  assert.equal(readFileSync(destination, "utf8"), previous);
  const created = execFileSync(process.execPath, [resolve("scripts/pm-changelog.ts"), ...cli,
    "--json", "--output", "new.md"], { cwd: root, env: withoutOutput, encoding: "utf8" });
  assert.equal(JSON.parse(created).action, "created");
  assert.match(readFileSync(join(root, "new.md"), "utf8"), /No changes\./);
});

test("Round GQ forwarded custom renderers receive exactly one include-empty option", t => {
  const root = mkdtempSync(join(temporaryRoot, "release-custom-renderer-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const manifest = join(root, "package.json");
  const env = isolatedNpmReleaseEnv(root, process.env);
  writeFileSync(join(root, "notes.mjs"), 'const flags = process.argv.slice(2); if (flags.length !== 1 || flags[0] !== "--include-empty") process.exit(1);');
  const prepare = () => {
    execFileSync(process.execPath, [resolve("scripts/prepare-release-changelog.ts")], { cwd: root, env });
    return readFileSync(manifest, "utf8");
  };
  for (const [writerSuffix, callerSuffix, preparedSuffix] of [
    ["", "", " -- --include-empty"],
    [" --include-empty", "", ""],
    [" --include-empty", " --include-empty", " --include-empty"],
    [" --include-empty && true", "", ""],
  ]) {
    const writer = "node notes.mjs" + writerSuffix;
    const original = "npm run writer" + callerSuffix;
    writeFileSync(manifest, JSON.stringify({ scripts: {
      "changelog:full": "echo generated", "changelog:check": "true", "release:notes": original, writer,
    } }));
    const prepared = prepare();
    assert.equal(JSON.parse(prepared).scripts["release:notes"], "npm run writer" + preparedSuffix);
    assert.equal(JSON.parse(prepared).scripts.writer, writer);
    execFileSync(process.execPath, npmRunArgs("release:notes", "--silent"), { cwd: root, env });
    assert.equal(prepare(), prepared);
  }
});

test("Round GU prepend reports whitespace normalization as replacement", t => {
  const { root, env } = tracker();
  t.after(() => rmSync(root, scratchRemovalOptions));
  const path = join(root, "CHANGELOG.md");
  const receipt = join(root, "outputs");
  const clean = "# Changelog\n\n## 2026.1.1 - 2026-01-01\n\nRetained history.\n";
  const cli = ["--pm-root", ".agents/pm", "--pm-bin", pm, "--mode", "prepend", "--github-output"];
  for (const [body, action] of [[clean + "\n", "replaced"], [clean, "unchanged"]]) {
    writeFileSync(path, body);
    writeFileSync(receipt, "");
    assert.equal(runChangelog(cli, root, { ...env, GITHUB_OUTPUT: receipt }), 0);
    assert.equal(readFileSync(path, "utf8"), clean);
    const output = stepOutputs(readFileSync(receipt, "utf8"));
    assert.equal(output.action, action);
    assert.equal(output.changed, String(action === "replaced"));
  }
});

test("Round GU failed changelog creation leaves existing GitHub receipts intact", t => {
  const { root, env } = tracker();
  t.after(() => rmSync(root, scratchRemovalOptions));
  const receipt = join(root, "outputs");
  writeFileSync(receipt, "previous=value\n");
  const summary = join(root, "summary");
  writeFileSync(summary, "Previous summary\n");
  const cli = ["--pm-root", ".agents/pm", "--pm-bin", pm, "--include-empty", "--version", "2026.10.22",
    "--github-output", "--github-step-summary", "-o", "missing/CHANGELOG.md"];
  const receiptEnv = { ...env, GITHUB_OUTPUT: receipt, GITHUB_STEP_SUMMARY: summary };
  assert.throws(() => runChangelog(cli, root, receiptEnv), /missing.*expected real directory/);
  assert.equal(readFileSync(receipt, "utf8"), "previous=value\n");
  assert.equal(readFileSync(summary, "utf8"), "Previous summary\n");
  mkdirSync(join(root, "missing"));
  assert.throws(() => runChangelog(cli, root, { ...receiptEnv, GITHUB_OUTPUT: root }), /expected regular file/);
  assert.equal(existsSync(join(root, "missing", "CHANGELOG.md")), false);
  assert.equal(readFileSync(summary, "utf8"), "Previous summary\n");
  assert.equal(runChangelog(cli, root, receiptEnv), 0);
  const body = readFileSync(join(root, "missing", "CHANGELOG.md"), "utf8");
  const output = stepOutputs(readFileSync(receipt, "utf8"));
  assert.equal(output.previous, "value");
  assert.equal(output.action, "created");
  assert.equal(output.bytes, String(Buffer.byteLength(body)));
  assert.equal(readFileSync(summary, "utf8"), "Previous summary\n" + body);
});

test("Round GW configured forwarding delivers the renderer flag exactly once in either hook order", t => {
  const { root, env } = tracker();
  t.after(() => rmSync(root, scratchRemovalOptions));
  const manifest = join(root, "package.json");
  const prepare = resolve("scripts/prepare-release-changelog.ts");
  writeFileSync(join(root, "notes.mjs"), [
    'const flags = process.argv.slice(2).filter(arg => arg === "--include-empty");',
    'if (flags.length !== 1) process.exit(1);',
  ].join("\n"));
  for (const [changelog, notes] of [["caller", "writer"], ["writer", "caller"], ["caller", "caller"]]) {
    for (const suffix of ["", " -- --include-empty"]) {
      writeFileSync(manifest, JSON.stringify({ scripts: {
        caller: "npm run writer" + suffix, writer: "node notes.mjs", check: "true",
      } }));
      const releaseEnv = { ...env, CHANGELOG_SCRIPT: changelog, CHANGELOG_CHECK_SCRIPT: "check", NOTES_SCRIPT: notes };
      execFileSync(process.execPath, [prepare], { cwd: root, env: releaseEnv, stdio: "pipe" });
      const saved = readFileSync(manifest, "utf8");
      execFileSync(process.execPath, npmRunArgs("caller", "--silent"), { cwd: root, env: releaseEnv, stdio: "pipe" });
      execFileSync(process.execPath, [prepare], { cwd: root, env: releaseEnv, stdio: "pipe" });
      assert.equal(readFileSync(manifest, "utf8"), saved);
      const { scripts } = JSON.parse(saved);
      assert.equal(scripts.writer, "node notes.mjs" + (changelog === notes ? "" : " --include-empty"));
    }
  }
});

test("Round GY fixture tags use the last fallback pin", () => {
  const version = "2026.11.17";
  assert.equal(headingDay(version, []), "2026-11-17");
  assert.equal(headingDay(version, ["--date-fallback", "2026-11-16"]), "2026-11-16");
  assert.equal(headingDay(version, ["--date-fallback=2026-11-16", "--date-fallback", "2026-11-18"]), "2026-11-18");
  assert.equal(headingDay(version, ["--date-fallback", "2026-11-16", "--date-fallback=2026-11-18"]), "2026-11-18");
});

test("Round HA the fixture preserves option-shaped title operands", () => {
  const input = ["--title", "--date-fallback=2026-10-24", "--date-fallback", "2026-10-23"];
  assert.equal(headingDay("2026.10.22", input.slice(0, 2)), "2026-10-22");
  assert.equal(headingDay("2026.10.22", input), "2026-10-23");
  assert.deepEqual(restoreFixtureDatePolicy(input), ["--title", "--date-fallback=2026-10-24", "--date-from-version"]);
  const command = args("fixture", 'node generator --title "--include-empty" --include-empty');
  assert.deepEqual(withoutFixtureIncludeEmpty(command), ["--title", "--include-empty"]);
});

test("Round HA a staging cleanup error cannot undo committed receipts", t => {
  const root = mkdtempSync(join(temporaryRoot, "release-receipt-cleanup-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const changelog = join(root, "CHANGELOG.md");
  const summary = join(root, "summary");
  const output = join(root, "output");
  for (const file of [changelog, summary, output]) writeFileSync(file, "old\n");
  const realRemove = fs.rmSync;
  const sibling = mkdtempSync(join(root, ".release-output-"));
  writeFileSync(join(sibling, "sentinel"), "peer");
  const attempted: string[] = [];
  let failed: string | undefined;
  let failEveryCleanup = false;
  const cleanup = t.mock.method(fs, "rmSync", (path: string, options?: fs.RmOptions) => {
    if (path.includes(".release-output-")) {
      attempted.push(path);
      if (!failed || failEveryCleanup) {
        failed ??= path;
        throw Object.assign(new Error("EACCES cleanup fixture"), { code: "EACCES" });
      }
    }
    realRemove(path, options);
  });
  syncBuiltinESMExports();
  t.after(() => { cleanup.mock.restore(); syncBuiltinESMExports(); });
  assert.throws(() => writeFileWithReceipts(changelog, "new\n", append => append([
    { path: summary, text: "new\n" }, { path: output, text: "new\n" },
  ])), error => {
    assert.ok(error instanceof AggregateError);
    assert.match(error.message, /committed.*EACCES cleanup fixture/);
    assert.ok(error.message.includes(JSON.stringify(failed)));
    return true;
  });
  assert.ok(failed);
  assert.equal(attempted.length, 3);
  assert.equal(new Set(attempted).size, 3);
  assert.ok(existsSync(failed));
  assert.ok(attempted.slice(1).every(directory => !existsSync(directory)));
  assert.equal(readFileSync(changelog, "utf8"), "new\n");
  for (const file of [summary, output]) assert.equal(readFileSync(file, "utf8"), "old\nnew\n");
  const committed = [changelog, summary, output].map(file => ({
    bytes: readFileSync(file), stat: statSync(file, { bigint: true }),
  }));
  // Once permissions are restored, retry removal of the named directory only.
  realRemove(failed, scratchRemovalOptions);
  assert.equal(existsSync(failed), false);
  assert.equal(readFileSync(join(sibling, "sentinel"), "utf8"), "peer");
  for (const [index, file] of [changelog, summary, output].entries()) {
    const { bytes, stat } = committed[index];
    const current = statSync(file, { bigint: true });
    assert.deepEqual(readFileSync(file), bytes);
    assert.equal(current.ino, stat.ino);
    assert.equal(current.mtimeNs, stat.mtimeNs);
  }
  failEveryCleanup = true;
  attempted.length = 0;
  const rename = fs.renameSync;
  const failSecondReceipt = t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (to === output && String(from).endsWith(sep + "next")) {
      assert.equal(readFileSync(summary, "utf8"), "old\nnew\nretry\n");
      throw new Error("second receipt rename refused");
    }
    rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => writeFileWithReceipts(changelog, "retry\n", append => append([
      { path: summary, text: "retry\n" }, { path: output, text: "retry\n" },
    ])), /^Error: second receipt rename refused$/);
    assert.equal(attempted.length, 3);
  } finally {
    failSecondReceipt.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(readFileSync(changelog, "utf8"), "new\n");
  for (const file of [summary, output]) assert.equal(readFileSync(file, "utf8"), "old\nnew\n");
});

test("#476 receipt staging keeps a rollback backup even when other cleanup fails", t => {
  const root = mkdtempSync(join(temporaryRoot, "receipt-staging-backup-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const destination = join(root, "destination");
  const receipt = join(root, "receipt");
  writeFileSync(receipt, "original receipt");
  const error = new Error("receipt write refused");
  const later = join(root, "later");
  const restoration = new Error("receipt restoration refused");
  const rename = fs.renameSync;
  const remove = fs.rmSync;
  let backup: string | undefined;
  const attempted: string[] = [];
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (to === later) throw error;
    if (to === receipt && from.endsWith(sep + "previous")) {
      backup = from;
      throw restoration;
    }
    rename(from, to);
  });
  t.mock.method(fs, "rmSync", (path: string, options?: fs.RmOptions) => {
    if (path.includes(".release-output-")) {
      attempted.push(path);
      throw new Error("cleanup refused");
    }
    remove(path, options);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => writeFileWithReceipts(destination, "generated", append => {
      // Fail a later receipt while restoring the first receipt and the destination.
      append([{ path: receipt, text: "new receipt" }, { path: later, text: "late" }]);
    }), failure => {
      assert.ok(failure instanceof AggregateError);
      assert.equal(failure.errors[0], error);
      assert.equal(failure.errors[1], restoration);
      assert.match(failure.message, /Could not restore.*receipt restoration refused.*Original retained/);
      assert.ok(failure.message.includes(backup!));
      return true;
    });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.ok(backup);
  assert.equal(attempted.length, 2);
  assert.ok(!attempted.includes(dirname(backup)));
  assert.equal(readFileSync(backup, "utf8"), "original receipt");
  assert.equal(existsSync(destination), false);
});

test("#476 changelog and manifest commands report receipt staging failure after commit", t => {
  const { root, env } = tracker();
  t.after(() => rmSync(root, scratchRemovalOptions));
  const inject = join(root, "cleanup-fault.mjs");
  writeFileSync(inject, [
    'import fs from "node:fs";',
    'import { syncBuiltinESMExports } from "node:module";',
    'import { basename } from "node:path";',
    'const remove = fs.rmSync;',
    'fs.rmSync = (path, options) => {',
    '  if (basename(path).startsWith(".release-output-")) throw new Error("EACCES fixture");',
    '  remove(path, options);',
    '};',
    'syncBuiltinESMExports();',
  ].join("\n"));
  const summary = join(root, "summary");
  const output = join(root, "output");
  const changelog = join(root, "CHANGELOG.md");
  const common = { cwd: root, encoding: "utf8" as const };
  const writer = ["--pm-bin", pm, "--include-empty", "--version", "2026.10.22",
    "--github-output", "--github-step-summary", "--json"];
  const changelogScript = resolve("scripts/pm-changelog.ts");
  for (const flags of [writer, [...writer, "--stdout"]]) {
    writeFileSync(summary, "prior\n");
    writeFileSync(output, "previous=value\n");
    const result = spawnSync(process.execPath, ["--import", pathToFileURL(inject).href, changelogScript, ...flags], {
      ...common, env: { ...env, GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output },
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Release output and receipts committed.*EACCES fixture/);
    assert.equal(result.stdout, "");
    const body = readFileSync(changelog, "utf8");
    assert.match(body, /2026\.10\.22/);
    assert.equal(readFileSync(summary, "utf8"), "prior\n" + body);
    assert.equal(stepOutputs(readFileSync(output, "utf8")).output, changelog);
  }
  const audit = [changelogScript, "--pm-bin", pm, "--audit-evidence", "--github-step-summary", "--stdout"];
  const auditEnv = { ...common, env: { ...env, GITHUB_STEP_SUMMARY: summary } };
  const pristine = spawnSync(process.execPath, audit, auditEnv);
  const withFault = spawnSync(process.execPath, ["--import", pathToFileURL(inject).href, ...audit], auditEnv);
  assert.equal(pristine.status, 0, pristine.stderr);
  assert.equal(withFault.status, 0, withFault.stderr);
  assert.ok(pristine.stdout);
  assert.equal(withFault.stdout, pristine.stdout);

  const manifest = join(root, "package.json");
  const hook = "pm-changelog --release-version-from-package --date-from-version";
  writeFileSync(manifest, JSON.stringify({ name: "sample", version: "2026.11.22", scripts: {
    "changelog:full": hook, "changelog:check": hook + " --check", "release:notes": hook + " --stdout",
  } }));
  const prepare = resolve("scripts/prepare-release-changelog.ts");
  for (const name of ["changed-manifest-output", "unchanged-manifest-output"]) {
    const receipt = join(root, name);
    const result = spawnSync(process.execPath, ["--import", pathToFileURL(inject).href, prepare, receipt], {
      ...common, env: { ...releaseStepEnv(root, env, "2026-11-23"), npm_config_ignore_scripts: "true" },
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Release output and receipts committed.*EACCES fixture/);
    assert.match(JSON.parse(readFileSync(manifest, "utf8")).scripts["changelog:full"], /--date-fallback 2026-11-23 --include-empty/);
    assert.match(stepOutputs(readFileSync(receipt, "utf8")).npm_lifecycle_evidence, /^[a-f0-9]{64}$/);
  }
});

test("Round HA preparation refuses shell pipefail before editing the manifest", t => {
  const root = mkdtempSync(join(temporaryRoot, "release-hook-pipefail-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const manifest = join(root, "package.json");
  const command = "node notes.mjs";
  const env = isolatedNpmReleaseEnv(root, process.env);
  const unavailable = process.platform === "win32" ? "cmd.exe" : join(root, "dash");
  if (process.platform !== "win32") writeFileSync(unavailable, "#!/bin/sh\nexit 2\n", { mode: 0o755 });
  const prepare = (options: string, shell: string | undefined = unavailable, extra: NodeJS.ProcessEnv = {}, base = env) => {
    const source = JSON.stringify({ scripts: {
      "changelog:full": "# no changes", "changelog:check": "# no check", "release:notes": options + command,
    } });
    writeFileSync(manifest, source);
    return { source, result: spawnSync(process.execPath, [resolve("scripts/prepare-release-changelog.ts"), join(root, "outputs")], {
      cwd: root, env: { ...base, npm_config_script_shell: shell, ...extra }, encoding: "utf8",
    }) };
  };
  for (const setting of ["set -o pipefail; ", "set -euo pipefail; "]) {
    const { source, result } = prepare(setting);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /unsupported_construct:.*pipefail.*release:notes/);
    assert.equal(readFileSync(manifest, "utf8"), source);
    assert.equal(existsSync(join(root, "outputs")), false);
  }
  const blocked = join(root, "blocked");
  mkdirSync(blocked);
  writeFileSync(join(blocked, "npm"), "#!/bin/sh\nexit 2\n", { mode: 0o755 });
  writeFileSync(join(blocked, "npm.cmd"), "@exit /b 2\r\n");
  assert.match(prepare("set -o pipefail; ", unavailable, { PATH: [blocked, env.PATH].join(delimiter) }).result.stderr, /unsupported_construct:.*pipefail/);
  assert.equal(prepare("set -- -o pipefail; ").result.status, 0);
  assert.equal(prepare("set -u; ").result.status, 0);
  const unrecognized = prepare("set -o pipefail; ", "unsupported-shell", { RELEASE_NPM_SCRIPT_SHELL: "unsupported-shell" });
  assert.match(unrecognized.result.stderr, /unsupported_construct:.*pipefail/);
  const globalConfig = join(root, "global.npmrc");
  writeFileSync(globalConfig, "script-shell=" + (process.platform === "win32" ? fixtureScriptShell().replaceAll("\\", "/") : "/bin/bash") + "\n");
  const configured = { ...env, NPM_CONFIG_GLOBALCONFIG: globalConfig };
  const noOverride = { npm_config_script_shell: undefined };
  const fallback = isolatedNpmReleaseEnv(root, configured);
  delete fallback.npm_config_script_shell;
  assert.match(prepare("set -o pipefail; ", unavailable, noOverride, configured).result.stderr, /committed \.npmrc.*npm-script-shell/);
  const unconfigured = prepare("set -o pipefail; ", unavailable, noOverride, fallback);
  assert.match(unconfigured.result.stderr, /committed \.npmrc.*npm-script-shell/);
  if (process.platform !== "win32") {
    const bin = join(root, "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "bash"), "#!/bin/sh\nexit 2\n", { mode: 0o755 });
    const shadowed = prepare("set -o pipefail; ", "bash", { RELEASE_NPM_SCRIPT_SHELL: "bash" });
    assert.match(shadowed.result.stderr, /unsupported_construct:.*pipefail/);
    assert.equal(readFileSync(manifest, "utf8"), shadowed.source);
  }
  const shell = process.platform === "win32" ? fixtureScriptShell() : "/bin/bash";
  const bash = prepare("set -o pipefail; ", shell, { RELEASE_NPM_SCRIPT_SHELL: shell });
  assert.equal(bash.result.status, 0, bash.result.stderr);
  assert.match(readFileSync(manifest, "utf8"), /notes.mjs --include-empty/);
});

/** Isolate the prepare and release jobs while using real npm and a committed package tree. */
function pipefailReleaseFixture(t: TestContext) {
  const root = mkdtempSync(join(temporaryRoot, "release-durable-shell-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const day = "2026-10-24", manifest = join(root, "package.json");
  const env: NodeJS.ProcessEnv & { GITHUB_ENV: string } = {
    ...isolatedNpmReleaseEnv(root, process.env, day), NPM_PROJECT_PATH: root,
    GITHUB_ENV: join(root, "github-env"), RELEASE_NPM_SCRIPT_SHELL: "",
  };
  delete env.npm_config_script_shell;
  const source = JSON.stringify({ name: "fixture", version: "2026.10.23", scripts: {
    "export-shell": "echo npm_config_script_shell=/bin/bash >> \"$GITHUB_ENV\"",
    "changelog:full": "pm-changelog --date-from-version",
    "changelog:check": "pm-changelog --date-from-version --check",
    "release:notes": "set -o pipefail; pm-changelog --date-from-version --stdout",
  } });
  writeFileSync(manifest, source);
  writeFileSync(join(root, "CHANGELOG.md"), "");
  execFileSync("git", ["init", "-q"], { cwd: root, env });
  const commit = () => commitPreparedRelease(root, env, day + "T12:00:00Z");
  const node = (...argv: string[]) => spawnSync(process.execPath, argv, { cwd: root, env, encoding: "utf8" });
  const prepare = (overlay: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath,
    [resolve("scripts/prepare-release-changelog.ts"), env.GITHUB_OUTPUT!],
    { cwd: root, env: { ...env, ...overlay }, encoding: "utf8" });
  const verify = () => node(resolve("scripts/release-continuation.ts"), "heading-date");
  return { root, manifest, source, env, commit, node, prepare, verify };
}

test("a prepare-only GITHUB_ENV shell is refused before a release can request auto-merge", { skip: process.platform === "win32" }, t => {
  const f = pipefailReleaseFixture(t);
  f.commit();
  const exported = f.node(npmCli(), "run", "--silent", "export-shell");
  assert.equal(exported.status, 0, exported.stderr);
  const jobEnv = Object.fromEntries(readFileSync(f.env.GITHUB_ENV, "utf8").trim().split("\n").map(line => line.split("=")));
  assert.deepEqual(jobEnv, { npm_config_script_shell: "/bin/bash" });
  const rejected = f.prepare(jobEnv);
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.match(rejected.stderr, /pipefail.*release:notes.*committed \.npmrc.*npm-script-shell/);
  assert.equal(readFileSync(f.manifest, "utf8"), f.source);
  assert.equal(existsSync(f.env.GITHUB_OUTPUT!), false);
});

test("committed npmrc proves pipefail in both jobs while prepare-only edits are refused", { skip: process.platform === "win32" }, t => {
  const f = pipefailReleaseFixture(t);
  const npmrc = join(f.root, ".npmrc");
  const committed = "script-shell=/bin/bash\n";
  writeFileSync(npmrc, committed);
  execFileSync("git", ["add", "--", ".npmrc"], { cwd: f.root, env: f.env });
  f.commit();
  const preparation = f.prepare();
  assert.equal(preparation.status, 0, preparation.stderr);
  const verification = f.verify();
  assert.equal(verification.status, 0, verification.stderr);
  writeFileSync(npmrc, "script-shell=bash\n");
  for (const result of [f.prepare(), f.verify()]) {
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /pipefail.*committed \.npmrc/);
  }
  writeFileSync(npmrc, "script-shell=${FIXTURE_SHELL}\n");
  execFileSync("git", ["add", "--", ".npmrc"], { cwd: f.root, env: f.env });
  f.commit();
  const expanded = f.prepare({ FIXTURE_SHELL: "/bin/bash" });
  assert.equal(expanded.status, 1, expanded.stderr);
  assert.match(expanded.stderr, /pipefail.*committed \.npmrc/);
});

test("Round HC a summary-only stdout write can append without staging access", t => {
  const { root, env } = tracker();
  t.after(() => rmSync(root, scratchRemovalOptions));
  const path = join(root, "summary");
  writeFileSync(path, "prior");
  const realStage = fs.mkdtempSync;
  const mock = t.mock.method(fs, "mkdtempSync", (prefix: string) => {
    if (prefix.endsWith(".release-output-")) throw new Error("fixture denies staging access");
    return realStage(prefix);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const args = ["--pm-root", ".agents/pm", "--pm-bin", pm, "--include-empty", "--version", "2026.10.22", "--github-step-summary"];
  const receiptEnv = { ...env, GITHUB_STEP_SUMMARY: path };
  assert.equal(runChangelog([...args, "--stdout"], root, receiptEnv), 0);
  assert.match(readFileSync(path, "utf8"), /^prior# Changelog/);
  assert.throws(() => runChangelog(args, root, receiptEnv), /fixture denies staging access/);
  assert.equal(existsSync(join(root, "CHANGELOG.md")), false);
});

test("Round HC release receipts cannot alias the manifest or changelog", t => {
  const { root, env } = tracker();
  t.after(() => rmSync(root, scratchRemovalOptions));
  const path = join(root, "CHANGELOG.md");
  const alias = join(root, "alias");
  const summary = join(root, "summary");
  const original = "# Changelog\n";
  writeFileSync(path, original);
  writeFileSync(summary, "prior");
  const args = ["--pm-root", ".agents/pm", "--pm-bin", pm, "--include-empty", "--version", "2026.10.22", "--github-step-summary", "--github-output"];
  assert.equal(lstatSync(path).nlink, 1);
  const verifyAlias = (receipt: string, diagnostic: RegExp) => {
    assert.throws(() => runChangelog(args, root, { ...env, GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: receipt }), diagnostic);
    assert.throws(() => runChangelog(args, root, { ...env, GITHUB_STEP_SUMMARY: receipt, GITHUB_OUTPUT: summary }), diagnostic);
    assert.equal(readFileSync(path, "utf8"), original);
    assert.equal(readFileSync(receipt, "utf8"), original);
    assert.equal(readFileSync(summary, "utf8"), "prior");
  };
  verifyAlias(path, /same file/i);
  try { symlinkSync(path, alias, "file"); } catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
  }
  if (existsSync(alias)) {
    verifyAlias(alias, /alias.*symlink/i);
    assert.equal(lstatSync(alias).isSymbolicLink(), true);
  }
  assert.throws(() => runChangelog([...args, "--stdout", "--json"], root,
    { ...env, GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: path }), /same file/i);
  assert.equal(readFileSync(path, "utf8"), original);
  const manifest = join(root, "package.json");
  const manifestText = JSON.stringify({ scripts: { notes: "node notes.mjs", check: "true" } });
  writeFileSync(manifest, manifestText);
  const preparationEnv = { ...releaseStepEnv(root, env), CHANGELOG_SCRIPT: "notes", NOTES_SCRIPT: "notes", CHANGELOG_CHECK_SCRIPT: "check" };
  const prepare = (output: string) => spawnSync(process.execPath, [resolve("scripts/prepare-release-changelog.ts"), output],
    { cwd: root, env: preparationEnv, encoding: "utf8" });
  assert.throws(() => runChangelog(args, root, { ...env, GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: summary }), /same file|alias/i);
  const refused = prepare(manifest);
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /same file|alias/i);
  assert.equal(readFileSync(manifest, "utf8"), manifestText);
  const prepared = prepare(summary);
  assert.equal(prepared.status, 0, prepared.stderr);
  assert.match(readFileSync(summary, "utf8"), /^prior\nnpm_lifecycle=/);
  assert.match(JSON.parse(readFileSync(manifest, "utf8")).scripts.notes, /--include-empty/);
});

test("Round HC a dangling receipt symlink cannot become an alias after changelog creation", t => {
  const { root, env } = tracker();
  t.after(() => rmSync(root, scratchRemovalOptions));
  const release = join(root, "CHANGELOG.md");
  const receipt = join(root, "step-summary");
  try { symlinkSync("CHANGELOG.md", receipt, "file"); } catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    return t.skip("Windows symlink creation requires privilege");
  }
  const args = ["--pm-root", ".agents/pm", "--pm-bin", pm, "--include-empty", "--version", "2026.10.22", "--github-step-summary"];
  assert.throws(() => runChangelog(args, root, { ...env, GITHUB_STEP_SUMMARY: receipt }), /step-summary.*symlink/i);
  assert.equal(existsSync(release), false);
  assert.equal(lstatSync(receipt).isSymbolicLink(), true);
  const second = join(root, "another-receipt");
  symlinkSync("step-summary", second, "file");
  rmSync(receipt);
  symlinkSync("another-receipt", receipt, "file");
  assert.throws(() => runChangelog(args, root, { ...env, GITHUB_STEP_SUMMARY: receipt }), /step-summary.*symlink/i);
  assert.equal(existsSync(release), false);
});

test("Round HC output receipts separate an unterminated record and summary appends raw bytes", t => {
  const { root, env } = tracker();
  t.after(() => rmSync(root, scratchRemovalOptions));
  const output = join(root, "output");
  const summary = join(root, "summary");
  const args = ["--pm-root", ".agents/pm", "--pm-bin", pm, "--include-empty", "--version", "2026.10.22", "--github-step-summary", "--github-output"];
  for (const ending of ["", "\n", "\r\n"]) {
    writeFileSync(output, "previous=value" + ending);
    writeFileSync(summary, "raw");
    assert.equal(runChangelog(args, root, { ...env, GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output }), 0);
    assert.match(readFileSync(output, "utf8"), /^previous=value\r?\noutput=/);
    assert.match(readFileSync(summary, "utf8"), /^raw# Changelog/);
  }
  writeFileSync(output, "previous=value");
  const result = execFileSync(process.execPath, [resolve("scripts/pm-changelog.ts"), ...args.filter(arg => arg !== "--github-step-summary"),
    "--stdout", "--json"], { cwd: root, env: { ...env, GITHUB_OUTPUT: output }, encoding: "utf8" });
  const report = JSON.parse(result);
  assert.equal(report.output, join(root, "CHANGELOG.md"));
  const records = stepOutputs(readFileSync(output, "utf8"));
  assert.equal(records.previous, "value");
  assert.equal(records.output, report.output);
  assert.equal(records.action, report.action);
  assert.equal(records.bytes, String(report.bytes));
});

test("Round HC fixture argument quoting preserves literal titles with Windows path separators", () => {
  const original = path.sep;
  try {
    Object.defineProperty(path, "sep", { value: win32.sep });
    syncBuiltinESMExports();
    assert.equal(sep, win32.sep);
    const title = "API\\CLI";
    assert.deepEqual(args("fixture", "node generator --title " + quoteFixtureArgument(title)), ["--title", title]);
    const localPm = "./node_modules/.bin/pm";
    assert.deepEqual(args("fixture", "node generator --title " + localPm + " --pm-bin " + localPm),
      ["--title", localPm, "--pm-bin", pm]);
    assert.deepEqual(args("fixture", "node generator --pm-bin=" + localPm, "path/to/pm"),
      ["--pm-bin=path/to/pm"]);
  } finally {
    Object.defineProperty(path, "sep", { value: original });
    syncBuiltinESMExports();
  }
});

test("Round HE receipt writes refuse a dangling changelog symlink before staging", t => {
  const root = mkdtempSync(join(temporaryRoot, "release-receipt-link-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const changelog = join(root, "CHANGELOG.md");
  const target = join(root, "docs", "CHANGELOG.md");
  mkdirSync(dirname(target));
  try { symlinkSync(join("docs", "CHANGELOG.md"), changelog, "file"); } catch (error) {
    if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") return t.skip("file symlinks require privileges");
    throw error;
  }
  let called = false;
  for (const contents of ["candidate\n", "committed\n"]) {
    assert.throws(() => writeFileWithReceipts(changelog, contents, () => { called = true; }), /CHANGELOG.md.*symlink/);
    assert.equal(lstatSync(changelog).isSymbolicLink(), true);
    assert.equal(existsSync(target), false);
    assert.equal(called, false);
  }
});

test("Round HE receipt name collisions are refused before the changelog is installed", t => {
  const { root, env } = tracker();
  t.after(() => rmSync(root, scratchRemovalOptions));
  const changelog = join(root, "CHANGELOG.md");
  const alias = join(root, "changelog.md");
  const summary = join(root, "summary.md");
  const summaryAlias = join(root, "Summary.md");
  const args = ["--pm-root", ".agents/pm", "--pm-bin", pm, "--include-empty", "--version", "2026.10.22", "--github-step-summary", "--github-output"];
  assert.throws(() => runChangelog(args, root, { ...env, GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: summaryAlias }), /same file/);
  assert.equal(existsSync(changelog), false);
  assert.equal(existsSync(summary), false);
  writeFileSync(summary, "prior");
  assert.throws(() => runChangelog(args, root, { ...env, GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: alias }), /same file/);
  assert.equal(existsSync(changelog), false);
  assert.equal(readFileSync(summary, "utf8"), "prior");
  const distinct = join(root, "output");
  assert.equal(runChangelog(args, root, { ...env, GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: distinct }), 0);
  assert.match(readFileSync(changelog, "utf8"), /^# Changelog/);
  assert.match(readFileSync(distinct, "utf8"), /action=created/);
});

test("HF prepend checks links in the retained title", t => {
  const { root, env } = tracker();
  t.after(() => rmSync(root, scratchRemovalOptions));
  const file = join(root, "CHANGELOG.md");
  const base = "https://example.invalid/tracker";
  const args = ["--pm-root", ".agents/pm", "--pm-bin", pm, "--include-empty", "--version", "2026.10.22", "--item-url-base", base];
  const title = "[dropped](" + base + "/missing.toon)";
  const history = "# Retained\n\n## Older\n\nHistory.\n";
  for (const mode of [["--mode=prepend"], ["--mode", "prepend"]]) {
    writeFileSync(file, history);
    assert.equal(runChangelog([...args, ...mode, "--check-links", "--title", title], root, env), 0);
    assert.doesNotMatch(readFileSync(file, "utf8"), /missing.toon/);
    assert.throws(() => runChangelog([...args, "--check-links", "--title", title], root, env), /missing.toon/);
  }
  const prior = readFileSync(file, "utf8");
  assert.throws(() => runChangelog([...args.slice(0, -2), "--mode=prepend", "--check-links"], root, env), /requires --item-url-base/);
  assert.equal(readFileSync(file, "utf8"), prior);
});

test("HF step summary receives Markdown with either stdout format", t => {
  const { root, env } = tracker();
  t.after(() => rmSync(root, scratchRemovalOptions));
  const summary = join(root, "summary");
  const args = ["--pm-root", ".agents/pm", "--pm-bin", pm, "--include-empty", "--version", "2026.10.22"];
  for (const extra of [[], ["--json"]]) {
    writeFileSync(summary, "prior\n");
    const stdout = execFileSync(process.execPath, [resolve("scripts/pm-changelog.ts"), ...args, "--mode", "prepend", "--stdout", "--github-step-summary", ...extra],
      { cwd: root, env: { ...env, GITHUB_STEP_SUMMARY: summary }, encoding: "utf8" });
    assert.equal(readFileSync(summary, "utf8"), "prior\n" + (extra.length ? JSON.parse(stdout).markdown : stdout));
  }
  writeFileSync(summary, "prior\n");
  const structured = execFileSync(process.execPath, [resolve("scripts/pm-changelog.ts"), ...args, "--stdout", "--changelog-json", "--github-step-summary"],
    { cwd: root, env: { ...env, GITHUB_STEP_SUMMARY: summary }, encoding: "utf8" });
  assert.doesNotThrow(() => JSON.parse(structured));
  assert.equal(readFileSync(summary, "utf8"), "prior\n");
});

test("HF receipts reject independent hard links without modifying either name", t => {
  const root = mkdtempSync(join(temporaryRoot, "receipt-path-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const file = join(root, "CHANGELOG.md");
  let receipts = 0;
  const write = (target: string) => writeFileWithReceipts(target, "new", () => { receipts++; });
  assert.throws(() => writeFileWithReceipts(file, "new", () => { throw new Error("receipt delivery failed"); }), /receipt delivery failed/);
  assert.equal(existsSync(file), false);
  writeFileSync(file, "old");
  const link = join(root, "release-notes.md");
  linkSync(file, link);
  assert.throws(() => write(file), /CHANGELOG.md.*link/i);
  assert.equal(readFileSync(link, "utf8"), "old");
  assert.equal(lstatSync(file).nlink, 2);
  rmSync(link);
  assert.equal(receipts, 0);
  write(file);
  assert.equal(receipts, 1);
});

test("HF directory symlinks before dot-dot and dangling targets refuse every receipt", t => {
  const root = mkdtempSync(join(temporaryRoot, "receipt-directory-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const file = join(root, "CHANGELOG.md");
  const sent: string[] = [];
  const write = (target: string) => writeFileWithReceipts(target, "new", () => { sent.push(target); });
  mkdirSync(join(root, "docs", "deep"), { recursive: true });
  symlinkSync(join(root, "docs", "deep"), join(root, "jump"), "junction");
  const dotted = join(root, "jump") + sep + ".." + sep + "notes.md";
  assert.throws(() => write(dotted), /jump.*symlink/i);
  assert.throws(() => write(dotted.replace("jump" + sep, "jump" + sep + sep)), /jump.*symlink/i);
  assert.equal(existsSync(join(root, "notes.md")), false);
  assert.equal(existsSync(join(root, "docs", "notes.md")), false);
  try { symlinkSync("jump/../notes.md", file, "file"); } catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
  }
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
    assert.throws(() => write(file), /CHANGELOG.md.*symlink/);
    assert.equal(existsSync(join(root, "notes.md")), false);
    assert.equal(existsSync(join(root, "docs", "notes.md")), false);
    rmSync(file);
  }
  assert.deepEqual(sent, []);
  write(file);
  assert.equal(readFileSync(file, "utf8"), "new");
  assert.deepEqual(sent, [file]);
});

test("Round HG direct changelog writes require a plain single-link path", t => {
  const { root, env } = tracker();
  t.after(() => rmSync(root, scratchRemovalOptions));
  const file = join(root, "CHANGELOG.md");
  const linked = join(root, "linked.md");
  const original = "# Before\n";
  writeFileSync(file, original);
  const args = ["--include-empty", "--version", "2026.10.22", "--pm-bin", pm];
  linkSync(file, linked);
  assert.throws(() => runChangelog(args, root, env), /CHANGELOG.md.*multiple hard links/);
  assert.equal(readFileSync(file, "utf8"), original);
  assert.equal(readFileSync(linked, "utf8"), original);
  rmSync(linked);
  try { symlinkSync(file, linked, "file"); } catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
  }
  if (existsSync(linked)) {
    assert.throws(() => runChangelog([...args, "--output", linked], root, env), /linked.md.*symlink/);
    assert.equal(readFileSync(file, "utf8"), original);
  }
  const directory = join(root, "docs");
  const alias = join(root, "shortcut");
  mkdirSync(directory);
  symlinkSync(directory, alias, "junction");
  const throughAlias = alias + sep + ".." + sep + "CHANGELOG.md";
  assert.throws(() => runChangelog([...args, "--output", throughAlias], root, env), /shortcut.*symlink/);
  assert.equal(readFileSync(file, "utf8"), original);
  assert.equal(runChangelog(args, root, env), 0);
  assert.match(readFileSync(file, "utf8"), /^# Changelog/);
});

test("Round HG manifest preparation without a receipt guards the destination", t => {
  const root = mkdtempSync(join(temporaryRoot, "release-manifest-path-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const file = join(root, "package.json");
  const original = JSON.stringify({ scripts: { notes: "node notes.mjs", check: "true" } });
  const previous = join(root, "previous.json");
  writeFileSync(previous, original);
  const env = { ...releaseStepEnv(root, process.env), CHANGELOG_SCRIPT: "notes", CHANGELOG_CHECK_SCRIPT: "check", NOTES_SCRIPT: "notes" };
  const prepare = () => spawnSync(process.execPath, [resolve("scripts/prepare-release-changelog.ts")], { cwd: root, env, encoding: "utf8" });
  linkSync(previous, file);
  const hardlink = prepare();
  assert.equal(hardlink.status, 1, hardlink.stdout + hardlink.stderr);
  assert.match(hardlink.stderr, /package.json.*multiple hard links/);
  assert.equal(readFileSync(previous, "utf8"), original);
  rmSync(file);
  try { symlinkSync(previous, file, "file"); } catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
  }
  if (existsSync(file)) {
    const symlink = prepare();
    assert.equal(symlink.status, 1, symlink.stdout + symlink.stderr);
    assert.match(symlink.stderr, /package.json.*symlink/);
    assert.equal(readFileSync(previous, "utf8"), original);
    rmSync(file);
  }
  writeFileSync(file, original);
  const accepted = prepare();
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(readFileSync(file, "utf8"), /notes.mjs --include-empty/);
});

test("Round HG compact text reports are appended before stdout and leave the changelog intact", t => {
  const { root, env } = tracker();
  t.after(() => rmSync(root, scratchRemovalOptions));
  const summary = join(root, "summary");
  const changelog = join(root, "CHANGELOG.md");
  writeFileSync(summary, "prior\n");
  writeFileSync(changelog, "# Prior\n");
  const options = { cwd: root, env, encoding: "utf8" as const };
  execFileSync(process.execPath, [pm, "create", "task", "Fixture compact report", "--id", "sample-compact"], options);
  const args = [resolve("scripts/pm-changelog.ts"), "--pm-bin", pm, "--summary", "--status", "open", "--stdout"];
  const report = (flags: string[], receiptPath = summary) => spawnSync(process.execPath, [...args, ...flags],
    { cwd: root, env: { ...env, GITHUB_STEP_SUMMARY: receiptPath }, encoding: "utf8" });
  const plain = report([]);
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /Fixture compact report/);
  assert.equal(readFileSync(summary, "utf8"), "prior\n");
  const append = report(["--github-step-summary"]);
  assert.equal(append.status, 0, append.stderr);
  assert.equal(append.stdout, plain.stdout);
  const appended = "prior\n" + plain.stdout;
  assert.equal(readFileSync(summary, "utf8"), appended);
  for (const options of [["--format=json"], ["--audit-evidence"]]) {
    const structured = report(["--github-step-summary", ...options]);
    assert.equal(structured.status, 0, structured.stderr);
    assert.equal(readFileSync(summary, "utf8"), appended, options.join(" "));
  }
  const refused = report(["--github-step-summary"], changelog);
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /same file/);
  assert.equal(refused.stdout, "");
  assert.equal(readFileSync(changelog, "utf8"), "# Prior\n");
});

test("Round HG a release date flag passed through pm-arg is refused by the pinned PM CLI", t => {
  const { root, env } = tracker();
  t.after(() => rmSync(root, scratchRemovalOptions));
  const direct = ["--stdout", "--pm-bin", pm];
  assert.throws(() => runChangelog([...direct, "--pm-arg", "--date-from-version"], root, env), /unknown_option/);
  assert.equal(runChangelog([...direct, "--pm-arg", "--output-budget", "--pm-arg", "unbounded"], root, env), 0);
  assert.equal(existsSync(join(root, "CHANGELOG.md")), false);
});

test("Round HG workspace shell probes and shell changes fail closed with npm", { skip: process.platform === "win32" }, t => {
  const root = mkdtempSync(join(temporaryRoot, "release-shell-policy-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const child = join(root, "child");
  mkdirSync(child);
  const unsupported = join(root, "no-pipefail");
  writeFileSync(unsupported, "#!/bin/sh\ncase \"$*\" in *pipefail*) echo 'pipefail unsupported' >&2; exit 2;; esac\nexec sh \"$@\"\n",
    { mode: 0o755 });
  const notes = "set -o pipefail; echo notes";
  writeFileSync(join(child, "package.json"), JSON.stringify({ name: "fixture-child", scripts: { notes, check: "true" } }));
  const full = `npm config set --location=project script-shell ${quoteFixtureArgument(unsupported)}`;
  const project = (workspaces?: string[]) => JSON.stringify({ name: "fixture", workspaces, scripts: { full, notes, steady: "echo notes" } });
  writeFileSync(join(root, "package.json"), project(["child"]));
  const npmrc = join(root, ".npmrc");
  const gitShell = execFileSync("bash", ["-c", "command -v bash"], { encoding: "utf8" }).trim();
  writeFileSync(npmrc, `script-shell=${gitShell}\n`);
  const env = isolatedNpmReleaseEnv(root, process.env);
  delete env.npm_config_script_shell;
  const npm = (cwd: string, ...args: string[]) =>
    spawnSync(process.execPath, [npmCli(), ...args], { cwd, env, encoding: "utf8" });
  assert.match(npm(child, "run", "--silent", "notes").stdout, /^notes/m);
  assert.match(npm(child, "config", "get", "script-shell").stderr, /ENOWORKSPACES/);
  const prepare = spawnSync(process.execPath, [resolve("scripts/prepare-release-changelog.ts")],
    { cwd: child, env: { ...env, CHANGELOG_SCRIPT: "notes", CHANGELOG_CHECK_SCRIPT: "check", NOTES_SCRIPT: "notes" }, encoding: "utf8" });
  assert.equal(prepare.status, 1, prepare.stdout + prepare.stderr);
  assert.match(prepare.stderr, /release_hook_unsupported_construct:.*pipefail.*notes/);
  writeFileSync(join(root, "package.json"), project());
  const before = npm(root, "run", "--silent", "notes");
  assert.equal(before.status, 0, before.stderr);
  const setShell = npm(root, "run", "--silent", "full");
  assert.equal(setShell.status, 0, setShell.stderr);
  const after = npm(root, "run", "--silent", "notes");
  assert.equal(after.status, 2, after.stderr);
  assert.match(after.stderr, /pipefail unsupported/);
  assert.equal(npm(root, "run", "--silent", "steady").stdout.trim(), "notes");
});


test("#359 help bypasses the structured report decoder and file preparation", t => {
  const root = mkdtempSync(join(temporaryRoot, "changelog-help-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const cli = resolve("scripts/pm-changelog.ts");
  for (const spelling of ["--help", "-h"]) {
    const result = spawnSync(process.execPath, [cli, "--stdout", "--json", spelling], { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^Usage:/m);
    assert.equal(existsSync(join(root, "CHANGELOG.md")), false);
  }
});

test("#359 structured file output in prepend mode replaces stale bytes and checks the result", t => {
  const { root, env } = tracker();
  t.after(() => rmSync(root, scratchRemovalOptions));
  const output = join(root, "preview.json");
  const stale = '{"releases":[]}\n';
  const base = ["--pm-root", ".agents/pm", "--pm-bin", pm, "--version", "2026.10.22", "--include-empty", "--output", "preview.json"];
  for (const mode of [["--mode=prepend"], ["--mode", "prepend"]]) {
    const flags = [...base, ...mode, "--changelog-json"];
    writeFileSync(output, stale);
    assert.equal(runChangelog([...flags, "--check"], root, env), 1);
    assert.equal(readFileSync(output, "utf8"), stale);
    assert.equal(runChangelog(flags, root, env), 0);
    const result = JSON.parse(readFileSync(output, "utf8"));
    assert.notDeepEqual(result, JSON.parse(stale));
    assert.equal(runChangelog([...flags, "--check"], root, env), 0);
  }
});

test("#359 an output path with a line break is refused before any write", { skip: process.platform === "win32" }, t => {
  const { root, env } = tracker();
  t.after(() => rmSync(root, scratchRemovalOptions));
  const receipt = join(root, "receipt");
  writeFileSync(receipt, "old\n");
  const flags = ["--pm-root", ".agents/pm", "--pm-bin", pm, "--version", "2026.10.22", "--include-empty", "--github-output"];
  for (const name of ["preview\nnotes.md", "preview\rnotes.md"]) {
    assert.throws(() => runChangelog([...flags, "--output", name], root, { ...env, GITHUB_OUTPUT: receipt }), /output path without line breaks/);
    assert.equal(existsSync(join(root, name)), false);
    assert.equal(readFileSync(receipt, "utf8"), "old\n");
  }
  const ordinary = "preview=notes.md";
  assert.equal(runChangelog([...flags, "--output", ordinary], root, { ...env, GITHUB_OUTPUT: receipt }), 0);
  assert.match(readFileSync(receipt, "utf8"), /^output=.*preview=notes\.md$/m);
});

test("#359 receipt preflight refuses a second name for the same single-link file", t => {
  const root = mkdtempSync(join(temporaryRoot, "receipt-alias-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const first = join(root, "release-output"), alias = join(root, "REL-OU~1");
  writeFileSync(first, "old");
  writeFileSync(alias, "old");
  assert.doesNotThrow(() => assertDistinctReleaseReceipt(first, alias));
  const lstat = fs.lstatSync;
  const aliasStat = t.mock.method(fs, "lstatSync", (path: string, ...args: Parameters<typeof fs.lstatSync> extends [unknown, ...infer Rest] ? Rest : never) =>
    lstat(path === alias ? first : path, ...args));
  syncBuiltinESMExports();
  try { assert.throws(() => assertDistinctReleaseReceipt(first, alias), /same file/); }
  finally { aliasStat.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(readFileSync(first, "utf8"), "old");
});

test("#359 a failed receipt rollback names both failures and preserves previous bytes", t => {
  const root = mkdtempSync(join(temporaryRoot, "receipt-recovery-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const target = join(root, "release-output");
  writeFileSync(target, "old");
  const rename = fs.renameSync;
  let backup: string | undefined;
  const restore = t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (to === target && String(from).endsWith(sep + "previous")) {
      backup = from;
      throw new Error("restore fixture error");
    }
    rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => writeFileWithReceipts(target, "new", () => { throw new Error("receipt fixture error"); }), (error: unknown) =>
      error instanceof AggregateError && /receipt fixture error.*restore fixture error/.test(error.message) && error.message.includes(backup!));
  } finally { restore.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(readFileSync(backup!, "utf8"), "old");
  assert.equal(readFileSync(target, "utf8"), "new");
});


test("#359 a failed receipt rollback does not claim a backup for a new file", t => {
  const root = mkdtempSync(join(temporaryRoot, "receipt-recovery-new-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const target = join(root, "new-output");
  const remove = fs.rmSync;
  const failingRemove = t.mock.method(fs, "rmSync", (path: string, options?: fs.RmOptions) => {
    if (path === target) throw new Error("remove fixture error");
    remove(path, options);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => writeFileWithReceipts(target, "new", () => { throw new Error("receipt fixture error"); }), (error: unknown) =>
      error instanceof AggregateError && /receipt fixture error.*remove fixture error/.test(error.message) && !error.message.includes("Original retained"));
  } finally { failingRemove.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(readFileSync(target, "utf8"), "new");
});
