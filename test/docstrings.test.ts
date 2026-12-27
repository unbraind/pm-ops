import assert from "node:assert/strict";
import test, { before, after } from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createExtensionTestHarness } from "@unbrained/pm-cli/sdk/testing";
import { decode } from "@toon-format/toon";

import { runCmd } from "./command-test-helpers.ts";
import extension from "../index.ts";
import {
  analyzeSource,
  analyzeDocstringCoverage,
  MIN_DOC_WORDS,
  MIN_NOVEL_WORDS,
  INTERNAL_BODY_LINES,
  type DocstringViolation,
} from "../docstrings.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Analyze a source snippet as a single file and return its violations. */
function violationsOf(source: string): DocstringViolation[] {
  return [...analyzeSource(source, "f.ts").violations];
}

/** The single violation of a snippet that must produce exactly one. */
function onlyViolation(source: string): DocstringViolation {
  const all = violationsOf(source);
  assert.equal(all.length, 1, `expected exactly one violation, got ${JSON.stringify(all)}`);
  return all[0]!;
}

/** Read a file if it exists, returning an empty string otherwise (for output assertions). */
function readFileSyncSafe(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

// ===========================================================================
// Negative controls — the gate MUST reject each of these, for a SPECIFIC reason
// ===========================================================================

test("rejects an exported declaration with no docstring", () => {
  const v = onlyViolation(`export function alpha() {}\n`);
  assert.equal(v.symbol, "alpha");
  assert.equal(v.reason, "no docstring");
  assert.equal(v.line, 1);
});

test("rejects a docstring that only restates the identifier", () => {
  // Four meaningful words, all already present in the identifier -> restates.
  const v = onlyViolation(`/** Load user config from file. */\nexport function loadUserConfigFromFile() {}\n`);
  assert.equal(v.symbol, "loadUserConfigFromFile");
  assert.ok(v.reason.startsWith("docstring restates the identifier"), `got: ${v.reason}`);
});

test("rejects a docstring that is a line comment rather than a block", () => {
  const v = onlyViolation(`// just a line comment\nexport function beta() {}\n`);
  assert.equal(v.symbol, "beta");
  assert.equal(v.reason, "no docstring");
});

test("rejects a docstring with fewer than the minimum meaningful words", () => {
  const v = onlyViolation(`/** Computes the total. */\nexport function aggregateTotals() {}\n`);
  assert.equal(v.reason, `docstring has fewer than ${MIN_DOC_WORDS} meaningful words (got 2)`);
});

test("a JSDoc block inside a string literal cannot satisfy the gate", () => {
  const src = `const decoy = "/** fake docstring here */";\nexport function gamma() {}\n`;
  const v = onlyViolation(src);
  assert.equal(v.symbol, "gamma");
  assert.equal(v.reason, "no docstring");
});

test("a JSDoc block inside a template literal cannot satisfy the gate", () => {
  const src = "const decoy = `/** fake docstring here */`;\nexport function delta() {}\n";
  const v = onlyViolation(src);
  assert.equal(v.symbol, "delta");
  assert.equal(v.reason, "no docstring");
});

test("a JSDoc block on a commented-out declaration cannot satisfy the gate", () => {
  // The fake declaration and its JSDoc are inside a line comment; the real
  // declaration that follows is undocumented and must be flagged.
  const src = `// /** fake */ export function alpha() {}\nexport function realOne() {}\n`;
  const v = onlyViolation(src);
  assert.equal(v.symbol, "realOne");
  assert.equal(v.reason, "no docstring");
});

test("a JSDoc block separated from the declaration by another statement does not attach", () => {
  // The JSDoc attaches to the intervening const, not to the export.
  const src = `/** Far doc over here. */\nconst separator = 1;\nexport function farTarget() {}\n`;
  const v = onlyViolation(src);
  assert.equal(v.symbol, "farTarget");
  assert.equal(v.reason, "no docstring");
});

test("a public class member with no docstring is flagged inside a documented exported class", () => {
  const src = `/** A widget component rendering user interfaces. */\nexport class Widget {\n  render() {}\n}\n`;
  const v = onlyViolation(src);
  assert.equal(v.symbol, "Widget.render");
  assert.equal(v.reason, "no docstring");
});

test("every exported binding is judged, including destructuring patterns", () => {
  const declarations = analyzeSource(`export const first = 1, second = 2;\n`, "bindings.ts");
  assert.deepEqual(declarations.violations.map(({ symbol }) => symbol), ["first", "second"]);
  assert.equal(declarations.declarations, 2);

  const destructured = onlyViolation(`export const { left, right: renamed } = source;\n`);
  assert.equal(destructured.symbol, "{ left, right: renamed }");
  assert.equal(destructured.reason, "no docstring");

  assert.deepEqual(violationsOf(
    `/** Bind both public values from the configuration source. */\nexport const first = 1, { second } = source;\n`,
  ), []);
});

test("semicolon-free exported variables do not consume following declarations", () => {
  const result = analyzeSource(`
/** Document the first public configuration value. */
export const first = condition
  ? primary
  : fallback
export const second = 2
`, "asi-exports.ts");
  assert.equal(result.declarations, 2);
  assert.deepEqual(result.violations.map(({ symbol }) => symbol), ["second"]);

  const grouped = analyzeSource(`
/** Document a grouped initializer without a trailing semicolon. */
export const first = makeValue(
  primary,
  fallback,
)
/** Document the declaration after the grouped initializer. */
export function second() {}
`, "asi-grouped.ts");
  assert.equal(grouped.declarations, 2);
  assert.deepEqual(grouped.violations, []);
});

test("object-literal ASI boundaries preserve following exports and class fields", () => {
  const exported = analyzeSource(`
/** Document a public object-literal configuration value. */
export const first = { enabled: true }
export const second = 2
`, "asi-object-export.ts");
  assert.equal(exported.declarations, 2);
  assert.deepEqual(exported.violations.map(({ symbol }) => symbol), ["second"]);

  const fields = analyzeSource(`
/** Store public object-literal configuration fields. */
export class Configuration {
  /** Initial object-literal configuration available to consumers. */
  first = { enabled: true }
  second = 2
}
`, "asi-object-field.ts");
  assert.deepEqual(fields.violations.map(({ symbol }) => symbol), ["Configuration.second"]);

  const division = analyzeSource(`
/** Compute a public division result after an object literal. */
export const quotient = {} / 2
`, "object-division.ts");
  assert.equal(division.declarations, 1);
  assert.deepEqual(division.violations, []);
});

test("semicolon-free class fields remain separate documented-surface declarations", () => {
  const missing = violationsOf(`
/** Store public counters used by the reporting layer. */
export class Counters {
  /** Initial counter available before any updates occur. */
  first = 1
  second = 2
}
`);
  assert.deepEqual(missing.map(({ symbol }) => symbol), ["Counters.second"]);

  assert.deepEqual(violationsOf(`
/** Store public counters used by the reporting layer. */
export class Counters {
  /** Choose the first counter through a multiline conditional. */
  first = condition
    ? primary
    : fallback
  /** Secondary counter available after initialization completes. */
  second = 2
}
`), []);
});

test("private identifier methods still expose substantial nested declarations", () => {
  const body = Array.from({ length: INTERNAL_BODY_LINES + 2 }, (_, index) => `      const value${index} = ${index};`).join("\n");
  const violation = onlyViolation(`
/** Hold private behavior while exposing a stable public shell. */
export class Holder {
  #secret() {
    function nested() {
${body}
    }
    return nested();
  }
}
`);
  assert.equal(violation.symbol, "nested");
  assert.equal(violation.reason, "no docstring");
});

test("a long non-exported function with no docstring is flagged", () => {
  const body = Array.from({ length: INTERNAL_BODY_LINES + 2 }, (_, i) => `  const v${i} = ${i};`).join("\n");
  const src = `function helper() {\n${body}\n}\n`;
  const v = onlyViolation(src);
  assert.equal(v.symbol, "helper");
  assert.equal(v.reason, "no docstring");
});

test("an empty source tree fails instead of passing vacuously", () => {
  const empty = mkdtempSync(join(tmpdir(), "docstrings-empty-"));
  try {
    assert.throws(() => analyzeDocstringCoverage({ root: empty }), /cannot pass vacuously/);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

// ===========================================================================
// Positive controls — the gate accepts these
// ===========================================================================

test("accepts an exported function with a substantive docstring", () => {
  assert.deepEqual(violationsOf(`/** Compute the frobnicated grand total for reporting. */\nexport function frobnicateTotal() {}\n`), []);
});

test("accepts documented exported interface, type, const, and class", () => {
  const src = `
/** Shape of a parsed configuration record. */
export interface ConfigRecord { field: number; }
/** Union of every supported transport mechanism. */
export type Transport = "http" | "grpc";
/** Default retry budget used across the fleet. */
export const DEFAULT_RETRIES = 3;
/** Render the parsed configuration as a human summary. */
export class ConfigView {
  /** Format the configuration into a single readable line. */
  toLine(): string { return ""; }
}
`;
  assert.deepEqual(violationsOf(src), []);
});

test("does not flag short non-exported functions or private class members", () => {
  const src = `
function tiny() { return 1; }
/** A holder exported widely for external callers. */
export class Holder {
  /** Retrieve the stored count value for today. */
  get value() { return 0; }
  private secret() { return 1; }
  protected internal() { return 2; }
  #hidden = 3;
}
`;
  assert.deepEqual(violationsOf(src), []);
});

test("accepts documented getters, setters, and decorated members", () => {
  const src = `
/** A counter component tracking invocations over time. */
export class Counter {
  /** Current count after the most recent operation. */
  get current() { return 0; }
  /** Replace the count with a fresh starting value. */
  set current(next: number) { void next; }
  /** Decorated hook invoked once after construction finishes. */
  @hook render() {}
}
function hook(target: unknown, key: string) { void target; void key; }
`;
  assert.deepEqual(violationsOf(src), []);
});

test("checks export default function and class declarations", () => {
  const src = `
/** Default entry computing the primary result. */
export default function primary() {}
`;
  assert.deepEqual(violationsOf(src), []);
  const bad = onlyViolation(`export default function() {}\n`);
  assert.equal(bad.symbol, "default");
  assert.equal(bad.reason, "no docstring");
});

test("a docstring counts even across blank lines and ignores @tags and code fences", () => {
  const src = `
/**
 * Compute the aggregate metric over the batch window.
 *
 * @example
 * \`\`\`
 * primary(42)
 * \`\`\`
 * @returns a number
 */
export function primary(input: number) { return input; }
`;
  assert.deepEqual(violationsOf(src), []);
});

// ===========================================================================
// Fail-closed: an unrecognised declaration form is a violation, not a skip
// ===========================================================================

test("an enum declaration is reported, not skipped", () => {
  const v = onlyViolation(`enum Color { Red, Green }\n`);
  assert.equal(v.reason, "unrecognized declaration form");
});

test("a namespace declaration is reported, not skipped", () => {
  const v = onlyViolation(`namespace Shapes { export function circle() {} }\n`);
  assert.equal(v.reason, "unrecognized declaration form");
});

test("an unrecognised export form is reported, not skipped", () => {
  const v = onlyViolation(`export enum Mood { Happy }\n`);
  assert.equal(v.reason, "unrecognized declaration form");
});

// ===========================================================================
// Tokenizer robustness — the property the regex version lacked
// ===========================================================================

test("braces inside a template substitution do not corrupt brace counting", () => {
  // A template with an object literal in its substitution precedes a real
  // undocumented export; the substitution brace must not be mis-counted.
  const src = "const id = `user-${ { a: 1 } }`;\nexport function realExport() {}\n";
  const v = onlyViolation(src);
  assert.equal(v.symbol, "realExport");
  assert.equal(v.reason, "no docstring");
});

test("braces inside a regex literal do not corrupt brace counting", () => {
  const src = "const re = /a{1,3}/;\nexport function realExport() {}\n";
  const v = onlyViolation(src);
  assert.equal(v.symbol, "realExport");
  assert.equal(v.reason, "no docstring");
});

test("a division operator is not swallowed as a regex", () => {
  // `total / count` must parse as division; the export after it is still found.
  const src = "const ratio = total / count;\nexport function realExport() {}\n";
  const v = onlyViolation(src);
  assert.equal(v.symbol, "realExport");
});

test("descends into a function with an object-literal return type to find its body", () => {
  // The return type `{ ok: boolean }` must not be mistaken for the body.
  const src = `function make(): { ok: boolean } {\n  const a = 1;\n  const b = 2;\n  const c = 3;\n  const d = 4;\n  const e = 5;\n  return { ok: true };\n}\n`;
  const v = onlyViolation(src);
  assert.equal(v.symbol, "make");
  assert.equal(v.reason, "no docstring");
});

test("re-export statements and export default expressions declare nothing", () => {
  const src = `
export { alpha } from "./a";
export * from "./b";
export type { Beta } from "./c";
export default 42;
`;
  assert.deepEqual(violationsOf(src), []);
});

// ===========================================================================
// Control-flow and member-form coverage
// ===========================================================================

test("finds a long function nested inside control-flow bodies", () => {
  const body = Array.from({ length: INTERNAL_BODY_LINES + 2 }, (_, i) => `    const v${i} = ${i};`).join("\n");
  const src = `
/** Outer wrapper exercising control-flow descent thoroughly. */
function outer() {
  if (cond) {
    for (const item of items) {
      while (running) {
        try {
          function nested() {
${body}
          }
        } catch (err) {
          void err;
        }
      }
    }
  } else {
    switch (kind) {
      case "x":
        return 1;
      default:
        return 2;
    }
  }
}
`;
  const v = onlyViolation(src);
  assert.equal(v.symbol, "nested");
  assert.equal(v.reason, "no docstring");
});

test("does not descend into object literals as if they were blocks", () => {
  // The default-exported object literal contains method-shaped keys that must
  // not be treated as class members or declarations.
  const src = `
const define = (module: unknown) => module;
/** Build the extension module object for the host loader. */
export default define({
  activate(api: unknown) {
    void api;
    run({ name: "x", handler() { return 1; } });
  },
});
function run(opts: { name: string; handler(): number }) { return opts.handler(); }
`;
  assert.deepEqual(violationsOf(src), []);
});

test("flags an undocumented generator method and a documented accessor", () => {
  const src = `
/** A stream source yielding values on demand. */
export class Stream {
  /** Emit the next batch of values synchronously. */
  *batch() { yield 1; }
  async *asyncBatch() { yield 2; }
}
`;
  const v = onlyViolation(src);
  assert.equal(v.symbol, "Stream.asyncBatch");
  assert.equal(v.reason, "no docstring");
});

test("constructor, index signature, and static block members are out of scope", () => {
  const src = `
/** A keyed configuration bag for runtime lookups. */
export class Bag {
  constructor(private init: number) {}
  [key: string]: unknown;
  static { const x = 1; void x; }
  /** Look up a single keyed slot lazily on demand. */
  fetch(key: string) { return this[key as keyof Bag]; }
}
`;
  assert.deepEqual(violationsOf(src), []);
});

// ===========================================================================
// analyzeDocstringCoverage — directory walk
// ===========================================================================

test("walks a tree, skipping test/, dist/, and .d.ts files", () => {
  const root = mkdtempSync(join(tmpdir(), "docstrings-tree-"));
  try {
    writeFileSync(join(root, "index.ts"), `/** Documented exported entry point. */\nexport function main() {}\n`);
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "helper.ts"), `/** Documented exported helper module. */\nexport function help() {}\n`);
    // Skipped: test fixture with an undocumented export.
    mkdirSync(join(root, "test"));
    writeFileSync(join(root, "test", "bad.test.ts"), `export function undocumented() {}\n`);
    // Skipped: dist output.
    mkdirSync(join(root, "dist"));
    writeFileSync(join(root, "dist", "built.js"), `export function built() {}\n`);
    // Skipped: ambient declarations.
    writeFileSync(join(root, "types.d.ts"), `declare function ambient(): void;\n`);
    // Skipped: the pm tracker, including extension artifacts installed under
    // .agents/pm/extensions/. Those are gitignored installed output, so scanning
    // them would make the gate pass in a clean CI checkout and fail on a
    // developer machine that happens to have the extension installed.
    mkdirSync(join(root, ".agents", "pm", "extensions", "pm-thing"), { recursive: true });
    writeFileSync(
      join(root, ".agents", "pm", "extensions", "pm-thing", "index.ts"),
      `export function installedArtifact() {}\n`,
    );
    const report = analyzeDocstringCoverage({ root });
    assert.equal(report.files_scanned, 2);
    assert.equal(report.violations.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("directory and single-file scans include undocumented TSX exports", () => {
  const root = mkdtempSync(join(tmpdir(), "docstrings-tsx-"));
  try {
    mkdirSync(join(root, "src"));
    const component = join(root, "src", "Widget.tsx");
    writeFileSync(component, "export function Widget() { return <div></div>; }\nexport const Hidden = 1;\n");
    const directory = analyzeDocstringCoverage({ root });
    const singleFile = analyzeDocstringCoverage({ root, sourceDirs: ["src/Widget.tsx"] });
    assert.equal(directory.files_scanned, 1);
    assert.equal(singleFile.files_scanned, 1);
    assert.equal(directory.violations.length, 2);
    assert.equal(singleFile.violations.length, 2);
    assert.equal(directory.violations[0]?.symbol, "Widget");
    assert.equal(directory.violations[1]?.symbol, "Hidden");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("directory and single-file scans include undocumented .mts and .cts exports", () => {
  const root = mkdtempSync(join(tmpdir(), "docstrings-mts-cts-"));
  try {
    mkdirSync(join(root, "src"));
    const module = join(root, "src", "module.mts");
    const common = join(root, "src", "common.cts");
    writeFileSync(module, "export function moduleThing() {}\nexport const HiddenModule = 1;\n");
    writeFileSync(common, "export function commonThing() {}\nexport const HiddenCommon = 1;\n");
    // Skipped: ambient declaration files carry no authored declarations.
    writeFileSync(join(root, "src", "ambient.d.mts"), "declare function ambientModule(): void;\n");
    writeFileSync(join(root, "src", "ambient.d.cts"), "declare function ambientCommon(): void;\n");
    const directory = analyzeDocstringCoverage({ root });
    const singleModule = analyzeDocstringCoverage({ root, sourceDirs: ["src/module.mts"] });
    const singleCommon = analyzeDocstringCoverage({ root, sourceDirs: ["src/common.cts"] });
    assert.equal(directory.files_scanned, 2);
    assert.equal(singleModule.files_scanned, 1);
    assert.equal(singleCommon.files_scanned, 1);
    // Files sort by path, so common.cts is analyzed before module.mts.
    assert.deepEqual(directory.violations.map(({ symbol }) => symbol), [
      "commonThing",
      "HiddenCommon",
      "moduleThing",
      "HiddenModule",
    ]);
    assert.deepEqual(singleModule.violations.map(({ symbol }) => symbol), ["moduleThing", "HiddenModule"]);
    assert.deepEqual(singleCommon.violations.map(({ symbol }) => symbol), ["commonThing", "HiddenCommon"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a clean .mts and .cts source passes with documented exports", () => {
  const root = mkdtempSync(join(tmpdir(), "docstrings-mts-cts-clean-"));
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "clean.mts"), "/** Documented exported module helper. */\nexport function moduleThing() {}\n");
    writeFileSync(join(root, "src", "clean.cts"), "/** Documented exported common helper. */\nexport function commonThing() {}\n");
    const report = analyzeDocstringCoverage({ root });
    assert.deepEqual(report, { files_scanned: 2, declarations_checked: 2, violations: [] });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("JSX closing tags do not hide later undocumented TSX exports", () => {
  const source = "export const A = <div></div>; export const B = 1;\n";
  assert.deepEqual(analyzeSource(source, "widget.tsx").violations.map(({ symbol }) => symbol), ["A", "B"]);
});

test("sourceDirs scopes the walk to listed subdirectories", () => {
  const root = mkdtempSync(join(tmpdir(), "docstrings-dirs-"));
  try {
    mkdirSync(join(root, "a"));
    writeFileSync(join(root, "a", "a.ts"), `export function nope() {}\n`);
    mkdirSync(join(root, "b"));
    writeFileSync(join(root, "b", "b.ts"), `/** Documented exported thing here. */\nexport function yep() {}\n`);
    const onlyB = analyzeDocstringCoverage({ root, sourceDirs: ["b"] });
    assert.equal(onlyB.files_scanned, 1);
    assert.equal(onlyB.violations.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ===========================================================================
// Comprehensive form coverage — one documented source touching every branch
// ===========================================================================

test("a fully documented source exercising every declaration and statement form passes", () => {
  const src = [
    `import { existsSync } from "node:fs";`,
    `import type { Thing } from "./x";`,
    `declare const AMBIENT_SETTING: number;`,
    `interface LocalShape { field: number; }`,
    `type LocalKind = "a" | "b";`,
    `const localConst = 1;`,
    `let localLet = 2;`,
    `var localVar = 3;`,
    `function shortHelper() { return 1; }`,
    `/** First overload signature carrying the shared documentation. */`,
    `export function overloaded(x: string): void;`,
    `/** Implementation of the overloaded function across all inputs. */`,
    `export function overloaded(x: string | number): void { void x; }`,
    `/** Generic exported function returning a tagged record shape. */`,
    `export function generic<T extends string>(input: T): { tag: T; value: number } {`,
    `  return { tag: input, value: 1 };`,
    `}`,
    `/** Generic function closing nested type arguments with a right-shift token. */`,
    `export function deep<A, B>(): Foo<Bar<A, B>> { return null as Foo<Bar<A, B>>; }`,
    `/** Abstract base exported for downstream concrete subclasses. */`,
    `export abstract class AbstractBase {`,
    `  /** Concrete hook subclasses must implement themselves. */`,
    `  abstract hook(): void;`,
    `  /** Shared concrete method returning a constant zero. */`,
    `  base(): number { return 0; }`,
    `}`,
    `/** Exported class exercising every public member form available. */`,
    `export class Full<T extends string> extends AbstractBase implements Iterable<string> {`,
    `  /** Mutable property holding the current session count. */`,
    `  count = 0;`,
    `  /** Readonly identity label derived at construction time. */`,
    `  readonly id: string;`,
    `  /** Public method returning the stored identity label. */`,
    `  greet(): string { return this.id; }`,
    `  /** Generic method mapping input to a wrapped pair. */`,
    `  pair<U>(input: U): [string, U] { return [this.id, input]; }`,
    `  /** Accessor exposing the count squared for callers. */`,
    `  get squared(): number { return this.count * this.count; }`,
    `  /** Mutator replacing the count with a clamped value. */`,
    `  set squared(next: number) { this.count = Math.max(0, next); }`,
    `  /** Generator yielding each identity character sequentially. */`,
    `  *chars(): Generator<string> { yield this.id[0]!; }`,
    `  /** Async generator streaming identity characters over time. */`,
    `  async *stream(): AsyncGenerator<string> { yield this.id[0]!; }`,
    `  /** Decorated lifecycle method invoked after mount completes. */`,
    `  @decorate mounted(): void {}`,
    `  /** Stash for arbitrary caller-provided extension state. */`,
    `  [key: string]: unknown;`,
    `  constructor(id: string) { super(); this.id = id; }`,
    `  private hidden(): void {}`,
    `  protected internal(): void {}`,
    `  #secret = 1;`,
    `  static { const boot = 1; void boot; }`,
    `  /** Static helper formatting a label for log lines. */`,
    `  static label(): string { return "full"; }`,
    `  /** Iterator returning this instance as the single element. */`,
    `  [Symbol.iterator](): Iterator<string> { return this.chars(); }`,
    `}`,
    `function decorate(target: unknown, key: string) { void target; void key; }`,
    `interface Foo<X> { x: X; }`,
    `interface Bar<Y> { y: Y; }`,
    `interface Iterable<T> { [Symbol.iterator](): Iterator<T>; }`,
    `interface Iterator<T> { next(): { value: T }; }`,
    `/** Exported interface describing a serializable record shape. */`,
    `export interface Serializable { data: unknown; }`,
    `/** Exported type alias over a conditional expression. */`,
    `export type Maybe<T> = T extends string ? { wrapped: T } : never;`,
    `/** Exported constant holding the default batch size everywhere. */`,
    `export const BATCH_SIZE = 16;`,
    `/** Exported let allowing runtime reconfiguration of the limit. */`,
    `export let dynamicLimit = 32;`,
    `/** Default function entry composing the primary pipeline now. */`,
    `export default function entry(): void { run(); }`,
    `/** Driver exercising every control-flow construct for coverage. */`,
    `function run(): void {`,
    `  label: for (const item of items()) {`,
    `    while (false) { break; }`,
    `    do { continue; } while (false);`,
    `    try { throw new Error("x"); } catch (e) { void e; } finally { return; }`,
    `  }`,
    `  const arrow = (): number => { function nested() { return 1; } return nested(); };`,
    `  void arrow();`,
    `  switch ("x") { case "x": break; default: return; }`,
    `  const re = /a{1,2}/; const div = 10 / 2; const tmpl = \`v\${ { ok: true } }\`;`,
    `  void re; void div; void tmpl;`,
    `}`,
    `function items(): string[] { return []; }`,
    `const cfg = {`,
    `  activate(api: unknown) { void api; },`,
    `  run(opts: { handler(): number }) { return opts.handler(); },`,
    `};`,
    `void cfg;`,
    `{ const block = 1; void block; }`,
    `;`,
  ].join("\n");
  assert.deepEqual(violationsOf(src), []);
});

test("analyzeDocstringCoverage reports a single-file root with its filename", () => {
  const root = mkdtempSync(join(tmpdir(), "docstrings-file-"));
  const file = join(root, "lone.ts");
  try {
    writeFileSync(file, `export function lone() {}\n`);
    const report = analyzeDocstringCoverage({ root: file });
    assert.equal(report.files_scanned, 1);
    assert.equal(report.violations.length, 1);
    assert.equal(report.violations[0]!.file, "lone.ts");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("analyzeDocstringCoverage fails closed when a traversed entry cannot be inspected", () => {
  const root = mkdtempSync(join(tmpdir(), "docstrings-broken-entry-"));
  try {
    symlinkSync(join(root, "missing-target"), join(root, "broken.ts"));
    assert.throws(() => analyzeDocstringCoverage({ root }), /cannot stat .*broken\.ts/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("analyzeDocstringCoverage traverses each canonical directory once across a symlink cycle", () => {
  const root = mkdtempSync(join(tmpdir(), "docstrings-symlink-cycle-"));
  try {
    writeFileSync(join(root, "index.ts"), `/** Document the exported cycle fixture entry point. */\nexport function main() {}\n`);
    symlinkSync(root, join(root, "cycle"), "dir");
    const report = analyzeDocstringCoverage({ root });
    assert.equal(report.files_scanned, 1);
    assert.equal(report.declarations_checked, 1);
    assert.deepEqual(report.violations, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("analyzeDocstringCoverage fails on a missing root just like an empty tree", () => {
  assert.throws(() => analyzeDocstringCoverage({ root: "/does/not/exist/docstrings-missing" }), /cannot pass vacuously/);
  assert.throws(() => analyzeDocstringCoverage({ root: "\0invalid-root" }), /cannot stat root/);
});

// ===========================================================================
// Branch coverage — declaration, export, member, and type-skip forms
// ===========================================================================

test("covers non-exported classes, ambient declares, and stray forms", () => {
  assert.deepEqual(violationsOf(`class Local { x = 1; m() {} }\n`), []);
  assert.deepEqual(violationsOf(`declare const AMBIENT: number;\n`), []);
  assert.deepEqual(violationsOf(`interface Local { field: number; }\n`), []);
  assert.deepEqual(violationsOf(`type Local = "a" | "b";\n`), []);
  assert.deepEqual(violationsOf(`const c = 1; let l = 2; var v = 3;\n`), []);
  assert.deepEqual(violationsOf(`async () => { await 1; };\n`), []);
  assert.deepEqual(violationsOf(`abstract;\n`), []);
});

test("covers every export form", () => {
  const ok = (s: string) => assert.deepEqual(violationsOf(s), [], `unexpected violations: ${s}`);
  ok(`export { alpha } from "./a";\n`);
  ok(`export * from "./b";\n`);
  ok(`export * as ns from "./d";\n`);
  ok(`export type { Beta } from "./c";\n`);
  ok(`/** Exported type alias over a primitive kind. */\nexport type Kind = number;\n`);
  ok(`/** Exported interface describing a record bag. */\nexport interface Bag { data: unknown; }\n`);
  ok(`/** Exported async function running the pipeline. */\nexport async function pipeline() {}\n`);
  ok(`/** Exported abstract base for concrete subclasses. */\nexport abstract class Base { /** Abstract hook for subclasses to define. */ abstract hook(): void; }\n`);
  ok(`/** Default async function entry point here. */\nexport default async function entry() {}\n`);
  ok(`/** Default class entry for the module. */\nexport default class Module {}\n`);
  ok(`/** Default abstract class entry for the module. */\nexport default abstract class AbstractModule {}\n`);
});

test("covers top-level decorators with dotted names", () => {
  assert.deepEqual(violationsOf(`@ns.deco("x") class Local {}\n`), []);
});

test("covers right-shift and triple-right-shift type-token closers", () => {
  // `>>` and `>>>` close nested generic argument lists in return types.
  assert.deepEqual(violationsOf(`/** Build a doubly-nested generic wrapper record. */\nexport function build<T>(): A<B<T>> { return null as A<B<T>>; }\ninterface A<X> { x: X; }\ninterface B<Y> { y: Y; }\n`), []);
  assert.deepEqual(violationsOf(`/** Build a triply-nested generic wrapper record. */\nexport function build3<T>(): A<B<C<T>>> { return null as A<B<C<T>>>; }\ninterface C<Z> { z: Z; }\n`), []);
  // Heritage clauses close generics too.
  assert.deepEqual(violationsOf([
    `/** Generic class extending a parameterized base. */`,
    `export class Derived<T> extends Base<T> implements I<T> {`,
    `  /** Concrete member returning the stored item. */`,
    `  item(): T { return null as T; }`,
    `}`,
    `interface Base<X> { x: X; }`,
    `interface I<Y> { y: Y; }`,
  ].join("\n")), []);
});

test("a docstring on the same line as preceding code does not attach (TypeScript leading-comment semantics)", () => {
  // The class docstring leads on its own line and counts; the inline `/** … */`
  // before `m` is a trailing comment of the `{`, so `m` is undocumented.
  const v = onlyViolation(`/** A container class holding a single method. */\nexport class C { /** Documented method returning a greeting. */ m() {} }\n`);
  assert.equal(v.symbol, "C.m");
  assert.equal(v.reason, "no docstring");
});

test("covers an anonymous default export declaration", () => {
  const v = onlyViolation(`export default class {}\n`);
  assert.equal(v.symbol, "default");
  assert.equal(v.reason, "no docstring");
});

test("recognizes keyword-named members and every class-body boundary", () => {
  assert.deepEqual(violationsOf([
    `/** Public container for syntax-boundary examples. */`,
    `export class SyntaxBoundaries {`,
    `  ;`,
    `  /** Keyword-named method retained for JavaScript interoperability. */`,
    `  default(): void {}`,
    `}`,
    `class ForwardDeclaration;`,
  ].join("\n")), []);

  const malformed = analyzeSource([
    `/** Public container whose malformed token must fail closed. */`,
    `export class Malformed {`,
    `  +`,
    `  missing: string;`,
    `}`,
  ].join("\n"), "malformed-member.ts");
  assert.deepEqual(malformed.violations.map(({ symbol }) => symbol), ["Malformed.missing"]);
});

test("recovers conservatively from incomplete declarations", () => {
  const anonymousFunction = analyzeSource([
    `function () {`,
    `  const first = 1;`,
    `  const second = 2;`,
    `  const third = 3;`,
    `  const fourth = 4;`,
    `  const fifth = 5;`,
    `}`,
  ].join("\n"), "anonymous-function.ts");
  assert.deepEqual(anonymousFunction.violations.map(({ symbol }) => symbol), ["(anonymous)"]);

  const malformed = analyzeSource([
    `export interface;`,
    `export const = 1;`,
    `export const { unfinished`,
  ].join("\n"), "incomplete.ts");
  assert.equal(malformed.declarations, 3);
  assert.deepEqual(malformed.violations.map(({ symbol }) => symbol), [
    "(anonymous)",
    "=",
    "{ unfinished",
  ]);
});

test("handles deeply nested generic closers in declarations and return types", () => {
  assert.deepEqual(violationsOf([
    `/** Build a four-level generic return value for consumers. */`,
    `export function four<T>(): A<B<C<D<T>>>> { return null as A<B<C<D<T>>>>; }`,
    `/** Build a five-level generic return value for consumers. */`,
    `export function five<T>(): A<B<C<D<E<T>>>>> { return null as A<B<C<D<E<T>>>>>; }`,
    `/** Container with deeply nested generic type parameters. */`,
    `export class Deep<T extends A<B<C<D<string>>>>> {}`,
    `interface A<T> { value: T; }`,
    `interface B<T> { value: T; }`,
    `interface C<T> { value: T; }`,
    `interface D<T> { value: T; }`,
    `interface E<T> { value: T; }`,
  ].join("\n")), []);
});

test("handles local async functions, abstract classes, and incomplete bodies", () => {
  assert.deepEqual(violationsOf([
    `async function localTask(): Promise<void> {}`,
    `abstract class LocalBase {}`,
    `function overload(value: string): void;`,
    `function incomplete()`,
    `class Incomplete`,
  ].join("\n")), []);
  assert.deepEqual(violationsOf(`class Incomplete`), []);
});

test("accepts generic variable annotations and keyword decorator segments", () => {
  assert.deepEqual(violationsOf([
    `@decorator.default class Local {}`,
    `/** Generic value exposed with its declared type parameter. */`,
    `export const value<T>: T;`,
    `const template = \`first \${one} middle \${two} tail\`;`,
  ].join("\n")), []);
});

test("parses generic interfaces, aliases, and private callables", () => {
  assert.deepEqual(violationsOf([
    `interface Local<T> { value: T; };`,
    `type LocalAlias<T> = T;`,
    `/** Generic alias exposing a wrapped consumer value. */`,
    `export type PublicAlias<T> = { value: T };`,
    `class PrivateGeneric { #method<T>(value: T): T { return value; } }`,
  ].join("\n")), []);
});

test("malformed groups stop at structural boundaries without swallowing siblings", () => {
  const result = analyzeSource([
    `function *localGenerator() {}`,
    `type BrokenGeneric<T;`,
    `function outer() {`,
    `  function missingBody() }`,
    `function exportedBinding() {`,
    `  export const value = 1`,
    `}`,
    `/** Public container retaining an unterminated field. */`,
    `export class Boundary {`,
    `  /** Field whose implicit end is the class boundary. */`,
    `  value`,
    `}`,
    `switch (kind) { case choose(value) }`,
    `function expressionBoundary() { expression }`,
    `function declarationBoundary() { declare const value: number }`,
  ].join("\n"), "structural-boundaries.ts");
  assert.deepEqual(result.violations.map(({ symbol }) => symbol), ["value"]);
});

test("finds declarations in single-statement and grouped control-flow bodies", () => {
  const body = Array.from({ length: INTERNAL_BODY_LINES + 2 }, (_, index) => `    const value${index} = ${index};`).join("\n");
  const result = analyzeSource([
    `function driver() {`,
    `  if (ready) function nestedIf() { ${body} }`,
    `  for await (const entry of stream) function nestedFor() { ${body} }`,
    `  switch (kind) { case choose(value): function nestedCase() { ${body} } }`,
    `}`,
  ].join("\n"), "single-statements.ts");
  assert.deepEqual(result.violations.map(({ symbol }) => symbol), [
    "driver",
    "nestedIf",
    "nestedFor",
    "nestedCase",
  ]);
});

// ===========================================================================
// Command wiring — pm ops docstrings via the real dispatch engine
// ===========================================================================

let tmpRoot: string;
let cleanRepo: string;
let dirtyRepo: string;
let emptyRepo: string;

before(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "pm-ops-docstrings-test-"));
  cleanRepo = mkdtempSync(join(tmpRoot, "clean"));
  writeFileSync(join(cleanRepo, "package.json"), `${JSON.stringify({ name: "pm-docstrings-clean" })}\n`);
  writeFileSync(join(cleanRepo, "index.ts"), `/** Documented exported entry point for the suite. */\nexport function main() {}\n`);
  dirtyRepo = mkdtempSync(join(tmpRoot, "dirty"));
  writeFileSync(join(dirtyRepo, "index.ts"), `export function main() {}\n`);
  emptyRepo = mkdtempSync(join(tmpRoot, "empty"));
});

after(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

interface DocstringsRepoResult {
  repo: string;
  name: string;
  files_scanned: number;
  declarations_checked: number;
  violation_count: number;
  violations: readonly DocstringViolation[];
}

interface DocstringsCommandResult {
  repos: readonly DocstringsRepoResult[];
  summary: { total: number; with_violations: number; not_scanned: number; total_violations: number };
}

async function assertDocstringFailure(repo: string, options: Record<string, unknown> = {}): Promise<void> {
  const ext = await createExtensionTestHarness(extension, { name: "pm-ops", capabilities: ["commands", "renderers", "schema", "parser", "services"] });
  await assert.rejects(() => runCmd(ext, "ops docstrings", { repos: repo, ...options }), /repo\(s\) with violations/);
}

test("pm ops docstrings reports a clean repo with zero violations", async () => {
  const ext = await createExtensionTestHarness(extension, { name: "pm-ops", capabilities: ["commands", "renderers", "schema", "parser", "services"] });
  assert.deepEqual(ext.activation.failed, [], "activation must not fail (a host-flag collision would drop sibling commands)");
  const result = await runCmd<DocstringsCommandResult>(ext, "ops docstrings", { repos: cleanRepo });
  assert.equal(result.summary.total_violations, 0);
  assert.equal(result.repos[0]!.violation_count, 0);
});

test("pm ops docstrings exits non-zero when a repo has violations", async () => {
  await assertDocstringFailure(dirtyRepo);
});

test("pm ops docstrings renders markdown and still fails on violations", async () => {
  await assertDocstringFailure(dirtyRepo, { format: "markdown" });
});

test("pm ops docstrings writes the report to a file before failing", async () => {
  const ext = await createExtensionTestHarness(extension, { name: "pm-ops", capabilities: ["commands", "renderers", "schema", "parser", "services"] });
  const out = join(tmpRoot, "dirty-report.md");
  await assert.rejects(() => runCmd(ext, "ops docstrings", { repos: dirtyRepo, format: "markdown", output: out }), /repo\(s\) with violations/);
  const written = readFileSyncSafe(out);
  assert.ok(written.includes("pm-ops docstrings"), "markdown report was written before the non-zero exit");
});

test("pm ops docstrings writes format-correct structured reports before failing", async () => {
  const ext = await createExtensionTestHarness(extension, { name: "pm-ops", capabilities: ["commands", "renderers", "schema", "parser", "services"] });
  const toonOut = join(tmpRoot, "dirty-report.toon");
  await assert.rejects(() => runCmd(ext, "ops docstrings", { repos: dirtyRepo, format: "toon", output: toonOut }), /repo\(s\) with violations/);
  const toon = decode(readFileSync(toonOut, "utf8"));
  assert.equal((toon as { summary: { total_violations: number } }).summary.total_violations, 1);

  const jsonOut = join(tmpRoot, "dirty-report.json");
  await assert.rejects(() => runCmd(ext, "ops docstrings", { repos: dirtyRepo, format: "json", output: jsonOut }), /repo\(s\) with violations/);
  const json = JSON.parse(readFileSync(jsonOut, "utf8")) as DocstringsCommandResult;
  assert.equal(json.summary.total_violations, 1);
});

test("pm ops docstrings reports a repo with no source as an error and fails", async () => {
  const ext = await createExtensionTestHarness(extension, { name: "pm-ops", capabilities: ["commands", "renderers", "schema", "parser", "services"] });
  const reason = /repo\(s\) not scanned: [^:]+: docstring coverage: no TypeScript source files found/;
  const out = join(tmpRoot, "empty-report.json");
  await assert.rejects(() => runCmd(ext, "ops docstrings", { repos: emptyRepo, format: "json", output: out }), (error: Error) => {
    assert.match(error.message, reason);
    assert.doesNotMatch(error.message, /violations/, "a repo that could not be scanned has no violations");
    return true;
  });
  const { summary } = JSON.parse(readFileSync(out, "utf8")) as DocstringsCommandResult;
  assert.deepEqual(summary, { total: 1, with_violations: 0, not_scanned: 1, total_violations: 0 });
  const markdown = join(tmpRoot, "empty-report.md");
  await assert.rejects(() => runCmd(ext, "ops docstrings", { repos: emptyRepo, format: "markdown", output: markdown }), reason);
  assert.match(readFileSync(markdown, "utf8"), /Scanned \*\*0\*\* of \*\*1\*\* repo\(s\): \*\*0\*\* with violations, \*\*0\*\* total violation\(s\)\./);

  await assert.rejects(() => runCmd(ext, "ops docstrings", { repos: [dirtyRepo, cleanRepo, emptyRepo].join(","), format: "json", output: out }), (error: Error) => {
    assert.match(error.message, /^docstrings: 1 repo\(s\) with violations \(1 total\)\. docstrings: 1 repo\(s\) not scanned: /);
    return true;
  });
  assert.deepEqual((JSON.parse(readFileSync(out, "utf8")) as DocstringsCommandResult).summary, { total: 3, with_violations: 1, not_scanned: 1, total_violations: 1 });
});

test("pm ops docstrings renders a clean repo as markdown and as a written file", async () => {
  const ext = await createExtensionTestHarness(extension, { name: "pm-ops", capabilities: ["commands", "renderers", "schema", "parser", "services"] });
  const md = await runCmd<{ pmOpsRendered: true; output: string }>(ext, "ops docstrings", { repos: cleanRepo, format: "markdown" });
  assert.ok(md.output.includes("pm-ops docstrings"));
  const out = join(tmpRoot, "clean-report.md");
  const written = await runCmd<{ written_to: string }>(ext, "ops docstrings", { repos: cleanRepo, format: "markdown", output: out });
  assert.equal(written.written_to, out);
  assert.ok(readFileSyncSafe(out).includes("pm-ops docstrings"));
});

test("the declarations after an exported interface are checked", () => {
  const { declarations, violations } = analyzeSource([
    "/** Options that a caller passes to the reader. */",
    "export interface Options<T extends object = { a: string }> extends Base<{ b: number }> { value: T; read(): { c: string } }",
    "export function first(): void { const local = 1; }",
    "interface Hidden { d: string }",
    "export function second(): void {}",
    "export interface Bare {}",
    "export const last = 1;",
  ].join("\n"), "sample.ts");
  assert.deepEqual([declarations, violations.map(({ symbol }) => symbol)], [5, ["first", "second", "Bare", "last"]]);
});
