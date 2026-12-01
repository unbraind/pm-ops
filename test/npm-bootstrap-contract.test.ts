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

test("npm package options end at the delimiter or the exec target", () => {
  const allowed = [
    "npm exec -c 'node --package fixture --version' --",
    "npm exec --call 'node --version' --cache --package",
    "npm x --call='node --version' --logs-dir=--package",
    "npm exec --no-yes -- node --package fixture",
    "npm x --yes false node -p fixture",
    "npm --no-yes exec node --package=fixture",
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
