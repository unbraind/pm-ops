import { scratchRemovalOptions } from "./support/scratch.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { compileFunction } from "node:vm";
import test from "node:test";
import { parse } from "yaml";
import { spawnSync } from "../subprocess.ts";
import { npmNopt, npmOptionTypes, npmRoot, npmShorthands, pinnedNpmOptionKinds } from "./npm-argv.ts";
import { npxFrontend, parseNpmArgv } from "../npm-argv.ts";
import { npmOptionKinds, npmShorthands as generatedShorthands } from "../npm-option-data.ts";
import { assertNoNpmInstalls, assertPinnedNpmBootstrap, npmInstalls } from "./npm-bootstrap-contract.ts";

const indexed = (words: string[]) => words.map((value, argumentIndex) => ({ value, argumentIndex }));

/** Read the actual npx frontend without starting npm, touching config files or installing packages. */
const npxFile = join(npmRoot, "bin/npx-cli.js");
const runNpx = compileFunction(readFileSync(npxFile, "utf8"), ["require", "process", "console"]);
const fromNpx = createRequire(npxFile);
function upstreamNpx(args: string[]): string[] {
  const proc = { argv: ["node", npxFile, ...args] };
  const requireStub = (name: string) => {
    if (name === "../lib/cli.js") return () => {};
    assert.equal(name, "@npmcli/config/lib/definitions");
    return fromNpx(name) as unknown;
  };
  runNpx(Object.assign(requireStub, { resolve: fromNpx.resolve }), proc, { error: () => {} });
  return proc.argv.slice(2);
}

const npmArgvUrl = new URL("npm-argv.ts", import.meta.url).href;
const npmCliFile = join(npmRoot, "bin/npm-cli.js");

test("#353 option snapshot matches each pinned npm definition and shorthand", () => {
  for (const [kind, actual, expected] of [
    ["option", npmOptionKinds, pinnedNpmOptionKinds()],
    ["shorthand", generatedShorthands, npmShorthands],
  ] as const) {
    for (const name of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
      assert.ok(JSON.stringify(actual[name]) === JSON.stringify(expected[name]),
        `npm ${kind} ${name} differs from the pinned CLI. Regenerate with node test/generate-npm-options.ts using the pinned CLI.`);
    }
  }
});

test("#353 negated host-dependent npm options leave an ambiguous boundary", () => {
  const parsed = parseNpmArgv(indexed(["--no-local-address", "fixture", "publish"]));
  assert.equal(parsed.ambiguous, true);
  assert.deepEqual(parseNpmArgv(indexed(["--local-address", "fixture", "view"])).positional.map(arg => arg.value), ["view"]);
});

test("#353 a negated npm depth option can consume a numeric operand", () => {
  const args = ["--no-depth", "5", "view"];
  const pinned = npmNopt(npmOptionTypes, npmShorthands, args, 0);
  const parsed = parseNpmArgv(indexed(args));
  assert.deepEqual(parsed.positional.map(arg => arg.value), pinned.argv.remain);
  assert.deepEqual(parsed.options, [{ key: "depth", value: 5, argumentIndex: 0 }]);
  assert.equal(parsed.options[0]?.value, "depth" in pinned ? pinned.depth : undefined);
});

test("#353 seeded mixed npm argv agrees with pinned nopt", context => {
  const seed = 0x353c0de;
  let state = seed;
  function pick<T>(choices: readonly T[]): T {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return choices[Math.floor(state / 0x100000000 * choices.length)]!;
  }
  const forms = [
    ["--prefi", "publish"], ["-C", "semantic-release"], ["-gL", "global"], ["--porce"],
    ["--no-no-yes", "false"], ["--yes", "null"], ["--package= fixture "],
    ["--package", " npm "], ["--call= echo fixture "], ["--call", "--yes"],
    ["--logs-dir", "--global"], ["--loglevel", "verbose"], ["--missing-option"],
    ["--glob", "false"], ["--", "--global", "update"], ["---", "--package", "fixture"],
  ];
  for (let index = 0; index < 2048; index++) {
    const args = [...pick(forms), pick(["exec", "view", "publish", "run"]), ...pick(forms), "fixture", ...pick(forms)];
    const upstream = npmNopt(npmOptionTypes, npmShorthands, args, 0);
    const parsed = parseNpmArgv(indexed(args));
    assert.deepEqual([parsed.positional.map(arg => arg.value), parsed.yes, parsed.packages, parsed.call?.value ?? ""],
      [upstream.argv.remain, upstream.yes, upstream.package ?? [], upstream.call ?? ""],
      `seed ${seed}, row ${index}, argv ${JSON.stringify(args)}`);
  }
  context.diagnostic(`checked 2048 mixed argv cases with seed ${seed}`);
});

