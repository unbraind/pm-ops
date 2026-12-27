import { scratchRemovalOptions } from "./support/scratch.ts";
import assert from "node:assert/strict";
import { spawnSync } from "../subprocess.ts";
import fs, { type PathLike, type RmOptions, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import test, { after, before } from "node:test";
import { syncBuiltinESMExports } from "node:module";

import { ESLint } from "eslint";

import { analyzeDuplication, duplicationGateDiagnostic, jscpdScanArguments, parseJscpdReport, runDuplicationGate } from "../duplication.ts";
import { fleetEslintConfig, runLintGate } from "../eslint.ts";
import { duplicationPackageFixture, gateFailureOutput, gatePassOutput } from "./support/duplication-gate-fixtures.ts";

let root: string;

before(() => {
  root = mkdtempSync(join(tmpdir(), "pm-ops-lint-duplication-"));
});

after(() => {
  rmSync(root, scratchRemovalOptions);
});

/** Create a package fixture under this suite's scratch root. */
function packageFixture(
  name: string,
  duplicationGate: Record<string, unknown> | null | undefined,
): string {
  return duplicationPackageFixture(root, name, duplicationGate);
}

/** Run the lint gate and keep what it prints. */
async function capturedLint(options: Parameters<typeof runLintGate>[0]): Promise<{ value: number; output: string }> {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...values: unknown[]) => { lines.push(values.join(" ")); };
  try {
    return { value: await runLintGate(options), output: lines.join("\n") };
  } finally {
    console.error = original;
  }
}

/** Write a token-rich source block that jscpd can recognize with its real detector. */
function duplicateSources(directory: string, secondDirectory = "src"): void {
  const source = [
    "export function repeatedValue(): number {",
    "  const firstValue = 1;",
    "  const secondValue = 2;",
    "  const thirdValue = 3;",
    "  const fourthValue = 4;",
    "  const fifthValue = 5;",
    "  const sixthValue = 6;",
    "  const seventhValue = 7;",
    "  const eighthValue = 8;",
    "  return firstValue + secondValue + thirdValue + fourthValue + fifthValue + sixthValue + seventhValue + eighthValue;",
    "}",
  ].join("\n") + "\n";
  mkdirSync(join(directory, secondDirectory), { recursive: true });
  writeFileSync(join(directory, "src", "first.ts"), source);
  writeFileSync(join(directory, secondDirectory, "second.ts"), source);
}

/** Build a clone-containing source file larger than jscpd's historical line limit. */
function largeDuplicateSources(directory: string): void {
  const block = [
    "export function largeRepeatedValue(): number {",
    "  const firstLargeValue = 1;",
    "  const secondLargeValue = 2;",
    "  const thirdLargeValue = 3;",
    "  return firstLargeValue + secondLargeValue + thirdLargeValue;",
    "}",
  ].join("\n");
  const filler = Array.from(
    { length: 1500 },
    (_, index) => `export const fillerValue${index} = ${index};`,
  ).join("\n");
  writeFileSync(join(directory, "src", "large.ts"), `${filler}\n${block}\n${block}\n`);
  writeFileSync(join(directory, "src", "large-companion.ts"), `${block}\n`);
}

/** Create one TypeScript file for each syntax selector in the canonical policy. */
function forbiddenSyntaxFixture(directory: string): void {
  const fixtures: Record<string, string> = {
    explicitAny: "export const value: any = 1;\n",
    dynamicImport: "const value = import(\"./value.ts\"); export { value };\n",
    inlineImportType: "type Value = import(\"./value.ts\").Value; export type { Value };\n",
    parameterProperty: "class Value { constructor(public readonly value: string) {} } export { Value };\n",
    enum: "enum Value { one } export { Value };\n",
    namespace: "namespace Value { export const one = 1; } export { Value };\n",
    importEquals: "import Value = require(\"./value\"); export { Value };\n",
    exportEquals: "const value = 1; export = value;\n",
  };
  for (const [name, source] of Object.entries(fixtures)) {
    writeFileSync(join(directory, `${name}.ts`), source);
  }
}

