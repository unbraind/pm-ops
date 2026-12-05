/** Audit the committed root lock, permitting only explicit, time-limited exceptions. */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { devNull } from "node:os";
import { resolve } from "node:path";
import { isMainInvocation } from "./main-invocation.ts";

const severities = ["info", "low", "moderate", "high", "critical"] as const;
const high = severities.indexOf("high");

/** Narrow JSON objects before inspecting report fields. */
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("expected a JSON object");
  }
  return value as Record<string, unknown>;
}

/** Require a severity npm audit v2 knows how to count. */
function rank(value: unknown): number {
  const index = severities.findIndex((severity) => severity === value);
  if (index < 0) throw new Error("invalid audit severity");
  return index;
}

/** One direct advisory, as distinct from an npm metavulnerability that refers to it. */
interface Advisory {
  /** Package named by the report. */
  name: string;
  /** Exact advisory URL from npm. */
  url: string;
  /** Index into the ordered npm severities. */
  severity: number;
}

/** Construct an exact package/advisory key without wildcard or prefix matching. */
function advisoryKey(name: string, url: string): string {
  return JSON.stringify([name, url]);
}

/** Fit both the policy and report to the same exact HTTPS advisory identifier. */
function advisoryUrl(value: unknown): value is string {
  return typeof value === "string" && /^https:\/\/[^\s]+$/.test(value);
}

/** Fail on expired, malformed or duplicate exceptions, even if they are unused. */
function readExceptions(value: unknown, today: string): Map<string, { expires: string; reason: string }> {
  if (!Array.isArray(value)) throw new Error("allowlist must be an array");
  const exceptions = new Map<string, { expires: string; reason: string }>();
  for (const raw of value) {
    const { package: name, url, expires, reason } = record(raw);
    if (typeof name !== "string" || !name.trim() || !advisoryUrl(url) ||
        typeof expires !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(expires) ||
        typeof reason !== "string" || !reason.trim()) {
      throw new Error("allowlist entry requires package, advisory URL, expires (YYYY-MM-DD) and reason");
    }
    const date = new Date(expires);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== expires) {
      throw new Error(`invalid allowlist date for ${name} ${url}`);
    }
    if (expires <= today) throw new Error(`expired allowlist entry for ${name} ${url} on ${expires}`);
    const key = advisoryKey(name, url);
    if (exceptions.has(key)) throw new Error(`duplicate allowlist entry for ${name} ${url}`);
    exceptions.set(key, { expires, reason });
  }
  return exceptions;
}

/** Validate npm's report and apply policy to advisory objects, not to the package names of their dependents. */
export function evaluateDevAudit(report: unknown, allowlist: unknown, status: number, today: string) {
  const data = record(report);
  if (data.auditReportVersion !== 2 || Object.hasOwn(data, "error")) throw new Error("npm did not return a v2 audit report");
  const rows = new Map<string, { severity: number; parents: string[]; direct: Advisory[] }>();
  const counts = severities.map(() => 0);
  for (const [name, raw] of Object.entries(record(data.vulnerabilities))) {
    const { severity, via } = record(raw);
    if (!Array.isArray(via) || via.length === 0) throw new Error(`missing advisory causes for ${name}`);
    const row: { severity: number; parents: string[]; direct: Advisory[] } = { severity: rank(severity), parents: [], direct: [] };
    counts[row.severity]++;
    for (const cause of via) {
      if (typeof cause === "string") {
        row.parents.push(cause);
      } else {
        const { url, severity: level } = record(cause);
        if (!advisoryUrl(url)) throw new Error(`missing advisory URL for ${name}`);
        row.direct.push({ name, url, severity: rank(level) });
      }
    }
    rows.set(name, row);
  }
  const summary = record(record(data.metadata).vulnerabilities);
  if (summary.total !== rows.size || severities.some((level, index) => summary[level] !== counts[index]) ||
      status !== Number(counts[high] + counts[high + 1] > 0)) {
    throw new Error("npm audit status or totals do not match its findings");
  }

  for (const [name, row] of rows) {
    // A high/critical indirect finding must lead back to a real advisory,
    // even if npm reports cycles between affected packages.
    const pending = [name];
    const seen = new Set(pending);
    let explained = row.severity < high;
    for (const next of pending) {
      const current = rows.get(next);
      if (!current) throw new Error(`missing advisory dependency ${next}`);
      if (current.direct.some((advisory) => advisory.severity >= row.severity)) explained = true;
      for (const parent of current.parents) {
        if (seen.has(parent)) continue;
        seen.add(parent);
        pending.push(parent);
      }
    }
    if (!explained) throw new Error(`no matching advisory for ${name}`);
  }

  const exceptions = readExceptions(allowlist, today);
  const messages: string[] = [];
  let blocked = false;
  for (const row of rows.values()) {
    for (const { name, url, severity } of row.direct) {
      if (severity < high) continue;
      const label = `${severities[severity]} ${name} ${url}`;
      const exception = exceptions.get(advisoryKey(name, url));
      if (exception) {
        messages.push(`Excepted until ${exception.expires} UTC: ${label} (${exception.reason})`);
      } else {
        messages.push(`Blocked: ${label}`);
        blocked = true;
      }
    }
  }
  return { summary, messages, blocked };
}

/** Run npm with the Node executable and npm CLI selected by npm run. */
function main(): void {
  try {
    const npm = process.env.npm_execpath;
    if (!npm) throw new Error("use npm run audit:dev");
    const cwd = resolve(import.meta.dirname, "..");
    const env: NodeJS.ProcessEnv = { ...process.env, npm_config_userconfig: devNull, NPM_CONFIG_USERCONFIG: devNull };
    // Match audit:prod's isolation from host-level lifecycle allowances.
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === "npm_config_allow_scripts") delete env[key];
    }
    const result = spawnSync(process.execPath, [
      npm, "audit", "--package-lock-only", "--include=dev", "--include=optional", "--include=peer",
      "--ignore-scripts", "--audit-level=high", "--json",
    ], { cwd, env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.error) throw result.error;
    if (result.status !== 0 && result.status !== 1) throw new Error("npm audit did not complete");
    const allowlist: unknown = JSON.parse(readFileSync(resolve(cwd, ".github/audit-dev-allowlist.json"), "utf8"));
    const outcome = evaluateDevAudit(JSON.parse(result.stdout), allowlist, result.status, new Date().toISOString().slice(0, 10));
    console.log(`Root npm audit findings (including dev): ${JSON.stringify(outcome.summary)}`);
    for (const message of outcome.messages) console.log(message);
    if (outcome.blocked) process.exitCode = 1;
  } catch (error) {
    console.error(`audit:dev: ${String(error)}`);
    process.exitCode = 1;
  }
}

if (isMainInvocation(process.argv, import.meta.url)) main();
