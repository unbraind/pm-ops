/** Token-preserving npm argument parsing shared by the shell and release contracts. */
import { npmCommands, npmOptionKinds, npmShorthands, type NpmValueKind } from "./npm-option-data.ts";

/** An argument and its origin in the shell scanner's input. */
export interface NpmArgument {
  value: string;
  argumentIndex: number;
  unresolved?: boolean;
  maySplit?: boolean;
}

/** Include exact names and unique prefixes, giving exact names precedence. */
function optionPrefixes(names: string[]): ReadonlyMap<string, string | undefined> {
  const prefixes = new Map<string, string | undefined>();
  for (const name of names) {
    for (let length = 1; length < name.length; length++) {
      const prefix = name.slice(0, length);
      prefixes.set(prefix, prefixes.has(prefix) ? undefined : name);
    }
  }
  for (const name of names) prefixes.set(name, name);
  return prefixes;
}

const configPrefixes = optionPrefixes(Object.keys(npmOptionKinds));
const aliasPrefixes = optionPrefixes(Object.keys(npmShorthands));
const commandPrefixes = optionPrefixes(Object.keys(npmCommands));
const singleAliases = new Set(Object.keys(npmShorthands).filter(name => name.length === 1));

/** Resolve exact options, exact aliases, grouped aliases, then unique abbreviations. */
function expandShorthand(name: string): readonly string[] | undefined {
  if (Object.hasOwn(npmOptionKinds, name)) return undefined;
  if (Object.hasOwn(npmShorthands, name)) return npmShorthands[name];
  const letters = [...name];
  if (letters.length && letters.every(letter => singleAliases.has(letter))) return letters.flatMap(letter => npmShorthands[letter]);
  const alias = aliasPrefixes.get(name);
  return alias && !configPrefixes.get(name) ? npmShorthands[alias] : undefined;
}

const retiredSwitches = new Set(["always-spawn", "ignore-existing", "shell-auto-fallback"]);
const retiredOptions = new Set(["npm", "node-arg", "n"]);
const frontendSwitches = new Set([
  ...retiredSwitches, ...Object.entries(npmOptionKinds).filter(([, types]) => types.includes("boolean")).map(([name]) => name),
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
    } else if (!retired && Object.hasOwn(npmShorthands, key)) {
      const expansion = npmShorthands[key]!;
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
      // An expansion may disappear or produce extra words. Do not discard
      // evidence of an unproved operand while applying npx's retired options.
      const operand = takesNext ? words[index + 1] : undefined;
      if (word.unresolved || word.maySplit || operand?.unresolved || operand?.maySplit) break;
      words.splice(index, takesNext ? 2 : 1);
      index--;
    } else if (takesNext) {
      index++;
    }
  }
  return words;
}

