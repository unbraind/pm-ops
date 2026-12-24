/** Compare the release renderer's state proofs with Bash on generated shell lists. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { changelogArguments, includeEmptyCustomHook, visitChangelogScriptCommands } from "../release-changelog-options.ts";
import { releaseHookCommand } from "../shell-scan.ts";
import { spawnSync } from "../subprocess.ts";

const marker = "pm-changelog --stdout";
const custom = "node notes.js --include-empty";
const markers = [marker, "npm run inner", custom];
const diagnostics = ["echo pm-changelog", "printf %s 'npm run inner'", "echo 'node notes.js'"];
const effects = ["cd docs", "exit 0", "exec true", "exec >/dev/null"];
const wrappers = ["group", "subshell", "if", "for", "eval", "cat", "head"] as const;

/** Produce repeatable, distinct scripts with one marker and up to four levels of composition. */
export function shellStateScripts(count: number): string[] {
  let seed = 0x5540397;
  const pick = (size: number) => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) % size;
  };
  const wrap = (source: string, kind: typeof wrappers[number]): string => {
    switch (kind) {
      case "group": return `{ ${source}; }`;
      case "subshell": return `( ${source} )`;
      case "if": return `if true; then ${source}; fi`;
      case "for": return `for turn in once; do ${source}; done`;
      case "eval": return "eval '" + source.replaceAll("'", "'\\''") + "'";
      default: return `{ ${source}; } | ${kind}`;
    }
  };
  const effect = () => effects[pick(effects.length)];
  // Exercise every effect in both directions across a pipeline boundary first.
  const scripts = new Set(markers.flatMap(render => effects.flatMap(change => [
    `{ eval '${change}'; } | head; ${render}`,
    `{ eval '${change}'; ${render}; } | head`,
    `{ ${render}; eval '${change}'; } | head`,
    `eval '{ ${change}; } | head'; ${render}`,
    `eval '${change}'; ${render}`,
  ])));
  while (scripts.size < count) {
    let source = markers[pick(markers.length)];
    const levels = 1 + pick(4);
    for (let level = 0; level < levels; level++) {
      let other = pick(4) === 0 ? diagnostics[pick(diagnostics.length)] : effect();
      const depth = pick(4);
      for (let nesting = 0; nesting < depth; nesting++) other = wrap(other, wrappers[pick(wrappers.length)]);
      const order = pick(3);
      if (order === 0) source = other + "; " + source;
      if (order === 1) source += "; " + other;
      source = wrap(source, wrappers[pick(wrappers.length)]);
    }
    if (pick(2)) source += "; " + wrap(effect(), wrappers[pick(wrappers.length)]);
    scripts.add(source);
  }
  return [...scripts].slice(0, count);
}

type Observation = { reached: false } | { reached: true; originalDirectory: boolean; visible: boolean };
const visibleFromProject = { reached: true, originalDirectory: true, visible: true } as const;
type ParserProbe = { verdict: "proved"; observation: typeof visibleFromProject } | { verdict: "unproved"; reason: string };

/** Ask the real renderer and its context scanner whether they prove a visible project-local marker. */
export function shellStateProof(
  source: string, include = includeEmptyCustomHook, visit = visitChangelogScriptCommands,
  readCommand = releaseHookCommand, readGenerator = changelogArguments,
): ParserProbe {
  try {
    const scripts = new Map([["inner", marker]]);
    if (source.includes(custom)) {
      // Check that preparation puts the flag on the actual marker, rather than
      // accepting the script because it selected a different command.
      if (include(source.replace(custom, "node notes.js"), scripts, true) !== source) {
        return { verdict: "unproved", reason: "custom marker not selected as the renderer" };
      }
    } else include(source, scripts, true);
    let visible = false;
    scripts.set("notes", source);
    visit(scripts, command => {
      if (!command.stdoutVisible) return;
      const argv = readCommand(command.effective);
      if (argv?.[0]?.value === "npm" && argv[1]?.value === "run" && argv[2]?.value === "inner") {
        readGenerator(command.effective, command.names, command.name);
      }
      if ((argv?.[0]?.value === "pm-changelog" && readGenerator(command.effective, command.names, command.name)) ||
        (argv?.[0]?.value === "node" && argv[1]?.value === "notes.js")) visible = true;
    }, ["notes"], undefined, undefined, { lifecycle: true, mainOnly: true, unconditionalOutput: true });
    return visible ? { verdict: "proved", observation: visibleFromProject } : { verdict: "unproved", reason: "marker not proved visible and reachable" };
  } catch (error) {
    return { verdict: "unproved", reason: (error as Error).message };
  }
}

