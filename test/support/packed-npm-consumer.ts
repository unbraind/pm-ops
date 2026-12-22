/**
 * Shared environment and bounded launcher for packed npm consumers in the
 * acceptance suites.
 *
 * The duplication gate enforces a 0% threshold over the tests themselves, so
 * the credential-free consumer environment and the status-asserting runner
 * live here once instead of being copied between acceptance files.
 */
import assert from "node:assert/strict";
import { devNull } from "node:os";

import { spawnSync } from "../../subprocess.ts";
import { npmLauncher } from "../npm-launcher.ts";
import { scratchTelemetryOff } from "./scratch.ts";
import { testTime } from "./time.ts";

/**
 * Build the environment of a synthetic packed consumer: no inherited
 * npm credentials, telemetry pointed at scratch, and heredity for the
 * platform directories the child tools need.
 */
export function packedConsumerEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...scratchTelemetryOff,
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  delete env.PM_PATH;
  delete env.PM_AUTHOR;
  env.NPM_CONFIG_USERCONFIG = devNull;
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === "npm_config_allow_scripts") delete env[key];
  }
  return env;
}

/**
 * Run a consumer command with the packed-consumer environment, requiring its
 * exact expected exit status, and return its combined output.
 */
export function runPackedConsumer(
  cwd: string,
  executable: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  status = 0,
): string {
  const launch = executable === "npm" ? npmLauncher(executable, args, env) : { executable, args };
  const result = spawnSync(launch.executable, launch.args, {
    cwd, env, encoding: "utf8", timeout: testTime(180_000),
  });
  assert.equal(result.status, status, `${executable} ${args.join(" ")}\n${result.stdout}\n${result.stderr}`);
  return result.stdout + result.stderr;
}
