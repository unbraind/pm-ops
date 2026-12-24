/** Compare the release renderer's state proofs with Bash on generated shell lists. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { includeEmptyCustomHook, visitChangelogScriptCommands } from "../release-changelog-options.ts";
import { spawnSync } from "../subprocess.ts";

const marker = "pm-changelog --stdout";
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
  const scripts = new Set(effects.flatMap(change => [
    `{ eval '${change}'; } | head; ${marker}`,
    `{ eval '${change}'; ${marker}; } | head`,
    `{ ${marker}; eval '${change}'; } | head`,
    `eval '{ ${change}; } | head'; ${marker}`,
    `eval '${change}'; ${marker}`,
  ]));
  while (scripts.size < count) {
    let source = marker;
    const levels = 1 + pick(4);
    for (let level = 0; level < levels; level++) {
      let other = effect();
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
): ParserProbe {
  try {
    include(source + "; npm run --if-present missing", new Map(), true);
    let visible = false;
    visit(new Map([["notes", source]]), command => {
      if (command.effective.some(token => token.value === "pm-changelog") && command.stdoutVisible) visible = true;
    }, ["notes"], undefined, undefined, { lifecycle: true, mainOnly: true, unconditionalOutput: true });
    return visible ? { verdict: "proved", observation: visibleFromProject } : { verdict: "unproved", reason: "marker not proved visible and reachable" };
  } catch (error) {
    return { verdict: "unproved", reason: (error as Error).message };
  }
}

// Proof bits for the same corpus prefix with origin/main at d980bb6.
const mainProof = "111111111100000000000000000000000000000001000000000000000000000000000000000000000000010000000000";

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
  printf '%s\\n' state-marker
}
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
