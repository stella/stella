import { EventType } from "@tanstack/ai";
import { Result, TaggedError } from "better-result";
import { lstatSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";

import {
  DESKTOP_RUNNER_OUTPUT_EVENT,
  DESKTOP_RUNNER_OUTPUT_MAX_BYTES,
  type DesktopRunnerOutputEvent,
  desktopRunnerOutputPath,
  desktopRunnerOutputUploadedSchema,
} from "@stll/api-contract/desktop-runner";

import { readWorkspaceFile } from "./workspace-file";

/**
 * A run's `outputs/` folder is what its agent hands to the member; everything
 * else in the run's folder stays on the computer. The folder is compared with
 * its state when the run started, so a chat's later turn shares only what that
 * turn wrote. A file that cannot be shared stays where it is and is reported;
 * nothing here can fail the run.
 *
 * The agent can write in this folder and this process runs outside its
 * sandbox, so nothing here follows a link: a link planted in the folder, or
 * swapped in on the way to a file, must not read something the agent could not.
 */

const OUTPUTS_FOLDER = "outputs";

/** How many files one turn shares; the rest stay on the computer. */
export const MAX_RUN_OUTPUT_FILES = 20;
/** How many files beyond the cap are named; a tree of thousands is not listed. */
export const MAX_REPORTED_UNSHARED_OUTPUTS = 20;
/** How much of the folder is read: a dependency tree written here is not walked. */
export const MAX_SCANNED_ENTRIES = 5000;
export const MAX_FOLDER_DEPTH = 8;
const UPLOAD_TIMEOUT_MS = 120_000;
/** The chat turn waits for these before it ends, so they get a bound together. */
const OUTPUT_SHARING_BUDGET_MS = 5 * 60_000;
const MAX_FILE_NAME_CHARS = 255;

type OutputEntry = {
  kind: "file" | "other";
  size: number;
  mtimeMs: number;
};

type ScanFailure = {
  status: "incomplete";
  reason: "unreadable" | "entry-limit" | "depth-limit";
};

/** A partial baseline cannot distinguish old outputs from this turn's files. */
export type OutputSnapshot =
  | { status: "complete"; entries: ReadonlyMap<string, OutputEntry> }
  | ScanFailure;

export const outputReader = {
  entryAt: (target: string) => lstatSync(target, { throwIfNoEntry: false }),
  names: async (folder: string) => await readdir(folder),
};

type OutputScan = {
  entries: Map<string, OutputEntry>;
  remaining: number;
  reader: typeof outputReader;
};

type ScanFolderOptions = {
  folder: string;
  relative: string;
  depth: number;
  scan: OutputScan;
};

const scanFolder = async ({
  folder,
  relative,
  depth,
  scan,
}: ScanFolderOptions): Promise<OutputSnapshot> => {
  const listed = await Result.tryPromise({
    try: async () => await scan.reader.names(folder),
    catch: (cause) => cause,
  });
  if (Result.isError(listed)) {
    // A folder may disappear between lstat and readdir. Confirm absence:
    // a replaced or still-present folder could hide earlier outputs.
    const cause = listed.error;
    if (
      cause instanceof Error &&
      "code" in cause &&
      cause.code === "ENOENT" &&
      scan.reader.entryAt(folder) === undefined
    ) {
      return { status: "complete", entries: scan.entries };
    }
    return { status: "incomplete", reason: "unreadable" };
  }
  const names = listed.value;
  if (names.length > scan.remaining) {
    return { status: "incomplete", reason: "entry-limit" };
  }
  scan.remaining -= names.length;
  for (const name of names.toSorted()) {
    const target = path.join(folder, name);
    const entryPath = relative === "" ? name : `${relative}/${name}`;
    const stat = scan.reader.entryAt(target);
    if (!stat) {
      // A temporary file can disappear between listing and inspecting it.
      continue;
    }
    if (stat.isDirectory()) {
      if (depth >= MAX_FOLDER_DEPTH) {
        return { status: "incomplete", reason: "depth-limit" };
      }
      // await-in-loop: one folder at a time under a shared entry budget.
      const nested = await scanFolder({
        folder: target,
        relative: entryPath,
        depth: depth + 1,
        scan,
      });
      if (nested.status === "incomplete") {
        return nested;
      }
      continue;
    }
    scan.entries.set(entryPath, {
      kind: stat.isFile() ? "file" : "other",
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    });
  }
  return { status: "complete", entries: scan.entries };
};

/** A missing or non-directory root is known to have no outputs. */
export const snapshotOutputs = async (
  workspaceDir: string,
  reader = outputReader,
): Promise<OutputSnapshot> => {
  const entries = new Map<string, OutputEntry>();
  const folder = path.join(workspaceDir, OUTPUTS_FOLDER);
  const scanned = await Result.tryPromise(async (): Promise<OutputSnapshot> => {
    const root = reader.entryAt(folder);
    if (!root?.isDirectory()) {
      return { status: "complete", entries };
    }
    return await scanFolder({
      folder,
      relative: "",
      depth: 0,
      scan: { entries, remaining: MAX_SCANNED_ENTRIES, reader },
    });
  });
  return Result.isError(scanned)
    ? { status: "incomplete", reason: "unreadable" }
    : scanned.value;
};

const isChanged = (entry: OutputEntry, before: OutputEntry | undefined) =>
  before === undefined ||
  before.kind !== entry.kind ||
  before.size !== entry.size ||
  before.mtimeMs !== entry.mtimeMs;

/**
 * The file's bytes, or `null` when it may not leave the computer: a link, a
 * pipe, a file past the cap, or one on the way through a link.
 */
const readOutput = async (workspaceDir: string, entryPath: string) => {
  const read = await readWorkspaceFile(
    workspaceDir,
    `${OUTPUTS_FOLDER}/${entryPath}`,
    DESKTOP_RUNNER_OUTPUT_MAX_BYTES,
  );
  return read.type === "read" ? read.bytes : null;
};

export class OutputUploadFailed extends TaggedError("OutputUploadFailed")<{
  message: string;
  cause?: unknown;
}> {}

/** Sends one file to the API and answers the id it stored it under. */
export type UploadOutput = (
  file: File,
  signal: AbortSignal,
) => Promise<Result<string, OutputUploadFailed>>;

const fileNameOf = (entryPath: string) =>
  path.posix.basename(entryPath).slice(0, MAX_FILE_NAME_CHARS);

const shareOne = async (
  workspaceDir: string,
  entryPath: string,
  upload: UploadOutput,
  signal: AbortSignal,
): Promise<
  { status: "uploaded"; fileId: string } | { status: "not-shared" }
> => {
  const shared = await Result.tryPromise(async () => {
    const bytes = await readOutput(workspaceDir, entryPath);
    if (bytes === null) {
      return null;
    }
    return await upload(
      new File([new Uint8Array(bytes)], fileNameOf(entryPath)),
      AbortSignal.any([signal, AbortSignal.timeout(UPLOAD_TIMEOUT_MS)]),
    );
  });
  if (Result.isError(shared) || shared.value === null) {
    return { status: "not-shared" };
  }
  return Result.isOk(shared.value)
    ? { status: "uploaded", fileId: shared.value.value }
    : { status: "not-shared" };
};

type ShareOutputsOptions = {
  workspaceDir: string;
  /** The folder when the run started. */
  before: OutputSnapshot;
  reader?: typeof outputReader;
  onIncomplete?: (
    phase: "before" | "after",
    reason: ScanFailure["reason"],
  ) => void;
  upload: UploadOutput;
  /** Ends the sharing when the run is stopped: what is left is reported. */
  signal: AbortSignal;
};

/**
 * Upload what the turn wrote to the folder, one file at a time to bound memory
 * and bandwidth, and report each as it settles. Files past the cap and anything
 * that is not a regular file are reported as not shared.
 *
 * @yields One report per changed file, or a folder failure if a scan was incomplete.
 */
export async function* shareOutputs({
  workspaceDir,
  before,
  reader,
  onIncomplete,
  upload,
  signal,
}: ShareOutputsOptions): AsyncGenerator<DesktopRunnerOutputEvent> {
  const stopped = AbortSignal.any([
    signal,
    AbortSignal.timeout(OUTPUT_SHARING_BUDGET_MS),
  ]);
  if (before.status === "incomplete") {
    onIncomplete?.("before", before.reason);
    yield { status: "failed", fileName: OUTPUTS_FOLDER };
    return;
  }
  const current = await snapshotOutputs(workspaceDir, reader);
  if (current.status === "incomplete") {
    onIncomplete?.("after", current.reason);
    yield { status: "failed", fileName: OUTPUTS_FOLDER };
    return;
  }
  const changed = [...current.entries]
    .filter(([entryPath, entry]) =>
      isChanged(entry, before.entries.get(entryPath)),
    )
    .toSorted(([left], [right]) => (left < right ? -1 : 1));
  let attempted = 0;
  let unnamed = MAX_REPORTED_UNSHARED_OUTPUTS;
  for (const [entryPath, entry] of changed) {
    const fileName = fileNameOf(entryPath);
    const mayUpload =
      entry.kind === "file" &&
      attempted < MAX_RUN_OUTPUT_FILES &&
      !stopped.aborted;
    if (mayUpload) {
      attempted += 1;
      // await-in-loop: one file in memory at a time.
      const outcome = await shareOne(workspaceDir, entryPath, upload, stopped);
      if (outcome.status === "uploaded") {
        yield { status: "uploaded", fileId: outcome.fileId, fileName };
        continue;
      }
    }
    if (unnamed > 0) {
      unnamed -= 1;
      yield { status: "failed", fileName };
    }
  }
}

type RunOutputTarget = {
  /** The stella API origin, from the desktop's own configuration. */
  apiOrigin: string;
  runId: string;
  /** The run's current agent token; `null` once the run holds none. */
  token: () => string | null;
};

/** Posts a run's file to the API with the run's own agent token. */
export const runOutputUploader =
  ({ apiOrigin, runId, token }: RunOutputTarget): UploadOutput =>
  async (file, signal) => {
    const bearer = token();
    if (bearer === null) {
      return Result.err(
        new OutputUploadFailed({ message: "The run holds no token." }),
      );
    }
    const body = new FormData();
    body.set("file", file);
    const unreachable = (cause: unknown) =>
      new OutputUploadFailed({ message: "The API did not answer.", cause });
    const response = await Result.tryPromise({
      try: async () =>
        await fetch(new URL(desktopRunnerOutputPath(runId), apiOrigin), {
          method: "POST",
          headers: { authorization: `Bearer ${bearer}` },
          body,
          // A redirect would move the token to another URL.
          redirect: "error",
          signal,
        }),
      catch: unreachable,
    });
    if (Result.isError(response)) {
      return response;
    }
    if (!response.value.ok) {
      await response.value.body?.cancel();
      return Result.err(
        new OutputUploadFailed({
          message: `The API answered ${String(response.value.status)}.`,
        }),
      );
    }
    const answer = await Result.tryPromise({
      try: async (): Promise<unknown> => await response.value.json(),
      catch: unreachable,
    });
    if (Result.isError(answer)) {
      return answer;
    }
    const uploaded = v.safeParse(
      desktopRunnerOutputUploadedSchema,
      answer.value,
    );
    return uploaded.success
      ? Result.ok(uploaded.output.fileId)
      : Result.err(
          new OutputUploadFailed({ message: "The API named no file." }),
        );
  };

/** A report as the chunk it travels in on the run's stream. */
export const outputReportChunk = (
  value: DesktopRunnerOutputEvent,
  timestamp: number,
) =>
  ({
    type: EventType.CUSTOM,
    name: DESKTOP_RUNNER_OUTPUT_EVENT,
    value,
    timestamp,
  }) as const;