/** Start a direct Node consumer without npm providing its lifecycle environment. */
function directNpmImport(cwd: string, env: NodeJS.ProcessEnv, setup = "") {
  const clean = { ...process.env, ...env };
  delete clean.npm_execpath;
  return spawnSync(process.execPath, ["--input-type=module", "-e",
    setup + "console.log((await import(" + JSON.stringify(npmArgvUrl) + ")).npmRoot)"],
  { cwd, env: clean, encoding: "utf8", timeout: 15_000 });
}

test("direct Node tests follow a stock Windows npm.cmd to the pinned global prefix", t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "npm-argv-prefix-")));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 14, retryDelay: 100 }));
  const bin = join(root, "node with spaces");
  const bundled = join(bin, "node_modules/npm/bin");
  const prefix = join(root, "global prefix");
  mkdirSync(bundled, { recursive: true });
  const globalModules = join(prefix, "node_modules");
  mkdirSync(globalModules, { recursive: true });
  symlinkSync(npmRoot, join(globalModules, "npm"), "junction");
  writeFileSync(join(bundled, "npm-cli.js"), "");
  writeFileSync(join(bundled, "../package.json"), '{"name":"npm","version":"0.0.0"}');
  const { "npm.cmd": launcher } = JSON.parse(readFileSync(new URL("fixtures/launchers/npm-11.21.0/templates.json", import.meta.url), "utf8")) as Record<"npm.cmd", string>;
  for (const dir of [bin, bundled]) writeFileSync(join(dir, "npm.cmd"), launcher);
  writeFileSync(join(bundled, "npm-prefix.js"), "console.log(" + JSON.stringify(prefix) + ")");
  const node = join(bin, "node.exe");
  copyFileSync(process.execPath, node);
  const setup = "Object.defineProperty(process,'platform',{value:'win32'});" +
    "Object.defineProperty(process,'execPath',{value:" + JSON.stringify(node) + "});";
  const result = directNpmImport(root, { PATH: bin, PATHEXT: ".CMD", MSYSTEM: "", PM_OPS_TEST_NPM_CLI: undefined }, setup);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), npmRoot);
});

test("direct Node tests accept the pinned npm CLI behind an opaque PATH shim", t => {
  const root = mkdtempSync(join(tmpdir(), "npm-argv-shim-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, process.platform === "win32" ? "npm.cmd" : "npm"), "opaque launcher", { mode: 0o755 });
  const noOverride = directNpmImport(root, { PATH: root, PM_OPS_TEST_NPM_CLI: undefined });
  assert.notEqual(noOverride.status, 0);
  assert.match(noOverride.stderr, /Bootstrap contract tests require npm@/);
  const result = directNpmImport(root, { PATH: root, PM_OPS_TEST_NPM_CLI: npmCliFile });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), npmRoot);
});

test("generated npm options, aliases and groups agree with the pinned CLI across the npx boundary", context => {
  // Any config option can change which word becomes the acquisition target.
  // Include all definitions, not only the flags read directly by npm exec.
  const canonical = Object.keys(npmOptionTypes).flatMap(name => ["--" + name, "--no-" + name]);
  const aliases = Object.keys(npmShorthands);
  const singles = aliases.filter(name => name.length === 1);
  const groups = singles.flatMap(left => singles.map(right => "-" + left + right));
  const options = new Set([
    ...canonical, ...aliases.map(name => (name.length === 1 ? "-" : "--") + name), ...groups,
    "--no-install", "--node-arg", "--npm", "--always-spawn", "--ignore-existing", "--shell-auto-fallback",
  ]);
  let cases = 0;
  for (const option of options) {
    for (const form of [[option], ...["true", "false", "null", "fixture"].flatMap(value =>
      [[option + "=" + value], [option, value]])]) {
      for (const [program, args, frontend] of [
        ["npm", [...form, "exec", "fixture"], false],
        ["npm", ["exec", "fixture", ...form], false],
        ["npx", [...form, "fixture", "child"], true],
        ["npx", ["fixture", ...form], false],
        ["npx", ["--no-install", "--", "fixture", ...form], false],
      ] as const) {
        const input = [...args];
        const expectedArgv = program === "npx" ? upstreamNpx(input) : input;
        if (frontend && form[0] === "--no-install=false") {
          // Keep the conservative contract exception explicit in the oracle.
          assert.equal(expectedArgv[1], "--yes=false");
          expectedArgv[1] = "--yes=true";
        }
        const forwarded = program === "npx" ? npxFrontend(indexed(input)) : indexed(input);
        const description = JSON.stringify([program, ...input]);
        if (program === "npx") assert.deepEqual(forwarded.map(arg => arg.value), expectedArgv.slice(1), description);
        const upstream = npmNopt(npmOptionTypes, npmShorthands, expectedArgv, 0);
        const parsed = parseNpmArgv(forwarded);
        assert.deepEqual({
          positional: parsed.positional.map(arg => arg.value),
          yes: parsed.yes,
          packages: parsed.packages,
          call: parsed.call?.value ?? "",
        }, {
          positional: program === "npx" ? upstream.argv.remain.slice(1) : upstream.argv.remain,
          yes: upstream.yes,
          packages: upstream.package ?? [],
          call: upstream.call ?? "",
        }, description);
        const acquiring = upstream.argv.remain[0] === "exec" && upstream.yes !== false &&
          !(upstream.call && upstream.argv.remain.length > 1) &&
          (upstream.argv.remain.length > 1 || (upstream.package?.length ?? 0) > 0);
        const script = [program, ...input.map(word => JSON.stringify(word))].join(" ");
        assert.deepEqual(npmInstalls(script), acquiring ? [[program, ...input]] : [], description);
        cases++;
      }
    }
  }
  assert.equal(cases, options.size * 45);
  context.diagnostic(`checked ${cases} argv cases`);
});