/** One npm option's raw value before nopt type cleaning. */
function readOperand(types: readonly NpmValueKind[], negated: boolean | undefined, next: string | undefined, attached: boolean):
{ value: string | boolean | number | null; consumes?: boolean } {
  const boolean = negated !== undefined || types.includes("boolean") ||
    (types.length === 0 && !attached) || (next === "false" && types.includes("null"));
  if (boolean) {
    if (next === "true" || next === "false") return { value: (next === "true") !== !!negated, consumes: true };
    if (next && types.length > 1) {
      if (types.includes(`=${next}`)) return { value: next, consumes: true };
      if (types.includes("null") && next === "null") return { value: null, consumes: true };
      if (types.includes("number") && !/^-{2,}[^-]/.test(next) && !isNaN(Number(next))) {
        return { value: Number(next), consumes: true };
      }
      if (types.includes("string") && !/^-[^-]/.test(next)) return { value: next, consumes: true };
    }
    return { value: !negated };
  }
  if (types.length === 1 && types[0] === "string" && (next === undefined || /^-{1,2}[^-]+/.test(next))) return { value: "" };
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
  /** Whether an option before the first positional leaves its identity unproved. */
  leadingAmbiguous: boolean;
  endOfOptions: boolean;
  yes?: boolean | null;
  packages: string[];
  call?: NpmArgument;
} {
  const words = [...args];
  const positional: NpmArgument[] = [];
  const options: NpmOption[] = [];
  let yes: boolean | null | undefined;
  const packages: string[] = [];
  let ambiguous = false;
  let endOfOptions = false;
  let leadingAmbiguous: boolean | undefined;
  let call: NpmArgument | undefined;
  for (let index = 0; index < words.length; index++) {
    const word = words[index]!;
    if (/^-{2,}$/.test(word.value)) {
      endOfOptions = true;
      leadingAmbiguous ??= ambiguous;
      positional.push(...words.slice(index + 1));
      break;
    }
    if (!word.value.startsWith("-") || word.value === "-") {
      leadingAmbiguous ??= ambiguous;
      positional.push(word);
      ambiguous ||= word.unresolved === true || word.maySplit === true;
      continue;
    }

    const equals = word.value.indexOf("=");
    const name = equals < 0 ? word.value : word.value.slice(0, equals);
    if (equals >= 0) words.splice(index + 1, 0, { ...word, value: word.value.slice(equals + 1) });
    const expansion = expandShorthand(name.replace(/^-+/, ""));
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
    key = configPrefixes.get(key) ?? key;
    const operand = words[index + 1];
    const types = Object.hasOwn(npmOptionKinds, key) ? npmOptionKinds[key] : [];
    const read = readOperand(types, negated, operand?.value, equals >= 0);
    const switchLike = negated !== undefined || types.includes("boolean");
    ambiguous ||= types.length === 0 || word.maySplit === true || (word.unresolved === true && equals < 0)
      || (read.consumes && operand?.maySplit === true)
      || ((!switchLike || equals >= 0) && !read.consumes)
      || (negated !== undefined && types.includes("host-value"))
      || (types.length > 0 && types.every(type => type.startsWith("=")) && !types.includes(`=${read.value}`))
      || (operand?.unresolved === true && switchLike && !operand.value.startsWith("-"));
    options.push({ key, value: read.value, argumentIndex: word.argumentIndex });
    if (read.consumes) index++;
    if (key === "yes" && (typeof read.value === "boolean" || read.value === null)) yes = read.value;
    if (key === "package") packages.push(String(read.value).trim());
    if (key === "call") call = { ...(read.consumes ? operand! : word), value: String(read.value).trim() };
  }
  return { positional, options, ambiguous, leadingAmbiguous: leadingAmbiguous ?? ambiguous, endOfOptions, yes, packages, call };
}

/** Split npm's own configuration and verb from positional arguments and exec argv. */
export function classifyNpmArgv(program: "npm" | "npx", words: NpmArgument[]) {
  const parsed = parseNpmArgv(program === "npx" ? npxFrontend(words) : words);
  const verb = program === "npm" ? parsed.positional.shift() : undefined;
  const name = program === "npx" ? "exec" : verb?.value.replace(/[A-Z]/g, letter => "-" + letter.toLowerCase());
  const command = name && commandPrefixes.get(name);
  const canonical = command === undefined ? undefined : npmCommands[command];
  const child = canonical === "exec" ? parsed.positional : undefined;
  const childUnresolved = child?.[0]?.unresolved === true || child?.[0]?.maySplit === true;
  const call = parsed.call && (parsed.call.value !== "" || parsed.call.unresolved || parsed.call.maySplit) ? parsed.call : undefined;
  // npm rejects a nonempty call alongside a positional command before it
  // acquires or launches anything. Expanding words can remove that conflict.
  const conflictingCall = Boolean(call?.value && child?.length && !parsed.ambiguous &&
    words.every(word => !word.unresolved && !word.maySplit));
  return { ...parsed, verb, name, canonical, child, childUnresolved, call, conflictingCall };
}
