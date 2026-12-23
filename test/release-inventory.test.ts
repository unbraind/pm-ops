/** The read-only migration inventory must see exactly what the production hourly probe admits. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { candidateFixture } from "./release-continuation-fixture.ts";
import { activeIntentInventory, candidateBody, retiredCandidateBody, type CandidateReceipt, type ReleaseApi } from "../scripts/release-continuation.ts";
import { releaseDigest } from "../release-continuation.ts";
import { spawnSync } from "../subprocess.ts";
import { formatIntentInventory, inventoryReleaseIntents, parseInventoryArguments, runIntentInventory, type IntentInventory } from "../scripts/release-inventory.ts";

const repository = "example/package", workflow = ".github/workflows/release.yml";
const bot = { login: "github-actions[bot]" };
const forged = { login: "someone-else" };

/** One candidate whose receipt names the given head and artifact. */
function receiptAt(head: string, version: string, artifactId: number): CandidateReceipt {
  const candidate = candidateFixture();
  const [year, month, day, suffix] = version.split(/[.-]/);
  Object.assign(candidate, { headSha: head, version, tag: `v${year}.${month.padStart(2, "0")}.${day.padStart(2, "0")}${suffix ? `-${suffix}` : ""}` });
  return { candidate, artifactId };
}

/** A workflow-authored refresh journal that carries the receipt for a PR's exact head. */
function refreshJournal(number: number, branch: string, receipt: CandidateReceipt, oldHead = "1".repeat(40), before: CandidateReceipt | null = null, digestOnly = true): string {
  return "<!-- pm-ops-refresh-v1\n" + JSON.stringify({
    number, branch, oldHead, previousDigest: releaseDigest(JSON.stringify(before)), ...(digestOnly ? {} : { previous: before }), next: receipt,
  }) + "\n-->";
}

/** The terminal publication comment the workflow writes after a completed release. */
function completed(receipt: CandidateReceipt, mergeSha: string): string {
  return `Daily release ${receipt.candidate.tag} published and reconciled at ${mergeSha}.`;
}

/** One bot-owned release PR on the default branch. */
function releasePr(number: number, state: "open" | "closed", head: string, body: string, mergeSha: string | null = null) {
  return {
    number, body, state, merged: state === "closed", merge_commit_sha: mergeSha, auto_merge: null as { merge_method?: string } | null,
    user: bot, head: { ref: `release/2026.11.${String(number).padStart(2, "0")}`, sha: head, repo: { full_name: repository } },
    base: { ref: "main", repo: { full_name: repository } },
  };
}

/** Creator-filtered index pages, hydrated pull requests and comment threads that refuse every write. */
function fixtureApi(issues: unknown[], pulls: Record<number, ReturnType<typeof releasePr>>, comments: Record<number, { user: { login: string }; body: string }[]>, onPage: (page: number) => void = () => {}) {
  const calls: { path: string; method: string }[] = [];
  const api: ReleaseApi = async (path, method = "GET") => {
    calls.push({ path, method });
    assert.equal(method, "GET", `the inventory is read-only and never issues ${method}`);
    if (path.includes("/issues?")) {
      const page = Number(new URL("https://example.invalid/" + path).searchParams.get("page"));
      onPage(page);
      const size = 100, start = (page - 1) * size;
      return issues.slice(start, start + size);
    }
    if (/^repos\/[^/]+\/[^/]+$/.test(path)) return { full_name: repository };
    const number = Number(/\/pulls\/(\d+)$/.exec(path)?.[1] ?? /\/issues\/(\d+)\/comments\?/.exec(path)?.[1]);
    assert.ok(number, `unexpected read ${path}`);
    if (path.includes("/comments?")) return comments[number] ?? [];
    assert.ok(pulls[number], `unexpected pull request ${number}`);
    return pulls[number];
  };
  return { api, calls };
}

