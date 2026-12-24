/** State-machine fixtures for durable intent, late CI and hostile continuation inputs. */
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "../subprocess.ts";
import { createHash } from "node:crypto";
import { cargoPackageVersion, decideReleaseContinuation, decideUnpublishedRetirement, ownsContinuationPr, publicationSettleMs, releaseConfigDigest, releaseDigest, releaseTagSpellings, sameReleaseTagCoordinate, validateReleaseCandidate,
  verifyReleaseHandoff, type ReleaseCandidate, type ContinuationEvidence, type RetirementEvidence } from "../release-continuation.ts";

import { assertPublicationWorkflow, resumeMergedRelease } from "../scripts/resume-merged-release.ts";
import type { ReleaseApi } from "../scripts/release-continuation.ts";
import { releaseCallerFixture } from "./canonical-tags-fixture.ts";
import { candidateFixture, evidenceFixture } from "./release-continuation-fixture.ts";

test("UTC rollover receipts accept a real heading day and preserve legacy manifests", () => {
  const prior = candidateFixture();
  validateReleaseCandidate(prior);
  validateReleaseCandidate({ ...prior, headingDay: "2026-12-15" });
  for (const headingDay of ["", "2026-02-29", "2026-12-15T23:28:00Z", 20261215, null]) {
    assert.throws(() => validateReleaseCandidate(Object.assign({}, prior, { headingDay }) as ReleaseCandidate), /Malformed release candidate/);
  }
});

test("release tag equivalence covers independent month, day and numeric suffix padding", () => {
  for (const suffixes of [[""], ["-2", "-02"], ["-0", "-00"], ["-12"]]) {
    const expected = new Set(["", "v"].flatMap(prefix => ["1", "01"].flatMap(month => ["6", "06"].flatMap(day =>
      suffixes.map(suffix => `${prefix}2026.${month}.${day}${suffix}`)))));
    for (const tag of expected) assert.deepEqual(new Set(releaseTagSpellings(tag)), expected);
  }
  assert.deepEqual(releaseTagSpellings("nightly"), []);
});

test("observed suffix coordinates match arbitrary padding without losing numeric precision", () => {
  assert.equal(sameReleaseTagCoordinate("2026.11.6-2", "v2026.11.06-00002"), true);
  assert.equal(sameReleaseTagCoordinate("v2026.11.06-00002", "2026.11.6-2"), true);
  assert.equal(sameReleaseTagCoordinate("2026.11.6-9007199254740993", "v2026.11.06-9007199254740992"), false);
  assert.equal(sameReleaseTagCoordinate("2026.11.6", "v2026.11.06-0"), false);
  assert.equal(sameReleaseTagCoordinate("nightly", "nightly"), false);
});

test("Cargo version discovery stays inside the package table and accepts indentation", () => {
  assert.equal(cargoPackageVersion('[package]\n  version = "2026.11.6"\n[dependencies]\nversion="9"'), "2026.11.6");
  assert.equal(cargoPackageVersion('[package]\nname="x"\n[dependencies]\nversion="9"'), "");
  assert.equal(cargoPackageVersion('[dependencies]\nversion="9"'), "");
});

test("operator retirement unblocks non-green merged intent without granting publication or losing evidence", () => {
  for (const state of ["SKIPPED", "NEUTRAL", "FAILURE"]) {
    const c = candidateFixture(), e = evidenceFixture(); e.requiredChecks = [state];
    assert.throws(() => decideReleaseContinuation(c, e), /protection proof/);
    e.retireUnpublished = true; assert.equal(decideReleaseContinuation(c, e), "retire");
    for (const change of [(value: ContinuationEvidence) => { value.attempted = true; }, (value: ContinuationEvidence) => { value.registry = "verified"; },
      (value: ContinuationEvidence) => { value.tagSha = value.pr.mergedSha; }, (value: ContinuationEvidence) => { value.releaseSha = value.pr.mergedSha; }]) {
      const blocked = structuredClone(e); change(blocked); assert.throws(() => decideReleaseContinuation(c, blocked), /retirement refused/);
    }
  }
  for (const control of [{ "retire-unpublished": true }, { "reconcile-only": true }, { "publication-commit": "a".repeat(40) }]) {
    assert.equal(releaseConfigDigest(control), releaseConfigDigest({}));
  }
  assert.notEqual(releaseConfigDigest({ "node-version": "26" }), releaseConfigDigest({}));
});

