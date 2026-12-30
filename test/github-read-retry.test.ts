import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { githubApi, readPauses } from "../scripts/release-continuation.ts";

readPauses.fill(0);

/** Answer the calls in turn and return how many arrived. A thrown answer stands for a lost connection. */
function answers(t: TestContext, ...list: (number | Error)[]): () => number {
  const saved = process.env.GH_TOKEN;
  process.env.GH_TOKEN = "synthetic-token";
  t.after(() => { if (saved === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = saved; });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    const answer = list[Math.min(calls++, list.length - 1)]!;
    if (answer instanceof Error) throw answer;
    return new Response(JSON.stringify({ ok: true }), { status: answer });
  });
  return () => calls;
}

test("a read survives short outages and lost connections", async (t) => {
  const calls = answers(t, 503, new TypeError("fetch failed"), 502, 200);
  assert.deepEqual(await githubApi("repos/a/b/issues"), { ok: true });
  assert.equal(calls(), 4);
});

for (const [name, answer, message] of [["outage", 503, /refused GET repos\/a\/b: 503/], ["lost connection", new TypeError("fetch failed"), /fetch failed/]] as const) {
  test(`a lasting ${name} is reported after three repetitions`, async (t) => {
    const calls = answers(t, answer);
    await assert.rejects(githubApi("repos/a/b"), message);
    assert.equal(calls(), 4);
  });
}

test("a refusal is no outage", async (t) => {
  const calls = answers(t, 403);
  await assert.rejects(githubApi("repos/a/b"), /refused GET repos\/a\/b: 403/);
  assert.equal(calls(), 1);
});

for (const answer of [503, new TypeError("fetch failed")]) {
  test(`a write is never sent twice (${answer})`, async (t) => {
    const calls = answers(t, answer);
    await assert.rejects(githubApi("repos/a/b/issues/1/comments", "POST", { body: "x" }));
    assert.equal(calls(), 1);
  });
}

test("a missing token fails at once", async (t) => {
  const calls = answers(t, 200);
  delete process.env.GH_TOKEN;
  await assert.rejects(githubApi("repos/a/b"), /Missing workflow input: GH_TOKEN/);
  assert.equal(calls(), 0);
});