test("the pinned npm exec usage refusal never runs a positional target or a call payload", t => {
  const root = mkdtempSync(join(tmpdir(), "npm-argv-usage-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  for (const args of [
    ["exec", "--call=node --version", "ci"],
    ["exec", "fixture", "--call=fixture"],
    ["x", "--no-yes", "-c", "npm ci", "npm", "ci"],
    ["exec", "--package=fixture", "--call=npm ci", "--", "fixture"],
  ]) {
    const result = spawnSync(process.execPath, [npmCliFile, "--offline", "--cache", root, "--userconfig", devNull,
      "--globalconfig", join(root, "global.npmrc"), ...args], { cwd: root, encoding: "utf8", timeout: 15_000 });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /EUSAGE/);
    assertNoNpmInstalls(["npm", ...args.map(word => JSON.stringify(word))].join(" "));
  }
  assertNoNpmInstalls("npx -c 'npm ci' -- fixture");
  assert.throws(() => assertNoNpmInstalls('npm exec --call="$BOOTSTRAP_CHILD" fixture'), /must not install/);
});

test("the npm exec usage refusal requires a resolved argument boundary", () => {
  for (const option of ["--$OPTION", '"$OPTION"']) {
    // At runtime the option can take the apparent positional as its operand.
    assert.throws(() => assertNoNpmInstalls("npm exec --call='npm ci' " + option + " fixture"), /must not install/);
  }
  // Bash expands these braces into options, leaving no positional, so npm runs the call payload.
  for (const braces of ["{--ignore-scripts,--no-audit}", "-{-no-audit,-ignore-scripts}", "{a,b}"]) {
    assert.throws(() => assertNoNpmInstalls("npm exec --call='npm ci' " + braces), /must not install/);
  }
  assertNoNpmInstalls("npm exec --call='npm ci' --offline fixture");
  // Braces inside a readable call payload are the payload's own words, not npm argv.
  assertNoNpmInstalls("npm exec --call='echo {a,b}'");
  assert.deepEqual(npmInstalls("npm exec --call='npm ci {--no-audit,--offline}'"), [["npm", "ci", "{--no-audit,--offline}"]]);
  // Unquoted braces in the call word expand into two --call options; the last one runs.
  assert.throws(() => assertNoNpmInstalls("npm exec --call={echo,npm}' ci'"), /must not install/);
  assertNoNpmInstalls("npm exec --call='npm ci' '{a,b}'");
});

