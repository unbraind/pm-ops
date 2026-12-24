/** Dependency-free decisions for durable release intents and runner-free reconciliation. */
import { createHash } from "node:crypto";
import { isRealCalendarDay } from "./release-changelog-options.ts";

export { assertReleaseHeadingDate } from "./release-changelog-options.ts";

/** Enumerate common and supplied spellings, with the canonical unpadded v-tag first. */
export function releaseTagSpellings(coordinate: string): string[] {
  const parsed = /^v?(\d{4})\.(\d{1,2})\.(\d{1,2})(?:-(\d+))?$/.exec(coordinate);
  if (!parsed) return [];
  const [, year, month, day, suffix] = parsed;
  const normalizedSuffix = suffix?.replace(/^0+(?=\d)/, "");
  const suffixes = normalizedSuffix === undefined ? [""]
    : [normalizedSuffix, normalizedSuffix.padStart(2, "0"), suffix].map(part => `-${part}`);
  const spellings = new Set<string>();
  for (const prefix of ["v", ""]) for (const m of [String(Number(month)), month.padStart(2, "0")])
    for (const d of [String(Number(day)), day.padStart(2, "0")]) {
      for (const ending of suffixes) spellings.add(`${prefix}${year}.${m}.${d}${ending}`);
    }
  return [...spellings];
}

/** Match observed release tags without imposing a maximum suffix padding width. */
export function sameReleaseTagCoordinate(coordinate: string, observed: string): boolean {
  const [canonical] = releaseTagSpellings(coordinate);
  return canonical !== undefined && canonical === releaseTagSpellings(observed)[0];
}

/** Immutable candidate prepared by a trusted default-branch workflow. */
export interface ReleaseCandidate {
  schema: 1;
  repository: string;
  defaultBranch: string;
  baseSha: string;
  headSha: string;
  tree: string;
  version: string;
  tag: string;
  packageName: string;
  packageSha256: string;
  packageIntegrity: string;
  notesSha256: string;
  cliVersion: string;
  opsVersion: string;
  /** Exact trusted tool commit; absent only on legacy receipts. */
  toolsSha?: string;
  /** Effective npm lifecycle execution used to verify the prepared hooks. */
  npmLifecycle?: boolean | "unknown";
  /** Fallback lifecycle execution prepared for nested npm calls. */
  npmLifecycleConfigured?: boolean | "unknown";
  /** Digest of the full resolved npm lifecycle evidence, including aliases. */
  npmLifecycleEvidence?: string;
  /** UTC squash day used to prepare npm hooks and changelog, including version-derived headings. */
  headingDay?: string;
  runId: number;
  runAttempt: number;
  workflow: string;
  configDigest: string;
  npmPublish: boolean;
}

/** Authoritative current PR identity; a list/search result alone never authorizes mutation. */
export interface ContinuationPr {
  number: number;
  author: string;
  repository: string;
  headRepository: string;
  base: string;
  branch: string;
  head: string;
  state: string;
  merged: boolean;
  mergedSha: string | null;
}

/** Live metadata proof for planning; downloaded bytes are verified separately by verifyReleaseHandoff. */
export interface ContinuationEvidence {
  repository: string;
  defaultBranch: string;
  mainSha: string;
  triggerSha: string;
  /** A fresh comparison of the exact merge and main object IDs proves continued reachability. */
  mergeIsAncestorOfMain?: boolean;
  workflow: string;
  configDigest: string;
  pr: ContinuationPr;
  /** Source run identity and successful prepare-job conclusion from its exact attempt. */
  run: { repository: string; branch: string; sha: string; workflow: string; event: string; conclusion: string; attempt: number };
  artifactAvailable: boolean;
  mergedTree: string;
  mergedParents: string[];
  requiredChecks: string[];
  reviewDecision: string;
  version: string;
  tagSha: string | null;
  releaseSha: string | null;
  registry: "absent" | "verified" | "unverified";
  /** Registry publication predates the trusted preparation run, so this candidate cannot own it. */
  registryPredatesPreparation?: boolean;
  attempted: boolean;
  /** Millisecond timestamps for the latest bound npm attempt and the start of the live registry read. */
  retirementTiming?: { lastAttemptAt: number; registryCheckedAt: number };
  publishedToday: boolean;
  /** Explicit operator-only recovery; never grants publication permission. */
  retireUnpublished?: boolean;
}

