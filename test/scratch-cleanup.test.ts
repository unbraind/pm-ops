/** Verify the retry schedule and the failure ordering on the shared cleanup boundary. */
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { removeScratchTree, withCleanup } from "../scratch-cleanup.ts";

test("whole-tree removal retries only transient errors, at most three times", (t) => {
  const delays: number[] = [];
  t.mock.method(Atomics, "wait", (_timer: Int32Array, _index: number, _value: number, delay: number) => {
    delays.push(delay);
    return "timed-out";
  });
  try {
    for (const code of ["EBUSY", "EMFILE", "ENFILE", "ENOTEMPTY", "EPERM", "EACCES", undefined]) {
      const expected = Object.assign(new Error("original removal failure"), { code });
      const rm = t.mock.method(fs, "rmSync", () => { throw expected; });
      syncBuiltinESMExports();
      assert.throws(() => removeScratchTree("owned-scratch"), error => error === expected);
      const shouldRetry = code !== "EACCES" && code !== undefined;
      assert.deepEqual(delays.splice(0), shouldRetry ? [100, 200, 300] : []);
      assert.equal(rm.mock.callCount(), shouldRetry ? 4 : 1);
      for (const call of rm.mock.calls) {
        assert.deepEqual(call.arguments, ["owned-scratch", { recursive: true, force: true }]);
      }
      rm.mock.restore();
    }
    for (const failures of [0, 1, 3]) {
      let attempts = 0;
      const rm = t.mock.method(fs, "rmSync", () => {
        if (attempts++ < failures) throw Object.assign(new Error("transient removal failure"), { code: "EBUSY" });
      });
      syncBuiltinESMExports();
      removeScratchTree("owned-scratch");
      assert.deepEqual(delays.splice(0), [100, 200, 300].slice(0, failures));
      assert.equal(rm.mock.callCount(), failures + 1);
      rm.mock.restore();
    }
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test("cleanup preserves an arbitrary thrown value, including undefined", () => {
  const cleanup = new Error("cleanup failed");
  let cleanups = 0;
  assert.throws(() => withCleanup(() => { throw undefined; }, () => {
    cleanups++;
    throw cleanup;
  }), error => error === undefined);
  assert.equal(cleanups, 1);
  assert.throws(() => withCleanup(() => "success", () => { throw cleanup; }), error => error === cleanup);
});
