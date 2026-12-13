/** Retry transient cleanup failures after the fixture's child processes have exited. */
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
