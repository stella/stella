import { Result, TaggedError } from "better-result";
import { dlopen, FFIType } from "bun:ffi";
import { constants, type FileHandle, open } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { declareFingerprintFields } from "@stll/errors";
import { sha256Hex } from "@stll/sha256/bun";

type MaintenancePipelineFailure = {
  type: "failed";
  step: "process-decision";
  errorClass: string;
  attemptId: string;
};

export class MaintenanceJournalError extends TaggedError(
  "MaintenanceJournalError",
)<{
  message: string;
  reason?:
    | "locked"
    | "owner-may-be-alive"
    | "locking-unavailable"
    | "not-a-journal"
    | "settlement-write-failed";
  attemptId?: string;
  pipelineFailure?: MaintenancePipelineFailure;
  cause?: unknown;
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

export type Journal = (entry: unknown) => Promise<void>;

// flock belongs to the opened file description. Closing the handle or ending
// the process releases it, including after SIGKILL. Never block for a lock.
const lockFile = (file: FileHandle) => {
  const libraries = new Map([
    ["darwin", "/usr/lib/libSystem.B.dylib"],
    ["linux", "libc.so.6"],
  ]);
  const libraryPath = libraries.get(process.platform);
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
export const journalOwnerSchema = v.object({
  pid: v.pipe(
    v.number(),
    v.safeInteger(),
    v.minValue(1),
    v.maxValue(2_147_483_647),
  ),
  host: v.pipe(v.string(), v.nonEmpty()),
});

export const journalOwnerMayBeAlive = (owner: unknown): boolean => {
  const parsed = v.safeParse(journalOwnerSchema, owner);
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

const checksumSchema = v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/u));
const frameSchema = v.strictObject({
  version: v.literal(1),
  journalId: v.pipe(v.string(), v.uuid()),
  sequence: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  previousSha256: v.nullable(checksumSchema),
  payload: v.string(),
  sha256: checksumSchema,
});
type Frame = v.InferOutput<typeof frameSchema>;
const recordSchema = v.objectWithRest({ type: v.string() }, v.unknown());
type JournalDamage =
  | { type: "damaged-record"; line: number }
  | {
      type: "sequence-break";
      line: number;
      sequence: number;
      expectedSequence: number;
    };

type JournalPosition = Pick<Frame, "journalId" | "sequence" | "sha256">;
const frameChecksum = ({
  version,
  journalId,
  sequence,
  previousSha256,
  payload,
}: Omit<Frame, "sha256">) =>
  sha256Hex(
    JSON.stringify([version, journalId, sequence, previousSha256, payload]),
  );

export const appendJournal = (
  file: FileHandle,
  tail?: JournalPosition,
): Journal => {
  const journalId = tail?.journalId ?? Bun.randomUUIDv7();
  let sequence = tail?.sequence ?? 0;
  let previousSha256 = tail?.sha256 ?? null;
  return async (entry) => {
    const body = {
      version: 1 as const,
      journalId,
      sequence: ++sequence,
      previousSha256,
      payload: JSON.stringify(entry),
    };
    const sha256 = frameChecksum(body);
    previousSha256 = sha256;
    // The leading newline preserves the next frame after a partial append.
    await file.writeFile(`\n${JSON.stringify({ ...body, sha256 })}\n`);
    await file.sync();
  };
};

const parseFrame = (line: string) => {
  const decoded: unknown = JSON.parse(line);
  const frame = v.parse(frameSchema, decoded);
  if (frameChecksum(frame) !== frame.sha256) {
    throw new MaintenanceJournalError({
      message: "Journal frame checksum mismatch",
    });
  }
  const payload: unknown = JSON.parse(frame.payload);
  return { frame, record: v.parse(recordSchema, payload) };
};

export const readJournalRecords = (text: string) => {
  const records = [];
  const damage: JournalDamage[] = [];
  let tail: JournalPosition | undefined;
  for (const [index, raw] of text.split("\n").entries()) {
    if (raw.length === 0) {
      continue;
    }
    const line = index + 1;
    const parsed = Result.try(() => parseFrame(raw));
    if (parsed.isErr()) {
      damage.push({ type: "damaged-record", line });
      continue;
    }
    const { frame, record } = parsed.value;
    const expectedSequence = (tail?.sequence ?? 0) + 1;
    const backwards = frame.sequence < expectedSequence;
    const foreign = tail !== undefined && frame.journalId !== tail.journalId;
    const linked = frame.previousSha256 === (tail?.sha256 ?? null);
    if (foreign || frame.sequence !== expectedSequence || !linked) {
      damage.push({
        type: "sequence-break",
        line,
        sequence: frame.sequence,
        expectedSequence,
      });
    }
    if (backwards || foreign) {
      continue;
    }
    // Keep an intact frame after a gap. Settlement still needs to name the
    // exact pending attempt, so a replay cannot close a different intent.
    records.push({ line, sequence: frame.sequence, linked, record });
    tail = frame;
  }
  if (tail === undefined) {
    throw new MaintenanceJournalError({
      reason: "not-a-journal",
      message:
        "Not a journal of this tool (expected version 1 checksum frames)",
    });
  }
  return { records, damage, tail };
};
