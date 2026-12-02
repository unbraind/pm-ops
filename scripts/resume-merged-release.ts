/** Dispatch the caller at the protected squash so GitHub signs the original source commit. */
import { publicationTagRef } from "../release-provenance.ts";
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

/** Create the lightweight release tag once and read it back before dispatching its exact commit. */
export async function resumeMergedRelease(repository: string, workflow: string, commit: string, trigger: string, tag: string, api: ReleaseApi): Promise<string> {
  const fullRef = publicationTagRef(tag);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(workflow)
    || ![trigger, commit].every(sha => /^[a-f0-9]{40}$/.test(sha))) throw new Error("Invalid release continuation dispatch identity");
  const repo = "repos/" + repository;
  await assertPublicationWorkflow(repository, workflow, commit, trigger, api);
  const refPath = `${repo}/git/ref/tags/${tag}`;
  if (await api(refPath) === null) await api(repo + "/git/refs", "POST", { ref: fullRef, sha: commit });
  const ref = await api(refPath) as { ref: string; object: { type: string; sha: string } } | null;
  if (ref?.ref !== fullRef || ref.object?.type !== "commit" || ref.object.sha !== commit) {
    throw new Error("Release continuation ref disagrees with the protected merge. Inspect the ref before retrying.");
  }
  const caller = repo + "/actions/workflows/" + workflow.split("/").at(-1);
  const history = await api(`${caller}/runs?event=workflow_dispatch&actor=github-actions%5Bbot%5D&branch=${encodeURIComponent(tag)}&head_sha=${commit}&per_page=1`) as {
    total_count: number; workflow_runs: { status: string; conclusion: string | null; head_sha: string; head_branch: string }[];
  } | null;
  if (!history || !Number.isSafeInteger(history.total_count) || history.total_count < 0 || !Array.isArray(history.workflow_runs)
    || history.workflow_runs.length !== Math.min(1, history.total_count)) throw new Error("Unreadable release dispatch history. Retry reconciliation on main.");
  const [latest] = history.workflow_runs;
  if (latest) {
    if (latest.head_sha !== commit || latest.head_branch !== tag) throw new Error("Release dispatch history disagrees with the protected merge. Inspect the caller run.");
    if (["queued", "in_progress", "waiting", "pending", "requested"].includes(latest.status)) return "Exact-commit publication is pending for " + commit;
    if (latest.status !== "completed" || !["failure", "cancelled", "timed_out"].includes(latest.conclusion ?? "")) throw new Error("Previous dispatch did not complete the active release receipt. Inspect its release job and retry the exact-commit run.");
  }
  try {
    await api(caller + "/dispatches", "POST", { ref: fullRef, inputs: { "publication-commit": commit } });
  } catch (cause) {
    throw new Error("Tag dispatch failed. Check the caller's publication-commit input and actions: write grant, then retry from main. " + String(cause), { cause });
  }
  return "Requested exact-commit publication for " + commit;
}
