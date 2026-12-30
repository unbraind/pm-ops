import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { githubApi, readPauses } from "../scripts/release-continuation.ts";

readPauses.fill(0);

/** Give the calls a token that is no secret, and put the old state back afterwards. */
function syntheticToken(t: TestContext): void {
  const saved = process.env.GH_TOKEN;
  process.env.GH_TOKEN = "synthetic-token";
  t.after(() => { if (saved === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = saved; });
}

/** Answer the calls in turn and return how many arrived. An error stands for a lost connection, "cut" for a download that breaks off. */
function answers(t: TestContext, ...list: (number | "cut" | Error)[]): () => number {
  syntheticToken(t);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    const answer = list[Math.min(calls++, list.length - 1)]!;
    if (answer instanceof Error) throw answer;
    if (answer === "cut") return new Response(new ReadableStream({ start(stream) { stream.enqueue(new TextEncoder().encode('{"ok":')); stream.error(new TypeError("terminated")); } }));
    return new Response(answer === 504 ? null : JSON.stringify({ ok: true }), { status: answer });
  });
  return () => calls;
}

test("a read survives short outages and lost connections", async (t) => {
  const calls = answers(t, 503, new TypeError("fetch failed"), 504, 200);
  assert.deepEqual(await githubApi("repos/a/b/issues"), { ok: true });
  assert.equal(calls(), 4);
});

test("a download that breaks off is read again", async (t) => {
  const calls = answers(t, "cut", 200);
  assert.deepEqual(await githubApi("repos/a/b/issues"), { ok: true });
  assert.equal(calls(), 2);
});

test("a GraphQL query is a read and a mutation is a write", async (t) => {
  const calls = answers(t, 503, 200, 503);
  assert.deepEqual(await githubApi("graphql", "POST", { query: "query($o: String!) { viewer { login } }" }), { ok: true });
  assert.equal(calls(), 2);
  await assert.rejects(githubApi("graphql", "POST", { query: "mutation { closeIssue { clientMutationId } }" }), /refused POST graphql: 503/);
  assert.equal(calls(), 3);
});

for (const [name, answer, message] of [["outage", 503, /refused GET repos\/a\/b: 503/], ["lost connection", new TypeError("fetch failed"), /fetch failed/]] as const) {
  test(`a lasting ${name} is reported after three repetitions`, async (t) => {
    const calls = answers(t, answer);
    await assert.rejects(githubApi("repos/a/b"), message);
    assert.equal(calls(), 4);
  });
}

test("the status counts when the rest of the answer is lost", async (t) => {
  let status = 404;
  syntheticToken(t);
  // One replacement for both answers: Node 22 restores several of them in the wrong order.
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({ start(stream) { stream.error(new TypeError("terminated")); } }), { status }));
  assert.equal(await githubApi("repos/a/b/git/ref/tags/v1"), null);
  status = 403;
  await assert.rejects(githubApi("repos/a/b"), /refused GET repos\/a\/b: 403/);
});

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
