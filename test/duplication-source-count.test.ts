import { scratchRemovalOptions } from "./support/scratch.ts";
/**
 * Regression tests for the bounded zero-token source-count receipt of the
 * duplication gate.
 *
 * jscpd 5.4.4 stopped dropping clones of exactly `--min-lines` lines, so the
 * historical one-token completeness scan started reporting every repeated
 * token and its JSON report grew past the bounded-read cap on real trees. The
 * receipt now runs at a zero-token floor, which detects no clones on any
 * jscpd 5.x while still counting every in-scope file with at least one line.
 * These tests fail when the source-count proof is reverted to the one-token
 * floor: the oversized fixture exceeds the read cap there, and a
 * whitespace-only source is no longer counted.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";

import { analyzeDuplication } from "../duplication.ts";
import { duplicationPackageFixture, gatePassOutput } from "./support/duplication-gate-fixtures.ts";

let root: string;

before(() => {
  root = mkdtempSync(join(tmpdir(), "pm-ops-source-count-"));
});

after(() => {
  rmSync(root, scratchRemovalOptions);
});

/** Create a package fixture under this suite's scratch root. */
function packageFixture(name: string, duplicationGate: Record<string, unknown>): string {
  return duplicationPackageFixture(root, name, duplicationGate);
}

test("the source-count receipt stays bounded where the one-token floor exceeded the read cap", async () => {
  const fixture = packageFixture("cap-overflow", { threshold: 100, minTokens: 50 });
  // Two identical files with distinct lines: every one of their lines is a
  // one-line clone at a one-token floor, which jscpd 5.4.4 reports (the
  // off-by-one fix in --min-lines), so the historical proof scan wrote a
  // report of roughly a kilobyte per source line and crossed the 16 MiB
  // bounded-read cap at this fixture size. The zero-token receipt reports no
  // clones at all, whatever the tree size.
  const body = `${Array.from({ length: 24_000 }, (_, index) =>
    `export const sharedCapValue${index} = "common literal payload ${index}";`).join("\n")}\n`;
  writeFileSync(join(fixture, "src", "first.ts"), body);
  writeFileSync(join(fixture, "src", "second.ts"), body);
  writeFileSync(join(fixture, "src", "oneline.ts"), "export const oneLineSource = 1;\n");
  const report = await analyzeDuplication({ repoRoot: fixture, minTokens: 50 });
  assert.equal(report.sources, 3, "the one-line source is still counted at the zero-token floor");
  assert.equal(report.cloneCount, 1, "the 50-token policy scan still reports the identical files");
  assert.match(await gatePassOutput(fixture), /3 source\(s\)/);
});

test("the source-count receipt counts one-line and whitespace-only sources as read", async () => {
  const fixture = packageFixture("counted-read", { threshold: 0 });
  writeFileSync(join(fixture, "src", "oneline.ts"), "export const oneLineSource = 1;\n");
  writeFileSync(join(fixture, "src", "normal.ts"), "export const normalSource = 2;\n".repeat(3));
  // A whitespace-only source has lines but no tokens: the zero-token floor
  // counts it as read, where the historical one-token floor rejected it as a
  // side effect of the token-count coupling and the gate could not pass.
  writeFileSync(join(fixture, "src", "blank.ts"), "   \n  \n");
  const report = await analyzeDuplication({ repoRoot: fixture });
  assert.equal(report.sources, 3);
  assert.equal(report.cloneCount, 0);
  assert.match(await gatePassOutput(fixture), /3 source\(s\)/);
});

test("the source-count receipt still refuses a file the format filter skipped", async () => {
  const fixture = packageFixture("skipped-format", { threshold: 0 });
  writeFileSync(join(fixture, "src", "Empty.tsx"), "");
  await assert.rejects(
    analyzeDuplication({ repoRoot: fixture, globs: ["src/**/*.{ts,tsx}"] }),
    /jscpd scanned 0 of 1 in-scope TypeScript sources at the zero-token counting floor/,
  );
});
test("clones reported at the zero-token floor are refused, also when the policy scan itself uses it", async () => {
  const fixture = packageFixture("clones-at-zero", { threshold: 100, minTokens: 50 });
  writeFileSync(join(fixture, "src", "input.ts"), "export const test = 1;\n");
  const analyzer = join(fixture, "node_modules", "jscpd");
  mkdirSync(analyzer, { recursive: true });
  writeFileSync(join(analyzer, "package.json"), '{"name":"jscpd","version":"5.4.4"}');
  // An engine that reports a clone only at the counting floor.
  writeFileSync(join(analyzer, "run-jscpd.js"), `
    const tokens = Number(process.argv[process.argv.indexOf("--min-tokens") + 1]);
    const end = { name: ${JSON.stringify(join(fixture, "src", "input.ts"))}, start: 1, end: 1 };
    require("node:fs").writeFileSync("jscpd-report.json", JSON.stringify({
      duplicates: tokens === 0 ? [{ lines: 1, firstFile: end, secondFile: end }] : [],
      statistics: { total: { lines: 1, duplicatedLines: 0, sources: 1 } },
    }));
  `);
  for (const minTokens of [50, 0]) {
    await assert.rejects(
      analyzeDuplication({ repoRoot: fixture, minTokens }),
      /jscpd reported 1 clone pair\(s\) at the zero-token source-count floor/,
    );
  }
});
