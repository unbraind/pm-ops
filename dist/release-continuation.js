/** Dependency-free decisions for durable release intents and runner-free reconciliation. */
import { createHash } from "node:crypto";
export { assertReleaseHeadingDate } from "./release-changelog-options.js";
/** Enumerate common and supplied spellings, with the canonical unpadded v-tag first. */
export function releaseTagSpellings(coordinate) {
    const parsed = /^v?(\d{4})\.(\d{1,2})\.(\d{1,2})(?:-(\d+))?$/.exec(coordinate);
    if (!parsed)
        return [];
    const [, year, month, day, suffix] = parsed;
    const normalizedSuffix = suffix?.replace(/^0+(?=\d)/, "");
    const suffixes = normalizedSuffix === undefined ? [""]
        : [normalizedSuffix, normalizedSuffix.padStart(2, "0"), suffix].map(part => `-${part}`);
    const spellings = new Set();
    for (const prefix of ["v", ""])
        for (const m of [String(Number(month)), month.padStart(2, "0")])
            for (const d of [String(Number(day)), day.padStart(2, "0")]) {
                for (const ending of suffixes)
                    spellings.add(`${prefix}${year}.${m}.${d}${ending}`);
            }
    return [...spellings];
}
/** Match observed release tags without imposing a maximum suffix padding width. */
export function sameReleaseTagCoordinate(coordinate, observed) {
    const [canonical] = releaseTagSpellings(coordinate);
    return canonical !== undefined && canonical === releaseTagSpellings(observed)[0];
}
/** Hash exact bytes for the artifact, notes, candidate and caller-configuration bindings. */
export function releaseDigest(value) {
    return createHash("sha256").update(value).digest("hex");
}
/** Select receipt-bound inputs while preserving receipts predating the optional npm shell. */
function releaseConfigEntries(inputs) {
    return Object.entries(inputs).filter(([key, value]) => key !== "reconcile-only" && key !== "retire-unpublished"
        && !(key === "npm-script-shell" && value === ""));
}
/** Bind the caller configuration without depending on input key order. */
export function releaseConfigDigest(inputs) {
    return releaseDigest(JSON.stringify(releaseConfigEntries(inputs).sort(([a], [b]) => a < b ? -1 : 1)));
}
/** Read an explicit Cargo package version without crossing into a dependency or workspace table. */
export function cargoPackageVersion(text) {
    return /^[ \t]*\[package\][^\r\n]*\r?\n(?:(?!^[ \t]*\[)[\s\S])*?^[ \t]*version[ \t]*=[ \t]*"([^"\r\n]+)"/m.exec(text)?.[1] ?? "";
}
/** Prove ownership before refreshing or closing a PR; use the same predicate on both paths. */
export function ownsContinuationPr(pr, repository, base) {
    return pr.author === "github-actions[bot]" && pr.repository === repository && pr.headRepository === repository
        && pr.base === base && /^release\/\d{4}\.\d{1,2}\.\d{1,2}(-\d+)?$/.test(pr.branch);
}
/** Refuse malformed durable input before it reaches paths, shell arguments or remote effects. */
export function validateReleaseCandidate(candidate) {
    const c = candidate;
    const fields = ["schema", "repository", "defaultBranch", "baseSha", "headSha", "tree", "version", "tag", "packageName", "packageSha256", "packageIntegrity", "notesSha256", "cliVersion", "opsVersion", "toolsSha", "npmLifecycle", "npmLifecycleConfigured", "npmLifecycleEvidence", "runId", "runAttempt", "workflow", "configDigest", "npmPublish"];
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
        || !/^\d{4}\.\d+\.\d+(-\d+)?$/.test(c.opsVersion) || Object.keys(c).some(key => !fields.includes(key))) {
        throw new Error("Malformed release candidate");
    }
}
/** Bind downloaded handoff bytes before any publication, recovery, hook or completion effect. */
export function verifyReleaseHandoff(candidate, manifest, notes, packageBytes) {
    validateReleaseCandidate(candidate);
    if (manifest !== JSON.stringify(candidate))
        throw new Error("Stale candidate artifact");
    if (releaseDigest(notes) !== candidate.notesSha256)
        throw new Error("Stale release notes");
    if (releaseDigest(packageBytes) !== candidate.packageSha256)
        throw new Error("Stale package artifact");
    if (`sha512-${createHash("sha512").update(packageBytes).digest("base64")}` !== candidate.packageIntegrity)
        throw new Error("Stale package integrity");
}
/** Match the ten-minute npm visibility window in the daily publish workflow. */
export const publicationSettleMs = 10 * 60_000;
/** Bind every transition to the freshly read same-repository bot branch and exact candidate head. */
function continuationIdentityMatches(c, e) {
    return c.repository === e.repository && c.defaultBranch === e.defaultBranch && c.workflow === e.workflow
        && ownsContinuationPr(e.pr, e.repository, e.defaultBranch) && e.pr.head === c.headSha;
}
/** Read the first matching row. An already-closed retired PR needs no publication check or write. */
export function decideUnpublishedRetirement(c, e) {
    validateReleaseCandidate(c);
    const retired = e.receiptState === "retired";
    const timing = e.retirementTiming;
    const attemptSettled = !e.attempted || (!!timing && timing.registryCheckedAt > timing.lastAttemptAt + publicationSettleMs);
    const orphan = e.orphanTag;
    const eligible = !retired && c.npmPublish && e.pr.merged && e.pr.state === "closed" && !!orphan
        && orphan.sha === e.pr.mergedSha && /^[a-f0-9]{40}$/.test(orphan.sha)
        && e.registry === "absent" && attemptSettled && orphan.settled;
    const deletion = eligible && e.tagSha === orphan.sha;
    const rows = [
        [!continuationIdentityMatches(c, e), { kind: "refuse", reason: "Release identity changed" }],
        [e.retireUnpublished !== true, { kind: "refuse", reason: "Operator retirement requires you to explicitly set retire-unpublished=true in a reconcile-only run." }],
        [retired && e.pr.state === "closed", { kind: "no-op" }],
        [e.releaseSha !== null, { kind: "refuse", reason: "Operator retirement refused because a GitHub Release exists. Reconcile the existing release." }],
        [deletion && orphan.unreadablePr !== undefined, { kind: "refuse",
                reason: "Operator retirement refused because the workflow inventory for open PR #" + orphan?.unreadablePr + " is unreadable. Verify its tag references before retrying." }],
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
    return rows.find(([matches]) => matches)[1];
}
const publicationGateForms = [
    /^github\.repository\s*==\s*'[\w.-]+\/[\w.-]+'$/,
    /^vars\.PM_RELEASE_APPROVED\s*==\s*'true'$/,
    /^\(\s*github\.ref\s*==\s*'refs\/heads\/main'\s*\|\|\s*startsWith\(\s*github\.ref\s*,\s*'refs\/tags\/v'\s*\)\s*\)$/,
];
const publicationGateGrammar = "omit release-enabled, set it to true, or use ${{ ... }} with any of "
    + "github.repository == 'OWNER/REPO', vars.PM_RELEASE_APPROVED == 'true', and "
    + "(github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/v')), joined by && with each check used at most once";
/** Return the first value outside the caller's tag-safe approval grammar. */
function invalidPublicationGateOperand(enabled) {
    if (enabled === true)
        return undefined;
    const source = typeof enabled === "object" ? "<non-scalar value>" : String(enabled);
    const expression = /^\s*\$\{\{([\s\S]*)\}\}\s*$/.exec(source);
    if (!expression)
        return source;
    const seen = new Set();
    // The documented operands are complete matches and none contains &&.
    for (const part of expression[1].split("&&")) {
        const operand = part.trim();
        const form = publicationGateForms.find(pattern => pattern.test(operand));
        if (!form || seen.has(form))
            return operand;
        seen.add(form);
    }
    return undefined;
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
function inputMapping(value) {
    if (value === null || typeof value !== "object" || Array.isArray(value))
        return undefined;
    return value;
}
/**
 * Validate the entire caller contract for a tag dispatch that sends only publication-commit.
 * The approval operands have the same meaning on main and the release tag. The mode forms
 * evaluate false on the tag because it is a dispatch and the retirement input defaults to false.
 */
export function publicationDispatchErrors(dispatchInputs, withBlock) {
    const errors = [];
    const declarations = inputMapping(dispatchInputs) ?? {};
    const commit = inputMapping(declarations["publication-commit"]) ?? {};
    if (commit.type !== "string" || (commit.required !== undefined && commit.required !== false)
        || (commit.default !== undefined && commit.default !== ""))
        errors.push("publication-commit must be an optional string without a default value");
    const inputs = inputMapping(withBlock === undefined ? {} : withBlock);
    if (!inputs)
        return [...errors, "with must be a mapping of reusable workflow inputs"];
    for (const [label, entries] of [["workflow_dispatch inputs", declarations], ["with", inputs]]) {
        const keys = Object.keys(entries);
        if (new Set(keys.map(key => key.toLowerCase())).size !== keys.length)
            errors.push(`${label} contains ambiguous input names that differ only by case`);
    }
    if (inputs["npm-publish"] === false)
        return errors;
    for (const [name, declaration] of Object.entries(declarations)) {
        if (name === "publication-commit")
            continue;
        const input = inputMapping(declaration);
        if (!input || (input.required === true && (input.default === undefined || input.default === null))) {
            errors.push(`workflow_dispatch input ${name} must be optional or have a default value`);
        }
    }
    const retirement = inputMapping(declarations["retire-unpublished"]);
    for (const [name, value] of Object.entries(inputs)) {
        const key = name.toLowerCase();
        const mode = publicationModeForms.get(key);
        if (mode) {
            if (value !== false && !(typeof value === "string" && mode.pattern.test(value)
                && retirement?.type === "boolean" && retirement.default === false)) {
                const received = typeof value === "object" ? "<non-scalar value>" : JSON.stringify(value);
                errors.push(`${name} rejects ${received}. Accepted forms: omit the input, set it to false, or use ${mode.expression} with the boolean workflow_dispatch input retire-unpublished set to default: false`);
            }
        }
        else if (key === "release-enabled") {
            const invalid = invalidPublicationGateOperand(value);
            if (invalid !== undefined)
                errors.push(`${name} rejects operand ${JSON.stringify(invalid)}. Accepted grammar: ${publicationGateGrammar}. Received: ${JSON.stringify(typeof value === "string" ? value : invalid)}`);
        }
        else if (!(typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))
            || (typeof value === "string" && !value.includes("${{")))) {
            const received = typeof value === "object" ? "<non-scalar value>" : String(value);
            errors.push(`${name} must be a context-free literal for release tag dispatch (a string, boolean or finite number). Received: ${received}`);
        }
    }
    return errors;
}
/** Plan from authoritative metadata; verifyReleaseHandoff binds bytes before executing the plan. */
export function decideReleaseContinuation(c, e) {
    if (e.retireUnpublished === true) {
        const decision = decideUnpublishedRetirement(c, e);
        if (decision.kind === "refuse")
            throw new Error(decision.reason);
        return "retire";
    }
    validateReleaseCandidate(c);
    if (!continuationIdentityMatches(c, e))
        throw new Error("Release identity changed");
    if (e.run.repository !== c.repository || e.run.branch !== c.defaultBranch || e.run.sha !== c.baseSha || e.run.workflow !== c.workflow
        || !["schedule", "workflow_dispatch"].includes(e.run.event) || e.run.conclusion !== "success" || e.run.attempt !== c.runAttempt
        || !e.artifactAvailable)
        throw new Error("Untrusted or expired preparation artifact");
    if (c.configDigest !== e.configDigest) {
        if (e.registry === "absent" && !e.attempted && e.tagSha === null && e.releaseSha === null)
            return "stranded";
        throw new Error("Caller configuration changed with publication evidence; operator reconciliation is required");
    }
    if (!e.pr.merged)
        return e.mainSha === c.baseSha ? "pending" : "refresh";
    if (e.pr.state !== "closed" || !e.pr.mergedSha)
        throw new Error("Merged source identity changed");
    const parent = e.mergedParents.length === 1 ? e.mergedParents[0] : null;
    const changedSource = e.mergedTree !== c.tree || parent !== c.baseSha || e.version !== c.version;
    if (e.requiredChecks.length === 0 || e.requiredChecks.some(state => state !== "SUCCESS")
        || !["APPROVED", ""].includes(e.reviewDecision))
        throw new Error("Required protection proof is missing or not green; use reconcile-only with retire-unpublished for verified untouched intent");
    // A protected squash onto a different base can retire an unused receipt for the same occupied version.
    const unattemptedSquash = !e.attempted && e.version === c.version && parent !== null && parent !== c.baseSha
        && /^[a-f0-9]{40}$/.test(parent) && /^[a-f0-9]{40}$/.test(e.mergedTree);
    if (c.npmPublish && (!changedSource || unattemptedSquash) && e.registry === "unverified" && e.registryPredatesPreparation === true
        && e.tagSha === null && e.releaseSha === null)
        return "occupied";
    if ((e.tagSha !== null && e.tagSha !== e.pr.mergedSha) || (e.releaseSha !== null && (e.releaseSha !== e.pr.mergedSha || e.tagSha === null))
        || e.registry === "unverified")
        throw new Error("Live publication identity disagrees");
    if (changedSource) {
        if (e.registry === "absent" && !e.attempted && e.tagSha === null && e.releaseSha === null)
            return "stranded";
        throw new Error("Merged source changed with publication evidence; operator reconciliation is required");
    }
    if (e.registry === "verified" && e.tagSha !== null && e.releaseSha !== null)
        return "complete";
    // A recorded attempt is not evidence of failure: a registry 404 may be delayed visibility.
    if (e.attempted && e.registry === "absent")
        throw new Error("Publication outcome is ambiguous; reconcile registry visibility before retry");
    if (e.publishedToday && (e.registry === "absent" || !c.npmPublish))
        throw new Error("Daily automatic publication cap reached");
    if (e.registry === "verified")
        return "recover";
    if (e.mainSha !== e.pr.mergedSha && e.mergeIsAncestorOfMain !== true) {
        throw new Error("Cannot prove the protected release merge is on current main. Restore its ancestry or explicitly retire the unpublished receipt.");
    }
    if (c.npmPublish && e.releaseSha !== null)
        throw new Error("GitHub Release exists without matching npm publication; operator reconciliation is required");
    if (e.triggerSha !== e.pr.mergedSha && c.npmPublish)
        return "resume";
    return "publish";
}
//# sourceMappingURL=release-continuation.js.map