/** Keep release step output receipts aligned with filesystem changes. */
import { accessSync, appendFileSync, chmodSync, constants, copyFileSync, lstatSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync, type Stats } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { withCleanup } from "../scratch-cleanup.ts";

type ReleaseReceipt = { path: string; text: string; records?: boolean };
type StagingDirectory = { path: string; keepBackup: boolean };
type AppendReceipts = (receipts: readonly ReleaseReceipt[]) => void;

/** Report teardown after the full write or rollback, and attempt every owned directory. */
function withReceiptStaging(run: (directories: StagingDirectory[]) => void): void {
  const directories: StagingDirectory[] = [];
  withCleanup(() => run(directories), () => {
    const failures: string[] = [];
    const errors: unknown[] = [];
    for (const { path, keepBackup } of directories.reverse()) {
      if (keepBackup) continue;
      try {
        rmSync(path, { recursive: true, force: true, maxRetries: 2, retryDelay: 25 });
      } catch (error) {
        failures.push(JSON.stringify(path) + ": " + String(error));
        errors.push(error);
      }
    }
    if (failures.length) throw new AggregateError(errors,
      "Release output and receipts committed. Could not remove release receipt staging directories: " + failures.join("; "));
  });
}

/**
 * Guard the destination and roll it back if its receipt callback fails.
 * The callback appends its runner receipts through the supplied function to share cleanup.
 */
export function writeFileWithReceipts(target: string, contents: string | Buffer, receipts?: ((append: AppendReceipts) => void) | "append"): void {
  const present = plainReleasePath(target);
  if (receipts === "append") {
    appendFileSync(target, contents);
    return;
  }
  if (!receipts) {
    writeFileSync(target, contents);
    return;
  }
  withReceiptStaging(directories => stageReleaseFile(target, contents, present,
    () => receipts(entries => appendStagedReceipts(entries, directories)), directories));
}

/** Install one file, keeping its original available until dependent receipt writes finish. */
function stageReleaseFile(
  target: string, contents: string | Buffer, present: Stats | undefined, receipts: () => void, directories: StagingDirectory[],
): void {
  if (present) accessSync(target, constants.W_OK);
  const directory = mkdtempSync(join(dirname(target), ".release-output-"));
  const staging = { path: directory, keepBackup: false };
  directories.push(staging);
  const staged = join(directory, "next");
  const previous = join(directory, "previous");
  writeFileSync(staged, contents);
  if (present) {
    copyFileSync(target, previous);
    chmodSync(staged, present.mode & 0o777);
  }
  renameSync(staged, target);
  try {
    receipts();
  } catch (error) {
    try {
      if (present) {
        staging.keepBackup = true;
        renameSync(previous, target);
        staging.keepBackup = false;
      } else rmSync(target);
    } catch (restoration) {
      const recovery = staging.keepBackup ? ". Original retained at " + previous : "";
      throw new AggregateError([error, restoration],
        "Release receipt failed: " + String(error) + ". Could not restore " + target + ": " + String(restoration) + recovery);
    }
    throw error;
  }
}

/** Check ancestors in source order, including directories traversed before a literal "..". */
export function plainReleasePath(path: string, directory = false): Stats | undefined {
  const parent = dirname(path);
  if (parent !== path) plainReleasePath(parent, true);
  // After checking the parent, discard trailing separators so lstat sees the component itself.
  const stat = lstatSync(resolve(path), { throwIfNoEntry: false });
  const reason = stat?.isSymbolicLink() ? "symlink" : directory ? !stat?.isDirectory() && "expected real directory"
    : stat && (!stat.isFile() ? "expected regular file" : stat.nlink !== 1 && "multiple hard links");
  if (reason) throw new Error("Unsupported release path " + path + ": " + reason);
  return stat;
}

/** Check both paths before staging, including prospective aliases on case-insensitive filesystems. */
export function assertDistinctReleaseReceipt(destination: string, receipt: string): void {
  const written = plainReleasePath(destination);
  const marker = plainReleasePath(receipt);
  const sameFile = written && marker && written.ino !== 0 && written.ino === marker.ino && written.dev === marker.dev;
  const destinationPath = canonicalReleasePath(destination, written);
  const receiptPath = canonicalReleasePath(receipt, marker);
  if (sameFile || destinationPath.toLowerCase() === receiptPath.toLowerCase()) {
    throw new Error("Release receipt " + receipt + " would use the same file as " + destination);
  }
}

/** Resolve an existing alias, or an alias of the parent of a prospective file. */
function canonicalReleasePath(path: string, entry: Stats | undefined): string {
  return entry ? realpathSync.native(path) : join(realpathSync.native(dirname(path)), basename(path));
}

/** Stage runner receipts in append order and restore earlier files if a later receipt fails. */
export function appendReleaseReceipts(receipts: readonly ReleaseReceipt[]): void {
  withReceiptStaging(directories => appendStagedReceipts(receipts, directories));
}

/** Share one teardown boundary across the destination and all of its staged receipts. */
function appendStagedReceipts(receipts: readonly ReleaseReceipt[], directories: StagingDirectory[]): void {
  const [receipt, ...remaining] = receipts;
  if (!receipt) return;
  const { path, text, records } = receipt;
  const present = plainReleasePath(path);
  const previous = present ? readFileSync(path) : Buffer.alloc(0);
  const separator = records && previous.length > 0 && previous.at(-1) !== 10 ? "\n" : "";
  const appended = Buffer.concat([previous, Buffer.from(separator + text)]);
  for (const next of remaining) assertDistinctReleaseReceipt(path, next.path);
  stageReleaseFile(path, appended, plainReleasePath(path), () => appendStagedReceipts(remaining, directories), directories);
}
