/**
 * Canonical TypeScript duplication analysis and fail-closed gate for the fleet.
 *
 * jscpd 5 runs as a self-contained Rust binary with a validated JSON report.
 * Source discovery uses Node's built-in glob and preserves the authored scope.
 */
import { readRegularText } from "./regular-input.ts";
import { glob, lstat, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, matchesGlob, relative, resolve, sep } from "node:path";
import { withCleanup } from "./scratch-cleanup.ts";
import { spawnSync } from "./subprocess.ts";

/**
 * Default globs scanned by the duplication gate: every authored TypeScript
 * source (`.ts`, `.tsx`, `.mts`, `.cts`) in the repository.
 */
export const DEFAULT_DUPLICATION_GLOBS: readonly string[] = ["**/*.{ts,tsx,mts,cts}"];

/** A clone pair with repository-relative file names and inclusive line ranges. */
export interface DuplicationClone {
  /** First cloned file and its inclusive source line range. */
  readonly first: { readonly file: string; readonly startLine: number; readonly endLine: number };
  /** Second cloned file and its inclusive source line range. */
  readonly second: { readonly file: string; readonly startLine: number; readonly endLine: number };
}

/** The measured result returned by the programmatic duplication analyzer. */
export interface DuplicationReport {
  /** Aggregate duplicated-line percentage implied by jscpd's line counts. */
  readonly percentage: number;
  /** Total source lines scanned by jscpd. */
  readonly totalLines: number;
  /** Lines counted as duplicated by jscpd. */
  readonly duplicatedLines: number;
  /** Number of TypeScript source files actually analyzed by jscpd. */
  readonly sources: number;
  /** In-scope files matched by the globs but skipped by jscpd. */
  readonly skippedSources: readonly string[];
  /** Number of clone pairs returned by jscpd. */
  readonly cloneCount: number;
  /** Every clone pair, including pairs below the configured threshold. */
  readonly clones: readonly DuplicationClone[];
}

/** Process and repository boundaries accepted by {@link runDuplicationGate}. */
export interface DuplicationGateOptions {
  /** Repository root containing package.json and the TypeScript files to scan. */
  readonly repoRoot?: string;
  /** Glob patterns passed to jscpd; defaults to every TypeScript file. */
  readonly globs?: readonly string[];
  /** Minimum jscpd token count; defaults to 50 for direct analysis callers. */
  readonly minTokens?: number;
  /** Success logger used by the launcher and behavioral tests. */
  readonly log?: (message: string) => void;
  /** Failure logger used by the launcher and behavioral tests. */
  readonly error?: (message: string) => void;
  /** Exit boundary used to assert fail-closed behavior without ending a test process. */
  readonly exit?: (code: number) => never;
}

interface DuplicationGateConfig {
  readonly threshold: number;
  readonly minTokens: number;
}

/** One cloned file end as reported by jscpd 5's JSON reporter. */
interface ReportedCloneEnd {
  /** Absolute file path, because the analyzer runs jscpd with `--absolute`. */
  readonly name: string;
  /** First cloned line, inclusive. */
  readonly start: number;
  /** Last cloned line, inclusive. */
  readonly end: number;
}

/** One clone pair as reported by jscpd 5's JSON reporter. */
interface ReportedClone {
  readonly firstFile: ReportedCloneEnd;
  readonly secondFile: ReportedCloneEnd;
  /** Whole-line span of the clone, at least one line per the analyzer's floor. */
  readonly lines: number;
}

/** jscpd 5's JSON report shape, as written by its `json` reporter. */
interface ReportedAnalysis {
  readonly duplicates: readonly ReportedClone[];
  readonly statistics: {
    readonly total: { readonly lines: number; readonly duplicatedLines: number; readonly sources: number };
  };
}

/** Directory of the installed jscpd 5 package. */
interface JscpdInstallation {
  readonly packageDir: string;
}

const defaultRepoRoot = process.cwd();
const MAX_DUPLICATION_LINES = Number.MAX_SAFE_INTEGER;
const MAX_DUPLICATION_SIZE = `${Number.MAX_SAFE_INTEGER}b`;
const DUPLICATION_IGNORES = [
  "**/node_modules/**",
  "**/dist/**",
  "**/dist-test/**",
  "**/coverage/**",
  "**/.git/**",
  "**/.agents/pm/extensions/**",
  "**/*.d.ts",
  "**/*.d.mts",
  "**/*.d.cts",
] as const;
const require = createRequire(import.meta.url);

