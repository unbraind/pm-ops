import { stringify } from "yaml";

/** Evaluator bodies and forwarded words exercise separate launch boundaries. */
export const evaluatorFlagCases = ["bash -c", "sh -c", "bash -lc", "bash -c -l", "bash -ec", "eval", "dash -c", "zsh -xc"]
  .flatMap(evaluator => ["--release-version-from-package", "--since-previous-tag", "--until-release-tag"]
    .flatMap(flag => ["", " --"].flatMap(separator => [
      { command: `${evaluator} 'deno run "$CLI" ${flag}'${separator}`, flag },
      { command: `${evaluator} 'python scripts/render.py "$@"'${separator} ${flag}`, flag },
    ])));

/** The additive scanner stays conservative for option values and unresolved bodies. */
export const evaluatorBoundaryCases = [
  "bash -c -- 'deno run cli.ts --since-previous-tag'",
  "bash --rcfile hook.rc -co pipefail 'deno run cli.ts --since-previous-tag'",
  "eval -- 'deno run cli.ts --since-previous-tag'",
  'bash -c "$SCRIPT" -- --since-previous-tag',
  'eval "$SCRIPT" -- --since-previous-tag',
  "bash -c {echo,printf} -- --since-previous-tag",
  "bash -c 'printf %s ignored' -- --since-previous-tag",
  "bash -c --since-previous-tag",
].map(command => ({ command, flag: "--since-previous-tag" }));

/** Flag text only printed or searched in an evaluator body is data. */
export const evaluatorDataControls = [
  "bash -c 'grep -F -e --since-previous-tag package.json'",
  `bash -lc 'echo "deno run renderer.ts --release-version-from-package"'`,
  "eval 'printf %s --until-release-tag'",
];

/** Match shell config evidence from assignments, declarations, argv, and redirects. */
export function ripgrepConfigHooks(options: string): string[] {
  const search = `rg ${options}-F -e --release-version-from-package package.json`;
  return [
    "RIPGREP_CONFIG_PATH=unused " + search,
    ...["export", "declare", "typeset", "readonly", "local"].map(declare => `${declare} RIPGREP_CONFIG_PATH=unused; ${search}`),
    'export RIPGREP_CONFIG_"PATH"=unused; ' + search,
    "env RIPGREP_CONFIG_PATH=unused " + search,
    'echo "RIPGREP_CONFIG_PATH=unused" >> "$GITHUB_ENV"; ' + search,
    ": >RIPGREP_CONFIG_PATH; " + search,
    "eval 'export RIPGREP_CONFIG_PATH=unused'; " + search,
    "RIPGREP_CONFIG_PATH=unused bash -c '# Mentions RIPGREP_CONFIG_PATH\n" + search + "'",
  ];
}

/** The same configuration is visible at each Actions environment scope. */
export function ripgrepWorkflowConfigs(options: string, compliant: string) {
  const env = { RIPGREP_CONFIG_PATH: "unused" };
  const run = `rg ${options}-F -e --release-version-from-package package.json`;
  return [
    { env, jobs: { check: { steps: [{ run }, { run: compliant }] } } },
    { jobs: { check: { env, steps: [{ run }, { run: compliant }] } } },
    { jobs: { check: { steps: [{ env, run }, { run: compliant }] } } },
  ].map(workflow => ({ file: ".github/workflows/release.yml", text: stringify(workflow) }));
}

/** Runner arguments are attached to a parsed command before the verifier sees them. */
export function ripgrepForwardedConfig(options: string, compliant: string) {
  const scripts = {
    check: "npm run search -- RIPGREP_CONFIG_PATH=unused",
    search: `rg ${options}-F -e --release-version-from-package package.json`,
    changes: compliant,
  };
  return { file: "package.json", text: JSON.stringify({ scripts }) };
}

/** A comment must not become config evidence for another executable token. */
const ripgrepComment = "# RIPGREP_CONFIG_PATH is not set here\nrg -F -e --release-version-from-package package.json";
export const ripgrepCommentControls = [
  ripgrepComment,
  `bash -c '${ripgrepComment}'`,
  `eval '${ripgrepComment}'`,
];

/** A misplaced no-config word is not a switch, and a real one does not permit explicit helpers. */
export const ripgrepConfigDenials = [
  "env RIPGREP_CONFIG_PATH=unused rg -F -e --release-version-from-package -- --no-config",
  "env RIPGREP_CONFIG_PATH=unused rg -g --no-config -F -e --release-version-from-package package.json",
  "env RIPGREP_CONFIG_PATH=unused rg --no-config --pre cat -F -e --release-version-from-package package.json",
];
