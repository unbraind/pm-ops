import { scratchRemovalOptions } from "./support/scratch.ts";
/**
 * Regression tests for the TypeScript dependency nesting of a packed pm-ops.
 *
 * pm-ops pins its own TypeScript (7.1.2 after the stable-API migration:
 * `typescript/ast` and `typescript/ast/scanner`) as a regular dependency, so
 * a consumer that still installs TypeScript 7.0.2 at its root must keep
 * working: npm nests pm-ops' own copy under `node_modules/pm-ops` and the
 * docstring scanner resolves the stable subpaths there, while the consumer's
 * root copy — whose exports map predates the stable paths — is never asked
 * for them. These tests build that consumer tree for real and fail when the
 * docstring module is reverted to the removed `typescript/unstable/*` paths:
 * the nested 7.1.2 copy does not export them any more.
 */
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";

import { spawnSync } from "../subprocess.ts";

const source = process.cwd();
let root: string;

after(() => {
  rmSync(root, scratchRemovalOptions);
});

/**
 * The exports map of typescript 7.0.2, the newest version that still routes
 * the lexer through the `typescript/unstable/*` subpaths npm removed when
 * TypeScript 7.1 promoted the API to the stable `typescript/ast` paths.
 */
const TYPESCRIPT_7_0_2_EXPORTS = {
  "./package.json": "./package.json",
  ".": "./lib/version.cjs",
  "./unstable/sync": "./dist/api/sync/api.js",
  "./unstable/async": "./dist/api/async/api.js",
  "./unstable/fs": "./dist/api/fs.js",
  "./unstable/proto": "./dist/api/proto.js",
  "./unstable/ast": "./dist/ast/index.js",
  "./unstable/ast/is": "./dist/ast/is.js",
  "./unstable/ast/factory": "./dist/ast/factory.generated.js",
  "./unstable/ast/utils": "./dist/ast/utils.js",
  "./unstable/ast/scanner": "./dist/ast/scanner.js",
  "./unstable/ast/visitor": "./dist/ast/visitor.js",
  "./unstable/ast/clone": "./dist/ast/clone.js",
} as const;

/** Build a consumer whose root TypeScript answers 7.0.2 and whose pm-ops nests its own 7.1.2. */
function buildConsumer(name: string): string {
  const consumer = join(root, name);
  const packageDir = join(consumer, "node_modules", "pm-ops");
  mkdirSync(join(packageDir, "dist"), { recursive: true });
  mkdirSync(join(packageDir, "node_modules"), { recursive: true });
  writeFileSync(join(consumer, "package.json"), `${JSON.stringify({ name, private: true, type: "module" })}\n`);
  // The consumer's own TypeScript: the 7.0.2 exports map, without the stable
  // subpaths, exactly as a consumer root pinned before the 7.1 promotion.
  const rootTypescript = join(consumer, "node_modules", "typescript");
  mkdirSync(join(rootTypescript, "lib"), { recursive: true });
  writeFileSync(join(rootTypescript, "package.json"), `${JSON.stringify({
    name: "typescript",
    version: "7.0.2",
    exports: TYPESCRIPT_7_0_2_EXPORTS,
  })}\n`);
  writeFileSync(join(rootTypescript, "lib", "version.cjs"), "module.exports = { version: '7.0.2' };\n");
  // The packed pm-ops: its built docstring module and its own nested
  // TypeScript, symlinked to the package's real installed dependency.
  for (const file of ["docstrings.js", "docstrings.d.ts", "regular-input.js", "regular-input.d.ts"]) {
    cpSync(join(source, "dist", file), join(packageDir, "dist", file));
  }
  writeFileSync(join(packageDir, "package.json"), `${JSON.stringify({
    name: "pm-ops",
    version: "0.0.0-local",
    type: "module",
    exports: {
      "./docstrings": {
        types: "./dist/docstrings.d.ts",
        default: "./dist/docstrings.js",
      },
    },
    dependencies: { typescript: "7.1.2" },
  })}\n`);
  symlinkSync(
    resolve(source, "node_modules", "typescript"),
    join(packageDir, "node_modules", "typescript"),
    "junction",
  );
  return consumer;
}

/** Run the consumer's docstring analysis and return its parsed report. */
function runConsumer(consumer: string, fixture: string): { status: number | null; stdout: string; stderr: string } {
  const script = join(consumer, "analyze.mjs");
  writeFileSync(script, [
    'import assert from "node:assert/strict";',
    'import { createRequire } from "node:module";',
    'import { analyzeDocstringCoverage } from "pm-ops/docstrings";',
    "const require = createRequire(import.meta.url);",
    'assert.equal(require("typescript/package.json").version, "7.0.2",',
    '  "the consumer root must still hold its own TypeScript 7.0.2");',
    'const report = analyzeDocstringCoverage({ root: process.argv[2] });',
    "console.log(JSON.stringify(report));",
    "",
  ].join("\n"));
  return spawnSync(process.execPath, [script, fixture], { cwd: consumer, encoding: "utf8", timeout: 60_000 });
}

test("the packed docstring scanner works in a consumer whose root pins typescript 7.0.2", () => {
  root = mkdtempSync(join(tmpdir(), "pm-ops-ts-consumer-"));
  try {
    const consumer = buildConsumer("nested-consumer");
    const fixture = join(consumer, "fixture-src");
    mkdirSync(fixture);
    writeFileSync(join(fixture, "undocumented.ts"), "export function missingDocstring(): void {}\n");
    const result = runConsumer(consumer, fixture);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout) as { files_scanned: number; violations: { symbol: string }[] };
    assert.equal(report.files_scanned, 1);
    assert.equal(report.violations[0]?.symbol, "missingDocstring");
    const nested = JSON.parse(readFileSync(
      join(consumer, "node_modules", "pm-ops", "node_modules", "typescript", "package.json"),
      "utf8",
    )) as { version?: unknown };
    assert.equal(nested.version, "7.1.2");
  } finally {
    rmSync(root, scratchRemovalOptions);
  }
});
