import { deniedSearches } from "./changelog-search-fixtures.ts";
import { evaluatorBoundaryCases, evaluatorDataControls, evaluatorFlagCases, ripgrepCommentControls, ripgrepConfigDenials, ripgrepConfigHooks, ripgrepForwardedConfig, ripgrepWorkflowConfigs } from "./changelog-round4-fixtures.ts";
import type { SourceFile } from "../shell-scan.ts";

/** Embed shell in a real GitHub Actions literal scalar, including physical newlines. */
export function workflowRun(command: string): string {
  return "jobs:\n  release:\n    steps:\n      - name: Check pm-changelog\n        run: |\n"
    + command.split("\n").map(line => "          " + line).join("\n");
}

/** Flag-shaped loop values and ripgrep config-name operands are data. */
export const headerAndSearchData = [
  'for flag in --since-previous-tag; do echo "$flag"; done',
  'select flag in --since-previous-tag; do printf "%s" "$flag"; break; done',
  'bash -c \'for f in --until-release-tag; do printf "%s" "$f"; done\'',
  'rg -F -e RIPGREP_CONFIG_PATH -e --since-previous-tag -- package.json',
  'rg -F -e "RIPGREP_CONFIG_PATH=sample" -e --since-previous-tag -- package.json',
  'printf "%s" "RIPGREP_CONFIG_PATH=sample"; rg -e --since-previous-tag',
  'bash -c \'rg -F -e RIPGREP_CONFIG_PATH -e --since-previous-tag -- package.json\'',
  'rg -e "$RIPGREP_CONFIG_PATH" -e --since-previous-tag -- package.json',
  'for f in --since-previous-tag; do echo "$f"; done; unknowncmd "$f"',
  "for f in --since-previous-tag; do unknowncmd '$f'; done",
];

/** The case reader discards the subject and patterns, but preserves commands in the arm. */
export const caseDataControl = "case --since-previous-tag in --since-previous-tag|--until-release-tag) echo ok;; esac";

/** A loop word becomes executable argv only when the body passes it on. */
export const loopLaunchControls = [
  'for f in x; do unknowncmd --since-previous-tag "$f"; done',
  'for f in --since-previous-tag; do unknowncmd "$f"; done',
  'select f in --since-previous-tag; do unknowncmd "${f}"; break; done',
  'bash -c \'for f in --since-previous-tag; do unknowncmd "$f"; done\'',
  'case flag in flag) unknowncmd --since-previous-tag;; esac',
  'for f in --since-previous-tag; do eval \'unknowncmd "$f"\'; done',
  'for f in --since-previous-tag; do for g in "$f"; do unknowncmd "$g"; done; done',
];

/** The environment may be set directly, through a builtin, or through a file. */
export const ripgrepAssignmentControls = [
  ...["", "env "].map(prefix => `${prefix}RIPGREP_CONFIG_PATH=cfg rg -e --since-previous-tag`),
  ...["export", "declare", "typeset", "local", "readonly"].map(builtin =>
    `${builtin} RIPGREP_CONFIG_PATH=cfg; rg -e --since-previous-tag`),
  "RIPGREP_CONFIG_PATH=cfg; rg -e --since-previous-tag",
  "export -p RIPGREP_CONFIG_PATH=cfg; rg -e --since-previous-tag",
  "readonly -p RIPGREP_CONFIG_PATH=cfg; rg -e --since-previous-tag",
  'echo "RIPGREP_CONFIG_PATH=cfg" >> "$GITHUB_ENV"; rg -e --since-previous-tag',
  'printf "%s\\n" "RIPGREP_CONFIG_PATH=cfg" > release.env; rg -e --since-previous-tag',
  `cat >> "$GITHUB_ENV" <<'EOF'\nRIPGREP_CONFIG_PATH=cfg\nEOF\nrg -e --since-previous-tag`,
];

/** Construct the ordered source corpus captured from main's built verifier. */
export function changelogOracleCorpus(FLAGGED: string): Array<{ label: string; sources: SourceFile[] }> {
  // Main's uncertain-command rows plus the review probes and controls. Cross
  // with three entry contexts so reachability and binding decisions count too.
  const commands = [
    "wrapper " + FLAGGED, `sh -c '${FLAGGED}'`, `out=\`${FLAGGED}\``,
    "timeout pm-changelog", "pm-changelog --release-version-from-package --op$NAME=value",
    FLAGGED + " \\", FLAGGED + ">out &", FLAGGED + " --date-from-version=true",
    "pm-changelog --release-version-from-package", "pm-changelog --version v2026.1.2 --date-fallback 2026-02-30",
    'deno run -A "./dist/cli.js" --release-version-from-package', '"$RUNNER" pm-changelog --release-version-from-package',
    "cd docs && " + FLAGGED, "nohup npm run changes", "sh -c 'npm run changes'",
    "npm --prefix docs run changes", "time " + FLAGGED,
    "./scripts/rg pm-changelog --release-version-from-package",
    "rg -g -- --pre cat -e pm-changelog package.json",
    "rg -e 'npm run changes' -e --release-version-from-package package.json",
    "rg -e 'npm run docs' -e --release-version-from-package package.json",
    "git --no-pager grep -q -e --until-release-tag -- package.json",
    "rg --search-zip -e --since-previous-tag package.json",
    "git -c pager.grep=cat grep -q -e --until-release-tag -- package.json",
    "git grep -Ocat -e pm-changelog package.json",
    'bash -c \'deno run -A "$CHANGELOG_CLI" --release-version-from-package\'',
    'sh -c \'deno run -A "$CHANGELOG_CLI" --since-previous-tag\'',
    'eval \'deno run -A "$CHANGELOG_CLI" --until-release-tag\'',
    "./render --title '--since-previous-tag'", "./render --title=--since-previous-tag",
    "echo --since-previous-tag", "grep -q -e --since-previous-tag -- package.json",
    ...deniedSearches.flatMap(([command]) => [command, command + " pm-changelog"]),
    ...[...evaluatorFlagCases, ...evaluatorBoundaryCases].map(({ command }) => command), ...evaluatorDataControls,
    ...ripgrepCommentControls, ...ripgrepConfigHooks(""), ...ripgrepConfigHooks("--no-config "), ...ripgrepConfigDenials,
  ];
  const manifestSource = (extra: Record<string, string>) => ({
    file: "package.json", text: JSON.stringify({ scripts: { changes: FLAGGED, ...extra } }),
  });
  const workflowSource = (text: string) => ({ file: ".github/workflows/release.yml", text });
  /** Keep original order and use the same three contexts for appended rows. */
  const inContexts = (command: string) => [
    [manifestSource({ other: command })],
    [manifestSource({}), workflowSource(workflowRun(command))],
    [manifestSource({}), workflowSource(workflowRun(command).replace("        run:", "        working-directory: docs\n        run:"))],
  ].map((sources, index) => ({ label: `${index}: ${command}`, sources }));
  const corpus = commands.flatMap(inContexts);
  for (const options of ["", "--no-config "]) {
    corpus.push({ label: `forwarded config, options ${JSON.stringify(options)}`, sources: [ripgrepForwardedConfig(options, FLAGGED)] });
    for (const [index, source] of ripgrepWorkflowConfigs(options, FLAGGED).entries()) {
      corpus.push({ label: `workflow env scope ${index}, options ${JSON.stringify(options)}`, sources: [source] });
    }
  }
  for (const command of [...headerAndSearchData, caseDataControl, ...loopLaunchControls, ...ripgrepAssignmentControls]) {
    corpus.push(...inContexts(command));
  }
  return corpus;
}
