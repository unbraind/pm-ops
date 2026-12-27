/** Read and classify the reusable workflow deployed at an immutable canonical release SHA. */
import { parseDocument } from "yaml";
import { CaptureRefusal, execFileSync } from "./subprocess.ts";

/** Independent requirements of a deployed daily-release workflow. */
export interface WorkflowCapabilities {
  /** The callee reads the caller's dispatch SHA. */
  tagDispatch: boolean;
  /** A callee job needs checks: read on its execution path. */
  checksRead: boolean;
  /** A callee job runs the native continuation runtime. */
  nativeNode: boolean;
}

/**
 * Read a public GitHub API path with curl, for machines where gh is missing or not signed in.
 *
 * Failures that usually pass, such as a timeout, a lost connection or HTTP 503, are tried twice more.
 *
 * @throws When the path leads to another host, because the request carries the token.
 */
export function readGitHubApi(path: string): string {
  const url = new URL(path, "https://api.github.com/");
  if (url.origin !== "https://api.github.com") throw new Error("Only paths of api.github.com can be read");
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
  return execFileSync("curl", ["--fail", "--silent", "--show-error", "--max-time", "20", "--retry", "2", "--retry-delay", "3", "--retry-connrefused",
    "--header", "Accept: application/vnd.github+json", "--header", "@-", url.href],
  { encoding: "utf8", timeout: 75_000, stdio: ["pipe", "pipe", "pipe"], input: token ? `Authorization: Bearer ${token}\n` : "" });
}

/** Read one deployed workflow file through a single canonical transport. */
function fetchCanonicalWorkflowContent(sha: string, transport: "gh" | "curl"): string {
  if (transport === "gh") {
    return execFileSync("gh", ["api", "--hostname", "github.com",
      `repos/unbraind/pm-ops/contents/.github/workflows/daily-release.yml?ref=${sha}`, "--jq", ".content"],
    { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] });
  }
  const content = (JSON.parse(readGitHubApi(`repos/unbraind/pm-ops/contents/.github/workflows/daily-release.yml?ref=${sha}`)) as { content?: unknown }).content;
  if (typeof content !== "string") throw new Error("canonical workflow content is unavailable");
  return content;
}

/** Decode one deployed workflow read, treating a missing file as no callee at all. */
function decodeCanonicalWorkflow(sha: string, transport: "gh" | "curl"): string | null {
  try {
    return Buffer.from(fetchCanonicalWorkflowContent(sha, transport).trim(), "base64").toString("utf8");
  } catch (error) {
    if (error instanceof CaptureRefusal) throw error;
    const failure = error as { stdout?: string; stderr?: string };
    if (/"status"\s*:\s*(?:"404"|404)(?=\s*[,}])/.test(String(failure.stdout))
      || /(?:\(HTTP 404\)|returned error: 404)$/m.test(String(failure.stderr))) return null;
    throw error;
  }
}

/** Read the reusable workflow file a canonical release commit actually deploys. */
export function readCanonicalWorkflow(sha: string): string | null {
  try {
    return decodeCanonicalWorkflow(sha, "gh");
  } catch (error) {
    // Share the documented transport pair of the canonical tag enumeration, but
    // never retry a refused capture: the input itself must change.
    if (error instanceof CaptureRefusal) throw error;
    return decodeCanonicalWorkflow(sha, "curl");
  }
}

/** Narrow a parsed mapping for structural inspection of a deployed workflow. */
function mapping(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Identify the deployed behavior, ignoring YAML comments and unrelated text. */
export function workflowCapabilities(source: string): WorkflowCapabilities {
  const document = parseDocument(source, { uniqueKeys: true });
  if (document.errors.length) throw new Error("Canonical daily-release.yml is invalid YAML");
  const workflow = mapping(document.toJS());
  if (!Object.hasOwn(mapping(workflow.on), "workflow_call")) throw new Error("Canonical daily-release.yml is not a reusable workflow");
  const jobs = mapping(workflow.jobs);
  const deployedJobs = Object.values(jobs).map(mapping);
  return {
    // The input is declared by the caller. The release jobs read the original
    // event SHA, not a workflow_call input or an expression in an unrelated job.
    tagDispatch: ["reconcile", "release"].every(name => {
      const expression = mapping(mapping(jobs[name]).env).PUBLICATION_COMMIT;
      return typeof expression === "string" && /^\s*\$\{\{\s*github\.event\.inputs\.publication-commit\s*\}\}\s*$/.test(expression);
    }),
    checksRead: mapping(workflow.permissions).checks === "read" || deployedJobs.some(job => mapping(job.permissions).checks === "read"),
    nativeNode: deployedJobs.some(job => Array.isArray(job.steps) && job.steps.some(step =>
      /^\s*node\s+"?(?:[^\n]*\/)?continuation-runtime\.js"?(?:[ \t]|$)/m.test(String(mapping(step).run)))),
  };
}

/**
 * Snapshot each distinct release SHA, retaining missing callees as explicit negative evidence.
 *
 * @param tags - Release tags and their commits.
 * @param readWorkflow - Reads the workflow of a commit.
 * @param known - Results for commits read before, which cannot change. Leave it out after a change to {@link workflowCapabilities}.
 */
export function deriveWorkflowCapabilities(tags: Readonly<Record<string, string>>, readWorkflow = readCanonicalWorkflow, known: Readonly<Partial<Record<string, WorkflowCapabilities | null>>> = {}): Record<string, WorkflowCapabilities | null> {
  const deployed: Record<string, WorkflowCapabilities | null> = {};
  for (const sha of [...new Set(Object.values(tags))].sort()) {
    const before = known[sha];
    if (before !== undefined) {
      deployed[sha] = before;
      continue;
    }
    const source = readWorkflow(sha);
    deployed[sha] = source === null ? null : workflowCapabilities(source);
  }
  return deployed;
}
