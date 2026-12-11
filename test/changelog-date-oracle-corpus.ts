import { deniedSearches } from "./changelog-search-fixtures.ts";
import { evaluatorBoundaryCases, evaluatorDataControls, evaluatorFlagCases, ripgrepCommentControls, ripgrepConfigDenials, ripgrepConfigHooks, ripgrepForwardedConfig, ripgrepWorkflowConfigs } from "./changelog-round4-fixtures.ts";
import type { SourceFile } from "../shell-scan.ts";

/** Embed shell in a real GitHub Actions literal scalar, including physical newlines. */
export function workflowRun(command: string): string {
  return "jobs:\n  release:\n    steps:\n      - name: Check pm-changelog\n        run: |\n"
    + command.split("\n").map(line => "          " + line).join("\n");
}

/** Keep the original issue rows in their recorded order. */
const initial426Hooks = [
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

/** Config-name operands in known data positions remain accepted. */
export const ripgrepSearchData = initial426Hooks.filter(command => command.includes("RIPGREP_CONFIG_PATH") && !command.startsWith("printf "));

/** Flag-bearing headers now take the same fail-closed path as main. */
export const formerLoopAcceptance = initial426Hooks.filter(command => !command.includes("RIPGREP_CONFIG_PATH"));

/** The case reader discards the subject and patterns, but preserves commands in the arm. */
export const caseDataControl = "case --since-previous-tag in --since-previous-tag|--until-release-tag) echo ok;; esac";

/** Executable body commands and flag-bearing headers are still audited. */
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

/** Formerly hidden generator-only argv and config bindings cited in review. */
export const reviewLoopRefusals = [
  'unknowncmd "${f}=x"',
  'unknowncmd "${f}"=x',
  'unknowncmd "${f}=yes"',
  'echo "${f#-}"',
  'echo "${f/-/}"',
  'echo "${f:1}"',
  'echo "${f^^}"',
  'echo "${!f}"',
  'echo "${f[0]}"',
  'eval \'echo "$f"\'',
  'declare -n peer=f; echo "$peer"',
  'f=ordinary; echo "$f"',
  'for f in other; do echo "$f"; done',
  'echo "$(printf %s "$f")"',
  'cat <<< "$f"',
].map(body => `for f in --since-previous-tag; do ${body}; done`);

export const reviewConfigBindings = [
  ...["export", "declare", "typeset", "local", "readonly"].map(builtin => builtin + " RIPGREP_CONFIG_PATH"),
  'read -r RIPGREP_CONFIG_PATH',
  'read -r RIPGREP_CONFIG_PATH <<< cfg; export RIPGREP_CONFIG_PATH',
  'mapfile RIPGREP_CONFIG_PATH',
  'readarray RIPGREP_CONFIG_PATH',
  'printf -v RIPGREP_CONFIG_PATH %s cfg',
  'getopts a RIPGREP_CONFIG_PATH',
  'for RIPGREP_CONFIG_PATH in cfg; do echo ok; done',
  'select RIPGREP_CONFIG_PATH in cfg; do break; done',
  'for RIPGREP_CONFIG_PATH in cfg; do export RIPGREP_CONFIG_PATH; done',
  'unset -n RIPGREP_CONFIG_PATH',
  'declare -n alias=RIPGREP_CONFIG_PATH',
  'bindvar RIPGREP_CONFIG_PATH',
].map(binding => binding + "; rg -e --since-previous-tag");

/** Keep the former loop word-shape matrix to verify unchanged baseline verdicts. */
export const reviewLoopMatrix = ["echo", "unknowncmd"].flatMap(program =>
  ["--since-previous-tag", "normal"].flatMap(value => [
    '"$f"', '"${f}"', 'x"$f"', '"$f"suffix', '"${f}suffix"', '"${f}=yes"',
    '"${f}suffix=yes"', '"${f#-}"', '"${!f}"',
  ].map(word => `for f in ${value}; do ${program} ${word}; done`)));

/** A small nested script must not allocate a candidate per possible value combination. */
export const nestedLoopHeaders = Array.from({ length: 26 }, (_, index) => {
  if (index === 0) return "for v0 in --since-previous-tag; do";
  const previous = "$" + "{v" + (index - 1) + "}";
  return `for v${index} in "a${previous}" "b${previous}"; do`;
}).join("\n") + "\necho x\n" + "break; done\n".repeat(26);

const loopHeredocs = ['${f}', '$(printf %s literal)', '`printf %s literal'].flatMap(expansion =>
  Array.from({ length: 7 }, (_, count) => {
    const escapes = "\\".repeat(count);
    const body = escapes + expansion + (expansion.startsWith("`") ? " " + escapes + "`" : "");
    const script = "for f in --since-previous-tag; do cat <<EOF > fixture.txt\n" + body + "\nEOF\ndone";
    return [script, script.replace("<<EOF", "<<'EOF'")];
  }).flat());

const otherLoopRows = [
  'for f in --since-previous-tag; do printf "%s\\n" "$f"; done',
  'for f in --since-previous-tag; do for f; do unknowncmd "$f"; done; done',
  'for f in --since-previous-tag; do for g in x; do unknowncmd "$f"; done; done',
  ...[
    '"$f" ordinary', 'echo "$f$other"', 'echo "$f"`echo x`',
    'echo "$f"*.txt', 'echo "$f"{left,right}', 'echo "$f"$((value))',
    'echo $f', 'echo "$f"`', 'echo "$f', 'case "$f" in other) echo ok;; esac',
    'export f', 'printf -v f %s ordinary', "echo $'literal'", 'a=(item)',
    'cat <<END\n$f\nEND\n',
  ].map(body => "for f in " + (body === "echo $f" ? "'--since-previous-tag=yes with spaces'" : "--since-previous-tag")
    + "; do " + body + "\n; done"),
  ...loopHeredocs,
  nestedLoopHeaders,
];

/** A quoted delimiter disables expansions. Otherwise each pair consumes two backslashes. */
export const heredocEscapeProperty = [
  ...["$()", "backtick"].flatMap(label => Array.from({ length: 7 }, (_, count) => {
    const escapes = "\\".repeat(count);
    const launch = "pm-changelog --release-version-from-package";
    // Escape both backtick delimiters alike so an odd row cannot open an unmatched substitution.
    const body = label === "$()" ? escapes + "$(" + launch + ")" : escapes + "`" + launch + " " + escapes + "`";
    return { label: label + " k=" + count, command: "cat <<EOF > fixture.txt\n" + body + "\nEOF", refused: count % 2 === 0 };
  })),
  {
    label: "quoted delimiter",
    command: "cat <<'EOF' > fixture.txt\n$(pm-changelog --release-version-from-package)\n\x60pm-changelog --release-version-from-package\x60\nEOF",
    refused: false,
  },
];

/** Every non-search or escaping-output form is config evidence. */
export const ripgrepUnsafeContexts = [
  "printf '%n' RIPGREP_CONFIG_PATH",
  "printf '%s=%s\\n' RIPGREP_CONFIG_PATH cfg >> \"$GITHUB_ENV\"",
  "echo -e 'RIPGREP_CONFIG_PATH\\075cfg'",
  "printf -v RIPGREP_CONFIG_PATH %s cfg",
  'echo RIPGREP_CONFIG_PATH=cfg | tee -a "$GITHUB_ENV"',
  "rg -o 'RIPGREP_CONFIG_PATH=.*' f >> \"$GITHUB_ENV\"",
  "grep RIPGREP_CONFIG_PATH f | sh",
  'echo "$(grep -h RIPGREP_CONFIG_PATH f)"',
  "echo RIPGREP_CONFIG_PATH",
  'printf -- "%s" "RIPGREP_CONFIG_PATH=cfg"',
  'rg RIPGREP_CONFIG_PATH --regexp',
  'rg -e RIPGREP_CONFIG_PATH -f',
  'rg -f patterns RIPGREP_CONFIG_PATH',
  'rg --glob RIPGREP_CONFIG_PATH -e other',
  'rg RIPGREP_CONFIG_PATH -e other',
  'rg --pre cat -e RIPGREP_CONFIG_PATH',
  'rg -z -e RIPGREP_CONFIG_PATH',
  'rg --generate man RIPGREP_CONFIG_PATH',
  'rg -h RIPGREP_CONFIG_PATH',
  'rg --quiet=other -e RIPGREP_CONFIG_PATH',
  'grep -e "${RIPGREP_CONFIG_PATH:=cfg}"',
  "grep -e $'RIPGREP_CONFIG_PATH'",
  'command grep -e RIPGREP_CONFIG_PATH',
  'case value in value) grep -e RIPGREP_CONFIG_PATH;; esac | tee file',
  'rg -e RIPGREP_CONFIG_PATH --flag=unknown',
  'git grep -e RIPGREP_CONFIG_PATH -Ocat',
  'git grep --textconv -e RIPGREP_CONFIG_PATH',
  'git -c pager.grep=cat grep -e RIPGREP_CONFIG_PATH',
  'RIPGREP_CONFIG_PATH=cfg grep -e RIPGREP_CONFIG_PATH',
  'grep -e RIPGREP_CONFIG_PATH -e $UNQUOTED',
  'grep -e RIPGREP_CONFIG_PATH -e {a,b}',
  'grep -e RIPGREP_CONFIG_PATH $UNKNOWN_OPTIONS',
  'grep -e RIPGREP_CONFIG_PATH >',
  'grep -e RIPGREP_CONFIG_PATH >&2',
  'grep -e RIPGREP_CONFIG_PATH > "$TARGET"',
  'grep -e RIPGREP_CONFIG_PATH >{a,b}',
  'rg -e RIPGREP_CONFIG_PATH < input.txt',
  'exec >file; grep -e RIPGREP_CONFIG_PATH',
  '{ grep -e RIPGREP_CONFIG_PATH; } >file',
  '{ grep -e RIPGREP_CONFIG_PATH; } | tee file',
  "bash -c 'grep -e RIPGREP_CONFIG_PATH' >file",
  "cat <<'EOF' | sh\ngrep -e RIPGREP_CONFIG_PATH\nEOF",
  '$(grep -h RIPGREP_CONFIG_PATH f)',
];

/** Plain command argv and inert redirects keep pattern text out of config evidence. */
export const ripgrepInertSearches = [
  "grep -q RIPGREP_CONFIG_PATH package.json",
  "git grep -n -e RIPGREP_CONFIG_PATH",
  "grep -F -e RIPGREP_CONFIG_PATH 2>/dev/null",
  'rg -qeRIPGREP_CONFIG_PATH > "/dev/null"',
  "rg -n --regexp=RIPGREP_CONFIG_PATH >/dev/null",
  "rg --regexp RIPGREP_CONFIG_PATH &>/dev/null",
  "grep -- RIPGREP_CONFIG_PATH f",
  "rg -g '*.ts' -e RIPGREP_CONFIG_PATH -- f",
  "grep -e - -e RIPGREP_CONFIG_PATH",
  "git --no-pager grep -e RIPGREP_CONFIG_PATH",
  "grep -e RIPGREP_CONFIG_PATH -e other -f patterns",
  "rg -e RIPGREP_CONFIG_PATH 1>| /dev/null",
];

/** Cross product of command kind, operand position and output disposition. */
export const ripgrepInertProperty = ["grep -q", "egrep", "fgrep", "rg -F", "git grep -n", "echo", "printf %s"]
  .flatMap((program, index) => [true, false].flatMap(pattern =>
    ["", " >/dev/null", " >file", ' >>"$GITHUB_ENV"', " | tee file", " | sh"].map((sink, output) => ({
      command: program + (pattern ? " RIPGREP_CONFIG_PATH f" : " other RIPGREP_CONFIG_PATH") + sink,
      exempt: index < 5 && pattern && output < 2,
    }))));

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
  for (const command of [...initial426Hooks, caseDataControl, ...loopLaunchControls, ...ripgrepAssignmentControls,
    ...reviewLoopRefusals, ...reviewConfigBindings, ...reviewLoopMatrix,
    ...heredocEscapeProperty.map(row => row.command), ...otherLoopRows,
    ...ripgrepUnsafeContexts.map(command => command + "\nrg -e --since-previous-tag"),
    ...ripgrepInertSearches.map(command => command + "\nrg -e --since-previous-tag"),
    ...ripgrepInertProperty.map(row => row.command + "\nrg -e --since-previous-tag")]) {
    corpus.push(...inContexts(command));
  }
  return corpus;
}

/** Select loop and case rows across the same three contexts as the refusal oracle. */
export function loopOracleCorpus(compliant: string): ReturnType<typeof changelogOracleCorpus> {
  const commands = new Set([...formerLoopAcceptance, caseDataControl, ...loopLaunchControls, ...reviewLoopRefusals,
    ...reviewLoopMatrix, ...otherLoopRows, ...reviewConfigBindings.filter(command => /^(?:for|select) /.test(command))]);
  return changelogOracleCorpus(compliant).filter(({ label }) => commands.has(label.slice(3)));
}
