import { type ShellToken, type SourceFile, type VerifierResult } from "./shell-scan.ts";
import { readReleaseDateOptions } from "./release-changelog-options.ts";
export { DATE_FLAG, VERSION_INPUTS, isRealCalendarDay } from "./release-changelog-options.ts";
export type { ShellCommand, ShellToken, SourceFile, VerifierResult } from "./shell-scan.ts";
/** One generator invocation found in a tracked file. */
export interface Invocation {
    /** File the invocation was found in. */
    file: string;
    /** The starting line in the source file, when available. */
    line?: number;
    /** The package script that supplies this command. */
    script?: string;
    /** The source command, with arrays expanded. */
    command: string;
    /** The generator's shell arguments, with quoting removed. */
    args: ShellToken[];
    /** The command or its option words could not be resolved. */
    problem?: string;
    /** The parsed heading-date policies on the invocation. */
    options: ReturnType<typeof readReleaseDateOptions>;
}
/**
 * Drop an unquoted trailing comment from one command.
 *
 * A `#` inside quotes is an argument -- these invocations pass URLs containing
 * one -- while an unquoted `#` starts a comment the shell never runs. Without
 * this, a comment is part of the command as far as a substring check is
 * concerned, and `... --release-version-from-package  # --date-from-version`
 * satisfies the very check it is complaining about.
 *
 * @param command - One logical command.
 * @returns The command with any unquoted trailing comment removed.
 */
export declare function stripComment(command: string): string;
/**
 * Find every generator invocation in one file's contents.
 *
 * An invocation is a logical command that runs the generator -- by binary name,
 * or as the built `dist/cli.js` in pm-changelog's own repository -- and carries
 * at least one version input. Comment lines are excluded: a file may describe
 * these flags without running anything, and holding prose to the rule is a
 * false positive that trains people to weaken the gate.
 *
 * @param source - The file's path and contents.
 * @returns The invocations found, in file order.
 */
export declare function invocationsIn(source: SourceFile): Invocation[];
/**
 * Audit every generator invocation across the given files.
 *
 * Judged per invocation rather than by counting: counting matching lines misses
 * a line holding several invocations where only one is flagged, and counting
 * occurrences file-wide lets an unflagged invocation hide behind a mention of
 * the flag on a line that invokes nothing at all.
 *
 * @param sources - The tracked files to scan.
 * @returns Failures and per-file notes.
 */
export declare function auditInvocations(sources: SourceFile[]): VerifierResult;
/** A generator run's first `## ` heading, or why there was none. */
export interface HeadingResult {
    /** Whether the run produced a heading at all. */
    ok: boolean;
    /** The heading, or a description of the failure. */
    text: string;
}
/**
 * Compare the flagged and unflagged headings for one probe version.
 *
 * The unflagged run is the control: it is what proves the flag is doing the
 * work rather than the heading happening to be right for another reason. A
 * control that failed to run leaves the comparison unmade, so its failure is a
 * failure here -- it was previously suppressed with `|| true` and downgraded to
 * a note, letting the script exit zero having proved nothing.
 *
 * @param probe - Probe version, deliberately not today's date.
 * @param today - Today's date as `YYYY-MM-DD`.
 * @param generate - Runs the generator; `flagged` selects `--date-from-version`.
 * @returns Failures and notes for the behavioural half.
 */
export declare function auditHeadings(probe: string, today: string, generate: (flagged: boolean) => HeadingResult): VerifierResult;
/**
 * Resolve the generator this repository should run.
 *
 * In pm-changelog's own repository the generator is the build output rather
 * than a dependency, so resolve in that order instead of assuming node_modules.
 * Any other root's `dist/cli.js` is an unrelated CLI: running it in the
 * behavioural probes would report that CLI's heading and pass or fail the
 * gate for the wrong program, so only a root manifest named `pm-changelog`
 * trusts its own build output. Every other root falls back to the registry.
 *
 * @param root - Repository root.
 * @returns The executable and any leading arguments.
 */
export declare function resolveGenerator(root: string): {
    bin: string;
    lead: string[];
};
/**
 * Run the generator once and return its first `## ` heading.
 *
 * A run that fails is reported as a failed run rather than as an absent
 * heading, because the two have different remedies and conflating them is how
 * a broken generator reads as a passing gate.
 *
 * @param bin - Executable to run.
 * @param args - Arguments to pass.
 * @param cwd - Directory to run in.
 * @returns The heading, or why there was none.
 */
export declare function generateHeading(bin: string, args: string[], cwd: string): HeadingResult;
/**
 * List the tracked release sources the verifier audits.
 *
 * `-z` keeps Git from quoting unusual names (for example `édition.yml` becomes
 * `"\303\251dition.yml"`), which would otherwise miss `existsSync` and drop the file
 * from the audit without a word.
 *
 * @param root - Repository root to list.
 * @returns Repository-relative paths that exist in the working tree.
 */
export declare function trackedReleaseFiles(root: string): string[];
/**
 * Run both halves of the verifier against a real checkout.
 *
 * @param root - Repository root to verify.
 * @param today - Initial UTC day as `YYYY-MM-DD`.
 * @param readToday - UTC clock read after running the initial pair.
 * @returns Failures and notes from both halves.
 */
export declare function verify(root: string, today: string, readToday?: () => string): VerifierResult;
/**
 * Report a verifier result on the process streams and set the exit code.
 *
 * @param result - The result to report.
 */
export declare function report(result: VerifierResult): void;
/**
 * Verify this repository and report the result.
 *
 * @param root - Repository root to verify.
 * @param today - Today's date as `YYYY-MM-DD`.
 */
export declare function main(root: string, today: string): void;
//# sourceMappingURL=release-changelog-date.d.ts.map