test("fleet ESLint config reports every forbidden syntax with its canonical message", async () => {
  const directory = join(root, "forbidden-syntax");
  mkdirSync(directory, { recursive: true });
  forbiddenSyntaxFixture(directory);
  const eslint = new ESLint({
    cwd: directory,
    overrideConfigFile: true,
    overrideConfig: fleetEslintConfig(),
  });
  const results = await eslint.lintFiles(["."]);
  const messages = results.flatMap((result) => result.messages.map((message) => message.message));
  const expected = [
    "Use a precise type instead of explicit any.",
    "Dynamic imports are forbidden; use a top-level import.",
    "Inline type imports are forbidden; use a top-level type import.",
    "Parameter properties require non-erasable emit.",
    "Enums require non-erasable emit; use literal unions.",
    "Namespaces and TypeScript modules are forbidden.",
    "Import-equals syntax is forbidden.",
    "Export-equals syntax is forbidden.",
  ];
  for (const message of expected) assert.ok(messages.includes(message), message);
  assert.ok(messages.length >= expected.length);
});

test("fleet ESLint config accepts clean TypeScript and appends consumer ignores", async () => {
  const directory = join(root, "clean-lint");
  mkdirSync(join(directory, "generated"), { recursive: true });
  writeFileSync(join(directory, "index.ts"), "export const value: string = \"clean\";\n");
  writeFileSync(join(directory, "generated", "bad.ts"), "export const value: any = 1;\n");
  writeFileSync(join(directory, "babel.config.json"), JSON.stringify({ plugins: ["./missing-babel-plugin.cjs"] }));
  const config = fleetEslintConfig({ ignores: ["generated/**"] });
  assert.deepEqual(config[0]?.ignores, [".agents/**", "coverage/**", "dist/**", "dist-test/**", "node_modules/**", "generated/**"]);
  const eslint = new ESLint({ cwd: directory, overrideConfigFile: true, overrideConfig: config });
  const results = await eslint.lintFiles(["."]);
  assert.deepEqual(results.flatMap((result) => result.messages), []);
  assert.equal(await runLintGate({ cwd: directory, files: ["."], ignores: ["generated/**"] }), 0);
});

test("lint gate refuses authored JavaScript and HTML, without Git and whatever the file says", async () => {
  const directory = mkdtempSync(join(root, "typescript-only-"));
  const write = (name: string, text: string) => { mkdirSync(join(directory, name, ".."), { recursive: true }); writeFileSync(join(directory, name), text); };
  write("src/clean.ts", "export const value = 1;\n");
  for (const name of ["dist/index.js", "coverage/index.html", "node_modules/a/index.cjs", ".agents/pm/extensions/x/index.js", "test/fixtures/consumer.mjs", "packages/a/fixtures/page.html"]) write(name, "const broken = ;\n");
  assert.equal(await runLintGate({ cwd: directory }), 0, "generated output and samples of foreign code, even broken ones");
  assert.equal(await runLintGate({ files: ["eslint.ts"] }), 0, "the current folder is the default");
  write(".gitignore", "# Built files\n/public/*.js\n!/public/kept.js\nbuild/\nout\n*.generated.html\n");
  for (const name of ["public/app.js", "build/deep/index.html", "packages/a/out/index.mjs", "docs/report.generated.html"]) write(name, "const broken = ;\n");
  assert.equal(await runLintGate({ cwd: directory }), 0, "files that .gitignore names are generated");
  write("public/kept.js", "export default 1;\n");
  assert.equal(await runLintGate({ cwd: directory }), 1, "a file that .gitignore takes back is authored");
  rmSync(join(directory, "public"), { recursive: true });
  write("build/typed.ts", "export const value: any = 1;\n");
  assert.equal(await runLintGate({ cwd: directory }), 1, "the rules for TypeScript do not change");
  rmSync(join(directory, "build"), { recursive: true });
  rmSync(join(directory, ".gitignore"));
  rmSync(join(directory, "packages/a/out"), { recursive: true });
  rmSync(join(directory, "docs"), { recursive: true });
  const cached = new ESLint({ cwd: directory, cache: true, cacheLocation: join(directory, ".eslintcache"), overrideConfigFile: true, overrideConfig: fleetEslintConfig() });
  await cached.lintFiles(["."]);
  assert.ok(readFileSync(join(directory, ".eslintcache"), "utf8").length > 2, "the cache needs a configuration that ESLint can serialize");
  for (const name of ["a.js", "test/fixtures/a.mjs", "a.html", "a.ts"]) assert.ok(JSON.stringify(await cached.calculateConfigForFile(join(directory, name))), name);
  const authored = { "eslint.config.js": "/* eslint-disable */\nexport default [];\n", "scripts/run.mjs": "// @ts-nocheck\n", "scripts/old.cjs": "", "src/view.jsx": "export const a = <b/>;\n", "public/index.html": "<!doctype html>\n<p>Hi</p>\n" };
  for (const [name, text] of Object.entries(authored)) {
    write(name, text);
    const { value, output } = await capturedLint({ cwd: directory });
    assert.equal(value, 1, name);
    assert.ok(output.includes(name.split("/").at(-1)!) && output.includes("Write this file in TypeScript"), output);
    assert.equal(await runLintGate({ cwd: directory, ignores: [name] }), 0, `${name} with an exemption`);
    rmSync(join(directory, name));
  }
});

