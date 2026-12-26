import { Result, TaggedError } from "better-result";
import { lstatSync } from "node:fs";
import { open, rm, stat } from "node:fs/promises";
import path from "node:path";

import type { DesktopRunnerAttachment } from "@stll/api-contract/desktop-runner";
import {
  createFetchWithTimeout,
  type Fetcher,
  fetchWithTimeout,
} from "@stll/fetch";
import { iterateBodyWithIdleDeadline } from "@stll/fetch/body-reader";
import { createSha256 } from "@stll/sha256/bun";

import { SIDECAR_STAGED_FILE_PREFIX } from "./protocol";
import { createWorkspaceFolder, moveIntoWorkspace } from "./workspace-file";

const HEADERS_TIMEOUT_MS = 30_000;
/** The longest wait for the next piece; a whole file may take any time. */
const BODY_IDLE_TIMEOUT_MS = 30_000;
/** The largest file a chat accepts is well below this; a link cannot fill a disk. */
const MAX_ATTACHMENT_BYTES = 1024 * 1024 * 1024;
const PRIVATE_FILE_MODE = 0o600;

export class AttachmentCopyFailed extends TaggedError("AttachmentCopyFailed")<{
  message: string;
  cause?: unknown;
}> {}

type ExpectedBytes = { sha256: string; sizeBytes: number };

type CopyOptions = {
  fetch?: Fetcher;
  /** Ends a copy in progress when the run is stopped. */
  signal?: AbortSignal;
  /** Where the files arrive; beside the run's folder without one. */
  stagingFolder?: string;
};

/**
 * Created, never reopened: exclusive creation under a fresh name refuses
 * whatever is already there, and never follows a link.
 */
const STAGED_FILE_FLAGS = "wx";

const failed = (message: string, cause?: unknown) =>
  new AttachmentCopyFailed({ message, cause });

/** What is at `target`, without following a link; `undefined` is nothing. */
const entryAt = (target: string) =>
  Result.try({
    try: () => lstatSync(target, { throwIfNoEntry: false }),
    catch: (cause) => failed("An attachment's place cannot be read.", cause),
  });

/**
 * Writes a file's bytes beside the run's folder, where the agent cannot
 * write, so nothing it does during a long download can steer where they go.
 */
const stage = async ({
  download,
  expected,
  onWritten,
  signal,
  staged,
}: {
  download: () => Promise<Response>;
  expected: ExpectedBytes | undefined;
  onWritten: ((bytes: number) => void) | undefined;
  signal: AbortSignal | undefined;
  staged: string;
}) =>
  await Result.tryPromise({
    try: async () => {
      const response = await download();
      if (!response.ok) {
        return Result.err(
          failed(`The attachment's link answered ${String(response.status)}.`),
        );
      }
      const digest = createSha256();
      const file = await open(staged, STAGED_FILE_FLAGS, PRIVATE_FILE_MODE);
      try {
        for await (const chunk of iterateBodyWithIdleDeadline(response, {
          idleMs: BODY_IDLE_TIMEOUT_MS,
          maxBytes: expected?.sizeBytes ?? MAX_ATTACHMENT_BYTES,
          signal,
        })) {
          digest.update(chunk);
          // await-in-loop: backpressure keeps a large file out of memory.
          await file.write(chunk);
          onWritten?.(chunk.byteLength);
        }
      } finally {
        await file.close();
      }
      return expected === undefined || digest.digest("hex") === expected.sha256
        ? Result.ok()
        : Result.err(failed("The bytes received are not the stored file's."));
    },
    catch: (cause) => failed("The attachment could not be copied.", cause),
  }).then((outcome) => (Result.isOk(outcome) ? outcome.value : outcome));

/**
 * Moves a staged file to its place. The agent may work in the folder at the
 * same time, so `workspace-file.ts` makes the folders and does the move: no
 * link there, one swapped in meanwhile included, sends the file elsewhere.
 */
const publish = async ({
  relativePath,
  seams,
  staged,
  workspaceDir,
}: {
  relativePath: string;
  seams: PlaceFileSeams;
  staged: string;
  workspaceDir: string;
}): Promise<Result<void, AttachmentCopyFailed>> => {
  const folders = await createWorkspaceFolder(
    workspaceDir,
    path.posix.dirname(relativePath),
  );
  if (Result.isError(folders)) {
    return Result.err(
      failed(
        `An attachment's folder cannot be created: ${folders.error.reason}.`,
      ),
    );
  }
  await seams.afterFolders?.();
  const moved = await moveIntoWorkspace(staged, workspaceDir, relativePath);
  return moved.mapError(({ reason }) =>
    failed(`An attachment could not be put in its place: ${reason}.`),
  );
};