const bootstrapWordCases = [
  ["glob operand", "unquoted star", "npm exec --call='npm ci' [-]*", true],
  ["glob operand", "unquoted question mark", "npm exec --call='npm ci' ?-offline", true],
  ["glob operand", "unquoted bracket", "npm exec --call='npm ci' [-]-offline", true],
  ["glob operand", "unmatched bracket", "npm exec --call='npm ci' literal[", false],
  ["glob operand", "quoted closing bracket", "npm exec --call='npm ci' literal[abc']'", false],
  ["glob operand", "single and double quoted", "npm exec --call='npm ci' '[-]*' \"--offlin?\"", false],
  ["glob operand", "escaped", String.raw`npm exec --call='npm ci' \[-]\* --offlin\?`, false],
  ["glob operand", "partially quoted, literal glob", "npm exec --call='npm ci' offlin'[e]'", false],
  ["glob operand", "partially quoted, active glob", "npm exec --call='npm ci' [-]'*'", true],
  ["glob operand", "extglob alternation", "npm exec --call='npm ci' @(--offline|--no-audit)", true],
  ["glob operand", "nested extglob before the call option", "npm exec --no-yes @(-+(-)offline|--no-audit) --call='npm ci'", true],
  ["glob operand", "partly quoted extglob", "npm exec --no-yes @('--offline'|--no-audit) --call='npm ci'", true],
  ["glob operand", "quoted extglob", "npm exec --call='npm ci' '@(--offline|--no-audit)'", false],
  ["glob operand", "escaped extglob", String.raw`npm exec --call='npm ci' \@\(--offline\|--no-audit\)`, false],
  ["glob operand", "bare parentheses in a bracket pattern", "npm exec --call='npm ci' @([-()]offline)", true],
  ["glob operand", "negated extglob before the call option", "npm exec --no-yes !(--no-audit) --call='npm ci'", true],
  ["negated subshell", "at command start", "!(npm ci)", true],
  ["negated subshell", "at condition start", "if !(npm ci); then :; fi", true],
  ["negated subshell", "after a timing prefix", "time -p -- !(npm ci)", true],
  ["negated subshell", "inside a case arm", "case release in release) !(npm ci);; esac", true],
  ["negated subshell", "quoted as data", "echo '!(npm ci)'", false],
  ["negated subshell", "escaped as data", String.raw`echo \!\(npm\ ci\)`, false],
  ["protected call", "single quoted braces", "npm exec --call='echo {a,b}/npm'", false],
  ["protected call", "double quoted glob", 'npm exec --call="echo [ab]*/npm"', false],
  ["protected call", "separate option operand", "npm exec --call 'echo {a,b}/npm'", false],
  ["protected call", "escaped", String.raw`npm exec --call=echo\ \{a,b\}/npm`, false],
  ["protected call", "partially quoted", "npm exec --call=echo' {a,b}'/npm", false],
  ["protected call", "unquoted braces", "npm exec --call='echo '{a,b}/npm", true],
  ["protected call", "unquoted glob", "npm exec --call='echo '*/npm", true],
  ["protected call", "real nested install", "npm exec --call='npm ci {a,b}/npm'", true],
] as const;

for (const [family, spelling, source, installs] of bootstrapWordCases) {
  test(`#390 ${family}: ${spelling}`, () => {
    const literal = "'" + source.replaceAll("'", "'\\''") + "'";
    const mode = family === "negated subshell" ? "+O" : "-O";
    for (const script of [source, "bash " + mode + " extglob -c " + literal, "eval " + literal]) {
      assert.equal(npmInstalls(script).length > 0, installs, script);
    }
  });
}

test("npx --no-install=false is not an acquisition veto", () => {
  assert.deepEqual(upstreamNpx(["--no-install=false", "fixture"]), ["exec", "--yes=false", "--", "fixture"]);
  assert.deepEqual(npmInstalls("npx --no-install=false fixture"), [["npx", "--no-install=false", "fixture"]]);
  assertNoNpmInstalls("npx --no-install fixture");
  assertNoNpmInstalls("npx --no-install=true fixture");
  assertNoNpmInstalls("npx --no-install fixture --no-install=false");
});

test("npx leaves grouped -lp for npm rather than requesting a package", () => {
  assert.deepEqual(npmInstalls("npx --no-install -lp npm ci"), [["npm", "ci"]]);
  assertNoNpmInstalls("npx --no-install -p fixture");
  assertNoNpmInstalls("npx --no-install node -lp npm ci");
});

test("npm exec nullable no-yes aliases do not veto acquisition", () => {
  for (const alias of ["-n", "--no", "--no-yes"]) {
    assert.equal(npmInstalls(`npm exec ${alias}=null --package=fixture -- node`).length, 1, alias);
    assertNoNpmInstalls(`npm exec ${alias} --package=fixture -- node`);
  }
});

test("bare npm exec and x install aliases are package targets", () => {
  for (const verb of ["exec", "x"]) for (const alias of ["ci", "install", "i", "clean-install", "installTest"]) {
    const script = `npm ${verb} ${alias}`;
    assert.deepEqual(npmInstalls(script), [["npm", verb, alias]], script);
    assertNoNpmInstalls(`npm ${verb} --no-yes ${alias}`);
    assertNoNpmInstalls(`npm run ${alias}`);
  }
});

test("npm config options consume operands in long, inline and short forms", () => {
  for (const flag of [
    "--prefix fixture", "--prefix=fixture", "-C fixture", "-C=fixture", "-gC fixture",
    "--cache fixture", "--cache=fixture", "--logs-dir fixture", "--logs-dir=fixture",
    "--script-shell fixture", "--pack-destination fixture", "--cafile fixture",
    "--registry fixture", "-reg fixture", "-w fixture", "-L fixture", "--node-options fixture",
    "--ignore-scripts true", "-dd", "--offline", "-p",
  ]) {
    assert.equal(npmInstalls(`npm ${flag} ci`).length, 1, flag);
  }
  for (const flag of ["-C", "--logs-dir", "--cache", "--script-shell", "--pack-destination"]) {
    assertNoNpmInstalls(`npm ${flag} update view pkg`);
  }
});

