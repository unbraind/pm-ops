/** Token-preserving npm argument parsing shared by the shell and release contracts. */
import { createRequire } from "node:module";

/** An argument and its origin in the shell scanner's input. */
export interface NpmArgument {
  value: string;
  argumentIndex: number;
  unresolved?: boolean;
  maySplit?: boolean;
}

/** The option validators supplied by npm's configuration package. */
type Types = Record<string, unknown>;
type Shorthands = Record<string, string[]>;
type Abbreviations = Record<string, string | undefined>;
interface Nopt {
  lib: {
    resolveShort(word: string, short: Abbreviations, long: Abbreviations, options: { shorthands: Shorthands }): string[] | null | undefined;
  };
  clean(data: Record<string, unknown>, types: Types): void;
  (types: Types, shorthands: Shorthands, args: string[], slice: number): {
    argv: { remain: string[] };
    yes?: boolean | null;
    package?: string[];
    call?: string;
  };
}

const require = createRequire(import.meta.url);
const fromConfig = createRequire(require.resolve("@npmcli/config"));
const { definitions, shorthands } = require("@npmcli/config/lib/definitions") as {
  definitions: Record<string, { type: unknown }>;
  shorthands: Shorthands;
};
// Loading Config also installs npm's type validators into its bundled nopt.
const { getTypesFromDefinitions } = require("@npmcli/config") as {
  getTypesFromDefinitions(defs: typeof definitions): { types: Types };
};
const npmOptionTypes = getTypesFromDefinitions(definitions).types;
const fromNopt = createRequire(fromConfig.resolve("nopt"));
const abbreviate = fromNopt("abbrev") as (names: string[]) => Abbreviations;
/** Use the same shorthand expansion and value cleaning as npm. */
export const npmNopt = fromConfig("nopt") as Nopt;
const configPrefixes = abbreviate(Object.keys(npmOptionTypes));
const aliasPrefixes = abbreviate(Object.keys(shorthands));
const optionTypes = new Map(Object.entries(npmOptionTypes).map(([name, type]) =>
  [name, Array.isArray(type) ? type as unknown[] : [type]]));

const retiredSwitches = new Set(["always-spawn", "ignore-existing", "shell-auto-fallback"]);
const retiredOptions = new Set(["npm", "node-arg", "n"]);
const frontendSwitches = new Set([
  ...retiredSwitches, ...[...optionTypes].filter(([, types]) => types.includes(Boolean)).map(([name]) => name),
  "no-install", "quiet", "q", "v", "help", "h",
]);
const frontendOptions = new Set([...retiredOptions, "package", "p", "cache", "userconfig", "call", "c", "shell"]);

/** Apply npx's own rewrites before npm parses the forwarded args. */
export function npxFrontend(args: NpmArgument[]): NpmArgument[] {
  const words = [...args];
  for (let index = 0; index < words.length; index++) {
    const word = words[index]!;
    if (word.value === "--") break;
    if (!word.value.startsWith("-")) {
      words.splice(index, 0, { ...word, value: "--" });
      break;
    }
    const match = /^-+([^=]*)(?:=([\s\S]*))?$/.exec(word.value)!;
    const key = match[1]!;
    const inline = match[2];
    const retired = retiredSwitches.has(key) || retiredOptions.has(key);
    const replacement = key === "p" ? "--package" : key === "shell" ? "--script-shell" : undefined;
    if (replacement !== undefined) {
      words[index] = { ...word, value: replacement + (inline === undefined ? "" : "=" + inline) };
    } else if (key === "no-install") {
      // npm 11.21.0 throws away the operand. The bootstrap policy does not
      // accept an explicitly disabled opt-out as proof against acquisition.
      words[index] = { ...word, value: inline === "false" ? "--yes=true" : "--yes=false" };
    } else if (!retired && Object.hasOwn(shorthands, key)) {
      const expansion = shorthands[key]!;
      words.splice(index, 1, ...[...expansion, ...(inline === undefined ? [] : [inline])]
        .map(value => ({ ...word, value })));
      index--;
      continue;
    }

    // Unknown spellings (including groups) stay intact for npm. npx still
    // skips their next non-option word before looking for the child boundary.
    const takesNext = inline === undefined && !frontendSwitches.has(key) &&
      (frontendOptions.has(key) || !words[index + 1]?.value.startsWith("-"));
    if (retired) {
      words.splice(index, takesNext ? 2 : 1);
      index--;
    } else if (takesNext) {
      index++;
    }
  }
  return words;
}

