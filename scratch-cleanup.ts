/** Cleanup policies for invocation-owned scratch trees. */
import { rmSync } from "node:fs";

const transient = new Set(["EBUSY", "EMFILE", "ENFILE", "ENOTEMPTY", "EPERM"]);

/** Retry the full tree walk after late writes. Node 22 retries only the final rmdir. */
export function removeScratchTree(path: string): void {
  const options = { recursive: true, force: true };
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      rmSync(path, options);
      return;
    } catch (error) {
      if (!transient.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * attempt);
    }
  }
  rmSync(path, options);
}

/** Run synchronous cleanup on either outcome, preserving the original exception if both fail. */
export function withCleanup<T>(run: () => T, cleanup: () => void): T {
  let result: T;
  try {
    result = run();
  } catch (error) {
    try { cleanup(); } catch { /* The operation failed first. */ }
    throw error;
  }
  cleanup();
  return result;
}
