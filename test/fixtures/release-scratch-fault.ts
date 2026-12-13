/** Preload only in a verifier process to fault its invocation-owned removal. */
import assert from "node:assert/strict";
import fs, { type PathLike, type RmOptions } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { mock } from "node:test";

const remove = fs.rmSync;
const prefix = process.env.PM_TEST_SCRATCH_PREFIX!;
const mode = process.env.PM_TEST_SCRATCH_MODE!;
const raced = new Set<string>();

mock.method(fs, "rmSync", (path: PathLike, options?: RmOptions) => {
  const directory = String(path);
  if (!basename(directory).startsWith(prefix)) return remove(path, options);
  console.error("owned scratch removal attempt");
  if (mode !== "late") throw Object.assign(new Error("fixture scratch removal failed"), { code: mode });
  if (raced.has(directory)) return remove(path, options);
  raced.add(directory);
  fs.unlinkSync(join(directory, "seed"));
  const coordination = join(process.env.PM_TEST_SCRATCH_MARKERS!, basename(directory));
  fs.writeFileSync(coordination + ".trigger", "");
  const deadline = Date.now() + 8_000;
  const timer = new Int32Array(new SharedArrayBuffer(4));
  while (!fs.existsSync(coordination + ".done") && Date.now() < deadline) Atomics.wait(timer, 0, 0, 5);
  assert.equal(fs.readFileSync(join(directory, "late"), "utf8"), "detached writer");
  // Carry the actual final rmdir error back through the wrapper's removal boundary.
  try { fs.rmdirSync(directory); }
  catch (error) {
    assert.equal((error as NodeJS.ErrnoException).code, "ENOTEMPTY");
    console.error("real late write caused ENOTEMPTY");
    throw error;
  }
  assert.fail("rmdir accepted a non-empty tree");
});
syncBuiltinESMExports();
