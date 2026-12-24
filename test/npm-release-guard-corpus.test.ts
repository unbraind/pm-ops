/** Check wrapper and npm operand ownership against an independent pinned parser. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { auditPublishAttestation, publishInvocationsIn } from "../attestation.ts";
import { commandCandidates, commandName, packageScriptCommand, releaseHookCommand, spawnedAsCommand, tokenizeCommands } from "../shell-scan.ts";
import { execFileSync, spawnSync } from "../subprocess.ts";
import { globalNpmInstalls } from "./global-npm-guard.ts";
import { bashArgv, compareNpmRows, corpusSeeds, generatedNpmLines, refusalBits } from "./npm-release-guard-corpus.ts";

// Independently recorded from origin/main fe649c4, in seed order. Each digit
// holds the audit refusal in bit 0 and the shared-npm refusal in bit 1.
const recordedMain = [
  "121200100110201000322101000220120200010031120221012200020000210201212002220021200210100100220000312201011002200002200230120032100202201000220010",
  "200222200021020000202002010010120010122000300002100012012021000212221101200200202033022220002120202012222120100102201101202223110000000020022221",
  "221200102202012312021210221021000120022310200001020020000011122023102322010002002002022000102000002220130010003202110000000001220022000100000",
];
const boundaryControls = [
  "sudo --fixture npx -d=node -- npm publish",
  "npm.cmd exec --call='npm publish' -- node",
];

/** Reproduce the baseline directly when PM_OPS_NPM_CORPUS_SIZE is set. */
function archiveMain(root: string) {
  const input = execFileSync("git", ["archive", "origin/main"], { maxBuffer: 32 * 1024 * 1024 });
  execFileSync("tar", ["-xf", "-", "-C", root], { input });
  symlinkSync(resolve("node_modules"), join(root, "node_modules"), "junction");
}