test("npm update and its aliases count as installation commands", () => {
  for (const verb of ["update", "up", "u", "upgrade", "udpate"]) {
    assert.equal(npmInstalls(`npm --logs-dir fixture ${verb} pkg`).length, 1, verb);
    assertNoNpmInstalls(`npm run ${verb} -- --global`);
  }
});

test("npm config options with optional values keep their command boundary", () => {
  for (const flag of [
    "--browser fixture", "--browser=fixture", "--browser --offline", "--color always", "--color",
    "--workspaces null", "--expect-results null",
  ]) {
    assert.equal(npmInstalls(`npm ${flag} install pkg`).length, 1, flag);
  }
  assertNoNpmInstalls("npm --browser install view pkg");
});

test("npm exec, npm x and npx can acquire explicit packages and delimited targets", () => {
  for (const runner of ["npm exec", "npm x", "npm --cache=fixture exec", "env FIXTURE=1 npm.cmd x", "npx", "command npx.cmd"]) {
    for (const args of [
      "-- fixture", "-- fixture@1.2.3", "-- @example/fixture", "--cache cache -- fixture", "--logs-dir logs -- fixture",
      "--package fixture", "--package=fixture -- node", "--package fixture -c 'node --version'",
    ]) {
      const script = `${runner} ${args}`;
      assert.equal(npmInstalls(script).length, 1, script);
      assert.throws(() => assertNoNpmInstalls(script), /must not install/);
    }
  }
  for (const option of ["-p fixture", "-p=fixture", "-yp fixture"]) {
    assert.equal(npmInstalls(`npx ${option}`).length, 1, option);
  }
  for (const args of ["fixture", "fixture@1.2.3", "--cache cache fixture", "fixture --no-install"]) {
    assert.equal(npmInstalls(`npx ${args}`).length, 1, args);
  }
  assert.equal(npmInstalls("npm --package fixture exec").length, 1);
  assert.equal(npmInstalls("npm exec -- fixture --no-yes").length, 1);
});

test("exec runners without acquisition still detect a child npm install", () => {
  for (const script of [
    "npx --no-install npm ci",
    "npx --no-install npx --no-install npm ci",
    "npx --no-install env CI=1 npm ci",
    "npx --no-install timeout 30 npm ci",
    "npm exec --no-yes -- npx --no-install npm ci",
  ]) {
    assert.deepEqual(npmInstalls(script), [["npm", "ci"]], script);
  }
  assertNoNpmInstalls("npx --no-install npx --no-install echo npm ci");
});

test("npm exec parses options through the delimiter while npx stops at its target", () => {
  const allowed = [
    "npm exec -c 'node --package fixture --version' --",
    "npm exec --call 'node --version' --cache --package",
    "npm x --call='node --version' --logs-dir=--package",
    "npm exec --no-yes -- node --package fixture",
    "npm x --yes false node -p fixture",
    "npx --no-install -- node --package fixture",
    "npx --no-install node -p fixture",
    "npx --cache fixture --no-install pm health --strict-exit --json",
    "npx --no-install pm list --toon",
    "bunx --bun --no-install pm health --strict-exit --json",
    "bunx --bun --no-install pm list --toon",
    "npm run print -- --package fixture",
    "echo npx --package fixture",
  ];
  assertNoNpmInstalls(allowed.join("\n"));
  // npm exec and npm x still read npm-owned options after the target, so a
  // post-target --package requests the package, while the disabled prompt
  // gate refuses that request exactly like a positional target.
  assert.throws(() => assertNoNpmInstalls("npm exec node --package=fixture"), /must not install/);
  assertNoNpmInstalls("npm --no-yes exec node --package=fixture");
  assertNoNpmInstalls("npm --no-yes exec -- node --package=fixture");
  for (const verb of ["exec", "x"]) for (const option of ["--package fixture", "--package=fixture"]) {
    const tail = `node arg ${option}`;
    assert.throws(() => assertNoNpmInstalls(`npm ${verb} ${tail}`), /must not install/, tail);
    assertNoNpmInstalls(`npm --no-yes ${verb} ${tail}`);
    assertNoNpmInstalls(`npm --no-yes ${verb} -- ${tail}`);
    assertNoNpmInstalls(`npx --no-install ${tail}`);
  }
  assert.deepEqual(npmInstalls("npm exec --no-yes npm --cache fixture ci -- --ignore-scripts"), [["npm", "ci", "--ignore-scripts"]]);
});

