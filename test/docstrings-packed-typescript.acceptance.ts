import { scratchRemovalOptions } from "./support/scratch.ts";
import { packedConsumerEnv, runPackedConsumer } from "./support/packed-npm-consumer.ts";
/**
 * Accept the packed docstring gate in an npm consumer that pins typescript
 * 7.0.2 at its root.
 *
 * pm-ops depends on the TypeScript version its own docstring module is built
 * against (7.1.2, whose exports map removed the `typescript/unstable/*`
 * subpaths and added the stable `typescript/ast` paths), so npm nests that
 * copy under the installed pm-ops while the consumer keeps its own 7.0.2 at
 * the root. The real `npm pack` and `npm install` prove the nesting, and the
 * consumer's gate run proves the scanner resolves the stable subpaths through
 * the nested copy rather than the consumer's root, which does not export
 * them. No publication or existing tracker mutation is performed.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const source = process.cwd();
const root = mkdtempSync(join(tmpdir(), "pm-ops-packed-typescript-"));
const env = packedConsumerEnv();

try {
  runPackedConsumer(source, "npm", ["pack", "--pack-destination", root], env);
  const archive = readdirSync(root).find((file) => file.endsWith(".tgz"));
  assert.ok(archive);
  const cwd = join(root, "consumer");
  mkdirSync(join(cwd, "scripts"), { recursive: true });
  mkdirSync(join(cwd, "src"));
  writeFileSync(join(cwd, "package.json"), JSON.stringify({
    name: "synthetic-typescript-consumer", version: "1.0.0", private: true, type: "module",
    devDependencies: { "pm-ops": `file:${join(root, archive)}`, typescript: "7.0.2" },
    scripts: { docstring: "node scripts/docstring-gate.ts" },
  }));
  writeFileSync(join(cwd, "scripts", "docstring-gate.ts"),
    'import { analyzeDocstringCoverage } from "pm-ops/docstrings";\n'
    + 'import { createRequire } from "node:module";\n'
    + 'const require = createRequire(import.meta.url);\n'
    + 'if (require("typescript/package.json").version !== "7.0.2") process.exit(3);\n'
    + 'const report = analyzeDocstringCoverage({ root: process.cwd(), sourceDirs: ["src"] });\n'
    + 'if (report.files_scanned !== 1 || report.violations.length !== 1) process.exit(4);\n'
    + 'console.log(`docstring: ${report.files_scanned} file, ${report.violations.length} violation`);\n');
  writeFileSync(join(cwd, "src", "undocumented.ts"), "export function missingDocstring(): void {}\n");
  runPackedConsumer(cwd, "npm", ["install", "--ignore-scripts"], env);
  // npm nests pm-ops' own TypeScript instead of deduping it onto the
  // consumer's 7.0.2 root copy: the stable subpaths resolve through the nest.
  assert.equal(
    JSON.parse(readFileSync(join(cwd, "node_modules", "typescript", "package.json"), "utf8")).version,
    "7.0.2",
  );
  const nested = join(cwd, "node_modules", "pm-ops", "node_modules", "typescript");
  assert.equal(JSON.parse(readFileSync(join(nested, "package.json"), "utf8")).version, "7.1.2");
  assert.match(runPackedConsumer(cwd, "npm", ["run", "docstring"], env), /docstring: 1 file, 1 violation/);
  console.log("npm: packed docstring gate with typescript 7.0.2 at the consumer root PASS");
} finally {
  rmSync(root, scratchRemovalOptions);
}