/** Run archived guard modules in their own checkout and return their decision bits. */
function liveMainRefusals(root: string, lines: string[]): string {
  const program = `
    import { readFileSync } from "node:fs";
    import { auditPublishAttestation } from "./attestation.ts";
    import { globalNpmInstalls } from "./test/global-npm-guard.ts";
    const lines = JSON.parse(readFileSync(0, "utf8"));
    console.log(lines.map(line => {
      const { failures } = auditPublishAttestation([{file: "release.sh", text: "npm publish --provenance\\n" + line}]);
      return Number(failures.length > 0) + 2 * Number(globalNpmInstalls(line).length > 0);
    }).join(""));
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", program], {
    cwd: root, input: JSON.stringify(lines), encoding: "utf8", timeout: 180_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test("#353 differential obeys the no-lost-finding and no-new-noise rules", context => {
  const root = mkdtempSync(join(tmpdir(), "pm-ops-npm-guard-corpus-"));
  context.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 14, retryDelay: 100 }));
  const size = process.env.PM_OPS_NPM_CORPUS_SIZE;
  if (size !== undefined) archiveMain(root);
  for (const [index, seed] of corpusSeeds.entries()) {
    const lines = generatedNpmLines(seed, size === undefined ? recordedMain[index]!.length : Number(size));
    if (index === 0) lines.push(...boundaryControls);
    const words = bashArgv(lines, root);
    if (words === undefined) { context.skip("Bash is unavailable"); return; }
    const main = size === undefined ? recordedMain[index]! + (index === 0 ? "10" : "") : liveMainRefusals(root, lines);
    const groups = compareNpmRows(lines, words, main);
    if (size !== undefined) context.diagnostic(JSON.stringify({ seed, rows: lines.length, groups }));
    assert.deepEqual(Object.fromEntries(Object.entries(groups).filter(([, group]) => group.forbidden)), {}, `seed ${seed}`);
  }
});

test("#353 quoting one literal word never changes a refusal", () => {
  for (const seed of corpusSeeds) {
    for (const [index, line] of generatedNpmLines(seed, 120).entries()) {
      // Only POSIX shells drop these quotes before the program sees the word.
      if (/^(?:call|cmd|powershell|pwsh) /.test(line)) continue;
      const words = line.split(" ");
      const quotable = words.findIndex(word => /["']/.test(word));
      const literal = words.slice(0, quotable < 0 ? words.length : quotable).flatMap((word, position) => /^[\w./:@-]+$/.test(word) ? [position] : []);
      const expected = refusalBits(line);
      // Every prefix option once, and one later word per line.
      for (const position of new Set([literal[1], literal[index % literal.length]])) {
        if (position === undefined) continue;
        const variant = words.map((word, current) => current === position ? `"${word}"` : word).join(" ");
        assert.equal(refusalBits(variant), expected, variant);
      }
    }
  }
});

/** Include a valid sibling publish so the audit's empty-scan check remains orthogonal. */
function audit(line: string) {
  return auditPublishAttestation([{ file: "release.sh", text: "npm publish --provenance\n" + line }]).failures;
}

test("#353 effective npm aliases settle nonpublishing subcommands with late unknown options", () => {
  for (const verb of ["run", "run-script", "rum", "urn"]) {
    assert.deepEqual(audit(`npm ${verb} build --custom-flag`), [], verb);
    assert.deepEqual(globalNpmInstalls(`npm ${verb} --if-present "$SCRIPT"`), [], verb);
  }
  assert.ok(audit("npm --custom-flag run publish").length);
});

test("#353 npm template shorthand and empty call retain the actual child words", () => {
  const cases = [
    ["npm exec -d=node -- --version", ["node", "--version"]],
    ['npm exec --call="" -- node --version', ["node", "--version"]],
    ["npm x -- npm update -g", ["npm", "update", "-g"]],
    ["npm exec -- bash -c 'npm publish'", ["bash", "-c", "npm publish"]],
  ] as const;
  for (const [source, expected] of cases) {
    const [command] = tokenizeCommands(source);
    assert.deepEqual(commandCandidates(command!)[0]?.map(word => word.value), expected, source);
  }
  assert.deepEqual(audit("npm exec --call='npm publish' -- node"), []);
  assert.deepEqual(globalNpmInstalls("npm exec --call='npm update -g' -- node"), []);
  assert.ok(audit("npm exec --call='npm publish'").length);
});

test("#353 Windows npm launchers and call expose the same argument boundary", () => {
  for (const launcher of ["npm", "npm.cmd", "NPM.CMD", String.raw`"C:\Program Files\nodejs\npm.cmd"`, String.raw`'\\fixture\bin\npm.cmd'`]) {
    const source = `${launcher} publish`;
    assert.ok(audit(source).length, source);
    assert.equal(publishInvocationsIn({ file: "release.sh", text: source })[0]?.program, "npm", source);
    assert.ok(globalNpmInstalls(`call ${launcher} update -g fixture`).length, source);
    assert.ok(globalNpmInstalls(`CALL ${launcher} update -g fixture`).length, source);
    assert.ok(globalNpmInstalls(`cmd /c call ${launcher} install -g npm`).length, source);
    assert.deepEqual(globalNpmInstalls(`call ${launcher} install -g fixture`), [], source);
  }
});

test("#353 wrapper alternatives preserve spawning and nested npm targets", () => {
  assert.match(audit("sudo -T 30 xargs npm")[0] ?? "", /spawning input/);
  assert.match(audit("xargs npm exec --yes")[0] ?? "", /spawning input/);
  assert.deepEqual(audit("xargs npm.cmd view"), []);
  assert.deepEqual(audit("xargs NPM.CMD run-script build"), []);
  assert.deepEqual(audit("xargs -I{} npm.cmd view"), []);
  for (const option of ["-I{}", "-I {}", "-i{}", "--replace={}", "--replace"]) {
    assert.ok(audit(`xargs ${option} npm {}`).length, option);
    assert.ok(globalNpmInstalls(`xargs ${option} npm {}`).length, option);
  }
  assert.deepEqual(audit("xargs -I"), []);
  assert.ok(audit("xargs -I{} xargs npm {}").length);
  assert.deepEqual(audit("xargs npm exec -- node npm publish"), []);
  assert.match(audit("xargs npm exec node")[0] ?? "", /spawning input/);
  assert.deepEqual(globalNpmInstalls("xargs npm install --location=project -- fixture"), []);
  assert.ok(globalNpmInstalls("xargs npm install --global -- fixture").length);
  assert.ok(globalNpmInstalls("sudo -T 30 xargs npm").length);
  for (const flag of ["-T", "--command-timeout"]) {
    const source = `npm exec -- sudo ${flag} 20 npm publish`;
    assert.ok(audit(source).length, source);
    assert.deepEqual(audit(source + " --provenance"), [], source);
    assert.equal(publishInvocationsIn({ file: "release.sh", text: source + " --provenance" }).length, 1, source);
  }
  assert.ok(globalNpmInstalls("npm exec -- sudo --fixture npm update -g").length);
  assert.ok(audit("sudo --fixture npx -d=node -- npm publish").length);
  assert.ok(audit("sudo --fixture -u npm publish").length);
  assert.equal(audit("sudo --fixture --alternate --fixture data npm publish").length, 1);
  assert.deepEqual(audit("sudo --fixture npx -d=node --location=project node npm publish"), []);
  assert.ok(globalNpmInstalls('npm exec -- "$COMMAND"').length);
  for (const prefix of ["sudo -u nobody", "npm exec -- nice -n 5"]) {
    assert.deepEqual(audit(`${prefix} node npm publish`), []);
    assert.deepEqual(globalNpmInstalls(`${prefix} node npm update -g`), []);
  }
});

test("#353 lookup arguments stay data and Bun keeps its package-script entry", () => {
  for (const line of ["command -p -v npm publish", "command -p"]) assert.deepEqual(audit(line), [], line);
  const [bun] = tokenizeCommands("bun run build");
  assert.deepEqual(packageScriptCommand(bun!)?.map(word => word.value), ["bun", "run", "build"]);
  const [runner] = tokenizeCommands("bun x -- pm-changelog");
  assert.deepEqual(releaseHookCommand(runner!)?.map(word => word.value), ["pm-changelog"]);
  for (const [line, program] of [["busybox", "busybox"], ["busybox echo", "busybox"], ["busybox sh -c true", "sh"], ["busybox ash -c true", "ash"]]) {
    assert.equal(commandName(tokenizeCommands(line!)[0]!), program);
  }
});

test("#353 the exported spawning check follows the primary npm child", () => {
  for (const line of ["xargs", "xargs npm", "npm exec -- xargs npm"]) {
    assert.equal(spawnedAsCommand(tokenizeCommands(line)[0]!), true, line);
  }
  assert.equal(spawnedAsCommand(tokenizeCommands("env -u xargs npm")[0]!), false);
});

test("#353 unproved source text preserves legacy expansion findings", () => {
  const text = 'npm search failed: ${MESSAGE}';
  assert.deepEqual(audit(text), []);
  const result = auditPublishAttestation([{ file: "release.sh", text: "npm publish --provenance" }, { file: "runner.mjs", text }]);
  assert.match(result.failures[0] ?? "", /cannot prove publisher arguments/);
  assert.deepEqual(auditPublishAttestation([
    { file: "release.sh", text: "npm publish --provenance" },
    { file: "runner.mjs", text: 'npm run "$TASK"' },
  ]).failures, []);
});

test("#353 npx keeps an expansion in a retired option unproved", () => {
  for (const line of ['npx --node-arg $@ x', 'npx --node-arg "$@" x', 'npx --node-arg="$@" x',
    "npx --node-arg={first,second} x", "npx --node-arg {first,second} x"]) {
    assert.ok(audit(line).length, line);
    assert.ok(globalNpmInstalls(line).length, line);
  }
  assert.deepEqual(audit("npx --node-arg literal node --version"), []);
});
