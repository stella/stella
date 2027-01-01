import { Result, TaggedError } from "better-result";
import { Directory, File, Paths } from "expo-file-system";
import * as v from "valibot";

import type { BeforeSessionEnd } from "@/connection/session-end";
import { keptDictationFolder } from "@/native/dictation-device";
import { keptDictationSchema } from "@/state/dictation-kept";
import type { KeptDictation } from "@/state/dictation-kept";
import type { KeptListing } from "@/state/kept-dictations";

/** The phone could not write, read or remove a kept dictation's files. */
class KeptDictationFileError extends TaggedError("KeptDictationFileError")<{
  message: string;
  cause?: unknown;
}> {}

/** Each kept dictation is a folder: its recordings and this description. */
const DESCRIPTION = "dictation.json";
/** A description being written, until it replaces the last one whole. */
const NEXT_DESCRIPTION = "dictation.next.json";
/** In a folder that could not be read as its account signed out: that account. */
const FORGET = "forget.json";

type Account = { readonly serverUrl: string; readonly userId: string };
const accountSchema = v.object({ serverUrl: v.string(), userId: v.string() });

/**
 * Where kept dictations wait: on iOS a folder of the app's own, left out of
 * backups and readable once the phone has been unlocked after it started,
 * so a retry while locked can read it; elsewhere the app's documents.
 */
const keptRoot = (): Directory => {
  const native = keptDictationFolder();
  const root =
    native === null
      ? new Directory(Paths.document, "dictation-kept")
      : new Directory(native);
  root.create({ idempotent: true, intermediates: true });
  return root;
};

const folderOf = (id: string): Directory => new Directory(keptRoot(), id);

const failure =
  (message: string) =>
  (cause: unknown): KeptDictationFileError =>
    new KeptDictationFileError({ message, cause });

/**
 * Every kept dictation this build can read. One whose description it
 * cannot read (written by a newer build, or unreadable) stays on the phone
 * until its account signs out, and does not keep the others from being read;
 * `unread` counts those, as signing out deletes them too.
 * One a sign-out could not read then is settled first. A description
 * whose replacement was cut short reads from the one being written.
 */
export const listKeptDictations = async (): Promise<
  Result<KeptListing, KeptDictationFileError>
> =>
  await Result.tryPromise({
    try: async () => {
      const read = await Promise.all(
        keptRoot()
          .list()
          .map(async (entry) => {
            if (!(entry instanceof Directory) || (await leftToForget(entry))) {
              return null;
            }
            const description = descriptionIn(entry);
            if (description === null) {
              return "unread";
            }
            const text = await Result.tryPromise(
              async () => await description.text(),
            );
            const parsed = v.safeParse(
              v.pipe(v.string(), v.parseJson(), keptDictationSchema),
              text.unwrapOr(""),
            );
            return parsed.success ? parsed.output : "unread";
          }),
      );
      return {
        kept: read.filter((entry) => entry !== null && entry !== "unread"),
        unread: read.filter((entry) => entry === "unread").length,
      };
    },
    catch: failure("The kept dictations could not be listed"),
  });

/** The folder's description: the last one written whole, else one cut short. */
const descriptionIn = (folder: Directory): File | null => {
  for (const name of [DESCRIPTION, NEXT_DESCRIPTION]) {
    const file = new File(folder, name);
    if (file.exists) {
      return file;
    }
  }
  return null;
};

/**
 * Writes a description beside the last one, then puts it in its place, so
 * an interrupted write never leaves a folder without one.
 */
const writeDescription = (folder: Directory, kept: KeptDictation) => {
  const next = new File(folder, NEXT_DESCRIPTION);
  next.writeSync(JSON.stringify(kept));
  next.moveSync(new File(folder, DESCRIPTION), { overwrite: true });
};

/**
 * Keeps a dictation: copies each of its recordings (`file` is its name in
 * the dictation's folder, `uri` where the recorder left it) into the folder
 * and writes its description, then deletes the originals. Whether it was
 * kept; when not, the half-made folder goes and the recordings are where
 * they were.
 */
export const keepDictation = (
  kept: KeptDictation,
  recordings: readonly { readonly file: string; readonly uri: string }[],
): boolean => {
  const written = Result.try({
    try: () => {
      const folder = folderOf(kept.id);
      folder.create({ idempotent: true });
      for (const { file, uri } of recordings) {
        new File(uri).copySync(new File(folder, file));
      }
      writeDescription(folder, kept);
    },
    catch: failure(`The dictation ${kept.id} could not be kept`),
  }).isOk();
  if (!written) {
    forgetKeptDictation(kept.id);
    return false;
  }
  for (const { uri } of recordings) {
    deleteFile(uri);
  }
  return true;
};

/** Deletes a recording the recorder left, now that it is kept. Whether it is gone. */
const deleteFile = (uri: string): boolean =>
  Result.try(() => {
    const file = new File(uri);
    if (file.exists) {
      file.delete();
    }
  }).isOk();

