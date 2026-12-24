/** Generated controls for npm ownership and the legacy release-guard behavior. */
import assert from "node:assert/strict";
import test from "node:test";
import { auditPublishAttestation } from "../attestation.ts";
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

export const commands = {
  audit: [
    ...foreign.flatMap(program => ["publish", "run publish", "run release -- publish", "view publish", "install publish", "help -- publish"].map(args => program + " " + args)),
    "yarn --cwd docs publish", "pnpm --filter project publish", "bun --cwd docs publish",
    "yarn --mutex network publish",
    ...["run", "view", "exec", "config"].flatMap(verb => [
      `npm ${verb} -- publish`, `npm --logs-dir ${verb} view publish`, `npm ${verb} publish --missing-option`,
    ]),
    "npm --logs-dir publish view", "npm --logs-dir run publish", "npm exec -C semantic-release node --version",
    "npx --logs-dir semantic-release node --version", "npm exec -- node npm publish", "npx -- node semantic-release",
  ],
  guard: [
    ...evaluators.flatMap(shell => ["npm update -g", "npm run update -- --global", "npm config set -g foo=bar"].flatMap(command => payloads(shell, command))),
    ...setters.flatMap(setter => scopes.flatMap(option => setterCommands(setter, option))),
    ...["global=true", "location global", "registry=fixture", "registry=global"].flatMap(setting => setters.map(setter => `npm ${setter} ${setting}`)),
    "npm run set -- --global", "npm run update -- --global", "npm --logs-dir update view --global", "npm --logs-dir view update --global",
    "npm install -g --ignore-scripts some-tool", "npm link --loglevel warn some-tool", "npm install --logs-dir global npm", "npm install --global npm",
  ],
};

export function decisions(audit = auditPublishAttestation, guard = globalNpmInstalls) {
  return {
    audit: commands.audit.map(command => audit([{ file: "release.sh", text: "npm publish --provenance\n" + command }]).failures.length > 0),
    guard: commands.guard.map(command => guard(command).length > 0),
  };
}

// Refusal bits from running the same ordered corpus with the actual origin/main
// modules from c88f7d2a79ce64c3c078263f47b376c3a5378298 in a disposable directory.
// Keep the recorded baseline independent of production option classification.
const mainRefusal = {
  audit: "1001111001111001111111000111000111101111",
  guard: "100111000100111000100111000100111000100111000111111111111111111110000111111111111111111111111000011111111111111111111111111111111111111111111111111110000111111111111111111100011111111111111111100011111111100011111111111",
};

// Each main refusal that is allowed today must occur in this table with a reason.
const allowedDifferences = {
  audit: [
    [foreign.flatMap(program => ["view publish", "install publish", "help -- publish"].map(args => program + " " + args)),
      "The first subcommand selects a read, install or help operation. Publish is its operand."],
    [["view", "config"].flatMap(verb => [`npm ${verb} -- publish`, `npm --logs-dir ${verb} view publish`, `npm ${verb} publish --missing-option`]),
      "The settled npm subcommand selects a non-publish operation even with later arguments or options."],
    [["npm --logs-dir publish view"], "Publish is the log directory and view is the verb."],
    [["npm exec -C semantic-release node --version", "npx --logs-dir semantic-release node --version"],
      "The option owns semantic-release. The target is node."],
    [["npm exec -- node npm publish", "npx -- node semantic-release"], "Node owns the remaining argv."],
  ],
  guard: [
    [evaluators.flatMap(shell => payloads(shell, "npm run update -- --global")),
      "Update names a script and the delimiter forwards the flag. In the unquoted POSIX form only npm is command text."],
    [["bash -c npm update -g", "sh -c npm update -g"], "Only npm is command text. Update and -g are shell operands."],
    [setters.flatMap(setter => [setterCommands(setter, "--loc=global")[0], ...setterCommands(setter, "--loc=global").slice(3)]),
      "Pinned npm expands loc to local. The leftover global word interrupts the setter verb or action."],
    [setters.flatMap(setter => setterCommands(setter, "--logs-dir global")), "Global is an option value naming a log directory."],
    [setters.map(setter => `npm ${setter} registry=global`), "Global is a registry value and the setting has local scope."],
    [["npm run set -- --global", "npm run update -- --global", "npm --logs-dir update view --global"],
      "The words set and update belong to a script name or a log directory. The selected verb does not mutate shared npm."],
    [["npm install -g --ignore-scripts some-tool", "npm link --loglevel warn some-tool"],
      "The option arity proves a plain registry package distinct from npm."],
    [["npm install --logs-dir global npm"], "Global names the log directory. The install has local scope."],
  ],
} satisfies Record<keyof typeof commands, [string[], string][]>;

for (const kind of ["audit", "guard"] as const) {
  test(`#353 ${kind} differential accounts for each newly allowed command`, () => {
    const actual = decisions()[kind];
    const allowed = new Map(allowedDifferences[kind].flatMap(([rows, reason]) => rows.map(row => [row, reason])));
    assert.equal(mainRefusal[kind].length, actual.length);
    const differences = commands[kind].filter((_, index) => mainRefusal[kind][index] === "1" && !actual[index]);
    assert.deepEqual(differences.sort(), [...allowed.keys()].sort());
  });
}

test("#353 foreign package managers use their subcommand", () => {
  for (const command of commands.audit.filter(command => foreign.some(program => command.startsWith(program + " ")))) {
    const text = `npm publish --provenance\n${command}`;
    const expected = /^(?:yarn|pnpm|bun) publish$/.test(command) || / --(?:cwd|filter|mutex) /.test(command);
    assert.equal(auditPublishAttestation([{ file: "release.sh", text }]).failures.length > 0, expected, command);
  }
});

test("#353 evaluator payloads and persistent setters keep their option boundaries", () => {
  for (const shell of evaluators) {
    for (const [index, command] of payloads(shell, "npm update -g").entries()) {
      assert.equal(globalNpmInstalls(command).length > 0, index !== 0 || !["bash -c", "sh -c"].includes(shell), command);
    }
  }
  for (const setter of setters) for (const option of scopes.slice(0, 7)) {
    for (const command of setterCommands(setter, option)) {
      assert.ok(globalNpmInstalls(command).some(([finding]) => finding === "npm configuration persisted by set"), command);
    }
  }
});
