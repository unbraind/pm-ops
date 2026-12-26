/**
 * Canonical strict flat configuration for every fleet TypeScript repository.
 *
 * Babel supplies the ESLint parser because typescript-eslint rejects the
 * TypeScript 7 compiler peer range used by part of the fleet. TypeScript stays
 * the authoritative compiler; Babel only supplies ESLint's ESTree syntax tree.
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";

import babelParser from "@babel/eslint-parser";
import { ESLint } from "eslint";
import { defineConfig, includeIgnoreFile } from "eslint/config";
import type { Linter, Rule } from "eslint";

/** Inputs for constructing a reusable flat policy in a consumer package. */
export interface FleetEslintConfigOptions {
  /** Additional repository-relative ignore globs appended to the fleet defaults. */
  readonly ignores?: readonly string[];
  /** Globs of generated files, which need not be TypeScript. `runLintGate` reads them from `.gitignore`. */
  readonly generated?: readonly string[];
}

const forbiddenSyntax = [
  { selector: "TSAnyKeyword", message: "Use a precise type instead of explicit any." },
  { selector: "ImportExpression", message: "Dynamic imports are forbidden; use a top-level import." },
  { selector: "TSImportType", message: "Inline type imports are forbidden; use a top-level type import." },
  { selector: "TSParameterProperty", message: "Parameter properties require non-erasable emit." },
  { selector: "TSEnumDeclaration", message: "Enums require non-erasable emit; use literal unions." },
  { selector: "TSModuleDeclaration", message: "Namespaces and TypeScript modules are forbidden." },
  { selector: "TSImportEqualsDeclaration", message: "Import-equals syntax is forbidden." },
  { selector: "TSExportAssignment", message: "Export-equals syntax is forbidden." },
] as const;

const defaultIgnores = [
  ".agents/**",
  "coverage/**",
  "dist/**",
  "dist-test/**",
  "node_modules/**",
] as const;

/** Authored sources are TypeScript. Samples of foreign code live below a `fixtures` folder. */
const otherSources = ["**/*.js", "**/*.mjs", "**/*.cjs", "**/*.jsx", "**/*.html"];

/** Reports every file that it sees. */
const typescriptOnly: Rule.RuleModule = {
  meta: { type: "problem", schema: [], messages: {
    typescriptOnly: "Write this file in TypeScript. Generated output belongs in `ignores`, a sample of foreign code below a `fixtures` folder.",
  } },
  create: context => ({ Program: node => context.report({ node, messageId: "typescriptOnly" }) }),
};

/** Yields an empty program for any text, so HTML and broken samples need no parser and a comment in the file cannot switch
 * the rule off. ESLint needs the name to serialize the configuration for its cache. */
const emptyProgramParser: Linter.Parser = {
  meta: { name: "fleet-empty-program", version: "1" },
  parse: text => ({ type: "Program", sourceType: "module", body: [], tokens: [], comments: [], range: [0, text.length],
    loc: { start: { line: 1, column: 0 }, end: { line: 1, column: 0 } } }),
};

const rules: Linter.RulesRecord = {
  "constructor-super": "error",
  "eqeqeq": ["error", "always"],
  "no-array-constructor": "error",
  "no-async-promise-executor": "error",
  "no-constant-binary-expression": "error",
  "no-constructor-return": "error",
  "no-debugger": "error",
  "no-dupe-args": "error",
  "no-dupe-class-members": "error",
  "no-dupe-else-if": "error",
  "no-duplicate-imports": ["error", { allowSeparateTypeImports: true }],
  "no-fallthrough": "error",
  "no-import-assign": "error",
  "no-new-native-nonconstructor": "error",
  "no-promise-executor-return": "error",
  "no-restricted-syntax": ["error", ...forbiddenSyntax],
  "no-self-assign": "error",
  "no-setter-return": "error",
  "no-shadow-restricted-names": "error",
  "no-sparse-arrays": "error",
  "no-unexpected-multiline": "error",
  "no-unmodified-loop-condition": "error",
  "no-unreachable": "error",
  "no-unreachable-loop": "error",
  "no-unsafe-finally": "error",
  "no-unsafe-negation": "error",
  "no-unsafe-optional-chaining": "error",
  "no-unused-private-class-members": "error",
  "no-useless-backreference": "error",
  "no-useless-catch": "error",
  "no-useless-escape": "error",
  "no-var": "error",
  "prefer-const": "error",
  "prefer-object-has-own": "error",
  "require-atomic-updates": "error",
  "use-isnan": "error",
  "valid-typeof": "error",
};

