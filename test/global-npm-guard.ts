/**
 * Threat model: catch accidental replacement of the runner's shared npm in
 * this repository's own reviewed workflows. False positives are acceptable;
 * misses are not. This guard never executes shell input. Deliberate
 * obfuscation is out of scope: an npm command held in a variable, `eval`,
 * shell aliases, and scripts outside the workflow YAML would not pass review.
 */
import { isMap, isScalar, isSeq, parseDocument } from 'yaml';
import { commandCandidates, npmShellInvocation, tokenizeCommands, type ShellCommand } from '../shell-scan.ts';
import type { NpmArgument } from '../npm-argv.ts';

/** Family words from npm 11.21.0 commands and aliases, without expanded abbreviations. */
const installFamily = ['install', 'install-test', 'install-ci-test', 'ci', 'clean-install', 'clean-install-test',
  'isntall', 'add', 'it', 'cit', 'ic', 'install-clean', 'isntall-clean', 'sit',
  'update', 'upgrade', 'udpate', 'u', 'uninstall', 'remove', 'rm', 'r', 'un', 'unlink', 'link', 'ln'];
const updateFamily = ['update', 'upgrade', 'udpate', 'u'];

/** Normalize quoted camelCase commands, then conservatively accept every nonempty family prefix. */
function familyCommand(name: string | undefined, family: string[]): boolean {
  return !!name && family.some(command => command.startsWith(name));
}

/** npm reads these environment keys case-insensitively. */
function relevantEnvKey(key: string): boolean {
  return key.toLowerCase() === 'npm_config_global' || key.toLowerCase() === 'npm_config_location';
}

/** Only exact safe values opt out; npm env keys, but not values, ignore case. */
function envForcesGlobal(env: Record<string, string>): boolean {
  return Object.entries(env).some(([key, value]) => relevantEnvKey(key) &&
    (key.toLowerCase() === 'npm_config_global' ?
      !['false', '0', ''].includes(value) : !['project', 'user'].includes(value)));
}

/** Every mention must be a recognized safe assignment; unknown shell writers fail closed. */
function runForcesGlobal(script: string): boolean {
  return [...script.matchAll(/\bnpm_config_(global|location)\b/giu)].some(mention => {
    const assignment = /^npm_config_(global|location)\s*=\s*("[^"]*"|'[^']*'|[^\s;&|]*)/iu.exec(script.slice(mention.index));
    return !assignment || envForcesGlobal({ [`npm_config_${assignment[1]}`]: unquote(assignment[2]) });
  });
}

/** Remove one surrounding pair of single or double quotes, if the token has one. */
function unquote(word: string): string {
  return word.length > 1 && (word[0] === '"' && word[word.length - 1] === '"' ||
    word[0] === "'" && word[word.length - 1] === "'") ? word.slice(1, -1) : word;
}

