import { panic } from "better-result";
import { expect, test } from "bun:test";

import { nextMacrotask } from "@stll/concurrency/event-loop";

import {
  createHistoryWriter,
  isHistoryEntry,
  isHistoryList,
  transcriptOf,
} from "../src/transcribe/transcribe-history";
import type {
  HistoryEntry,
  HistoryTranscript,
  Kept,
  PutRequest,
} from "../src/transcribe/transcribe-history";

const ID = "0198c5e2-7c1f-7a6e-9a3b-2f4d5e6f7a8b";

/** What `transcribe_history_put` answers, as `transcribe_history.rs`
 *  serializes it. */
type PutAnswer =
  { status: "kept"; kept: Kept } | { status: "off" } | { status: "gone" };

/** The transcript a request carries, without its id and revision. */
const transcriptOfRequest = ({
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
}: HistoryTranscript): HistoryTranscript => ({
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

const transcript = (edited: string | null): HistoryTranscript => ({
  fileName: "Porada o smlouvě 2026-11-14.m4a",
  format: "M4A",
  durationMs: 42 * 60_000,
  model: "Scribe v3",
  matter: { id: "m_7", name: "Smlouva o dílo" },
  paragraphs: [{ startMs: 0, text: "Dobrý den, k té smlouvě o dílo." }],
  cleaned: {
    markdown: "## Porada\n\nDobrý den, k té smlouvě o dílo.",
    instructions: ["Založit do spisu."],
    edited,
    parts: [
      {
        markdown: "## Porada\n\nDobrý den, k té smlouvě o dílo.",
        cleaned: true,
      },
    ],
  },
  savedToMatter: null,
  outcome: "done",
  failure: null,
});

/**
 * The history as `transcribe_history.rs` keeps it: an update must name the
 * revision the transcript is at, or it is refused, and a request that
 * already landed is answered again. Answers wait until the test lets them
 * go, so writes can overlap.
 */
const store = () => {
  let kept: {
    id: string;
    revision: number;
    transcript: HistoryTranscript;
  } | null = null;
  const refused: PutRequest[] = [];
  const requests: PutRequest[] = [];
  const held: (() => void)[] = [];
  let failNext = false;
  let loseNextAnswer = false;
  let keepsNothing = false;
  const sameText = (a: HistoryTranscript, b: HistoryTranscript) =>
    JSON.stringify(transcriptOfRequest(a)) ===
    JSON.stringify(transcriptOfRequest(b));
  const apply = (request: PutRequest): PutAnswer => {
    const landed = request.revision === null ? 0 : request.revision + 1;
    if (
      kept?.id === request.id &&
      kept.revision === landed &&
      sameText(kept.transcript, request)
    ) {
      return {
        status: "kept",
        kept: { id: kept.id, revision: kept.revision, expiresAt: 1 },
      };
    }
    // Deleted or expired since it was opened: an update never keeps it
    // again.
    if (request.revision !== null && kept === null) {
      return { status: "gone" };
    }
    if (
      request.revision === null
        ? kept !== null
        : kept?.id !== request.id || request.revision !== kept.revision
    ) {
      refused.push(request);
      throw new Error("this transcript changed since it was opened");
    }
    kept = { id: request.id, revision: landed, transcript: request };
    return {
      status: "kept",
      kept: { id: request.id, revision: landed, expiresAt: 1 },
    };
  };
  const put = async (request: PutRequest): Promise<PutAnswer> => {
    requests.push(request);
    await new Promise<void>((resolve) => {
      held.push(resolve);
    });
    if (failNext) {
      failNext = false;
      throw new Error("the disk is full");
    }
    if (keepsNothing) {
      return { status: "off" };
    }
    const answer = apply(request);
    if (loseNextAnswer) {
      // Written, then the index write failed: the window hears an error.
      loseNextAnswer = false;
      throw new Error("the disk is full");
    }
    return answer;
  };
  /** Lets every write on its way answer, and what they chain settle. */
  const answer = async () => {
    while (held.length > 0) {
      for (const release of held.splice(0)) {
        release();
      }
      await nextMacrotask();
    }
  };
  return {
    put,
    answer,
    requests,
    refused,
    kept: () => kept,
    failNext: () => {
      failNext = true;
    },
    loseNextAnswer: () => {
      loseNextAnswer = true;
    },
    keepNothing: () => {
      keepsNothing = true;
    },
    /** Deletes the transcript, as Delete or retention does. */
    forget: () => {
      kept = null;
    },
  };
};

test("a new transcript is kept once, then each change updates it in order", async () => {
  const history = store();
  const kepts: Kept[] = [];
  const writer = createHistoryWriter({
    kept: null,
    written: null,
    put: history.put,
    onKept: (kept) => {
      kepts.push(kept);
    },
  });
  writer.write(transcript(null));
  // Changes made while the first write is on its way wait; only the newest
  // is written.
  writer.write(transcript("A"));
  writer.write(transcript("AB"));
  writer.write(transcript("ABC"));
  expect(writer.getSnapshot().status).toBe("saving");
  await history.answer();
  expect(history.requests.map((request) => request.cleaned?.edited)).toEqual([
    null,
    "ABC",
  ]);
  expect(history.requests.map((request) => request.revision)).toEqual([
    null,
    0,
  ]);
  expect(history.refused).toEqual([]);
  expect(history.kept()?.transcript.cleaned?.edited).toBe("ABC");
  expect(kepts).toHaveLength(1);
  // Every write names the one id the writer minted for the transcript.
  const minted = kepts[0]?.id ?? panic("the transcript was never kept");
  expect(new Set(history.requests.map((request) => request.id))).toEqual(
    new Set([minted]),
  );
  expect(writer.getSnapshot()).toEqual({
    status: "saved",
    kept: { id: minted, revision: 1, expiresAt: 1 },
    notKept: null,
  });
  expect(await writer.flush()).toBe(true);
});

test("a write that landed but whose answer was lost is answered on Try again, then writing goes on", async () => {
  const history = store();
  const writer = createHistoryWriter({
    kept: null,
    written: null,
    put: history.put,
  });
  // The first keep and a later edit each land, but the window hears an
  // error: sending them again must neither keep a second transcript nor
  // be refused as out of date.
  history.loseNextAnswer();
  writer.write(transcript(null));
  await history.answer();
  expect(writer.getSnapshot().status).toBe("failed");
  writer.retry();
  await history.answer();
  expect(writer.getSnapshot().status).toBe("saved");

  history.loseNextAnswer();
  writer.write(transcript("A"));
  await history.answer();
  expect(writer.getSnapshot().status).toBe("failed");
  writer.retry();
  await history.answer();
  writer.write(transcript("AB"));
  await history.answer();
  expect(await writer.flush()).toBe(true);
  expect(history.refused).toEqual([]);
  expect(history.kept()?.revision).toBe(2);
  expect(history.kept()?.transcript.cleaned?.edited).toBe("AB");
});

test("a change made while a write whose answer is lost is on its way goes after that write, on the revision it reached", async () => {
  const history = store();
  const writer = createHistoryWriter({
    kept: null,
    written: null,
    put: history.put,
  });
  writer.write(transcript(null));
  await history.answer();
  // A lands, but its answer is lost; AB is made while A is on its way.
  history.loseNextAnswer();
  writer.write(transcript("A"));
  writer.write(transcript("AB"));
  await history.answer();
  expect(writer.getSnapshot().status).toBe("failed");
  writer.retry();
  await history.answer();
  expect(await writer.flush()).toBe(true);
  // A is sent again as it was and answered as landed; AB follows on the
  // revision A reached, so nothing is refused.
  expect(history.requests.map((request) => request.cleaned?.edited)).toEqual([
    null,
    "A",
    "A",
    "AB",
  ]);
  expect(history.refused).toEqual([]);
  expect(history.kept()?.revision).toBe(2);
  expect(history.kept()?.transcript.cleaned?.edited).toBe("AB");
});

test("a change to a transcript no longer kept is never kept again, and stays unkept until let go", async () => {
  const history = store();
  const writer = createHistoryWriter({
    kept: null,
    written: null,
    put: history.put,
  });
  writer.write(transcript(null));
  await history.answer();
  history.forget();
  writer.write(transcript("A"));
  const flushed = writer.flush();
  await history.answer();
  // Not reported as kept: the window says so and offers no Try again.
  expect(await flushed).toBe(false);
  expect(writer.getSnapshot()).toMatchObject({
    status: "failed",
    notKept: "gone",
  });
  const sent = history.requests.length;
  writer.retry();
  writer.write(transcript("AB"));
  expect(history.requests).toHaveLength(sent);
  expect(history.kept()).toBeNull();
  writer.discard();
  expect(await writer.flush()).toBe(true);
  expect(writer.getSnapshot().notKept).toBe("gone");
});

test("however writes and answers interleave, the history takes every write and ends on the newest", async () => {
  const history = store();
  const writer = createHistoryWriter({
    kept: null,
    written: null,
    put: history.put,
  });
  const edits = Array.from({ length: 40 }, (_, at) => `edit ${at}`);
  for (const [at, edit] of edits.entries()) {
    writer.write(transcript(edit));
    // Answer after some changes only, so writes overlap changes unevenly.
    if (at % 3 === 0 || at % 7 === 0) {
      await history.answer();
    }
  }
  await history.answer();
  expect(await writer.flush()).toBe(true);
  expect(history.refused).toEqual([]);
  expect(history.kept()?.transcript.cleaned?.edited).toBe(edits.at(-1));
  // One write at a time: each update names the revision the one before
  // it returned.
  const revisions = history.requests
    .slice(1)
    .map((request) => request.revision);
  expect(revisions).toEqual(revisions.map((_, at) => at));
});

test("a failed write keeps its change until it is written again", async () => {
  const history = store();
  const writer = createHistoryWriter({
    kept: null,
    written: null,
    put: history.put,
  });
  writer.write(transcript(null));
  await history.answer();
  history.failNext();
  writer.write(transcript("Splatnost do 30 dnů."));
  const flushed = writer.flush();
  await history.answer();
  expect(await flushed).toBe(false);
  expect(writer.getSnapshot().status).toBe("failed");
  expect(history.kept()?.transcript.cleaned?.edited).toBeNull();

  writer.retry();
  await history.answer();
  expect(await writer.flush()).toBe(true);
  expect(history.kept()?.transcript.cleaned?.edited).toBe(
    "Splatnost do 30 dnů.",
  );
});

test("a listener that throws as a write starts fails that write and keeps its change", async () => {
  const sent: PutRequest[] = [];
  const writer = createHistoryWriter({
    kept: null,
    written: null,
    put: async (request) => {
      sent.push(request);
      return await Promise.resolve({ status: "gone" });
    },
  });
  let throwing = true;
  writer.subscribe(() => {
    if (throwing) {
      throwing = false;
      panic("The window failed to render");
    }
  });
  writer.write(transcript("A"));
  await nextMacrotask();
  expect(sent).toEqual([]);
  expect(writer.getSnapshot().status).toBe("failed");
  writer.retry();
  await nextMacrotask();
  expect(sent.map(transcriptOfRequest)).toEqual([transcript("A")]);
});

test("a change after a failed write tries again with the newest change", async () => {
  const history = store();
  const writer = createHistoryWriter({
    kept: null,
    written: null,
    put: history.put,
  });
  writer.write(transcript(null));
  await history.answer();
  history.failNext();
  writer.write(transcript("A"));
  await history.answer();
  expect(writer.getSnapshot().status).toBe("failed");
  writer.write(transcript("AB"));
  await history.answer();
  expect(writer.getSnapshot().status).toBe("saved");
  expect(history.kept()?.transcript.cleaned?.edited).toBe("AB");
});

test("a discarded change is never written, and the writer carries on", async () => {
  const history = store();
  const writer = createHistoryWriter({
    kept: null,
    written: null,
    put: history.put,
  });
  writer.write(transcript(null));
  await history.answer();
  history.failNext();
  writer.write(transcript("A"));
  await history.answer();
  writer.discard();
  expect(await writer.flush()).toBe(true);
  expect(history.kept()?.transcript.cleaned?.edited).toBeNull();
  // Writing the kept text again is no change.
  const before = history.requests.length;
  writer.write(transcript(null));
  expect(history.requests).toHaveLength(before);
});

test("opening a kept transcript writes nothing until it changes", async () => {
  const history = store();
  const entry: HistoryEntry = {
    ...transcript("A"),
    id: ID,
    createdAt: 1,
    revision: 4,
    expiresAt: 2,
  };
  const writer = createHistoryWriter({
    kept: { id: ID, revision: 4, expiresAt: 2 },
    written: transcriptOf(entry),
    put: history.put,
  });
  writer.write(transcriptOf(entry));
  expect(history.requests).toEqual([]);
  writer.write({ ...transcriptOf(entry), cleaned: transcript("AB").cleaned });
  expect(history.requests).toHaveLength(1);
  expect(history.requests[0]?.id).toBe(ID);
  expect(history.requests[0]?.revision).toBe(4);
});

test("an account that keeps no history gets no more writes", async () => {
  const history = store();
  history.keepNothing();
  const writer = createHistoryWriter({
    kept: null,
    written: null,
    put: history.put,
  });
  writer.write(transcript(null));
  await history.answer();
  expect(writer.getSnapshot().notKept).toBe("off");
  writer.write(transcript("A"));
  expect(history.requests).toHaveLength(1);
  expect(await writer.flush()).toBe(true);
});

test("the window reads back the entry and list native code sends", () => {
  // The shapes `transcribe_history.rs` serializes: absent values as null.
  const entry = {
    id: ID,
    createdAt: 1_800_000_000_000,
    revision: 2,
    fileName: "Porada o smlouvě 2026-11-14.m4a",
    format: "M4A",
    durationMs: null,
    model: "thisComputer",
    matter: null,
    paragraphs: [{ startMs: 0, text: "Dobrý den." }],
    cleaned: {
      markdown: "Dobrý den.",
      instructions: [],
      edited: null,
      parts: [{ markdown: "Dobrý den.", cleaned: false }],
    },
    savedToMatter: null,
    outcome: "failed",
    failure: "tooLong",
    expiresAt: 1_802_592_000_000,
  };
  expect(isHistoryEntry(entry)).toBe(true);
  expect(isHistoryEntry({ ...entry, failure: null })).toBe(false);
  expect(isHistoryEntry({ ...entry, revision: -1 })).toBe(false);
  expect(
    isHistoryEntry({ ...entry, cleaned: { ...entry.cleaned, parts: ["x"] } }),
  ).toBe(false);
  expect(
    isHistoryList([
      {
        id: ID,
        createdAt: 1_800_000_000_000,
        fileName: "Porada o smlouvě 2026-11-14.m4a",
        durationMs: 61_000,
        cleaned: true,
        savedToMatter: { matterName: "Smlouva o dílo" },
        expiresAt: 1_802_592_000_000,
      },
    ]),
  ).toBe(true);
});
