/** Trusted workflow adapter. An empty probe uses only Node built-ins and performs no installation. */
import { setTimeout as delay } from "node:timers/promises";
import { execFileSync, spawnSync } from "../subprocess.ts";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertReleaseHookHeadingDate, releaseCommitDay, resolveChangelogHooks } from "../release-changelog-options.ts";
import { assertProjectNpmScriptShell, parseNpmLifecycle, projectNpmLifecyclePolicy, verifiedNpmLifecyclePolicy } from "./project-npm-lifecycle.ts";
import { restartPreparation } from "./release-prepare-restart.ts";
import { assertPublicationWorkflow, readCreatedTag, resumeMergedRelease } from "./resume-merged-release.ts";
import { ensureReleaseRuntime, installReleaseTools, workflowToolsRoot } from "./release-runtime.ts";
import { originalPublicationSigner, publicationTagRef, publicationIdentity, verifyRegistryProvenance, type ProvenanceIdentity, type verifySigstoreBundle } from "../release-provenance.ts";
import { pathToFileURL } from "node:url";
import {
  cargoPackageVersion, decideReleaseContinuation, decideUnpublishedRetirement, ownsContinuationPr, releaseConfigDigest, releaseDigest, releaseTagSpellings, sameReleaseTagCoordinate,
  validateReleaseCandidate, verifyReleaseHandoff,
  type ContinuationEvidence, type ContinuationPr, type ReleaseCandidate, type RetirementDecision, type RetirementEvidence, publicationSettleMs,
} from "../release-continuation.ts";

/** Durable release receipt; its candidate must match the original trusted run artifact. */
export interface CandidateReceipt { candidate: ReleaseCandidate; artifactId: number }

/** REST PR fields used to obtain authoritative ownership before every write. */
interface RestPr {
  number: number; body: string | null; state: string; merged: boolean; merge_commit_sha: string | null;
  auto_merge?: { merge_method?: string } | null;
  merged_at?: string | null;
  user: { login: string } | null; head: { ref: string; sha: string; repo: { full_name: string } | null };
  base: { ref: string; repo: { full_name: string } };
}

/** Injectable HTTP boundary for deterministic workflow fixtures, including unreadable responses. */
export type ReleaseApi = (path: string, method?: string, body?: unknown) => Promise<unknown>;

const marker = "<!-- pm-ops-candidate-v1\n";
const refreshMarker = "<!-- pm-ops-refresh-v1\n";
const retiredMarker = "<!-- pm-ops-retired-candidate-v1\n";
const retiredMergeMarker = "\n<!-- pm-ops-retired-merge-v1\n";
const attemptMarker = "<!-- pm-ops-publication-v1\n";
const removedTagPrefix = " Removed orphan tag ";
const tagRemovalMarker = "<!-- pm-ops-orphan-tag-removal-v1\n";
const tagRemovalAbortMarker = "<!-- pm-ops-orphan-tag-removal-abort-v1\n";
const tagRemovalAbsenceMarker = "<!-- pm-ops-orphan-tag-removal-absent-v1\n";
const postHookMarker = "<!-- pm-ops-post-hook-v1\n";
const staleDisarmMarker = "<!-- pm-ops-stale-candidate-disarm-v1\n";

/** Read a required workflow value without printing credentials or environment state. */
function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing workflow input: ${name}`);
  return value;
}

/** Use only a positive decimal PR coordinate in GitHub CLI arguments. */
function releasePrNumber(value: string | number): number {
  const number = Number(value);
  if ((typeof value !== "number" && typeof value !== "string") || !/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(number)) {
    throw new Error("Invalid candidate PR number");
  }
  return number;
}

/** Pauses in milliseconds before a failed read is asked again. The hourly run turned red whenever GitHub answered 503 once. */
export const readPauses: number[] = [2_000, 5_000, 10_000];

/** An answer of GitHub that is no success. An outage has a status of 500 or higher. */
class GithubRefusal extends Error {
  readonly status: number;
  /** Keep the status beside the message that the run shows. */
  constructor(method: string, path: string, status: number) {
    super(`GitHub API refused ${method} ${path}: ${status}`);
    this.status = status;
  }
}

/** Send one request and read its whole answer, so an interrupted download fails here as well. */
async function askGithub(token: string, path: string, method: string, body: unknown): Promise<unknown> {
  const response = await fetch(`https://api.github.com/${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000),
  });
  if (response.ok) return response.status === 204 ? {} : await response.json();
  // Free the connection; nobody reads this answer, and its status counts even when the rest of it is lost.
  await response.body?.cancel().catch(() => undefined);
  if (response.status === 404 && method === "GET") return null;
  throw new GithubRefusal(method, path, response.status);
}

/** Read GET absence explicitly and refuse every failed authenticated GitHub mutation. Only reads are repeated; a write may have arrived. */
export async function githubApi(path: string, method = "GET", body?: unknown): Promise<unknown> {
  const token = required("GH_TOKEN");
  const read = method === "GET" || (path === "graphql" && /^\s*query\b/.test((body as { query: string }).query));
  for (const pause of read ? readPauses : []) {
    try {
      return await askGithub(token, path, method, body);
    } catch (error) {
      if (error instanceof GithubRefusal && error.status < 500) throw error;
    }
    await delay(pause);
  }
  return askGithub(token, path, method, body);
}

