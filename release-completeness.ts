/**
 * Proves every release tag of this package is a complete release triple: a git
 * tag, a published npm version, and a GitHub Release, all corresponding to one
 * another.
 *
 * The release workflow tags a commit and publishes to npm in the same job, but
 * the GitHub Release is a separate later step. When an earlier step failed -
 * as the bun-install verification did for 14 days from 2026-08-17 onward - the
 * job aborted before `Create GitHub release` ran, so tags and npm versions
 * accumulated with no GitHub Release and nothing reported the gap. The
 * publish-attestation and changelog-date gates both passed: the artifact was
 * attested and the heading was dated correctly, yet the release was only
 * two-thirds complete. This check closes that hole by requiring the third
 * member of every release triple to exist.
 *
 * The analysis is separated from the I/O so the rules are driven by the suite
 * against injected lists rather than only against this repository, which
 * happens to satisfy them. A release tag is the anchor: for each one the
 * check requires both a matching published npm version and a matching GitHub
 * Release, and it also refuses orphan npm versions and orphan GitHub Releases
 * whose corresponding tag is missing, so a triple is incomplete in any
 * direction.
 *
 * @packageDocumentation
 */
import { readRegularText } from "./regular-input.ts";
import { execFileSync } from "./subprocess.ts";
import { resolve } from "node:path";

import type { VerifierResult } from "./shell-scan.ts";

/** A release tag matches a calendar version, optionally with a `-N` suffix. */
export const RELEASE_TAG_PATTERN = /^v\d{4}\.\d{2}\.\d{2}(-\d+)?$/;

/**
 * Decide whether a tag is a release tag rather than an arbitrary ref.
 *
 * Only release tags are anchored: a non-release tag is not part of the release
 * triple contract and is ignored, so an unrelated tag cannot fail this gate.
 *
 * @param tag - A git tag name.
 * @returns True when the tag spells a calendar release version.
 */
export function isReleaseTag(tag: string): boolean {
  return RELEASE_TAG_PATTERN.test(tag);
}

/**
 * Convert a release tag to the npm version string it corresponds to.
 *
 * A tag zero-pads the month and day (`v2026.08.31`) while npm stores them
 * without padding (`2026.8.31`), and both may carry a `-N` suffix
 * (`v2026.07.14-1` -> `2026.7.14-1`). The components are parsed as numbers so
 * the leading zeros drop, which is also what makes the two spellings compare
 * equal.
 *
 * @param tag - A release tag name, with or without a leading `v`.
 * @returns The npm version string for that tag.
 */
export function tagToNpmVersion(tag: string): string {
  const core = tag.startsWith("v") ? tag.slice(1) : tag;
  const dash = core.indexOf("-");
  const base = dash >= 0 ? core.slice(0, dash) : core;
  const suffix = dash >= 0 ? core.slice(dash) : "";
  const parts = base.split(".").map((part) => String(Number(part)));
  return parts.join(".") + suffix;
}

/**
 * Convert a published npm version to the release tag it corresponds to.
 *
 * This is the inverse of {@link tagToNpmVersion}: it re-pads the month and day
 * to two digits and restores the leading `v`, so `2026.7.14-1` becomes
 * `v2026.07.14-1`. The year is already four digits, so padding to two leaves it
 * unchanged.
 *
 * @param version - A published npm version string.
 * @returns The release tag name for that version.
 */
export function npmVersionToTag(version: string): string {
  const dash = version.indexOf("-");
  const base = dash >= 0 ? version.slice(0, dash) : version;
  const suffix = dash >= 0 ? version.slice(dash) : "";
  const parts = base.split(".").map((part) => part.padStart(2, "0"));
  return `v${parts.join(".")}${suffix}`;
}

/** Enumerate the tag names that occupy one release coordinate. */
export function releaseTagSpellings(coordinate: string): string[] {
  const parsed = /^v?(\d{4})\.(\d{1,2})\.(\d{1,2})(-\d+)?$/.exec(coordinate);
  if (!parsed) return [];
  const [, year, month, day, suffix = ""] = parsed;
  const spellings = new Set<string>();
  for (const prefix of ["v", ""]) for (const m of [String(Number(month)), month.padStart(2, "0")])
    for (const d of [String(Number(day)), day.padStart(2, "0")]) {
      spellings.add(`${prefix}${year}.${m}.${d}${suffix}`);
    }
  return [...spellings];
}

/**
 * Extract the repository URL from a `package.json` `repository` field.
 *
 * The field may be a shorthand string or an object with a `url` key, and both
 * forms occur in this fleet, so the two are reconciled here rather than at
 * every caller.
 *
 * @param repo - The raw `repository` value from a manifest.
 * @returns The URL string, or an empty string when none is declared.
 */