test("positional package acquisition does not require the exec delimiter", () => {
  for (const runner of ["npm exec", "npm x", "npm -C fixture exec", "npx"]) {
    for (const target of ["semver", "semver@7.8.6", "@example/fixture", "./fixture.tgz", "update"]) {
      for (const options of ["", "--yes ", "--cache fixture "]) {
        const script = `${runner} ${options}${target}`;
        assert.throws(() => assertNoNpmInstalls(script), /must not install/, script);
      }
      assertNoNpmInstalls(`${runner} ${runner === "npx" ? "--no-install" : "--no-yes"} ${target}`);
    }
  }
  for (const verb of ["exec", "x"]) {
    assertNoNpmInstalls(`npm ${verb} --no-yes ci`);
    for (const args of ["--yes ci", "ci --yes", "ci@latest", "-- ci", "ci arbitrary"]) {
      assert.throws(() => assertNoNpmInstalls(`npm ${verb} ${args}`), /must not install/, args);
    }
  }
});

test("npx inserts its child boundary before separate optional values", () => {
  for (const option of ["--browser", "--color", "--workspaces", "--expect-results", "--optional", "--production", "--ws", "--yes=false"]) {
    const script = `npx --no-install ${option} npm ci`;
    assert.deepEqual(npmInstalls(script), [["npm", "ci"]], script);
  }
  for (const [option, target] of [
    ["--browser", "fixture"], ["--color", "always"], ["--workspaces", "null"], ["--expect-results", "null"],
    ["--optional", "null"], ["--production", "null"], ["--ws", "null"], ["--global", "false"],
  ]) {
    // The following npm argv belongs to the first child, so it only appears
    // to be an install if the classifier mistakenly consumes that target.
    const script = `npx --no-install ${option} ${target} npm ci`;
    assert.deepEqual(npmInstalls(script), [], script);
  }
  for (const option of ["--no-install", "--no-install=true"]) {
    assertNoNpmInstalls(`npx ${option} fixture`);
    assert.deepEqual(npmInstalls(`npx ${option} npm ci`), [["npm", "ci"]]);
  }
});

test("npm optional negated values match the pinned CLI", () => {
  for (const [option, operand] of [
    ["--no-browser", "ci"], ["--no-color", "always"], ["--no-workspaces", "null"],
    ["--no-expect-results", "null"], ["--no-optional", "null"], ["--no-production", "null"],
  ]) {
    assertNoNpmInstalls(`npm ${option} ${operand} view fixture`);
    assert.equal(npmInstalls(`npm ${option} ${operand} ci`).length, 1, option);
    assert.equal(npmInstalls(`npm ${option}=${operand} ci`).length, 1, option);
    assert.equal(npmInstalls(`npm ${option} -- ci`).length, 1, option);
  }
  assertNoNpmInstalls("npm --no-browser ci");
  assertNoNpmInstalls("npx --no-install --no-browser npm ci");
});

test("npm config operands left positional are still classified", () => {
  for (const option of ["--global", "--color", "--parseable", "-p", "-dd"]) {
    assert.equal(npmInstalls(`npm ${option}=ci`).length, 1, option);
    for (const verb of ["exec", "x"]) {
      assert.equal(npmInstalls(`npm ${verb} ${option}=fixture`).length, 1, `${verb} ${option}`);
      assertNoNpmInstalls(`npm ${verb} ${option}=fixture --no-yes`);
    }
  }
  assert.deepEqual(npmInstalls("npm exec --no-yes --global=npm ci"), [["npm", "ci"]]);
  assertNoNpmInstalls("npm --color=always view fixture");
  assertNoNpmInstalls("npm exec -p=true");
});

test("shell assignments and wrapper options keep their role before npm runners", () => {
  for (const suffix of ["npm", "npx", "npm.cmd", "npx.cmd", "timeout"]) {
    for (const prefix of [`CACHE=./cache/${suffix}`, `env CACHE="./cache/${suffix}"`, `CACHE+="./cache/${suffix}"`]) {
      assert.deepEqual(npmInstalls(`${prefix} npm ci`), [["npm", "ci"]], prefix);
      assertNoNpmInstalls(`${prefix} echo npm ci`);
    }
    assert.deepEqual(npmInstalls(`env --chdir=./cache/${suffix} npm ci`), [["npm", "ci"]], suffix);
    for (const operator of [">", "2>", "<", ">> "]) {
      assert.deepEqual(npmInstalls(`${operator}./cache/${suffix} npm ci`), [["npm", "ci"]], operator);
      assertNoNpmInstalls(`${operator}./cache/${suffix} echo npm ci`);
    }
  }
});

