/** Generated controls for npm ownership and the legacy release-guard behavior. */
import assert from "node:assert/strict";
import test from "node:test";
import { auditPublishAttestation } from "../attestation.ts";
import { includeEmptyCustomHook } from "../release-changelog-options.ts";
import { globalNpmInstalls } from "./global-npm-guard.ts";

const foreign = ["yarn", "pnpm", "bun"];
const evaluators = ["cmd /c", "powershell -Command", "pwsh -c", "bash -c", "sh -c"];
const setters = ["config set", "c set", "set"];
const scopes = ["--location=global", "--location global", "-L=global", "-L global", "--global", "-g", "--locatio=global", "--loc=global",
  "--location=project", "--location user", "--global=false", "--no-global", "--prefix fixture", "--logs-dir global"];

/** Place the option before the verb, beside the setter, and after the assignment. */
function setterCommands(setter: string, option: string): string[] {
  const [verb, action] = setter.split(" ");
  return [
    `npm ${option} ${setter} foo=bar`, `npm ${setter} ${option} foo=bar`, `npm ${setter} foo=bar ${option}`,
    ...(action ? [`npm ${verb} ${option} ${action} foo=bar`] : []),
  ];
}

/** Spell a shell payload as words or one quoted string. */
function payloads(shell: string, command: string): string[] {
  return [command, JSON.stringify(command), "'" + command + "'"].map(payload => shell + " " + payload);
}

/** Supply one Windows evaluator token with regular, extra or unfinished outer quotes. */
function quotedWindowsPayloads(command: string): string[] {
  return evaluators.slice(0, 3).flatMap(shell => ['"', "'"].flatMap(quote =>
    [quote, quote + quote, quote + " " + quote, ""].map(end => shell + " " + quote + command + end)));
}

const quotedUpdates = quotedWindowsPayloads("npm update -g");
const quotedPayloadMatrix = ["npm update -g npm", "npm update --global", "npm install -g npm",
  "npm install -g typescript", "npm config set --location=global fixture=value"].flatMap(quotedWindowsPayloads);
const scriptNames = ["update", "install", "link", "set", "publish", "up", "config"];
const quotedScriptPayloads = scriptNames.flatMap(name => ["-g", "--global"].flatMap(flag => quotedWindowsPayloads(`npm run ${name} -- ${flag}`)));
const quotedOpaqueUpdates = quotedWindowsPayloads("npm update %PACKAGE% -g");

/** Select the balanced spelling for each shell and quote style. */
function balancedWindowsPayloads(command: string): string[] {
  return quotedWindowsPayloads(command).filter((_, index) => index % 4 === 0);
}

export const commands = {
  foreign: foreign.flatMap(program => ["", "--cwd docs", "--store-dir cache", "--filter fixture", "--tag run", "--quiet", "--unknown", "--"].flatMap(option =>
    ["", "npm", "recursive", "run", "install", "view", "exec", "dlx"].flatMap(verb =>
      ["publish", '"$TARGET"'].map(operand => [program, option, verb, operand].filter(Boolean).join(" "))))),
  audit: [
    ...["run", "view", "exec", "config"].flatMap(verb => [
      `npm ${verb} -- publish`, `npm --logs-dir ${verb} view publish`, `npm ${verb} publish --missing-option`,
    ]),
    "npm --logs-dir publish view", "npm --logs-dir run publish", "npm exec -C semantic-release node --version",
    "npx --logs-dir semantic-release node --version", "npm exec -- node npm publish", "npx -- node semantic-release",
  ],
  guard: [
    ...evaluators.flatMap((shell, index) => ['npm --logs-dir "directory update" view --global', "npm update -g", "npm run update -- --global", "npm config set -g foo=bar"].flatMap(command =>
      payloads(shell, command).slice(0, index < 3 && command === "npm update -g" ? 1 : 3))),
    ...["'npm update' -g npm", "'npm install' install -g some-tool", "'npm install' install --loc project npm",
      "'npm install' install -L project npm", "'npm link' link --loglevel warn some-tool",
      "'npm install' install -g -- some-tool", "'npm install' install -g some-tool >file",
      "'npm config' set --location=global foo=bar"].map(payload => "cmd /c " + payload),
    ...setters.flatMap(setter => scopes.flatMap(option => setterCommands(setter, option))),
    ...["global=true", "location global", "registry=fixture", "registry=global"].flatMap(setting => setters.map(setter => `npm ${setter} ${setting}`)),
    "npm run set -- --global", "npm run update -- --global", "npm --logs-dir update view --global", "npm --logs-dir view update --global",
    "npm config set --location=global foo=bar --location=project", "npm --global config set --no-global foo=bar",
    'npm config set --location "$SCOPE" foo=bar', 'npm config set --global "$SCOPE" foo=bar',
    "npm install -g --ignore-scripts some-tool", "npm link --loglevel warn some-tool", "npm install --logs-dir global npm", "npm install --global npm",
    ...quotedUpdates, ...quotedPayloadMatrix, ...quotedScriptPayloads, ...quotedOpaqueUpdates,
  ],
  hook: [
    "eval '{ exec true; } | head'", "eval '{ cd docs; } | head'", "eval '{ exec >/dev/null; } | head'",
    `eval "eval '{ exec true; } | head'"`, `eval "eval '{ exec >/dev/null; } | head'"`,
    "{ eval 'exec true'; pm-changelog --stdout; } | head", "{ eval 'cd docs'; pm-changelog --stdout; } | head",
    "{ eval 'exec >/dev/null'; pm-changelog --stdout; } | head", "{ eval 'exit 0'; pm-changelog --stdout; } | head",
    `{ eval "eval 'cd docs'"; pm-changelog --stdout; } | head`,
    "{ eval '{ exec true; } | head'; pm-changelog --stdout; } | head",
    "{ eval '{ exec >/dev/null; } | head'; pm-changelog --stdout; } | head",
    "{ eval '{ cd docs; } | head'; pm-changelog --stdout; } | head",
  ],
};