export function repositoryUrl(repo: string | { url?: string } | undefined): string {
  if (typeof repo === "string") return repo;
  return repo?.url ?? "";
}

/**
 * Derive the `owner/name` slug from a repository URL.
 *
 * Accepts every spelling npm and git record: `git+https://github.com/o/n.git`,
 * `https://github.com/o/n`, `git@github.com:o/n.git`, and the `github:o/n`
 * shorthand. A URL that names no GitHub host yields an empty string so the
 * caller can fail closed rather than querying the wrong registry.
 *
 * The host check requires `hostname === "github.com"` exactly rather than a
 * substring test. A regex that merely looks for `github` anywhere in the URL
 * accepts `https://notgithub.com/owner/name` and
 * `https://evil.example/github:owner/name`, directing the verifier at the
 * wrong repository. The HTTPS form is parsed with `new URL` so the hostname is
 * compared precisely; the SSH (`git@github.com:owner/name`) and shorthand
 * (`github:owner/name`) forms are not valid URLs and are matched with anchored
 * patterns that require the `github.com` host literally.
 *
 * @param url - The repository URL to parse.
 * @returns The `owner/name` slug, or an empty string when no GitHub host is named.
 */
export function repoSlugFromUrl(url: string): string {
  // Shorthand form: `github:owner/name`. Checked before URL parsing because
  // `new URL("github:owner/name")` parses `github` as the protocol and an
  // empty hostname, which would fall through to the URL branch and return ""
  // for a valid shorthand.
  const shorthand = /^github:([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(url);
  if (shorthand) return shorthand[1]!;

  // SSH form: `git@github.com:owner/name.git`. Not a URL, so it is matched
  // with an anchored pattern that requires `github.com` literally.
  const ssh = /^git@github\.com:([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(url);
  if (ssh) return ssh[1]!;

  // HTTPS form: `git+https://github.com/owner/name.git` etc. The `git+`
  // prefix is stripped so `new URL` can parse the remaining `https://` URL.
  // The hostname is compared exactly — a substring test accepts hostile hosts
  // such as `notgithub.com`.
  try {
    const parsed = new URL(url.replace(/^git\+/i, ""));
    if (parsed.hostname === "github.com") {
      const path = /^\/([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(parsed.pathname);
      if (path) return path[1]!;
    }
  } catch {
    // Not a valid URL — neither the SSH nor shorthand branches matched, so
    // there is no GitHub slug to extract.
  }
  return "";
}

/**
 * Read the package name declared in a manifest.
 *
 * @param root - Repository root containing `package.json`.
 * @returns The `name` field, or an empty string when the manifest lacks one.
 */
export function packageNameFromManifest(root: string): string {
  const pkg = JSON.parse(readRegularText(resolve(root, "package.json"))) as { name?: string };
  return pkg.name ?? "";
}

/**
 * Split command output into non-empty, trimmed lines.
 *
 * Used for `git tag` and `gh api ... releases` output, both of which are one entry
 * per line. A trailing newline produces no empty entry.
 *
 * @param output - Raw command output.
 * @returns The non-empty trimmed lines.
 */
export function parseLines(output: string): string[] {
  return output.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
}

/**
 * Parse the complete JSON array emitted by `npm view <pkg> versions --json`.
 *
 * Reject malformed JSON and unreadable entries instead of dropping them. The
 * caller must report an unavailable inventory separately from an empty one;
 * otherwise a registry failure falsely describes existing releases as absent.
 *
 * @param output - Raw `npm view ... --json` output.
 * @returns Every version string from a successfully decoded inventory.
 * @throws When the response is not JSON or not an array of non-empty strings.
 */
export function parseNpmVersions(output: string): string[] {
  const parsed: unknown = JSON.parse(output);
  if (!Array.isArray(parsed) || parsed.some((entry: unknown) => typeof entry !== "string" || entry.length === 0)) {
    throw new Error("expected an array of non-empty version strings");
  }
  return parsed as string[];
}

/**
 * Audit three release lists for completeness.
 *
 * A release tag is the anchor. For each release tag the check requires both a
 * matching published npm version and a matching GitHub Release, and it refuses
 * orphan npm versions and orphan GitHub Releases whose corresponding tag is
 * missing, so a triple is incomplete in any direction. Non-release tags are
 * ignored: they are not part of the release contract.
 *
 * An empty release-tag set is a failure rather than a pass: a scan that finds
 * no release tags is either pointed at the wrong repository or has outlived
 * the releases it guards, and both look identical to a clean result unless
 * said out loud.
 *
 * @param tags - Git tag names.
 * @param npmVersions - Published npm version strings.
 * @param githubReleases - GitHub Release tag names.
 * @returns Failures and per-list notes.
 */
export function auditReleaseCompleteness(
  tags: readonly string[],
  npmVersions: readonly string[],
  githubReleases: readonly string[],
): VerifierResult {
  const releaseTags = tags.filter(isReleaseTag);
  const tagSet = new Set(releaseTags);
  const npmSet = new Set(npmVersions);
  const ghSet = new Set(githubReleases);
  const failures: string[] = [];

  if (releaseTags.length === 0) {
    failures.push("no release tags found - the scan is looking in the wrong place");
  }

  for (const tag of releaseTags) {
    const version = tagToNpmVersion(tag);
    if (!npmSet.has(version)) {
      failures.push(`release tag ${tag} has no corresponding published npm version (expected ${version})`);
    }
    if (!ghSet.has(tag)) {
      failures.push(`release tag ${tag} has no corresponding GitHub Release`);
    }
  }

  for (const version of npmVersions) {
    const tag = npmVersionToTag(version);
    if (!tagSet.has(tag)) {
      failures.push(`published npm version ${version} has no corresponding release tag (expected ${tag})`);
    }
  }

  for (const release of githubReleases) {
    if (!tagSet.has(release)) {
      failures.push(`GitHub Release ${release} has no corresponding release tag`);
    }
  }

  const notes: string[] = [];
  if (failures.length === 0) {
    notes.push(`ok - ${releaseTags.length} release tag(s), each with a published npm version and a GitHub Release`);
  }
  return { failures, notes };
}

/** A source of the three release lists, injectable so the suite is hermetic. */
export interface CompletenessFetcher {
  /** Git tag names in the repository at `root`. */
  tags(root: string): string[];
  /** The `origin` remote URL of the repository at `root`. */
  remoteUrl(root: string): string;
  /** Published npm version strings for `pkgName`. */
  npmVersions(pkgName: string): string[];
  /** GitHub Release tag names for the `owner/name` slug. */
  githubReleases(slug: string): string[];
  /**
   * Whether the GitHub Release of one tag exists, read by its tag. The list
   * endpoint can lag a release created seconds earlier; this read confirms a
   * tag the list lacks before the audit calls it missing.
   */
  githubReleaseForTag(slug: string, tag: string): boolean;
}

/**
 * Run a child process and return its stdout as a string.
 *
 * The default executor used by {@link makeFetcher}; exported so the suite can
 * cover the real {@link execFileSync} call with a local command rather than the
 * networked `npm`/`gh` invocations the fetcher builds.
 *
 * @param command - The program to run.
 * @param args - Arguments to pass.
 * @param options - Options such as `cwd`.
 * @returns The process stdout, decoded as UTF-8.
 */
export function defaultExec(
  command: string,
  args: string[],
  options: { cwd?: string; encoding?: "utf-8" | "base64"; stdoutFd?: number } = {},
): string {
  const { stdoutFd, ...capture } = options;
  return execFileSync(command, args, { encoding: "utf-8", stdio: stdoutFd === undefined ? "pipe" : ["ignore", stdoutFd, "pipe"], ...capture }) ?? "";
}

/** Page size for GitHub Release API pagination. The API caps at 100. */
const GITHUB_RELEASES_PER_PAGE = 100;

/**
 * Fetch all GitHub Release tag names for a slug, paginating through the API.
 *
 * `gh release list -L N` caps at N entries, so a repository with more than N
 * releases silently omits the older ones. This function pages through the
 * GitHub releases API 100 at a time until a page returns fewer than a full
 * page, collecting every release so the completeness audit sees the full
 * history rather than a truncated prefix. Raising a fixed cap reproduces the
 * same defect later; paginating until the API reports no further pages does
 * not.
 *
 * @param exec - The executor to run `gh` commands through.
 * @param slug - The `owner/name` slug to query.
 * @returns All GitHub Release tag names, in API order.
 */
export function fetchGithubReleasesPaginated(
  exec: (command: string, args: string[], options: { cwd?: string }) => string,
  slug: string,
): string[] {
  const releases: string[] = [];
  let page = 1;
  while (true) {
    // `--method GET` is load-bearing, not decoration: `gh api` switches to POST
    // as soon as any `-f` parameter is present, so without it this "read" posts
    // to the create-a-release endpoint. Verified against the live API — it
    // returns `422 "tag_name" wasn't supplied`, i.e. the request was understood
    // as an attempt to CREATE a release, and the audit fails outright.
    const output = exec("gh", ["api", `repos/${slug}/releases`, "--method", "GET", "-f", `per_page=${GITHUB_RELEASES_PER_PAGE}`, "-f", `page=${page}`, "--jq", ".[].tag_name"], {});
    const pageReleases = parseLines(output);
    if (pageReleases.length === 0) break;
    releases.push(...pageReleases);
    if (pageReleases.length < GITHUB_RELEASES_PER_PAGE) break;
    page++;
  }
  return releases;
}

/** Typed tag lookup: a 404 is explicit absence, while authentication and transport failures still throw. */
export type GithubReleaseRead = { code: "found"; remedy: "" } | { code: "github_release_absent"; remedy: string };

/** Read one tag without leaking a handled gh diagnostic to stderr. */
export function readGithubRelease(exec: (command: string, args: string[], options: { cwd?: string }) => string, slug: string, tag: string): GithubReleaseRead {
  let answered: string;
  try {
    answered = exec("gh", ["api", `repos/${slug}/releases/tags/${tag}`, "--method", "GET", "--jq", ".tag_name"], {}).trim();
  } catch (error) {
    // Only a 404 answers "no such release"; any other failure is an unreadable source.
    if (error instanceof Error && error.message.includes("HTTP 404")) return { code: "github_release_absent", remedy: "GitHub returned HTTP 404 for the release tag; verify repository access and repair only after source and tarball verification." };
    throw error;
  }
  // A successful read that names another tag (or none) is unreadable, not absent.
  if (answered !== tag) throw new Error(`the release read for ${tag} answered tag "${answered}"`);
  return { code: "found", remedy: "" };
}

/**
 * Build a fetcher from an executor.
 *
 * Separating the executor from the parsing lets the suite cover every command
 * construction and parser with an injected executor, while {@link defaultExec}
 * is covered separately by a local process. The fetcher the release gate uses
 * is built from {@link defaultExec}; the suite builds one from a mock.
 *
 * @param exec - The executor to run commands through.
 * @returns A fetcher whose methods gather one release list each.
 */
export function makeFetcher(exec: (command: string, args: string[], options: { cwd?: string }) => string): CompletenessFetcher {
  return {
    tags(root) {
      return parseLines(exec("git", ["tag"], { cwd: root }));
    },
    remoteUrl(root) {
      return exec("git", ["remote", "get-url", "origin"], { cwd: root }).trim();
    },
    npmVersions(pkgName) {
      return parseNpmVersions(exec("npm", ["view", pkgName, "versions", "--json"], {}));
    },
    githubReleases(slug) {
      return fetchGithubReleasesPaginated(exec, slug);
    },
    githubReleaseForTag(slug, tag) {
      return readGithubRelease(exec, slug, tag).code === "found";
    },
  };
}

/** The fetcher the release gate uses, built from the real executor. */
export const realFetcher: CompletenessFetcher = makeFetcher(defaultExec);

/**
 * Gather the three release lists and audit them only when all reads succeed.
 *
 * A failed read names its source and makes no absence claims from partial data.
 * Missing package or repository identity is rejected before any registry read.
 * A release tag missing from the GitHub Release list is confirmed by a read of
 * that tag's release, because the list lags a release created moments earlier.
 *
 * @param root - Repository root to verify.
 * @param fetcher - The source of the three lists.
 * @returns Failures and notes for the repository.
 */
export function verify(root: string, fetcher: CompletenessFetcher): VerifierResult {
  let source = "package manifest";
  try {
    const pkgName = packageNameFromManifest(root);
    if (!pkgName) throw new Error("package name is missing");
    source = "origin repository";
    const slug = repoSlugFromUrl(fetcher.remoteUrl(root));
    if (!slug) throw new Error("origin does not identify a GitHub repository");
    source = "git tags";
    const tags = fetcher.tags(root);
    source = "npm versions";
    const npmVersions = fetcher.npmVersions(pkgName);
    source = "GitHub Releases";
    const listed = fetcher.githubReleases(slug);
    // The list endpoint lags a release created moments before: it missed
    // pm-ops v2026.09.28, created in the same second this audit ran after it.
    // A release tag the list lacks is read by its tag before it counts as missing.
    const listedSet = new Set(listed);
    const confirmed = tags.filter((tag) => isReleaseTag(tag) && !listedSet.has(tag) && fetcher.githubReleaseForTag(slug, tag));
    return auditReleaseCompleteness(tags, npmVersions, [...listed, ...confirmed]);
  } catch (error) {
    return {
      failures: [`unable to determine release completeness while reading ${source}: ${error instanceof Error ? error.message : String(error)}`],
      notes: [],
    };
  }
}

/**
 * Print a result and set a failing exit code when it failed.
 *
 * @param result - The audit outcome.
 * @param write - Sink for the report lines.
 * @param exit - Called with the process exit code when there were failures.
 */
export function report(
  result: VerifierResult,
  write: (line: string) => void,
  exit: (code: number) => void,
): void {
  const lines = [
    ...result.notes,
    ...result.failures.map((failure) => `FAIL - ${failure}`),
  ];
  for (const line of lines) write(line);
  const failureCount = result.failures.length;
  if (failureCount === 0) {
    write("verify-release-completeness: every release tag has a published npm version and a GitHub Release.");
    return;
  }
  write(`verify-release-completeness: ${failureCount} failure(s).`);
  exit(1);
}