// Proof bits for the same corpus prefix with origin/main at d980bb6.
const mainProof = "111111111100000000001111111111000000000010011100110000000000000000000000000000000010000000100000";

test("#397 seeded renderer proofs agree with Bash process state", t => {
  const bash = spawnSync("bash", ["--version"]);
  if (bash.error && "code" in bash.error && bash.error.code === "ENOENT") return t.skip("Bash is unavailable");
  assert.equal(bash.status, 0);
  const scripts = [
    ...shellStateScripts(mainProof.length),
    ...effects.map(change => `{ eval '${change}'; { ${marker}; } | head; } | head`),
  ];
  const observations = bashShellStates(scripts);
  for (const [index, source] of scripts.entries()) {
    const observed = observations[index];
    const proof = shellStateProof(source);
    if (proof.verdict === "proved") assert.deepEqual(proof.observation, observed, source);
    if (mainProof[index] === "1" && observed.reached && observed.originalDirectory && observed.visible) {
      assert.equal(proof.verdict, "proved", source + "\n" + (proof.verdict === "unproved" ? proof.reason : ""));
    }
  }
});

test("#397 eval state reaches delegated and custom renderers but ignores literal diagnostic output", () => {
  for (const render of markers.slice(1)) {
    assert.throws(() => includeEmptyCustomHook(`{ eval 'exec true'; ${render}; } | head`,
      new Map([["inner", marker]]), true), /exec replaces the shell/u);
  }
  assert.throws(() => includeEmptyCustomHook("cd docs; node notes.js --include-empty", new Map(), true), /context change cd/u);
  assert.doesNotThrow(() => includeEmptyCustomHook("eval '{ cd docs; echo pm-changelog; } | head'", new Map(), true));
});

/** Run Bash with a side channel for reachability and a separate witness on inherited stdout. */
export function bashShellStates(scripts: readonly string[]): Observation[] {
  const root = mkdtempSync(join(tmpdir(), "pm-ops-shell-state-"));
  const log = join(root, "marker");
  mkdirSync(join(root, "docs"));
  try {
    return scripts.map(source => {
      const probe = `marker_root=$PWD marker_log=$PWD/marker
exec 8>&1
pm-changelog() {
  printf '%s\\n' "$PWD" > "$marker_log"
  if [[ "$PWD" == "$marker_root" ]]; then printf '%s\\n' project >> "$marker_log"; fi
  if [[ /dev/fd/1 -ef /dev/fd/8 ]]; then printf '%s\\n' original >> "$marker_log"; fi
  printf '\\n%s\\n' state-marker
}
npm() { if [[ "$*" == "run inner" ]]; then pm-changelog; fi; }
node() { if [[ "$*" == "notes.js --include-empty" ]]; then pm-changelog; fi; }
: > "$marker_log"
`;
      const run = spawnSync("bash", ["--noprofile", "--norc", "-c", probe + source], {
        cwd: root, env: { PATH: process.env.PATH, LC_ALL: "C" }, encoding: "utf8", timeout: 5000,
      });
      assert.equal(run.error, undefined, source);
      assert.notEqual(run.status, 2, source + "\n" + run.stderr);
      const [directory, ...state] = readFileSync(log, "utf8").trim().split("\n");
      if (!directory) return { reached: false };
      const visible = run.stdout.split("\n").includes("state-marker");
      if (state.includes("original")) assert.ok(visible, source);
      return { reached: true, originalDirectory: state.includes("project"), visible };
    });
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}