/** Exhaust all pages with an explicit refusal bound; truncated evidence never authorizes writes. */
async function pages<T>(api: ReleaseApi, path: string): Promise<T[]> {
  const result: T[] = [];
  for (let page = 1; page <= 100; page++) {
    const data = await api(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    if (!Array.isArray(data)) throw new Error("Unreadable paginated release evidence");
    result.push(...data as T[]);
    if (data.length < 100) return result;
  }
  throw new Error("Release evidence exceeds the bounded pagination limit");
}

/** Exclude completed or retired receipts from marker-free historical discovery. */
function terminalCandidateBody(body: string): boolean {
  return body.includes(retiredMarker) || /^Daily release v[\d.-]+ published and reconciled at [a-f0-9]{40}\./.test(body);
}

/** GitHub's issue index supplies stable PR coordinates for batched historical reads. */
interface CandidateIssue {
  number: number; body: string | null; state?: string; pull_request?: { merged_at?: string | null };
}

/** GraphQL returns an unsuffixed action-bot login and the native actor type. */
interface ArchiveActor { login: string; __typename: string }

/** Authenticate workflow actors in the GraphQL archive. */
function isWorkflowActor(actor: ArchiveActor | null): boolean {
  return actor?.__typename === "Bot" && actor.login === "github-actions";
}

/** A page of a closed PR and its issue comments from the authenticated GitHub GraphQL API. */
interface ArchivedPrPage {
  number: number; body: string; state: "OPEN" | "MERGED" | "CLOSED"; merged: boolean;
  author: ArchiveActor | null; mergeCommit: { oid: string } | null;
  headRefName: string; headRefOid: string; headRepository: { nameWithOwner: string } | null;
  headRef?: { target: { oid: string; __typename: string } | null } | null;
  baseRefName: string; baseRepository: { nameWithOwner: string } | null;
  autoMergeRequest?: { mergeMethod: string } | null;
  comments: { pageInfo: { hasPreviousPage: boolean; startCursor: string | null }; nodes: { author: ArchiveActor | null; body: string; createdAt?: string }[] };
}

/** Complete workflow-authored comments and, for squash, the live branch target. */
interface JournalArchive { pr: RestPr; comments: WorkflowComment[]; branchTarget: string | undefined }

const archiveBatchSize = 25;
const archiveRequestLimit = 500;

/** Fetch complete comment pages, optionally binding a live PR and its journal to the prepared base. */
async function journalArchives(repository: string, numbers: number[], api: ReleaseApi, prepared?: ReleaseCandidate): Promise<Map<number, JournalArchive>> {
  const result = new Map<number, JournalArchive>();
  const [owner, repo] = repository.split("/");
  let requests = 0;
  for (let start = 0; start < numbers.length; start += archiveBatchSize) {
    let remaining = numbers.slice(start, start + archiveBatchSize).map(number => ({ number, before: null as string | null }));
    const mergePages: typeof remaining = [];
    while (remaining.length) {
      if (requests++ === archiveRequestLimit) throw new Error("Release archive evidence exceeds the bounded pagination limit");
      const variables: Record<string, string | number | null> = { owner, repo };
      const definitions = ["$owner:String!", "$repo:String!"];
      const liveBase = prepared ? "liveBase:ref(qualifiedName:$baseRef){target{oid}}" : "";
      const confirming = prepared && remaining.length > 1;
      if (prepared) {
        variables.baseRef = "refs/heads/" + prepared.defaultBranch;
        definitions.push("$baseRef:String!");
        if (!confirming) mergePages.push(...remaining);
      }
      const fields = remaining.map(({ number, before }, index) => {
        variables["number" + index] = number;
        variables["before" + index] = before;
        definitions.push(`$number${index}:Int!`, `$before${index}:String`);
        return `pr${index}:pullRequest(number:$number${index}){
          number body state merged author{login __typename} mergeCommit{oid}
          headRefName headRefOid headRepository{nameWithOwner} baseRefName baseRepository{nameWithOwner}
          ${prepared ? "autoMergeRequest{mergeMethod} headRef{target{__typename oid}}" : ""}
          comments(last:50,before:$before${index}){pageInfo{hasPreviousPage startCursor} nodes{author{login __typename} body createdAt}}
        }`;
      });
      const response = await api("graphql", "POST", {
        query: `query(${definitions.join(",")}){repository(owner:$owner,name:$repo){${liveBase} ${fields.join("\n")}}}`, variables,
      }) as { errors?: unknown[]; data?: { repository?: Record<string, unknown> & { liveBase?: { target?: { oid?: string } } } } };
      if (response.errors?.length || !response.data?.repository) throw new Error("Unreadable release archive evidence");
      if (prepared) assertPreparedBase(prepared, response.data.repository.liveBase?.target?.oid);
      const next: typeof remaining = [];
      for (const [index, { number, before }] of remaining.entries()) {
        const value = response.data.repository["pr" + index] as ArchivedPrPage | null;
        if (!value || value.number !== number || !Array.isArray(value.comments?.nodes)
          || typeof value.comments.pageInfo?.hasPreviousPage !== "boolean"
          || (prepared && value.autoMergeRequest === undefined)) throw new Error("Incomplete release archive evidence");
        const pr: RestPr = {
          number, body: value.body, state: value.state === "OPEN" ? "open" : "closed", merged: value.merged,
          merge_commit_sha: value.mergeCommit?.oid ?? null, user: { login: isWorkflowActor(value.author) ? "github-actions[bot]" : "" },
          head: { ref: value.headRefName, sha: value.headRefOid, repo: value.headRepository && { full_name: value.headRepository.nameWithOwner } },
          base: { ref: value.baseRefName, repo: { full_name: value.baseRepository?.nameWithOwner ?? "" } },
          ...(prepared ? { auto_merge: value.autoMergeRequest && { merge_method: value.autoMergeRequest.mergeMethod.toLowerCase() } } : {}),
        };
        const previous = result.get(number);
        const branchTarget = value.headRef?.target?.__typename === "Commit" ? value.headRef.target.oid : undefined;
        if (previous && (JSON.stringify(previous.pr) !== JSON.stringify(pr) || previous.branchTarget !== branchTarget)) {
          throw new Error("Release archive changed during pagination");
        }
        const comments = value.comments.nodes.filter(comment => isWorkflowActor(comment.author))
          .map<WorkflowComment>(({ body, createdAt }) => ({ body, created_at: createdAt }));
        result.set(number, { pr, comments: comments.concat(previous?.comments ?? []), branchTarget });
        const info = value.comments.pageInfo;
        if (info.hasPreviousPage) {
          if (!info.startCursor || info.startCursor === before) throw new Error("Incomplete release archive cursor");
          next.push({ number, before: info.startCursor });
        }
      }
      if (confirming) {
        if (JSON.stringify(remaining.slice(1)) !== JSON.stringify(next)) throw new Error("Release journal pages changed before auto-merge");
        break;
      }
      if (prepared && next.length === 0 && mergePages.length > 1) {
        // The cursor walk discovers pages. Authorize from one response that re-reads all of them.
        result.delete(numbers[start]);
        remaining = mergePages;
      } else {
        remaining = next;
      }
    }
  }
  return result;
}

/** Discover bot PRs by receipt and batch closed history before hydrating live candidates. */
export async function discoverCandidatePrs(repository: string, base: string, api: ReleaseApi, scope: "receipted" | "active" | "operator" = "receipted", workflow?: string): Promise<RestPr[]> {
  const issues = await pages<CandidateIssue>(api,
    `repos/${repository}/issues?state=all&creator=github-actions%5Bbot%5D&sort=created&direction=asc`);
  const eligible = issues.filter(issue => {
    if (!issue.pull_request) return false;
    const body = issue.body ?? "";
    return body.includes(marker) || body.includes(refreshMarker) || (scope !== "receipted" &&
      (issue.state === "open" || scope === "operator" || typeof issue.pull_request.merged_at === "string"));
  });
  const archived = eligible.filter(issue => issue.state === "closed");
  const history = workflow && archived.length >= archiveBatchSize ? await journalArchives(repository, archived.map(issue => issue.number), api) : new Map<number, JournalArchive>();
  const result: RestPr[] = [];
  const participates = (pr: RestPr) => scope !== "active"
    || decideReceiptTransition([receiptTransitionFacts(pr)], { operation: "probe", operator: false }).kind === "leader";
  for (const issue of eligible) {
    const snapshot = history.get(issue.number);
    if (workflow && snapshot?.pr.state === "closed" &&
      (!participates(snapshot.pr) ||
        !ownsContinuationPr(identity(snapshot.pr), repository, base) ||
        !selectFromJournal(snapshot.pr, repository, workflow, snapshot.comments.map(comment => comment.body), scope === "operator", scope === "operator", scope === "operator").receipt)) continue;
    const pr = await api(`repos/${repository}/pulls/${issue.number}`) as RestPr;
    if (participates(pr) && ownsContinuationPr(identity(pr), repository, base)) result.push(pr);
  }
  return result;
}

/** Parse only an unambiguous versioned durable record; malformed records block preparation. */
export function parseCandidateReceipt(body: string, retired = false): CandidateReceipt | null {
  const prefix = retired ? retiredMarker : marker;
  if (!body.includes(prefix)) return null;
  const parts = body.split(prefix);
  const end = parts[1].indexOf("\n-->");
  if (parts.length !== 2 || end < 0) throw new Error("Malformed candidate receipt");
  return checkedReceipt(JSON.parse(parts[1].slice(0, end)) as CandidateReceipt);
}

/** Bind each stored or prepared candidate to a positive immutable artifact ID. */
function checkedReceipt(receipt: CandidateReceipt): CandidateReceipt {
  validateReleaseCandidate(receipt.candidate);
  if (!Number.isSafeInteger(receipt.artifactId) || receipt.artifactId < 1) throw new Error("Missing immutable artifact ID");
  return receipt;
}

/** Serialize a durable receipt before enabling auto-merge, including the immutable artifact ID. */
export function candidateBody(receipt: CandidateReceipt): string {
  return `Verified daily release; protected squash auto-merge requested.\n${marker}${JSON.stringify(receipt)}\n-->`;
}

/** An append-only receipt binds the previous verified head and the prepared replacement to this PR. */
interface CandidateRefresh {
  number: number; branch: string; oldHead: string; previousDigest: string; previous?: CandidateReceipt | null; next: CandidateReceipt;
  superseded?: number[]; supersededHeads?: Record<string, string>; requestAttempt?: number;
}

/** Allow only distinct positive PR numbers other than the successor in a supersession plan. */
function validSupersession(numbers: unknown, successor: number): numbers is number[] {
  return Array.isArray(numbers) && numbers.every(number => Number.isSafeInteger(number) && number > 0 && number !== successor)
    && new Set(numbers).size === numbers.length;
}

/** Bind every planned PR number to one complete SHA from the preparation snapshot. */
function validSupersessionHeads(numbers: number[], heads: unknown): heads is Record<string, string> {
  if (!heads || typeof heads !== "object" || Array.isArray(heads) || Object.keys(heads).length !== numbers.length) return false;
  const recorded = heads as Record<string, unknown>;
  return numbers.every(number => typeof recorded[number] === "string" && /^[a-f0-9]{40}$/.test(recorded[number]));
}

/** Read the prepared target heads passed between workflow jobs. */
function preparedSupersessionHeads(numbers: number[]): Record<string, string> {
  const heads: unknown = JSON.parse(process.env.SUPERSEDED_PR_HEADS || "{}");
  if (!validSupersessionHeads(numbers, heads)) throw new Error("Invalid refresh supersession plan");
  return heads;
}

/** Separate legacy machine markers from prose so changes to notes do not invalidate stable evidence. */
function descriptionEvidence(body: string) {
  const receipt = parseCandidateReceipt(body);
  const parts = body.split(refreshMarker);
  if (parts.length === 1) return { receipt, embedded: null };
  const end = parts[1].indexOf("\n-->");
  if (parts.length !== 2 || end < 0) throw new Error("Malformed candidate refresh");
  return { receipt, embedded: refreshMarker + parts[1].slice(0, end + 4) };
}

/** Validate a candidate handoff and bind it to its owning PR and caller. */
function decodeRefresh(journal: string, pr: RestPr, repository: string): CandidateRefresh {
  if (!journal.endsWith("\n-->")) throw new Error("Unconfirmed candidate refresh journal");
  const intent = JSON.parse(journal.slice(refreshMarker.length, -4)) as CandidateRefresh;
  checkedReceipt(intent.next);
  if (intent.previous) checkedReceipt(intent.previous);
  if (intent.number !== pr.number || intent.branch !== pr.head.ref || !/^[a-f0-9]{40}$/.test(intent.oldHead)
    || !/^[a-f0-9]{64}$/.test(intent.previousDigest)
    || intent.next.candidate.repository !== repository
    || (intent.requestAttempt !== undefined && (!Number.isSafeInteger(intent.requestAttempt) || intent.requestAttempt < intent.next.candidate.runAttempt))
    || (intent.superseded !== undefined && !validSupersession(intent.superseded, pr.number))
    || (intent.supersededHeads !== undefined && !validSupersessionHeads(intent.superseded ?? [], intent.supersededHeads))
    || (intent.previous !== undefined && releaseDigest(JSON.stringify(intent.previous)) !== intent.previousDigest)
    || (intent.previous && (intent.previous.candidate.headSha !== intent.oldHead
      || intent.previous.candidate.repository !== repository || intent.previous.candidate.workflow !== intent.next.candidate.workflow))) {
    throw new Error("Refresh receipt identity changed");
  }
  return intent;
}

/** Metadata from workflow-authored issue comments. */
interface WorkflowComment { body: string; created_at?: string }

/** Authenticate REST comment authors and preserve GitHub's oldest-first order. */
async function workflowCommentRecords(pr: RestPr, repository: string, api: ReleaseApi): Promise<WorkflowComment[]> {
  const comments = await pages<WorkflowComment & { user: { login: string } | null }>(api, `repos/${repository}/issues/${pr.number}/comments`);
  return comments.filter(comment => comment.user?.login === "github-actions[bot]");
}

/** Read the bodies used by the release journals. */
async function workflowComments(pr: RestPr, repository: string, api: ReleaseApi): Promise<string[]> {
  return (await workflowCommentRecords(pr, repository, api)).map(comment => comment.body);
}

/** The selected receipt carries the workflow record that authenticated it, when available. */
interface CandidateSelection {
  receipt: CandidateReceipt | null; journal: string | null; intent: CandidateRefresh | null; pushed: boolean; retirement?: string;
}

const noCandidate: CandidateSelection = { receipt: null, journal: null, intent: null, pushed: false };

/** An unscoped retirement can close an unmerged PR. A merged PR requires its exact merge SHA. */
function retirementMatchesState(body: string, pr: RestPr): boolean {
  const parts = body.split(retiredMergeMarker);
  return pr.merged
    ? parts.length === 2 && pr.merge_commit_sha !== null && parts[1] === pr.merge_commit_sha + "\n-->"
    : parts.length === 1;
}

/** A recorded retirement holds the candidate until an explicit retry can check and close it. */
function journalSelection(pr: RestPr, comments: string[], selected: CandidateSelection, finishRetirement: boolean | string, includeClosedRetirement: boolean): CandidateSelection {
  const { receipt } = selected;
  if (!receipt) return selected;
  const retired = comments.filter(comment => comment.includes(retiredMarker)
    && JSON.stringify(parseCandidateReceipt(comment, true)) === JSON.stringify(receipt)
    && retirementMatchesState(comment, pr));
  if (retired.length) {
    if (pr.state !== "open" && !includeClosedRetirement) return noCandidate;
    const authorized = typeof finishRetirement === "string" && retired.every(comment => comment === retiredCandidateBody(receipt, finishRetirement));
    if (finishRetirement !== true && !authorized) throw new Error("Unpublished release retirement was recorded before closure. Retry retire-unpublished.");
    return { ...selected, retirement: retired.at(-1)! };
  }
  if (pr.merged) {
    const complete = completedCandidateBody(receipt, pr);
    if (comments.includes(complete)) return noCandidate;
  }
  return selected;
}

/** Match only exact authenticated plan, absence and abort records, keeping the original plan format for round zero. */
function tagRemovalJournal(pr: RestPr, receipt: CandidateReceipt, comments: string[]) {
  const sha = pr.merge_commit_sha ?? "";
  const identity = { receipt: releaseDigest(JSON.stringify(receipt)), tag: receipt.candidate.tag, sha };
  let round = 0;
  let record = JSON.stringify(identity) + "\n-->";
  let pending: string | undefined;
  let absent: string | undefined;
  for (const comment of comments) {
    if (comment === tagRemovalMarker + record) pending = sha;
    else if (pending && comment === tagRemovalAbsenceMarker + record) absent = sha;
    else if (pending && comment === tagRemovalAbortMarker + record) {
      record = JSON.stringify({ ...identity, round: ++round }) + "\n-->";
      pending = undefined;
      absent = undefined;
    }
  }
  return { pending, absent, intent: tagRemovalMarker + record, abort: tagRemovalAbortMarker + record,
    absence: tagRemovalAbsenceMarker + record };
}

/** State the deletion in both the completed receipt and its artifact replay check. */
function removedTagDescription(tag: string, sha: string): string {
  return removedTagPrefix + tag + " at " + sha + ".";
}

/** Recover evidence for an artifact retry without admitting a retired PR as active work. */
function completedTagRemoval(pr: RestPr, receipt: CandidateReceipt, retirement: string, comments: string[]): RemovedReleaseTag | undefined {
  const sha = tagRemovalJournal(pr, receipt, comments).pending;
  const tag = receipt.candidate.tag;
  if (sha && retirement.split("\n", 1)[0].endsWith(removedTagDescription(tag, sha))) return { tag, sha };
}

/** Classify exact-head evidence before applying the current caller binding to active work. */
function selectFromJournal(pr: RestPr, repository: string, workflow: string, comments: string[], finishRetirement: boolean | string, includeLegacyRetirement = finishRetirement === true, includeClosedRetirement = false): CandidateSelection {
  const body = pr.body ?? "";
  const journals = comments.filter(comment => comment.startsWith(refreshMarker));
  const journal = journals.at(-1);
  if (!journal) {
    const { receipt, embedded } = descriptionEvidence(body);
    if (embedded) throw new Error("Unconfirmed candidate refresh journal");
    if (includeLegacyRetirement && (pr.state === "open" || includeClosedRetirement) && body.includes(retiredMarker)
      && (!pr.merged || body.includes(removedTagPrefix))) {
      const retired = parseCandidateReceipt(body, true)!;
      const reason = body.split("\n" + retiredMarker, 1)[0];
      if (!receipt && retired.candidate.workflow === workflow && comments.includes(reason)
        && body === retiredCandidateBody(retired, reason)) {
        return { ...noCandidate, receipt: retired, retirement: body };
      }
    }
    return terminalCandidateBody(body) ? noCandidate : { ...noCandidate, receipt };
  }

  const validateDescription = () => {
    const evidence = descriptionEvidence(body);
    const { receipt, embedded } = evidence;
    if (embedded) {
      if (!journals.includes(embedded)) throw new Error("Unconfirmed candidate refresh journal");
      const marked = decodeRefresh(embedded, pr, repository);
      if (marked.previous === undefined && JSON.stringify(receipt) !== JSON.stringify(marked.next)
        && (releaseDigest(JSON.stringify(receipt)) !== marked.previousDigest || (receipt && receipt.candidate.headSha !== marked.oldHead))) {
        throw new Error("Refresh receipt identity changed");
      }
    }
    return evidence;
  };
  const finish = (selected: CandidateSelection) => {
    const active = journalSelection(pr, comments, selected, finishRetirement, includeClosedRetirement);
    if (!active.intent) return active;
    if (active.intent.next.candidate.workflow !== workflow) {
      // A closed retirement from an earlier caller cannot become active or supply an artifact for this caller.
      if (pr.state === "closed" && active.retirement) return noCandidate;
      throw new Error("Refresh receipt identity changed");
    }
    validateDescription();
    return active;
  };
  const intent = decodeRefresh(journal, pr, repository);
  if (pr.head.sha === intent.next.candidate.headSha) {
    return finish({ receipt: intent.next, journal, intent, pushed: true });
  }
  if (pr.head.sha !== intent.oldHead) {
    // A canceled push can finish after a replacement request journaled a different attempt from the same head.
    for (const earlier of journals.slice(0, -1).reverse()) {
      const prior = decodeRefresh(earlier, pr, repository);
      if (prior.oldHead !== intent.oldHead || prior.previousDigest !== intent.previousDigest) break;
      if (prior.next.candidate.headSha === pr.head.sha) {
        return finish({ receipt: prior.next, journal: earlier, intent: prior, pushed: true });
      }
    }
    const { receipt, embedded } = validateDescription();
    if (pr.merged && !receipt && !embedded) return noCandidate;
    throw new Error("Live head is outside the recorded candidate refresh");
  }
  if (intent.previous !== undefined) {
    return finish({ receipt: intent.previous, journal, intent, pushed: false });
  }
  // Older comments only recorded the digest. Accept their old receipt when the description still proves it.
  const { receipt } = descriptionEvidence(body);
  if (releaseDigest(JSON.stringify(receipt)) !== intent.previousDigest || (receipt && receipt.candidate.headSha !== intent.oldHead)) {
    throw new Error("Refresh receipt identity changed");
  }
  return finish({ receipt, journal, intent, pushed: false });
}

/** Read authoritative workflow comments for a current PR instead of acting from the archive index. */
async function selectCandidate(pr: RestPr, repository: string, workflow: string, api: ReleaseApi, finishRetirement: boolean | string = false, includeClosedRetirement = false): Promise<CandidateSelection> {
  const comments = await workflowComments(pr, repository, api);
  return selectFromJournal(pr, repository, workflow, comments, finishRetirement, finishRetirement === true, includeClosedRetirement);
}

/** Compare fresh ownership, state and machine markers with the observed PR. */
function assertCandidateState(pr: RestPr, live: RestPr, repository: string, disabled: boolean): void {
  if (!ownsContinuationPr(identity(live), repository, "main") || live.head.ref !== pr.head.ref || live.head.sha !== pr.head.sha
    || live.state !== pr.state || live.merged !== pr.merged || (pr.merged && live.merge_commit_sha !== pr.merge_commit_sha)
    || (disabled && live.auto_merge !== null)
    || JSON.stringify(descriptionEvidence(live.body ?? "")) !== JSON.stringify(descriptionEvidence(pr.body ?? ""))
    || terminalCandidateBody(live.body ?? "") !== terminalCandidateBody(pr.body ?? "")
    || ((pr.body ?? "").includes(retiredMarker) && live.body !== pr.body)) {
    throw new Error("Candidate PR head, ownership or receipt changed. Candidate persistence was not confirmed.");
  }
}

/** One authenticated receipt the probe still treats as active. */
export interface ActiveReceipt {
  /** The receipt an admitted continuation would publish from. */
  receipt: CandidateReceipt;
  /** Whether a workflow comment journal carries the receipt; otherwise it is read from the PR description. */
  source: "description" | "comment";
}

/** Owned release intent that the production probe still treats as active, read without any write. */
export interface ActiveIntentInventory {
  /** Authenticated active receipts keyed by their bot release PR number. */
  candidates: Map<number, ActiveReceipt>;
  /** Admission facts for the shared probe decision. */
  facts: ReceiptTransitionFacts[];
  /** Numbers of the open release PRs; a leader may supersede these. */
  open: Set<number>;
  /** A closed receipt whose orphan tag removal can be replayed. */
  artifactReplay?: RemovedReleaseTag;
}

/**
 * Discover and classify every active release intent exactly as the hourly probe does.
 *
 * Shared by the probe and the read-only migration inventory, so both read description
 * and authenticated comment receipts, apply the exact-head terminal classification
 * and refuse incomplete pagination. It performs reads only.
 */
export async function activeIntentInventory(repository: string, workflow: string, api: ReleaseApi, operator = false): Promise<ActiveIntentInventory> {
  const prs = await discoverCandidatePrs(repository, "main", api, operator ? "operator" : "active", workflow);
  const candidates = new Map<number, ActiveReceipt>();
  const facts: ReceiptTransitionFacts[] = [];
  const open = new Set<number>();
  let artifactReplay: RemovedReleaseTag | undefined;
  for (const pr of prs) {
    if (pr.state === "open") open.add(pr.number);
    const comments = await workflowComments(pr, repository, api);
    const selected = selectFromJournal(pr, repository, workflow, comments, true, operator, operator);
    if (selected.receipt && selected.retirement && pr.state === "closed") {
      artifactReplay = completedTagRemoval(pr, selected.receipt, selected.retirement, comments) ?? artifactReplay;
      continue;
    }
    if (selected.journal) await checkCandidateState(pr, repository, api);
    if (!selected.receipt) continue;
    const currentReceipt = JSON.stringify(selected.receipt);
    const landed = comments.filter(body => body.startsWith(refreshMarker))
      .map(body => decodeRefresh(body, pr, repository))
      .filter(intent => intent.next.candidate.headSha === pr.head.sha && JSON.stringify(intent.next) === currentReceipt);
    facts.push({ ...receiptTransitionFacts(pr), receiptHead: selected.receipt.candidate.headSha,
      landedFrom: landed.map(intent => intent.oldHead), supersededHeads: landed.at(-1)?.supersededHeads });
    // An unpushed digest-only refresh proves its active receipt from the description; the comment only stages the replacement.
    const journaled = selected.intent !== null && (selected.pushed || selected.intent.previous !== undefined);
    candidates.set(pr.number, { receipt: selected.receipt, source: journaled ? "comment" : "description" });
  }
  return { candidates, facts, open, artifactReplay };
}

/** Re-read the PR before using its exact receipt and state. */
async function checkCandidateState(pr: RestPr, repository: string, api: ReleaseApi, disabled = false): Promise<RestPr> {
  const live = await api(`repos/${repository}/pulls/${pr.number}`) as RestPr;
  assertCandidateState(pr, live, repository, disabled);
  return live;
}

/** Persist immutable workflow evidence without replacing a concurrently edited description. */
async function recordCandidateJournal(pr: RestPr, repository: string, previous: CandidateReceipt | null, next: CandidateReceipt, superseded: number[] = [], supersededHeads?: Record<string, string>, requestAttempt?: number): Promise<string> {
  const previousDigest = releaseDigest(JSON.stringify(previous));
  const intent: CandidateRefresh = { number: pr.number, branch: pr.head.ref, oldHead: pr.head.sha, previousDigest, previous, next,
    ...(superseded.length ? { superseded, supersededHeads } : {}), requestAttempt };
  const journal = refreshMarker + JSON.stringify(intent) + "\n-->";
  decodeRefresh(journal, pr, repository);
  await githubApi(`repos/${repository}/issues/${pr.number}/comments`, "POST", { body: journal });
  const comments = await workflowComments(pr, repository, githubApi);
  if (comments.filter(comment => comment.startsWith(refreshMarker)).at(-1) !== journal) throw new Error("Unconfirmed candidate refresh journal");
  return journal;
}

/** Preserve the exact retired candidate for audit without leaving an active discovery marker. */
export function retiredCandidateBody(receipt: CandidateReceipt, reason: string): string {
  return reason + "\n" + retiredMarker + JSON.stringify(receipt) + "\n-->";
}

/** Format the terminal publication evidence for this exact merge. */
function completedCandidateBody(receipt: CandidateReceipt, pr: RestPr): string {
  return `Daily release ${receipt.candidate.tag} published and reconciled at ${pr.merge_commit_sha}.`;
}

// The hosted request job's GitHub token lives at most six hours. Leave a full day
// from the server-recorded journal time for an interrupted receive to settle.
const stagedPushLeaseMs = 24 * 60 * 60_000;

type PushLease = "none" | "in-flight" | "expired-unverified" | "expired-verified";
type ContinuationAction = ReturnType<typeof decideReleaseContinuation> | "wait-refresh" | "resume-close" | "no-op" | "abort-removal" | "retire-heading";

type SquashCommit = {
  tree: { sha: string };
  parents: { sha: string }[];
  committer?: { date?: string };
  verification?: { verified?: boolean; payload?: string };
};

/** Before acting on a mismatch, confirm the signed squash used UTC before REST normalized its date. */
function mismatchedSquashHeading(preparedDay: string, commit: SquashCommit): string | undefined {
  const timestamp = commit.committer?.date ?? "";
  const mergedDay = releaseCommitDay(timestamp);
  if (mergedDay === preparedDay) return undefined;
  const signedHeader = commit.verification?.payload?.split("\n\n", 1)[0] ?? "";
  const signedUtcEpoch = /^committer [^\n]+ (\d+) \+0000$/m.exec(signedHeader)?.[1];
  if (commit.verification?.verified !== true || signedUtcEpoch === undefined || Number(signedUtcEpoch) * 1000 !== Date.parse(timestamp)) {
    throw new Error("Cannot verify the original UTC committer timestamp for heading-day retirement.");
  }
  return mergedDay;
}

/** Authenticated PR and preparation facts used for release admission and retirement. */
export interface ReceiptTransitionFacts {
  number: number;
  state: "open" | "merged" | "closed-unmerged";
  head: string;
  receiptHead?: string;
  mergeSha: string | null;
  autoMerge?: boolean;
  landedFrom?: readonly string[];
  supersededHeads?: Readonly<Record<string, string>>;
  lease?: PushLease;
  artifact?: "available" | "missing";
}

const retirementNotConfirmed = "Release receipt retirement was not confirmed before closure";

type InitialBranchRequest = { operation: "initial-branch"; head: string; expectedHead: string; liveHead: string | undefined;
  preparedBase: string; liveBase: string | undefined; preparationMatches: boolean; hasPullRequest: boolean;
  tagExists: boolean; beforeRetirement: boolean };

type InitialBranchTransition =
  | { kind: "allow" }
  | { kind: "refuse"; reason: string; code?: "later-retirement" };

type ReceiptTransitionRequest =
  | { operation: "probe"; operator: boolean }
  | { operation: "retired-branch"; branch: string; head: string; verifiedRetirement: boolean;
      botReleaseCommits: boolean; commitCount: number; mainAncestor: boolean; tagExists: boolean; beforeRetirement: boolean }
  | InitialBranchRequest
  | { operation: "diagnose-squash"; state: string; checks: readonly string[]; squashAllowed: boolean | undefined }
  | { operation: "recover-expired-artifact"; currentMain: boolean; reason: string }
  | { operation: "retire"; reason: string; requireExpiredLease?: boolean; mainAdvanced?: boolean }
  | { operation: "effect"; action: "arm-squash" | "resolve-threads" | "disable-auto" | "record-preparation" }
  | { operation: "effect"; action: "close"; retirementConfirmed: boolean }
  | { operation: "effect"; action: "publish" | "reconcile-publication" | "complete"; continuation: ContinuationAction }
  | { operation: "effect"; action: "dispatch"; commit: string };

type ReceiptTransition =
  | { kind: "leader"; number: number }
  | InitialBranchTransition
  | { kind: "archive"; branch: string; head: string }
  | { kind: "retire"; targets: { number: number; reason: string; expiredLease: boolean }[] }
  | { kind: "hold"; reason: "no-receipt" | "stale-trigger" | "staged-push" | "settling"; freshPreparation?: boolean };

/** An open or merged intent still owns its exact release head. */
function hasActiveReceiptAtHead(receipts: readonly ReceiptTransitionFacts[], head: string): boolean {
  return receipts.some(receipt => receipt.head === head && (receipt.state === "open" || receipt.state === "merged"));
}

/** Narrow initial-branch decisions to admission or a typed refusal. */
export function decideReceiptTransition(receipts: readonly ReceiptTransitionFacts[], request: InitialBranchRequest): InitialBranchTransition;
/** Apply the receipt transition matrix without remote reads or mutations. */
export function decideReceiptTransition(receipts: readonly ReceiptTransitionFacts[], request: ReceiptTransitionRequest): ReceiptTransition;
/** Classify transition evidence before the adapter may perform a release effect. */
export function decideReceiptTransition(receipts: readonly ReceiptTransitionFacts[], request: ReceiptTransitionRequest): ReceiptTransition {
  if (request.operation === "initial-branch") {
    if (request.beforeRetirement) {
      return { kind: "refuse", code: "later-retirement", reason: "Initial release preparation predates a verified retirement for this release tag" };
    }
    return request.head === request.expectedHead && request.liveHead === request.head && request.liveBase === request.preparedBase
      && request.preparationMatches && !request.hasPullRequest && !request.tagExists
      ? { kind: "allow" } : { kind: "refuse", reason: "Initial release branch does not match an unretired preparation without a PR" };
  }

  if (request.operation === "retired-branch") {
    const atHead = receipts.filter(receipt => receipt.head === request.head);
    if (!atHead.some(receipt => receipt.state === "open")) {
      if (request.verifiedRetirement) return { kind: "allow" };
      if (!hasActiveReceiptAtHead(atHead, request.head) && request.botReleaseCommits && request.commitCount === 1 && request.mainAncestor
        && !request.tagExists && request.beforeRetirement) {
        return { kind: "archive", branch: request.branch, head: request.head };
      }
    }
    return { kind: "refuse", reason: "Unverified retired release branch" };
  }

  if (request.operation === "diagnose-squash") {
    const [receipt] = receipts;
    if (receipts.length === 1 && receipt.state === "open" && receipt.receiptHead === receipt.head && receipt.autoMerge === false
      && request.state === "CLEAN" && request.checks.length > 0 && request.checks.every(check => check === "SUCCESS")
      && request.squashAllowed === false) {
      return { kind: "refuse", reason: "Squash merges are not allowed on this repository. Enable squash merging in Settings → General → Pull Requests, then rerun Daily Release. The candidate receipt was retained." };
    }
    return { kind: "hold", reason: "settling" };
  }

  if (request.operation === "effect") {
    const [receipt] = receipts;
    if (receipts.length !== 1 || receipt.receiptHead !== receipt.head) {
      return { kind: "refuse", reason: "Release action requires an exact head" };
    }
    let allowed: boolean;
    switch (request.action) {
      case "arm-squash":
      case "close":
        if (receipt.lease !== "none" && receipt.lease !== "expired-verified") return { kind: "hold", reason: "staged-push" };
        if (request.action === "close" && !request.retirementConfirmed) return { kind: "refuse", reason: retirementNotConfirmed };
        allowed = receipt.state === "open" && (request.action === "close" || receipt.artifact === "available");
        break;
      case "disable-auto":
        allowed = receipt.state === "open" && receipt.autoMerge === true;
        break;
      case "resolve-threads":
      case "record-preparation":
        allowed = receipt.state === "open";
        break;
      default:
        allowed = receipt.state === "merged" && /^[a-f0-9]{40}$/.test(receipt.mergeSha ?? "") && (
          request.action === "dispatch" ? request.commit === receipt.mergeSha
            : request.action === "reconcile-publication" ? ["publish", "recover", "complete"].includes(request.continuation)
              : request.continuation === request.action
        );
    }
    return allowed ? { kind: "allow" } : { kind: "refuse", reason: "Release state does not admit " + request.action };
  }

  if (request.operation === "probe") {
    const active = request.operator ? receipts : receipts.filter(receipt => receipt.state !== "closed-unmerged");
    if (!active.length) return { kind: "hold", reason: "no-receipt" };
    if (active.some(receipt => receipt.receiptHead !== undefined && receipt.receiptHead !== receipt.head)) {
      return { kind: "refuse", reason: "Release receipt does not match its live head" };
    }
    const leaders = active.filter(candidate => active.every(other => {
      if (other === candidate) return true;
      const recordedHead = candidate.supersededHeads?.[other.number];
      return candidate.state !== "closed-unmerged" && (!request.operator || candidate.state === "merged")
        && other.state !== "merged" && !!recordedHead
        && (recordedHead === other.head || !!other.landedFrom?.includes(recordedHead));
    }));
    if (leaders.length === 1) return { kind: "leader", number: leaders[0].number };
    return { kind: "refuse", reason: "Multiple pending release intents; reconcile explicitly before admitting more work" };
  }

  if (!receipts.length) return { kind: "hold", reason: "no-receipt" };
  if (request.operation === "recover-expired-artifact") {
    if (receipts.length !== 1) return { kind: "refuse", reason: "Expired artifact recovery requires a unique release receipt" };
    const [receipt] = receipts;
    if (receipt.state !== "open" || receipt.artifact !== "missing" || receipt.lease === "none") {
      return { kind: "leader", number: receipt.number };
    }
    if (!request.currentMain) return { kind: "hold", reason: "stale-trigger" };
  }

  if (receipts.some(receipt => receipt.state === "merged" && !/^[a-f0-9]{40}$/.test(receipt.mergeSha ?? ""))) {
    return { kind: "refuse", reason: "Cannot retire a merged release without its exact merge SHA" };
  }
  if (request.operation === "retire" && request.requireExpiredLease && receipts.some(receipt => receipt.lease !== "expired-verified")) {
    return { kind: "refuse", reason: "Staged refresh evidence changed before retirement." };
  }
  if (receipts.some(receipt => receipt.lease !== "none" && receipt.lease !== "expired-verified")) {
    return { kind: "hold", reason: "staged-push",
      freshPreparation: request.operation === "retire" && request.mainAdvanced === true && receipts.length === 1
        && receipts[0].state === "open" && receipts[0].lease === "in-flight" };
  }
  return { kind: "retire", targets: receipts.map(receipt => ({
    number: receipt.number, reason: request.reason, expiredLease: receipt.lease === "expired-verified",
  })) };
}

/** Normalize live PR identity for the matrix. */
function receiptTransitionFacts(pr: RestPr): ReceiptTransitionFacts {
  return { number: pr.number, head: pr.head.sha, mergeSha: pr.merge_commit_sha, autoMerge: Boolean(pr.auto_merge),
    state: pr.merged ? "merged" : pr.state === "open" ? "open" : "closed-unmerged" };
}

/** Classify review cleanup only after confirming every required ownership field is readable. */
function reviewCleanupEligible(pr: RestPr | null, repository: string, head: string): boolean {
  if (typeof pr?.state !== "string" || typeof pr.merged !== "boolean" || typeof pr.head?.sha !== "string"
    || typeof pr.head.ref !== "string" || typeof pr.base?.ref !== "string" || typeof pr.base.repo?.full_name !== "string"
    || (pr.user !== null && typeof pr.user?.login !== "string")
    || (pr.head.repo !== null && typeof pr.head.repo?.full_name !== "string")) throw new Error("Incomplete release PR");
  return ownsContinuationPr(identity(pr), repository, "main")
    && decideReceiptTransition([{ ...receiptTransitionFacts(pr), receiptHead: head }], { operation: "effect", action: "resolve-threads" }).kind === "allow";
}

/** Classify outgoing leases before looking for affirmative remote-ref proof of expiry. */
function stagedPushLease(pr: RestPr, repository: string, comments: WorkflowComment[], checkedAt: number): PushLease {
  const staged = comments.filter(({ body }) => {
    if (!body.startsWith(refreshMarker)) return false;
    const intent = decodeRefresh(body, pr, repository);
    return intent.oldHead === pr.head.sha && intent.next.candidate.headSha !== pr.head.sha;
  });
  if (!staged.length) return "none";
  return staged.every(({ created_at }) => checkedAt - Date.parse(created_at ?? "") > stagedPushLeaseMs) ? "expired-unverified" : "in-flight";
}

/** Find all pushes with a lease from the current head and verify the ref after expiry. */
async function readPushLease(pr: RestPr, repository: string, comments: WorkflowComment[], checkedAt: number, api: ReleaseApi): Promise<PushLease> {
  const lease = stagedPushLease(pr, repository, comments, checkedAt);
  if (lease !== "expired-unverified") return lease;
  const ref = await api(`repos/${repository}/git/ref/heads/${pr.head.ref}`) as { ref: string; object: { type: string; sha: string } } | null;
  return ref?.ref === `refs/heads/${pr.head.ref}` && ref.object?.type === "commit" && ref.object.sha === pr.head.sha
    ? "expired-verified" : "expired-unverified";
}

/** An unverified push lease defers retirement without invalidating a successor. */
class StagedPushError extends Error {}

/** Preserve the planning boundary when rechecking leases immediately before a write. */
interface RetirementCheck { checkedAt: number; requireExpiredLease: boolean; requireDisabled?: boolean }

/** Re-evaluate the matrix at each retirement write, using fresh comments and the exact remote ref. */
async function assertRetirementLease(pr: RestPr, repository: string, comments: WorkflowComment[], checkedAt: number, api: ReleaseApi,
  reason: string, requireExpiredLease = false): Promise<PushLease> {
  const lease = await readPushLease(pr, repository, comments, checkedAt, api);
  const decision = decideReceiptTransition([{ ...receiptTransitionFacts(pr), lease }], { operation: "retire", reason, requireExpiredLease });
  if (decision.kind === "refuse") throw new Error(decision.reason);
  if (decision.kind !== "retire") {
    throw new StagedPushError("Cannot close a release head while a staged refresh can still move it. Finish the refresh first.");
  }
  return lease;
}

/** Append a terminal record and confirm it before reporting completion or closing an open PR. */
async function recordTerminalJournal(pr: RestPr, repository: string, body: string, api: ReleaseApi,
  retirement?: RetirementCheck): Promise<void> {
  const endpoint = `repos/${repository}/issues/${pr.number}/comments`;
  const comments = await workflowCommentRecords(pr, repository, api);
  if (retirement) await assertRetirementLease(pr, repository, comments, retirement.checkedAt, api, body, retirement.requireExpiredLease);
  if (!comments.some(comment => comment.body === body)) {
    await checkCandidateState(pr, repository, api, retirement?.requireDisabled);
    await api(endpoint, "POST", { body });
  }
  if (!(await workflowComments(pr, repository, api)).includes(body)) throw new Error("Release receipt retirement or completion was not confirmed");
  await checkCandidateState(pr, repository, api, retirement?.requireDisabled);
}

/** Identify a verified unpublished retirement so its closed unmerged branch can receive fresh preparation. */
function unpublishedRetirementReason(candidate: ReleaseCandidate, operator: boolean): string {
  return "Retired unpublished release " + candidate.tag + (operator ? " at the operator's explicit request; required protection checks were not bypassed."
    : " because its source or caller configuration is no longer the verified current-main candidate. Fresh preparation is required.");
}

/** The exact retirement marker also authorizes retry and leased reuse of the closed branch. */
function expiredRefreshRetirementReason(candidate: ReleaseCandidate): string {
  return `Retired unpublished release ${candidate.tag} because its staged refresh lease expired without updating the release branch. Fresh preparation is required.`;
}

/** Retire only a freshly owned intent and confirm persistence before allowing new admission. */
async function retireReceipt(pr: RestPr, repository: string, reason: string, api: ReleaseApi, selected?: CandidateReceipt, journal?: string | null, retirement?: RetirementCheck): Promise<string> {
  const receipt = selected ?? parseCandidateReceipt(pr.body ?? "");
  if (receipt && (receipt.candidate.repository !== repository || receipt.candidate.headSha !== pr.head.sha)) {
    throw new Error("Release receipt does not match the retirement head");
  }
  if (selected && journal) {
    const body = retiredCandidateBody(selected, reason) + (pr.merged ? retiredMergeMarker + pr.merge_commit_sha + "\n-->" : "");
    await recordTerminalJournal(pr, repository, body, api, retirement);
    return body;
  }
  const comments = retirement ? await workflowCommentRecords(pr, repository, api) : [];
  await assertRetirementLease(pr, repository, comments, retirement?.checkedAt ?? Date.now(), api, reason, retirement?.requireExpiredLease);
  const originalBody = pr.body, head = pr.head.sha, state = pr.state, merged = pr.merged;
  const current = await api("repos/" + repository + "/pulls/" + pr.number) as RestPr;
  if (!ownsContinuationPr(identity(current), repository, "main") || current.head.sha !== head || current.body !== originalBody || current.state !== state || current.merged !== merged
    || (retirement?.requireDisabled && current.auto_merge !== null)) throw new Error("Release intent changed before retirement");
  if (reason.startsWith("Superseded by release PR #")) {
    if (originalBody === reason) return originalBody;
    if (/^Superseded by release PR #[1-9]\d*\.$/.test(originalBody ?? "")) throw new Error("Supersession retirement belongs to a different successor");
    const previous = parseCandidateReceipt(originalBody ?? "", true);
    if (previous) {
      if (previous.candidate.repository === repository && previous.candidate.headSha === head
        && originalBody === retiredCandidateBody(previous, reason)) return originalBody;
      throw new Error("Supersession retirement belongs to a different candidate or successor");
    }
  }
  const body = receipt ? retiredCandidateBody(receipt, reason) : reason;
  await api("repos/" + repository + "/issues/" + pr.number + "/comments", "POST", { body: reason });
  await api("repos/" + repository + "/pulls/" + pr.number, "PATCH", { body });
  const saved = await api("repos/" + repository + "/pulls/" + pr.number) as RestPr;
  if (saved.body !== body || !ownsContinuationPr(identity(saved), repository, "main") || saved.head.sha !== head || saved.state !== state || saved.merged !== merged) throw new Error("Release receipt retirement was not confirmed");
  return body;
}

/** Prefer the authenticated retirement for the exact closed head, with legacy body fallback. */
async function retiredBranchBody(pr: RestPr, repository: string, api: ReleaseApi = githubApi): Promise<string | undefined> {
  const matches = (body: string) => {
    const receipt = parseCandidateReceipt(body, true);
    return receipt?.candidate.headSha === pr.head.sha && receipt.candidate.repository === repository;
  };
  const comment = (await workflowComments(pr, repository, api)).reverse().find(body => matches(body) && retirementMatchesState(body, pr));
  if (comment) return comment;
  if (pr.body && matches(pr.body)) return pr.body;
}

/** Read the full state of each owned PR for this branch, including merged PRs. */
async function releaseBranchPrs(repository: string, branch: string, api: ReleaseApi,
  { head, inventory }: { head?: string; inventory?: readonly RestPr[] } = {}): Promise<RestPr[]> {
  const summaries = inventory ?? await pages<RestPr>(api, `repos/${repository}/pulls?state=all&base=main&head=${repository.split("/")[0]}:${branch}`);
  const prs: RestPr[] = [];
  for (const summary of summaries) {
    if (!ownsContinuationPr(identity(summary), repository, "main") || summary.head.ref !== branch || (head && summary.head.sha !== head)) continue;
    const live = await api(`repos/${repository}/pulls/${releasePrNumber(summary.number)}`) as RestPr;
    if (!ownsContinuationPr(identity(live), repository, "main") || live.head.ref !== branch || live.head.sha !== summary.head.sha
      || (live.state !== "open" && live.state !== "closed") || typeof live.merged !== "boolean") {
      throw new Error("Retired release branch identity changed");
    }
    prs.push(live);
  }
  return prs;
}

/** Preserve exact-head reuse for existing retired receipts. */
async function retiredReuseVerified(prs: readonly RestPr[], head: string, repository: string, api: ReleaseApi): Promise<boolean> {
  const matches: RestPr[] = [];
  for (const pr of prs) {
    if (pr.head.sha !== head || pr.state !== "closed") continue;
    const body = await retiredBranchBody(pr, repository, api);
    if (!body) continue;
    const receipt = parseCandidateReceipt(body, true)!;
    const cancelled = [unpublishedRetirementReason(receipt.candidate, true), unpublishedRetirementReason(receipt.candidate, false),
      expiredRefreshRetirementReason(receipt.candidate)].some(reason => body === retiredCandidateBody(receipt, reason));
    if (!pr.merged && !cancelled) throw new Error("Retired release branch identity changed");
    const live = await checkCandidateState(pr, repository, api);
    if (await retiredBranchBody(live, repository, api) !== body) throw new Error("Retired release branch receipt changed");
    matches.push(pr);
  }
  if (matches.length > 1) throw new Error("Multiple retired release branch receipts");
  return matches.length === 1;
}

/** Read commit history in order from its main merge base through the exact release head. */
async function releaseBranchHistory(repo: string, main: string, head: string, tag: string, api: ReleaseApi) {
  type Identity = { name: string; email: string; date: string };
  type Commit = { sha: string; parents: { sha: string }[]; author: { login: string } | null; committer: { login: string } | null;
    commit: { author: Identity; committer: Identity; message: string } };
  const commitPageSize = 100;
  const comparison = await api(`${repo}/compare/${main}...${head}?per_page=${commitPageSize}&page=1`) as {
    status: string; merge_base_commit?: { sha: string }; total_commits: number; commits: Commit[];
  } | null;
  const base = comparison?.merge_base_commit?.sha ?? "";
  const mainAncestor = /^(ahead|diverged)$/.test(comparison?.status ?? "") && /^[a-f0-9]{40}$/.test(base);
  const commits = comparison?.commits;
  const bot = "github-actions[bot]";
  const email = "41898282+github-actions[bot]@users.noreply.github.com";
  const subjectPrefix = `Release ${repo.split("/").at(-1)} `;
  const botReleaseCommits = Array.isArray(commits) && commits.length > 0 && commits.length === comparison?.total_commits
    && commits.at(-1)?.sha === head && commits.every((entry, index) =>
      /^[a-f0-9]{40}$/.test(entry.sha) && entry.parents.length === 1 && entry.parents[0].sha === (index === 0 ? base : commits[index - 1].sha)
      && entry.author?.login === bot && entry.committer?.login === bot
      && [entry.commit.author, entry.commit.committer].every(identity => identity?.name === bot && identity.email === email)
      && entry.commit.message.startsWith(subjectPrefix) && sameReleaseTagCoordinate(tag, entry.commit.message.slice(subjectPrefix.length)));
  const newestCommit = botReleaseCommits ? Math.max(...commits.flatMap(entry =>
    [Date.parse(entry.commit.author.date), Date.parse(entry.commit.committer.date)])) : NaN;
  return { botReleaseCommits, commitCount: comparison?.total_commits ?? 0, mainAncestor, newestCommit, base };
}

type ReleaseRunIdentity = { id: number; run_attempt: number; conclusion: string; event: string; head_branch: string; head_sha: string;
  path: string; run_started_at: string; referenced_workflows?: { path: string; sha: string }[] };
type RunArtifact = { name: string; expired: boolean; created_at: string; workflow_run?: { id: number; head_sha: string } };
type ReleaseBranchHead = { branch: string; head: string };
type RemovedReleaseTag = NonNullable<Extract<RetirementDecision, { kind: "retire" }>["removeTag"]>;
const releaseBranchPattern = /^release\/(\d{4}\.\d{1,2}\.\d{1,2}(-\d+)?)$/;
const retirementSnapshotFile = "pm-ops-release-retirement.json";

/** Bind a reusable run to tools, including local workflows whose reference GitHub omits. */
function callerToolsCommit(run: Pick<ReleaseRunIdentity, "referenced_workflows">, repository: string, base: string, recorded?: string): string | undefined {
  const prefix = "unbraind/pm-ops/";
  const refs = run.referenced_workflows?.filter(ref => ref.path.startsWith(prefix)) ?? [];
  const daily = refs.filter(ref => ref.path.startsWith(prefix + ".github/workflows/daily-release.yml@"));
  const coverage = refs.filter(ref => ref.path.startsWith(prefix + ".github/workflows/release-coverage.yml@"));
  if (daily.length > 1 || daily.length + coverage.length !== refs.length) return undefined;
  const sha = refs.length === 0 && repository === "unbraind/pm-ops" ? base : daily[0]?.sha ?? "";
  if (coverage.some(ref => ref.sha !== sha)) return undefined;
  return /^[a-f0-9]{40}$/.test(sha) && (recorded === undefined || sha === recorded) ? sha : undefined;
}

/** Match run metadata against the trusted reusable workflow in this caller. */
function isCallerReleaseRun(run: ReleaseRunIdentity, repository: string, workflow: string): boolean {
  return run.head_branch === "main" && normalizeWorkflowPath(run.path, repository, "main", run.head_sha) === workflow
    && callerToolsCommit(run, repository, run.head_sha) !== undefined;
}

/** Verify a unique artifact and distinguish confirmed absence from ambiguous metadata. */
async function namedRunArtifact(repo: string, run: ReleaseRunIdentity, name: string, api: ReleaseApi): Promise<RunArtifact | null | undefined> {
  const result = await api(`${repo}/actions/runs/${run.id}/artifacts?name=${name}&per_page=2`) as { total_count: number; artifacts: RunArtifact[] } | null;
  if (result === null || (result.total_count === 0 && result.artifacts?.length === 0)) return null;
  const artifact = result?.artifacts?.[0];
  if (result.total_count !== 1 || result.artifacts?.length !== 1 || artifact?.name !== name
    || artifact.workflow_run?.id !== run.id || artifact.workflow_run.head_sha !== run.head_sha) return undefined;
  if (artifact.expired === true) return null;
  return artifact.expired === false ? artifact : undefined;
}

/** Authenticate the branch HEAD and its history with the original immutable preparation artifact. */
async function preparedOrphanTime(repository: string, workflow: string, head: string, base: string, api: ReleaseApi): Promise<number> {
  const repo = `repos/${repository}`;
  const stamp = await api(`${repo}/contents/.github/pm-release-candidate.json?ref=${head}`) as { content?: string; encoding?: string } | null;
  if (stamp?.encoding !== "base64" || typeof stamp.content !== "string") return NaN;
  const candidate = JSON.parse(Buffer.from(stamp.content, "base64").toString("utf8")) as Pick<ReleaseCandidate, "schema" | "repository" | "baseSha" | "runId" | "runAttempt">;
  if (candidate.schema !== 1 || candidate.repository !== repository || candidate.baseSha !== base) return NaN;
  const run = await api(`${repo}/actions/runs/${releasePrNumber(candidate.runId)}/attempts/${releasePrNumber(candidate.runAttempt)}`) as ReleaseRunIdentity | null;
  if (!run || run.id !== candidate.runId || run.run_attempt !== candidate.runAttempt || run.head_sha !== base
    || !["schedule", "workflow_dispatch"].includes(run.event) || !isCallerReleaseRun(run, repository, workflow)) return NaN;
  const prepare = await preparationJob(api, repository, candidate);
  const upload = prepare.steps?.find(step => step.name === "Upload verified release" && step.conclusion === "success");
  if (prepare.status !== "completed" || prepare.conclusion !== "success" || !upload) return NaN;
  const artifact = await namedRunArtifact(repo, run, `verified-daily-release-${head}`, api);
  const uploadedAt = Date.parse(artifact?.created_at ?? "");
  return uploadedAt >= Date.parse(upload.started_at) && uploadedAt <= Date.parse(upload.completed_at) ? uploadedAt : NaN;
}

/** Keep an exact snapshot of branch heads observed by a successful operator retirement. */
async function recordRetirementSnapshot(repository: string): Promise<void> {
  const tag = process.env.RETIRED_TAG;
  const refs = await githubApi(`repos/${repository}/git/matching-refs/heads/release/`) as { ref: string; object: { sha: string } }[];
  if (!Array.isArray(refs)) throw new Error("Unreadable release branch inventory for retirement");
  const heads = refs.map(ref => ({ branch: ref.ref.slice("refs/heads/".length), head: ref.object.sha }))
    .filter(({ branch, head }) => releaseBranchPattern.test(branch) && /^[a-f0-9]{40}$/.test(head)
      && (!tag || sameReleaseTagCoordinate(tag, branch.slice("release/".length))));
  const directory = required("RUNNER_TEMP");
  const removedTag = process.env.REMOVED_TAG;
  const sha = process.env.REMOVED_TAG_SHA;
  if (sha) {
    if (!removedTag || !/^[a-f0-9]{40}$/.test(sha)) throw new Error("Unreadable removed release tag receipt");
    publicationTagRef(removedTag);
    writeFileSync(join(directory, "pm-ops-release-retirement-tag.json"), JSON.stringify({ tag: removedTag, sha }));
  }
  writeFileSync(join(directory, retirementSnapshotFile), JSON.stringify(heads));
}

/** Require the independent operator snapshot to contain this exact branch head. */
async function retirementSnapshotIncludes(repository: string, run: ReleaseRunIdentity, name: string, target: ReleaseBranchHead, api: ReleaseApi): Promise<boolean> {
  const directory = mkdtempSync(join(required("RUNNER_TEMP"), "release-retirement-"));
  let cleanupFailure: { error: unknown } | undefined;
  let downloaded = false;
  let matched = false;
  try {
    try {
      execFileSync("gh", ["run", "download", String(run.id), "--repo", repository, "--name", name, "--dir", directory], { stdio: "pipe" });
      downloaded = true;
    } catch (error) {
      if (await namedRunArtifact(`repos/${repository}`, run, name, api) !== null) throw error;
    }
    if (downloaded) {
      const heads = JSON.parse(readFileSync(join(directory, retirementSnapshotFile), "utf8")) as ReleaseBranchHead[];
      matched = heads.some(entry => entry.branch === target.branch && entry.head === target.head);
    }
  } finally {
    // gh extracts and closes the artifact in its own process before returning.
    try { rmSync(directory, { recursive: true, force: true }); }
    catch (error) {
      console.error("release continuation: could not remove retirement snapshot scratch.");
      cleanupFailure = { error };
    }
  }
  if (cleanupFailure) throw cleanupFailure.error;
  return matched;
}

/** Prove an explicit retirement of the observed head even if there was no active PR. */
async function hasLaterOperatorRetirement(repository: string, workflow: string, target: ReleaseBranchHead, cutoff: number, api: ReleaseApi): Promise<boolean> {
  type RetirementJob = { name: string; conclusion: string; steps?: { name: string; conclusion: string }[] };
  const repo = `repos/${repository}`;
  const workflowFile = encodeURIComponent(workflow.split("/").at(-1)!);
  const runs = await pages<ReleaseRunIdentity>(async path => (await api(path) as { workflow_runs?: ReleaseRunIdentity[] } | null)?.workflow_runs,
    `${repo}/actions/workflows/${workflowFile}/runs?branch=main&event=workflow_dispatch`);
  for (const run of runs) {
    if (run.event !== "workflow_dispatch" || run.head_branch !== "main") continue;
    const runPath = `${repo}/actions/runs/${releasePrNumber(run.id)}`;
    const artifacts = await pages<RunArtifact>(async path => (await api(path) as { artifacts?: RunArtifact[] } | null)?.artifacts,
      `${runPath}/artifacts`);
    const snapshots = artifacts.map(artifact => ({
      artifact, attempt: Number(/^pm-ops-release-retirement-v1-([1-9]\d*)$/.exec(artifact.name)?.[1]),
    })).filter(({ artifact, attempt }) => Number.isSafeInteger(attempt) && attempt <= run.run_attempt
      && artifact.expired === false && artifact.workflow_run?.id === run.id && artifact.workflow_run.head_sha === run.head_sha)
      .sort((a, b) => b.attempt - a.attempt);
    for (const { artifact, attempt } of snapshots) {
      // Downloads select by name, so ambiguous names cannot authorize removal.
      if (artifacts.filter(entry => entry.name === artifact.name).length !== 1) continue;
      const attemptPath = `${runPath}/attempts/${attempt}`;
      const original = attempt === run.run_attempt ? run : await api(attemptPath) as ReleaseRunIdentity | null;
      if (!original || original.id !== run.id || original.run_attempt !== attempt || original.head_sha !== run.head_sha
        || original.event !== "workflow_dispatch" || original.conclusion !== "success"
        || !(Date.parse(original.run_started_at) > cutoff) || !isCallerReleaseRun(original, repository, workflow)) continue;
      const jobs = await pages<RetirementJob>(async path => (await api(path) as { jobs?: RetirementJob[] } | null)?.jobs, `${attemptPath}/jobs`);
      if (!jobs.some(job => job.name.endsWith(" / reconcile") && job.conclusion === "success"
        && job.steps?.some(step => step.name === "Upload operator release retirement" && step.conclusion === "success"))) continue;
      if (await retirementSnapshotIncludes(repository, run, artifact.name, target, api)) return true;
    }
  }
  return false;
}

/** Read a candidate from one historical record without obscuring other retirement evidence. */
function readRetirementRecord(body: string): CandidateReceipt | null {
  try { return parseCandidateReceipt(body, true); } catch { return null; }
}

/** Search exact refresh-journal records, legacy comment and description pairs, and operator snapshots. */
async function hasLaterBranchRetirement(prs: readonly RestPr[], repository: string, workflow: string, tag: string, target: ReleaseBranchHead, cutoff: number,
  api: ReleaseApi): Promise<boolean> {
  if (!Number.isFinite(cutoff)) return false;
  for (const pr of prs) {
    if (pr.state !== "closed") continue;
    for (const { body, created_at } of await workflowCommentRecords(pr, repository, api)) {
      if (!(Date.parse(created_at ?? "") > cutoff)) continue;
      const journal = readRetirementRecord(body);
      const legacy = journal ? null : readRetirementRecord(pr.body ?? "");
      const receipt = journal ?? legacy;
      // A legacy pair can survive a merge that interrupted retirement, but cannot bind to that merge.
      if (!receipt || !(journal ? retirementMatchesState(body, pr) : !pr.merged && pr.body === retiredCandidateBody(receipt, body))) continue;
      const { candidate } = receipt;
      const reason = body.split("\n", 1)[0];
      if (candidate.repository === repository && sameReleaseTagCoordinate(tag, candidate.tag) && candidate.workflow === workflow
        && (reason.startsWith(`Retired unpublished release ${candidate.tag} `) || reason.startsWith(`Retired unpublished release ${candidate.tag}:`))
        && candidate.headSha === pr.head.sha) return true;
    }
  }
  return hasLaterOperatorRetirement(repository, workflow, target, cutoff, api);
}

/** Return the durable ref for this full SHA, so retries preserve the same commit. */
function releaseArchiveRef(branch: string, head: string): string {
  return `refs/heads/archive/${branch}/${head}`;
}

/** Search every tag spelling even when the tag is unreachable from current main. */
async function releaseTagExists(repository: string, coordinate: string, api: ReleaseApi, exclude?: string): Promise<boolean> {
  if (coordinate.includes("-")) {
    // Exact probes cannot enumerate arbitrary leading zeros on a numeric suffix.
    const tags = await pages<{ name: string }>(api, `repos/${repository}/tags`);
    if (tags.some(tag => typeof tag?.name !== "string")) throw new Error("Unreadable release tag inventory");
    return tags.some(({ name }) => name !== exclude && sameReleaseTagCoordinate(coordinate, name));
  }
  for (const tag of releaseTagSpellings(coordinate)) {
    if (tag !== exclude && await api(`repos/${repository}/git/ref/tags/${tag}`) !== null) return true;
  }
  return false;
}

/** Authenticate an already pushed branch against this request's original verified preparation. */
async function admitInitialBranch(repository: string, workflow: string, branch: string, head: string, main: string,
  configDigest: string, expectedHead: string, handoff: string, api: ReleaseApi): Promise<string> {
  const candidate = JSON.parse(readFileSync(join(handoff, "candidate.json"), "utf8")) as ReleaseCandidate;
  const receipt = checkedReceipt({ candidate, artifactId: Number(required("ARTIFACT_ID")) });
  verifyDownloadedReceipt(handoff, receipt);
  const repo = `repos/${repository}`;
  const history = await releaseBranchHistory(repo, main, head, candidate.tag, api);
  const markerFile = await api(`${repo}/contents/.github/pm-release-candidate.json?ref=${head}`) as { encoding?: string; content?: string } | null;
  const stamp = markerFile?.encoding === "base64" && typeof markerFile.content === "string"
    ? JSON.parse(Buffer.from(markerFile.content, "base64").toString("utf8")) : null;
  const preparationMatches = candidate.repository === repository && candidate.workflow === workflow && candidate.configDigest === configDigest
    && candidate.baseSha === main && candidate.headSha === expectedHead && candidate.version === required("NPM_VERSION")
    && candidate.tag === required("RELEASE_TAG") && branch === "release/" + candidate.tag.slice(1)
    && candidate.runId === Number(required("GITHUB_RUN_ID")) && candidate.runAttempt === Number(required("PREPARE_ATTEMPT"))
    && history.botReleaseCommits && history.commitCount === 1 && history.mainAncestor && history.base === main
    && stamp?.schema === 1 && stamp.repository === repository && stamp.baseSha === main && stamp.version === candidate.version
    && stamp.runId === candidate.runId && stamp.runAttempt === candidate.runAttempt && stamp.configDigest === configDigest;
  // Include all authors and bases. An open PR on this ref or a historical PR at this head is not an initial request.
  const prs = await pages<RestPr>(api, `${repo}/pulls?state=all&head=${repository.split("/")[0]}:${branch}`);
  const hasPullRequest = prs.some(pr => pr.state !== "closed" || pr.head?.sha === head || typeof pr.head?.sha !== "string");
  const tagExists = await releaseTagExists(repository, candidate.tag, api);
  const beforeRetirement = preparationMatches && !hasPullRequest && !tagExists
    && await hasLaterBranchRetirement(await releaseBranchPrs(repository, branch, api, { inventory: prs }),
      repository, workflow, candidate.tag, { branch, head }, history.newestCommit, api);
  const liveRef = async (ref: string) => (await api(`${repo}/git/ref/heads/${ref}`) as { object?: { sha: string } } | null)?.object?.sha;
  const decision = decideReceiptTransition([], { operation: "initial-branch", head, expectedHead, preparedBase: main,
    liveHead: await liveRef(branch), liveBase: await liveRef("main"), preparationMatches, hasPullRequest, tagExists, beforeRetirement });
  if (decision.kind === "refuse") throw new Error(decision.reason, { cause: decision });
  return decision.kind;
}

/** Admit a verified orphan and recheck live evidence after the workflow preserves its head. */
async function admitRetiredBranch(repository: string, workflow: string, branch: string, head: string, main: string, confirmArchive: boolean, api: ReleaseApi, preparation?: { head: string; configDigest: string; handoff: string }): Promise<string> {
  const version = releaseBranchPattern.exec(branch)?.[1];
  if (!version || !/^[a-f0-9]{40}$/.test(head) || !/^[a-f0-9]{40}$/.test(main)) throw new Error("Invalid release branch coordinate");
  const ref = `refs/heads/${branch}`;
  const remedy = `git push --force-with-lease=${ref}:${head} origin :${ref}`;
  try {
    const repo = `repos/${repository}`, tag = `v${version}`;
    const archive = releaseArchiveRef(branch, head);
    if (confirmArchive) {
      const readRef = async (target: string) => (await api(`${repo}/git/ref/${target.slice("refs/".length)}`) as { object?: { sha: string } } | null);
      if ((await readRef(archive))?.object?.sha !== head) throw new Error("Release branch archive receipt was not confirmed");
      if (await releaseTagExists(repository, tag, api) || (await readRef(ref))?.object?.sha !== head
        || (await readRef("refs/heads/main"))?.object?.sha !== main) {
        throw new Error("Release branch, main or publication evidence changed before removal");
      }
      const live = await releaseBranchPrs(repository, branch, api, { head });
      if (hasActiveReceiptAtHead(live.map(receiptTransitionFacts), head)) {
        throw new Error("An owned open or merged release PR points to the archived head");
      }
      const receipt = JSON.stringify({ branch, head, archive });
      appendFileSync(required("GITHUB_OUTPUT"), `archive_receipt=${receipt}\n`);
      appendFileSync(required("GITHUB_STEP_SUMMARY"), `Release branch archive receipt: \`${receipt}\`\n`);
      return "";
    }

    if (preparation?.head === head) return await admitInitialBranch(repository, workflow, branch, head, main, preparation.configDigest, preparation.head, preparation.handoff, api);
    const prs = await releaseBranchPrs(repository, branch, api);
    const request = { operation: "retired-branch" as const, branch, head, verifiedRetirement: await retiredReuseVerified(prs, head, repository, api),
      botReleaseCommits: false, commitCount: 0, mainAncestor: false, tagExists: false, beforeRetirement: false };
    const initial = decideReceiptTransition(prs.map(receiptTransitionFacts), request);
    if (initial.kind === "allow") return initial.kind;
    const history = await releaseBranchHistory(repo, main, head, tag, api);
    const preparedAt = history.botReleaseCommits ? await preparedOrphanTime(repository, workflow, head, history.base, api) : NaN;
    const beforeRetirement = await hasLaterBranchRetirement(prs, repository, workflow, tag, { branch, head }, Math.max(history.newestCommit, preparedAt), api);
    const evidence = { ...request, botReleaseCommits: history.botReleaseCommits && Number.isFinite(preparedAt), commitCount: history.commitCount,
      mainAncestor: history.mainAncestor, tagExists: await releaseTagExists(repository, tag, api), beforeRetirement };
    const decision = decideReceiptTransition(prs.map(receiptTransitionFacts), evidence);
    if (decision.kind !== "archive") throw new Error("Release branch archive was not admitted");

    return `${decision.kind} ${archive}`;
  } catch (cause) {
    const message = `Unverified retired release branch ${branch} at ${head}. After reviewing and preserving the head, run \`${remedy}\` from the caller checkout, then rerun Daily Release. ${String(cause)}`;
    process.stderr.write(`::error::${message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}\n`);
    throw new Error(message, { cause });
  }
}

/** Disarm an exact live PR and confirm the same open, unmerged head before writing retirement. */
async function disableRetirementAutoMerge(pr: RestPr, repository: string, receiptHead: string, api: ReleaseApi): Promise<RestPr> {
  const live = await checkCandidateState(pr, repository, api);
  const facts = [{ ...receiptTransitionFacts(live), receiptHead }];
  if (decideReceiptTransition(facts, { operation: "effect", action: "disable-auto" }).kind !== "allow") return live;
  execFileSync("gh", ["pr", "merge", String(releasePrNumber(live.number)), "--repo", repository, "--disable-auto"], { stdio: "inherit" });
  return checkCandidateState(live, repository, api, true);
}

/** Re-read the retired head before closing and verify the outcome before admitting new work. */
async function closeRetiredCandidate(pr: RestPr, repository: string, retirement: string, api: ReleaseApi, journal: string | null | undefined,
  assertSuccessor?: () => Promise<void>, retirementCheck?: RetirementCheck): Promise<void> {
  const path = `repos/${repository}/pulls/${pr.number}`;
  const sameHead = (live: RestPr) => ownsContinuationPr(identity(live), repository, "main")
    && live.head.ref === pr.head.ref && live.head.sha === pr.head.sha && !live.merged;
  if (assertSuccessor) await assertSuccessor();
  let lease: PushLease = "none", journalConfirmed = false;
  if (journal || retirementCheck) {
    const comments = await workflowCommentRecords(pr, repository, api);
    if (retirementCheck) lease = await assertRetirementLease(pr, repository, comments, retirementCheck.checkedAt, api, retirement, retirementCheck.requireExpiredLease);
    if (journal) journalConfirmed = comments.some(comment => comment.body === retirement);
  }
  const live = await api(path) as RestPr;
  const decision = decideReceiptTransition([{ ...receiptTransitionFacts(live), receiptHead: pr.head.sha, lease }],
    { operation: "effect", action: "close", retirementConfirmed: journal ? journalConfirmed : live.body === retirement });
  if (!sameHead(live) || (retirementCheck?.requireDisabled && live.auto_merge !== null) || decision.kind !== "allow") {
    throw new Error(decision.kind === "refuse" && decision.reason === retirementNotConfirmed
      ? decision.reason : "Release head changed before retirement closure");
  }
  await api(path, "PATCH", { state: "closed" });
  const closed = await api(path) as RestPr;
  if (!sameHead(closed) || closed.state !== "closed"
    || (journal ? await retiredBranchBody(closed, repository, api) : closed.body) !== retirement) {
    throw new Error("Operator retirement closure was not confirmed. Retry retire-unpublished if the staged head changed.");
  }
  if (assertSuccessor) await assertSuccessor();
}

/** Convert authoritative REST fields to the shared ownership and identity contract. */
function identity(pr: RestPr): ContinuationPr {
  return { number: pr.number, author: pr.user?.login ?? "", repository: pr.base.repo.full_name,
    headRepository: pr.head.repo?.full_name ?? "", base: pr.base.ref, branch: pr.head.ref, head: pr.head.sha,
    state: pr.state, merged: pr.merged, mergedSha: pr.merge_commit_sha };
}

/** Follow a tag ref to its commit, with a bound on annotated tag indirection. */
export async function tagObjectCommit(api: ReleaseApi, repository: string, ref: { object: { type: string; sha: string } | null }): Promise<string> {
  let target = ref.object;
  for (let depth = 0; depth < 10 && target; depth++) {
    if (target.type === "commit") return target.sha;
    if (target.type !== "tag") break;
    const annotated = await api(`repos/${repository}/git/tags/${target.sha}`) as typeof ref | null;
    target = annotated?.object ?? null;
  }
  throw new Error("Unreadable release tag target. Inspect the ref before retrying.");
}

/** Read only the requested ref, without peeling annotations or accepting an equivalent spelling. */
async function readExactReleaseTag(api: ReleaseApi, repository: string, tag: string) {
  return await api(`repos/${repository}/git/ref/tags/${tag}`) as { ref?: string; object: { type: string; sha: string } } | null;
}

/** Resolve absence only if alternate spellings of the coordinate are absent too. */
async function readReleaseTag(api: ReleaseApi, repository: string, tag: string) {
  const ref = await readExactReleaseTag(api, repository, tag);
  if (!ref && await releaseTagExists(repository, tag, api, tag)) {
    throw new Error(`An equivalent Git tag already exists for ${tag}. Reconcile publication for the existing tag.`);
  }
  return ref;
}

/** Resolve annotated tags to a commit and reject missing, cyclic or excessive indirection. */
async function tagCommit(api: ReleaseApi, repository: string, tag: string): Promise<string | null> {
  const ref = await readReleaseTag(api, repository, tag);
  return ref ? tagObjectCommit(api, repository, ref) : null;
}

/** Calendar day used identically for npm times, GitHub publication dates and the daily cap. */
function day(value: string, timezone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(value));
}

/** Read public registry JSON without npm configuration; only an authoritative 404 means absence. */
export async function registryJson(path: string): Promise<unknown> {
  const response = await fetch(`https://registry.npmjs.org/${path}`, { signal: AbortSignal.timeout(30_000), cache: "no-store" });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Registry evidence unavailable: ${response.status}`);
  const data: unknown = await response.json();
  if (data === null) throw new Error("Registry evidence unavailable: empty JSON response");
  return data;
}

/** Authenticate registry provenance and bind every source field before reconciliation. */
async function registryProof(c: ReleaseCandidate, merged: string, readRegistry: (path: string) => Promise<unknown>, signerWorkflow: string, api: ReleaseApi, verify?: typeof verifySigstoreBundle): Promise<{ state: ContinuationEvidence["registry"]; signerWorkflow?: string }> {
  const metadata = await readRegistry(`${encodeURIComponent(c.packageName)}/${c.version}`) as { dist: { integrity: string; attestations?: { url: string } } } | null;
  if (!metadata) return { state: "absent" };
  const url = metadata.dist.attestations?.url;
  if (metadata.dist.integrity !== c.packageIntegrity || !url?.startsWith("https://registry.npmjs.org/")) return { state: "unverified" };
  const envelope = await readRegistry(url.slice("https://registry.npmjs.org/".length));
  if (!verify) ensureReleaseRuntime();
  const identity: ProvenanceIdentity = publicationIdentity(envelope, { repository: c.repository, workflow: c.workflow, ref: "refs/heads/" + c.defaultBranch, commit: merged, integrity: c.packageIntegrity, signerWorkflow }, c.tag);
  identity.signerWorkflow = await originalPublicationSigner(envelope, identity, api);
  return { state: await verifyRegistryProvenance(envelope, identity, verify) ? "verified" : "unverified", signerWorkflow: identity.signerWorkflow };
}

/** Normalize documented workflow identities without accepting a foreign repository or ref. */
export function normalizeWorkflowPath(path: string, repository: string, branch: string, sha: string): string {
  const [location, ref, extra] = path.split("@");
  const local = location.startsWith(repository + "/") ? location.slice(repository.length + 1) : location;
  if (extra !== undefined || !/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(local)
    || (ref !== undefined && ![branch, "refs/heads/" + branch, sha].includes(ref))) throw new Error("Untrusted preparation workflow path or ref");
  return local;
}

/** Bind preparation evidence to its unique job in the recorded attempt. */
async function preparationJob(api: ReleaseApi, repository: string, c: Pick<ReleaseCandidate, "runId" | "runAttempt" | "baseSha">) {
  type PrepareJob = { name: string; status: string; conclusion: string | null; run_id: number; head_sha: string;
    steps?: { name: string; conclusion: string; started_at: string; completed_at: string }[] };
  let expected: number | null = null;
  const jobs = await pages<PrepareJob>(async path => {
    const data = await api(path) as { total_count: number; jobs: unknown[] } | null;
    if (!data || !Number.isSafeInteger(data.total_count) || data.total_count < 0 || (expected !== null && data.total_count !== expected)) throw new Error("Unreadable preparation job count");
    expected = data.total_count;
    return data.jobs;
  }, "repos/" + repository + "/actions/runs/" + c.runId + "/attempts/" + c.runAttempt + "/jobs");
  const prepare = jobs.filter(job => job.name === "prepare" || job.name.endsWith(" / prepare"));
  if (jobs.length !== expected || prepare.length !== 1) throw new Error("Missing, truncated or ambiguous preparation job proof");
  if (prepare[0].run_id !== c.runId || prepare[0].head_sha !== c.baseSha) throw new Error("Preparation job identity changed");
  return prepare[0];
}

/** Use the prepare conclusion independently of later job and run outcomes. */
async function preparationConclusion(api: ReleaseApi, repository: string, c: ReleaseCandidate): Promise<string> {
  const prepare = await preparationJob(api, repository, c);
  return prepare.status === "completed" ? prepare.conclusion ?? "" : "";
}

/** Bind the signer to GitHub's executing reusable job ref, independently of preparation tools. */
export function publishingSignerWorkflow(workflowRef: string, selfPublicationTag?: string): string {
  if (selfPublicationTag && workflowRef === "unbraind/pm-ops/.github/workflows/daily-release.yml@" + publicationTagRef(selfPublicationTag)) return workflowRef;
  if (!/^unbraind\/pm-ops\/\.github\/workflows\/daily-release\.yml@(refs\/heads\/main|[a-f0-9]{40})$/.test(workflowRef)) {
    throw new Error("Untrusted publishing job workflow ref");
  }
  return workflowRef;
}

/** Diagnose a pending protected PR from freshly read exact-head evidence, never remembered approval. */
export async function releaseWaitReason(number: number, head: string, repository: string, api: ReleaseApi = githubApi,
  proof: () => { states?: string[]; runs?: string[]; failures?: string[] } = () => requiredProtection(number, head, undefined, true)): Promise<string> {
  const pr = await api(`repos/${repository}/pulls/${number}`) as RestPr & { mergeable_state: string };
  if (!ownsContinuationPr(identity(pr), repository, "main") || pr.head.sha !== head || pr.state !== "open") throw new Error("Release diagnosis head or ownership changed");
  const state = pr.mergeable_state.toUpperCase();
  if (state === "BEHIND") return "BEHIND: update the release branch to satisfy strict up-to-date protection.";
  if (state === "DIRTY") return "DIRTY: regenerate the release metadata to resolve merge conflicts.";
  const required = proof(), eligible = new Set(required.runs);
  if (required.failures?.length) return "failing: " + required.failures.join(", ");
  const runs = await pages<{ id: number; head_sha: string; event: string; status: string; conclusion: string | null; html_url: string }>(async path => {
    const data = await api(path) as { workflow_runs: unknown[] }; return data.workflow_runs;
  }, `repos/${repository}/actions/runs?head_sha=${head}`);
  const waiting = runs.filter(run => eligible.has(String(run.id)) && run.head_sha === head && run.event === "pull_request"
    && (run.status === "waiting" || run.status === "action_required" || run.conclusion === "action_required"));
  if (waiting.length) return "awaiting workflow approval: " + waiting.map(run => run.html_url).join(", ");
  const settings = state === "CLEAN" && pr.auto_merge === null
    ? await api(`repos/${repository}`) as { allow_squash_merge?: boolean } | null : null;
  const decision = decideReceiptTransition([{ ...receiptTransitionFacts(pr), receiptHead: head }], {
    operation: "diagnose-squash", state, checks: required.states ?? [], squashAllowed: settings?.allow_squash_merge,
  });
  if (decision.kind === "refuse") throw new Error(`Release PR #${number}: ${decision.reason}`);
  return `still settling (merge state: ${state}): inspect required checks and review decisions.`;
}

/** Find the latest candidate-bound attempt using both the recorded and GitHub comment times. */
function latestPublicationAttempt(comments: WorkflowComment[], c: ReleaseCandidate): number | undefined {
  if (comments.length === 0) return undefined;
  const digest = releaseDigest(JSON.stringify(c));
  let latest = -Infinity;
  for (const comment of comments) {
    try {
      if (!comment.body.endsWith("\n-->")) throw new Error("Incomplete attempt receipt");
      const record = JSON.parse(comment.body.slice(attemptMarker.length, -4)) as { candidate: string; attemptedAt: string };
      const recordedAt = Date.parse(record.attemptedAt), createdAt = Date.parse(comment.created_at ?? "");
      if (record.candidate !== digest || !Number.isFinite(recordedAt) || new Date(recordedAt).toISOString() !== record.attemptedAt
        || !Number.isFinite(createdAt)) {
        throw new Error("Attempt identity or timestamp disagrees");
      }
      latest = Math.max(latest, recordedAt, createdAt);
    } catch (cause) {
      throw new Error("Operator retirement refused because the publication journal is ambiguous. Verify the attempt identity and timestamp before retrying.", { cause });
    }
  }
  return latest;
}

/** Bind retries to the exact candidate and workflow run attempt admitted by the first call. */
function publicationAttemptIdentity(receipt: CandidateReceipt, pr: RestPr) {
  return { candidate: releaseDigest(JSON.stringify(receipt.candidate)), commit: pr.merge_commit_sha,
    runId: required("GITHUB_RUN_ID"), runAttempt: required("GITHUB_RUN_ATTEMPT") };
}

/** Persist the attempt immediately before the workflow can call npm publish. */
async function recordPublicationAttempt(repository: string, pr: RestPr, receipt: CandidateReceipt): Promise<void> {
  const identity = publicationAttemptIdentity(receipt, pr);
  const attemptedAt = new Date(Date.now()).toISOString();
  await githubApi(`repos/${repository}/issues/${pr.number}/comments`, "POST", {
    body: `${attemptMarker}${JSON.stringify({ ...identity, attemptedAt })}\n-->`,
  });
}

/** Recheck the active merged receipt but never grant first-attempt admission from an older run's journal. */
async function retryPublicationAttempt(receipt: CandidateReceipt, options: {
  repository: string; workflow: string; configDigest: string; triggerSha: string; retireUnpublished: boolean;
}): Promise<void> {
  const { repository, workflow } = options;
  const c = receipt.candidate;
  const refusal = "Publish retry is not admitted by the active same-run attempt journal";
  const pr = await githubApi(`repos/${repository}/pulls/${releasePrNumber(required("RELEASE_PR_NUMBER"))}`) as RestPr;
  if (options.retireUnpublished || !c.npmPublish || c.repository !== repository || c.workflow !== workflow
    || c.configDigest !== options.configDigest || !ownsContinuationPr(identity(pr), repository, "main")
    || pr.state !== "closed" || decideReceiptTransition([{ ...receiptTransitionFacts(pr), receiptHead: c.headSha }],
      { operation: "effect", action: "dispatch", commit: options.triggerSha }).kind !== "allow") throw new Error(refusal);

  const comments = await workflowComments(pr, repository, githubApi);
  const selected = selectFromJournal(pr, repository, workflow, comments, false);
  if (JSON.stringify(selected.receipt) !== JSON.stringify(receipt) || comments.some(body => body.startsWith(postHookMarker))
    || tagRemovalJournal(pr, receipt, comments).pending) throw new Error(refusal);
  const expected = publicationAttemptIdentity(receipt, pr);
  const attempts = comments.filter(body => body.startsWith(attemptMarker));
  if (attempts.length === 0 || !attempts.every(body => {
    if (!body.endsWith("\n-->")) return false;
    const record = JSON.parse(body.slice(attemptMarker.length, -4)) as typeof expected;
    return record.candidate === expected.candidate && record.commit === expected.commit
      && record.runId === expected.runId && record.runAttempt === expected.runAttempt;
  })) throw new Error(refusal);
  await checkCandidateState(pr, repository, githubApi);
  await recordPublicationAttempt(repository, pr, receipt);
}

/** Return whether a tag is referenced, or the PR number whose fork evidence is unreadable. */
async function releaseTagReferenced(repo: string, tag: string, main: string, api: ReleaseApi): Promise<boolean | number> {
  const token = new RegExp(`(?<![\\w.-])${tag.replaceAll(".", "\\.")}(?:(?![\\w.-])|(?=\\.(?:\\s|$)))`);
  type Pull = { number: number; title: string; body: string | null; head: RestPr["head"]; base: { ref: string } };
  const pulls = await pages<Pull>(api, `${repo}/pulls?state=open`);
  const commits = new Map<string, number | undefined>([[main, undefined]]);
  for (const pr of pulls) {
    if (typeof pr?.title !== "string" || (pr.body !== null && typeof pr.body !== "string")
      || typeof pr.head?.ref !== "string" || typeof pr.base?.ref !== "string" || !/^[a-f0-9]{40}$/.test(pr.head.sha)) {
      throw new Error("Unreadable pull request inventory for orphan tag retirement");
    }
    if ([pr.title, pr.body ?? "", pr.head.ref, pr.base.ref].some(text => token.test(text))) return true;
    if ("repos/" + pr.head.repo?.full_name !== repo) commits.set(pr.head.sha, releasePrNumber(pr.number));
    else if (!commits.has(pr.head.sha)) commits.set(pr.head.sha, undefined);
  }
  for (const [commit, forkPr] of commits) {
    const directory = `${repo}/contents/.github/workflows`;
    const entries = await api(`${directory}?ref=${commit}`) as { name: string; type: string }[] | null;
    if (entries === null) {
      if (forkPr !== undefined) return forkPr;
      continue;
    }
    if (!Array.isArray(entries) || entries.length >= 1_000 || entries.some(entry => typeof entry?.name !== "string")) {
      throw new Error("Unreadable workflow pin inventory for orphan tag retirement");
    }
    for (const entry of entries.filter(({ name }) => /\.ya?ml$/i.test(name))) {
      if (entry.type !== "file") throw new Error("Unreadable workflow pin for orphan tag retirement");
      const file = await api(`${directory}/${encodeURIComponent(entry.name)}?ref=${commit}`) as { encoding?: string; content?: string } | null;
      if (file?.encoding !== "base64" || typeof file.content !== "string") throw new Error("Unreadable workflow pin for orphan tag retirement");
      if (token.test(Buffer.from(file.content, "base64").toString("utf8"))) return true;
    }
  }
  return false;
}

/** Bind the tag to the prepared squash and prove that merge is still on main. */
async function isPreparedMergeOnMain(repo: string, c: ReleaseCandidate, sha: string, main: string, api: ReleaseApi): Promise<boolean> {
  const merge = await api(`${repo}/git/commits/${sha}`) as { tree?: { sha: string }; parents?: { sha: string }[] } | null;
  if (merge?.tree?.sha !== c.tree || merge.parents?.length !== 1 || merge.parents[0].sha !== c.baseSha) return false;
  if (sha === main) return true;
  const comparison = await api(`${repo}/compare/${sha}...${main}?per_page=1`) as { status: string; merge_base_commit?: { sha: string } } | null;
  return comparison?.status === "ahead" && comparison.merge_base_commit?.sha === sha;
}

/** Require a finished, settled tag dispatch history, even if npm never got an attempt. */
async function tagDispatchSettled(repo: string, tag: string, mergedAt: string | null | undefined, checkedAt: number, api: ReleaseApi): Promise<boolean> {
  if (!(checkedAt > Date.parse(mergedAt ?? "") + publicationSettleMs)) return false;
  const runs = await pages<{ status: string; updated_at: string }>(async path =>
    (await api(path) as { workflow_runs?: unknown } | null)?.workflow_runs,
    `${repo}/actions/runs?branch=${encodeURIComponent(tag)}&event=workflow_dispatch`);
  return runs.every(run => run?.status === "completed" && checkedAt > Date.parse(run.updated_at) + publicationSettleMs);
}

/** The exact-tag lookup permits only a GitHub 404 to prove absence. */
async function retirementReleaseAtTag(repo: string, tag: string, api: ReleaseApi): Promise<unknown> {
  return await api(`${repo}/releases/tags/${tag}`);
}

/** Read the complete release inventory because the exact-tag endpoint can omit drafts. */
async function retirementReleaseInventory(repo: string, tag: string, api: ReleaseApi) {
  const releases = await pages<{ tag_name: string }>(api, repo + "/releases");
  if (releases.some(entry => typeof entry?.tag_name !== "string")) throw new Error("Unreadable GitHub Release inventory for orphan tag retirement");
  return releases.find(entry => sameReleaseTagCoordinate(tag, entry.tag_name)) ?? null;
}

/** Check the exact npm version without treating registry failures as absence. */
async function retirementRegistry(c: ReleaseCandidate, readRegistry: typeof registryJson): Promise<RetirementEvidence["registry"]> {
  try {
    return await readRegistry(`${encodeURIComponent(c.packageName)}/${c.version}`) === null ? "absent" : "present";
  } catch (cause) {
    throw new Error("Operator retirement refused because the npm registry check failed. Rerun retirement when the exact version can be checked.", { cause });
  }
}

/** Check exact-head cancellation and live publication absence independently of the preparation artifact. */
async function inspectUnpublishedRetirement(pr: RestPr, c: ReleaseCandidate, options: { repository: string; workflow: string; requireUntouched?: boolean },
  defaultBranch: string, main: string, api: ReleaseApi, readRegistry: typeof registryJson, retirement?: string,
  tagRemoval?: Pick<RetirementEvidence, "pendingTagRemoval" | "confirmedTagAbsence">
): Promise<Exclude<RetirementDecision, { kind: "refuse" }>> {
  const repo = `repos/${options.repository}`;
  const ref = await readReleaseTag(api, options.repository, c.tag);
  const tagSha = ref ? ref.object?.sha ?? "present" : null;
  let release = await retirementReleaseAtTag(repo, c.tag, api);
  const comments = await workflowCommentRecords(pr, options.repository, api);
  if (comments.some(comment => comment.body.startsWith(postHookMarker))) {
    throw new Error("Operator retirement refused because a post-release hook journal exists. Verify the hook outcome and reconcile publication.");
  }
  const lastAttemptAt = latestPublicationAttempt(comments.filter(comment => comment.body.startsWith(attemptMarker)), c);
  if (options.requireUntouched && (lastAttemptAt !== undefined || tagSha !== null || release !== null
    || await retirementReleaseInventory(repo, c.tag, api) !== null)) {
    throw new Error("Heading-day retirement requires untouched publication intent.");
  }
  let registry: RetirementEvidence["registry"] = "absent";
  let retirementTiming: RetirementEvidence["retirementTiming"];
  // A response arriving after the settle window cannot make an early request fresh.
  const registryCheckedAt = Date.now();
  if (c.npmPublish) {
    registry = await retirementRegistry(c, readRegistry);
    if (lastAttemptAt !== undefined) retirementTiming = { lastAttemptAt, registryCheckedAt };
  }
  let orphanTag: RetirementEvidence["orphanTag"];
  const possibleOrphan = tagSha === null ? tagRemoval?.pendingTagRemoval
    : ref?.ref === publicationTagRef(c.tag) && ref.object?.type === "commit" ? tagSha : undefined;
  if (!retirement && c.npmPublish && pr.merged && pr.state === "closed" && possibleOrphan
    && /^[a-f0-9]{40}$/.test(possibleOrphan) && possibleOrphan === pr.merge_commit_sha && registry === "absent" && release === null) {
    release = await retirementReleaseInventory(repo, c.tag, api);
    const settled = !release && await tagDispatchSettled(repo, c.tag, pr.merged_at, registryCheckedAt, api);
    if (await isPreparedMergeOnMain(repo, c, possibleOrphan, main, api)) {
      const references = settled && tagSha !== null && !await releaseTagExists(options.repository, c.tag, api, c.tag)
        ? await releaseTagReferenced(repo, c.tag, main, api) : true;
      orphanTag = { sha: possibleOrphan, settled, unreferenced: references === false,
        unreadablePr: typeof references === "number" ? references : undefined };
    }
  }
  const decision = decideUnpublishedRetirement(c, { ...options, defaultBranch, retireUnpublished: true, pr: identity(pr),
    receiptState: retirement ? "retired" : "active", registry, attempted: lastAttemptAt !== undefined, retirementTiming, tagSha, orphanTag, ...tagRemoval,
    releaseSha: release !== null ? tagSha ?? "present" : null });
  if (decision.kind === "refuse") throw new Error(decision.reason);
  return decision;
}

/** Re-read live planning metadata and registry provenance; execution separately binds downloaded bytes. */
export async function inspectCandidate(receipt: CandidateReceipt, options: {
  repository: string; triggerSha: string; workflow: string; publishingWorkflowRef: string; configDigest: string; timezone: string; now: string; retireUnpublished?: boolean; recoverExpiredRefresh?: boolean; prNumber?: number;
}, api: ReleaseApi = githubApi, readRegistry = registryJson,
checks: (number: number, head: string) => { states: string[]; review: string } = requiredProtection,
verify?: typeof verifySigstoreBundle): Promise<{ action: ContinuationAction; pr: RestPr; mainSha: string; toolsSha: string; signerWorkflow: string; journal: string | null; expiredRefresh?: true; lease?: PushLease; retirement?: string; removeTag?: RemovedReleaseTag; recoveredTag?: RemovedReleaseTag; mergedHeadingDay?: string }> {
  const c = receipt.candidate;
  const configChanged = c.configDigest !== options.configDigest;
  validateReleaseCandidate(c);
  const repo = `repos/${options.repository}`;
  const metadata = await api(repo) as { default_branch: string };
  if (options.prNumber !== undefined && (!Number.isSafeInteger(options.prNumber) || options.prNumber < 1)) throw new Error("Invalid candidate PR number");
  const pulls = options.prNumber === undefined ? await discoverCandidatePrs(options.repository, metadata.default_branch, api, options.retireUnpublished ? "operator" : "active", options.workflow)
    : [await api(`${repo}/pulls/${options.prNumber}`) as RestPr];
  const finishRecordedRetirement = options.retireUnpublished || (options.recoverExpiredRefresh && expiredRefreshRetirementReason(c)) || false;
  const includeClosedRetirement = options.retireUnpublished === true && options.prNumber !== undefined;
  const matching: RestPr[] = [];
  for (const pr of pulls) {
    if (!ownsContinuationPr(identity(pr), options.repository, metadata.default_branch)) continue;
    const selected = await selectCandidate(pr, options.repository, options.workflow, api, finishRecordedRetirement, includeClosedRetirement);
    if (selected.receipt?.artifactId === receipt.artifactId) matching.push(pr);
  }
  if (matching.length !== 1) throw new Error("Candidate PR receipt is missing or duplicated");
  const latest = await api(`${repo}/pulls/${matching[0].number}`) as RestPr;
  const commentsAtHead = await workflowCommentRecords(latest, options.repository, api);
  const selected = selectFromJournal(latest, options.repository, options.workflow, commentsAtHead.map(comment => comment.body), finishRecordedRetirement, options.retireUnpublished === true, includeClosedRetirement);
  if (JSON.stringify(selected.receipt) !== JSON.stringify(receipt)) throw new Error("Candidate receipt changed during reconciliation");
  const pr = selected.journal ? await checkCandidateState(latest, options.repository, api) : latest;
  const main = await api(`${repo}/git/ref/heads/${metadata.default_branch}`) as { object: { sha: string } };
  const isResumeRun = process.env.GITHUB_REF?.startsWith("refs/tags/");
  const recovery = { pr, mainSha: main.object.sha, toolsSha: c.toolsSha ?? c.baseSha, signerWorkflow: "", journal: selected.journal, retirement: selected.retirement };
  const removalJournal = tagRemovalJournal(pr, receipt, commentsAtHead.map(comment => comment.body));
  if (options.retireUnpublished === true) {
    if (isResumeRun) throw new Error("Tag dispatch cannot retire intent. Retry reconciliation on main.");
    const plan = await inspectUnpublishedRetirement(pr, c, options, metadata.default_branch, main.object.sha, api, readRegistry, selected.retirement,
      { pendingTagRemoval: removalJournal.pending, confirmedTagAbsence: removalJournal.absent });
    return { ...recovery, action: plan.kind, ...(plan.kind === "retire" ? { removeTag: plan.removeTag, recoveredTag: plan.recoveredTag } : {}) };
  }
  if (removalJournal.pending) throw new Error("An orphan tag retirement is pending. Retry retire-unpublished on current main.");
  const readArtifact = async () => await api(`${repo}/actions/artifacts/${receipt.artifactId}`) as { expired: boolean; workflow_run: { id: number }; name: string } | null;
  let earlyArtifact: Awaited<ReturnType<typeof readArtifact>> | undefined;
  if (options.recoverExpiredRefresh && !isResumeRun && pr.state === "open" && !pr.merged && selected.intent && !selected.pushed
    && selected.intent.next.candidate.headSha !== pr.head.sha) {
    earlyArtifact = await readArtifact();
    if (earlyArtifact === null || earlyArtifact.expired === true) {
      const currentMain = options.triggerSha === main.object.sha;
      const lease = currentMain
        ? await readPushLease(pr, options.repository, await workflowCommentRecords(pr, options.repository, api), Date.parse(options.now), api)
        : undefined;
      const decision = decideReceiptTransition([{ ...receiptTransitionFacts(pr), lease, artifact: "missing" }], {
        operation: "recover-expired-artifact", currentMain, reason: expiredRefreshRetirementReason(c),
      });
      if (decision.kind === "retire") {
        const plan = await inspectUnpublishedRetirement(pr, c, options, metadata.default_branch, main.object.sha, api, readRegistry, selected.retirement);
        return { ...recovery, action: plan.kind, expiredRefresh: true };
      }
      if (decision.kind !== "leader") return { ...recovery, action: "wait-refresh" };
    }
  }
  if (selected.retirement) throw new Error("Unpublished release retirement was recorded before closure. Retry retire-unpublished.");
  const run = await api(`${repo}/actions/runs/${c.runId}/attempts/${c.runAttempt}`) as {
    repository: { full_name: string }; head_branch: string; head_sha: string; path: string; event: string; run_attempt: number; created_at?: string; referenced_workflows?: { path: string; sha: string }[];
  } | null;
  if (!run) throw new Error("Untrusted or expired preparation artifact: preparation run is unavailable");
  const toolsSha = callerToolsCommit(run, options.repository, c.baseSha, c.toolsSha);
  if (!toolsSha) throw new Error("Trusted release tools commit is missing or changed");
  if (isResumeRun && (process.env.GITHUB_REF !== publicationTagRef(c.tag) || process.env.PUBLICATION_COMMIT !== options.triggerSha || !pr.merged || pr.merge_commit_sha !== options.triggerSha || configChanged)) {
    throw new Error("Exact-commit dispatch no longer matches the active release. Retry reconciliation on main.");
  }
  let signerWorkflow = publishingSignerWorkflow(options.publishingWorkflowRef, isResumeRun && options.repository === "unbraind/pm-ops" ? c.tag : undefined);
  const tools = await api("repos/unbraind/pm-ops/contents/package.json?ref=" + toolsSha) as { content: string } | null;
  if (!tools) throw new Error("Trusted release tools package is unavailable");
  const toolsPackage = JSON.parse(Buffer.from(tools.content, "base64").toString("utf8")) as { name: string; version: string };
  if (toolsPackage.name !== "pm-ops" || toolsPackage.version !== c.opsVersion) throw new Error("Trusted release tools version changed");
  const prepared = await preparationConclusion(api, options.repository, c);
  const artifact = earlyArtifact === undefined ? await readArtifact() : earlyArtifact;
  const merged = pr.merged ? await api(`${repo}/git/commits/${pr.merge_commit_sha}`) as SquashCommit | null : null;
  const project = requiredProjectPath();
  const rust = process.env.IS_RUST === "true";
  const source = pr.merged && !configChanged ? await api(`${repo}/contents/${project ? project + "/" : ""}${rust ? "Cargo.toml" : "package.json"}?ref=${pr.merge_commit_sha}`) as { content: string } : null;
  if (pr.merged && !configChanged && !source) throw new Error("Merged package version proof is unreadable");
  const text = source ? Buffer.from(source.content, "base64").toString("utf8") : "";
  const pkg = text && !rust ? JSON.parse(text) as { version: string; name: string } : null;
  if (pkg && pkg.name !== c.packageName) throw new Error("Merged package name changed");
  const version = source ? rust ? cargoPackageVersion(text) : pkg!.version : c.version;
  const protection = pr.merged && !configChanged ? checks(pr.number, c.headSha) : { states: [], review: "" };
  const tagSha = pr.merged || configChanged ? await tagCommit(api, options.repository, c.tag) : null;
  if (isResumeRun && tagSha !== options.triggerSha) throw new Error("Publication tag moved or disappeared. Inspect the tag and retry reconciliation on main.");
  const release = pr.merged || configChanged ? await api(`${repo}/releases/tags/${c.tag}`) as { tag_name: string; draft: boolean } | null : null;
  if (release && (release.tag_name !== c.tag || release.draft || !tagSha)) throw new Error("GitHub Release identity disagrees");
  let registry: ContinuationEvidence["registry"];
  if (configChanged && c.npmPublish) registry = await readRegistry(`${encodeURIComponent(c.packageName)}/${c.version}`) === null ? "absent" : "unverified";
  else if (pr.merged && c.npmPublish) {
    const published = await registryProof(c, pr.merge_commit_sha!, readRegistry, signerWorkflow, api, verify);
    registry = published.state;
    signerWorkflow = published.signerWorkflow ?? signerWorkflow;
  } else registry = tagSha ? "verified" : "absent";
  let registryPredatesPreparation = false;
  if (pr.merged && !configChanged && c.npmPublish && registry === "unverified") {
    const history = await readRegistry(encodeURIComponent(c.packageName)) as { time?: Record<string, string> } | null;
    const published = history?.time?.[c.version];
    // Missing or invalid timestamps never authorize retirement of ambiguous publication.
    registryPredatesPreparation = typeof published === "string" && typeof run.created_at === "string"
      && Date.parse(published) < Date.parse(run.created_at);
  }
  const comments = pr.merged || configChanged ? await workflowComments(pr, options.repository, api) : [];
  const attempts = comments.filter(comment => comment.startsWith(attemptMarker))
    .map(comment => JSON.parse(comment.slice(attemptMarker.length, -4)) as { candidate: string });
  if (attempts.some(attempt => attempt.candidate !== releaseDigest(JSON.stringify(c)))) throw new Error("Publication attempt identity disagrees; operator reconciliation is required");
  const attempted = attempts.length !== 0 || comments.some(comment => comment.startsWith(postHookMarker));
  let publishedToday = false;
  if (pr.merged && !configChanged && (registry === "absent" || (!c.npmPublish && !release))) {
    const today = day(options.now, options.timezone);
    const releases = await pages<{ published_at: string | null }>(api, `${repo}/releases`);
    publishedToday = releases.some(item => item.published_at && day(item.published_at, options.timezone) === today);
    if (c.npmPublish) {
      const pkg = await readRegistry(encodeURIComponent(c.packageName)) as { time: Record<string, string> } | null;
      if (pkg && (!pkg.time || typeof pkg.time !== "object" || Array.isArray(pkg.time))) throw new Error("Unreadable registry publication history");
      publishedToday ||= Object.entries(pkg?.time ?? {}).some(([key, value]) => !["created", "modified", c.version].includes(key) && day(value, options.timezone) === today);
    }
  }
  const advanced = pr.merged && main.object.sha !== pr.merge_commit_sha;
  let mergeIsAncestorOfMain = false;
  if (advanced && !configChanged && registry === "absent") {
    const comparison = await api(`${repo}/compare/${pr.merge_commit_sha}...${main.object.sha}?per_page=1`) as { status: string; merge_base_commit?: { sha: string } } | null;
    mergeIsAncestorOfMain = comparison?.status === "ahead" && comparison.merge_base_commit?.sha === pr.merge_commit_sha;
  }
  const action = decideReleaseContinuation(c, { ...options, mergeIsAncestorOfMain, defaultBranch: metadata.default_branch, mainSha: main.object.sha, pr: identity(pr),
    run: { repository: run.repository.full_name, branch: run.head_branch, sha: run.head_sha, workflow: normalizeWorkflowPath(run.path, options.repository, metadata.default_branch, c.baseSha), event: run.event, conclusion: prepared, attempt: run.run_attempt },
    artifactAvailable: artifact?.expired === false && artifact.workflow_run?.id === c.runId && artifact.name === `verified-daily-release-${c.headSha}`,
    mergedTree: merged?.tree.sha ?? "", mergedParents: merged?.parents.map(parent => parent.sha) ?? [], requiredChecks: protection.states, reviewDecision: protection.review,
    version, tagSha, releaseSha: release ? tagSha : null, registry, registryPredatesPreparation, attempted, publishedToday,
  });
  if (c.headingDay && action === "pending" && c.headingDay !== releaseCommitDay(options.now)) {
    return { ...recovery, action: "refresh", toolsSha, signerWorkflow };
  }
  if (c.headingDay && !isResumeRun && (action === "publish" || action === "resume") && !attempted && tagSha === null) {
    const mergedHeadingDay = mismatchedSquashHeading(c.headingDay, merged!);
    if (mergedHeadingDay) return { ...recovery, action: "retire-heading", toolsSha, signerWorkflow, mergedHeadingDay };
  }
  if (isResumeRun || (advanced && (action === "publish" || action === "resume"))) {
    await assertPublicationWorkflow(options.repository, c.workflow, pr.merge_commit_sha!, main.object.sha, api);
  }
  const lease = options.recoverExpiredRefresh && action === "pending" && selected.journal && pr.auto_merge?.merge_method !== "squash"
    ? await readPushLease(pr, options.repository, commentsAtHead, Date.parse(options.now), api) : undefined;
  return { action, pr, mainSha: main.object.sha, toolsSha, signerWorkflow, journal: selected.journal, lease };
}

/** Prove that the visible ref is the same lightweight tag at the planned SHA. */
function intactRetirementTag(ref: Awaited<ReturnType<typeof readCreatedTag>> | null, tag: RemovedReleaseTag): boolean {
  return ref?.ref === publicationTagRef(tag.tag) && ref.object?.type === "commit" && ref.object.sha === tag.sha;
}

/** Write one exact, authenticated record for the current round of a tag-removal journal. */
async function recordTagRemovalJournal(pr: RestPr, receipt: CandidateReceipt, api: ReleaseApi,
  record: (journal: ReturnType<typeof tagRemovalJournal>) => string): Promise<void> {
  const repository = receipt.candidate.repository;
  const journal = tagRemovalJournal(pr, receipt, await workflowComments(pr, repository, api));
  await recordTerminalJournal(pr, repository, record(journal), api);
}

/** Resolve the outstanding plan without marking the candidate retired. */
async function abortRetirementTagRemoval(pr: RestPr, receipt: CandidateReceipt, api: ReleaseApi): Promise<void> {
  await recordTagRemovalJournal(pr, receipt, api, journal => journal.abort);
}

/** Record the plan's definitive completion evidence: the exact tag was observed absent after the delete. */
async function recordRetirementTagAbsence(pr: RestPr, receipt: CandidateReceipt, api: ReleaseApi): Promise<void> {
  await recordTagRemovalJournal(pr, receipt, api, journal => journal.absence);
}

/** Read the live main SHA used to authorize retirement writes. */
async function retirementMainSha(api: ReleaseApi, repository: string): Promise<string | undefined> {
  const main = await api(`repos/${repository}/git/ref/heads/main`) as { object?: { sha: string } } | null;
  return main?.object?.sha;
}

/** Apply only the tag deletion authorized by a second, current-main retirement read. */
async function removeRetirementTag(tag: RemovedReleaseTag, receipt: CandidateReceipt, options: Parameters<typeof inspectCandidate>[1],
  pr: RestPr): Promise<void> {
  const current = await inspectCandidate(receipt, { ...options, prNumber: pr.number });
  const repository = options.repository;
  const main = await retirementMainSha(githubApi, repository);
  if (current.mainSha !== options.triggerSha || main !== options.triggerSha
    || current.removeTag?.sha !== tag.sha) {
    throw new Error("Orphan release tag retirement evidence changed before removal. Retry reconciliation on current main.");
  }
  const journal = tagRemovalJournal(current.pr, receipt, await workflowComments(current.pr, repository, githubApi));
  await recordTerminalJournal(current.pr, repository, journal.intent, githubApi);
  const ref = publicationTagRef(tag.tag);
  const push = spawnSync("git", ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential", "push", "--porcelain",
    `--force-with-lease=${ref}:${tag.sha}`, `https://github.com/${repository}.git`, `:${ref}`], {
    cwd: workflowToolsRoot, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, stdio: "pipe", timeout: 30_000, encoding: "utf8",
  });
  if (push.status === 0) return;
  // A transport failure can leave a delete in flight. Only the exact ref's definitive remote rejection can abort.
  if (push.status === 1 && push.stdout.split("\n").some(line => line.startsWith(`!\t:${ref}\t[remote rejected]`))
    && intactRetirementTag(await readExactReleaseTag(githubApi, repository, tag.tag), tag)) {
    await abortRetirementTagRemoval(current.pr, receipt, githubApi);
    throw new Error("Orphan tag delete was rejected and the tag was verified intact. Retirement was aborted. Check the tag rules before trying again.");
  }
  throw new Error("Orphan tag deletion outcome is unverified. Inspect the exact ref and pending removal record before retrying.", { cause: push.error });
}