/**
 * Conservative byte budget for the explicit jscpd scan-path arguments.
 *
 * Windows builds its child command line with a hard 32 767-character limit,
 * far below the Linux argv ceiling, so the explicit path list switches to a
 * temporary jscpd config file once it alone would crowd that limit; the fixed
 * flags and per-argument quoting still need the remaining headroom.
 */
const MAX_SCAN_PATH_ARGV_BYTES = 16 * 1024;

/** Return whether an unknown JSON value is a record with string keys. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Require a record-shaped JSON value from jscpd's report, failing closed otherwise. */
function expectRecord(value: unknown, context: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`duplication: jscpd report ${context} is not an object`);
  return value;
}

/** Require a finite number field of a jscpd report record, failing closed otherwise. */
function expectNumber(record: Record<string, unknown>, key: string, context: string): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`duplication: jscpd report ${context} is not a number`);
  }
  return value;
}

/** Require a string field of a jscpd report record, failing closed otherwise. */
function expectString(record: Record<string, unknown>, key: string, context: string): string {
  const value = record[key];
  if (typeof value !== "string") throw new Error(`duplication: jscpd report ${context} is not a string`);
  return value;
}

/** Require one cloned file end of a jscpd 5 report record. */
function expectCloneEnd(value: unknown, context: string): ReportedCloneEnd {
  const record = expectRecord(value, context);
  return {
    name: expectString(record, "name", `${context}.name`),
    start: expectNumber(record, "start", `${context}.start`),
    end: expectNumber(record, "end", `${context}.end`),
  };
}

/**
 * Parse and validate a jscpd 5 JSON report.
 *
 * Every field the duplication gate consumes is checked, so a jscpd output
 * format change fails the gate closed instead of silently reporting zero.
 * jscpd 5.4 counts overlapping clone regions once per clone, so
 * `duplicatedLines` may exceed the total `lines` of the scanned sources; the
 * fail-closed bound is instead the sum of the reported clone spans, which no
 * real report can exceed without double-counting clones themselves.
 *
 * @param report - The parsed `jscpd-report.json` value.
 * @returns The clone pairs and aggregate line statistics, validated.
 */
export function parseJscpdReport(report: unknown): ReportedAnalysis {
  const root = expectRecord(report, "root");
  const duplicates = root.duplicates;
  if (!Array.isArray(duplicates)) throw new Error("duplication: jscpd report duplicates is not an array");
  const clones = duplicates.map((clone) => {
    const record = expectRecord(clone, "clone");
    const lines = expectNumber(record, "lines", "clone.lines");
    if (!Number.isInteger(lines) || lines < 1) {
      throw new Error("duplication: jscpd report clone.lines is not a positive integer span");
    }
    return {
      firstFile: expectCloneEnd(record.firstFile, "clone.firstFile"),
      secondFile: expectCloneEnd(record.secondFile, "clone.secondFile"),
      lines,
    };
  });
  const statistics = expectRecord(root.statistics, "statistics");
  const total = expectRecord(statistics.total, "statistics.total");
  const lines = expectNumber(total, "lines", "statistics.total.lines");
  const duplicatedLines = expectNumber(total, "duplicatedLines", "statistics.total.duplicatedLines");
  const sources = expectNumber(total, "sources", "statistics.total.sources");
  const cloneLineSpans = clones.reduce((total, clone) => total + clone.lines, 0);
  const largestCloneSpan = clones.reduce((largest, clone) => Math.max(largest, clone.lines), 0);
  // Impossible counts could compute a passing percentage or false completeness.
  if (
    !Number.isInteger(lines) ||
    lines < 0 ||
    largestCloneSpan > lines ||
    !Number.isInteger(duplicatedLines) ||
    duplicatedLines < 0 ||
    duplicatedLines > cloneLineSpans ||
    !Number.isInteger(sources) ||
    sources < 0
  ) {
    throw new Error("duplication: jscpd report statistics.total contains impossible counts");
  }
  return { duplicates: clones, statistics: { total: { lines, duplicatedLines, sources } } };
}

