/** Preload only in a dedicated acceptance process to coordinate a real rmdir race. */
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs, { type PathLike } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { mock } from "node:test";

const run = childProcess.spawnSync;
const rmdir = fs.rmdir;
let telemetry: string;
let injected = false;

mock.method(childProcess, "spawnSync", (program: string, args: string[], options: childProcess.SpawnSyncOptions) => {
  assert.equal(program, "npm");
  assert.equal(args[0], "pack");
  telemetry = join(args[args.indexOf("--pack-destination") + 1]!, "bun-global/global-state/runtime/telemetry");
  const probe = `
    const assert = require("node:assert/strict");
    const { mkdirSync, writeFileSync } = require("node:fs");
    const [directory, marker] = process.argv.slice(1);
    assert.equal(process.env.PM_TELEMETRY_DISABLED, "1");
    assert.equal(process.env.PM_SENTRY_DISABLED, "1");
    process.once("beforeExit", () => {
      mkdirSync(directory, { recursive: true });
      writeFileSync(marker, "finished");
      console.log("fixture pack failure after child exit work");
    });
    process.exitCode = 23;
  `;
  return run(process.execPath, ["-e", probe, telemetry, join(telemetry, "child-finished")], options);
});
syncBuiltinESMExports();

// Node's async recursive removal calls fs.rmdir once before the walk and again
// after deleting its entries. Insert a late writer at the latter call.
mock.method(fs, "rmdir", (path: PathLike, callback: (error: NodeJS.ErrnoException | null) => void) => {
  if (!injected && String(path) === telemetry && !fs.existsSync(join(telemetry, "child-finished"))) {
    injected = true;
    const writer = run(process.execPath, ["-e", 'require("node:fs").writeFileSync(process.argv[1], "late write")',
      join(telemetry, "late")], { timeout: 10_000 });
    assert.equal(writer.status, 0, String(writer.stderr));
    rmdir(path, error => {
      assert.equal(error?.code, "ENOTEMPTY");
      console.log("real late write caused ENOTEMPTY");
      callback(error);
    });
    return;
  }
  rmdir(path, callback);
});