/** Points where a test may act between two steps. */
type PlaceFileSeams = {
  /** Between making the folders and moving the file into them. */
  afterFolders?: () => Promise<void>;
};

type PlaceFileOptions = {
  download: () => Promise<Response>;
  /** The stored file's size and digest; other bytes are not kept. */
  expected?: ExpectedBytes;
  /** Relative to `workspaceDir`. */
  path: string;
  signal: AbortSignal | undefined;
  /** Told of each piece as it reaches the disk. */
  onWritten?: (bytes: number) => void;
  seams?: PlaceFileSeams;
  /** Where the file arrives; beside `workspaceDir` without one. */
  stagingFolder?: string | undefined;
  workspaceDir: string;
};

const deviceOf = async (folder: string) => (await stat(folder)).dev;

type StagingFolderOptions = {
  /** The app's own folder of runs, which it clears of files left arriving. */
  runsFolder: string;
  workspaceDir: string;
  deviceOf?: (folder: string) => Promise<number>;
};

/**
 * Where files for a run's folder arrive: the app's own folder of runs. A
 * folder the member linked on another disk takes them beside it, as a file
 * is moved in whole only within one disk.
 */
export const stagingFolderOf = async ({
  deviceOf: device = deviceOf,
  runsFolder,
  workspaceDir,
}: StagingFolderOptions): Promise<string> => {
  const sameDisk = await Result.tryPromise(
    async () => (await device(runsFolder)) === (await device(workspaceDir)),
  );
  return Result.isOk(sameDisk) && sameDisk.value
    ? runsFolder
    : path.dirname(workspaceDir);
};

/** Downloads one file to its place: the whole file, or nothing at all. */
export const placeFile = async ({
  download,
  expected,
  onWritten,
  path: relativePath,
  seams = {},
  signal,
  stagingFolder,
  workspaceDir,
}: PlaceFileOptions): Promise<Result<void, AttachmentCopyFailed>> => {
  const staged = path.join(
    stagingFolder ?? path.dirname(workspaceDir),
    `${SIDECAR_STAGED_FILE_PREFIX}${crypto.randomUUID()}`,
  );
  const copied = await Result.gen(async function* () {
    yield* Result.await(
      stage({ download, expected, onWritten, signal, staged }),
    );
    if (signal?.aborted === true) {
      return Result.err(failed("The run was stopped during the copy."));
    }
    return await publish({ relativePath, seams, staged, workspaceDir });
  });
  if (Result.isOk(copied)) {
    return copied;
  }
  const removed = await Result.tryPromise({
    try: async () => {
      await rm(staged, { force: true });
    },
    catch: (cause) => failed("A failed copy was not removed.", cause),
  });
  return Result.isError(removed) ? removed : copied;
};

/** Whether a file is at `relativePath`; an error when something else is. */
export const holdsFile = (workspaceDir: string, relativePath: string) =>
  entryAt(path.join(workspaceDir, relativePath)).andThen((entry) => {
    if (entry === undefined) {
      return Result.ok(false);
    }
    return entry.isFile()
      ? Result.ok(true)
      : Result.err(failed("An attachment's place holds something else."));
  });

/**
 * Copies a run's attached files into its folder before the harness starts. A
 * chat's turns share the folder, so a file already there is left as it is: the
 * agent may have worked on it. Answers the paths it copied.
 */
export const copyAttachments = async (
  attachments: readonly DesktopRunnerAttachment[],
  workspaceDir: string,
  { fetch: fetcher, signal, stagingFolder }: CopyOptions = {},
): Promise<Result<string[], AttachmentCopyFailed>> =>
  await Result.gen(async function* () {
    const copiedPaths: string[] = [];
    const request =
      fetcher === undefined
        ? fetchWithTimeout
        : createFetchWithTimeout(fetcher);
    for (const attachment of attachments) {
      if (yield* holdsFile(workspaceDir, attachment.path)) {
        continue;
      }
      // await-in-loop: copied one at a time to bound memory and bandwidth.
      yield* Result.await(
        placeFile({
          download: async () =>
            await request(attachment.url, {
              redirect: "error",
              signal,
              timeout: { type: "headers", ms: HEADERS_TIMEOUT_MS },
            }),
          path: attachment.path,
          signal,
          stagingFolder,
          workspaceDir,
        }),
      );
      copiedPaths.push(attachment.path);
    }
    return Result.ok(copiedPaths);
  });
