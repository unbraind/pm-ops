/** Check custom release renderer option boundaries against PM Changelog. */
import { scratchRemovalOptions } from "./support/scratch.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { cliTestSurface } from "pm-changelog/cli";
import { includeEmptyCustomHook } from "../release-changelog-options.ts";
import { spawnSync } from "../subprocess.ts";

const changelogManifest = createRequire(import.meta.url)("pm-changelog/package.json") as { scripts: Record<string, string> };
const scripts = new Map(Object.entries(changelogManifest.scripts));
const fullHook = "changelog:full";
const checkHook = "changelog:check";
const renderer = scripts.get(fullHook)!;
const check = scripts.get(checkHook)!;
const includeEmpty = "--include-empty";

test("PM Changelog's real full and check hooks plan successfully", t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "release-renderer-switches-"));
  t.after(() => rmSync(root, scratchRemovalOptions));
  const manifest = join(root, "package.json");
  writeFileSync(manifest, JSON.stringify(changelogManifest));
  const result = spawnSync(process.execPath, [resolve("scripts/prepare-release-changelog.ts")], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      CHANGELOG_SCRIPT: fullHook,
      CHANGELOG_CHECK_SCRIPT: checkHook,
      NOTES_SCRIPT: "release:notes",
      RELEASE_HEADING_DATE: "",
    },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(manifest, "utf8")), {
    ...changelogManifest,
    scripts: { ...changelogManifest.scripts, [checkHook]: check.replace(includeEmpty, "") },
  });
});

test("PM Changelog's check flags also plan through Bun script forwarding", () => {
  const bunCheck = check.replace(/^npm run /, "bun run ");
  assert.equal(includeEmptyCustomHook(bunCheck, scripts, false, true, checkHook), bunCheck.replace(includeEmpty, ""));
});

test("the renderer accepts every no-operand option declared by the pinned PM Changelog CLI", async t => {
  const { parseArgs, normalizeArgs } = cliTestSurface;
  // The CLI exports its parser, but no option table. Enumerate the actual
  // switch cases (including aliases) and let its normalizer identify operands.
  const parser = parseArgs.toString();
  assert.match(parser, /\bswitch\s*\(arg\)/, "Update the contract when the CLI changes its option declarations");
  const flags = [...parser.matchAll(/\bcase\s+["'](--?[\w-]+)["']\s*:/g)].map(([, flag]) => flag);
  assert.ok(flags.includes("--title") && flags.includes("--include-empty"), "Expected the CLI's generator option cases");
  for (const flag of flags.filter(flag => normalizeArgs([flag + "=probe"]).length === 1)) {
    await t.test(flag, () => {
      const command = "node scripts/project-changelog.ts " + flag;
      const prepared = flag === includeEmpty ? command : command + " " + includeEmpty;
      assert.equal(includeEmptyCustomHook(command, scripts), prepared);
      assert.equal(includeEmptyCustomHook(prepared, scripts), prepared);
      const custom = new Map(scripts).set(fullHook, "node scripts/project-changelog.ts");
      for (const runner of ["npm", "bun"]) {
        const forwarded = runner + " run " + fullHook + " -- " + flag;
        assert.equal(includeEmptyCustomHook(forwarded, custom),
          flag === includeEmpty ? forwarded : forwarded + " " + includeEmpty);
      }
    });
  }
});

for (const [label, args] of [
  ["unknown flag", "--staged"],
  ["unknown flag before include-empty", "--staged --include-empty"],
  ["unknown flag before the renderer separator", "--staged -- report.md"],
  ["undeclared alias of a known boolean", "--no-check-links"],
]) {
  test("custom renderer refuses " + label, () => {
    const diagnostic = /release_hook_unsupported_construct: Ambiguous custom renderer operand for --(?:staged|no-check-links) in hook "changelog:full"/;
    const direct = new Map(scripts).set(fullHook, renderer + " " + args);
    assert.throws(() => includeEmptyCustomHook(direct.get(fullHook)!, direct, false, false, fullHook), diagnostic);
    const forwarded = "npm run " + fullHook + " -- " + args;
    assert.throws(() => includeEmptyCustomHook(forwarded, scripts, false, true, checkHook), diagnostic);
  });
}

test("a declared value option still requires its operand", () => {
  assert.throws(() => includeEmptyCustomHook(renderer + " --title", scripts),
    /release_hook_unsupported_construct: Missing custom renderer operand for --title/);
});
