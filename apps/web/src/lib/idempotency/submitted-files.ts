import { panic, Result } from "better-result";

import { sha256Hex } from "@stll/sha256/browser";

import { createUuid } from "@/lib/uuid";

// A File never changes, so each one is read once, however often it is sent.
const tokens = new WeakMap<Blob, string>();
const reads = new WeakMap<Blob, Promise<void>>();

const readFile = async (file: Blob) => {
  const hash = await Result.tryPromise(async () => await sha256Hex(file));
  // The send reports a file that cannot be read; its token matches no other.
  tokens.set(
    file,
    hash.isOk()
      ? JSON.stringify([
          file instanceof File ? file.name : null,
          file.type,
          file.size,
          hash.value,
        ])
      : createUuid(),
  );
};

const readOnce = async (file: Blob) => {
  const started = reads.get(file) ?? readFile(file);
  reads.set(file, started);
  await started;
};

// One after another, so that only one chunk of one file is held at a time.
const readInTurn = async (files: readonly Blob[]) => {
  for (const file of files) {
    await readOnce(file);
  }
};

const unreadFiles = (value: unknown): Blob[] => {
  if (value instanceof Blob) {
    return tokens.has(value) ? [] : [value];
  }
  return value !== null && typeof value === "object"
    ? Object.values(value).flatMap(unreadFiles)
    : [];
};

/**
 * Reads the files of a submission before it gets its key: a file picked again
 * is a new File, and only its content tells that it is the same one. Answers
 * `undefined` when there is nothing left to read.
 */
export const readSubmittedFiles = (
  body: unknown,
): Promise<void> | undefined => {
  const unread = unreadFiles(body);
  return unread.length === 0 ? undefined : readInTurn(unread);
};

/** Equal for files of the same name, type and content. */
export const submittedFileToken = (file: Blob): string =>
  tokens.get(file) ?? panic("A file is read before its submission gets a key");