test("operator retirement admits only unpublished owned intent even when open, manually closed or expired", () => {
  for (const state of ["open", "closed"]) {
    const c = candidateFixture(), e = evidenceFixture(); e.pr.merged = false; e.pr.state = state; e.mainSha = c.baseSha;
    e.artifactAvailable = false; e.run.conclusion = "";
    assert.throws(() => decideReleaseContinuation(c, e), /preparation artifact/);
    e.retireUnpublished = true;
    assert.equal(decideReleaseContinuation(c, e), "retire");
    e.attempted = true; assert.throws(() => decideReleaseContinuation(c, e), /retirement refused/); e.attempted = false;
    e.pr.headRepository = "foreign/package"; assert.throws(() => decideReleaseContinuation(c, e), /identity changed/);
  }
});

test("only explicit operator retirement can clear an attempted version absent after settlement", () => {
  const c = candidateFixture(), e = evidenceFixture();
  const lastAttemptAt = Date.parse("2026-11-06T04:00:00Z");
  const boundary = lastAttemptAt + publicationSettleMs;
  e.attempted = true;
  e.retirementTiming = { lastAttemptAt, registryCheckedAt: boundary + 1 };
  assert.throws(() => decideReleaseContinuation(c, e), /Publication outcome is ambiguous/);
  assert.match(JSON.stringify(decideUnpublishedRetirement(c, e)), /explicitly set retire-unpublished=true/);
  e.retireUnpublished = true;
  assert.equal(decideReleaseContinuation(c, e), "retire");
  for (const registryCheckedAt of [lastAttemptAt - 1, boundary]) {
    assert.throws(() => decideReleaseContinuation(c, { ...e, retirementTiming: { lastAttemptAt, registryCheckedAt } }), /Wait until more than 10 minutes/);
  }
  assert.throws(() => decideReleaseContinuation(c, { ...e, registry: "verified" }), /version exists on npm\. Verify provenance/);
  assert.throws(() => decideReleaseContinuation(c, { ...e, registry: "unverified" }), /registry evidence is unavailable\. Retry/);
});

test("the unpublished retirement table shares refusals across active and already-retired receipts", () => {
  const c = candidateFixture(), e = evidenceFixture();
  const base = { ...e, pr: { ...e.pr, state: "open", merged: false }, retireUnpublished: true };
  for (const receiptState of ["active", "retired"] as const) {
    const evidence = { ...base, receiptState };
    for (const blocked of [
      { registry: "present" as const }, { tagSha: c.headSha }, { releaseSha: c.headSha },
      { attempted: true }, { pr: { ...base.pr, head: "9".repeat(40) } },
      { attempted: true, retirementTiming: { lastAttemptAt: 1, registryCheckedAt: publicationSettleMs } },
    ]) assert.equal(decideUnpublishedRetirement(c, { ...evidence, ...blocked }).kind, "refuse");
    assert.deepEqual(decideUnpublishedRetirement(c, evidence), { kind: receiptState === "active" ? "retire" : "resume-close" });
  }
  assert.deepEqual(decideUnpublishedRetirement(c, { ...base, pr: e.pr, receiptState: "retired" }), { kind: "no-op" });
});

const tagRefusal = /Git tag exists/;
const releaseRefusal = /GitHub Release exists/;

for (const workflowChanged of [false, true]) {
  const workflowLabel = workflowChanged ? "workflow changed" : "workflow unchanged";
  const c = candidateFixture(), e = evidenceFixture();
  const sha = e.pr.mergedSha!;
  const orphan = { ...e, tagSha: sha, orphanTag: { sha, settled: true, unreferenced: true } };
  const expectedOrphan = { kind: "retire", removeTag: { tag: c.tag, sha } };
  type MatrixEvidence = Partial<ContinuationEvidence & Pick<RetirementEvidence, "orphanTag">>;
  const rows: readonly [string, MatrixEvidence, "retire" | "remove" | RegExp, "resume" | "recover" | RegExp][] = [
    ["tag absent", {}, "retire", "resume"],
    ["own orphan tag at merge", { tagSha: sha, orphanTag: orphan.orphanTag }, "remove", "resume"],
    ["tag at another commit", { tagSha: c.headSha }, tagRefusal, /Live publication identity disagrees/],
    ["tag with Release", { tagSha: sha, releaseSha: sha, orphanTag: orphan.orphanTag }, releaseRefusal, /Release exists without matching npm publication/],
    ["tag with npm version", { tagSha: sha, registry: "verified", orphanTag: orphan.orphanTag }, tagRefusal, "recover"],
    ["annotated tag at the merge", { tagSha: sha }, tagRefusal, "resume"],
  ];
  for (const [label, patch, retirement, reconciliation] of rows) {
    test(`#400 ${label}, ${workflowLabel}`, async () => {
      const current = { ...e, mainSha: "0".repeat(40), triggerSha: "0".repeat(40), mergeIsAncestorOfMain: true, ...patch };
      const reconcile = async () => {
        const action = decideReleaseContinuation(c, current);
        if (action === "resume") await assertPublicationWorkflow(c.repository, c.workflow, sha, current.mainSha,
          async path => ({ sha: workflowChanged && path.endsWith(current.mainSha) ? c.headSha : c.tree }));
        return action;
      };
      if (reconciliation instanceof RegExp) await assert.rejects(reconcile(), reconciliation);
      else if (reconciliation === "resume" && workflowChanged) await assert.rejects(reconcile(), /Release workflow changed since the merge/);
      else assert.equal(await reconcile(), reconciliation);
      const decision = decideUnpublishedRetirement(c, { ...current, retireUnpublished: true });
      if (retirement instanceof RegExp) {
        assert.equal(decision.kind, "refuse");
        if (decision.kind === "refuse") assert.match(decision.reason, retirement);
      } else assert.deepEqual(decision, retirement === "remove" ? expectedOrphan : { kind: "retire" });
      // Keep every unchanged guard paired with the narrow exception on the same workflow.
      assert.deepEqual(decideUnpublishedRetirement(c, { ...orphan, retireUnpublished: true }), expectedOrphan);
    });
  }
}