/** Hash exact bytes for the artifact, notes, candidate and caller-configuration bindings. */
export function releaseDigest(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Inputs that choose what one run does; the release they act on stays the same. */
const runControlInputs = new Set(["reconcile-only", "retire-unpublished", "publication-commit"]);

/** Select receipt-bound inputs while preserving older receipts for defaulted optional inputs. */
function releaseConfigEntries(inputs: Record<string, unknown>): [string, unknown][] {
  return Object.entries(inputs).filter(([key, value]) => !runControlInputs.has(key)
    && !(key === "coverage-shards" && value === 0) && !(key === "npm-script-shell" && value === ""));
}

/** Bind the caller configuration without depending on input key order. */
export function releaseConfigDigest(inputs: Record<string, unknown>): string {
  return releaseDigest(JSON.stringify(releaseConfigEntries(inputs).sort(([a], [b]) => a < b ? -1 : 1)));
}

/** Read an explicit Cargo package version without crossing into a dependency or workspace table. */
export function cargoPackageVersion(text: string): string {
  return /^[ \t]*\[package\][^\r\n]*\r?\n(?:(?!^[ \t]*\[)[\s\S])*?^[ \t]*version[ \t]*=[ \t]*"([^"\r\n]+)"/m.exec(text)?.[1] ?? "";
}

/** Prove ownership before refreshing or closing a PR; use the same predicate on both paths. */
export function ownsContinuationPr(pr: ContinuationPr, repository: string, base: string): boolean {
  return pr.author === "github-actions[bot]" && pr.repository === repository && pr.headRepository === repository
    && pr.base === base && /^release\/\d{4}\.\d{1,2}\.\d{1,2}(-\d+)?$/.test(pr.branch);
}

/** Refuse malformed durable input before it reaches paths, shell arguments or remote effects. */
export function validateReleaseCandidate(candidate: ReleaseCandidate): void {
  const c = candidate;
  const fields = ["schema", "repository", "defaultBranch", "baseSha", "headSha", "tree", "version", "tag", "packageName", "packageSha256", "packageIntegrity", "notesSha256", "cliVersion", "opsVersion", "toolsSha", "npmLifecycle", "npmLifecycleConfigured", "npmLifecycleEvidence", "headingDay", "runId", "runAttempt", "workflow", "configDigest", "npmPublish"];
  if (c.schema !== 1 || !/^[A-Za-z0-9_][\w.-]*\/[A-Za-z0-9_][\w.-]*$/.test(c.repository) || c.defaultBranch !== "main"
    || ![c.baseSha, c.headSha, c.tree].every(sha => /^[a-f0-9]{40}$/.test(sha))
    || !/^\d{4}\.\d+\.\d+(-\d+)?$/.test(c.version) || c.tag !== `v${c.version.split("-")[0].split(".").map(part => part.padStart(2, "0")).join(".")}${c.version.includes("-") ? "-" + c.version.split("-")[1] : ""}`
    || !/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/.test(c.packageName)
    || ![c.packageSha256, c.notesSha256, c.configDigest].every(digest => /^[a-f0-9]{64}$/.test(digest))
    || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(c.packageIntegrity)
    || !Number.isSafeInteger(c.runId) || c.runId < 1 || !Number.isSafeInteger(c.runAttempt) || c.runAttempt < 1
    || !/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(c.workflow)
    || typeof c.npmPublish !== "boolean" || typeof c.cliVersion !== "string" || (c.cliVersion !== "" && !/^\d{4}\.\d+\.\d+(-\d+)?$/.test(c.cliVersion))
    || (c.npmLifecycle !== undefined && c.npmLifecycle !== "unknown" && typeof c.npmLifecycle !== "boolean")
    || (c.npmLifecycleConfigured !== undefined && (c.npmLifecycle === undefined
      || (c.npmLifecycleConfigured !== "unknown" && typeof c.npmLifecycleConfigured !== "boolean")))
    || (c.npmLifecycleEvidence !== undefined && (c.npmLifecycleConfigured === undefined || !/^[a-f0-9]{64}$/.test(c.npmLifecycleEvidence)))
    || (c.toolsSha !== undefined && !/^[a-f0-9]{40}$/.test(c.toolsSha))
    || (c.headingDay !== undefined && (typeof c.headingDay !== "string" || !isRealCalendarDay(c.headingDay)))
    || !/^\d{4}\.\d+\.\d+(-\d+)?$/.test(c.opsVersion) || Object.keys(c).some(key => !fields.includes(key))) {
    throw new Error("Malformed release candidate");
  }
}

