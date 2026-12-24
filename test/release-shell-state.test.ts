/** Compare release-hook decisions with the recorded main baseline. */
import assert from "node:assert/strict";
import test from "node:test";
import { includeEmptyCustomHook, includeEmptyForwardedGenerators } from "../release-changelog-options.ts";

const marker = "pm-changelog --stdout";
const custom = "node notes.js --include-empty";
const markers = [marker, "npm run inner", custom, "npm exec -- pm-changelog --stdout"];
const diagnostics = ["echo pm-changelog", "printf %s 'npm run inner'", "echo ready >&2"];
/** Spelling changes this branch is permitted to make to hook verdicts. */
export const execSpellings = ['exec "-laname\npart" true', 'exec "-laname\npart" 3>/dev/null'];
const effects = ["cd docs", "false && cd docs", "exit 0", "exec true", "exec >/dev/null", "builtin exec >/dev/null", ...execSpellings];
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

/** Record preparation and audit outcomes without executing the generated script. */
export function shellHookDecisions(
  source: string, prepare = includeEmptyCustomHook, audit = includeEmptyForwardedGenerators,
): string[] {
  const fixtures = new Map([["inner", marker]]);
  const note = "release:notes";
  const preparation = () => prepare(source + "; npm run --if-present missing", fixtures, true);
  const forwarded = () => [...audit(new Map(fixtures).set(note, source), [note], true)];
  return [preparation, forwarded].map(check => {
    try { return JSON.stringify(check()); }
    catch (error) { return "refused: " + (error as Error).message; }
  });
}

// Preparation and forwarding refusal bits from origin/main at fe649c4.
const mainRefusal = "0000000000000000000000000000001111111111111111111100000011001111" +
  "1111111111111111000000000000000000000000000000111111111111111111" +
  "1100000011001111111111111111111110101010101010101010101010101011" +
  "1111111111111111111010101110111111111111111111110000000000000000";

test("#397 generated hooks keep the main decisions outside the exec spellings", () => {
  for (const [index, source] of shellStateScripts(mainRefusal.length / 2).entries()) {
    if (execSpellings.some(form => source.includes(form))) continue;
    const actual = shellHookDecisions(source).map(result => Number(result.startsWith("refused:"))).join("");
    assert.equal(actual, mainRefusal.slice(index * 2, index * 2 + 2), source);
  }
});
