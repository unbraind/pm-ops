/** Cleanup policies for invocation-owned scratch trees. */
import { rmSync } from "node:fs";
const transient = new Set(["EBUSY", "EMFILE", "ENFILE", "ENOTEMPTY", "EPERM"]);
/** Retry the full tree walk after late writes. Node 22 retries only the final rmdir. */
export function removeScratchTree(path) {
    for (let attempt = 0;; attempt++) {
        try {
            rmSync(path, { recursive: true, force: true });
            return;
        }
        catch (error) {
            if (attempt === 3 || !transient.has(error.code ?? ""))
                throw error;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * (attempt + 1));
        }
    }
}
/** Run synchronous cleanup on either outcome, preserving the original exception if both fail. */
export function withCleanup(run, cleanup) {
    let result;
    try {
        result = run();
    }
    catch (error) {
        try {
            cleanup();
        }
        catch { /* The operation failed first. */ }
        throw error;
    }
    cleanup();
    return result;
}
//# sourceMappingURL=scratch-cleanup.js.map