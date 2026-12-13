/**
 * Backstop after fixtures disable background telemetry and await their writers.
 * Node 22's synchronous retries repeat the final rmdir without rewalking the tree.
 * Use whole-tree retries when a caller can leave a writer using its scratch.
 */
export const scratchRemovalOptions = { recursive: true, force: true, maxRetries: 3, retryDelay: 100 } as const;

/** Prevent the installed PM CLI from starting detached telemetry writers in a fixture. */
export const scratchTelemetryOff = { PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1" } as const;

/** Let every parallel child finish before a failure can trigger shared scratch cleanup. */
export async function waitForScratchChildren<T>(children: readonly Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(children);
  return results.map(result => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}