test("#400 2026-12-07 deadlock: changed workflow refuses reconcile while retirement removes the orphan tag", async () => {
  const c = { ...candidateFixture(), repository: "unbraind/pm-ops", packageName: "pm-ops", version: "2026.12.7", tag: "v2026.12.07" };
  const sha = "f873bfffe1bea423a8ede380fc143b74e8cc3bc4";
  const e = evidenceFixture();
  Object.assign(e, { repository: c.repository, version: c.version, tagSha: sha, mainSha: "0".repeat(40), triggerSha: "0".repeat(40), mergeIsAncestorOfMain: true });
  Object.assign(e.run, { repository: c.repository });
  Object.assign(e.pr, { number: 393, repository: c.repository, headRepository: c.repository, branch: "release/2026.12.07", mergedSha: sha });
  assert.equal(decideReleaseContinuation(c, e), "resume");
  await assert.rejects(assertPublicationWorkflow(c.repository, c.workflow, sha, e.mainSha,
    async path => ({ sha: path.includes("/daily-release.yml?") && path.endsWith(e.mainSha) ? c.headSha : c.tree })),
  /Release workflow changed since the merge/);
  const retirement = { ...e, retireUnpublished: true };
  assert.deepEqual(decideUnpublishedRetirement(c, retirement),
    { kind: "refuse", reason: "Operator retirement refused because a Git tag exists. Reconcile publication for the existing tag." });
  assert.deepEqual(decideUnpublishedRetirement(c, { ...retirement, orphanTag: { sha, settled: true, unreferenced: true } }),
    { kind: "retire", removeTag: { tag: c.tag, sha } });
});

test("#404 a manual restore aborts its pending removal only after a confirmed delete", () => {
  const c = candidateFixture(), e = evidenceFixture(), sha = e.pr.mergedSha!;
  const orphanTag = { sha, settled: true, unreferenced: true };
  const restored = { ...e, retireUnpublished: true, tagSha: sha, orphanTag, pendingTagRemoval: sha, confirmedTagAbsence: sha };
  // (a) confirmed absence recorded, then the tag is back at the journaled SHA.
  assert.deepEqual(decideUnpublishedRetirement(c, restored), { kind: "abort-removal" });
  for (const change of [
    // (d) a confirmed restore with publication evidence never aborts.
    { releaseSha: sha }, { registry: "present" as const },
    // An unreadable fork inventory still refuses before the abort.
    { orphanTag: { ...orphanTag, unreadablePr: 55 } },
    // The plan or its confirmation must name this exact merge.
    { pendingTagRemoval: c.headSha }, { confirmedTagAbsence: c.headSha },
    // The dispatch settle window still applies to the restored merge.
    { orphanTag: { ...orphanTag, settled: false } },
  ]) assert.notEqual(decideUnpublishedRetirement(c, { ...restored, ...change }).kind, "abort-removal");
  // (b) a delete whose outcome was never confirmed leaves a present tag ambiguous: no abort, the ordinary retry path.
  assert.deepEqual(decideUnpublishedRetirement(c, { ...restored, confirmedTagAbsence: undefined }),
    { kind: "retire", removeTag: { tag: c.tag, sha } });
  assert.deepEqual(decideUnpublishedRetirement(c, { ...restored, pendingTagRemoval: undefined, confirmedTagAbsence: undefined }),
    { kind: "retire", removeTag: { tag: c.tag, sha } });
  // (c) a confirmed absence with the tag back at a different SHA refuses as today.
  for (const foreign of [c.headSha, "3".repeat(40)]) {
    const decision = decideUnpublishedRetirement(c, { ...restored, tagSha: foreign, orphanTag: undefined });
    assert.equal(decision.kind, "refuse");
    if (decision.kind === "refuse") assert.match(decision.reason, /Git tag exists/);
  }
});