/** Bind downloaded handoff bytes before any publication, recovery, hook or completion effect. */
export function verifyReleaseHandoff(candidate: ReleaseCandidate, manifest: string, notes: Uint8Array, packageBytes: Uint8Array): void {
  validateReleaseCandidate(candidate);
  if (manifest !== JSON.stringify(candidate)) throw new Error("Stale candidate artifact");
  if (releaseDigest(notes) !== candidate.notesSha256) throw new Error("Stale release notes");
  if (releaseDigest(packageBytes) !== candidate.packageSha256) throw new Error("Stale package artifact");
  if (`sha512-${createHash("sha512").update(packageBytes).digest("base64")}` !== candidate.packageIntegrity) throw new Error("Stale package integrity");
}

/** Evidence for explicit retirement, where any visible npm version blocks cancellation. */
export type RetirementEvidence = Pick<ContinuationEvidence, "repository" | "defaultBranch" | "workflow" | "pr" | "attempted" | "tagSha" | "releaseSha"
  | "retireUnpublished" | "retirementTiming"> & {
  registry: ContinuationEvidence["registry"] | "present";
  receiptState?: "active" | "retired";
  /** Fresh evidence for a direct tag ref, independent of the current workflow blobs. */
  orphanTag?: { sha: string; settled: boolean; unreferenced: boolean; unreadablePr?: number };
  /** Exact merge SHA from the authenticated candidate's pre-delete record. */
  pendingTagRemoval?: string;
  /** Recorded post-delete observation that this plan's exact tag was confirmed absent. */
  confirmedTagAbsence?: string;
};

/** Match the ten-minute npm visibility window in the daily publish workflow. */
export const publicationSettleMs = 10 * 60_000;

/** Bind every transition to the freshly read same-repository bot branch and exact candidate head. */
function continuationIdentityMatches(c: ReleaseCandidate, e: RetirementEvidence): boolean {
  return c.repository === e.repository && c.defaultBranch === e.defaultBranch && c.workflow === e.workflow
    && ownsContinuationPr(e.pr, e.repository, e.defaultBranch) && e.pr.head === c.headSha;
}

/** The same planning result governs first-time retirement, an interrupted close and a restored-tag abort. */
export type RetirementDecision = { kind: "retire"; removeTag?: { tag: string; sha: string }; recoveredTag?: { tag: string; sha: string } }
  | { kind: "abort-removal" }
  | { kind: "resume-close" | "no-op" } | { kind: "refuse"; reason: string };

