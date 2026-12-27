/** Structural and canonical tag provenance checks for shared release workflow callers. */
import { isScalar, parseDocument } from "yaml";
import { auditPublicationDispatch } from "./release-continuation.ts";
import { readCanonicalWorkflow, readGitHubApi, workflowCapabilities, type WorkflowCapabilities } from "./canonical-workflow.ts";
import { assertContinuationSelection } from "./continuation-runtime.ts";
import { CaptureRefusal, execFileSync } from "./subprocess.ts";
import metadata from "./release-metadata.json" with { type: "json" };

/** Resolve canonical release tags, or only one exact tag, including annotated tag peeling. */
export function fetchCanonicalReleaseTags(run: (args: string[]) => string = runCanonicalTagApi, tag?: string): Record<string, string> {
  const tags: Record<string, string> = {};
  const endpoint = tag === undefined ? "repos/unbraind/pm-ops/git/refs/tags" : `repos/unbraind/pm-ops/git/matching-refs/tags/${tag}`;
  const refs = run(["api", "--paginate", endpoint, "--jq", ".[] | [.ref, .object.type, .object.sha] | @tsv"]);
  for (const line of refs.trim().split("\n")) {
    const [ref, initialType, initialSha] = line.split("\t");
    if (!/^refs\/tags\/v\d{4}\.\d{1,2}\.\d{1,2}(?:-\d+)?$/.test(ref)) continue;
    if (tag !== undefined && ref !== `refs/tags/${tag}`) continue;
    let type = initialType, sha = initialSha;
    const seen = new Set<string>();
    while (type === "tag" && /^[a-f0-9]{40}$/.test(sha) && !seen.has(sha)) {
      seen.add(sha);
      [type, sha] = run(["api", `repos/unbraind/pm-ops/git/tags/${sha}`, "--jq", "[.object.type, .object.sha] | @tsv"]).trim().split("\t");
    }
    if (type !== "commit" || !/^[a-f0-9]{40}$/.test(sha)) throw new Error("Cannot verify canonical release tag");
    tags[ref.slice("refs/tags/".length)] = sha;
  }
  return tags;
}

