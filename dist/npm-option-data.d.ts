/**
 * Option data from npm@11.21.0. Regenerate with `node test/generate-npm-options.ts` using the pinned CLI.
 * Classification is independent of the consumer's installed npm version.
 */
/** Operand distinctions needed for argv ownership, with literal strings prefixed by '='. */
export type NpmValueKind = "boolean" | "string" | "number" | "null" | "value" | "host-value" | `=${string}`;
/** Operand kinds by canonical npm option. */
export declare const npmOptionKinds: Readonly<Record<string, readonly NpmValueKind[]>>;
/** Option expansions by npm shorthand. */
export declare const npmShorthands: Readonly<Record<string, readonly string[]>>;
/** Canonical npm subcommands and their explicit aliases. */
export declare const npmCommands: Readonly<Record<string, string>>;
//# sourceMappingURL=npm-option-data.d.ts.map