/** Read the first matching row. An already-closed retired PR needs no publication check or write. */
export function decideUnpublishedRetirement(c: ReleaseCandidate, e: RetirementEvidence): RetirementDecision {
  validateReleaseCandidate(c);
  const retired = e.receiptState === "retired";
  const timing = e.retirementTiming;
  const attemptSettled = !e.attempted || (!!timing && timing.registryCheckedAt > timing.lastAttemptAt + publicationSettleMs);
  const orphan = e.orphanTag;
  const eligible = !retired && c.npmPublish && e.pr.merged && e.pr.state === "closed" && !!orphan
    && orphan.sha === e.pr.mergedSha && /^[a-f0-9]{40}$/.test(orphan.sha)
    && e.registry === "absent" && attemptSettled && orphan.settled;
  const deletion = eligible && e.tagSha === orphan.sha;
  const rows: readonly (readonly [boolean, RetirementDecision])[] = [
    [!continuationIdentityMatches(c, e), { kind: "refuse", reason: "Release identity changed" }],
    [e.retireUnpublished !== true, { kind: "refuse", reason: "Operator retirement requires you to explicitly set retire-unpublished=true in a reconcile-only run." }],
    [retired && e.pr.state === "closed", { kind: "no-op" }],
    [e.releaseSha !== null, { kind: "refuse", reason: "Operator retirement refused because a GitHub Release exists. Reconcile the existing release." }],
    [deletion && orphan.unreadablePr !== undefined, { kind: "refuse",
      reason: "Operator retirement refused because the workflow inventory for open PR #" + orphan?.unreadablePr + " is unreadable. Verify its tag references before retrying." }],
    [deletion && e.pendingTagRemoval === orphan.sha && e.confirmedTagAbsence === orphan.sha, { kind: "abort-removal" }],
    [deletion && orphan.unreferenced, { kind: "retire", removeTag: orphan && { tag: c.tag, sha: orphan.sha } }],
    [eligible && e.tagSha === null && e.pendingTagRemoval === orphan.sha,
      { kind: "retire", recoveredTag: orphan && { tag: c.tag, sha: orphan.sha } }],
    [e.tagSha === null && e.pendingTagRemoval !== undefined, { kind: "refuse",
      reason: "Pending orphan tag retirement cannot be verified. Inspect publication evidence and retry retirement on main." }],
    [e.tagSha !== null, { kind: "refuse", reason: "Operator retirement refused because a Git tag exists. Reconcile publication for the existing tag." }],
    [e.registry === "unverified", { kind: "refuse", reason: "Operator retirement refused because npm registry evidence is unavailable. Retry retirement when the live version check succeeds." }],
    [e.registry !== "absent", { kind: "refuse", reason: "Operator retirement refused because the version exists on npm. Verify provenance and reconcile publication." }],
    [e.attempted && !timing, { kind: "refuse", reason: "Operator retirement refused because the attempt outcome is ambiguous. Verify the publication journal and exact npm version before retrying." }],
    [!attemptSettled, {
      kind: "refuse", reason: "Operator retirement refused while the attempt is settling. Wait until more than 10 minutes after the latest publish attempt, then rerun retirement for a fresh npm check.",
    }],
    [retired, { kind: "resume-close" }],
    [true, { kind: "retire" }],
  ];
  return rows.find(([matches]) => matches)![1];
}

/** The ref guard that admits both main and continuation tag dispatches. */
const mainOrReleaseTagGateForm = /^\(\s*github\.ref\s*==\s*'refs\/heads\/main'\s*\|\|\s*startsWith\(\s*github\.ref\s*,\s*'refs\/tags\/v'\s*\)\s*\)$/;

const publicationGateForms = [
  /^github\.repository\s*==\s*'[\w.-]+\/[\w.-]+'$/,
  /^vars\.PM_RELEASE_APPROVED\s*==\s*'true'$/,
  mainOrReleaseTagGateForm,
];

/** The fail-safe main-only guard a callee runs when no tag dispatch can reach publication. */
const mainOnlyGateForm = /^github\.ref\s*==\s*'refs\/heads\/main'$/;

const publicationGateGrammar = "omit release-enabled, set it to true, or use ${{ ... }} with any of "
  + "github.repository == 'OWNER/REPO', vars.PM_RELEASE_APPROVED == 'true', and "
  + "(github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/v')), joined by && with each check used at most once; "
  + "for static inspection, the exact main-only ref check is also accepted alone or with either or both optional checks, but not with another ref check";

/** Structured verdict on one release-enabled gate value. */
interface PublicationGateOperand {
  /** First operand outside the caller's tag-safe approval grammar. */
  invalid?: string;
  /** The operand set contains the narrower main-only ref guard exactly once. */
  mainOnly: boolean;
}

