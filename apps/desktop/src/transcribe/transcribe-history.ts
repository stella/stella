/**
 * The transcripts the Transcribe window keeps on this computer
 * (`src-tauri/src/transcribe_history.rs`): what the list and an opened
 * transcript read back, and the writer that keeps a transcript's changes.
 */
import { Result } from "better-result";

import { isTranscribeFailure } from "./transcribe-logic";
import type { Paragraph, TranscribeFailure } from "./transcribe-logic";

type HistoryOutcome = "done" | "stopped" | "failed";

/** One part of the cleaned-up text, as cleanup ran it. */
type HistoryCleanedPart = {
  markdown: string;
  /** `false` for a part cleanup could not clean: its transcript text. */
  cleaned: boolean;
};

/** The AI text, the dictation's instructions, and the speaker's edits. */
type HistoryCleaned = {
  markdown: string;
  instructions: readonly string[];
  /** The text as the speaker edited it; `null` while unedited. */
  edited: string | null;
  /** The text part by part, read apart when the transcript is opened
   *  again, so a list in one part never continues another's numbering. */
  parts: readonly HistoryCleanedPart[];
};

type HistorySavedToMatter = {
  matterId: string;
  matterName: string;
  folderName: string;
};

/** The model name kept for a recording transcribed on this computer. */
export const THIS_COMPUTER_MODEL = "thisComputer";

/** A transcript as the window hands it to the history. */
export type HistoryTranscript = {
  fileName: string;
  format: string;
  durationMs: number | null;
  /** The stella AI model's display name, or `THIS_COMPUTER_MODEL`. */
  model: string;
  matter: { id: string; name: string } | null;
  paragraphs: readonly Paragraph[];
  cleaned: HistoryCleaned | null;
  savedToMatter: HistorySavedToMatter | null;
  outcome: HistoryOutcome;
  /** Why it failed; only with a failed outcome. */
  failure: TranscribeFailure | null;
};

/** A kept transcript as `transcribe_history_get` returns it. */
export type HistoryEntry = HistoryTranscript & {
  id: string;
  createdAt: number;
  /** An update names it; the history refuses one made on an older one. */
  revision: number;
  expiresAt: number;
};

/** A row of the list: never the text. */
export type HistoryListItem = {
  id: string;
  createdAt: number;
  fileName: string;
  durationMs: number | null;
  cleaned: boolean;
  savedToMatter: { matterName: string } | null;
  expiresAt: number;
};

/** Where a transcript is kept, and the revision it is at. */
export type Kept = { id: string; revision: number; expiresAt: number };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

const isMillis = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isCountOrNull = (value: unknown): value is number | null =>
  value === null || isCount(value);

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const isOutcome = (value: unknown): value is HistoryOutcome =>
  value === "done" || value === "stopped" || value === "failed";

const isParagraph = (value: unknown): value is Paragraph =>
  isRecord(value) &&
  isCount(value["startMs"]) &&
  typeof value["text"] === "string";

const isCleanedPart = (value: unknown): value is HistoryCleanedPart =>
  isRecord(value) &&
  typeof value["markdown"] === "string" &&
  typeof value["cleaned"] === "boolean";

const isCleaned = (value: unknown): value is HistoryCleaned =>
  isRecord(value) &&
  typeof value["markdown"] === "string" &&
  isStrings(value["instructions"]) &&
  (value["edited"] === null || typeof value["edited"] === "string") &&
  Array.isArray(value["parts"]) &&
  value["parts"].every(isCleanedPart);

const isSavedToMatter = (value: unknown): value is HistorySavedToMatter =>
  isRecord(value) &&
  typeof value["matterId"] === "string" &&
  typeof value["matterName"] === "string" &&
  typeof value["folderName"] === "string";

const isMatter = (value: unknown): value is { id: string; name: string } =>
  isRecord(value) &&
  typeof value["id"] === "string" &&
  typeof value["name"] === "string";

const isHistoryListItem = (value: unknown): value is HistoryListItem =>
  isRecord(value) &&
  typeof value["id"] === "string" &&
  isMillis(value["createdAt"]) &&
  typeof value["fileName"] === "string" &&
  isCountOrNull(value["durationMs"]) &&
  typeof value["cleaned"] === "boolean" &&
  (value["savedToMatter"] === null ||
    (isRecord(value["savedToMatter"]) &&
      typeof value["savedToMatter"]["matterName"] === "string")) &&
  isMillis(value["expiresAt"]);