test("the inventory counts a comment-backed candidate, skips a completed release and ignores a forged comment", async () => {
  const head = "7".repeat(40), mergeSha = "9".repeat(40);
  const active = receiptAt(head, "2026.11.7", 21), done = receiptAt("6".repeat(40), "2026.11.6", 20), forgedReceipt = receiptAt("8".repeat(40), "2026.11.8", 22);
  const journal = refreshJournal(7, "release/2026.11.07", active);
  const pulls = {
    7: releasePr(7, "open", head, "Verified daily release; protected squash auto-merge requested.\n"),
    8: releasePr(8, "open", "8".repeat(40), "Unrelated bot pull request\n"),
    // A description-backed release completes by replacing its description with the terminal record.
    9: releasePr(9, "closed", done.candidate.headSha, completed(done, mergeSha), mergeSha),
  };
  const comments = {
    7: [{ user: forged, body: completed(active, mergeSha) }, { user: bot, body: journal }],
    8: [{ user: forged, body: refreshJournal(8, "release/2026.11.08", forgedReceipt) }],
    9: [{ user: bot, body: completed(done, mergeSha) }],
  };
  const issues = [...Array.from({ length: 100 }, (_, index) => ({ number: 1000 + index, body: "unrelated bot issue" })),
    ...Object.values(pulls).map(pr => ({ number: pr.number, body: pr.body, state: pr.state, pull_request: {} }))];
  let pages = 0;
  const { api, calls } = fixtureApi(issues, pulls, comments, () => { pages++; });

  const inventory = await inventoryReleaseIntents(repository, workflow, api);
  assert.equal(pages, 2, "every creator-filtered page is read before the inventory is complete");
  assert.equal(inventory.records, 103, "the discovery total counts every bot-created record, not only receipt-bearing PRs");
  assert.deepEqual(inventory.rows, [{ number: 7, state: "open", head, version: "2026.11.7", tag: "v2026.11.07", source: "comment" }]);
  assert.deepEqual(inventory.decision, { kind: "leader", number: 7 });
  assert.deepEqual(inventory.inactive, [{ number: 8, recorded: false }], "an open release PR whose only receipt is forged is named, not counted");
  assert.deepEqual(formatIntentInventory(inventory).slice(-2), ["#8 open without-record", "active=1 decision=leader"]);
  assert.ok(calls.some(call => call.path.includes("/issues/7/comments?")), "authenticated comment receipts are read");
  assert.ok(!calls.some(call => call.method !== "GET"));

  // The production probe shares the same discovery and classification code.
  assert.deepEqual([...(await activeIntentInventory(repository, workflow, api)).candidates.keys()], [7]);
});

test("legacy description receipts stay readable and multiple pending intents are reported, never resolved", async () => {
  const legacy = receiptAt("5".repeat(40), "2026.11.5", 19), other = receiptAt("4".repeat(40), "2026.11.4", 18);
  const pulls = {
    5: releasePr(5, "open", legacy.candidate.headSha, candidateBody(legacy)),
    4: releasePr(4, "open", other.candidate.headSha, candidateBody(other)),
  };
  const { api } = fixtureApi(Object.values(pulls).map(pr => ({ number: pr.number, body: pr.body, state: "open", pull_request: {} })), pulls, {});
  const inventory = await inventoryReleaseIntents(repository, workflow, api);
  assert.deepEqual(inventory.rows.map(row => [row.number, row.source]), [[4, "description"], [5, "description"]]);
  assert.deepEqual(inventory.decision, { kind: "refuse", reason: "Multiple pending release intents; reconcile explicitly before admitting more work" });
  assert.equal(inventory.records, 2);
});

