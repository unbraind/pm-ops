/** Dispatch the caller at the protected squash so GitHub signs the original source commit. */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type * as Yaml from "yaml";
import { publicationDispatchErrors } from "../release-continuation.ts";
import { ensureReleaseRuntime, workflowToolsRoot } from "./release-runtime.ts";
import { publicationTagRef } from "../release-provenance.ts";
import { tagObjectCommit, type ReleaseApi } from "./release-continuation.ts";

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

/** Load the locked parser only when an actual handoff needs to read a caller. */
export function publicationYaml(root = workflowToolsRoot, install = ensureReleaseRuntime): Pick<typeof Yaml, "parseDocument"> {
  const installed = join(root, "node_modules/yaml");
  const privateParser = join(root, ".github/release-runtime/node_modules/yaml");
  if (existsSync(installed)) return createRequire(import.meta.url)(installed) as typeof Yaml;
  install(root);
  return createRequire(import.meta.url)(privateParser) as typeof Yaml;
}

/** Require a usable caller at the merge before the release tag can block retirement. */
async function assertPublicationDispatch(api: ReleaseApi, repo: string, workflow: string, commit: string): Promise<void> {
  const file = await api(`${repo}/contents/${workflow}?ref=${commit}`) as { content?: string; encoding?: string } | null;
  const remedy = "Release caller cannot accept tag dispatch. Retire untouched intent on main, adopt the caller template and prepare again.";
  if (file?.encoding !== "base64" || typeof file.content !== "string") throw new Error(remedy + " Caller YAML is unavailable.");
  const document = publicationYaml().parseDocument(Buffer.from(file.content, "base64").toString("utf8"), { uniqueKeys: true });
  if (document.errors.length) throw new Error(remedy + " Caller YAML is invalid.");
  const caller = document.toJS() as {
    on?: { workflow_dispatch?: { inputs?: unknown } };
    jobs?: Record<string, { if?: unknown; with?: unknown } | null>;
  } | null;
  const jobs = Object.values(caller?.jobs ?? {});
  const [job] = jobs;
  if (jobs.length !== 1 || !job || job.if !== undefined) {
    throw new Error(remedy + " Expected one reusable job with approval in release-enabled and an explicit publication-commit input.");
  }
  const errors = publicationDispatchErrors(caller?.on?.workflow_dispatch?.inputs, job.with);
  if (errors.length) throw new Error(remedy + " " + errors.join(". "));
}

type TagRef = { ref?: string; object?: { type: string; sha: string } };

/** Let a newly written ref settle without retrying any visible disagreement. */
export async function readCreatedTag(api: ReleaseApi, path: string, wait: (ms: number) => Promise<void> = delay): Promise<TagRef> {
  let ref = await api(path) as TagRef | null;
  for (const backoff of [1_000, 2_000, 4_000, 8_000]) {
    if (ref !== null) break;
    await wait(backoff);
    ref = await api(path) as TagRef | null;
  }
  if (ref === null) throw new Error("Release continuation tag not yet readable. Retry reconciliation on main.");
  return ref;
}

/** Create the lightweight release tag once and read it back before dispatching its exact commit. */
export async function resumeMergedRelease(repository: string, workflow: string, commit: string, trigger: string, tag: string, api: ReleaseApi, wait: (ms: number) => Promise<void> = delay): Promise<string> {
  const fullRef = publicationTagRef(tag);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(workflow)
    || ![trigger, commit].every(sha => /^[a-f0-9]{40}$/.test(sha))) throw new Error("Invalid release continuation dispatch identity");
  const repo = "repos/" + repository;
  await assertPublicationWorkflow(repository, workflow, commit, trigger, api);
  await assertPublicationDispatch(api, repo, workflow, commit);
  const caller = repo + "/actions/workflows/" + workflow.split("/").at(-1);
  const history = await api(`${caller}/runs?event=workflow_dispatch&actor=github-actions%5Bbot%5D&branch=${encodeURIComponent(tag)}&head_sha=${commit}&per_page=1`) as {
    total_count: number; workflow_runs: { status: string; conclusion: string | null; head_sha: string; head_branch: string }[];
  } | null;
  if (!history || !Number.isSafeInteger(history.total_count) || history.total_count < 0 || !Array.isArray(history.workflow_runs)
    || history.workflow_runs.length !== Math.min(1, history.total_count)) throw new Error("Unreadable release dispatch history. Retry reconciliation on main.");
  const [latest] = history.workflow_runs;
  const active = latest && ["queued", "in_progress", "waiting", "pending", "requested"].includes(latest.status);
  if (latest) {
    if (latest.head_sha !== commit || latest.head_branch !== tag) throw new Error("Release dispatch history disagrees with the protected merge. Inspect the caller run.");
    if (!active && (latest.status !== "completed" || !["failure", "cancelled", "timed_out"].includes(latest.conclusion ?? ""))) {
      throw new Error("Previous dispatch did not complete the active release receipt. Inspect its release job and retry the exact-commit run.");
    }
  }
  const refPath = `${repo}/git/ref/tags/${tag}`;
  const created = await api(refPath) === null;
  if (created) {
    if (active) throw new Error("Release tag disappeared while a dispatch was active. Inspect the caller run before retrying.");
    await api(repo + "/git/refs", "POST", { ref: fullRef, sha: commit });
  }
  const ref = created ? await readCreatedTag(api, refPath, wait) : await api(refPath) as TagRef | null;
  const resolved = ref?.ref === fullRef && ref.object ? await tagObjectCommit(api, repository, { object: ref.object }) : null;
  if (resolved !== commit) {
    throw new Error("Release continuation ref disagrees with the protected merge. Inspect the ref before retrying.");
  }
  if (active) return "Exact-commit publication is pending for " + commit;
  try {
    await api(caller + "/dispatches", "POST", { ref: fullRef, inputs: { "publication-commit": commit } });
  } catch (cause) {
    throw new Error("Tag dispatch failed. Check the caller's publication-commit input and actions: write grant, then retry from main. " + String(cause), { cause });
  }
  return "Requested exact-commit publication for " + commit;
}
