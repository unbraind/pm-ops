/** Keep disposable Git repositories independent of the caller's repository. */
import { execFileSync } from "../subprocess.ts";

let repositoryKeys: Set<string> | undefined;

/** Strip Git's repository-local variables while retaining configuration and fixture dates. */
export function gitFixtureEnv(inherited: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const localKeys = repositoryKeys ??= new Set(execFileSync("git", ["rev-parse", "--local-env-vars"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  }).trim().split(/\s+/));
  return Object.fromEntries(Object.entries(inherited).filter(([key]) =>
    !localKeys.has(key.toUpperCase()) && !/^GIT_CONFIG_(KEY|VALUE)_\d+$/i.test(key)));
}

/** Apply the same isolation for a fixture that calls Git through in-process code. */
export function isolateFixtureGitEnv(): () => void {
  const clean = gitFixtureEnv();
  const removed = Object.entries(process.env).filter(([key]) => !Object.hasOwn(clean, key));
  for (const [key] of removed) delete process.env[key];
  return () => { Object.assign(process.env, Object.fromEntries(removed)); };
}
