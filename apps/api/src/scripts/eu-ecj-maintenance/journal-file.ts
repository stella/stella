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
    | "resume-journal-unreadable"
    | "resume-journal-damaged"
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

export const openJournalForResume = async (filePath: string) =>
  await openLockedJournal(
    filePath,
    constants.O_RDONLY + constants.O_NONBLOCK + constants.O_NOFOLLOW,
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
const parseRecord = (payload: string) => {
  const decoded: unknown = JSON.parse(payload);
  return v.parse(recordSchema, decoded);
};
type TornSegment = { offset: number; length: number; sha256: string };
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

const nextFrameHeader = (
  journalId: string,
  sequence: number,
  previousSha256: string | null,
) => ({ version: 1 as const, journalId, sequence, previousSha256 });

export const appendJournal = (
  file: FileHandle,
  tail?: JournalPosition,
): Journal => {
  const journalId = tail?.journalId ?? Bun.randomUUIDv7();
  let sequence = tail?.sequence ?? 0;
  let previousSha256 = tail?.sha256 ?? null;
  return async (entry) => {
    const body = {
      ...nextFrameHeader(journalId, ++sequence, previousSha256),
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
  return { frame, record: parseRecord(frame.payload) };
};

// Recognize a proper prefix of the writer's next frame. In particular a
// complete frame with a bad checksum is damage even without a final newline.
const isTornFrame = (raw: string, tail: JournalPosition) => {
  const header = nextFrameHeader(
    tail.journalId,
    tail.sequence + 1,
    tail.sha256,
  );
  const prefix = `${JSON.stringify(header).slice(0, -1)},"payload":`;
  if (prefix.startsWith(raw)) {
    return true;
  }
  if (!raw.startsWith(prefix)) {
    return false;
  }
  const rest = raw.slice(prefix.length);
  // JSON escapes characters below U+0020 even in the middle of a string.
  for (const character of rest) {
    if (character < " ") {
      return false;
    }
  }
  // The inner JSON.stringify has already escaped controls and lone surrogates.
  // The outer string only escapes quotes and backslashes.
  const payloadString = /^"(?:[^"\\]|\\["\\])*(?:(")|\\?$)/u.exec(rest);
  if (payloadString === null) {
    return false;
  }
  if (payloadString[1] === undefined) {
    return true;
  }
  const quoted = payloadString[0];
  const payload = v.parse(v.string(), JSON.parse(quoted));
  if (Result.try(() => parseRecord(payload)).isErr()) {
    return false;
  }
  const suffix = `,"sha256":"${frameChecksum({ ...header, payload })}"}`;
  const actual = rest.slice(quoted.length);
  return actual.length < suffix.length && suffix.startsWith(actual);
};

export const readJournalRecords = (input: string | Buffer) => {
  const bytes = typeof input === "string" ? Buffer.from(input) : input;
  const records = [];
  const damage: JournalDamage[] = [];
  const tornSegments = new Map<number, TornSegment>();
  let tail: JournalPosition | undefined;
  let tornTailLine: number | undefined;
  let offset = 0;
  let line = 0;
  while (offset < bytes.length) {
    const start = offset;
    const newline = bytes.indexOf(10, start);
    const end = newline === -1 ? bytes.length : newline;
    const segment = bytes.subarray(start, end);
    offset = end + 1;
    line++;
    if (segment.length === 0) {
      continue;
    }
    const raw = segment.toString("utf-8");
    const parsed = Result.try(() => parseFrame(raw));
    if (parsed.isErr()) {
      damage.push({ type: "damaged-record", line });
      if (tail !== undefined && isTornFrame(raw, tail)) {
        tornSegments.set(line, {
          offset: start,
          length: segment.length,
          sha256: sha256Hex(segment),
        });
        if (newline === -1) {
          tornTailLine = line;
        }
      }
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
  return { records, damage, tail, tornTailLine, tornSegments };
};