/** Run the same fixture shapes against whichever checkout supplies the verifiers. */
export function decisions(audit = auditPublishAttestation, guard = globalNpmInstalls, prepare = includeEmptyCustomHook) {
  const refusesPublish = (command: string) => audit([{ file: "release.sh", text: "npm publish --provenance\n" + command }]).failures.length > 0;
  return {
    foreign: commands.foreign.map(refusesPublish),
    audit: commands.audit.map(refusesPublish),
    guard: commands.guard.map(command => guard(command).length > 0),
    hook: commands.hook.map(body => {
      const notes = body.includes("pm-changelog") ? body : body + "; pm-changelog --stdout";
      try { prepare(notes + "; npm run --if-present missing", new Map(), true); }
      catch { return true; }
      return false;
    }),
  };
}

// Refusal bits from running the same ordered corpus with the actual origin/main
// modules from d980bb6bbadccf498db1b353d047968cf77ad021 in a disposable directory.
// Keep the recorded baseline independent of production option classification.
const mainRefusal = {
  foreign: "11111100101001011111110111110111111111011111011111111101111101111111110111110111" +
    "11111101111101111111110111110111111111011111011111111100101001011111110111110111" +
    "11111101111101111111110111110111111111011111011111111101111101111111110111110111" +
    "11111101111101111111110110100111111111011111011111111101111101111111110111110111" +
    "1111110111110111111111011111011111111101111101111111110111110111",
  audit: "000111000111101111",
  guard: "0001111000000111100000011110000001001110000001001110000011101111111111111111" +
    "1111110000111111111111111111111111000011111111111111111111111111111111111111" +
    "1111111111111100001111111111111111111000111111111111111111000111111111000111" +
    "1111111111110001000100010001000100011111111111111111111111111111111111111111" +
    "1111111111111111111111111111111111101110111011101110111011111111111111111111" +
    "1111000100010001000100010001111111111111111111111111000100010001000100010001" +
    "1111111111111111111111111111111111111111111111111111111111111111111111110000" +
    "0000000000000000000011111111111111111111111100000000000000000000000000000000" +
    "0000000000000000000100010001000100010001111111111111111111111111000000000000" +
    "000000000000000000000000000000000000000100010001000100010001",
  hook: "1011110100110",
};

// Each main refusal that is allowed today must occur in this table with a reason.
const allowedDifferences = {
  foreign: [],
  hook: [
    [[commands.hook[0], commands.hook[2], ...commands.hook.slice(3, 5), ...commands.hook.slice(10, 12)],
      "Exec replacement and persistent redirects belong to the pipeline opened inside the eval source."],
  ],
  audit: [
    [["view", "config"].flatMap(verb => [`npm ${verb} -- publish`, `npm --logs-dir ${verb} view publish`, `npm ${verb} publish --missing-option`]),
      "The settled npm subcommand selects a non-publish operation even with later arguments or options."],
    [["npm --logs-dir publish view"], "Publish is the log directory and view is the verb."],
    [["npm exec -C semantic-release node --version", "npx --logs-dir semantic-release node --version"],
      "The option owns semantic-release. The target is node."],
    [["npm exec -- node npm publish", "npx -- node semantic-release"], "Node owns the remaining argv."],
  ],
  guard: [
    [evaluators.flatMap(shell => payloads(shell, "npm run update -- --global")),
      "The npm words are available from the shell scanner. Update names a script and the delimiter forwards its flag."],
    [
      ["update", "install", "up", "link", "set"].flatMap(name => quotedWindowsPayloads(`npm run ${name} -- --global`))
        .concat(quotedWindowsPayloads("npm run link -- -g"))
        .concat(["update", "install", "up"].flatMap(name =>
          quotedWindowsPayloads(`npm run ${name} -- -g`).filter(command => command.endsWith("-g")))),
      "The decoded argv gives npm the run verb. The script name and forwarded flags cannot select a global npm operation.",
    ],
    [balancedWindowsPayloads("npm install -g typescript"), "The scoped install has a proved non-npm package operand."],
    [setters.flatMap(setter => [setterCommands(setter, "--loc=global")[0], ...setterCommands(setter, "--loc=global").slice(3)]),
      "Pinned npm expands loc to local. The leftover global word interrupts the setter verb or action."],
    [setters.flatMap(setter => setterCommands(setter, "--logs-dir global")), "Global is an option value naming a log directory."],
    [setters.flatMap(setter => scopes.slice(8, 12).flatMap(option => setterCommands(setter, option))),
      "The parsed option explicitly leaves npm in local scope."],
    [["npm config set --location=global foo=bar --location=project", "npm --global config set --no-global foo=bar"],
      "The last setting for the option selects local scope."],
    [setters.map(setter => `npm ${setter} registry=global`), "Global is a registry value and the setting has local scope."],
    [["npm run set -- --global", "npm run update -- --global", "npm --logs-dir update view --global"],
      "The words set and update belong to a script name or a log directory. The selected verb does not mutate shared npm."],
    [["npm install -g --ignore-scripts some-tool", "npm link --loglevel warn some-tool"],
      "The option arity proves a plain registry package distinct from npm."],
    [["npm install --logs-dir global npm"], "Global names the log directory. The install has local scope."],
  ],
} satisfies Record<keyof typeof commands, [string[], string][]>;