/** Parse and validate the package-level duplication gate contract. */
function readDuplicationConfig(manifest: Record<string, unknown>): DuplicationGateConfig | undefined {
  if (!isRecord(manifest.duplicationGate)) return undefined;
  const block = manifest.duplicationGate;
  const threshold = block.threshold;
  const minTokens = block.minTokens;
  if (
    typeof threshold !== "number" ||
    !Number.isFinite(threshold) ||
    threshold < 0 ||
    threshold > 100
  ) return undefined;
  if (
    minTokens !== undefined &&
    (typeof minTokens !== "number" || !Number.isInteger(minTokens) || minTokens < 1)
  ) return undefined;
  return { threshold, minTokens: minTokens ?? 50 };
}

/** Convert jscpd's source identifier into a stable repository-relative path. */
function relativeSource(repoRoot: string, sourceId: string): string {
  return relative(repoRoot, resolve(repoRoot, sourceId)).split(sep).join("/");
}

/** Convert one cloned file end into the public report's file and line-range shape. */
function cloneEnd(repoRoot: string, sourceId: string, startLine: number, endLine: number): DuplicationClone["first"] {
  return { file: relativeSource(repoRoot, sourceId), startLine, endLine };
}

/** Convert one jscpd 5 clone into the public report's line-range shape. */
function mapReportedClone(repoRoot: string, clone: ReportedClone): DuplicationClone {
  return {
    first: cloneEnd(repoRoot, clone.firstFile.name, clone.firstFile.start, clone.firstFile.end),
    second: cloneEnd(repoRoot, clone.secondFile.name, clone.secondFile.start, clone.secondFile.end),
  };
}

/** Turn configured glob entries into the one brace-union pattern jscpd accepts. */
function combineGlobs(globs: readonly string[]): string {
  if (globs.length === 0) throw new Error("duplication-gate: at least one source glob is required");
  return globs.length === 1 ? globs[0]! : `{${globs.join(",")}}`;
}

/** One comma brace union located by the linear leftmost-union scanner. */
interface BraceUnion {
  /** Index of the union's opening brace. */
  readonly start: number;
  /** Index of the union's closing brace. */
  readonly end: number;
  /** Number of commas between the union's braces, so `alternatives` is `commas + 1`. */
  readonly commas: number;
}

/**
 * Locate the leftmost expandable brace union with one linear, backtrack-free pass.
 *
 * The union is the first `{` whose closing `}` arrives before any other `{`
 * and whose content contains at least one `,`, so nested and non-comma braces
 * are left untouched. Commas are only counted, never materialised, so a
 * wide hostile union is refused before its alternatives are ever built. This
 * replaces the backtracking regular expression CodeQL flags as polynomial
 * (js/polynomial-redos): every character is examined at most once, and a
 * candidate scan that reaches a nested `{` simply restarts from that brace
 * while a comma-less `{...}` resumes after its closing brace, so hostile
 * inputs such as `{{,` followed by many commas cost one pass instead of
 * polynomial backtracking.
 *
 * @param pattern - The combined glob pattern to scan.
 * @returns The leftmost union, or `undefined` when nothing can be expanded.
 */
function firstBraceUnion(pattern: string): BraceUnion | undefined {
  let start = pattern.indexOf("{");
  while (start >= 0) {
    let commas = 0;
    let index = start + 1;
    let nested = -1;
    let closed = -1;
    while (index < pattern.length) {
      const character = pattern[index]!;
      if (character === "{") {
        nested = index;
        break;
      }
      if (character === "}") {
        closed = index;
        break;
      }
      if (character === ",") commas += 1;
      index += 1;
    }
    if (closed >= 0) {
      if (commas > 0) return { start, end: closed, commas };
      start = pattern.indexOf("{", closed + 1);
      continue;
    }
    if (nested < 0) return undefined;
    start = nested;
  }
  return undefined;
}

/**
 * Maximum brace-union alternatives one configured glob may expand into.
 *
 * The duplication gate refuses a configured glob whose brace expansion would
 * produce more than this many alternatives, so a hostile configuration
 * cannot explode memory; realistic configurations expand to a handful.
 */