/** Read the public canonical API even when gh authentication or the CLI is unavailable. */
function runCanonicalTagApi(args: string[]): string {
  try {
    return execFileSync("gh", ["api", "--hostname", "github.com", ...args.slice(1)], { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    if (error instanceof CaptureRefusal) throw error;
    const endpoint = args.find(arg => arg.startsWith("repos/"))!.replace("/git/refs/tags", "/git/matching-refs/tags/");
    const response = readGitHubApi(endpoint);
    const data = JSON.parse(response) as { ref: string; object: { type: string; sha: string } }[] | { object: { type: string; sha: string } };
    return Array.isArray(data)
      ? data.map(ref => [ref.ref, ref.object.type, ref.object.sha].join("\t")).join("\n")
      : [data.object.type, data.object.sha].join("\t");
  }
}

/** Explicit provenance outcome; unavailable fresh evidence never counts as approval. */
export interface ReleaseCallerResult {
  /** Whether canonical provenance was verified, refused, or deferred offline. */
  status: "verified" | "refused" | "unverified-offline";
  /** Structural or provenance diagnostics, including an explicit offline deferral. */
  errors: string[];
  /** Accepted legacy-shape observations, each naming an unavailable continuation capability. */
  notes?: string[];
}

/** Narrow arbitrary YAML nodes without assuming that a scalar is a mapping. */
function mapping(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Whether PM_OPS_OFFLINE disables every networked canonical tag lookup.
 *
 * Every path that resolves canonical release tags offline shares this check, so the
 * documented offline mode behaves identically in policy runs, attestation audits and the CLI.
 */
export function isPmOpsOffline(): boolean {
  return process.env.PM_OPS_OFFLINE === "1" || process.env.PM_OPS_OFFLINE === "true";
}

/** Returns why a lookup failed, in parentheses: the last line the program wrote, or the message of the error. */
export function failureReason(error: unknown): string {
  const written = String((error as { stderr?: unknown } | null | undefined)?.stderr ?? "").trim();
  const reason = written === "" ? (error instanceof Error ? error.message : String(error)).split("\n")[0] : written.slice(written.lastIndexOf("\n") + 1);
  return reason === "" ? "" : ` (${reason.slice(0, 200)})`;
}

/** Default resolver: never contacts the canonical API while PM_OPS_OFFLINE is set. */
export function defaultCanonicalTagResolver(tag?: string): Readonly<Record<string, string>> {
  if (isPmOpsOffline()) throw new Error("PM_OPS_OFFLINE is set: canonical release tags are not fetched");
  return fetchCanonicalReleaseTags(runCanonicalTagApi, tag);
}

const bundledWorkflows: Readonly<Partial<Record<string, WorkflowCapabilities | null>>> = metadata.workflows;

/** Read the callee a canonical release commit deploys, or null when it deploys none. */
export type ReleaseCalleeReader = (sha: string) => string | null;

/**
 * Verify a SHA-pinned caller with no embedded jobs, private steps, or inherited secrets.
 *
 * Beyond the tag resolver, a caller with a preloaded Git store can supply the callee
 * workflow. It is consulted only after the exact tag/SHA check and only for a commit
 * outside the bundled snapshot; its missing or invalid result refuses the inspection.
 */
export function inspectReleaseCaller(source: string, resolveTags: ((tag: string) => Readonly<Record<string, string>>) = defaultCanonicalTagResolver, readCallee?: ReleaseCalleeReader): ReleaseCallerResult {
  const document = parseDocument(source, { uniqueKeys: true });
  if (document.errors.length > 0) return { status: "refused", errors: ["release.yml is invalid YAML"] };
  const workflow = mapping(document.toJS());
  const jobs = Object.entries(mapping(workflow.jobs));
  const errors: string[] = [];
  const notes: string[] = [];
  let pin: { tag: string; sha: string } | undefined;
  const trigger = mapping(workflow.on);
  if (jobs.length !== 1) errors.push("release.yml must contain exactly one reusable release job");
  for (const [id, value] of jobs) {
    const job = mapping(value);
    if (typeof job.uses !== "string" || job.uses.includes("0".repeat(40)) || !/^unbraind\/pm-ops\/\.github\/workflows\/daily-release\.yml@[a-f0-9]{40}$/.test(job.uses)) {
      errors.push("release job must call daily-release.yml at a full commit SHA");
    }
    const uses = document.getIn(["jobs", id, "uses"], true);
    const tag = isScalar(uses) ? uses.comment?.trim() : undefined;
    if (!tag || !/^v\d{4}\.\d{1,2}\.\d{1,2}(?:-\d+)?$/.test(tag)) {
      errors.push("release SHA needs a Dependabot version comment naming the exact canonical tag (for example # v2026.07.06 or # v2026.07.06-2)");
    } else {
      pin = { tag, sha: String(job.uses).split("@")[1] };
    }
    if (Object.keys(job).some(key => !["name", "uses", "with", "permissions"].includes(key))) {
      errors.push("release job contains private logic or secrets");
    }
    const permissions = mapping(job.permissions);
    if (["contents", "pull-requests", "actions", "id-token", "issues"].some(key => permissions[key] !== "write")
      || Object.keys(permissions).some(key => !["contents", "pull-requests", "actions", "id-token", "issues", "checks"].includes(key))
      || ("checks" in permissions && permissions.checks !== "read")) {
      errors.push("caller must grant only the reusable workflow permissions at job level");
    }
    const inputs = new Map(Object.entries(mapping(job.with)).map(([key, value]) => [key.toLowerCase(), value]));
    const capabilities = pin === undefined ? undefined : bundledWorkflows[pin.sha];
    const dispatch = auditPublicationDispatch(trigger.workflow_dispatch, job.with, false, capabilities?.tagDispatch !== false);
    errors.push(...dispatch.errors);
    notes.push(...dispatch.notes);
    if (capabilities?.nativeNode !== false) {
      const selector = inputs.has("node-version") ? inputs.get("node-version") : "22.18.0";
      if (typeof selector === "string" && selector.includes("${{")) errors.push("node-version must be a literal selector for the native continuation runtime");
      else {
        try { assertContinuationSelection(selector); }
        catch (error) { errors.push((error as Error).message); }
      }
    }
    if (inputs.has("pm-ops-version")) errors.push("pm-ops version must be derived from the workflow release tag");
    if (capabilities === null) errors.push("the canonical release commit has no reusable daily-release.yml");
    else if (capabilities?.checksRead !== false && permissions.checks !== "read") {
      errors.push("caller permissions must grant checks: read unless the pinned reusable workflow does not request it");
    }
  }
  if (workflow.permissions === null || typeof workflow.permissions !== "object" || Object.keys(workflow.permissions).length !== 0) {
    errors.push("caller workflow permissions must be empty; grants belong to the call job");
  }
  if (!("schedule" in trigger) || !("workflow_dispatch" in trigger)) errors.push("caller must allow schedule and workflow_dispatch continuation");
  if (Object.keys(trigger).some(key => !["schedule", "workflow_dispatch"].includes(key))) errors.push("caller permits an unsafe release trigger");
  if (Object.keys(workflow).some(key => !["name", "on", "permissions", "jobs"].includes(key))) errors.push("caller contains private workflow logic");
  if (errors.length > 0 || pin === undefined) return { status: "refused", errors };
  const observed = notes.length > 0 ? { notes } : {};
  let tags: Readonly<Record<string, string>>;
  try {
    tags = resolveTags(pin.tag);
  } catch (error) {
    if (error instanceof CaptureRefusal) return { status: "refused", errors: [error.message] };
    tags = metadata.tags;
    if (!(pin.tag in tags)) return { status: "unverified-offline", errors: [`unverified-offline: canonical release tag is absent from the bundled snapshot; retry online to verify SHA provenance${failureReason(error)}`], ...observed };
  }
  if (tags[pin.tag] !== pin.sha) {
    return { status: "refused", errors: ["release SHA must match the exact canonical pm-ops release tag named in its comment (including v prefix, zero padding and any -N suffix)"] };
  }
  // A canonical tag is provenance, not proof it contains a reusable workflow.
  const calleeRead = "unverified-offline: canonical daily-release.yml could not be read; retry online to verify the callee";
  if (bundledWorkflows[pin.sha] === undefined) {
    // Offline without a local or bundled callee defers before any transport starts.
    if (readCallee === undefined && isPmOpsOffline()) return { status: "unverified-offline", errors: [calleeRead], ...observed };
    let callee: string | null;
    try {
      callee = readCallee === undefined ? readCanonicalWorkflow(pin.sha) : readCallee(pin.sha);
      if (callee !== null) workflowCapabilities(callee);
    } catch (error) {
      if (error instanceof CaptureRefusal) return { status: "refused", errors: [error.message] };
      // A preloaded callee that cannot be read or parsed is a local defect, not an offline deferral.
      return readCallee === undefined
        ? { status: "unverified-offline", errors: [calleeRead + failureReason(error)], ...observed }
        : { status: "refused", errors: [(error as Error).message] };
    }
    if (callee === null) return { status: "refused", errors: ["the canonical release commit has no reusable daily-release.yml"] };
  }
  return { status: "verified", errors: [], ...observed };
}

/** Compatibility diagnostics; use inspectReleaseCaller to distinguish offline deferral from refusal. */
export function checkReleaseCaller(source: string, releaseTags?: Readonly<Record<string, string>>): string[] {
  return inspectReleaseCaller(source, releaseTags === undefined ? undefined : () => releaseTags).errors;
}