/**
 * Build the fleet's strict, TypeScript-aware ESLint flat configuration.
 *
 * Tracked JavaScript and HTML fail as well, because authored fleet sources are
 * TypeScript. `ignores` exempts generated files.
 *
 * The returned array is intentionally a fresh flat-config value, so a
 * consumer can append its own project-specific config without mutating the
 * canonical policy or another ESLint invocation.
 *
 * @param options - Optional additional ignore globs for generated files.
 * @returns ESLint flat-config entries ready for `ESLint` or `eslint`.
 */
export function fleetEslintConfig(
  options: FleetEslintConfigOptions = {},
): Linter.Config[] {
  return defineConfig([
    {
      ignores: [...defaultIgnores, ...(options.ignores ?? [])],
    },
    {
      files: ["**/*.ts"],
      languageOptions: {
        ecmaVersion: "latest",
        sourceType: "module",
        parser: babelParser,
        parserOptions: {
          requireConfigFile: false,
          babelOptions: {
            babelrc: false,
            configFile: false,
            parserOpts: {
              plugins: [["typescript", { disallowAmbiguousJSXLike: true }]],
            },
          },
        },
      },
      linterOptions: {
        reportUnusedDisableDirectives: "error",
      },
      rules,
    },
    // Without a parser of its own, ESLint would read a .js sample below `fixtures` and fail on its syntax.
    { files: otherSources, languageOptions: { parser: emptyProgramParser } },
    {
      files: otherSources,
      ignores: ["**/fixtures/**", ...(options.generated ?? [])],
      plugins: { fleet: { meta: { name: "fleet", version: "1" }, rules: { "typescript-only": typescriptOnly } } },
      rules: { "fleet/typescript-only": "error" },
    },
  ]);
}

/** Globs of the files that a `.gitignore` names. An entry can be a folder, and here ESLint matches files only. */
function generatedFiles(ignoreFile: string): string[] {
  if (!existsSync(ignoreFile)) return [];
  return (includeIgnoreFile(ignoreFile).ignores ?? []).flatMap(glob => glob.endsWith("/") ? [`${glob}**`] : [glob, `${glob}/**`]);
}

/** Inputs for the canonical lint launcher. */
export interface RunLintGateOptions {
  /** Directory ESLint treats as the project root. */
  readonly cwd?: string;
  /** Files or directories to lint; defaults to the current project. */
  readonly files?: readonly string[];
  /** Additional repository-relative ignore globs. */
  readonly ignores?: readonly string[];
}

/**
 * Run the canonical lint policy, print stylish diagnostics, and return a status.
 *
 * @param options - Optional project root, lint paths, and additional ignores.
 * @returns `0` for a clean result and `1` when ESLint reports findings.
 */
export async function runLintGate(options: RunLintGateOptions = {}): Promise<number> {
  const eslint = new ESLint({
    cwd: options.cwd,
    overrideConfigFile: true,
    overrideConfig: fleetEslintConfig({
      ignores: options.ignores,
      generated: generatedFiles(resolve(options.cwd ?? ".", ".gitignore")),
    }),
  });
  const results = await eslint.lintFiles([...(options.files ?? ["."])]);
  const formatter = await eslint.loadFormatter("stylish");
  const output = formatter.format(results);
  if (output) console.error(output);
  return results.some(({ errorCount, warningCount }) => errorCount + warningCount > 0) ? 1 : 0;
}
