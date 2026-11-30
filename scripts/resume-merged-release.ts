/** Dispatch the caller at the protected squash so GitHub signs the original source commit. */
import { publicationBranch } from "../release-provenance.ts";
import type { ReleaseApi } from "./release-continuation.ts";

/** Refuse an historical workflow whose dispatch would execute a different caller or local reusable job. */
export async function assertPublicationWorkflow(repository: string, workflow: string, commit: string, main: string, api: ReleaseApi): Promise<void> {
  const repo = "repos/" + repository;
  const paths = repository === "unbraind/pm-ops" ? [workflow, ".github/workflows/daily-release.yml"] : [workflow];
  for (const path of paths) {
    const blob = async (sha: string) => (await api(`${repo}/contents/${path}?ref=${sha}`) as { sha?: string } | null)?.sha;
    const historical = await blob(commit);
    if (!historical || !/^[a-f0-9]{40}$/.test(historical) || historical !== await blob(main)) {
      throw new Error("Release workflow changed since the merge. Review the original workflow and reconcile the retained receipt before retrying.");
    }
  }
}

/** Branch rule data used to prove that GitHub will keep the resolved ref fixed. */
interface RefRule {
  type: string;
  parameters?: { update_allows_fetch_and_merge?: boolean };
}

/** Refuse an update rule that leaves fetch-and-merge enabled or cannot prove the exception is disabled. */
function preventsRefChange(rule: RefRule, type: string): boolean {
  return rule.type === type && (type !== "update" || rule.parameters === undefined || rule.parameters?.update_allows_fetch_and_merge === false);
}

/** Require GitHub to enforce ref immutability while resolving the dispatch, including deletion/recreation. */
async function assertPublicationBranchLocked(repo: string, branch: string, api: ReleaseApi): Promise<void> {
  const remedy = "Cannot verify the publication branch lock. Require active update and deletion rules with no bypass actors or fetch-and-merge exception, and retry reconciliation on main.";
  try {
    const applied = await api(repo + "/rules/branches/" + encodeURIComponent(branch)) as (RefRule & { ruleset_id: number })[];
    for (const type of ["update", "deletion"]) {
      const ids = new Set(applied.filter(rule => preventsRefChange(rule, type) && Number.isSafeInteger(rule.ruleset_id) && rule.ruleset_id > 0).map(rule => rule.ruleset_id));
      let enforced = false;
      for (const id of ids) {
        const policy = await api(repo + "/rulesets/" + id) as { id: number; target: string; enforcement: string; bypass_actors?: unknown[]; rules: RefRule[] } | null;
        if (policy?.id === id && policy.target === "branch" && policy.enforcement === "active" && Array.isArray(policy.bypass_actors)
          && policy.bypass_actors.length === 0 && Array.isArray(policy.rules) && policy.rules.some(rule => preventsRefChange(rule, type))) {
          enforced = true;
          break;
        }
      }
      if (!enforced) throw new Error("Missing enforced rule: " + type);
    }
  } catch (cause) {
    throw new Error(remedy, { cause });
  }
}

/** Create a deterministic ref once. A retry can reuse it only at the admitted commit. */
export async function resumeMergedRelease(repository: string, workflow: string, commit: string, trigger: string, api: ReleaseApi): Promise<string> {
  const branch = publicationBranch(commit);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(workflow)
    || !/^[a-f0-9]{40}$/.test(trigger)) throw new Error("Invalid release continuation dispatch identity");
  const repo = "repos/" + repository;
  await assertPublicationWorkflow(repository, workflow, commit, trigger, api);
  await assertPublicationBranchLocked(repo, branch, api);
  const refPath = `${repo}/git/ref/heads/${branch}`;
  if (await api(refPath) === null) await api(repo + "/git/refs", "POST", { ref: "refs/heads/" + branch, sha: commit });
  const ref = await api(refPath) as { ref: string; object: { type: string; sha: string } } | null;
  if (ref?.ref !== "refs/heads/" + branch || ref.object?.type !== "commit" || ref.object.sha !== commit) {
    throw new Error("Release continuation ref disagrees with the protected merge. Inspect the ref before retrying.");
  }
  const caller = repo + "/actions/workflows/" + workflow.split("/").at(-1);
  const history = await api(`${caller}/runs?event=workflow_dispatch&actor=github-actions%5Bbot%5D&branch=${encodeURIComponent(branch)}&head_sha=${commit}&per_page=1`) as {
    total_count: number; workflow_runs: { status: string; conclusion: string | null; head_sha: string; head_branch: string }[];
  } | null;
  if (!history || !Number.isSafeInteger(history.total_count) || history.total_count < 0 || !Array.isArray(history.workflow_runs)
    || history.workflow_runs.length !== Math.min(1, history.total_count)) throw new Error("Unreadable release dispatch history. Retry reconciliation on main.");
  const [latest] = history.workflow_runs;
  if (latest) {
    if (latest.head_sha !== commit || latest.head_branch !== branch) throw new Error("Release dispatch history disagrees with the protected merge. Inspect the caller run.");
    if (["queued", "in_progress", "waiting", "pending", "requested"].includes(latest.status)) return "Exact-commit publication is pending for " + commit;
    if (latest.status !== "completed" || !["failure", "cancelled", "timed_out"].includes(latest.conclusion ?? "")) throw new Error("Previous dispatch did not complete the active release receipt. Inspect its release job and retry the exact-commit run.");
  }
  await api(caller + "/dispatches", "POST", { ref: "refs/heads/" + branch });
  return "Requested exact-commit publication for " + commit;
}
