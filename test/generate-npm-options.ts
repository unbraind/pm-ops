/** Regenerate the release guards' option data from the pinned npm distribution. */
import { readFileSync, writeFileSync } from "node:fs";
import { npmCommands, npmShorthands, pinnedNpmOptionKinds } from "./npm-argv.ts";

const { packageManager } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { packageManager: string };
const data = [
  ["npmOptionKinds", "NpmValueKind", pinnedNpmOptionKinds()],
  ["npmShorthands", "string", npmShorthands],
] as const;
const blocks = data.map(([name, kind, entries]) => [
  `/** ${name === "npmOptionKinds" ? "Operand kinds by canonical npm option." : "Option expansions by npm shorthand."} */`,
  `export const ${name}: Readonly<Record<string, readonly ${kind}[]>> = {`,
  ...Object.keys(entries).sort().map(key => `  ${JSON.stringify(key)}: ${JSON.stringify(entries[key])},`),
  "};",
].join("\n"));
writeFileSync(new URL("../npm-option-data.ts", import.meta.url), `/**
 * Option data from ${packageManager}. Regenerate with \`node test/generate-npm-options.ts\` using the pinned CLI.
 * Classification is independent of the consumer's installed npm version.
 */

/** Operand distinctions needed for argv ownership, with literal strings prefixed by '='. */
export type NpmValueKind = "boolean" | "string" | "number" | "null" | "value" | "host-value" | \`=\${string}\`;

${blocks.join("\n\n")}

/** Canonical npm subcommands and their explicit aliases. */
export const npmCommands: Readonly<Record<string, string>> = {
${Object.entries(Object.fromEntries(npmCommands.commands.map(command => [command, command]).concat(Object.entries(npmCommands.aliases))))
    .sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `  ${JSON.stringify(key)}: ${JSON.stringify(value)},`).join("\n")}
};
`);