test("duplication analyzer finds clone ranges and honors multiple source globs", async () => {
  const directory = packageFixture("clone-analysis", { threshold: 0, minTokens: 20 });
  duplicateSources(directory, "test");
  const report = await analyzeDuplication({
    repoRoot: directory,
    globs: ["src/**/*.ts", "test/**/*.ts"],
    minTokens: 20,
  });
  assert.ok(report.percentage > 0);
  assert.equal(report.sources, 2);
  assert.deepEqual(report.skippedSources, []);
  assert.equal(report.cloneCount, 1);
  assert.equal(report.clones[0]?.first.file, "src/first.ts");
  assert.equal(report.clones[0]?.second.file, "test/second.ts");
  assert.equal(report.clones[0]?.first.startLine, 1);
  assert.equal(report.clones[0]?.second.endLine, 11);
  const defaultRootReport = await analyzeDuplication({ globs: ["eslint.ts"] });
  assert.ok(defaultRootReport.totalLines > 0);
  const defaultTokenReport = await analyzeDuplication({ repoRoot: directory, globs: ["src/**/*.ts"] });
  assert.ok(defaultTokenReport.totalLines > 0);
});

test("duplication scope diagnostics fail closed for empty and skipped sources", () => {
  assert.equal(
    duplicationGateDiagnostic({ sources: 0, skippedSources: [] }),
    "duplication-gate: no TypeScript sources were analyzed for the configured glob scope.",
  );
  assert.equal(
    duplicationGateDiagnostic({ sources: 1, skippedSources: ["src/skipped.ts", "test/skipped.ts"] }),
    "duplication-gate: jscpd skipped 2 in-scope file(s):\n  src/skipped.ts\n  test/skipped.ts",
  );
  assert.equal(duplicationGateDiagnostic({ sources: 1, skippedSources: [] }), undefined);
});

test("duplication gate fails with both clone ranges and passes a clean fixture", async () => {
  const duplicate = packageFixture("clone-failure", { threshold: 0, minTokens: 20 });
  duplicateSources(duplicate);
  const failure = await gateFailureOutput(duplicate);
  assert.match(failure.logs, /src\/first\.ts:1-11 <-> src\/second\.ts:1-11/);
  assert.match(failure.errors, /exceeds the configured 0% threshold/);

  const clean = packageFixture("clone-pass", { threshold: 0 });
  writeFileSync(join(clean, "src", "one.ts"), "export const one = 1;\n");
  const cleanLogs: string[] = [];
  await runDuplicationGate({ repoRoot: clean, log: (message) => cleanLogs.push(message) });
  assert.match(cleanLogs.join("\n"), /0% duplicated lines/);
});

test("duplication gate excludes generated PM extension copies but keeps tracked source in scope", async () => {
  const directory = packageFixture("installed-pm-extension", { threshold: 0, minTokens: 20 });
  duplicateSources(directory, ".agents/pm/extensions/pm-ops");
  const report = await analyzeDuplication({ repoRoot: directory, minTokens: 20 });
  assert.equal(report.sources, 1);
  assert.ok(report.totalLines > 0);
  assert.equal(report.cloneCount, 0);
  assert.deepEqual(report.skippedSources, []);
  const logs: string[] = [];
  await runDuplicationGate({ repoRoot: directory, log: (message) => logs.push(message) });
  assert.match(logs.join("\n"), /1 source\(s\)/);
});

