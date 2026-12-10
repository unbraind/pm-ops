import { deniedSearches } from "./changelog-search-fixtures.ts";
import { evaluatorBoundaryCases, evaluatorDataControls, evaluatorFlagCases, ripgrepCommentControls, ripgrepConfigDenials, ripgrepConfigHooks, ripgrepForwardedConfig, ripgrepWorkflowConfigs } from "./changelog-round4-fixtures.ts";
import type { SourceFile } from "../shell-scan.ts";

/** Embed shell in a real GitHub Actions literal scalar, including physical newlines. */
export function workflowRun(command: string): string {
  return "jobs:\n  release:\n    steps:\n      - name: Check pm-changelog\n        run: |\n"
    + command.split("\n").map(line => "          " + line).join("\n");
}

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
  const corpus = commands.flatMap(command => [
    [manifestSource({ other: command })],
    [manifestSource({}), workflowSource(workflowRun(command))],
    [manifestSource({}), workflowSource(workflowRun(command).replace("        run:", "        working-directory: docs\n        run:"))],
  ].map((sources, index) => ({ label: `${index}: ${command}`, sources })));
  for (const options of ["", "--no-config "]) {
    corpus.push({ label: `forwarded config, options ${JSON.stringify(options)}`, sources: [ripgrepForwardedConfig(options, FLAGGED)] });
    for (const [index, source] of ripgrepWorkflowConfigs(options, FLAGGED).entries()) {
      corpus.push({ label: `workflow env scope ${index}, options ${JSON.stringify(options)}`, sources: [source] });
    }
  }
  return corpus;
}
