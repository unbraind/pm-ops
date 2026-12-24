/** Compare the release guards with Bash argv and the pinned npm parser, without running npm commands. */
import assert from "node:assert/strict";
import { spawnSync } from "../subprocess.ts";
import { auditPublishAttestation } from "../attestation.ts";
import { globalNpmInstalls } from "./global-npm-guard.ts";
import { npmCommands, npmNopt, npmOptionTypes, npmShorthands, upstreamNpx } from "./npm-argv.ts";

const prefixes = [
  "", "sudo -n", "sudo -u nobody", "sudo -T 10", "sudo --command-timeout 20", "sudo --fixture",
  "env FIXTURE=1", "env -u FIXTURE", "xargs", "nice -n 5", "timeout 1", "timeout --preserve-status 1",
  "call", "cmd /c", "powershell -Command", "pwsh -c",
];
const launchers = ["npm", "npx", "npm.cmd", "NPM.CMD", String.raw`"C:\Program Files\nodejs\npm.cmd"`];
const entries = ["exec", "x", "ex", "run", "run-script", "rum", "urn", "explore", "view", "info", "publish", "publ", "install", "i", "update", "up", "set", "c set"];
const options = ["", "-g", "--quiet", "--logs-dir publish", "--logs-dir update", "--location=project", "-L=global",
  "--global=false", "-d=node", "--call=''", "--fixture-option", "--yes", '--cache "cache directory"'];
const operands = ["", "node --version", "node npm publish", "npm publish", "npm publish --provenance",
  "npm install -g npm", "npm install -g fixture", "npm update --global", "bash -c 'npm publish'",
  "update", "install", "fixture", "global=true", "fixture=value", "$VAR", '"$@"'];
const windowsPrefix = /^(?:call|cmd |powershell |pwsh )/;

export const corpusSeeds = [0x353a, 0x397b, 0x554c];

/** Generate reproducible combinations across the launcher, npm boundary, and child. */
export function generatedNpmLines(seed: number, size: number): string[] {
  let state = seed;
  const pick = <T,>(values: readonly T[]): T => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return values[Math.floor(state / 0x100000000 * values.length)]!;
  };
  const lines = new Set<string>();
  while (lines.size < size) {
    const prefix = pick(prefixes);
    const launcher = pick(launchers);
    const entry = launcher === "npx" ? "" : pick(entries);
    const before = pick(options);
    const after = pick(options);
    const end = pick(["", "--"]);
    const operand = pick(operands);
    const body = [launcher, before, entry, after, end, operand].filter(Boolean).join(" ");
    const quoted = /^(?:cmd |powershell |pwsh )/.test(prefix) && /^[\w ./=-]+$/.test(body) && pick([false, true]);
    lines.add([prefix, quoted ? `"${body}"` : body].filter(Boolean).join(" "));
  }
  return [...lines];
}

type Verdict = "safe" | "risk" | "unknown";
type Guards = { audit: Verdict; guard: Verdict };
const safe: Guards = { audit: "safe", guard: "safe" };
const unknown: Guards = { audit: "unknown", guard: "unknown" };