test("#400 orphan retirement still requires a settled attempt, unused tag and active exact merge", () => {
  const c = candidateFixture(), e = evidenceFixture(), sha = e.pr.mergedSha!;
  const orphanTag = { sha, settled: true, unreferenced: true };
  const evidence = { ...e, retireUnpublished: true, tagSha: sha, orphanTag };
  for (const patch of [
    { attempted: true },
    { attempted: true, retirementTiming: { lastAttemptAt: 1, registryCheckedAt: 1 + publicationSettleMs } },
    { orphanTag: { ...orphanTag, settled: false } },
    { orphanTag: { ...orphanTag, unreferenced: false } },
    { pr: { ...e.pr, merged: false } },
    { pr: { ...e.pr, mergedSha: c.headSha } },
    { registry: "unverified" as const },
  ]) assert.equal(decideUnpublishedRetirement(c, { ...evidence, ...patch }).kind, "refuse");
  assert.deepEqual(decideUnpublishedRetirement(c, { ...evidence, attempted: true,
    retirementTiming: { lastAttemptAt: 1, registryCheckedAt: 2 + publicationSettleMs } }),
  { kind: "retire", removeTag: { tag: c.tag, sha } });
});

test("#400 retirement table refuses unreadable fork pins and recovers only the planned, still-unpublished merge", () => {
  const c = candidateFixture(), e = evidenceFixture(), sha = e.pr.mergedSha!;
  const plan = { ...e, tagSha: null, retireUnpublished: true, orphanTag: { sha, settled: true, unreferenced: false }, pendingTagRemoval: sha };
  const unreadable = decideUnpublishedRetirement(c, { ...plan, tagSha: sha, orphanTag: { ...plan.orphanTag, unreadablePr: 55 } });
  assert.equal(unreadable.kind, "refuse");
  assert.match(JSON.stringify(unreadable), /open PR #55 is unreadable/);
  assert.deepEqual(decideUnpublishedRetirement(c, plan), { kind: "retire", recoveredTag: { tag: c.tag, sha } });
  for (const change of [{ pendingTagRemoval: c.headSha }, { registry: "present" as const },
    { orphanTag: { ...plan.orphanTag, settled: false } }, { releaseSha: sha }]) {
    assert.equal(decideUnpublishedRetirement(c, { ...plan, ...change }).kind, "refuse");
  }
});

const readBackCommit = "1".repeat(40);
const readBackTag = "v2026.12.07";
const readBackRef = `refs/tags/${readBackTag}`;
const matching = { ref: readBackRef, object: { type: "commit", sha: readBackCommit } };
const different = { ...matching, object: { type: "commit", sha: "2".repeat(40) } };

/** A FIFO GitHub ref read sequence that starts with an absent tag and one successful POST. */
function readBackFixture(readBack: readonly (typeof matching | null)[]) {
  const reads = [null, ...readBack];
  const waits: number[] = [];
  let creates = 0, dispatches = 0;
  const api: ReleaseApi = async (path, method, body) => {
    if (path.includes("/contents/")) return {
      sha: readBackCommit, encoding: "base64", content: Buffer.from(releaseCallerFixture().caller).toString("base64"),
    };
    if (path.includes("/runs?")) return { total_count: 0, workflow_runs: [] };
    if (path.endsWith("/git/ref/tags/" + readBackTag)) {
      assert.ok(reads.length, "read-back must stay bounded");
      return reads.shift();
    }
    assert.equal(method, "POST");
    if (path.endsWith("/git/refs")) {
      assert.deepEqual(body, { ref: readBackRef, sha: readBackCommit });
      creates++;
    } else {
      assert.ok(path.endsWith("/dispatches"));
      assert.deepEqual(body, { ref: readBackRef, inputs: { "publication-commit": readBackCommit } });
      dispatches++;
    }
    return {};
  };
  return {
    waits, reads, effects: () => ({ creates, dispatches }),
    run: () => resumeMergedRelease("unbraind/pm-ops", ".github/workflows/release.yml", readBackCommit, "3".repeat(40),
      readBackTag, api, async ms => { waits.push(ms); }),
  };
}

for (const [label, reads, waits, error] of [
  ["immediate match", [matching], [], null],
  ["404 then match", [null, matching], [1_000], null],
  ["persistent 404", [null, null, null, null, null], [1_000, 2_000, 4_000, 8_000], /tag not yet readable/],
  ["present but different", [different], [], /ref disagrees with the protected merge/],
] as const) {
  test(`#400 tag read-back: ${label}`, async () => {
    const f = readBackFixture(reads);
    if (error) await assert.rejects(f.run(), error);
    else assert.match(await f.run(), /Requested exact-commit publication/);
    assert.deepEqual(f.effects(), { creates: 1, dispatches: error ? 0 : 1 });
    assert.deepEqual(f.waits, waits);
    assert.deepEqual(f.reads, []);
    if (waits.length === 0) {
      // The response must have the same meaning after the ref was temporarily invisible.
      const delayed = readBackFixture([null, ...reads]);
      if (error) await assert.rejects(delayed.run(), error);
      else assert.match(await delayed.run(), /Requested exact-commit publication/);
      assert.deepEqual(delayed.waits, [1_000]);
      assert.deepEqual(delayed.reads, []);
      assert.deepEqual(delayed.effects(), f.effects());
    }
  });
}

test("CI pending beyond 30 minutes releases preparation; suppressed bot push is recovered by a later hourly pass exactly once", () => {
  const c = candidateFixture(), e = evidenceFixture();
  let publications = 0;
  e.pr.merged = false;
  e.pr.state = "open";
  e.mainSha = c.baseSha;
  e.requiredChecks = ["PENDING"];
  // No elapsed-time deadline or push notification is an input to the real decision path.
  for (const elapsed of [0, 1801, 7200]) {
    assert.equal(decideReleaseContinuation(c, e), "pending", String(elapsed));
    assert.equal(publications, 0);
  }
  e.pr.merged = true; e.pr.state = "closed"; e.requiredChecks = ["SUCCESS"]; e.mainSha = e.pr.mergedSha!;
  assert.equal(decideReleaseContinuation(c, e), "publish");
  publications++;
  e.attempted = true; e.registry = "verified";
  assert.equal(decideReleaseContinuation(c, e), "recover", "crash after npm success must not publish again");
  e.tagSha = e.pr.mergedSha; e.releaseSha = e.pr.mergedSha;
  for (let duplicate = 0; duplicate < 3; duplicate++) assert.equal(decideReleaseContinuation(c, e), "complete");
  assert.equal(publications, 1);
});

test("a pending PR whose base advanced requests one daily refresh instead of waiting behind forever", () => {
  const c = candidateFixture(), e = evidenceFixture(); e.pr.merged = false;
  assert.equal(decideReleaseContinuation(c, e), "refresh");
});

for (const [name, change] of [
  ["fork PR", (e: ContinuationEvidence) => { e.pr.headRepository = "foreign/package"; }],
  ["foreign branch", (e: ContinuationEvidence) => { e.pr.branch = "feature/release"; }],
  ["changed head", (e: ContinuationEvidence) => { e.pr.head = "9".repeat(40); }],
] as const) test(`${name} is refused by the publication decision`, () => {
  const e = evidenceFixture(); change(e);
  assert.throws(() => decideReleaseContinuation(candidateFixture(), e));
});

test("stale artifact is refused by the measured publication handoff", () => {
  const c = candidateFixture(), bytes = Buffer.from("prepared bytes"), notes = Buffer.from("prepared notes");
  c.packageSha256 = releaseDigest(bytes); c.notesSha256 = releaseDigest(notes);
  c.packageIntegrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  verifyReleaseHandoff(c, JSON.stringify(c), notes, bytes);
  assert.throws(() => verifyReleaseHandoff(c, JSON.stringify(c), notes, Buffer.from("changed ignored shipped bytes")), /Stale package artifact/);
});

test("every handoff binding rejects independent tampering across generated bytes and publication modes", () => {
  for (let seed = 0; seed < 32; seed++) for (const npmPublish of [false, true]) {
    const bytes = Buffer.alloc(seed * 17, seed), notes = Buffer.from(`notes-${seed}`);
    const c = { ...candidateFixture(), npmPublish, packageSha256: releaseDigest(bytes), notesSha256: releaseDigest(notes),
      packageIntegrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` };
    verifyReleaseHandoff(c, JSON.stringify(c), notes, bytes);
    assert.throws(() => verifyReleaseHandoff(c, "{}", notes, bytes), /Stale candidate artifact/);
    assert.throws(() => verifyReleaseHandoff(c, JSON.stringify(c), Buffer.concat([notes, Buffer.from("tamper")]), bytes), /Stale release notes/);
    assert.throws(() => verifyReleaseHandoff(c, JSON.stringify(c), notes, Buffer.concat([bytes, Buffer.from("tamper")])), /Stale package artifact/);
    const wrong = { ...c, packageIntegrity: `sha512-${Buffer.alloc(64).toString("base64")}` };
    assert.throws(() => verifyReleaseHandoff(wrong, JSON.stringify(wrong), notes, bytes), /Stale package integrity/);
    const malformed = { ...c, schema: 2 as 1 };
    assert.throws(() => verifyReleaseHandoff(malformed, JSON.stringify(malformed), notes, bytes), /Malformed release candidate/);
  }
});

test("continuation revalidates repository, default branch, workflow, config, ownership and prepared source", () => {
  const changes: ((e: ContinuationEvidence) => void)[] = [
    e => { e.repository = "other/package"; }, e => { e.defaultBranch = "develop"; }, e => { e.workflow = ".github/workflows/other.yml"; },
    e => { e.pr.author = "human"; }, e => { e.pr.repository = "other/package"; }, e => { e.pr.base = "other"; },
    e => { e.pr.state = "open"; }, e => { e.pr.mergedSha = null; },
  ];
  for (const change of changes) { const e = evidenceFixture(); change(e); assert.throws(() => decideReleaseContinuation(candidateFixture(), e)); }
  assert.equal(ownsContinuationPr(evidenceFixture().pr, "example/package", "main"), true);
});

test("only the successful trusted main preparation run and an unexpired artifact are eligible", () => {
  const fields = ["repository", "branch", "sha", "workflow", "event", "conclusion"] as const;
  for (const field of fields) {
    const e = evidenceFixture(); e.run[field] = "untrusted";
    assert.throws(() => decideReleaseContinuation(candidateFixture(), e), /Untrusted/);
  }
  for (const change of [(e: ContinuationEvidence) => { e.run.attempt = 2; }, (e: ContinuationEvidence) => { e.artifactAvailable = false; }]) {
    const e = evidenceFixture(); change(e); assert.throws(() => decideReleaseContinuation(candidateFixture(), e), /Untrusted/);
  }
  const e = evidenceFixture(); e.run.event = "workflow_dispatch"; assert.equal(decideReleaseContinuation(candidateFixture(), e), "publish");
});

test("missing, failed, skipped and unreadable protection proof refuses publication", () => {
  for (const checks of [[], ["PENDING"], ["FAILURE"], ["SKIPPED"], ["NEUTRAL"], ["CANCELLED"]]) {
    const e = evidenceFixture(); e.requiredChecks = checks;
    assert.throws(() => decideReleaseContinuation(candidateFixture(), e), /protection proof/);
  }
  const e = evidenceFixture(); e.reviewDecision = "CHANGES_REQUESTED";
  assert.throws(() => decideReleaseContinuation(candidateFixture(), e), /protection proof/);
  e.reviewDecision = ""; assert.equal(decideReleaseContinuation(candidateFixture(), e), "publish", "merged protected PR may have no required reviews");
});

test("crash boundaries, delayed registry visibility, daily cap and mismatched remote identities converge or refuse", () => {
  const c = candidateFixture(), e = evidenceFixture();
  e.attempted = true;
  assert.throws(() => decideReleaseContinuation(c, e), /ambiguous/);
  e.registry = "unverified";
  assert.throws(() => decideReleaseContinuation(c, e), /identity disagrees/);
  e.registry = "verified"; e.publishedToday = true;
  assert.equal(decideReleaseContinuation(c, e), "recover");
  c.npmPublish = false;
  assert.throws(() => decideReleaseContinuation(c, e), /Daily/, "a tag alone is not a completed GitHub-only publication");
  c.npmPublish = true;
  e.tagSha = "0".repeat(40); assert.throws(() => decideReleaseContinuation(c, e), /identity disagrees/);
  e.tagSha = null; e.releaseSha = e.pr.mergedSha; assert.throws(() => decideReleaseContinuation(c, e), /identity disagrees/);
  e.tagSha = e.pr.mergedSha; e.releaseSha = "0".repeat(40); assert.throws(() => decideReleaseContinuation(c, e), /identity disagrees/);
  e.releaseSha = e.pr.mergedSha; e.mainSha = "0".repeat(40);
  assert.equal(decideReleaseContinuation(c, e), "complete", "already verified publication reconciles after main advances");
  e.registry = "absent"; e.attempted = false;
  assert.throws(() => decideReleaseContinuation(c, e), /Daily/);
});

test("candidate validation refuses malformed persisted intent before effects and preserves valid numeric suffixes", () => {
  const changes: Partial<ReleaseCandidate>[] = [
    { schema: 2 as 1 }, { repository: "../package" }, { defaultBranch: "other" }, { headSha: "wrong" }, { version: "latest" }, { tag: "v2026.11.07" },
    { packageName: "../" }, { packageSha256: "wrong" }, { notesSha256: "wrong" }, { configDigest: "wrong" }, { packageIntegrity: "sha256-wrong" },
    { runId: 0 }, { runId: 1.5 }, { runAttempt: 0 }, { runAttempt: 1.5 }, { workflow: "../other.yml" },
    { npmPublish: "yes" as unknown as boolean }, { cliVersion: 1 as unknown as string }, { cliVersion: "latest" }, { opsVersion: "latest" }, { toolsSha: "wrong" },
  ];
  for (const change of changes) assert.throws(() => validateReleaseCandidate({ ...candidateFixture(), ...change }), /Malformed/);
  assert.throws(() => validateReleaseCandidate({ ...candidateFixture(), unexpected: "output\ninjection" } as ReleaseCandidate), /Malformed/);
  validateReleaseCandidate({ ...candidateFixture(), version: "2026.11.6-2", tag: "v2026.11.06-2", packageName: "@fixture/package", npmPublish: false, cliVersion: "" });
  const c = candidateFixture(); c.packageSha256 = "0".repeat(64);
  assert.notEqual(releaseDigest("changed ignored shipped bytes"), c.packageSha256);
  assert.equal(releaseConfigDigest({ b: 2, a: 1, "reconcile-only": true }), releaseConfigDigest({ a: 1, b: 2, "reconcile-only": false }));
  assert.notEqual(releaseConfigDigest({ a: 2 }), releaseConfigDigest({ a: 1 }));
});


test("advanced main admits only the merge trigger for new npm publication and permits attested repair", () => {
  const c = candidateFixture(), e = evidenceFixture();
  e.mainSha = "9".repeat(40);
  assert.throws(() => decideReleaseContinuation(c, e), /Cannot prove.*ancestry/);
  e.mergeIsAncestorOfMain = true;
  assert.equal(decideReleaseContinuation(c, e), "publish");
  e.triggerSha = e.mainSha;
  assert.equal(decideReleaseContinuation(c, e), "resume");
  assert.equal(decideReleaseContinuation({ ...c, npmPublish: false }, e), "publish");
  e.registry = "verified"; assert.equal(decideReleaseContinuation(c, e), "recover");
  e.registry = "absent"; e.tagSha = e.pr.mergedSha;
  assert.equal(decideReleaseContinuation(c, e), "resume");
  e.releaseSha = e.tagSha;
  assert.throws(() => decideReleaseContinuation(c, e), /operator reconciliation/);
  e.releaseSha = null; e.tagSha = null; e.attempted = true;
  assert.throws(() => decideReleaseContinuation(c, e), /ambiguous/);
});

test("behind-base squash merges retire only untouched unpublished receipts, including when main is the merge", () => {
  for (const change of [(e: ContinuationEvidence) => { e.mergedTree = "9".repeat(40); }, (e: ContinuationEvidence) => { e.mergedParents = []; },
    (e: ContinuationEvidence) => { e.mergedParents = ["9".repeat(40)]; }, (e: ContinuationEvidence) => { e.version = "2026.11.7"; }]) {
    const e = evidenceFixture(); change(e);
    assert.equal(decideReleaseContinuation(candidateFixture(), e), "stranded");
    for (const evidence of [{ attempted: true }, { registry: "verified" as const }, { tagSha: e.pr.mergedSha }, { releaseSha: e.pr.mergedSha }]) {
      assert.throws(() => decideReleaseContinuation(candidateFixture(), { ...e, ...evidence }), /operator reconciliation|identity disagrees/);
    }
  }
  for (const npmLifecycle of [true, false, "unknown"] as const) validateReleaseCandidate({ ...candidateFixture(), npmLifecycle });
  assert.throws(() => validateReleaseCandidate({ ...candidateFixture(), npmLifecycle: "disabled" } as unknown as ReleaseCandidate), /Malformed/);
  for (const npmLifecycleConfigured of [true, false, "unknown"] as const) {
    validateReleaseCandidate({ ...candidateFixture(), npmLifecycle: false, npmLifecycleConfigured });
  }
  const prepared = { ...candidateFixture(), npmLifecycle: false, npmLifecycleConfigured: true };
  const evidence = "a".repeat(64);
  validateReleaseCandidate({ ...prepared, npmLifecycleEvidence: evidence });
  assert.throws(() => validateReleaseCandidate({ ...prepared, npmLifecycleEvidence: "not a digest" }), /Malformed/);
  assert.throws(() => validateReleaseCandidate({ ...prepared, npmLifecycleConfigured: undefined, npmLifecycleEvidence: evidence }), /Malformed/);
  assert.throws(() => validateReleaseCandidate({ ...candidateFixture(), npmLifecycleConfigured: false } as ReleaseCandidate), /Malformed/);
  assert.throws(() => validateReleaseCandidate({ ...candidateFixture(), npmLifecycle: false, npmLifecycleConfigured: "disabled" } as unknown as ReleaseCandidate), /Malformed/);
  const legacy = candidateFixture(); delete legacy.toolsSha; validateReleaseCandidate(legacy);
});


test("schema-one caller digests preserve English receipts and agree across process locales", () => {
  const inputs = { "npm-publish": true, "node-version": "22", "npm-project-dir": ".", "release-files": "package.json", postgres: false, "post-release-script": "" };
  const legacy = releaseDigest(JSON.stringify(Object.entries(inputs).sort(([a], [b]) => a.localeCompare(b, "en"))));
  assert.equal(releaseConfigDigest(inputs), legacy);
  assert.equal(releaseConfigDigest({ ...inputs, "npm-script-shell": "" }), legacy);
  assert.notEqual(releaseConfigDigest({ ...inputs, "npm-script-shell": "/bin/bash" }), legacy);
  for (const locale of ["en_US.UTF-8", "th_TH.UTF-8", "sv_SE.UTF-8"]) {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", 'import{releaseConfigDigest}from"./release-continuation.ts";process.stdout.write(releaseConfigDigest(JSON.parse(process.argv[1])));', JSON.stringify(inputs)], {
      cwd: new URL("..", import.meta.url), encoding: "utf8", env: { PATH: process.env.PATH, LANG: locale, LC_ALL: locale },
    });
    assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout, legacy, locale);
  }
});

test("caller configuration changes retire open and merged unpublished intent but never publication evidence", () => {
  for (const merged of [false, true]) {
    const c = candidateFixture(), e = evidenceFixture(); e.configDigest = "9".repeat(64); e.pr.merged = merged;
    e.pr.state = merged ? "closed" : "open";
    assert.equal(decideReleaseContinuation(c, e), "stranded");
    for (const evidence of [{ attempted: true }, { registry: "verified" as const }, { registry: "unverified" as const }, { tagSha: e.pr.mergedSha }, { releaseSha: e.pr.mergedSha }]) {
      assert.throws(() => decideReleaseContinuation(c, { ...e, ...evidence }), /configuration changed.*operator reconciliation/);
    }
  }
});


test("only a proven pre-existing occupied coordinate can retire without publication", () => {
  const c = candidateFixture(), e = evidenceFixture();
  e.registry = "unverified"; e.registryPredatesPreparation = true;
  for (const attempted of [false, true]) {
    e.attempted = attempted;
    assert.equal(decideReleaseContinuation(c, e), "occupied");
  }
  for (const change of [
    { registryPredatesPreparation: false }, { tagSha: e.pr.mergedSha }, { releaseSha: e.pr.mergedSha },
    { mergedTree: "9".repeat(40) }, { version: "2026.11.5" }, { requiredChecks: ["FAILURE"] },
    { configDigest: "0".repeat(64) }, { artifactAvailable: false },
  ]) assert.throws(() => decideReleaseContinuation(c, { ...e, ...change }));
  assert.throws(() => decideReleaseContinuation({ ...c, npmPublish: false }, e), /identity disagrees/);
});

test("occupied retirement after a base change requires a single parent, the same version and no attempt", () => {
  const c = candidateFixture(), e = evidenceFixture();
  Object.assign(e, { registry: "unverified", registryPredatesPreparation: true, mergedParents: ["8".repeat(40)], mergedTree: "9".repeat(40) });
  assert.equal(decideReleaseContinuation(c, e), "occupied");
  for (const change of [
    { attempted: true }, { mergedParents: [] }, { mergedParents: [c.baseSha, ...e.mergedParents] },
    { mergedParents: [c.baseSha] }, { mergedParents: [""] }, { mergedTree: "" },
    { version: "2026.11.5" }, { registryPredatesPreparation: false },
    { tagSha: e.pr.mergedSha }, { releaseSha: e.pr.mergedSha }, { requiredChecks: ["FAILURE"] },
  ]) assert.throws(() => decideReleaseContinuation(c, { ...e, ...change }));
});