/** Return the first value outside the caller's tag-safe approval grammar, noting a main-only guard. */
function invalidPublicationGateOperand(enabled: unknown, strict: boolean): PublicationGateOperand {
  if (enabled === true) return { mainOnly: false };
  const source = typeof enabled === "object" ? "<non-scalar value>" : String(enabled);
  const expression = /^\s*\$\{\{([\s\S]*)\}\}\s*$/.exec(source);
  if (!expression) return { invalid: source, mainOnly: false };
  const seen = new Set<RegExp>();
  let mainOnly = false;
  // The documented operands are complete matches and none contains &&.
  for (const part of expression[1].split("&&")) {
    const operand = part.trim();
    const form = publicationGateForms.find(pattern => pattern.test(operand));
    if (form) {
      if (seen.has(form)) return { invalid: operand, mainOnly };
      seen.add(form);
      continue;
    }
    // The main-only guard publishes only from main: a continuation tag dispatch
    // fails the caller approval step instead of publishing, so the static
    // contract accepts it as strictly narrower than the main-or-release-tag guard.
    if (!strict && mainOnlyGateForm.test(operand)) {
      if (mainOnly) return { invalid: operand, mainOnly };
      mainOnly = true;
      continue;
    }
    return { invalid: operand, mainOnly };
  }
  if (mainOnly && seen.has(mainOrReleaseTagGateForm)) {
    return { invalid: "main-only cannot be combined with another ref check", mainOnly };
  }
  return { mainOnly };
}

const publicationModeForms = new Map([
  ["reconcile-only", {
    pattern: /^\s*\$\{\{\s*\(\s*github\.event_name\s*==\s*'schedule'\s*&&\s*github\.event\.schedule\s*==\s*'[\w*/, \t-]+'\s*\)\s*\|\|\s*inputs\.retire-unpublished\s*==\s*true\s*\}\}\s*$/,
    expression: "${{ (github.event_name == 'schedule' && github.event.schedule == 'CRON') || inputs.retire-unpublished == true }}",
  }],
  ["retire-unpublished", {
    pattern: /^\s*\$\{\{\s*github\.event_name\s*==\s*'workflow_dispatch'\s*&&\s*inputs\.retire-unpublished\s*==\s*true\s*\}\}\s*$/,
    expression: "${{ github.event_name == 'workflow_dispatch' && inputs.retire-unpublished == true }}",
  }],
]);