test("a staged refresh keeps the source of the active receipt and never reads as a missing record", async () => {
  const before = receiptAt("a".repeat(40), "2026.11.10", 30), next = receiptAt("b".repeat(40), "2026.11.10", 31);
  const oldHead = before.candidate.headSha;
  const pulls = {
    10: releasePr(10, "open", oldHead, candidateBody(before)),
    11: releasePr(11, "open", oldHead, "No receipt yet\n"),
    12: releasePr(12, "open", oldHead, "Receipt moved to the journal\n"),
  };
  /** Read the inventory of one pull request with one workflow comment. */
  async function lines(number: 10 | 11 | 12, comment: string, state = "open") {
    const { api } = fixtureApi([{ number, body: pulls[number].body, state, pull_request: { merged_at: state === "closed" ? "2026-11-11T00:00:00Z" : null } }], pulls, { [number]: [{ user: bot, body: comment }] });
    return formatIntentInventory(await inventoryReleaseIntents(repository, workflow, api));
  }
  assert.deepEqual(await lines(10, refreshJournal(10, "release/2026.11.10", next, oldHead, before)),
    ["records=1 limit=10000", `#10 open ${oldHead} v2026.11.10 description`, "active=1 decision=leader"], "a digest-only comment does not carry the active receipt");
  assert.deepEqual(await lines(12, refreshJournal(12, "release/2026.11.12", next, oldHead, before, false)),
    ["records=1 limit=10000", `#12 open ${oldHead} v2026.11.10 comment`, "active=1 decision=leader"], "the comment itself carries the active receipt");
  assert.deepEqual(await lines(11, refreshJournal(11, "release/2026.11.11", next, oldHead, null, false)),
    ["records=1 limit=10000", "#11 open inactive-record", "active=0 decision=hold:no-receipt"]);
  pulls[11].body = retiredCandidateBody(before, "Retired before closure.");
  assert.deepEqual(await lines(11, "unrelated workflow comment"),
    ["records=1 limit=10000", "#11 open inactive-record", "active=0 decision=hold:no-receipt"], "a retirement saved before closure is a record");
  Object.assign(pulls[11], { body: "No receipt yet\n", state: "closed", merged: true, merge_commit_sha: "d".repeat(40) });
  assert.deepEqual(await lines(11, refreshJournal(11, "release/2026.11.11", next, oldHead, null, false), "closed"),
    ["records=1 limit=10000", "active=0 decision=hold:no-receipt"], "a merged pull request is never listed as open");
});

test("a repository name in another letter case finds the same receipts", async () => {
  const receipt = receiptAt("c".repeat(40), "2026.11.13", 32);
  const pulls = { 13: releasePr(13, "open", receipt.candidate.headSha, candidateBody(receipt)) };
  const { api, calls } = fixtureApi([{ number: 13, body: pulls[13].body, state: "open", pull_request: {} }], pulls, {});
  assert.deepEqual((await inventoryReleaseIntents("Example/PACKAGE", workflow, api)).rows.map(row => row.number), [13]);
  assert.equal(calls[0].path, "repos/Example/PACKAGE");
  await assert.rejects(inventoryReleaseIntents("example/missing", workflow, async () => null), /Repository example\/missing does not exist or the token cannot read it/);
});

test("the inventory formats one line per active receipt, the discovery total and the shared admission decision", async () => {
  const receipt = receiptAt("3".repeat(40), "2026.11.3", 17);
  const pulls = { 3: releasePr(3, "open", receipt.candidate.headSha, candidateBody(receipt)) };
  const { api } = fixtureApi([{ number: 3, body: pulls[3].body, state: "open", pull_request: {} }], pulls, {});
  const inventory = await inventoryReleaseIntents(repository, workflow, api);
  assert.deepEqual(formatIntentInventory(inventory), [
    "records=1 limit=10000",
    "#3 open 3333333333333333333333333333333333333333 v2026.11.03 description",
    "active=1 decision=leader",
  ]);
  assert.deepEqual(parseInventoryArguments(["OWNER/REPO"]), { repository: "OWNER/REPO", workflow });
  assert.deepEqual(parseInventoryArguments(["OWNER/REPO", ".github/workflows/daily.yml"]),
    { repository: "OWNER/REPO", workflow: ".github/workflows/daily.yml" });
  for (const argv of [[], ["OWNER"], ["OWNER/REPO", "main"], ["OWNER/REPO", "release.yml"],
    ["OWNER/REPO", workflow, "b.yml"], ["/REPO"], ["OWNER/REPO", ""]]) {
    assert.throws(() => parseInventoryArguments(argv), /usage: node scripts\/release-inventory\.ts OWNER\/REPO \[WORKFLOW\]/, argv.join(" "));
  }
  const guide = readFileSync(new URL("../docs/release-migration.md", import.meta.url), "utf8");
  assert.match(guide, /gh auth token --hostname github\.com\)" node scripts\/release-inventory\.ts OWNER\/REPO/, "the token must belong to the host the reader contacts");
});