test("duplication gate analyzes large files and rejects empty scopes", async () => {
  const large = packageFixture("large-clone", { threshold: 0, minTokens: 20 });
  largeDuplicateSources(large);
  const largeFailure = await gateFailureOutput(large);
  assert.match(largeFailure.logs, /2 source\(s\)/);
  assert.match(largeFailure.errors, /exceeds the configured 0% threshold/);

  const empty = packageFixture("empty-scope", { threshold: 0 });
  const emptyFailure = await gateFailureOutput(empty, { globs: ["src/**/*.ts"] });
  assert.match(emptyFailure.errors, /no TypeScript sources were analyzed/);
});

test("duplication gate fails closed for missing, malformed, unreadable, and empty glob configuration", async () => {
  const messages: string[] = [];
  const missing = packageFixture("missing-duplication-config", undefined);
  messages.push((await gateFailureOutput(missing)).errors);
  assert.match(messages.join("\n"), /no `duplicationGate` block/);

  const malformed = packageFixture("malformed-duplication-config", { threshold: -1 });
  messages.push((await gateFailureOutput(malformed)).errors);
  assert.match(messages.join("\n"), /invalid `duplicationGate`/);

  const invalidShape = packageFixture("invalid-duplication-shape", null);
  messages.push((await gateFailureOutput(invalidShape)).errors);

  const invalidTokens = packageFixture("invalid-min-tokens", { threshold: 0, minTokens: 0 });
  messages.push((await gateFailureOutput(invalidTokens)).errors);

  const missingManifest = join(root, "missing-manifest");
  mkdirSync(missingManifest);
  messages.push((await gateFailureOutput(missingManifest)).errors);
  assert.match(messages.join("\n"), /could not read package\.json/);

  const emptyGlob = packageFixture("empty-glob", { threshold: 0 });
  messages.push((await gateFailureOutput(emptyGlob, { globs: [] })).errors);
  assert.match(messages.join("\n"), /at least one source glob/);
});


test("the real jscpd 5 engine includes TSX clones in mixed TypeScript globs", async () => {
  const source = [
    "export function Widget() {",
    "  const firstValue = 1;",
    "  const secondValue = 2;",
    "  const thirdValue = 3;",
    "  const fourthValue = 4;",
    "  const fifthValue = 5;",
    "  const sixthValue = 6;",
    "  const seventhValue = 7;",
    "  const eighthValue = 8;",
    "  return <div>{firstValue + secondValue + thirdValue + fourthValue + fifthValue + sixthValue + seventhValue + eighthValue}</div>;",
    "}",
  ].join("\n") + "\n";
  for (const [version, fixture] of [
    ["jscpd5", packageFixture("tsx-clones-v5", { threshold: 0, minTokens: 20 })],
  ] as const) {
    writeFileSync(join(fixture, "src", "First.tsx"), source);
    writeFileSync(join(fixture, "src", "Second.tsx"), source);
    const report = await analyzeDuplication({ repoRoot: fixture, globs: ["src/**/*.{ts,tsx}"], minTokens: 20 });
    assert.equal(report.sources, 2, version);
    assert.equal(report.cloneCount, 1, version);
    assert.deepEqual(report.skippedSources, [], version);
    assert.match(report.clones[0]?.first.file ?? "", /\.tsx$/, version);
    const defaultReport = await analyzeDuplication({ repoRoot: fixture, minTokens: 1 });
    assert.equal(defaultReport.sources, 2, `${version} default scope`);
    assert.ok(defaultReport.cloneCount >= 1, `${version} default scope`);
    const gate = await gateFailureOutput(fixture, { globs: ["src/**/*.{ts,tsx}"] });
    assert.match(gate.errors, /exceeds the configured 0% threshold/, version);
  }
});

test("the real jscpd 5 engine includes .mts and .cts clones in mixed TypeScript globs", async () => {
  const globs = ["src/**/*.{ts,tsx,mts,cts}"];
  const source = [
    "export function repeatedModuleValue(): number {",
    "  const firstValue = 1;",
    "  const secondValue = 2;",
    "  const thirdValue = 3;",
    "  const fourthValue = 4;",
    "  const fifthValue = 5;",
    "  const sixthValue = 6;",
    "  const seventhValue = 7;",
    "  const eighthValue = 8;",
    "  return firstValue + secondValue + thirdValue + fourthValue + fifthValue + sixthValue + seventhValue + eighthValue;",
    "}",
  ].join("\n") + "\n";
  for (const [version, fixture] of [
    ["jscpd5", packageFixture("mts-cts-clones-v5", { threshold: 0, minTokens: 20 })],
  ] as const) {
    writeFileSync(join(fixture, "src", "First.mts"), source);
    writeFileSync(join(fixture, "src", "Second.cts"), source);
    const report = await analyzeDuplication({ repoRoot: fixture, globs, minTokens: 20 });
    assert.deepEqual(
      [report.clones[0]?.first.file, report.clones[0]?.second.file],
      ["src/First.mts", "src/Second.cts"],
      version,
    );
    assert.equal(report.sources, 2, version);
    assert.equal(report.cloneCount, 1, version);
    assert.deepEqual(report.skippedSources, [], version);
    const gate = await gateFailureOutput(fixture, { globs });
    assert.match(gate.errors, /exceeds the configured 0% threshold/, version);
  }
});