export const isHistoryList = (value: unknown): value is HistoryListItem[] =>
  Array.isArray(value) && value.every(isHistoryListItem);

export const isHistoryEntry = (value: unknown): value is HistoryEntry =>
  isRecord(value) &&
  typeof value["id"] === "string" &&
  isMillis(value["createdAt"]) &&
  isCount(value["revision"]) &&
  isMillis(value["expiresAt"]) &&
  typeof value["fileName"] === "string" &&
  typeof value["format"] === "string" &&
  isCountOrNull(value["durationMs"]) &&
  typeof value["model"] === "string" &&
  (value["matter"] === null || isMatter(value["matter"])) &&
  Array.isArray(value["paragraphs"]) &&
  value["paragraphs"].every(isParagraph) &&
  (value["cleaned"] === null || isCleaned(value["cleaned"])) &&
  (value["savedToMatter"] === null ||
    isSavedToMatter(value["savedToMatter"])) &&
  isOutcome(value["outcome"]) &&
  (value["outcome"] === "failed"
    ? isTranscribeFailure(value["failure"])
    : value["failure"] === null);

const isKept = (value: unknown): value is Kept =>
  isRecord(value) &&
  typeof value["id"] === "string" &&
  isCount(value["revision"]) &&
  isMillis(value["expiresAt"]);

/** Why the history keeps no more of a transcript: the account keeps no
 *  history, or this transcript is no longer kept (deleted or expired). */
type NotKept = "off" | "gone";

/** What `transcribe_history_put` answers. */
type PutAnswer = { status: "kept"; kept: Kept } | { status: NotKept };

const isPutAnswer = (value: unknown): value is PutAnswer =>
  isRecord(value) &&
  ((value["status"] === "kept" && isKept(value["kept"])) ||
    value["status"] === "off" ||
    value["status"] === "gone");

/** What `transcribe_history_put` takes: the transcript under the id the
 *  window minted for it, with the revision the update was made on, or none
 *  for a new one. A request sent again after it landed is answered again. */
export type PutRequest = HistoryTranscript & {
  id: string;
  revision: number | null;
};

/** The transcript as kept, without its id. */
export const transcriptOf = ({
  fileName,
  format,
  durationMs,
  model,
  matter,
  paragraphs,
  cleaned,
  savedToMatter,
  outcome,
  failure,
}: HistoryEntry): HistoryTranscript => ({
  fileName,
  format,
  durationMs,
  model,
  matter,
  paragraphs,
  cleaned,
  savedToMatter,
  outcome,
  failure,
});

/** What a change can touch once a transcript is kept: its text is set by
 *  then, so the paragraphs count by number. */
const signatureOf = (transcript: HistoryTranscript): string =>
  JSON.stringify([
    transcript.paragraphs.length,
    transcript.cleaned,
    transcript.savedToMatter,
    transcript.matter,
    transcript.outcome,
    transcript.failure,
  ]);

export type HistoryWriterState = {
  /** `saving` while a write is on its way; `failed` while the newest change
   *  waits for Try again. */
  status: "saved" | "saving" | "failed";
  kept: Kept | null;
  /** Set once nothing more is written, and why; the change stays on
   *  screen for the speaker to copy. */
  notKept: NotKept | null;
};

export type HistoryWriter = {
  subscribe: (onChange: () => void) => () => void;
  getSnapshot: () => HistoryWriterState;
  /** Keeps `transcript` as the newest change: written once the write on
   *  its way lands, replacing any change still waiting; after a failed
   *  write it tries again. */
  write: (transcript: HistoryTranscript) => void;
  /** Writes again the change a failed write left waiting. */
  retry: () => void;
  /** Settles once nothing waits: `true` when every change is written,
   *  `false` when one failed and still waits. */
  flush: () => Promise<boolean>;
  /** Forgets a change that failed to write. */
  discard: () => void;
};

/**
 * Keeps one transcript's changes in the history, one write at a time and in
 * order: a change made while a write is on its way waits, and only the
 * newest waiting change is written. Each update names the revision the
 * last write returned, so the history never takes a write out of order. A
 * failed write keeps its change until Try again or a discard; nothing is
 * dropped on the way.
 */
