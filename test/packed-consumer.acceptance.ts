import { scratchRemovalOptions, scratchTelemetryOff } from "./support/scratch.ts";
import { testTime } from "./support/time.ts";
/**
 * Accept the tarball under npm/Node and native Bun using disposable consumers.
 *
 * Real SDK trackers, extension activation and Git merge-driver health are
 * exercised without stubbing package behavior. npm 10 and 11 packing must
 * preserve configuration bytes. Fixture state is removed on every exit; no
 * publication or existing tracker mutation is performed. Both runtimes are
 * required when running `npm run accept:packed`.
 */
import assert from "node:assert/strict";
import { spawnSync } from "../subprocess.ts";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { devNull, homedir } from "node:os";
import type { HealthResult, ValidateResult } from "@unbrained/pm-cli/sdk";
import { npmLauncher } from "./npm-launcher.ts";
import { developmentCliVersion } from "./dependency-contract.ts";

const source = process.cwd();
const cliVersion = developmentCliVersion(source);
mkdirSync(join(source, "coverage"), { recursive: true });
const root = mkdtempSync(join(source, "coverage", "packed-consumers-"));
const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  HOME: join(root, "home"),
  NPM_CONFIG_USERCONFIG: devNull,
  NPM_CONFIG_CACHE: join(homedir(), ".npm"),
  PM_AUTHOR: "codex-sol",
  PM_OPS_OFFLINE: "1",
  ...(process.platform === "win32" ? {
    SystemRoot: process.env.SystemRoot,
    ComSpec: process.env.ComSpec,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    USERPROFILE: join(root, "home"),
    APPDATA: process.env.APPDATA,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
  } : {}),
};
mkdirSync(env.HOME!);

/** Run one bounded consumer operation, retaining stdout for behavioral assertions. */
function run(cwd: string, program: string, args: string[], extra: NodeJS.ProcessEnv = {}): string {
  const childEnv = { ...env, ...extra, ...scratchTelemetryOff };
  const launch = program === "npm" || program === "npx"
    ? npmLauncher(program, args, childEnv) : { executable: program, args };
  const result = spawnSync(launch.executable, launch.args, {
    cwd, env: childEnv, encoding: "utf8", timeout: testTime(180_000),
  });
  assert.equal(result.status, 0, `${program} ${args.join(" ")}\n${result.stderr}\n${result.stdout}`);
  console.log(program, args[0], "PASS");
  return result.stdout;
}