test("the real jscpd 5 engine scans clean .mts and .cts sources under the default globs", async () => {
  for (const [version, fixture] of [
    ["jscpd5", packageFixture("mts-cts-clean-v5", { threshold: 0 })],
  ] as const) {
    writeFileSync(join(fixture, "src", "clean.mts"), "export const cleanModuleValue = 1;\n");
    writeFileSync(join(fixture, "src", "clean.cts"), "export const cleanCommonValue = 2;\n");
    assert.match(await gatePassOutput(fixture), /2 source\(s\)/, version);
    // The gate's own 50-token floor keeps the two one-line sources clone-free;
    // a one-token floor would report their shared single-line tokens since
    // jscpd 5.4.4 stopped dropping clones of exactly --min-lines lines.
    const report = await analyzeDuplication({ repoRoot: fixture });
    assert.equal(report.sources, 2, version);
    assert.equal(report.cloneCount, 0, version);
  }
});

test("duplication scope excludes .d.mts and .d.cts ambient declarations under the default globs", async () => {
  for (const [version, fixture] of [
    ["jscpd5", packageFixture("mts-cts-declarations-v5", { threshold: 0 })],
  ] as const) {
    writeFileSync(join(fixture, "src", "authored.mts"), "export const authoredModuleValue = 1;\n");
    writeFileSync(join(fixture, "src", "ambient.d.mts"), "declare function ambientModule(): void;\n");
    writeFileSync(join(fixture, "src", "ambient.d.cts"), "declare function ambientCommon(): void;\n");
    const report = await analyzeDuplication({ repoRoot: fixture, minTokens: 1 });
    assert.equal(report.sources, 1, version);
    assert.match(await gatePassOutput(fixture), /1 source\(s\)/, version);
  }
});

test("jscpd 5 refuses a TSX file omitted even by the zero-token source-count probe", async () => {
  const fixture = packageFixture("tsx-source-count-mismatch", { threshold: 0 });
  writeFileSync(join(fixture, "src", "Empty.tsx"), "");
  await assert.rejects(
    analyzeDuplication({ repoRoot: fixture, globs: ["src/**/*.{ts,tsx}"] }),
    /jscpd scanned 0 of 1 in-scope TypeScript sources/,
  );
  const gate = await gateFailureOutput(fixture, { globs: ["src/**/*.{ts,tsx}"] });
  assert.match(gate.errors, /jscpd scanned 0 of 1 in-scope TypeScript sources/);
});

test("jscpd scan arguments carry matched sources explicitly and move oversized lists into a config file", () => {
  const outputDir = mkdtempSync(join(tmpdir(), "pm-ops-scan-arguments-"));
  try {
    assert.deepEqual(jscpdScanArguments("/repo", "**/*.ts", [], outputDir), ["/repo", "--pattern", "**/*.ts"]);
    const short = ["src/first.ts", "src/second.ts"];
    assert.deepEqual(
      jscpdScanArguments("/repo", "**/*.ts", short, outputDir),
      short.map((source) => resolve("/repo", source)),
    );
    const many = Array.from(
      { length: 400 },
      (_, index) => `src/sourceFileWithAVeryLongAuthoredName${String(index).padStart(4, "0")}.ts`,
    );
    const oversized = jscpdScanArguments("/repo", "**/*.ts", many, outputDir);
    assert.equal(oversized.length, 2);
    assert.equal(oversized[0], "--config");
    const config = JSON.parse(readFileSync(oversized[1]!, "utf8")) as { path?: unknown };
    assert.ok(Array.isArray(config.path));
    assert.deepEqual(config.path, many.map((source) => resolve("/repo", source)));
  } finally {
    rmSync(outputDir, { recursive: true, force: true });
  }
});