test("Windows runner paths use the same shell positions as slash paths", () => {
  for (const root of [".", "C:\\Program Files\\nodejs", "\\\\server\\tools"]) {
    const npmPath = `${root}\\npm.cmd`;
    const npm = `'${npmPath}'`;
    const npx = `'${root}\\npx.cmd'`;
    const timeout = `'${root}\\timeout'`;
    assert.deepEqual(npmInstalls(`& ${npm} ci`), [["npm", "ci"]]);
    assert.deepEqual(npmInstalls(`& ${npx} --no-install npm ci`), [["npm", "ci"]]);
    // An explicit path can be a directory spec even if its name ends in .cmd.
    assert.deepEqual(npmInstalls(`& ${npx} --no-install ${npm} ci`), [["npx", "--no-install", npmPath, "ci"]]);
    assert.deepEqual(npmInstalls(`& ${timeout} 1 ${npm} ci`), [["npm", "ci"]]);
    assert.deepEqual(npmInstalls(`CACHE="${root}\\npm.cmd" npm ci`), [["npm", "ci"]]);
    assertNoNpmInstalls(`echo ${npm} ci`);
  }
});

test("npm string operands leave following switches available to the parser", () => {
  for (const runner of ["npm exec", "npm x", "npx"]) {
    for (const option of ["--tag", "--scope", "--user-agent", "--call", "-c"]) {
      for (const join of [" ", "="]) {
        const script = `${runner} ${option}${join}--package=semver`;
        assert.throws(() => assertNoNpmInstalls(script), /must not install/, script);
      }
    }
  }
  assert.equal(npmInstalls("npm --tag --prefix fixture ci").length, 1);
  assertNoNpmInstalls("npm exec --cache --package");
  assertNoNpmInstalls("npm exec --tag ci");
});

test("npm abbreviates unique option names and preserves ambiguous operands", () => {
  for (const option of ["--prefi", "-prefi", "--pack-destinatio", "--script-shel", "--cache-ma"]) {
    assert.equal(npmInstalls(`npm ${option} 0 ci`).length, 1, option);
    assertNoNpmInstalls(`npm ${option} ci view fixture`);
  }
  assert.equal(npmInstalls("npm --pre ci view fixture").length, 1);
  assertNoNpmInstalls("npm exec --packag=semver");
});

test("negated switches preserve attached operands outside their boolean type", () => {
  for (const option of ["--no-audit", "--no-no-audit", "--no-unknown", "--foreground-scripts", "--foreground-scrip"]) {
    assert.equal(npmInstalls(`npm ${option}=ci`).length, 1, option);
    assertNoNpmInstalls(`npm ${option}=false view fixture`);
  }
  assertNoNpmInstalls("npm --unknown=ci");
  assert.throws(() => assertNoNpmInstalls("npm exec --no-package=semver"), /must not install/);
  // A negated String option still consumes its operand, but the consumed
  // request is a package like any other: prompts disabled means no install.
  assertNoNpmInstalls("npm exec --no-package semver --no-yes");
  assertNoNpmInstalls("npm exec --no-package=semver --no-yes");
});

test("explicit package requests respect the disabled prompt gate", () => {
  // npm's exec gate refuses every missing spec, explicitly requested or
  // positional, once prompts are disabled; only directory targets stay
  // acquired because exec opts in when it resolves a positional directory.
  for (const runner of ["npm exec", "npm x", "npm --cache=fixture exec"]) {
    for (const option of ["--package fixture", "--package=fixture"]) {
      assertNoNpmInstalls(`${runner} ${option} --no-yes -- node --version`);
      assertNoNpmInstalls(`${runner} ${option} --yes=false -- node --version`);
      assert.equal(npmInstalls(`${runner} ${option} -- node --version`).length, 1, `${runner} ${option}`);
    }
  }
  for (const option of ["--package fixture", "--package=fixture", "-p fixture", "-p=fixture"]) {
    assertNoNpmInstalls(`npx --no-install ${option} node --version`);
    assertNoNpmInstalls(`npx --no-install ${option}`);
  }
  assertNoNpmInstalls("npm exec --no-yes --package=./fixture -- node");
  // The gate refuses the request without ever running the child, so an
  // explicit request wrapping a real install still fails the child scan.
  assert.deepEqual(npmInstalls("npm exec --package fixture --no-yes -- npm ci"), [["npm", "ci"]]);
  assertNoNpmInstalls("npm exec --package fixture --no-yes -- node --package fixture");
});

test("disabling prompts still permits acquisition of npm directory specs", () => {
  for (const runner of ["npm exec --no-yes --", "npm x --yes=false", "npx --no-install", "npx --no-install=true --"]) {
    for (const target of [".", "..", "./fixture", "../fixture", "fixture/", "nested/path/fixture", "file:fixture", "fixture@./local", "@scope/pkg@file:local"]) {
      const script = `${runner} ${target}`;
      assert.throws(() => assertNoNpmInstalls(script), /must not install/, script);
    }
    for (const target of ["node", "@scope/pkg", "semver@7.8.6", "./fixture.tgz", "file:fixture.tar.gz", "owner/repo"]) {
      assertNoNpmInstalls(`${runner} ${target}`);
    }
  }
});

