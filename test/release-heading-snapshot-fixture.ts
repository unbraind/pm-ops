/** Mirror tracked working files, including staged and unstaged deletions, into a disposable clone. */
import { copyFileSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { execFileSync } from "../subprocess.ts";
import { gitFixtureEnv } from "./git-fixture.ts";

/** A tracked path is also absent when a regular file replaces an ancestor. */
function snapshotEntry(path: string) {
  try {
    return lstatSync(path, { throwIfNoEntry: false });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
    return undefined;
  }
}

/** Remove obsolete clone files before copying the source's existing tracked files. */
export function mirrorTrackedSnapshot(source: string, candidate: string, inherited: NodeJS.ProcessEnv): void {
  const env = gitFixtureEnv(inherited);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const tracked = (cwd: string, ...flags: string[]) =>
    decoder.decode(execFileSync("git", ["ls-files", "-z", ...flags], { cwd, env })).split("\0").filter(Boolean);
  const fileMode = execFileSync("git", ["config", "--type=bool", "--default=true", "--get", "core.filemode"],
    { cwd: source, env, encoding: "utf8" }).trim() === "true";
  const sourceFiles = new Map(tracked(source, "-t", "--stage").map(record => {
    const file = record.slice(record.indexOf("\t") + 1);
    const mode = record.slice(2, 8);
    if (record.startsWith("S ")) throw new Error("Cannot mirror SKIP_WORKTREE path: " + file);
    if (mode === "120000") throw new Error("Cannot mirror tracked symbolic link: " + file);
    return [file, mode];
  }));
  const files = new Set([...sourceFiles.keys()].filter(file => {
    let path = "";
    let entry;
    for (const component of file.split("/")) {
      path = join(path, component);
      entry = snapshotEntry(join(source, path));
      if (!entry) return false;
      if (entry.isSymbolicLink()) throw new Error("Cannot mirror tracked symbolic link: " + path);
    }
    return entry?.isFile();
  }));
  for (const file of tracked(candidate)) {
    if (!files.has(file)) rmSync(join(candidate, file), { force: true, recursive: true });
  }
  for (const file of files) {
    const destination = join(candidate, file);
    const previous = snapshotEntry(destination);
    if (previous?.isDirectory() || previous?.isSymbolicLink()) rmSync(destination, { recursive: true });
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(join(source, file), destination);
  }
  execFileSync("git", ["add", "-u"], { cwd: candidate, env });
  if (files.size > 0) {
    execFileSync("git", ["--literal-pathspecs", "add", "-f", "--pathspec-from-file=-", "--pathspec-file-nul"], {
      cwd: candidate, env, input: [...files].join("\0") + "\0",
    });
    if (!fileMode) {
      for (const [mode, chmod] of [["100755", "+x"], ["100644", "-x"]]) {
        const paths = [...files].filter(file => sourceFiles.get(file) === mode);
        if (paths.length) execFileSync("git", ["update-index", "--chmod=" + chmod, "-z", "--stdin"], {
          cwd: candidate, env, input: paths.join("\0") + "\0",
        });
      }
    }
  }
}