test("duplication gate scans matched sources outside the repository root", async () => {
  const outer = mkdtempSync(join(tmpdir(), "pm-ops-out-of-root-"));
  try {
    const repoRoot = join(outer, "inner");
    mkdirSync(join(repoRoot, "src"), { recursive: true });
    mkdirSync(join(outer, "outside"), { recursive: true });
    writeFileSync(
      join(repoRoot, "package.json"),
      `${JSON.stringify({ duplicationGate: { threshold: 100, minTokens: 20 } })}\n`,
    );
    const source = [
      "export function repeatedValue(): number {",
      "  const firstValue = 1;",
      "  const secondValue = 2;",
      "  const thirdValue = 3;",
      "  const fourthValue = 4;",
      "  const fifthValue = 5;",
      "  const sixthValue = 6;",
      "  const seventhValue = 7;",
      "  const eighthValue = 8;",
      "  return firstValue + secondValue + thirdValue + fourthValue + fifthValue + sixthValue + seventhValue + eighthValue;",
      "}",
    ].join("\n") + "\n";
    writeFileSync(join(repoRoot, "src", "first.ts"), source);
    writeFileSync(join(outer, "outside", "second.ts"), source);
    const globs = ["src/**/*.ts", "../outside/**/*.ts"];
    const report = await analyzeDuplication({ repoRoot, globs, minTokens: 20 });
    assert.equal(report.sources, 2);
    assert.equal(report.cloneCount, 1);
    assert.equal(report.clones[0]?.first.file, "src/first.ts");
    assert.equal(report.clones[0]?.second.file, "../outside/second.ts");
    const logs: string[] = [];
    await runDuplicationGate({ repoRoot, globs, log: (message) => logs.push(message) });
    assert.match(logs.join("\n"), /src\/first\.ts:1-11 <-> \.\.\/outside\/second\.ts:1-11/);
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});

test("jscpd 5 completeness probe ignores a consumer threshold without losing source count", async () => {
  const fixture = packageFixture("consumer-jscpd-threshold", { threshold: 0, minTokens: 200 });
  const source = Array.from({ length: 8 }, (_, index) => `export const repeated${index} = ${index};`).join("\n") + "\n";
  writeFileSync(join(fixture, "src", "first.ts"), source);
  writeFileSync(join(fixture, "src", "second.ts"), source);
  writeFileSync(join(fixture, ".jscpd.json"), `${JSON.stringify({ threshold: 0 })}\n`);

  const launcher = resolve(import.meta.dirname, "../scripts/duplication-gate.ts");
  const result = spawnSync(process.execPath, [launcher], { cwd: fixture, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /0% duplicated lines .*2 source\(s\)/);
  const relativeReport = await analyzeDuplication({ repoRoot: relative(process.cwd(), fixture), minTokens: 200 });
  assert.equal(relativeReport.sources, 2);
});

test("jscpd 5 counts canonical TSX sources once across symlinked paths", async () => {
  for (const [version, fixture] of [
    ["jscpd5", packageFixture("tsx-symlink-v5", { threshold: 0 })],
  ] as const) {
    writeFileSync(join(fixture, "src", "Widget.tsx"), "export const Widget = <div>real source</div>;\n");
    symlinkSync(join(fixture, "src", "Widget.tsx"), join(fixture, "src", "Alias.tsx"), "file");
    symlinkSync(join(fixture, "src"), join(fixture, "alias"), "dir");
    const report = await analyzeDuplication({ repoRoot: fixture, minTokens: 1 });
    assert.equal(report.sources, 1, version);
    assert.deepEqual(report.skippedSources, [], version);
  }
});

test("duplication gate fails closed when the real jscpd 5 binary package is missing", async () => {
  const broken = packageFixture("jscpd5-missing-platform", { threshold: 0 });
  mkdirSync(join(broken, "node_modules"), { recursive: true });
  cpSync(
    resolve(import.meta.dirname, "../node_modules/jscpd"),
    join(broken, "node_modules", "jscpd"),
    { recursive: true },
  );
  writeFileSync(join(broken, "src", "first.ts"), "export const one = 1;\n");
  const gate = await gateFailureOutput(broken);
  assert.match(gate.errors, /jscpd analysis failed/);
  assert.match(gate.errors, /exited with status 1/);
});

test("jscpd 5 report parsing accepts a real report shape and fails closed for malformed ones", () => {
  const clone = {
    firstFile: { name: "/repo/src/first.ts", start: 1, end: 11 },
    secondFile: { name: "/repo/test/second.ts", start: 1, end: 11 },
    lines: 11,
  };
  const overlapping = {
    ...clone,
    firstFile: { name: "/repo/src/first.ts", start: 1, end: 12 },
    lines: 12,
  };
  const statistics = { total: { lines: 22, duplicatedLines: 11, sources: 2 } };
  const parsed = parseJscpdReport({ duplicates: [clone], statistics });
  assert.equal(parsed.duplicates.length, 1);
  assert.equal(parsed.duplicates[0]?.firstFile.name, "/repo/src/first.ts");
  assert.equal(parsed.statistics.total.lines, 22);
  assert.equal(parsed.statistics.total.sources, 2);
  // jscpd 5.4 counts overlapping clone regions once per clone, so duplicated
  // lines may exceed total lines while staying within the reported clone spans.
  const overlappingStatistics = { total: { lines: 22, duplicatedLines: 23, sources: 2 } };
  const overlappingParsed = parseJscpdReport({
    duplicates: [clone, overlapping],
    statistics: overlappingStatistics,
  });
  assert.equal(overlappingParsed.statistics.total.duplicatedLines, 23);
  assert.equal(overlappingParsed.duplicates.length, 2);
  const malformed: unknown[] = [
    null,
    "report",
    { duplicates: "no", statistics },
    { duplicates: [null], statistics },
    { duplicates: [{ firstFile: null, secondFile: clone.secondFile, lines: 11 }], statistics },
    { duplicates: [{ firstFile: { name: 1, start: 1, end: 2 }, secondFile: clone.secondFile, lines: 11 }], statistics },
    { duplicates: [{ firstFile: { name: "a.ts", start: "1", end: 2 }, secondFile: clone.secondFile, lines: 11 }], statistics },
    { duplicates: [{ firstFile: { name: "a.ts", start: Number.NaN, end: 2 }, secondFile: clone.secondFile, lines: 11 }], statistics },
    { duplicates: [{ firstFile: clone.firstFile, secondFile: clone.secondFile, lines: 0 }], statistics },
    { duplicates: [{ firstFile: clone.firstFile, secondFile: clone.secondFile, lines: 1.5 }], statistics },
    { duplicates: [{ firstFile: clone.firstFile, secondFile: clone.secondFile }], statistics },
    { duplicates: [clone], statistics: null },
    { duplicates: [clone], statistics: { total: null } },
    { duplicates: [clone], statistics: { total: { lines: "22", duplicatedLines: 11, sources: 2 } } },
    { duplicates: [clone], statistics: { total: { lines: 22, duplicatedLines: 11 } } },
    { duplicates: [clone], statistics: { total: { lines: 0, duplicatedLines: 1, sources: 2 } } },
    { duplicates: [clone], statistics: { total: { lines: -22, duplicatedLines: 0, sources: 2 } } },
    { duplicates: [clone], statistics: { total: { lines: 22, duplicatedLines: -1, sources: 2 } } },
    { duplicates: [clone], statistics: { total: { lines: 22, duplicatedLines: 12, sources: 2 } } },
    { duplicates: [clone], statistics: { total: { lines: 22.5, duplicatedLines: 11, sources: 2 } } },
    { duplicates: [clone], statistics: { total: { lines: 22, duplicatedLines: 1.5, sources: 2 } } },
    { duplicates: [clone], statistics: { total: { lines: 22, duplicatedLines: 11, sources: -1 } } },
    { duplicates: [clone], statistics: { total: { lines: 22, duplicatedLines: 11, sources: 2.5 } } },
  ];
  for (const report of malformed) assert.throws(() => parseJscpdReport(report), /jscpd report/);
});

test("direct gate launchers preserve success and failure statuses", async () => {
  const duplicationScript = resolve(import.meta.dirname, "../scripts/duplication-gate.ts");
  const clean = packageFixture("launcher-pass", { threshold: 0 });
  writeFileSync(join(clean, "src", "one.ts"), "export const one = 1;\n");
  const success = spawnSync(process.execPath, [duplicationScript], { cwd: clean, encoding: "utf8" });
  assert.equal(success.status, 0, success.stderr);
  assert.match(success.stdout, /0% duplicated lines/);

  const lintScript = resolve(import.meta.dirname, "../scripts/lint.ts");
  const lintClean = join(root, "launcher-lint-pass");
  mkdirSync(lintClean);
  symlinkSync(resolve(import.meta.dirname, "../node_modules"), join(lintClean, "node_modules"), "dir");
  writeFileSync(join(lintClean, "index.ts"), "export const value: string = \"ok\";\n");
  const lintSuccess = spawnSync(process.execPath, [lintScript], { cwd: lintClean, encoding: "utf8" });
  assert.equal(lintSuccess.status, 0, lintSuccess.stderr);

  const lintDirty = join(root, "launcher-lint-fail");
  mkdirSync(lintDirty);
  symlinkSync(resolve(import.meta.dirname, "../node_modules"), join(lintDirty, "node_modules"), "dir");
  writeFileSync(join(lintDirty, "index.ts"), "export const value: any = 1;\n");
  assert.equal(await runLintGate({ cwd: lintDirty, files: ["."] }), 1);
  const lintFailure = spawnSync(process.execPath, [lintScript], { cwd: lintDirty, encoding: "utf8" });
  assert.equal(lintFailure.status, 1);
  assert.match(lintFailure.stderr, /Use a precise type instead of explicit any/);
});

test("duplication rejects unsupported installed jscpd majors before invoking an engine", async () => {
  for (const version of ["4.3.0", "6.0.0", undefined]) {
    const fixture = packageFixture(`unsupported-engine-${String(version)}`, { threshold: 0 });
    const engine = join(fixture, "node_modules", "jscpd");
    mkdirSync(engine, { recursive: true });
    writeFileSync(join(engine, "package.json"), JSON.stringify({ version }));
    await assert.rejects(analyzeDuplication({ repoRoot: fixture }), /jscpd >=5\.0\.0 <6\.0\.0 is required/);
  }
});

test("jscpd status and stderr survive failed cleanup of either scan", async (t) => {
  const repo = packageFixture("duplication-scratch-check", { threshold: 100, minTokens: 50 });
  const analyzer = join(repo, "node_modules", "jscpd");
  mkdirSync(analyzer, { recursive: true });
  writeFileSync(join(analyzer, "package.json"), '{"name":"jscpd","version":"5.0.0"}');
  writeFileSync(join(repo, "src", "input.ts"), "export const test = 1;");
  const scratch: string[] = [];
  const remove = fs.rmSync;
  const cleanup = Object.assign(new Error("jscpd scratch removal failed"), { code: "ENOTEMPTY" });
  t.mock.method(fs, "rmSync", (path: PathLike, options?: RmOptions) => {
    if (!basename(String(path)).startsWith("pm-ops-jscpd-")) return remove(path, options);
    scratch.push(String(path));
    throw cleanup;
  });
  syncBuiltinESMExports();
  try {
    // The main scan runs at the configured 50 tokens and the source-count
    // receipt at a zero-token floor, so 1 is the value neither scan passes:
    // its iteration is the one where both scans succeed and only the
    // cleanup failure surfaces.
    for (const tokens of [50, 0, 1]) {
      writeFileSync(join(analyzer, "run-jscpd.js"), `
        const tokens = Number(process.argv[process.argv.indexOf("--min-tokens") + 1]);
        if (tokens === ${tokens}) {
          console.error("original jscpd stderr at " + tokens);
          process.exit(37);
        }
        require("node:fs").writeFileSync("jscpd-report.json", JSON.stringify({
          duplicates: [], statistics: { total: { lines: 1, duplicatedLines: 0, sources: 1 } },
        }));
      `);
      const result = await gateFailureOutput(repo);
      assert.equal(result.logs, "");
      if (tokens === 1) assert.match(result.errors, /jscpd scratch removal failed/);
      else {
        assert.match(result.errors, new RegExp(`jscpd exited with status 37: original jscpd stderr at ${tokens}`));
        assert.doesNotMatch(result.errors, /scratch removal failed/);
      }
    }
    assert.equal(scratch.length, 3, "the foreground scanner requires one removal per invocation");
    assert.equal(new Set(scratch).size, 3);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    for (const directory of scratch) remove(directory, scratchRemovalOptions);
  }
  assert.ok(readFileSync(join(repo, "src", "input.ts"), "utf8"));
});