test("npm exec call operands are inspected as child shell commands", () => {
  for (const runner of ["npm exec", "npm x", "npx --no-install"]) {
    for (const option of ["--call=", "--call ", "-c=", "-c "]) {
      const script = `${runner} ${option}'npm ci && npm update'`;
      assert.deepEqual(npmInstalls(script), [["npm", "ci"], ["npm", "update"]], script);
    }
    assertNoNpmInstalls(`${runner} --call='echo npm ci'`);
    assertNoNpmInstalls(`${runner} --call='npm ci' --call='echo npm ci'`);
  }
  assert.deepEqual(npmInstalls(`npm exec --call='npx --no-install -c "npm ci"'`), [["npm", "ci"]]);
  // npm groups c, a and l before considering config abbreviations.
  assert.deepEqual(npmInstalls("npm exec --cal='npm ci'"), [["npm", "exec", "--cal=npm ci"]]);
  assert.throws(() => assertNoNpmInstalls('npm exec --call="$BOOTSTRAP_CHILD"'), /must not install/);
  let nested = "npm ci";
  for (let depth = 0; depth < 10; depth++) nested = "npm exec --call=" + JSON.stringify(nested);
  assert.throws(() => assertNoNpmInstalls(nested), /must not install/);
  assertNoNpmInstalls("npx --no-install node --call='npm ci'");
  assertNoNpmInstalls("npm exec --no-yes -- node --call='npm ci'");
  assertNoNpmInstalls("npm run print --call='npm ci'");
});

test("unknown former npm config spellings leave the next command positional", () => {
  for (const name of ["archive", "from", "max-sockets"]) for (const dash of ["-", "--"]) {
    assert.deepEqual(npmInstalls(`npm ${dash}${name} ci`), [["npm", `${dash}${name}`, "ci"]]);
    assertNoNpmInstalls(`npm ${dash}${name}=ci view fixture`);
  }
});

test("npx removes obsolete options before finding its child", () => {
  for (const option of ["--node-arg", "--npm", "-n"]) {
    for (const operand of [" unused", "=unused"]) {
      assert.deepEqual(npmInstalls(`npx --no-install ${option}${operand} npm ci`), [["npm", "ci"]]);
      assertNoNpmInstalls(`npx --no-install ${option}${operand} echo npm ci`);
    }
  }
  for (const option of ["--always-spawn", "--ignore-existing", "--shell-auto-fallback"]) {
    assert.deepEqual(npmInstalls(`npx --no-install ${option} npm ci`), [["npm", "ci"]]);
  }
  assertNoNpmInstalls("npm -n exec fixture");
  assertNoNpmInstalls("npx --no-install echo --node-arg unused npm ci");
});

test("npm groups shorthands regardless of dash count", () => {
  for (const dash of ["-", "--", "---"]) for (const group of ["lC", "gC", "fw"]) {
    for (const separator of [" ", "="]) {
      assert.equal(npmInstalls(`npm ${dash}${group}${separator}fixture ci`).length, 1, group);
      assertNoNpmInstalls(`npm ${dash}${group}${separator}ci view fixture`);
    }
  }
});

test("empty unresolved call values are refused while literal empty values are inert", () => {
  for (const runner of ["npm exec", "npm x", "npx --no-install"]) {
    for (const flag of ["--call=", "--call ", "-c="]) {
      const script = runner + " " + flag + '"$(printf \'%s\' \'npm ci\')"';
      assert.throws(() => assertNoNpmInstalls(script), /must not install/, script);
      assertNoNpmInstalls(runner + " " + flag + '""');
    }
  }
  assert.deepEqual(npmInstalls('npm exec --no-yes --call="" npm ci'), [["npm", "ci"]]);
});

test("the release and CI setup steps still allow exactly the pinned npm bootstrap", () => {
  for (const [file, name] of [
    ["daily-release.yml", "Use an npm that supports trusted publishing"],
    ["ci.yml", "Install npm 11.21.0"],
    ["ci-deep.yml", "Install npm 11.21.0"],
  ]) {
    const source = readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8");
    const workflow: { jobs: Record<string, { steps?: Array<{ name?: string; run?: string }> }> } = parse(source);
    const pinnedSteps = Object.values(workflow.jobs).flatMap(job => job.steps ?? []).filter(step => step.name === name);
    assert.ok(pinnedSteps.length > 0, file);
    for (const step of pinnedSteps) {
      assert.ok(step.run, file);
      assertPinnedNpmBootstrap(step.run);
      assertPinnedNpmBootstrap(step.run + "\nnpx --no-install node --package child");
      assert.throws(() => assertPinnedNpmBootstrap(step.run + "\nnpm -C fixture update"), /only the pinned npm/);
    }
  }
});