const refusedDifferences = {
  foreign: [],
  audit: [
    [["npm exec publish --missing-option"], "The unknown npm-owned flag leaves the exec target unproved."],
    [["npm --logs-dir run publish"], "Run is the log directory and publish is the verb."],
  ],
  guard: [
    [evaluators.flatMap(shell => payloads(shell, "npm config set -g foo=bar"))
      .concat(["config set", "set"].flatMap(setter => setterCommands(setter, "-g"))),
      "The parsed -g shorthand selects a persistent global write."],
    [evaluators.slice(3).flatMap(shell => payloads(shell, "npm update -g").slice(1)),
      "The shell scanner has npm argv from the quoted payload and proves a global update."],
    [[...quotedUpdates, ...quotedOpaqueUpdates].filter(command => !command.endsWith("-g")),
      "The decoded single-token payload exposes -g without a trailing quote. The legacy raw-line scan could miss that option."],
    [quotedWindowsPayloads("npm install -g typescript").filter(command => command.endsWith("typescript")),
      "The payload has an unterminated quote, so the guard cannot prove the package operand."],
  ],
  hook: [
    [[commands.hook[6], commands.hook[8], commands.hook[9]],
      "Eval shares the outer stage, where a directory or termination effect could invalidate the later renderer."],
  ],
} satisfies typeof allowedDifferences;

for (const kind of ["audit", "guard", "hook"] as const) {
  test(`${kind === "hook" ? "#397" : "#353"} ${kind} differential accounts for each changed decision`, () => {
    const actual = decisions()[kind];
    assert.equal(mainRefusal[kind].length, actual.length);
    for (const [refused, table] of [[false, allowedDifferences], [true, refusedDifferences]] as const) {
      const differences = commands[kind].filter((_, index) => actual[index] === refused && (mainRefusal[kind][index] === "1") !== refused);
      assert.deepEqual(differences.sort(), table[kind].flatMap(([rows]) => rows).sort());
    }
  });
}

test("#353 foreign publisher matrix matches main", () => {
  assert.equal(decisions().foreign.map(Number).join(""), mainRefusal.foreign);
});

test("#397 eval state stays in the innermost pipeline stage", () => {
  assert.deepEqual(decisions().hook, [false, false, false, false, false, true, true, true, true, true, false, false, false]);
});

test("#353 opaque evaluator text keeps main's fallback", () => {
  assert.ok(globalNpmInstalls("cmd /c 'npm install' install -L project npm").length);
  assert.deepEqual(globalNpmInstalls("cmd /c 'npm install' install -g some-tool"), []);
});

test("#353 evaluator payloads and persistent setters keep their option boundaries", () => {
  for (const shell of evaluators) {
    for (const command of payloads(shell, "npm update -g")) {
      assert.ok(globalNpmInstalls(command).length, command);
    }
  }
  for (const command of quotedUpdates) assert.ok(globalNpmInstalls(command).length, command);
  for (const command of quotedScriptPayloads) assert.deepEqual(globalNpmInstalls(command), [], command);
  for (const command of quotedOpaqueUpdates) assert.ok(globalNpmInstalls(command).length, command);
  for (const setter of setters) for (const option of scopes.slice(0, 7)) {
    for (const command of setterCommands(setter, option)) {
      assert.ok(globalNpmInstalls(command).some(([finding]) => finding === "npm configuration persisted by set"), command);
    }
  }
  assert.deepEqual(globalNpmInstalls('cmd /c npm --logs-dir "directory update" view --global'), []);
  for (const option of scopes.slice(8, 12)) assert.deepEqual(globalNpmInstalls(`npm config set ${option} foo=bar`), []);
  for (const option of ['--location "$SCOPE"', '--global "$SCOPE"']) {
    assert.ok(globalNpmInstalls(`npm config set ${option} foo=bar`).length, option);
  }
});