/** Let real Bash perform quoting and expansion, passing all generated words to an inert capture function. */
export function bashArgv(lines: readonly string[], cwd: string): string[][] | undefined {
  const prologue = "capture() { printf '%s\\0' \"$#\" \"$@\"; }; VAR='__exp_one __exp_two'; set -- __exp_one __exp_two\n";
  const result = spawnSync("bash", ["--noprofile", "--norc", "-s"], {
    cwd, input: prologue + lines.map(line => "capture " + line).join("\n") + "\n",
    encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 40_000,
    env: { ...process.env, BASH_ENV: "", ENV: "" },
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return undefined;
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const fields = result.stdout.split("\0");
  let offset = 0;
  return lines.map(() => {
    const length = Number(fields[offset++]);
    assert.ok(Number.isInteger(length) && length > 0);
    const argv = fields.slice(offset, offset + length);
    offset += length;
    return argv;
  });
}

/** Interpret the wrapper forms generated above; npm is never loaded past the argv parser. */
function oracle(words: string[], expansion: boolean, appended = false): Guards {
  const [first, ...rest] = words;
  if (!first) return safe;
  if (first === "sudo") {
    if (rest[0] === "--fixture") {
      const direct = oracle(rest.slice(1), expansion, appended);
      const alternative = oracle(rest.slice(2).filter(word => !word.startsWith("-")), expansion, appended);
      return {
        audit: direct.audit === "safe" && alternative.audit === "safe" ? "safe" : "unknown",
        guard: direct.guard === "safe" && alternative.guard === "safe" ? "safe" : "unknown",
      };
    }
    return oracle(rest.slice(rest[0] === "-n" ? 1 : 2), expansion, appended);
  }
  if (first === "env") return oracle(rest.slice(rest[0] === "-u" ? 2 : 1), expansion, appended);
  if (first === "nice" || first === "timeout") return oracle(rest.slice(rest[0]?.startsWith("-") ? 2 : 1), expansion, appended);
  if (first === "xargs") return oracle(rest, expansion, true);
  if (first === "call") return oracle(rest, expansion, appended);
  if (windowsPrefix.test(first + " ")) {
    const payload = rest.slice(1);
    return oracle(payload.length === 1 ? payload[0]!.split(" ") : payload, expansion, appended);
  }
  if (first === "bash" && rest[0] === "-c" && rest[1] === "npm publish") return { audit: "risk", guard: "safe" };
  const launcher = first.split(/[\\/]/u).at(-1)!.replace(/\.cmd$/iu, "").toLowerCase();
  if (launcher !== "npm" && launcher !== "npx") return safe;
  const argv = launcher === "npm" ? rest : upstreamNpx(rest);
  const parsed = npmNopt(npmOptionTypes, npmShorthands, argv, 0);
  const [verb, ...operands] = parsed.argv.remain;
  const expanded = (word: string | undefined) => word?.includes("__exp_") === true;
  const command = verb && npmCommands.deref(verb);
  const delimiter = argv.indexOf("--");
  const unrecognizedOption = argv.slice(0, delimiter === -1 ? argv.length : delimiter).indexOf("--fixture-option");
  const beforeVerb = unrecognizedOption >= 0 &&
    npmNopt(npmOptionTypes, npmShorthands, argv.slice(0, unrecognizedOption), 0).argv.remain.length === 0;
  if (beforeVerb || expanded(verb) || !verb && appended) return unknown;
  if (command === "publish") return {
    audit: unrecognizedOption >= 0 || expansion || appended && delimiter === -1 ? "unknown" :
      (parsed as { provenance?: boolean }).provenance ? "safe" : "risk",
    guard: "safe",
  };
  if (command === "exec") {
    if (unrecognizedOption >= 0 || expanded(operands[0]) || (expansion || appended) && delimiter === -1 || appended && !operands.length) return unknown;
    if (parsed.call) return operands.length ? safe : unknown;
    return oracle(operands, false, appended);
  }
  if (command === "explore") return unknown;
  const global = parsed.global === true || parsed.location === "global";
  const mayAffectScope = (expansion || appended) && delimiter === -1 || unrecognizedOption >= 0;
  if (command === "set" || command === "config" && operands[0] === "set") {
    const assignments = command === "set" ? operands : operands.slice(1);
    return { audit: "safe", guard: global || assignments.some(word => /^(?:global|location)(?:=|$)/u.test(word)) ? "risk" :
      expansion || appended || mayAffectScope ? "unknown" : "safe" };
  }
  if (command === "update") return { audit: "safe", guard: global ? "risk" : mayAffectScope ? "unknown" : "safe" };
  if (command && ["install", "install-test", "install-ci-test", "ci", "uninstall", "link"].includes(command)) {
    const harmlessPackages = new Set(["fixture", "node", "publish", "update", "install", "bash"]);
    const replacesNpm = operands.length === 0 || !operands.every(word => harmlessPackages.has(word));
    return { audit: "safe", guard: mayAffectScope || (global || command === "link") && (appended || expansion) ? "unknown" :
      replacesNpm && (global || command === "link") ? "risk" : "safe" };
  }
  return safe;
}

export const liveGuards = { audit: auditPublishAttestation, guard: globalNpmInstalls };
type GuardFns = typeof liveGuards;

/** Encode the publish and shared-npm guard refusals with independently selectable implementations. */
export function refusalBits(line: string, tools: GuardFns = liveGuards): number {
  const audit = tools.audit([{ file: "release.sh", text: "npm publish --provenance\n" + line }]);
  return Number(audit.failures.length > 0) + 2 * Number(tools.guard(line).length > 0);
}

/** Group differences by guard, direction, oracle decision, wrapper and selected npm entry. */
export function compareNpmRows(lines: string[], argv: string[][], main: string) {
  assert.equal(main.length, lines.length);
  const differences = new Map<string, { count: number; line: string; forbidden: boolean }>();
  for (const [index, line] of lines.entries()) {
    const previous = Number(main[index]);
    const current = refusalBits(line);
    if (previous === current) continue;
    const words = argv[index]!;
    const expected = oracle(words, /\$(?:VAR|@)/u.test(line));
    for (const [position, guard] of (["audit", "guard"] as const).entries()) {
      const bit = 1 << position;
      if ((previous & bit) === (current & bit)) continue;
      const direction = previous & bit ? "A" : "B";
      const outcome = expected[guard];
      const forbidden = direction === "A" ? outcome !== "safe" : outcome === "safe";
      const prefix = prefixes.find(prefix => prefix && line.startsWith(prefix + " ")) ?? "";
      const payload = line.slice(prefix.length).trimStart();
      const launcher = launchers.find(program => payload.startsWith(program + " ") || payload.startsWith('"' + program + " ")) ?? "payload";
      const shape = /\$(?:VAR|@)/u.test(line) ? "expansion" : line.includes("--fixture-option") ? "unknown-option"
        : line.includes("-d=node") ? "inline-shorthand" : line.includes("--call=''") ? "empty-call" : "literal";
      const key = [guard, direction, outcome, prefix || "direct", launcher, shape].join(" | ");
      const group = differences.get(key);
      if (group) group.count++;
      else differences.set(key, { count: 1, line, forbidden });
    }
  }
  return Object.fromEntries([...differences].sort(([left], [right]) => left.localeCompare(right)));
}