try {
  assert.match(run(source, "npm", ["--version"]).trim(), /^11\./,
    "npm 11 pack acceptance requires an independently verified npm 11 executable");
  run(source, "npm", ["pack", "--pack-destination", root]);
  const archives = readdirSync(root).filter((name) => name.endsWith(".tgz"));
  assert.equal(archives.length, 1);
  const archive = join(root, archives[0]!);
  console.log("candidate tarball sha256", createHash("sha256").update(readFileSync(archive)).digest("hex"));
  for (const runtime of ["npm", "bun"]) {
    const cwd = join(root, runtime);
    mkdirSync(cwd);
    const context = { PM_PATH: join(cwd, ".agents/pm"), PM_GLOBAL_PATH: join(cwd, "global") };
    writeFileSync(join(cwd, "package.json"), JSON.stringify({
      name: "synthetic-consumer", version: "1.0.0", private: true, type: "module",
      devDependencies: { "pm-ops": `file:${archive}`, "@unbrained/pm-cli": cliVersion },
      scripts: { prepare: "node scripts/prepare-merge-driver.ts" },
    }));
    run(cwd, runtime, runtime === "npm"
      ? ["install", "--ignore-scripts", "--legacy-peer-deps", "--no-audit", "--no-fund"]
      : ["install", "--ignore-scripts"]);
    const pm = (args: string[]): string => runtime === "npm"
      ? run(cwd, "npx", ["--no-install", "pm", ...args], context)
      : run(cwd, "bunx", ["--bun", "--no-install", "pm", ...args], context);
    run(cwd, "git", ["init", "-q"]);
    pm(["init", "--defaults", "--agent-guidance", "skip", "--prefix", "fixture", "--json"]);
    const created: unknown = JSON.parse(pm([
      "create", "Synthetic packed acceptance", "--type", "Task",
      "--description", "Disposable publication and install fixture", "--json",
    ]));
    assert.ok(created !== null && typeof created === "object" && "id" in created && typeof created.id === "string");
    mkdirSync(join(cwd, "scripts"));
    copyFileSync(join(cwd, "node_modules/pm-ops/templates/prepare-merge-driver.ts"), join(cwd, "scripts/prepare-merge-driver.ts"));
    run(cwd, "npm", ["run", "prepare"], { ...context, npm_command: "install" });
    const health = JSON.parse(pm(["health", "--strict-exit", "--require-merge-drivers", "--json"])) as HealthResult;
    assert.equal(health.ok, true);
    const validation = JSON.parse(pm(["validate", "--json"])) as ValidateResult;
    assert.equal(validation.ok, true);
    const config = join(cwd, ".git/config");
    const before = readFileSync(config);
    run(cwd, "npm", ["pack", "--pack-destination", root], context);
    assert.deepEqual(readFileSync(config), before);
    // npm 10 executes prepare even with this flag. The shipped launcher must
    // protect configuration under the exact reported lifecycle behavior.
    run(cwd, "npx", ["--yes", "npm@10.9.4", "pack", "--ignore-scripts", "--pack-destination", root], context);
    assert.deepEqual(readFileSync(config), before);
    copyFileSync(join(source, "test/fixtures/launchers/v2026.09.23.txt"), join(cwd, "legacy-launcher.txt"));
    /** Built consumers exercise repaired lexical children and conservative inherited state. */
    const nestedCases = [
      ['echo ${X:-$(npm publish)}', true],
      ['echo ${X:-`echo \\`npm publish\\``}', true],
      ['echo $((1 + $(npm publish; printf 0)))', true],
      ['FLAG=--provenance\\necho ${X:-$(unset FLAG; npm publish $FLAG)}', true],
      ['FLAG=--provenance\\necho ${X:-$(unset FLAG)}\\nnpm publish $FLAG', false],
      ['FLAGS=(--provenance)\\necho ${X:-$(FLAGS+=(--no-provenance))}\\nnpm publish "${FLAGS[@]}"', false],
      ['FLAGS=(--provenance)\\nFLAGS[0]=--no-provenance\\nnpm publish "${FLAGS[@]}"', true],
    ];
    const program = `
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { auditPublishAttestation } from "pm-ops/attestation";
import { assertCanonicalLauncher } from "pm-ops/launcher-check";
assertCanonicalLauncher("scripts/prepare-merge-driver.ts");
assertCanonicalLauncher("legacy-launcher.txt");
assert.throws(() => assertCanonicalLauncher("package.json"), /Unrecognized pm-ops prepare launcher/);
import { bashArrayDeclarations, bashArrays } from "pm-ops/shell-scan";
import extension from "pm-ops";
import { activateExtensionForTest, runRegisteredCommandForTest } from "@unbrained/pm-cli/sdk/testing";
assert.equal(JSON.parse(readFileSync("node_modules/@unbrained/pm-cli/package.json", "utf8")).version, ${JSON.stringify(cliVersion)});
assert.deepEqual(bashArrayDeclarations("😀 A=(x)\\nB=()"), [
  { name: "A", value: "x", start: 3, end: 8 }, { name: "B", value: "", start: 9, end: 13 },
]);
assert.deepEqual([...bashArrays("A=( broken ( B=(ok) A=()")], [["B", "ok"], ["A", ""]]);
const audit = auditPublishAttestation([{ file: "release.sh", text: 'npm publish --provenance\\ndeploy() { npm "$@"; }; deploy publish' }]);
assert.ok(audit.failures.length);
const quoted = auditPublishAttestation([{ file: "release.sh", text: 'npm publish --provenance\\nPUB="npm publish"; "$PUB" --provenance' }]);
assert.ok(quoted.failures.length);
assert.deepEqual(auditPublishAttestation([{ file: "release.sh", text: "npm publish --provenance" }]).failures, []);
for (const [body, refused] of ${JSON.stringify(nestedCases)}) {
  const result = auditPublishAttestation([{ file: "release.sh", text: "npm publish --provenance\\n" + body.replaceAll("\\\\n", "\\n") }]);
  assert.equal(result.failures.length > 0, refused, body);
}
for (const command of ["semantic-release", "np patch", "release-it --ci", "lerna publish", "changeset publish", "npm exec -- np patch", "npx @changesets/cli publish"]) {
  const wrapper = auditPublishAttestation([{ file: "release.sh", text: "npm publish --provenance\\n" + command }]);
  assert.equal(wrapper.recognition.count, 2, command);
  assert.match(wrapper.failures[0], /release.sh:2: cannot certify provenance for third-party publish wrapper/);
}
for (const command of ["np --help", "lerna run build", "changeset version", "npm exec --package np -- node build.mjs"]) {
  assert.deepEqual(auditPublishAttestation([{ file: "release.sh", text: "npm publish --provenance\\n" + command }]).failures, [], command);
}
const activation = await activateExtensionForTest(extension, { name: "pm-ops", capabilities: ["commands", "renderers", "schema", "parser", "services"] });
assert.deepEqual(activation.failed, []);
const result = await runRegisteredCommandForTest(activation.commands, { command: "ops status", pmRoot: process.env.PM_PATH, options: { repos: ["."] } });
assert.equal(result.handled, true);
console.log("packed nested auditor and actual SDK activation PASS");
`;
    writeFileSync(join(cwd, "smoke.mjs"), program);
    console.log(runtime, run(cwd, runtime === "npm" ? process.execPath : "bun",
      runtime === "npm" ? ["smoke.mjs"] : ["run", "smoke.mjs"], context).trim());
    console.log(runtime, `SDK ${cliVersion}; create, validate, strict merge-driver health; npm 11 pack and npm 10 ignore-scripts config byte identity PASS`);
  }
} finally {
  rmSync(root, scratchRemovalOptions);
}