/** Writes a kept dictation's description again, as a retry moved it on. Whether it was written. */
export const updateKeptDictation = (kept: KeptDictation): boolean =>
  Result.try({
    try: () => {
      writeDescription(folderOf(kept.id), kept);
    },
    catch: failure(`The dictation ${kept.id} could not be updated`),
  }).isOk();

/** Where one of a kept dictation's recordings is, for its upload. */
export const keptRecordingUri = (id: string, file: string): string =>
  new File(folderOf(id), file).uri;

/** Deletes one recording once its text is kept instead. Whether it is gone. */
export const removeKeptRecording = (id: string, file: string): boolean =>
  Result.try({
    try: () => {
      const recording = new File(folderOf(id), file);
      if (recording.exists) {
        recording.delete();
      }
    },
    catch: failure(`A recording of the dictation ${id} could not be removed`),
  }).isOk();

/** Deletes whatever recordings a dictation has left, all but its description. Whether they are gone. */
export const removeKeptRecordings = (id: string): boolean =>
  Result.try({
    try: () => {
      for (const entry of folderOf(id).list()) {
        if (entry.name !== DESCRIPTION && entry.name !== NEXT_DESCRIPTION) {
          entry.delete();
        }
      }
    },
    catch: failure(
      `The recordings of the dictation ${id} could not be removed`,
    ),
  }).isOk();

/** Deletes a kept dictation, its recordings and text with it. Whether it is gone. */
export const forgetKeptDictation = (id: string): boolean =>
  Result.try({
    try: () => {
      const folder = folderOf(id);
      if (folder.exists) {
        folder.delete();
      }
    },
    catch: failure(`The dictation ${id} could not be removed`),
  }).isOk();

/**
 * Whose dictation a folder holds. `none`: read, and no description names an
 * account. `unknown`: the phone could not read it now, which says nothing.
 */
const accountOf = async (
  folder: Directory,
): Promise<Account | "none" | "unknown"> => {
  const read = await Result.tryPromise(async () => {
    const names = new Set(folder.list().map(({ name }) => name));
    const texts: string[] = [];
    for (const name of [DESCRIPTION, NEXT_DESCRIPTION]) {
      if (names.has(name)) {
        texts.push(await new File(folder, name).text());
      }
    }
    return texts;
  });
  if (read.isErr()) {
    return "unknown";
  }
  for (const text of read.value) {
    const account = v.safeParse(
      v.pipe(v.string(), v.parseJson(), accountSchema),
      text,
    );
    if (account.success) {
      return account.output;
    }
  }
  return "none";
};

/**
 * Deletes a folder for the account that signed out, unless it holds another
 * account's dictation. One the phone cannot read now is left with a note of
 * the account, for `leftToForget`. Whether the folder may stay.
 */
const forgetFor = async (
  folder: Directory,
  account: Account,
): Promise<"stays" | "goes"> => {
  const holder = await accountOf(folder);
  if (holder === "unknown") {
    Result.try(() => {
      new File(folder, FORGET).writeSync(
        JSON.stringify({
          serverUrl: account.serverUrl,
          userId: account.userId,
        }),
      );
    }).unwrapOr(undefined);
    return "goes";
  }
  if (holder !== "none" && !isAccount(holder, account)) {
    return "stays";
  }
  Result.try(() => {
    folder.delete();
  }).unwrapOr(undefined);
  return "goes";
};

const isAccount = (a: Account, b: Account): boolean =>
  a.serverUrl === b.serverUrl && a.userId === b.userId;

/**
 * Settles a folder an earlier sign-out could not read, before anything of it
 * shows. Whether it is not to be shown.
 */
const leftToForget = async (folder: Directory): Promise<boolean> => {
  const note = new File(folder, FORGET);
  if (!note.exists) {
    return false;
  }
  const text = await Result.tryPromise(async () => await note.text());
  const account = v.safeParse(
    v.pipe(v.string(), v.parseJson(), accountSchema),
    text.unwrapOr(""),
  );
  if (!account.success) {
    return true;
  }
  if ((await forgetFor(folder, account.output)) === "goes") {
    return true;
  }
  Result.try(() => {
    note.delete();
  }).unwrapOr(undefined);
  return false;
};

/**
 * Deletes the ending account's kept dictations from the phone, recordings
 * and recovered texts alike, and those that name no account: the phone keeps
 * one sign-in, so nobody is left to read them. Another account's stay.
 */
export const forgetKeptDictations: BeforeSessionEnd = async (
  _reason,
  session,
) => {
  const folders = Result.try(() =>
    keptRoot()
      .list()
      .filter((entry) => entry instanceof Directory),
  ).unwrapOr([]);
  await Promise.all(
    folders.map(async (folder) => await forgetFor(folder, session)),
  );
};