/** Word checks split at whitespace and shell punctuation, then remove surrounding quotes. */
function lineTokens(line: string): string[] {
  return line.trim().split(/[\s;&|<>()`]+/u).filter(Boolean).map(unquote);
}

/** Preserve the guard's conservative registry-package allowlist. */
function safeGlobalOperands(args: NpmArgument[]): boolean {
  const registrySpec = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(@[A-Za-z0-9.^~<>=*|+_ -]+)?$/u;
  return args.length > 0 && args.every(({ value, unresolved, maySplit }) => !unresolved && !maySplit &&
    !/npm/iu.test(value) && registrySpec.test(value) && !/\.(?:tgz|tar(?:\.gz)?)$/iu.test(value));
}

/** Locate the command-text operand of each supported workflow shell. */
function evaluatorText([head, ...args]: ShellCommand): string | undefined {
  const shell = head?.value.split(/[/\\]/u).at(-1)?.toLowerCase().replace(/\.exe$/u, '');
  if (shell === 'bash' || shell === 'sh') {
    const option = args.findIndex(word => /^-[a-z]*c[a-z]*$/u.test(word.value));
    return option < 0 ? undefined : args[option + 1]?.value;
  }
  const option = shell === 'cmd' ? /^\/[ck]$/iu
    : shell === 'powershell' || shell === 'pwsh' ? /^-(?:command|c)$/iu : undefined;
  const start = option ? args.findIndex(word => option.test(word.value)) : -1;
  return start < 0 ? undefined : args.slice(start + 1).map(word => word.value).join(' ');
}

/** Read npm commands in this line, also checking opaque displayed commands and comments. */
function lineNpmInvocations(line: string, depth = 0): NonNullable<ReturnType<typeof npmShellInvocation>>[] {
  const commands = tokenizeCommands(line);
  const invocations = commands.flatMap(commandCandidates).flatMap(command => {
    const npm = npmShellInvocation(command);
    if (npm) return [npm];
    const payload = depth < 8 ? evaluatorText(command) : undefined;
    return payload ? lineNpmInvocations(payload, depth + 1) : [];
  });
  const verbatim = line.match(/"(?:[^"\\]|\\.)*"|'[^']*'|(^|\s)(#.*$)/gu) ?? [];
  const comments = verbatim.filter(piece => piece.trimStart().startsWith('#'));
  // Existing cross-shell policy treats displayed commands and comments as a possible command.
  // A line already containing shell argv for an npm launcher needs no textual fallback.
  const hasLauncher = invocations.length > 0 ||
    commands.some(command => command.some(word => /(?:^|[/\\])n(?:pm|px)(?:\.cmd)?$/u.test(word.value)));
  const opaque = hasLauncher ? comments : [line];
  return invocations.concat(opaque.flatMap(fragment => {
    const text = fragment.replace(/['"]/gu, '').replace(/^\s*#\s*/u, '');
    const words = lineTokens(text);
    const start = words.indexOf('npm');
    const npm = start >= 0 ? npmShellInvocation(words.slice(start).map(value => ({ value, quoted: false, startsQuoted: false }))) : undefined;
    return npm ? [npm] : [];
  }));
}

/** Collect config paths from effective workflow env and assignments in this run. */
function npmConfigPaths(run: string, env: Record<string, string>): Set<string> {
  const paths = new Set(Object.entries(env).filter(([key, value]) =>
    value !== '' && /^npm_config_(?:userconfig|globalconfig)$/iu.test(key)).map(([, value]) => value));
  for (const [, value] of run.matchAll(/\bnpm_config_(?:userconfig|globalconfig)[ \t]*=[ \t]*("[^"\r\n]*"|'[^'\r\n]*'|[^\s"';&|<>]+)/giu)) {
    const path = unquote(value);
    if (path) paths.add(path);
  }
  return paths;
}

/** Recognize standard npmrc names, config variables and their assigned paths. */
function targetsNpmrc(line: string, paths: Set<string>): boolean {
  // Plain inspection does not persist settings. Output and command separators
  // leave the line eligible for a write, including cat with a here-document.
  if (/^(?:cat|type|Get-Content|npm[ \t]+config[ \t]+get)\b/iu.test(line) &&
    !/[>;&|]/u.test(line.replace(/"[^"]*"|'[^']*'/gu, ''))) return false;
  if (/npmrc|\$(?:\{npm_config_(?:userconfig|globalconfig)\}|(?:env:)?npm_config_(?:userconfig|globalconfig)\b)/iu.test(line)) return true;
  const words = line.match(/(?:[^\s"';&|<>()]+|"[^"]*"|'[^']*')+/gu) ?? [];
  return words.some(word => paths.has(unquote(word)));
}

/** Persistent global/location setters affect later steps even without an install in this run. */
function setsGlobalConfig(invocations: ReturnType<typeof lineNpmInvocations>): boolean {
  return invocations.some(({ name, positional, options }) => {
    const direct = name === 'set';
    if (!direct && !(familyCommand(name, ['config']) && positional[0]?.value === 'set')) return false;
    return options.some(({ key }) => key === 'global' || key === 'location') ||
      positional.slice(direct ? 0 : 1).some(({ value }) => /^(?:global|location)(?:=|$)/iu.test(value));
  });
}

/**
 * The approved bootstrap shapes: whole logical lines that install npm into a
 * job-local prefix under $RUNNER_TEMP, built from the real release workflows
 * and the approved fixtures. A global install line with an npm operand is a
 * violation unless its whole trimmed text matches one of these exactly, so
 * the exemption comes only from an exact line, never from text elsewhere on
 * the line, from a comment, or from another command. Trailing comments never
 * receive an exemption.
 */
const approvedBootstrapShapes: RegExp[] = [
  // The release workflow bootstrap: the pinned npm into $RUNNER_TEMP, followed
  // by any of --ignore-scripts, --no-audit and --no-fund.
  /^npm install --prefix "\$RUNNER_TEMP\/npm-[\w.-]+" npm@\d+(?:\.\d+)*(?: --ignore-scripts)?(?: --no-audit)?(?: --no-fund)?$/u,
  // The same bootstrap with the prefix option before the install-family word.
  /^npm --prefix "\$RUNNER_TEMP\/npm-[\w.-]+" install npm@\d+(?:\.\d+)*$/u,
  // An approved fixture form: -g with a job-local --prefix, which relocates
  // the global location, optionally followed by npm ci.
  /^npm install -g npm --prefix "\$RUNNER_TEMP\/npm-[\w.-]+"(?: && npm ci)?$/u,
  // The same fixture form with the prefix flag quoted.
  /^npm install -g npm "--prefix" "\$RUNNER_TEMP\/npm-[\w.-]+"$/u,
  // Env-assignment prefixes must precede npm and carry a job-local prefix.
  /^env NPM_CONFIG_PREFIX="\$RUNNER_TEMP\/npm-[\w.-]+" NPM_CONFIG_GLOBAL=true npm install npm$/u,
  /^npm_config_prefix="\$RUNNER_TEMP\/npm-[\w.-]+" npm_config_global=true npm install npm$/u,
];

/**
 * Scan physical lines and three separately joined forms: backslash, backtick
 * and Cmd caret. Take the union of all four scans. Joining different markers
 * together can swallow commands after comments; quoted hashes still need joining.
 * Trailing blanks and CRLF do not hide continuations. No shell parsing chooses
 * between those forms.
 * An exact approved bootstrap is exempt only in the form where it is exact.
 * Comment and here-document text is scanned like any other text; false positives
 * are acceptable. Persistent npm configuration rejects the writing step.
 */
export function globalNpmInstalls(script: string, env?: Record<string, string>): string[][] {
  const physical = script.split('\n').map(line => line.replace(/\r$/u, '')).join('\n');
  const forms = [physical, ...[/\\[\t ]*\n/gu, /`[\t ]*\n/gu, /\^[\t ]*\n/gu]
    .map(continuation => physical.replace(continuation, ''))];
  const findings = forms.flatMap(form => scanNpmLines(form, env));
  return [...new Map(findings.map(finding => [JSON.stringify(finding), finding])).values()];
}