/** One npm option's raw value before nopt type cleaning. */
function readOperand(types: unknown[], negated: boolean | undefined, next: string | undefined, attached: boolean):
{ value: string | boolean | number | null; consumes?: boolean } {
  const boolean = negated !== undefined || types.includes(Boolean) ||
    (types.length === 0 && !attached) || (next === "false" && types.includes(null));
  if (boolean) {
    if (next === "true" || next === "false") return { value: (next === "true") !== !!negated, consumes: true };
    if (next && types.length > 1) {
      if (types.includes(next)) return { value: next, consumes: true };
      if (types.includes(null) && next === "null") return { value: null, consumes: true };
      if (types.includes(Number) && !/^-{2,}[^-]/.test(next) && !isNaN(Number(next))) {
        return { value: Number(next), consumes: true };
      }
      if (types.includes(String) && !/^-[^-]/.test(next)) return { value: next, consumes: true };
    }
    return { value: !negated };
  }
  if (types.length === 1 && types[0] === String && (next === undefined || /^-{1,2}[^-]+/.test(next))) return { value: "" };
  if (next === undefined || /^-{2,}$/.test(next)) return { value: true };
  return { value: next, consumes: true };
}

/** A canonical npm option and its value before type cleaning. */
export interface NpmOption {
  key: string;
  value: string | boolean | number | null;
  argumentIndex: number;
}

/** Keep original token identities while using npm's shorthand, type and operand rules. */
export function parseNpmArgv(args: NpmArgument[]): {
  positional: NpmArgument[];
  options: NpmOption[];
  ambiguous: boolean;
  yes?: boolean | null;
  packages: string[];
  call?: NpmArgument;
} {
  const words = [...args];
  const positional: NpmArgument[] = [];
  const options: NpmOption[] = [];
  const acquisition: Record<string, unknown> = Object.create(null);
  let ambiguous = false;
  let callOrigin: NpmArgument | undefined;
  for (let index = 0; index < words.length; index++) {
    const word = words[index]!;
    if (/^-{2,}$/.test(word.value)) {
      positional.push(...words.slice(index + 1));
      break;
    }
    if (!word.value.startsWith("-") || word.value === "-") {
      positional.push(word);
      continue;
    }

    const equals = word.value.indexOf("=");
    const name = equals < 0 ? word.value : word.value.slice(0, equals);
    if (equals >= 0) words.splice(index + 1, 0, { ...word, value: word.value.slice(equals + 1) });
    const expansion = npmNopt.lib.resolveShort(name, aliasPrefixes, configPrefixes, { shorthands });
    if (expansion && expansion[0] !== name) {
      words.splice(index, 1, ...expansion.map(value => ({ ...word, value })));
      index--;
      continue;
    }

    let key = name.replace(/^-+/, "");
    let negated: boolean | undefined;
    while (key.toLowerCase().startsWith("no-")) {
      key = key.slice(3);
      negated = !negated;
    }
    key = Object.hasOwn(configPrefixes, key) ? configPrefixes[key]! : key;
    const operand = words[index + 1];
    const types = optionTypes.get(key) ?? [];
    const read = readOperand(types, negated, operand?.value, equals >= 0);
    const switchLike = negated !== undefined || types.includes(Boolean);
    ambiguous ||= types.length === 0 || word.maySplit === true || (word.unresolved === true && equals < 0)
      || (read.consumes && operand?.maySplit === true)
      || ((!switchLike || equals >= 0) && !read.consumes)
      || (types.length > 0 && types.every(type => typeof type === "string") && !types.some(type => type === read.value))
      || (operand?.unresolved === true && switchLike && !operand.value.startsWith("-"));
    options.push({ key, value: read.value, argumentIndex: word.argumentIndex });
    if (read.consumes) index++;
    if (key === "yes") acquisition.yes = read.value;
    if (key === "package") ((acquisition.package ??= []) as unknown[]).push(read.value);
    if (key === "call") {
      acquisition.call = read.value;
      callOrigin = read.consumes ? operand : word;
    }
  }
  npmNopt.clean(acquisition, npmOptionTypes);
  return {
    positional,
    options,
    ambiguous,
    yes: acquisition.yes as boolean | null | undefined,
    packages: (acquisition.package ?? []) as string[],
    call: callOrigin && typeof acquisition.call === "string" ? { ...callOrigin, value: acquisition.call } : undefined,
  };
}

/** Split npm's own configuration and verb from positional arguments and exec argv. */
export function classifyNpmArgv(program: "npm" | "npx", words: NpmArgument[]) {
  const parsed = parseNpmArgv(program === "npx" ? npxFrontend(words) : words);
  const verb = program === "npm" ? parsed.positional.shift() : undefined;
  const name = program === "npx" ? "exec" : verb?.value.replace(/[A-Z]/g, letter => "-" + letter.toLowerCase());
  const child = name === "exec" || name === "x" || name === "exe" ? parsed.positional : undefined;
  return { ...parsed, verb, name, child };
}
