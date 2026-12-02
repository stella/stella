import { Result, TaggedError } from "better-result";
import { dlopen, FFIType } from "bun:ffi";
import { constants, type FileHandle, open } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { declareFingerprintFields } from "@stll/errors";
import { sha256Hex } from "@stll/sha256/bun";

export class MaintenanceJournalError extends TaggedError(
  "MaintenanceJournalError",
)<{
  message: string;
  reason?: "locked" | "owner-may-be-alive" | "locking-unavailable";
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

export type Journal = (entry: unknown) => Promise<void>;

// flock belongs to the opened file description. Closing the handle or ending
// the process releases it, including after SIGKILL. Never block for a lock.
const lockFile = (file: FileHandle) => {
  const libraryPath = {
    darwin: "/usr/lib/libSystem.B.dylib",
    linux: "libc.so.6",
  }[process.platform as "darwin" | "linux"];
  if (libraryPath === undefined) {
    throw new MaintenanceJournalError({
      reason: "locking-unavailable",
      message: "Journal locking requires macOS or Linux",
    });
  }
  const opened = Result.try(() =>
    dlopen(libraryPath, {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    }),
  );
  if (opened.isErr()) {
    throw new MaintenanceJournalError({
      reason: "locking-unavailable",
      message: "The platform's journal locking library could not be loaded",
    });
  }
  const native = opened.value;
  try {
    const LOCK_EXCLUSIVE = 2;
    const LOCK_NONBLOCKING = 4;
    if (
      native.symbols.flock(file.fd, LOCK_EXCLUSIVE + LOCK_NONBLOCKING) !== 0
    ) {
      throw new MaintenanceJournalError({
        reason: "locked",
        message: "Could not acquire the exclusive journal lock",
      });
    }
  } finally {
    native.close();
  }
};

const openLockedJournal = async (filePath: string, flags: number) => {
  const file = await open(filePath, flags, 0o600);
  try {
    lockFile(file);
    if (!(await file.stat()).isFile()) {
      throw new MaintenanceJournalError({
        message: "Expected a regular maintenance journal file",
      });
    }
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
};

export const createJournal = async (filePath: string) => {
  const file = await openLockedJournal(
    filePath,
    constants.O_WRONLY +
      constants.O_APPEND +
      constants.O_CREAT +
      constants.O_EXCL,
  );
  try {
    const directory = await open(path.dirname(filePath), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
};

export const openJournalForRecovery = async (filePath: string) =>
  await openLockedJournal(
    filePath,
    constants.O_RDWR +
      constants.O_APPEND +
      constants.O_NONBLOCK +
      constants.O_NOFOLLOW,
  );

export const journalOwner = () => ({ pid: process.pid, host: hostname() });
const ownerSchema = v.object({
  pid: v.pipe(
    v.number(),
    v.safeInteger(),
    v.minValue(1),
    v.maxValue(2_147_483_647),
  ),
  host: v.pipe(v.string(), v.nonEmpty()),
});

export const journalOwnerMayBeAlive = (owner: unknown): boolean => {
  const parsed = v.safeParse(ownerSchema, owner);
  if (!parsed.success || parsed.output.host !== hostname()) {
    return true;
  }
  const alive = Result.try({
    try: () => process.kill(parsed.output.pid, 0),
    catch: (error) => error,
  });
  return (
    !alive.isErr() ||
    !(
      alive.error instanceof Error &&
      "code" in alive.error &&
      alive.error.code === "ESRCH"
    )
  );
};

export const appendJournal =
  (file: FileHandle): Journal =>
  async (entry) => {
    const payload = JSON.stringify(entry);
    // The leading newline preserves the next frame even when an interrupted
    // write left part of a previous frame on disk.
    await file.writeFile(
      `\n${JSON.stringify({ payload, sha256: sha256Hex(payload) })}\n`,
    );
    await file.sync();
  };

const frameSchema = v.object({ payload: v.string(), sha256: v.string() });
const recordSchema = v.objectWithRest({ type: v.string() }, v.unknown());
export type JournalDamage = { type: "damaged-record"; line: number };

const parseFrame = (line: string) => {
  const frame = v.parse(frameSchema, JSON.parse(line) as unknown);
  if (sha256Hex(frame.payload) !== frame.sha256) {
    throw new MaintenanceJournalError({
      message: "Journal frame checksum mismatch",
    });
  }
  return v.parse(recordSchema, JSON.parse(frame.payload) as unknown);
};

export const readJournalRecords = (text: string) => {
  const records = [];
  const damage: JournalDamage[] = [];
  for (const [index, raw] of text.split("\n").entries()) {
    if (raw.length === 0) {
      continue;
    }
    const line = index + 1;
    const parsed = Result.try(() => parseFrame(raw));
    if (parsed.isErr()) {
      damage.push({ type: "damaged-record", line });
    } else {
      records.push({ line, record: parsed.value });
    }
  }
  return { records, damage };
};