test("the command-line inventory reports its lines and fails on refused admission, unreadable evidence and bad usage", async () => {
  const receipt = receiptAt("2".repeat(40), "2026.11.2", 16);
  const pulls = { 2: releasePr(2, "open", receipt.candidate.headSha, candidateBody(receipt)) };
  const { api } = fixtureApi([{ number: 2, body: pulls[2].body, state: "open", pull_request: {} }], pulls, {});
  const requested: string[] = [];
  /** Capture the lines of one run; a fresh collector per run keeps each assertion independent. */
  function collect(argv: readonly string[], inventory: (name: string, path: string) => Promise<IntentInventory>) {
    const out: string[] = [], err: string[] = [];
    return { out, err, code: runIntentInventory(argv, line => out.push(line), line => err.push(line), inventory) };
  }
  const run = collect([repository], (name, path) => { requested.push(name, path); return inventoryReleaseIntents(name, path, api); });
  assert.equal(await run.code, 0);
  assert.deepEqual(run.out, ["records=1 limit=10000", "#2 open 2222222222222222222222222222222222222222 v2026.11.02 description", "active=1 decision=leader"]);
  assert.deepEqual(run.err, []);
  assert.deepEqual(requested, [repository, workflow], "the documented defaults are passed through");

  const held: IntentInventory = { rows: [], inactive: [], records: 0, decision: { kind: "hold", reason: "no-receipt" } };
  const waiting = collect([repository], async () => held);
  assert.equal(await waiting.code, 0, "a hold without any receipt is a complete inventory");
  assert.deepEqual(waiting.out, ["records=0 limit=10000", "active=0 decision=hold:no-receipt"]);
  const refused = collect([repository], async () => ({ ...held, decision: { kind: "refuse", reason: "Multiple pending release intents; reconcile explicitly before admitting more work" } }));
  assert.equal(await refused.code, 1, "a refused admission fails the run without acting on it");
  assert.equal(refused.out.at(-1), "active=0 decision=refuse:Multiple pending release intents; reconcile explicitly before admitting more work");
  const unreadable = collect([repository], async () => { throw new Error("Release evidence exceeds the bounded pagination limit"); });
  assert.equal(await unreadable.code, 1);
  assert.deepEqual(unreadable.out, []);
  assert.deepEqual(unreadable.err, ["Error: Release evidence exceeds the bounded pagination limit"]);
  const invalid = collect(["bad"], async () => assert.fail("no request for invalid arguments"));
  assert.equal(await invalid.code, 2);
  assert.match(invalid.err.at(-1)!, /usage: node scripts\/release-inventory\.ts OWNER\/REPO \[WORKFLOW\]/);
});

test("the executable entry point refuses bad usage and an unreadable repository without a token", { skip: process.platform === "win32" }, () => {
  const script = new URL("../scripts/release-inventory.ts", import.meta.url).pathname;
  const usage = spawnSync(process.execPath, [script], { encoding: "utf8", env: { ...process.env, GH_TOKEN: "synthetic-token" } });
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /usage: node scripts\/release-inventory\.ts OWNER\/REPO/);
  // Without a token the shared authenticated transport refuses before any request leaves the process.
  const env = { ...process.env } as Record<string, string | undefined>;
  for (const key of ["GH_TOKEN", "GITHUB_TOKEN"]) delete env[key];
  const unauthenticated = spawnSync(process.execPath, [script, "OWNER/REPO"], { encoding: "utf8", env });
  assert.equal(unauthenticated.status, 1);
  assert.match(unauthenticated.stderr, /Missing workflow input: GH_TOKEN/);
});