/** Narrow parsed YAML without treating a scalar or sequence as a block of inputs. */
function inputMapping(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/** Verdict on a caller's dispatch declarations, including accepted legacy shapes. */
export interface PublicationDispatchAudit {
  /** Refusals for declarations no released callee runs or that weaken a publication guard. */
  errors: string[];
  /** Accepted legacy-shape observations, each naming an unavailable continuation capability. */
  notes: string[];
}

/** The note for a caller that cannot receive an automated moved-main tag dispatch. */
const movedMainContinuationNote = "moved-main continuation is unavailable for this caller: it declares no publication-commit workflow_dispatch input; adopting the released caller template opts in";

/** The note for a caller whose narrower approval guard disables tag continuation. */
const mainOnlyGuardNote = "tag continuation is disabled for this caller: its main-only release-enabled guard refuses a bot tag dispatch, which is narrower than the main-or-release-tag guard";

/**
 * Audit the dispatch declarations and receipt-bound inputs one caller hands to its callee.
 *
 * The strict mode is the exact-ref handoff contract: the caller is about to receive a
 * bot tag dispatch carrying only publication-commit, so both legacy shapes are refused
 * before any tag is created. The static caller contract instead accepts exactly what the
 * pinned callee still runs and records the unavailable capability as a note: a missing
 * publication-commit input means moved-main continuation cannot reach this caller, and a
 * main-only release-enabled guard is strictly narrower than the main-or-release-tag guard,
 * so a continuation tag dispatch fails the caller approval step instead of publishing.
 * Every other shape is refused identically in both modes.
 *
 * @param trigger The caller's raw workflow_dispatch node.
 * @param withBlock The caller's reusable workflow `with` mapping.
 * @param strict Whether the caller must accept an automated tag dispatch now.
 * @param tagDispatch Whether the callee supports tag dispatch and needs a compatible configuration.
 * @returns Refusals and accepted legacy-shape capability notes.
 */
export function auditPublicationDispatch(trigger: unknown, withBlock: unknown, strict: boolean, tagDispatch = true): PublicationDispatchAudit {
  const errors: string[] = [];
  const notes: string[] = [];
  // A valueless trigger is valid YAML for workflow_dispatch with no options.
  const dispatch = inputMapping(trigger);
  if (!dispatch && trigger !== null && trigger !== undefined) errors.push("workflow_dispatch must be a mapping or an empty trigger");
  const declarations = inputMapping(dispatch?.inputs);
  if (dispatch && Object.hasOwn(dispatch, "inputs") && !declarations) errors.push("workflow_dispatch inputs must be a mapping");
  const declared = declarations ?? {};
  if ("publication-commit" in declared) {
    const commit = inputMapping(declared["publication-commit"]) ?? {};
    if (commit.type !== "string" || (commit.required !== undefined && commit.required !== false)
      || (commit.default !== undefined && commit.default !== "")) errors.push("publication-commit must be an optional string without a default value");
  } else if (strict) {
    errors.push("publication-commit must be declared as an optional string workflow_dispatch input without a default value for automated tag continuation");
  } else if (errors.length === 0) {
    notes.push(movedMainContinuationNote);
  }
  const inputs = inputMapping(withBlock === undefined ? {} : withBlock);
  if (!inputs) return { errors: [...errors, "with must be a mapping of reusable workflow inputs"], notes };
  for (const [label, entries] of [["workflow_dispatch inputs", declared], ["with", inputs]] as const) {
    const keys = Object.keys(entries);
    if (new Set(keys.map(key => key.toLowerCase())).size !== keys.length) errors.push(`${label} contains ambiguous input names that differ only by case`);
  }
  const requireTagInputs = (tagDispatch || Object.hasOwn(declared, "publication-commit")) && inputs["npm-publish"] !== false;
  if (requireTagInputs) for (const [name, declaration] of Object.entries(declared)) {
    if (name === "publication-commit") continue;
    const input = inputMapping(declaration);
    if (!input || (input.required === true && (input.default === undefined || input.default === null))) {
      errors.push(`workflow_dispatch input ${name} must be optional or have a default value`);
    }
  }
  const retirement = inputMapping(declared["retire-unpublished"]);
  for (const [name, value] of Object.entries(inputs)) {
    const key = name.toLowerCase();
    if (key === "release-enabled") {
      const gate = invalidPublicationGateOperand(value, strict);
      if (gate.invalid !== undefined) errors.push(`${name} rejects operand ${JSON.stringify(gate.invalid)}. Accepted grammar: ${publicationGateGrammar}. Received: ${JSON.stringify(typeof value === "string" ? value : gate.invalid)}`);
      else if (gate.mainOnly) notes.push(mainOnlyGuardNote);
      continue;
    }
    if (!requireTagInputs) continue;
    const mode = publicationModeForms.get(key);
    if (mode) {
      if (value !== false && !(typeof value === "string" && mode.pattern.test(value)
        && retirement?.type === "boolean" && retirement.default === false)) {
        const received = typeof value === "object" ? "<non-scalar value>" : JSON.stringify(value);
        errors.push(`${name} rejects ${received}. Accepted forms: omit the input, set it to false, or use ${mode.expression} with the boolean workflow_dispatch input retire-unpublished set to default: false`);
      }
    } else if (!(typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))
      || (typeof value === "string" && !value.includes("${{")))) {
      const received = typeof value === "object" ? "<non-scalar value>" : String(value);
      errors.push(`${name} must be a context-free literal for release tag dispatch (a string, boolean or finite number). Received: ${received}`);
    }
  }
  return { errors, notes };
}

/**
 * Validate the entire caller contract for a tag dispatch that sends only publication-commit.
 * The approval operands have the same meaning on main and the release tag. The mode forms
 * evaluate false on the tag because it is a dispatch and the retirement input defaults to false.
 */