/** Evaluate one line form with its own exact bootstrap exemptions. */
function scanNpmLines(run: string, env?: Record<string, string>): string[][] {
  const lines = run.split('\n').map(line => line.trim()).filter(Boolean);
  const findings: string[][] = [];
  // A global npm_config_* exported through GITHUB_ENV reaches every later
  // step of the job; there is no way to check those steps, so reject the
  // writing step itself instead of tracking state across steps.
  if (/github_env/iu.test(run) && /npm_config_(?:global|location|prefix)/iu.test(run))
    findings.push(['npm configuration written to GITHUB_ENV']);
  // Release workflows inspect globalconfig and scrub auth from npmrc files.
  // Comment-only descriptions and path fragments (such as global.npmrc) do
  // not set keys. Keep standalone setting words, including heredoc bodies.
  // printf, echo -e and ANSI-C quoting can put setting keys after escaped
  // line breaks. Collapse any number of escape backslashes for this scan.
  const npmrcSettings = lines.filter(line => !line.startsWith('#')).join('\n').replace(/\\+[nr]/gu, '\n');
  const setsNpmrcKey = /(?:^|[^\w./\\-])(?:global|location)(?=$|[^\w./\\-])/imu.test(npmrcSettings);
  const configPaths = setsNpmrcKey ? npmConfigPaths(run, env ?? {}) : new Set<string>();
  const parsedLines = lines.map(line => ({ line, invocations: /\bn(?:pm|px)\b/iu.test(line) ? lineNpmInvocations(line) : [] }));
  for (const { line, invocations } of parsedLines) {
    if (setsGlobalConfig(invocations)) findings.push(['npm configuration persisted by set', line]);
    if (setsNpmrcKey && targetsNpmrc(line, configPaths))
      findings.push(['npm configuration written to an npmrc file', line]);
  }
  const globalConfigured = envForcesGlobal(env ?? {}) || runForcesGlobal(run) || parsedLines.some(({ invocations }) => setsGlobalConfig(invocations));
  for (const { line, invocations } of parsedLines) {
    const unsafe = invocations.some(({ name, verb, options, ambiguous, child, call, positional }) => {
      if (ambiguous || verb?.unresolved || verb?.maySplit || (child && call)) return true;
      if (name === 'c' || !familyCommand(name, installFamily)) return false;
      // Explicit global/location settings and npm link keep the guard conservative.
      if (!globalConfigured && !options.some(({ key }) => key === 'global' || key === 'location') &&
        !familyCommand(name, ['link', 'ln']) && !/\bnpm_config_global\s*=/iu.test(line)) return false;
      const unbalancedQuote = /["']/u.test(line.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/gu, ''));
      return unbalancedQuote || familyCommand(name, updateFamily) || !safeGlobalOperands(positional);
    });
    if (unsafe && !approvedBootstrapShapes.some(shape => shape.test(line))) findings.push(lineTokens(line));
  }
  return findings;
}

/** Represent extraction failures as violations, never as a successful empty scan. */
function unreadableRun(): string[][] {
  return [['unextractable step run']];
}
/** Merge keys and aliases must never supply hidden executable fields. */
function hasMerge(node: unknown): boolean {
  return isMap(node) && node.items.some(pair => !isScalar(pair.key) || pair.key.value === '<<');
}

/** Read a mapping entry without resolving aliases or YAML merge keys. */
function entry(node: unknown, key: string): unknown {
  return isMap(node) ? node.get(key, true) : undefined;
}

/** Decode only plain env maps with scalar values; null scopes remain empty. */
function envEntries(node: unknown): Record<string, string> | undefined {
  // Existing workflows/fixtures use a null env scope to mean no overrides.
  if (node === undefined || isScalar(node) && node.value === null) return {};
  if (!isMap(node) || node.anchor) return undefined;
  const entries: Record<string, string> = {};
  for (const pair of node.items) {
    if (!isScalar(pair.key) || typeof pair.key.value !== 'string' || pair.key.value === '<<' ||
      !isScalar(pair.value) || !['string', 'number', 'boolean'].includes(typeof pair.value.value) || pair.value.anchor) return undefined;
    // Merge workflow scopes by exact name before checking npm's case-insensitive keys.
    // YAML numeric/boolean env entries (for example PM_TEST_TIME_SCALE: 3)
    // are scalar strings at the runner boundary, not executable structures.
    entries[pair.key.value] = String(pair.value.value);
  }
  return entries;
}

/**
 * Parse with the declared yaml@2.9.1 package dependency.
 * Walk only jobs.*.steps[*].run and real env scopes; matrix.env is metadata.
 * Parse errors, aliases, merges and non-string executable values fail closed.
 * Retain rejection of flow executable layouts from the original guard contract.
 */
export function workflowGlobalNpmInstalls(source: string): string[][] {
  const document = parseDocument(source);
  if (document.errors.length || !isMap(document.contents) || document.contents.flow || document.contents.anchor || hasMerge(document.contents)) return unreadableRun();
  const root = document.contents;
  const workflowEnv = envEntries(entry(root, 'env'));
  if (!workflowEnv) return unreadableRun();
  const jobs = entry(root, 'jobs');
  if (jobs === undefined) return [];
  if (!isMap(jobs) || jobs.flow || jobs.anchor || hasMerge(jobs)) return unreadableRun();
  const findings: string[][] = [];
  for (const pair of jobs.items) {
    const job = pair.value;
    if (!isMap(job) || job.flow || job.anchor || hasMerge(job)) return unreadableRun();
    const jobEnv = envEntries(entry(job, 'env'));
    const container = entry(job, 'container');
    const containerEnv = envEntries(entry(container, 'env'));
    if (!jobEnv || !containerEnv || container !== undefined &&
      (!isMap(container) && (!isScalar(container) || typeof container.value !== 'string' || container.value.includes('${{')) ||
        isMap(container) && (container.flow || container.anchor || hasMerge(container)))) return unreadableRun();
    const services = entry(job, 'services');
    if (services !== undefined && (!isMap(services) || hasMerge(services))) return unreadableRun();
    // Services run separately: no service's safe value may mask another's
    // unsafe setting. Keep the existing conservative service-scope rule.
    const serviceEnv: Record<string, string> = {};
    if (isMap(services)) for (const service of services.items) {
      if (!isMap(service.value) || hasMerge(service.value)) return unreadableRun();
      const env = envEntries(entry(service.value, 'env'));
      if (!env) return unreadableRun();
      for (const [key, value] of Object.entries(env)) {
        if (!(key in serviceEnv) || envForcesGlobal({ [key]: value })) serviceEnv[key] = value;
      }
    }
    const steps = entry(job, 'steps');
    if (steps === undefined) continue; // Reusable workflow jobs have no steps.
    if (!isSeq(steps) || steps.flow || steps.anchor) return unreadableRun();
    for (const step of steps.items) {
      if (!isMap(step) || step.flow || step.anchor || hasMerge(step)) return unreadableRun();
      const stepEnv = envEntries(entry(step, 'env'));
      if (!stepEnv) return unreadableRun();
      const run = entry(step, 'run');
      if (run === undefined) continue;
      if (!isScalar(run) || typeof run.value !== 'string' || run.anchor) return unreadableRun();
      const shell = entry(step, 'shell');
      if (shell !== undefined && (!isScalar(shell) || typeof shell.value !== 'string')) return unreadableRun();
      // Retain the shell with the collected script. All continuation forms
      // are scanned conservatively even for custom/unspecified shells.
      const collected = { script: run.value, shell: isScalar(shell) ? shell.value : undefined };
      const effective = { ...serviceEnv, ...containerEnv, ...workflowEnv, ...jobEnv, ...stepEnv };
      findings.push(...globalNpmInstalls(collected.script, effective));
    }
  }
  return findings;
}