export const MAX_GLOB_UNION_ALTERNATIVES = 1024;

/**
 * Expand comma brace unions so leading negative alternatives remain excludes.
 *
 * The leftmost expandable union is expanded first and every alternative is
 * expanded recursively before the next, preserving the exact left-to-right
 * expansion order; nested and non-comma braces are left literal. Expansion is
 * refused with a clear error as soon as it would exceed
 * {@link MAX_GLOB_UNION_ALTERNATIVES} alternatives: every alternative always
 * contributes at least one expanded pattern, so a union wider than the
 * remaining budget overflows immediately, before its alternatives are built.
 *
 * @param pattern - The combined glob pattern to expand.
 * @returns The expanded patterns, in the previous left-to-right order.
 * @throws When the expansion would exceed {@link MAX_GLOB_UNION_ALTERNATIVES}.
 */
export function expandGlobUnions(pattern: string): string[] {
  return expandGlobUnionsWithin(pattern, MAX_GLOB_UNION_ALTERNATIVES, pattern);
}

/**
 * Expand brace unions under a remaining alternative budget.
 *
 * Every alternative contributes at least one expanded pattern, so a union
 * whose alternative count exceeds the remaining budget always overflows and
 * is refused before its alternatives are split; otherwise each alternative
 * is expanded with the budget the alternatives already produced have not
 * consumed.
 *
 * @param pattern - The combined glob pattern to expand.
 * @param budget - Maximum alternatives still allowed from this pattern.
 * @param original - The original configured pattern, reported on refusal.
 * @returns The expanded patterns, in the previous left-to-right order.
 */
function expandGlobUnionsWithin(pattern: string, budget: number, original: string): string[] {
  const union = firstBraceUnion(pattern);
  if (union === undefined) return [pattern];
  if (union.commas + 1 > budget) {
    throw new Error(unionOverflowMessage(original));
  }
  const alternatives = pattern.slice(union.start + 1, union.end).split(",");
  const expanded: string[] = [];
  for (const alternative of alternatives) {
    expanded.push(...expandGlobUnionsWithin(
      pattern.slice(0, union.start) + alternative + pattern.slice(union.end + 1),
      budget - expanded.length,
      original,
    ));
  }
  return expanded;
}

/** Render the refusal for a glob whose expansion exceeds the alternative limit. */
function unionOverflowMessage(pattern: string): string {
  const preview = pattern.length > 64 ? `${pattern.slice(0, 64)}…` : pattern;
  return `duplication-gate: glob brace expansion exceeds ${MAX_GLOB_UNION_ALTERNATIVES} alternatives: ${preview}`;
}

/**
 * Prefix ordinary path segments before native matching to preserve dot:true.
 * The common prefix makes hidden names ordinary without changing wildcard,
 * character-class or extglob matching; globstars retain their native meaning.
 */
function dotInclusivePath(path: string): string {
  return path.split("/").map((segment) => segment === "**" ? segment : `x${segment}`).join("/");
}

/**
 * Discover authored sources with built-in glob, preserving fast-glob's scope.
 * Hidden entries supplement native glob because Bun omits even explicit .*.
 * Native path matching on prefixed segments retains the former dot:true policy.
 * lstat rejects discovered symlinks; explicit symlink bases retain prior scope.
 */