export function publicationDispatchErrors(trigger: unknown, withBlock: unknown): string[] {
  return auditPublicationDispatch(trigger, withBlock, true).errors;
}

/** Plan from authoritative metadata; verifyReleaseHandoff binds bytes before executing the plan. */
export function decideReleaseContinuation(c: ReleaseCandidate, e: ContinuationEvidence): "pending" | "refresh" | "publish" | "recover" | "complete" | "stranded" | "retire" | "occupied" | "resume" {
  if (e.retireUnpublished === true) {
    const decision = decideUnpublishedRetirement(c, e);
    if (decision.kind === "refuse") throw new Error(decision.reason);
    return "retire";
  }
  validateReleaseCandidate(c);
  if (!continuationIdentityMatches(c, e)) throw new Error("Release identity changed");
  if (e.run.repository !== c.repository || e.run.branch !== c.defaultBranch || e.run.sha !== c.baseSha || e.run.workflow !== c.workflow
    || !["schedule", "workflow_dispatch"].includes(e.run.event) || e.run.conclusion !== "success" || e.run.attempt !== c.runAttempt
    || !e.artifactAvailable) throw new Error("Untrusted or expired preparation artifact");
  if (c.configDigest !== e.configDigest) {
    if (e.registry === "absent" && !e.attempted && e.tagSha === null && e.releaseSha === null) return "stranded";
    throw new Error("Caller configuration changed with publication evidence; operator reconciliation is required");
  }
  if (!e.pr.merged) return e.mainSha === c.baseSha ? "pending" : "refresh";
  if (e.pr.state !== "closed" || !e.pr.mergedSha) throw new Error("Merged source identity changed");
  const parent = e.mergedParents.length === 1 ? e.mergedParents[0] : null;
  const changedSource = e.mergedTree !== c.tree || parent !== c.baseSha || e.version !== c.version;
  if (e.requiredChecks.length === 0 || e.requiredChecks.some(state => state !== "SUCCESS")
    || !["APPROVED", ""].includes(e.reviewDecision)) throw new Error("Required protection proof is missing or not green; use reconcile-only with retire-unpublished for verified untouched intent");
  // A protected squash onto a different base can retire an unused receipt for the same occupied version.
  const unattemptedSquash = !e.attempted && e.version === c.version && parent !== null && parent !== c.baseSha
    && /^[a-f0-9]{40}$/.test(parent) && /^[a-f0-9]{40}$/.test(e.mergedTree);
  if (c.npmPublish && (!changedSource || unattemptedSquash) && e.registry === "unverified" && e.registryPredatesPreparation === true
    && e.tagSha === null && e.releaseSha === null) return "occupied";
  if ((e.tagSha !== null && e.tagSha !== e.pr.mergedSha) || (e.releaseSha !== null && (e.releaseSha !== e.pr.mergedSha || e.tagSha === null))
    || e.registry === "unverified") throw new Error("Live publication identity disagrees");
  if (changedSource) {
    if (e.registry === "absent" && !e.attempted && e.tagSha === null && e.releaseSha === null) return "stranded";
    throw new Error("Merged source changed with publication evidence; operator reconciliation is required");
  }
  if (e.registry === "verified" && e.tagSha !== null && e.releaseSha !== null) return "complete";
  // A recorded attempt is not evidence of failure: a registry 404 may be delayed visibility.
  if (e.attempted && e.registry === "absent") throw new Error("Publication outcome is ambiguous; reconcile registry visibility before retry");
  if (e.publishedToday && (e.registry === "absent" || !c.npmPublish)) throw new Error("Daily automatic publication cap reached");
  if (e.registry === "verified") return "recover";
  if (e.mainSha !== e.pr.mergedSha && e.mergeIsAncestorOfMain !== true) {
    throw new Error("Cannot prove the protected release merge is on current main. Restore its ancestry or explicitly retire the unpublished receipt.");
  }
  if (c.npmPublish && e.releaseSha !== null) throw new Error("GitHub Release exists without matching npm publication; operator reconciliation is required");
  if (e.triggerSha !== e.pr.mergedSha && c.npmPublish) return "resume";
  return "publish";
}