/** Confirm live absence with bracketed main reads, or compensate a deletion whose safety evidence no longer holds. */
async function confirmRetirementTagRemoval(tag: RemovedReleaseTag, receipt: CandidateReceipt, pr: RestPr, trigger: string, api: ReleaseApi): Promise<void> {
  const c = receipt.candidate, repository = c.repository, repo = "repos/" + repository;
  let unsafe: { cause: unknown } | undefined;
  try {
    const references = await releaseTagReferenced(repo, tag.tag, trigger, api);
    if (references !== false) {
      throw new Error(typeof references === "number" ? "Workflow inventory is unreadable for open PR #" + references
        : "A reference to the orphan release tag appeared");
    }
    if (await retirementMainSha(api, repository) !== trigger) throw new Error("Main changed or became unreadable during orphan tag retirement");
    if (await retirementReleaseAtTag(repo, tag.tag, api) !== null || await retirementReleaseInventory(repo, tag.tag, api) !== null) {
      throw new Error("A GitHub Release appeared during orphan tag retirement");
    }
    if (await retirementRegistry(c, registryJson) !== "absent") throw new Error("An npm version appeared during orphan tag retirement");
  } catch (cause) {
    unsafe = { cause };
  }
  const ref = publicationTagRef(tag.tag);
  // Do this outside the checks above so a conflicting or unreadable ref is never passed to restoration.
  if (await readExactReleaseTag(api, repository, tag.tag) !== null) {
    throw new Error(`Tag ref ${ref} exists after the orphan tag delete. It was left untouched. Inspect the ref and pending removal record before retrying.`);
  }
  // Persist the completed delete before any refusal or restoration can leave the plan pending.
  try {
    await recordRetirementTagAbsence(pr, receipt, api);
  } catch (cause) {
    // A journal failure must not prevent compensation when publication may already exist.
    if (!unsafe) throw cause;
  }
  // A failed probe restores the tag before any stale-main recheck can refuse, so compensation never waits on unchanged main.
  if (unsafe) {
    const { cause } = unsafe;
    await api(repo + "/git/refs", "POST", { ref, sha: tag.sha });
    const restored = await readCreatedTag(api, repo + "/git/ref/tags/" + tag.tag);
    if (!intactRetirementTag(restored, tag)) {
      throw new Error("Orphan tag restoration could not be verified. Inspect the ref before retrying.", { cause });
    }
    await abortRetirementTagRemoval(pr, receipt, api);
    throw new Error(String(cause) + ". Restored " + tag.tag + " at " + tag.sha + ". Retry retirement on current main.", { cause });
  }
  // Evidence is otherwise safe: a main advance between the bracketing reads makes the gathered probes stale evidence.
  if (await retirementMainSha(api, repository) !== trigger) {
    throw new Error(`Main advanced while the orphan tag retirement evidence was read. The pending removal record stays and ${ref} was left alone. Retry retirement on current main.`);
  }
}