export async function globMatchedSources(repoRoot: string, pattern: string): Promise<string[]> {
  const root = resolve(repoRoot);
  const patterns = expandGlobUnions(pattern);
  const positives = patterns.filter((value) => !value.startsWith("!"));
  const includes = positives.map((value) => dotInclusivePath(relativeSource(root, value)));
  const excludes = [...DUPLICATION_IGNORES, ...patterns.filter((value) => value.startsWith("!"))
    .map((value) => value.slice(1))].map((value) => dotInclusivePath(relativeSource(root, value)));
  const sources: string[] = [];
  // Begin at each literal pattern base, preserving ../ and explicit symlink bases.
  const directories = [...new Set(positives.map((value) => {
    const literal = relativeSource(root, value).split(/[?*[{(]/, 1)[0]!;
    return resolve(root, literal.endsWith("/") ? literal : dirname(literal));
  }))].filter((directory) => statSync(directory, { throwIfNoEntry: false }) !== undefined);
  const visited = new Set<string>();
  for (const directory of directories) {
    if (visited.has(directory)) continue;
    visited.add(directory);
    const entries = new Set<string>();
    for await (const entry of glob("*", { cwd: directory })) entries.add(entry);
    for (const entry of await readdir(directory)) {
      if (entry.startsWith(".")) entries.add(entry);
    }
    for (const entry of entries) {
      const absolute = resolve(directory, entry);
      const source = relativeSource(root, absolute);
      const candidate = dotInclusivePath(source);
      if (excludes.some((exclude) => matchesGlob(candidate, exclude))) continue;
      const stat = await lstat(absolute);
      if (stat.isDirectory()) directories.push(absolute);
      if (stat.isFile() && includes.some((include) => matchesGlob(candidate, include))
        && (source.endsWith(".ts") || source.endsWith(".tsx") || source.endsWith(".mts") || source.endsWith(".cts"))) {
        sources.push(source);
      }
    }
  }
  return [...new Set(sources)].sort();
}

/** Compute the duplicated-line percentage jscpd's own line counts imply. */
function percentageOf(duplicatedLines: number, totalLines: number): number {
  return totalLines > 0 ? (duplicatedLines / totalLines) * 100 : 0;
}

/**
 * Build the jscpd scan-target arguments for one analysis.
 *
 * The matched sources are handed to jscpd as explicit scan paths, because its
 * own walker only walks each scan root and cannot reach a configured scope
 * outside the repository root, which the source discovery accepts; the paths
 * are resolved absolute so jscpd's working directory is irrelevant, and the
 * `--pattern` filter is dropped because jscpd would re-apply it to the already
 * discovered paths and drop them. An empty match keeps the repository-root
 * scan with the configured pattern, so the completeness receipt still proves
 * the zero-source result instead of an empty argument list. An explicit list
 * too long for a conservative argv budget — which also clears Windows's
 * 32 767-character command-line ceiling — moves into a temporary jscpd config
 * file instead of being chunked: chunks would miss every clone pair whose
 * files land in different chunks and undercount duplication for a fail-closed
 * gate.
 *
 * @param repoRoot - Repository root the matched sources are relative to.
 * @param pattern - The combined glob pattern of the configured scope.
 * @param matchedSources - Repository-relative sources matched by the scope.
 * @param outputDir - Scratch directory for the analysis report and list file.
 * @returns The jscpd positional and `--config` scan-target arguments.
 */
export function jscpdScanArguments(
  repoRoot: string,
  pattern: string,
  matchedSources: readonly string[],
  outputDir: string,
): string[] {
  if (matchedSources.length === 0) return [repoRoot, "--pattern", pattern];
  const paths = matchedSources.map((source) => resolve(repoRoot, source));
  const argvBytes = paths.reduce((total, path) => total + Buffer.byteLength(path, "utf8") + 3, 0);
  if (argvBytes <= MAX_SCAN_PATH_ARGV_BYTES) return paths;
  const listPath = join(outputDir, "pm-ops-scan-paths.jscpd.json");
  writeFileSync(listPath, `${JSON.stringify({ path: paths }, undefined, 2)}\n`);
  return ["--config", listPath];
}

/** Resolve a consumer's jscpd 5 package before falling back to this package. */
function resolveJscpdEntry(repoRoot: string): JscpdInstallation {
  const manifestPath = require.resolve("jscpd/package.json", { paths: [repoRoot, import.meta.dirname] });
  const manifest = JSON.parse(readRegularText(manifestPath)) as { version?: unknown };
  const major = Number.parseInt(String(manifest.version), 10);
  if (major !== 5) throw new Error("duplication: jscpd >=5.0.0 <6.0.0 is required");
  return { packageDir: dirname(manifestPath) };
}

/**
 * Analyze with jscpd 5's binary through its JSON reporter.
 *
 * jscpd 5 is a self-contained Rust binary driven by `run-jscpd.js`, and its
 * JSON report carries only aggregate source counts. A second zero-token
 * scan proves that its format filter read every in-scope file, including
 * one-line files, while its report stays bounded for any tree: a duplicate
 * window needs at least one token, so the zero-token floor detects no clones
 * on any jscpd 5.x and the report is a fixed-size statistics receipt. A
 * one-token floor cannot serve that proof any more: jscpd 5.4.4 fixed an
 * off-by-one in `--min-lines` (`--min-lines 1` used to drop clones of
 * exactly one line, so 5.4.3 emitted no one-token, one-line clones), and at
 * that floor 5.4.4 reports every repeated token, which made the report grow
 * past the bounded-read cap on real trees. The zero-token receipt is
 * required to contain zero clones, so a future jscpd that changes the
 * zero-floor semantics fails the gate loudly instead of writing an
 * unbounded report; and a file with at least one line but no tokens
 * (whitespace-only) is counted as read, where the old one-token floor
 * rejected it as a side effect of the token-count coupling.
 *
 * The main scan keeps `--min-lines 1` together with the configured
 * `minTokens` (50 by default): a duplicate of exactly one line is real
 * duplication when it carries that many tokens, so the 5.4.4 fix does not
 * weaken or change the policy, and thresholds stay unchanged. Measured on
 * this package's own sources and on the changelog package's sources, 5.4.4
 * reports no single-line clone at the 50-token floor (it even reports one
 * clone fewer than 5.4.3 there).
 *
 * The scan targets come from {@link jscpdScanArguments}, so the walker scans
 * exactly the discovered sources, including a scope outside the root.
 */
function analyzeWithBinary(
  installation: JscpdInstallation,
  repoRoot: string,
  pattern: string,
  minTokens: number,
  matchedSources: readonly string[],
): DuplicationReport {
  const outputDir = mkdtempSync(join(tmpdir(), "pm-ops-jscpd-"));
  // The stock jscpd launcher waits for the Rust scanner and its JSON reporter.
  return withCleanup(() => {
    const scanArguments = jscpdScanArguments(repoRoot, pattern, matchedSources, outputDir);
    const run = (tokens: number): ReportedAnalysis => {
      // The package gate owns its threshold; an ambient .jscpd.json must not
      // make either scan exit before its JSON source-count receipt is read.
      const result = spawnSync(process.execPath, [
        join(installation.packageDir, "run-jscpd.js"),
        ...scanArguments,
        "--format", "typescript,tsx",
        "--min-tokens", String(tokens),
        "--min-lines", "1",
        "--max-lines", String(MAX_DUPLICATION_LINES),
        "--max-size", MAX_DUPLICATION_SIZE,
        "--ignore", DUPLICATION_IGNORES.join(","),
        "--reporters", "json",
        "--output", outputDir,
        "--silent",
        "--no-colors",
        "--absolute",
        "--no-gitignore",
      ], { cwd: outputDir, encoding: "utf8" });
      if (result.status !== 0) {
        throw new Error(`duplication: jscpd exited with status ${String(result.status)}: ${String(result.stderr)}`);
      }
      const rawReport = JSON.parse(readRegularText(join(outputDir, "jscpd-report.json"))) as unknown;
      return parseJscpdReport(rawReport);
    };
    const reported = run(minTokens);
    // A duplicate window needs at least one token, so the zero-token floor
    // detects no clones on any jscpd 5.x while the walker still reads,
    // format-filters and counts every in-scope file with at least one line:
    // the receipt stays a fixed-size report whatever the tree size, where a
    // one-token floor has emitted an unbounded clone list since jscpd 5.4.4.
    const counted = minTokens === 0 ? reported : run(0);
    if (counted.duplicates.length > 0) {
      throw new Error(`duplication: jscpd reported ${counted.duplicates.length} clone pair(s) at the zero-token source-count floor`);
    }
    if (counted.statistics.total.sources !== matchedSources.length) {
      throw new Error(`duplication: jscpd scanned ${counted.statistics.total.sources} of ${matchedSources.length} in-scope TypeScript sources at the zero-token counting floor`);
    }
    return {
      percentage: percentageOf(reported.statistics.total.duplicatedLines, reported.statistics.total.lines),
      totalLines: reported.statistics.total.lines,
      duplicatedLines: reported.statistics.total.duplicatedLines,
      sources: matchedSources.length,
      skippedSources: [],
      cloneCount: reported.duplicates.length,
      clones: reported.duplicates.map((clone) => mapReportedClone(repoRoot, clone)),
    };
  }, () => rmSync(outputDir, { recursive: true, force: true }));
}

/** Return the fail-closed diagnostic for an empty or partially analyzed scope. */
export function duplicationGateDiagnostic(
  report: Pick<DuplicationReport, "sources" | "skippedSources">,
): string | undefined {
  if (report.sources === 0) return "duplication-gate: no TypeScript sources were analyzed for the configured glob scope.";
  if (report.skippedSources.length > 0) {
    return `duplication-gate: jscpd skipped ${report.skippedSources.length} in-scope file(s):\n`
      + report.skippedSources.map((source) => `  ${source}`).join("\n");
  }
  return undefined;
}

/**
 * Analyze a repository's TypeScript sources with the installed jscpd 5 binary.
 * Resolve from the repository root so the consumer's own dependency answers.
 *
 * @param options - Repository root and optional source globs.
 * @returns Aggregate percentage and every clone pair found by jscpd.
 */
export async function analyzeDuplication(
  options: Pick<DuplicationGateOptions, "repoRoot" | "globs" | "minTokens"> = {},
): Promise<DuplicationReport> {
  const repoRoot = resolve(options.repoRoot ?? defaultRepoRoot);
  const pattern = combineGlobs(options.globs ?? DEFAULT_DUPLICATION_GLOBS);
  const minTokens = options.minTokens ?? 50;
  const matchedSources = await globMatchedSources(repoRoot, pattern);
  const installation = resolveJscpdEntry(repoRoot);
  return analyzeWithBinary(installation, repoRoot, pattern, minTokens, matchedSources);
}

/**
 * Run the configured duplication threshold gate and print every clone pair.
 *
 * A missing or malformed `duplicationGate` block fails closed with a
 * remediation message. The default minimum token count is 50, matching jscpd.
 *
 * @param options - Repository, glob, logging, and process boundaries.
 */
export async function runDuplicationGate(
  options: DuplicationGateOptions = {},
): Promise<void> {
  const repoRoot = options.repoRoot ?? defaultRepoRoot;
  const log = options.log ?? console.log;
  const error = options.error ?? console.error;
  const exit = options.exit ?? process.exit;
  let manifest: unknown;
  try {
    manifest = JSON.parse(readRegularText(resolve(repoRoot, "package.json"))) as unknown;
  } catch (cause) {
    error(`duplication-gate: could not read package.json: ${String(cause)}`);
    return exit(1);
  }
  if (!isRecord(manifest) || !("duplicationGate" in manifest)) {
    error("duplication-gate: package.json has no `duplicationGate` block; add { \"threshold\": <percent>, \"minTokens\": <n> }.");
    return exit(1);
  }
  const config = readDuplicationConfig(manifest);
  if (config === undefined) {
    error("duplication-gate: invalid `duplicationGate`; threshold must be a number from 0 to 100 and minTokens must be a positive integer.");
    return exit(1);
  }
  let report: DuplicationReport;
  try {
    report = await analyzeDuplication({
      repoRoot,
      globs: options.globs,
      minTokens: config.minTokens,
    });
  } catch (cause) {
    error(`duplication-gate: jscpd analysis failed: ${String(cause)}`);
    return exit(1);
  }
  log(
    `duplication-gate: ${report.percentage}% duplicated lines (${report.duplicatedLines}/${report.totalLines}), ${report.sources} source(s), ${report.cloneCount} clone pair(s), threshold ${config.threshold}%`,
  );
  const scopeDiagnostic = duplicationGateDiagnostic(report);
  if (scopeDiagnostic) {
    error(scopeDiagnostic);
    return exit(1);
  }
  for (const clone of report.clones) {
    log(
      `  ${clone.first.file}:${clone.first.startLine}-${clone.first.endLine} <-> ${clone.second.file}:${clone.second.startLine}-${clone.second.endLine}`,
    );
  }
  if (report.percentage > config.threshold) {
    error(
      `duplication-gate: ${report.percentage}% exceeds the configured ${config.threshold}% threshold; remove the reported clone pairs or document a justified threshold change in package.json.`,
    );
    return exit(1);
  }
}