export const createHistoryWriter = ({
  kept,
  written,
  put,
  onKept,
}: {
  /** The transcript as already kept; `null` keeps a new one. */
  kept: Kept | null;
  /** What `kept` holds, so writing it again is no change. */
  written: HistoryTranscript | null;
  put: (request: PutRequest) => Promise<unknown>;
  /** Hears the id of a transcript kept for the first time. */
  onKept?: (kept: Kept) => void;
}): HistoryWriter => {
  // Minted once, so a new transcript sent again is kept once.
  const id = kept?.id ?? crypto.randomUUID();
  let state: HistoryWriterState = { status: "saved", kept, notKept: null };
  // A write that failed may still have landed (its answer lost). It is sent
  // again exactly as it was, on the same revision, before any newer change:
  // the history answers it as landed or takes it now, and the newer change
  // then follows on the revision it reached.
  let unresolved: HistoryTranscript | null = null;
  let waiting: HistoryTranscript | null = null;
  let writing = false;
  let writtenSignature = written === null ? null : signatureOf(written);
  let newestSignature = writtenSignature;
  const listeners = new Set<() => void>();
  const settled = new Set<(saved: boolean) => void>();

  const set = (next: Partial<HistoryWriterState>) => {
    state = { ...state, ...next };
    for (const listener of listeners) {
      listener();
    }
  };

  const pending = () => unresolved !== null || waiting !== null;

  const settle = () => {
    if (writing || (pending() && state.status !== "failed")) {
      return;
    }
    const saved = !pending();
    for (const resolve of settled) {
      resolve(saved);
    }
    settled.clear();
  };

  const send = async (): Promise<void> => {
    const transcript = unresolved ?? waiting;
    if (writing || transcript === null || state.notKept !== null) {
      return;
    }
    if (unresolved === null) {
      waiting = null;
    }
    unresolved = null;
    writing = true;
    const { kept: current } = state;
    const request: PutRequest = {
      ...transcript,
      id,
      revision: current?.revision ?? null,
    };
    // A listener that throws fails the write, which keeps the change.
    const result = await Result.tryPromise(async () => {
      set({ status: "saving" });
      return await put(request);
    });
    writing = false;
    const answer =
      Result.isOk(result) && isPutAnswer(result.value) ? result.value : null;
    if (answer?.status === "off") {
      waiting = null;
      set({ status: "saved", notKept: "off" });
      settle();
      return;
    }
    if (answer?.status === "gone") {
      // Nothing can keep the change now; it stays unkept, on screen, until
      // the speaker copies it or lets it go.
      unresolved = waiting ?? transcript;
      waiting = null;
      set({ status: "failed", notKept: "gone" });
      settle();
      return;
    }
    if (answer?.status === "kept") {
      writtenSignature = signatureOf(transcript);
      set({ status: "saved", kept: answer.kept });
      if (current === null) {
        onKept?.(answer.kept);
      }
      // A change made while this one was on its way goes next; with none,
      // whoever waits for the writes hears they are kept.
      void send();
      settle();
      return;
    }
    // Kept exactly as sent until the history answers it; a newer change
    // waits behind it.
    unresolved = transcript;
    set({ status: "failed" });
    settle();
  };

  return {
    subscribe: (onChange) => {
      listeners.add(onChange);
      return () => {
        listeners.delete(onChange);
      };
    },
    getSnapshot: () => state,
    write: (transcript) => {
      const signature = signatureOf(transcript);
      if (state.notKept !== null || signature === newestSignature) {
        return;
      }
      newestSignature = signature;
      waiting = transcript;
      // A new change tries again after a failed write.
      if (state.status === "failed") {
        set({ status: "saved" });
      }
      void send();
    },
    retry: () => {
      if (state.status !== "failed" || state.notKept !== null) {
        return;
      }
      set({ status: "saved" });
      void send();
    },
    flush: async () => {
      const done = new Promise<boolean>((resolve) => {
        settled.add(resolve);
      });
      settle();
      return done;
    },
    discard: () => {
      if (writing) {
        return;
      }
      waiting = null;
      unresolved = null;
      newestSignature = writtenSignature;
      set({ status: "saved" });
      settle();
    },
  };
};

/** Every writer the window holds: before the window shows another
 *  transcript, each one's changes are written. */
export type HistoryWriters = Map<string, HistoryWriter>;

/** Forgets the writers `drop` picks. */
export const forgetWriters = (
  writers: HistoryWriters,
  drop: (key: string, state: HistoryWriterState) => boolean,
) => {
  for (const [key, writer] of writers) {
    if (drop(key, writer.getSnapshot())) {
      writers.delete(key);
    }
  }
};

/** Settles once every writer is done: `true` when all changes are kept. */
export const flushAll = async (writers: HistoryWriters): Promise<boolean> =>
  (
    await Promise.all(
      [...writers.values()].map(async (writer) => writer.flush()),
    )
  ).every(Boolean);