/** Read package path as data; traversal and absolute paths are refused before API calls. */
function requiredProjectPath(): string {
  const path = required("NPM_PROJECT_DIR");
  if (path.startsWith("/") || path.split("/").includes("..") || /[\r\n?#]/.test(path)) throw new Error("Unsafe project path");
  return path === "." ? "" : path;
}

/** Read complete classic check policy with contents-read access and bind every context to the PR head. */
export function requiredProtection(number: number, expectedHead: string,
  run: (args: string[]) => string = args => execFileSync("gh", args, { encoding: "utf8", timeout: 30_000 }), withRuns = false): { states: string[]; review: string; runs?: string[]; failures?: string[] } {
  const prNumber = releasePrNumber(number);
  const [owner, repository] = required("GITHUB_REPOSITORY").split("/");
  const branch = JSON.parse(run(["api", `repos/${owner}/${repository}/branches/main`])) as {
    name: string; protected: boolean; protection?: { enabled: boolean; required_status_checks?: {
      enforcement_level: string; contexts: string[]; checks: { context: string; app_id: number | null }[];
    } };
  };
  const rules = JSON.parse(run(["api", `repos/${owner}/${repository}/rules/branches/main`])) as unknown;
  const rule = branch.protection?.required_status_checks;
  if (branch.name !== "main" || branch.protected !== true || branch.protection?.enabled !== true || !rule || !["non_admins", "everyone"].includes(rule.enforcement_level)
    || !Array.isArray(rule.contexts) || !Array.isArray(rule.checks) || rule.checks.length === 0
    || rule.checks.some(check => typeof check.context !== "string" || !check.context || (check.app_id !== null && check.app_id !== -1 && (!Number.isSafeInteger(check.app_id) || check.app_id < 1)))
    || rule.contexts.some(context => !rule.checks.some(check => check.context === context)) || rule.checks.some(check => !rule.contexts.includes(check.context))
    || !Array.isArray(rules) || rules.length !== 0) throw new Error("Required protection policy is unreadable, incomplete or includes unsupported active rulesets");
  const query = `query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){headRefOid baseRefName reviewDecision commits(last:1){nodes{commit{oid statusCheckRollup{contexts(first:100){totalCount pageInfo{hasNextPage} nodes{__typename ... on CheckRun{name detailsUrl status conclusion isRequired(pullRequestNumber:$n) checkSuite{app{databaseId} workflowRun{url}}} ... on StatusContext{context targetUrl state isRequired(pullRequestNumber:$n)}}}}}}}}}}`;
  const response = JSON.parse(run(["api", "graphql", "-f", `query=${query}`, "-F", `o=${owner}`, "-F", `r=${repository}`, "-F", `n=${prNumber}`])) as {
    errors?: unknown[]; data: { repository: { pullRequest: {
      headRefOid: string; baseRefName: string; reviewDecision: string | null;
      commits: { nodes: { commit: { oid: string; statusCheckRollup: { contexts: { totalCount: number; pageInfo: { hasNextPage: boolean }; nodes: {
        __typename: string; name?: string; context?: string; detailsUrl?: string; targetUrl?: string; state?: string; status?: string; conclusion?: string; isRequired: boolean; checkSuite?: { app: { databaseId: number } | null; workflowRun?: { url: string } | null };
      }[] } } } }[] };
    } } };
  };
  const pr = response.data.repository.pullRequest;
  const commit = pr.commits.nodes[0]?.commit;
  const contexts = commit?.statusCheckRollup?.contexts;
  if (response.errors?.length || pr.headRefOid !== expectedHead || pr.baseRefName !== "main" || commit?.oid !== expectedHead
    || (pr.reviewDecision !== null && !["APPROVED", "REVIEW_REQUIRED", "CHANGES_REQUESTED"].includes(pr.reviewDecision))
    || !contexts || contexts.pageInfo.hasNextPage || contexts.totalCount !== contexts.nodes.length
    || contexts.nodes.some(node => node.isRequired && !rule.checks.some(check => check.context === (node.name ?? node.context)))) throw new Error("Required protection policy or exact-head evidence is unreadable or incomplete");
  const runs = new Set<string>(), failures: string[] = [];
  const states = rule.checks.flatMap(check => {
    const matching = contexts.nodes.filter(node => (node.name ?? node.context) === check.context && node.isRequired === true
      && (check.app_id === null || check.app_id === -1 || node.checkSuite?.app?.databaseId === check.app_id));
    if (withRuns) for (const node of matching) {
      const state = node.__typename === "CheckRun" ? node.status === "COMPLETED" ? node.conclusion : undefined : node.state;
      if (["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "STARTUP_FAILURE", "STALE"].includes(state ?? "")) {
        failures.push(`${check.context} (${node.detailsUrl ?? node.targetUrl ?? node.checkSuite?.workflowRun?.url ?? "no run link"})`);
      }
      const url = node.checkSuite?.workflowRun?.url;
      if (url === undefined) continue;
      const prefix = `https://github.com/${owner}/${repository}/actions/runs/`;
      const id = url.startsWith(prefix) ? url.slice(prefix.length) : "";
      if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) throw new Error("Untrusted required workflow run URL");
      runs.add(id);
    }
    return matching.length ? matching.map(node => node.__typename === "CheckRun" ? node.status === "COMPLETED" ? node.conclusion ?? "MISSING" : "PENDING" : node.state ?? "MISSING") : ["MISSING"];
  });
  return { states, review: pr.reviewDecision ?? "", ...(withRuns ? { runs: [...runs], failures } : {}) };
}

/** Approve only waiting PR runs proven by exact-head required checks, independent of workflow names. */
export async function approveRequiredWorkflowRuns(number: number, head: string, repository: string, api: ReleaseApi = githubApi,
  proof: () => { runs?: string[] } = () => requiredProtection(number, head, undefined, true)): Promise<void> {
  const pr = await api(`repos/${repository}/pulls/${number}`) as RestPr;
  if (!ownsContinuationPr(identity(pr), repository, "main") || pr.head.sha !== head || pr.state !== "open") throw new Error("Untrusted approval candidate");
  const eligible = new Set(proof().runs);
  const runs = await pages<{ id: number; head_sha: string; event: string; status: string; conclusion: string | null }>(async path => {
    const data = await api(path) as { workflow_runs: unknown[] };
    return data.workflow_runs;
  }, `repos/${repository}/actions/runs?head_sha=${head}`);
  for (const run of runs) if (eligible.has(String(run.id)) && run.head_sha === head && run.event === "pull_request"
    && (run.status === "waiting" || run.conclusion === "action_required")) {
    await api(`repos/${repository}/actions/runs/${run.id}/approve`, "POST");
  }
}

/** Bind supersession to the exact protected successor and, on replay, its selected journal. */
interface SupersessionAuthorization { successorHead: string; journal?: string; heads?: Record<string, string> }

/** Retire exact-head predecessors and leave those with active push leases open for follow-up. */
export async function closeSuperseded(numbers: number[], successor: number, repository: string, api: ReleaseApi = githubApi, workflow?: string, authorization?: SupersessionAuthorization): Promise<void> {
  const readSuccessor = async () => {
    let current = await api(`repos/${repository}/pulls/${successor}`) as RestPr;
    if (!ownsContinuationPr(identity(current), repository, "main") || (current.state !== "open" && !current.merged)) throw new Error("Untrusted successor PR");
    const selected = workflow ? await selectCandidate(current, repository, workflow, api) : null;
    const receipt = selected ? selected.receipt : parseCandidateReceipt(current.body ?? "");
    if (!receipt || receipt.candidate.repository !== repository || receipt.candidate.headSha !== current.head.sha) throw new Error("Untrusted successor receipt");
    if (authorization) {
      current = await checkCandidateState(current, repository, api);
      if (current.head.sha !== authorization.successorHead || !selected?.pushed
        || (authorization.journal !== undefined && selected.journal !== authorization.journal)
        || (!current.merged && current.auto_merge?.merge_method !== "squash")) throw new Error("Untrusted successor refresh");
    }
    return { receipt, journal: selected?.journal, preparedHeads: selected?.intent?.supersededHeads };
  };
  const admitted = await readSuccessor();
  const assertCurrentSuccessor = async () => {
    if (JSON.stringify(await readSuccessor()) !== JSON.stringify(admitted)) throw new Error("Supersession successor evidence changed");
  };
  for (const number of numbers) {
    if (number === successor) continue;
    try {
      const pr = await api(`repos/${repository}/pulls/${number}`) as RestPr;
      if (!ownsContinuationPr(identity(pr), repository, "main") || pr.state !== "open") continue;
      if (authorization && (admitted.preparedHeads?.[number] !== pr.head.sha
        || (authorization.heads && authorization.heads[number] !== pr.head.sha))) continue;
      const reason = `Superseded by release PR #${successor}.`;
      const comments = workflow ? await workflowCommentRecords(pr, repository, api) : [];
      const selected = workflow ? selectFromJournal(pr, repository, workflow, comments.map(comment => comment.body), reason) : undefined;
      await assertCurrentSuccessor();
      const lease = workflow ? { checkedAt: Date.now(), requireExpiredLease: false } : undefined;
      const retirement = await retireReceipt(pr, repository, reason, api, selected?.receipt ?? undefined, selected?.journal, lease);
      await closeRetiredCandidate(pr, repository, retirement, api, selected?.journal, assertCurrentSuccessor, lease);
    } catch (error) {
      if (!(error instanceof StagedPushError)) throw new Error(`Could not retire or close superseded release PR #${number}`, { cause: error });
      process.stdout.write(`::warning::Superseded release PR #${number} remains open for follow-up: ${error.message}\n`);
    }
  }
}

/** Journal a configured hook before execution and retain intent until its success is durable.
 * An interrupted attempt is ambiguous and requires operator verification; never replay it blindly.
 */
async function reconcilePostHook(receipt: CandidateReceipt, pr: RestPr, repository: string, completionOnly = false): Promise<void> {
  const script = process.env.POST_RELEASE_SCRIPT;
  if (!script) return;
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.:-]*$/.test(script)) throw new Error("Unsafe post-release script");
  const fingerprint = releaseDigest(JSON.stringify({ candidate: receipt.candidate, commit: pr.merge_commit_sha, script }));
  const endpoint = "repos/" + repository + "/issues/" + pr.number + "/comments";
  const comments = await workflowComments(pr, repository, githubApi);
  const records = comments.filter(comment => comment.startsWith(postHookMarker))
    .map(comment => JSON.parse(comment.slice(postHookMarker.length, -4)) as { fingerprint: string; state: string }).filter(record => record.fingerprint === fingerprint);
  if (records.some(record => record.state === "complete")) return;
  if (completionOnly || records.length) throw new Error("Post-release hook is incomplete or ambiguous; preserve intent for operator verification");
  const record = async (state: string) => githubApi(endpoint, "POST", { body: postHookMarker + JSON.stringify({ fingerprint, state }) + "\n-->" });
  await record("attempt");
  execFileSync("npm", ["run", script], { cwd: process.env.NPM_PROJECT_PATH ?? ".", stdio: "inherit" });
  await record("complete");
}

