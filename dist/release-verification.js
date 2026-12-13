/** Fixed-argv adapters for running verification with invocation-owned scratch. */
import { mkdtempSync, statfsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeScratchTree, withCleanup } from "./scratch-cleanup.js";
import { execFileSync } from "./subprocess.js";
/** Read the capacity available to the job user on the scratch filesystem. */
function freeSpace(root) {
    try {
        const { bsize, bavail, ffree } = statfsSync(root, { bigint: true });
        return { bytes: bsize * bavail, inodes: ffree };
    }
    catch {
        return { bytes: "unavailable", inodes: "unavailable" };
    }
}
/** Measure only the owned directory, on its own filesystem, with bounded output and time. */
function allocated(root, units) {
    try {
        const output = execFileSync("du", ["-sx", units, "--", root], {
            encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
            maxBuffer: 4096, timeout: 15_000, killSignal: "SIGKILL",
        });
        return /^\d{1,20}(?=\t)/.exec(output)?.[0] ?? "unavailable";
    }
    catch {
        return "unavailable";
    }
}
/** Run one named gate and retire only the directory allocated for that child. */
function verifyScript(manager, script) {
    if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.:-]*$/.test(script) || /[\r\n]/.test(script)) {
        throw new Error(`${manager} verification requires one npm script name`);
    }
    const command = manager.toLowerCase();
    const root = process.env.RUNNER_TEMP || tmpdir();
    const before = freeSpace(root);
    const scratch = mkdtempSync(join(root, `pm-release-${command}-`));
    const npmCache = join(scratch, "npm-cache");
    withCleanup(() => {
        const inherited = { ...process.env };
        for (const key of Object.keys(inherited)) {
            // npm normalizes configuration keys case-insensitively in enumeration order.
            if (key.toLowerCase() === "npm_config_cache")
                delete inherited[key];
        }
        execFileSync(command, ["run", script], {
            stdio: "inherit",
            env: {
                ...inherited,
                TMPDIR: scratch, TMP: scratch, TEMP: scratch,
                NPM_CONFIG_CACHE: npmCache, npm_config_cache: npmCache,
                BUN_INSTALL_CACHE_DIR: join(scratch, "bun-cache"),
            },
        });
    }, () => {
        const bytes = allocated(scratch, "--block-size=1");
        const inodes = allocated(scratch, "--inodes");
        try {
            // Detached package-script descendants can still inherit temp and cache paths.
            removeScratchTree(scratch);
        }
        finally {
            const after = freeSpace(root);
            console.log(`verification storage ${command} scratch_bytes=${bytes} scratch_inodes=${inodes} free_before_bytes=${before.bytes} free_before_inodes=${before.inodes} free_after_bytes=${after.bytes} free_after_inodes=${after.inodes}`);
        }
    });
}
/** Run one npm-script name with Bun and propagate every execution failure. */
export function verifyBunScript(script) {
    verifyScript("Bun", script);
}
/** Run the same preparation gate with npm and then Bun, each in fresh scratch. */
export function verifyReleaseScripts(script) {
    verifyScript("npm", script);
    verifyBunScript(script);
}
//# sourceMappingURL=release-verification.js.map