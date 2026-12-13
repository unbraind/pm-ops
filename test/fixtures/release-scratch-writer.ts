/** A detached fixture writer that waits until its parent begins removing the tree. */
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Leave a seed in the owned tree and arrange a single write after its removal. */
export function startScratchWriter(directory: string): void {
  writeFileSync(join(directory, "seed"), "");
  const coordination = join(process.env.PM_TEST_SCRATCH_MARKERS!, basename(directory));
  const child = spawn(process.execPath, [fileURLToPath(new URL(import.meta.url)), directory, coordination], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, NODE_OPTIONS: "", NODE_V8_COVERAGE: "" },
  });
  child.unref();
}

if (import.meta.filename === process.argv[1]) {
  const [directory, coordination] = process.argv.slice(2);
  const poll = setInterval(() => {
    if (!existsSync(coordination + ".trigger")) return;
    clearInterval(poll);
    writeFileSync(join(directory, "late"), "detached writer");
    writeFileSync(coordination + ".done", "");
  }, 5);
  setTimeout(() => process.exit(2), 10_000).unref();
}