/** Verify the downloaded immutable handoff before using the recorded candidate. */
function verifyDownloadedReceipt(handoff: string, receipt: CandidateReceipt): void {
  verifyReleaseHandoff(receipt.candidate, readFileSync(join(handoff, "candidate.json"), "utf8"),
    readFileSync(join(handoff, "RELEASE_NOTES.md")), process.env.IS_RUST === "true" ? Buffer.alloc(0) : readFileSync(join(handoff, "package.tgz")));
}

/** Refuse an elapsed npm heading day and hand the fresh preparation decision to the bounded restart job. */
function requireCurrentHeadingDay(candidate: ReleaseCandidate): void {
  const today = releaseCommitDay(new Date().toISOString());
  if (candidate.headingDay === undefined || candidate.headingDay === today) return;
  appendFileSync(required("GITHUB_OUTPUT"), `restart_heading_day=${candidate.headingDay}\n`);
  throw new Error(`Prepared release heading day ${candidate.headingDay} differs from request UTC day ${today}. Fresh preparation is required.`);
}

/** Invoke one bounded workflow transition; every schedule starts with discovery, never preparation. */
export async function runReleaseContinuation(mode: string | undefined, verifyProvenance?: typeof verifySigstoreBundle): Promise<void> {
  if (mode === "review-cleanup") {
    const pr = JSON.parse(readFileSync(0, "utf8")) as RestPr | null;
    console.log(reviewCleanupEligible(pr, required("GITHUB_REPOSITORY"), required("RELEASE_COMMIT")) ? "yes" : "no");
    return;
  }
  if (mode === "resume-refresh") {
    const receipt = JSON.parse(required("CANDIDATE_RECEIPT")) as CandidateReceipt;
    const handoff = join(required("RUNNER_TEMP"), "release-artifact");
    verifyDownloadedReceipt(handoff, receipt);
    const repository = required("GITHUB_REPOSITORY"), number = releasePrNumber(required("RELEASE_PR_NUMBER"));
    const selected = await requestVerifiedMerge(repository, number, receipt, handoff);
    if (selected.journal && selected.pushed && selected.intent?.superseded?.length) {
      await closeSuperseded(selected.intent.superseded, number, repository, githubApi, receipt.candidate.workflow,
        { successorHead: receipt.candidate.headSha, journal: selected.journal });
    }
    return;
  }
  if (mode === "heading-date") {
    const project = required("NPM_PROJECT_PATH");
    const { PREPARED_NPM_LIFECYCLE: active, PREPARED_NPM_LIFECYCLE_CONFIGURED: configured, PREPARED_NPM_LIFECYCLE_EVIDENCE: evidence } = process.env;
    // Candidates without a policy fingerprint retain the legacy scalar probe.
    const lifecycle = evidence ? verifiedNpmLifecyclePolicy(project, evidence) : active ? {
      active: parseNpmLifecycle(active),
      configured: configured ? parseNpmLifecycle(configured) : projectNpmLifecyclePolicy(project).configured,
    } : projectNpmLifecyclePolicy(project);
    const pkg = JSON.parse(readFileSync(join(project, "package.json"), "utf8")) as { version?: string; scripts: Record<string, string> };
    const hooks = ["CHANGELOG_SCRIPT", "CHANGELOG_CHECK_SCRIPT", "NOTES_SCRIPT"].map(required);
    const scripts = resolveChangelogHooks(pkg.scripts, hooks, lifecycle);
    assertProjectNpmScriptShell(project, scripts, hooks, lifecycle);
    // The workflow has detached HEAD at the tree-verified merge commit. The
    // generator dates tags by that commit's committer timestamp (%cI), never
    // by publication time or the time the tag ref is written.
    const commitTimestamp = execFileSync("git", ["log", "-1", "--format=%cI", "HEAD"], { cwd: project, encoding: "utf8" }).trim();
    // pm-changelog 2026.11.6: dist/release-context.js:496,554-558.
    // Preserve the committer offset by taking the literal date prefix.
    assertReleaseHookHeadingDate(scripts, hooks, releaseCommitDay(commitTimestamp), pkg.version, lifecycle);
    return;
  }
  if (mode === "tools") {
    const prefix = mkdtempSync(join(required("RUNNER_TEMP"), "pm-ops-tools-"));
    const module = installReleaseTools(process.env.RELEASE_TOOLS_ROOT || workflowToolsRoot, prefix, required("PM_OPS_VERSION"));
    appendFileSync(required("GITHUB_ENV"), "PM_OPS_MODULE=" + module + "\nPM_OPS_TOOLS=" + prefix + "\n");
    return;
  }
  const repository = required("GITHUB_REPOSITORY");
  if (mode === "retirement-snapshot") {
    await recordRetirementSnapshot(repository);
    return;
  }
  if (mode === "resume-merged") {
    try {
      const receipt = JSON.parse(required("CANDIDATE_RECEIPT")) as CandidateReceipt;
      const number = Number(required("RELEASE_PR_NUMBER")), commit = required("MERGED_SHA");
      if (!Number.isSafeInteger(number) || number < 1) throw new Error("Invalid candidate PR number");
      if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error("Invalid protected merge commit");
      const pr = await githubApi(`repos/${repository}/pulls/${number}`) as RestPr;
      const candidate = receipt.candidate;
      if (!ownsContinuationPr(identity(pr), repository, "main") || pr.state !== "closed" || candidate.repository !== repository
        || decideReceiptTransition([{ ...receiptTransitionFacts(pr), receiptHead: candidate.headSha }], { operation: "effect", action: "dispatch", commit }).kind !== "allow") {
        throw new Error("Owned merged PR or release receipt changed before tag creation");
      }
      const selected = await selectCandidate(pr, repository, candidate.workflow, githubApi);
      if (JSON.stringify(selected.receipt) !== JSON.stringify(receipt)) throw new Error("Owned merged PR or release receipt changed before tag creation");
      if (selected.journal) await confirmSelectedCandidate(pr, receipt, selected.journal, false);
      if (candidate.headingDay) {
        const merged = await githubApi(`repos/${repository}/git/commits/${commit}`) as SquashCommit | null;
        if (merged?.tree.sha !== candidate.tree || merged.parents.length !== 1 || merged.parents[0].sha !== candidate.baseSha) {
          throw new Error("Verified squash source changed before heading check");
        }
        if (mismatchedSquashHeading(candidate.headingDay, merged)) {
          throw new Error("Prepared release heading day differs from the verified squash. Reconcile from current main before creating a continuation tag.");
        }
      }
      console.log(await resumeMergedRelease(repository, candidate.workflow, commit, required("TRIGGER_SHA"), candidate.tag, githubApi));
    } catch (cause) {
      throw new Error("Release receipt retained. Retry reconciliation on main after resolving the error: " + String(cause), { cause });
    }
    return;
  }
  const output = (key: string, value: string | number) => appendFileSync(required("GITHUB_OUTPUT"), `${key}=${value}\n`);
  /** Send removed-tag evidence to the artifact independently of current snapshot scope. */
  const outputRemovedTag = (tag: RemovedReleaseTag) => {
    output("removed_tag", tag.tag);
    output("removed_tag_sha", tag.sha);
  };
  const configDigest = releaseConfigDigest(JSON.parse(required("RELEASE_CONFIG")) as Record<string, unknown>);
  const workflow = required("CALLER_WORKFLOW").split(`${repository}/`)[1]?.split("@")[0];
  if (!workflow) throw new Error("Unexpected caller workflow identity");
  const handoff = join(required("RUNNER_TEMP"), "release-artifact");
  if (mode === "request-heading") {
    const candidate = JSON.parse(readFileSync(join(handoff, "candidate.json"), "utf8")) as ReleaseCandidate;
    verifyDownloadedReceipt(handoff, checkedReceipt({ candidate, artifactId: Number(required("ARTIFACT_ID")) }));
    if (candidate.headSha !== required("VERIFIED_COMMIT") || candidate.baseSha !== required("RELEASE_BASE_SHA")
      || (process.env.IS_RUST !== "true" && candidate.headingDay === undefined)) throw new Error("Missing verified preparation heading");
    requireCurrentHeadingDay(candidate);
    return;
  }
  if (mode === "stamp") {
    const stamp = { schema: 1, repository, baseSha: required("RELEASE_BASE_SHA"), version: required("NPM_VERSION"),
      runId: Number(required("GITHUB_RUN_ID")), runAttempt: Number(required("GITHUB_RUN_ATTEMPT")), configDigest };
    if (!/^[A-Za-z0-9_][\w.-]*\/[A-Za-z0-9_][\w.-]*$/.test(repository) || !/^[a-f0-9]{40}$/.test(stamp.baseSha)
      || !/^\d{4}\.\d+\.\d+(-\d+)?$/.test(stamp.version) || !Number.isSafeInteger(stamp.runId) || stamp.runId < 1
      || !Number.isSafeInteger(stamp.runAttempt) || stamp.runAttempt < 1) throw new Error("Malformed preparation stamp");
    const directory = join(required("GITHUB_WORKSPACE"), ".github");
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "pm-release-candidate.json"), JSON.stringify(stamp, null, 2) + "\n");
    return;
  }
  if (mode === "manifest") {
    const packageBytes = process.env.IS_RUST === "true" ? Buffer.alloc(0) : readFileSync(join(handoff, "package.tgz"));
    const configured = process.env.PREPARED_NPM_LIFECYCLE_CONFIGURED;
    const c: ReleaseCandidate = {
      npmLifecycle: parseNpmLifecycle(process.env.PREPARED_NPM_LIFECYCLE),
      schema: 1, repository, defaultBranch: "main", baseSha: required("RELEASE_BASE_SHA"), headSha: required("VERIFIED_COMMIT"), tree: required("VERIFIED_TREE"),
      version: required("NPM_VERSION"), tag: required("RELEASE_TAG"), packageName: process.env.PACKAGE_NAME || "github-only",
      packageSha256: releaseDigest(packageBytes), packageIntegrity: `sha512-${createHash("sha512").update(packageBytes).digest("base64")}`,
      notesSha256: releaseDigest(readFileSync(join(handoff, "RELEASE_NOTES.md"))), cliVersion: process.env.CLI_VERSION ?? "", opsVersion: required("PM_OPS_VERSION"), toolsSha: required("WORKFLOW_TOOLS_SHA"),
      runId: Number(required("GITHUB_RUN_ID")), runAttempt: Number(required("GITHUB_RUN_ATTEMPT")), workflow, configDigest, npmPublish: required("NPM_PUBLISH") === "true",
    };
    if (configured) c.npmLifecycleConfigured = parseNpmLifecycle(configured);
    if (process.env.PREPARED_NPM_LIFECYCLE_EVIDENCE) c.npmLifecycleEvidence = process.env.PREPARED_NPM_LIFECYCLE_EVIDENCE;
    if (process.env.RELEASE_EXPECTED_HEADING_DAY) c.headingDay = process.env.RELEASE_EXPECTED_HEADING_DAY;
    validateReleaseCandidate(c);
    writeFileSync(join(handoff, "candidate.json"), JSON.stringify(c));
    return;
  }
  if (mode === "supersede") {
    const successor = Number(required("RELEASE_PR_NUMBER"));
    const numbers = (process.env.SUPERSEDED_PR_NUMBERS ?? "").split(" ").filter(Boolean).map(Number).filter(number => number !== successor);
    if (numbers.length) await closeSuperseded(numbers, successor, repository, githubApi, workflow,
      { successorHead: required("RELEASE_COMMIT"), heads: preparedSupersessionHeads(numbers) });
    return;
  }
  if (mode === "approve") {
    await approveRequiredWorkflowRuns(Number(required("RELEASE_PR_NUMBER")), required("RELEASE_COMMIT"), repository);
    return;
  }
  if (mode === "disarm-stale-candidate") {
    const receipt = checkedReceipt(JSON.parse(required("CANDIDATE_RECEIPT")) as CandidateReceipt);
    const number = releasePrNumber(required("RELEASE_PR_NUMBER"));
    const candidate = receipt.candidate;
    const pr = await githubApi(`repos/${repository}/pulls/${number}`) as RestPr;
    if (!ownsContinuationPr(identity(pr), repository, "main") || pr.state !== "open" || pr.merged
      || pr.head.sha !== candidate.headSha) throw new Error("Stale candidate identity changed before disarm");
    const main = await githubApi(`repos/${repository}/git/ref/heads/main`) as { object?: { sha?: string } } | null;
    const mainSha = main?.object?.sha ?? "";
    if (!/^[a-f0-9]{40}$/.test(mainSha)) throw new Error("Unreadable current main for stale candidate disarm");
    if (mainSha === candidate.baseSha) {
      console.log(`::notice::Release PR #${number} is pending at live main; no stale candidate disarm is required.`);
      return;
    }
    // An armed candidate must never keep waiting on a later comment or dispatch failure.
    const disarmed = await disableRetirementAutoMerge(pr, repository, candidate.headSha, githubApi);
    const body = "Reconciliation disarmed squash auto-merge on open release PR #" + number + ": the prepared base "
      + candidate.baseSha + " is no longer live main " + mainSha
      + ". A dispatched preparation run will refresh this candidate from current main.\n"
      + staleDisarmMarker + JSON.stringify({ baseSha: candidate.baseSha, mainSha }) + "\n-->";
    if (!(await workflowComments(disarmed, repository, githubApi)).includes(body)) {
      await githubApi(`repos/${repository}/issues/${number}/comments`, "POST", { body });
      if (!(await workflowComments(disarmed, repository, githubApi)).includes(body)) {
        throw new Error("Stale candidate disarm comment was not confirmed");
      }
    }
    const message = await restartPreparation({ repository, workflowRef: required("CALLER_WORKFLOW"), baseSha: candidate.baseSha,
      config: JSON.parse(required("RELEASE_CONFIG")) as Record<string, unknown>, staleCandidate: true, prNumber: number,
      timezone: required("RELEASE_TIMEZONE"), now: new Date().toISOString() }, githubApi);
    console.log(message);
    appendFileSync(required("GITHUB_STEP_SUMMARY"), `Release PR #${number}: ${message}\n`);
    return;
  }
  if (mode === "ownership") {
    const pr = await githubApi(`repos/${repository}/pulls/${required("RELEASE_PR_NUMBER")}`) as RestPr;
    if (!ownsContinuationPr(identity(pr), repository, "main") || pr.state !== "open" || pr.head.ref !== required("RELEASE_BRANCH") || pr.head.sha !== required("REMOTE_BRANCH_SHA")) throw new Error("Release PR ownership or head changed");
    return;
  }
  if (mode === "retired-branch" || mode === "confirm-archived-branch") {
    const decision = await admitRetiredBranch(repository, workflow, required("RELEASE_BRANCH"), required("REMOTE_BRANCH_SHA"),
      required("RELEASE_BASE_SHA"), mode === "confirm-archived-branch", githubApi,
      process.env.INITIAL_CANDIDATE_HEAD ? { head: process.env.INITIAL_CANDIDATE_HEAD, configDigest, handoff } : undefined);
    if (decision) console.log(decision);
    return;
  }
  if (mode === "request" || mode === "record-request" || mode === "finish-refresh" || mode === "stage-refresh") {
    const candidate = JSON.parse(readFileSync(join(handoff, "candidate.json"), "utf8")) as ReleaseCandidate;
    const receipt = checkedReceipt({ candidate, artifactId: Number(required("ARTIFACT_ID")) });
    const number = releasePrNumber(required("RELEASE_PR_NUMBER"));
    const pr = await githubApi(`repos/${repository}/pulls/${number}`) as RestPr;
    if (!ownsContinuationPr(identity(pr), repository, "main") || pr.state !== "open" || pr.head.ref !== required("RELEASE_BRANCH")
      || candidate.repository !== repository || candidate.workflow !== workflow) {
      throw new Error("Release PR identity changed before auto-merge");
    }
    if (mode === "stage-refresh") {
      const oldHead = required("REMOTE_BRANCH_SHA");
      const requestAttempt = Number(required("GITHUB_RUN_ATTEMPT"));
      if (decideReceiptTransition([{ ...receiptTransitionFacts(pr), receiptHead: oldHead }], { operation: "effect", action: "record-preparation" }).kind !== "allow"
        || pr.auto_merge !== null || candidate.headSha !== required("VERIFIED_COMMIT")
        || candidate.runId !== Number(required("GITHUB_RUN_ID"))
        || candidate.runAttempt !== Number(required("PREPARE_ATTEMPT"))
        || !Number.isSafeInteger(requestAttempt) || requestAttempt < candidate.runAttempt) throw new Error("Refresh preparation identity changed");
      const existing = await selectCandidate(pr, repository, workflow, githubApi);
      const prior = existing.intent;
      const superseded = (process.env.SUPERSEDED_PR_NUMBERS ?? "").split(" ").filter(Boolean).map(Number);
      if (!validSupersession(superseded, pr.number)) throw new Error("Invalid refresh supersession plan");
      const supersededHeads = preparedSupersessionHeads(superseded);
      verifyDownloadedReceipt(handoff, receipt);
      let journal: string | null = null;
      if (prior && JSON.stringify(prior.next) === JSON.stringify(receipt)) {
        const priorHeads = prior.supersededHeads;
        if (JSON.stringify(prior.superseded ?? []) !== JSON.stringify(superseded)
          || (priorHeads && superseded.some(target => priorHeads[target] !== supersededHeads[target]))) {
          throw new Error("Prepared refresh supersession plan changed");
        }
        if (existing.pushed || prior.requestAttempt === requestAttempt) journal = existing.journal;
      } else {
        if (prior && prior.next.candidate.baseSha === candidate.baseSha &&
          (existing.pushed || prior.next.candidate.runId === candidate.runId)) throw new Error("Prepared refresh receipt changed");
        if (terminalCandidateBody(pr.body ?? "")) throw new Error("Refresh receipt identity changed");
      }
      if (!journal) {
        await checkCandidateState(pr, repository, githubApi, true);
        journal = await recordCandidateJournal(pr, repository, existing.receipt, receipt, superseded, supersededHeads, requestAttempt);
      }
      const live = await checkCandidateState(pr, repository, githubApi, true);
      if ((await selectCandidate(live, repository, workflow, githubApi)).journal !== journal) throw new Error("Unconfirmed candidate refresh journal");
      await checkCandidateState(pr, repository, githubApi, true);
      verifyDownloadedReceipt(handoff, receipt);
      return;
    }
    if (decideReceiptTransition([{ ...receiptTransitionFacts(pr), receiptHead: candidate.headSha }], { operation: "effect", action: "record-preparation" }).kind !== "allow") {
      throw new Error("Release PR identity changed before auto-merge");
    }
    const selected = await selectCandidate(pr, repository, workflow, githubApi);
    let journal = selected.journal;
    if (mode === "finish-refresh") {
      if (!selected.pushed || JSON.stringify(selected.receipt) !== JSON.stringify(receipt)) throw new Error("Prepared refresh receipt changed");
    } else {
      if (terminalCandidateBody(pr.body ?? "") || (selected.receipt && selected.receipt.candidate.headSha !== pr.head.sha)
        || (selected.intent && JSON.stringify(selected.receipt) !== JSON.stringify(receipt))) throw new Error("Prepared release receipt changed");
      verifyDownloadedReceipt(handoff, receipt);
      await checkCandidateState(pr, repository, githubApi);
      if (!journal) {
        const superseded = mode === "record-request" ? (process.env.SUPERSEDED_PR_NUMBERS ?? "").split(" ").filter(Boolean).map(Number) : [];
        const heads = superseded.length ? preparedSupersessionHeads(superseded) : undefined;
        journal = await recordCandidateJournal(pr, repository, selected.receipt, receipt, superseded, heads);
      }
    }
    if (mode === "record-request") {
      await confirmSelectedCandidate(pr, receipt, journal!, false);
      return;
    }
    await requestVerifiedMerge(repository, number, receipt, handoff, journal);
    return;
  }
  const options = { repository, publishingWorkflowRef: process.env.PUBLISHING_WORKFLOW_REF ?? "", triggerSha: required("TRIGGER_SHA"), workflow, configDigest, timezone: required("RELEASE_TIMEZONE"), now: new Date().toISOString(), retireUnpublished: process.env.RETIRE_UNPUBLISHED === "true", recoverExpiredRefresh: mode === "probe" };
  let receipt: CandidateReceipt;
  const open = new Set<number>();
  if (mode === "probe") {
    const { candidates, facts, open: openPrs, artifactReplay } = await activeIntentInventory(repository, workflow, githubApi, options.retireUnpublished);
    for (const number of openPrs) open.add(number);
    const decision = decideReceiptTransition(facts, { operation: "probe", operator: options.retireUnpublished });
    if (decision.kind === "refuse") throw new Error(decision.reason);
    if (decision.kind !== "leader") {
      if (process.env.GITHUB_REF?.startsWith("refs/tags/")) throw new Error("Tag dispatch has no owned active receipt. Inspect the release PR on main.");
      if (artifactReplay) outputRemovedTag(artifactReplay);
      output("pending", "false"); return;
    }
    receipt = candidates.get(decision.number)!.receipt;
    Object.assign(options, { prNumber: decision.number });
  } else {
    receipt = JSON.parse(required("CANDIDATE_RECEIPT")) as CandidateReceipt;
    verifyDownloadedReceipt(handoff, receipt);
    if (mode === "retry-attempt") {
      await retryPublicationAttempt(receipt, options);
      return;
    }
    if (process.env.RELEASE_PR_NUMBER) Object.assign(options, { prNumber: Number(process.env.RELEASE_PR_NUMBER) });
  }
  const result = await inspectCandidate(receipt, options, githubApi, registryJson, requiredProtection, verifyProvenance);
  if (result.action === "pending" || result.action === "refresh") process.stdout.write(`Release PR #${result.pr.number}: ${await releaseWaitReason(result.pr.number, receipt.candidate.headSha, repository)}\n`);
  const finishRetirement = options.retireUnpublished || (options.recoverExpiredRefresh && expiredRefreshRetirementReason(receipt.candidate)) || false;
  if (mode === "probe" && result.action === "no-op") {
    output("pending", "false"); return;
  }
  const live = result.journal ? await confirmSelectedCandidate(result.pr, receipt, result.journal, finishRetirement) : result.pr;
  const facts = [{ ...receiptTransitionFacts(live), receiptHead: receipt.candidate.headSha, lease: result.lease }];
  if (result.action === "wait-refresh") {
    process.stdout.write("::notice::Expired preparation retained until a current-main run can verify the staged push has expired without landing.\n");
  }
  if (mode === "probe" && result.journal && !options.retireUnpublished
    && ((result.action === "pending" && live.auto_merge?.merge_method === "squash") || ["publish", "resume", "recover", "complete"].includes(result.action))) {
    const intent = decodeRefresh(result.journal, live, repository);
    const targets = intent.superseded?.filter(number => open.has(number));
    if (intent.next.candidate.headSha === live.head.sha && targets?.length) {
      await closeSuperseded(targets, live.number, repository, githubApi, workflow, { successorHead: live.head.sha, journal: result.journal });
    }
  }
  let retired = false;
  if (result.action === "abort-removal" && mode === "probe") {
    if (options.triggerSha === result.mainSha && await retirementMainSha(githubApi, repository) === options.triggerSha) {
      // A confirmed delete plus a verified manual restore resolves the plan; the receipt stays active for reconciliation.
      await abortRetirementTagRemoval(live, receipt, githubApi);
      process.stdout.write(`::notice::Release PR #${live.number}: ${receipt.candidate.tag} was confirmed deleted and is verified back at its recorded merge, so the pending orphan tag removal was aborted. Reconcile publication on current main.\n`);
    } else {
      process.stdout.write(`::notice::Release PR #${live.number}: the restored ${receipt.candidate.tag} still has its pending orphan tag removal. Retry retirement on current main to record the abort.\n`);
    }
  }
  if (["stranded", "retire", "occupied", "resume-close", "retire-heading"].includes(result.action) && mode === "probe") {
    // Tag removal and recovery each check main as part of their own evidence reads.
    if (options.triggerSha === result.mainSha && (result.removeTag || result.recoveredTag
      || await retirementMainSha(githubApi, repository) === options.triggerSha)) {
      const checkedAt = Date.parse(options.now);
      const comments = await workflowCommentRecords(live, repository, githubApi);
      const lease = await readPushLease(live, repository, comments, checkedAt, githubApi);
      const reason = result.mergedHeadingDay
        ? `Retired unpublished release ${receipt.candidate.tag}: prepared heading day ${receipt.candidate.headingDay} differs from verified squash day ${result.mergedHeadingDay}. Fresh preparation is required.`
        : lease === "expired-verified" ? expiredRefreshRetirementReason(receipt.candidate)
        : result.action === "occupied"
          ? `Retired release ${receipt.candidate.tag}: npm already held ${receipt.candidate.packageName}@${receipt.candidate.version} before this candidate was prepared, without matching provenance. Fresh daily preparation is required; npm and tags were left untouched.`
          : result.action === "stranded" && result.pr.merged
            ? `Retired unpublished release ${receipt.candidate.tag}: ${receipt.candidate.configDigest !== options.configDigest ? "caller configuration changed" : "the squash parent, tree or package version differs from preparation"}. Fresh preparation is required and uses the previous published tag.`
            : unpublishedRetirementReason(receipt.candidate, result.action === "retire");
      const decision = decideReceiptTransition([{ ...receiptTransitionFacts(live), lease }], {
        operation: "retire", reason, requireExpiredLease: result.expiredRefresh, mainAdvanced: result.mainSha !== receipt.candidate.baseSha,
      });
      if (decision.kind === "refuse") throw new Error(decision.reason);
      if (decision.kind === "hold") {
        const refresh = decision.freshPreparation;
        await checkCandidateState(live, repository, githubApi, live.state === "open");
        process.stdout.write(`::notice::Release PR #${live.number} retains its receipt pending verification of the staged push lease.\n`);
        output("pending", refresh ? "false" : "true");
        output("action", refresh ? "refresh" : "wait-refresh");
        output("retired", "false");
        return;
      }
      if (decision.kind === "retire") {
        const [target] = decision.targets;
        const leaseCheck = { checkedAt, requireExpiredLease: target.expiredLease, requireDisabled: live.state === "open" };
        const current = live.state === "open" ? await disableRetirementAutoMerge(live, repository, receipt.candidate.headSha, githubApi) : live;
        if (result.action === "retire-heading") {
          await inspectUnpublishedRetirement(current, receipt.candidate, { ...options, requireUntouched: true }, "main", result.mainSha, githubApi, registryJson);
          if (await retirementMainSha(githubApi, repository) !== options.triggerSha) {
            throw new Error("Publication or main changed during heading-day retirement; reconcile from current main.");
          }
        }
        if (result.removeTag) await removeRetirementTag(result.removeTag, receipt, options, current);
        const removedTag = result.removeTag ?? result.recoveredTag;
        if (removedTag) await confirmRetirementTagRemoval(removedTag, receipt, current, options.triggerSha, githubApi);
        const reason = target.reason + (removedTag ? removedTagDescription(removedTag.tag, removedTag.sha) : "");
        const retirement = result.retirement ?? await retireReceipt(current, repository, reason, githubApi, receipt, result.journal, leaseCheck);
        if (removedTag) outputRemovedTag(removedTag);
        if (current.state === "open") await closeRetiredCandidate(current, repository, retirement, githubApi, result.journal, undefined, leaseCheck);
        if (target.expiredLease && process.env.GITHUB_STEP_SUMMARY) {
          appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Release PR #${live.number}: ${target.reason}\n`);
        }
        retired = true;
      }
    }
    if (result.action === "occupied") process.stdout.write("::notice::Pre-existing npm coordinate " + receipt.candidate.packageName + "@" + receipt.candidate.version + "; " + (retired ? "candidate retired for fresh daily preparation; npm and tags were left untouched." : "wait for a run triggered at current main before retirement.") + "\n");
    else if (result.action === "retire-heading") process.stdout.write(`::notice::Release PR #${live.number} crossed ${receipt.candidate.headingDay} to ${result.mergedHeadingDay} UTC. ${retired ? "Unpublished receipt retired for fresh daily preparation." : "Wait for reconciliation triggered at current main."}\n`);
    else if (result.action === "resume-close" && retired) process.stdout.write("::notice::Closed the release PR using its existing unpublished retirement receipt.\n");
    else process.stdout.write("::warning::Release intent is stranded; " + (retired ? "unpublished receipt retired for fresh daily preparation." : "wait for a run triggered at current main before retirement.") + "\n");
  }
  if (mode === "verify" && decideReceiptTransition(facts, { operation: "effect", action: "reconcile-publication", continuation: result.action }).kind !== "allow") {
    throw new Error("Publication requires admitted current-source identity");
  }
  if (mode === "probe" && result.action === "pending" && result.journal && live.auto_merge?.merge_method !== "squash"
    && decideReceiptTransition([{ ...facts[0], artifact: "available" }], { operation: "effect", action: "arm-squash" }).kind === "allow") {
    output("resume_refresh", "true");
  }
  output("pending", result.action === "refresh" || retired ? "false" : "true");
  output("action", result.action);
  output("retired", retired ? "true" : "false");
  output("receipt", JSON.stringify(receipt));
  output("merged", String(result.pr.merged));
  output("pr_number", result.pr.number);
  output("merged_sha", result.pr.merge_commit_sha ?? "");
  for (const [key, value] of Object.entries(receipt.candidate)) output(key, String(value));
  output("artifact_id", receipt.artifactId);
  output("tools_sha", result.toolsSha);
  output("signer_workflow", result.signerWorkflow);
  if (mode === "attempt") {
    if (decideReceiptTransition(facts, { operation: "effect", action: "publish", continuation: result.action }).kind !== "allow") throw new Error("Publish is not admitted by fresh evidence");
    await recordPublicationAttempt(repository, result.pr, receipt);
  } else if (mode === "post-hook") {
    if (decideReceiptTransition(facts, { operation: "effect", action: "complete", continuation: result.action }).kind !== "allow") throw new Error("Post-release hook requires reconciled publication");
    await reconcilePostHook(receipt, result.pr, repository);
  } else if (mode === "complete") {
    if (decideReceiptTransition(facts, { operation: "effect", action: "complete", continuation: result.action }).kind !== "allow") throw new Error("Publication is not completely reconciled");
    await reconcilePostHook(receipt, result.pr, repository, true);
    const body = completedCandidateBody(receipt, result.pr);
    if (result.journal) await recordTerminalJournal(live, repository, body, githubApi);
    else await githubApi(`repos/${repository}/pulls/${result.pr.number}`, "PATCH", { body });
  } else if (!["probe", "verify"].includes(mode ?? "")) throw new Error("Unknown continuation transition");
}

