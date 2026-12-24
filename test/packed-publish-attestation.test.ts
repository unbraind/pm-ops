/** Exercise the shipped verifier against tracked fixtures with only runtime dependencies installed. */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { execFileSync, spawnSync } from "../subprocess.ts";
import { npmLauncher } from "./npm-launcher.ts";
import { scratchRemovalOptions, scratchTelemetryOff } from "./support/scratch.ts";

test("#353 packed verify-release-publish-attestation uses only the existing runtime dependencies", t => {
  const root = mkdtempSync(join(tmpdir(), "pm-ops-packed-publish-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const env = { ...process.env, ...scratchTelemetryOff, npm_config_userconfig: devNull,
    npm_config_globalconfig: join(root, "global.npmrc"), PM_OPS_TEST_NPM_CLI: join(root, "nonexistent-npm-cli.js") };
  /** Invoke npm with the fixture's isolated configuration and bounded subprocess output. */
  const npm = (cwd: string, args: string[]) => {
    const launch = npmLauncher("npm", args, env);
    return execFileSync(launch.executable, launch.args, { cwd, env, encoding: "utf8", timeout: 120_000 });
  };
  const [pack] = JSON.parse(npm(process.cwd(), ["pack", "--ignore-scripts", "--json", "--pack-destination", root])) as {
    filename: string; files: { path: string }[];
  }[];
  assert.ok(pack.files.some(file => file.path === "dist/npm-option-data.js"));
  writeFileSync(join(root, "package.json"), '{"name":"packed-audit-fixture","private":true,"type":"module"}');
  npm(root, ["install", "--omit=dev", "--legacy-peer-deps", "--ignore-scripts", "--no-audit", "--no-fund", join(root, pack.filename)]);
  const modules = join(root, "node_modules");
  const installed = readdirSync(modules).filter(name => !name.startsWith("."))
    .flatMap(name => name.startsWith("@") ? readdirSync(join(modules, name)).map(pkg => name + "/" + pkg) : [name]);
  const { optionalDependencies = {} } = JSON.parse(readFileSync(join(modules, "typescript/package.json"), "utf8")) as {
    optionalDependencies?: Record<string, string>;
  };
  assert.deepEqual(installed.filter(name => !Object.hasOwn(optionalDependencies, name)).sort(),
    ["@toon-format/toon", "pm-ops", "semver", "typescript", "yaml"]);
  execFileSync("git", ["init", "-q"], { cwd: root });
  const release = join(root, "release.sh");
  writeFileSync(release, "npm publish --provenance\nnpx --logs-dir semantic-release node --version\n");
  execFileSync("git", ["add", "--", "release.sh"], { cwd: root });
  const launcher = join(root, "verify-release-publish-attestation.mjs");
  writeFileSync(launcher, `import { verify, report } from "pm-ops/attestation";
report(verify(process.cwd()), console.log, code => { process.exitCode = code; });\n`);
  const run = () => spawnSync(process.execPath, [launcher], { cwd: root, env, encoding: "utf8", timeout: 30_000 });
  const accepted = run();
  assert.equal(accepted.status, 0, accepted.stderr + accepted.stdout);
  assert.match(accepted.stdout, /every publish invocation is attested/);
  writeFileSync(release, "npm publish --provenance\nnpm --logs-dir run publish\n");
  const refused = run();
  assert.equal(refused.status, 1, refused.stderr + refused.stdout);
  assert.match(refused.stdout, /unattested artifact/);
});
