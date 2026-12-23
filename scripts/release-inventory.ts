/** Read-only migration inventory of pending Daily Release intent; it performs GitHub reads only. */
import { activeIntentInventory, decideReceiptTransition, githubApi, type ReleaseApi } from "./release-continuation.ts";
import { isMainInvocation } from "./main-invocation.ts";

/** Bot-created issue and PR records the bounded creator-filtered index can read completely. */
export const discoveryRecordLimit = 10_000;

/** One release PR whose authenticated receipt the production probe still treats as active. */
export interface IntentInventoryRow {
  /** Bot release PR number. */
  number: number;
  /** Lifecycle state of the pull request. */
  state: "open" | "merged" | "closed-unmerged";
  /** Exact leased head the receipt names. */
  head: string;
  /** Package version the receipt prepares. */
  version: string;
  /** Release tag the receipt prepares. */
  tag: string;
  /** Whether a workflow comment journal carries the receipt instead of the PR description. */
  source: "description" | "comment";
}

/** Complete read-only inventory of one repository's pending release intent. */
export interface IntentInventory {
  /** Active receipts in discovery order. */
  rows: IntentInventoryRow[];
  /** Open release PRs without any active receipt, such as leftovers of an earlier release workflow. */
  unreceipted: number[];
  /** Bot-created issue and PR records read across every creator-filtered page. */
  records: number;
  /** Admission decision the hourly probe takes for the same receipts; it is reported, never acted on. */
  decision: ReturnType<typeof decideReceiptTransition>;
}

/**
 * List every active release intent exactly as the production probe discovers it.
 *
 * Reuses the shared discovery: complete creator-filtered pagination, legacy description
 * receipts, authenticated workflow comment receipts and the exact-head terminal
 * classification. Unreadable or incomplete evidence propagates as an error.
 */
export async function inventoryReleaseIntents(repository: string, base: string, workflow: string, api: ReleaseApi = githubApi): Promise<IntentInventory> {
  let records = 0;
  const counting: ReleaseApi = async (path, method, body) => {
    const data = await api(path, method, body);
    if (path.includes("/issues?state=all&creator=")) records += (data as unknown[]).length;
    return data;
  };
  const { candidates, facts, open } = await activeIntentInventory(repository, base, workflow, counting);
  const rows = [...candidates].map(([number, { receipt, source }]) => ({
    number, state: facts.find(fact => fact.number === number)!.state, head: receipt.candidate.headSha,
    version: receipt.candidate.version, tag: receipt.candidate.tag, source,
  }));
  return { rows, unreceipted: [...open].filter(number => !candidates.has(number)), records, decision: decideReceiptTransition(facts, { operation: "probe", operator: false }) };
}

/** Render the inventory as stable lines for a migration PR. */
export function formatIntentInventory(inventory: IntentInventory): string[] {
  const { decision } = inventory;
  const outcome = decision.kind === "leader" ? `leader` : `${decision.kind}:${decision.reason}`;
  return [
    `records=${inventory.records} limit=${discoveryRecordLimit}`,
    ...inventory.rows.map(row => `#${row.number} ${row.state} ${row.head} ${row.tag} ${row.source}`),
    ...inventory.unreceipted.map(number => `#${number} open without-receipt`),
    `active=${inventory.rows.length} decision=${outcome}`,
  ];
}

/** Positional command-line arguments of the inventory. */
export interface InventoryArguments {
  /** OWNER/REPO of the fleet package. */
  repository: string;
  /** Default branch the release PRs target. */
  base: string;
  /** Path of the package's Daily Release caller workflow. */
  workflow: string;
}

const usage = "usage: node scripts/release-inventory.ts OWNER/REPO [BASE] [WORKFLOW]";

/** Validate the positional inventory arguments. */
export function parseInventoryArguments(argv: readonly string[]): InventoryArguments {
  const [repository, base = "main", workflow = ".github/workflows/release.yml", ...extra] = argv;
  if (!/^[A-Za-z0-9_][\w.-]*\/[A-Za-z0-9_][\w.-]*$/.test(repository ?? "") || !/^[\w.-]+$/.test(base)
    || !/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(workflow) || extra.length) throw new Error(usage);
  return { repository: repository!, base, workflow };
}

/** Exit code of one inventory run; unreadable evidence or a refused admission fails. */
export async function runIntentInventory(argv: readonly string[], write: (line: string) => void, warn: (line: string) => void,
  inventory: (repository: string, base: string, workflow: string) => Promise<IntentInventory> = (r, b, w) => inventoryReleaseIntents(r, b, w)): Promise<number> {
  let args: InventoryArguments;
  try {
    args = parseInventoryArguments(argv);
  } catch (error) {
    warn((error as Error).message);
    return 2;
  }
  let result: IntentInventory;
  try {
    result = await inventory(args.repository, args.base, args.workflow);
  } catch (error) {
    warn(String(error));
    return 1;
  }
  for (const line of formatIntentInventory(result)) write(line);
  return result.decision.kind === "refuse" ? 1 : 0;
}

if (isMainInvocation(process.argv, import.meta.url)) {
  runIntentInventory(process.argv.slice(2), line => console.log(line), line => console.error(line)).then(code => { process.exitCode = code; });
}