/** Re-authenticate the journal and the observed PR after evidence collection. */
async function confirmSelectedCandidate(pr: RestPr, receipt: CandidateReceipt, journal: string, finishRetirement: boolean | string): Promise<RestPr> {
  const { repository, workflow } = receipt.candidate;
  const selected = await selectCandidate(pr, repository, workflow, githubApi, finishRetirement);
  if (selected.journal !== journal || JSON.stringify(selected.receipt) !== JSON.stringify(receipt)) throw new Error("Unconfirmed candidate refresh journal");
  return checkCandidateState(pr, repository, githubApi);
}

/** Refuse an unavailable or stale prepared base. */
function assertPreparedBase(candidate: ReleaseCandidate, sha: string | undefined): void {
  if (sha !== candidate.baseSha) throw new Error("Release base advanced before auto-merge. The next daily run must prepare a new candidate.");
}

/** Check the live base before collecting the final joint merge evidence. */
async function verifyMergeBase(candidate: ReleaseCandidate): Promise<void> {
  const main = await githubApi(`repos/${candidate.repository}/git/ref/heads/${candidate.defaultBranch}`) as { object?: { sha: string } } | null;
  assertPreparedBase(candidate, main?.object?.sha);
}

/** Request protected squash only with a fresh owned head, exact receipt and current base. */
async function requestVerifiedMerge(repository: string, number: number, receipt: CandidateReceipt, handoff: string, expectedJournal?: string | null): Promise<CandidateSelection> {
  const { candidate } = receipt, path = `repos/${repository}/pulls/${number}`;
  const authenticate = async (pr: RestPr, comments?: string[]) => {
    if (!ownsContinuationPr(identity(pr), repository, "main") || pr.head.sha !== candidate.headSha) {
      throw new Error("Candidate persistence was not confirmed at the verified head");
    }
    const selected = comments ? selectFromJournal(pr, repository, candidate.workflow, comments, false)
      : await selectCandidate(pr, repository, candidate.workflow, githubApi);
    if (JSON.stringify(selected.receipt) !== JSON.stringify(receipt)
      || (!selected.journal && pr.auto_merge?.merge_method !== "squash")) {
      throw new Error("Candidate persistence was not confirmed for auto-merge");
    }
    return selected;
  };
  const initial = await githubApi(path) as RestPr;
  const selected = await authenticate(initial), { journal } = selected;
  if (expectedJournal !== undefined && expectedJournal !== journal) throw new Error("Candidate refresh journal changed before auto-merge");
  let pr = await checkCandidateState(initial, repository, githubApi);
  if (pr.merged) return selected;
  if (pr.state !== "open") throw new Error("Release PR closed before auto-merge");
  if (pr.auto_merge?.merge_method !== "squash"
    && decideReceiptTransition([{ ...receiptTransitionFacts(pr), receiptHead: candidate.headSha }], { operation: "effect", action: "disable-auto" }).kind === "allow") {
    execFileSync("gh", ["pr", "merge", String(number), "--repo", repository, "--disable-auto"], { stdio: "inherit" });
    pr = await checkCandidateState(pr, repository, githubApi);
    if (pr.auto_merge !== null) throw new Error("Previous auto-merge request was not disabled on the open release PR");
  }
  await verifyMergeBase(candidate);
  if ((await authenticate(pr)).journal !== journal) throw new Error("Candidate refresh journal changed before auto-merge");
  await verifyMergeBase(candidate);
  pr = await checkCandidateState(pr, repository, githubApi);
  if ((await authenticate(pr)).journal !== journal) throw new Error("Candidate refresh journal changed before auto-merge");
  const observed = (await journalArchives(repository, [pr.number], githubApi, candidate)).get(pr.number)!;
  assertCandidateState(pr, observed.pr, repository, false);
  pr = observed.pr;
  if (pr.auto_merge && pr.auto_merge.merge_method !== "squash") throw new Error("Auto-merge method changed before protected squash submission");
  if ((await authenticate(pr, observed.comments.map(comment => comment.body))).journal !== journal) throw new Error("Candidate refresh journal changed before auto-merge");
  verifyDownloadedReceipt(handoff, receipt);
  if (!pr.auto_merge) {
    const observedLease = stagedPushLease(pr, repository, observed.comments, Date.now());
    const lease = observedLease === "expired-unverified" && observed.branchTarget === pr.head.sha ? "expired-verified" : observedLease;
    const decision = decideReceiptTransition([{ ...receiptTransitionFacts(pr), receiptHead: candidate.headSha, artifact: "available", lease }],
      { operation: "effect", action: "arm-squash" });
    if (decision.kind !== "allow") throw new Error("Cannot arm protected squash while the staged push lease is unverified. Finish the refresh first.");
    requireCurrentHeadingDay(candidate);
    execFileSync("gh", ["pr", "merge", String(number), "--repo", repository, "--auto", "--squash", "--match-head-commit", candidate.headSha], { stdio: "inherit" });
  }
  const live = await githubApi(path) as RestPr;
  if ((await authenticate(live)).journal !== journal) throw new Error("Candidate refresh journal changed after auto-merge submission");
  if (!live.merged && (live.state !== "open" || live.auto_merge?.merge_method !== "squash")) throw new Error("Protected squash auto-merge was not confirmed");
  return selected;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runReleaseContinuation(process.argv[2]).catch((error: unknown) => { process.stderr.write(`${String(error)}\n`); process.exitCode = 1; });
}
