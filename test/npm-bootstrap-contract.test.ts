import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import { assertNoNpmInstalls, assertPinnedNpmBootstrap, npmInstalls } from "./npm-bootstrap-contract.ts";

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
      "--package fixture --no-yes -- node",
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
  assert.throws(() => assertNoNpmInstalls("npm --no-yes exec node --package=fixture"), /must not install/);
  assertNoNpmInstalls("npm --no-yes exec -- node --package=fixture");
  for (const verb of ["exec", "x"]) for (const option of ["--package fixture", "--package=fixture"]) {
    const tail = `node arg ${option}`;
    assert.throws(() => assertNoNpmInstalls(`npm --no-yes ${verb} ${tail}`), /must not install/, tail);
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
    assertNoNpmInstalls(`npm ${verb} ci`);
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
  for (const option of ["--no-install", "--no-install=false", "--no-install=true"]) {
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
