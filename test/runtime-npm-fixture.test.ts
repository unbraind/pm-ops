import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { execFileSync } from "../subprocess.ts";
import { interceptRuntimeNpm } from "./runtime-npm-fixture.ts";

test("the Node on PATH reports a different executable from the caller", () => {
  const root = mkdtempSync(join(tmpdir(), "pm-ops-npm-fixture-"));
  const caller = process.execPath;
  let restore: (() => void) | undefined;
  try {
    restore = interceptRuntimeNpm(root, "");
    const name = process.platform === "win32" ? "node.exe" : "node";
    const pathNode = join(root, "bin with space", name);
    const reported = execFileSync(pathNode, ["-p", "process.execPath"], { encoding: "utf8" }).trim();
    assert.notEqual(reported, caller);
    assert.equal(reported, realpathSync(pathNode));
  } finally {
    restore?.();
    rmSync(root, { recursive: true, force: true, maxRetries: 14, retryDelay: 100 });
  }
});
