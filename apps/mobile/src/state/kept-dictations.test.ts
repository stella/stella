import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { TokenError } from "@/connection/errors";
import { ApiRequestError } from "@/state/api-request";
import { createChatDrafts } from "@/state/chat-drafts";
import type { Dictated } from "@/state/dictation";

import { keptDictationSchema, SILENT_NOTICE_MS } from "./dictation-kept";
import type {
  DictationField,
  KeptAccount,
  KeptDictation,
} from "./dictation-kept";
import { createKeptDictations, keptForField } from "./kept-dictations";
import type { FinishedPiece, KeptFiles, RetryOutcome } from "./kept-dictations";

const ACCOUNT = {
  serverUrl: "https://stella.example.com",
  userId: "user-1",
  signInId: "sign-in-1",
  organizationId: "org-a",
};

/** What the recordings are tried with. */
const MODEL = { modelId: null, modelClass: null };

const SETUP = {
  field: "chat",
  matterId: null,
  modelId: null,
  modelClass: null,
  locale: "en",
  cleanup: false,
  style: "polished",
  translateTo: null,
} as const;

/** The phone's files, in memory: each dictation's description and its recordings. */
const memoryFiles = (initial: readonly KeptDictation[] = []) => {
  const described = new Map(initial.map((kept) => [kept.id, kept]));
  const recordings = new Map<string, Set<string>>();
  const writes = { fail: false, silent: false, unlisted: false, unread: 0 };
  const files: KeptFiles = {
    list: async () =>
      await (writes.silent
        ? Promise.withResolvers<never>().promise
        : Promise.resolve(
            writes.unlisted
              ? Result.err("busy")
              : Result.ok({
                  kept: [...described.values()],
                  unread: writes.unread,
                }),
          )),
    keep: (kept, moved) => {
      described.set(kept.id, kept);
      recordings.set(kept.id, new Set(moved.map(({ file }) => file)));
      return true;
    },
    update: (kept) => {
      if (writes.fail) {
        return false;
      }
      described.set(kept.id, kept);
      return true;
    },
    removeRecording: (id, file) => recordings.get(id)?.delete(file) ?? false,
    removeRecordings: (id) => {
      recordings.get(id)?.clear();
      return true;
    },
    forget: (id) => {
      recordings.delete(id);
      return described.delete(id);
    },
  };
  return { described, recordings, files, writes };
};

/** A clock and timers the test moves by hand. */
const manualTime = () => {
  let now = 1_000_000;
  const timers = new Set<{ at: number; run: () => void }>();
  return {
    now: () => now,
    later: (run: () => void, ms: number) => {
      const timer = { at: now + ms, run };
      timers.add(timer);
      return () => {
        timers.delete(timer);
      };
    },
    /** Moves the clock on and runs what came due. */
    advance: (ms: number) => {
      now += ms;
      for (const timer of [...timers]) {
        if (timer.at <= now) {
          timers.delete(timer);
          timer.run();
        }
      }
    },
    pending: () => timers.size,
  };
};

const setUp = ({
  account = ACCOUNT,
  initial = [],
  outcomes,
}: {
  account?: KeptAccount;
  initial?: readonly KeptDictation[];
  outcomes: RetryOutcome[];
}) => {
  const disk = memoryFiles(initial);
  const time = manualTime();
  const retried: string[] = [];
  let ids = 0;
  const store = createKeptDictations({
    account: () => account,
    files: disk.files,
    retry: async (kept) => {
      retried.push(kept.id);
      return outcomes.shift() ?? { type: "silent" };
    },
    now: time.now,
    later: time.later,
    newId: () => {
      ids += 1;
      return `kept-${ids}`;
    },
  });
  return { disk, time, retried, store };
};

const offline = (): RetryOutcome => ({
  type: "failed",
  pieces: [{ type: "audio", file: "0.m4a" }],
  model: MODEL,
  error: new ApiRequestError({ message: "synthetic offline" }),
});

/** An open field that is told of no empty dictation in this test. */
const takes = (deliver: (dictated: Dictated) => boolean) => ({
  field: SETUP.field,
  opens: false,
  deliver,
  onNothing: () => {
    throw new TypeError("a field was told of an empty dictation");
  },
});

const FIRST_AND_LOST = [
  { type: "text", text: "First." },
  { type: "lost" },
  { type: "audio", uri: "file:///tmp/piece.m4a" },
] as const;

const keepOne = (
  { store }: ReturnType<typeof setUp>,
  pieces: readonly FinishedPiece[] = FIRST_AND_LOST,
) => {
  store.keep({
    owner: "field-1",
    setup: SETUP,
    pieces,
    refused: false,
    refusedFor: null,
  });
};

/** A screen that opened the text of a dictation it had asked to try again. */
const openedOnScreen = async () => {
  const kept = setUp({
    outcomes: [{ type: "transcribed", dictated: { text: "Once.", names: [] } }],
  });
  const got: Dictated[] = [];
  const close = kept.store.own("screen", {
    ...takes((dictated) => {
      got.push(dictated);
      return true;
    }),
    opens: true,
  });
  keepOne(kept, [{ type: "audio", uri: "file:///tmp/piece.m4a" }]);
  await kept.store.retry("kept-1", "screen");
  return { ...kept, got, close };
};

/** What a later run of the app reads back from the phone. */
const readBack = (disk: ReturnType<typeof memoryFiles>) =>
  [...disk.described.values()].map((kept) =>
    v.parse(keptDictationSchema, structuredClone(kept)),
  );

describe("the organization a dictation was recorded in", () => {
  const AUDIO = [{ type: "audio", file: "0.m4a" }] as const;
  const waitingIn = (
    over: Pick<KeptDictation, "organizationId" | "signInId">,
  ): KeptDictation => ({
    id: "kept-a",
    ...ACCOUNT,
    ...SETUP,
    ...over,
    keptAt: 1,
    state: { type: "waiting", refused: false, refusedFor: null, pieces: AUDIO },
  });
  const once = (): RetryOutcome => ({
    type: "transcribed",
    dictated: { text: "Once.", names: [] },
  });
  const ELSEWHERE = {
    ...ACCOUNT,
    signInId: "sign-in-2",
    organizationId: "org-b",
  };

  test("in another one nothing of it is shown, opened or sent, yet it is counted", async () => {
    const recovered: KeptDictation = {
      ...waitingIn(ACCOUNT),
      id: "text-a",
      state: {
        type: "recovered",
        text: "Said in A.",
        names: [],
        partly: false,
        recoveredAt: 1,
      },
    };
    const { disk, retried, store } = setUp({
      account: ELSEWHERE,
      initial: [waitingIn(ACCOUNT), recovered],
      outcomes: [once()],
    });
    store.own(
      "field-1",
      takes(() => true),
    );
    await store.load();
    await store.retryWaiting();
    await store.retry("kept-a", "field-1");
    expect(retried).toEqual([]);
    expect(store.views()).toEqual([]);
    expect(store.take("text-a")).toBeUndefined();
    expect(store.open("text-a")).toBeUndefined();
    expect(await store.held()).toBe(2);

    const back = setUp({ initial: readBack(disk), outcomes: [once()] });
    await back.store.load();
    await back.store.retryWaiting();
    expect(back.retried).toEqual(["kept-a"]);
    expect(back.store.views().map(({ status }) => status)).toEqual([
      "recovered",
      "recovered",
    ]);
  });

  test("one kept before the update waits for the person's word, over restarts", async () => {
    const { organizationId: _, signInId: __, ...old } = waitingIn(ACCOUNT);
    const first = setUp({
      initial: [v.parse(keptDictationSchema, old)],
      outcomes: [once()],
    });
    await first.store.load();
    await first.store.retryWaiting();
    await first.store.retry("kept-a", "field-1");
    expect(first.retried).toEqual([]);

    const { disk, retried, store } = setUp({
      initial: readBack(first.disk),
      outcomes: [once()],
    });
    await store.load();
    expect(store.views()).toMatchObject([
      { id: "kept-a", status: "needs-person", unbound: true },
    ]);
    store.adopt("kept-a");
    expect(disk.described.get("kept-a")?.organizationId).toBe("org-a");
    await store.retry("kept-a", "field-1");
    expect(retried).toEqual(["kept-a"]);
  });

  test("a text of no known one is handed out only once the person adopted it", async () => {
    const { store } = setUp({
      initial: [
        {
          ...waitingIn({ organizationId: null, signInId: null }),
          state: {
            type: "recovered",
            text: "Said before.",
            names: [],
            partly: false,
            recoveredAt: 1,
          },
        },
      ],
      outcomes: [],
    });
    await store.load();
    expect(store.open("kept-a")).toBeUndefined();
    expect(store.take("kept-a")).toBeUndefined();
    store.adopt("kept-a");
    expect(store.take("kept-a")?.text).toBe("Said before.");
  });

  test("a sign-in that learns its organization writes it into what it recorded", async () => {
    let organizationId: string | null = null;
    const disk = memoryFiles();
    const time = manualTime();
    const store = createKeptDictations({
      account: () => ({ ...ACCOUNT, organizationId }),
      files: disk.files,
      retry: async () => {
        organizationId = "org-a";
        return await Promise.resolve(offline());
      },
      now: time.now,
      later: time.later,
      newId: () => "kept-1",
    });
    keepOne({ disk, time, retried: [], store });
    expect(disk.described.get("kept-1")).toMatchObject({
      organizationId: null,
      signInId: "sign-in-1",
    });
    expect(store.views()).toMatchObject([{ unbound: false }]);
    await store.retryWaiting();
    expect(disk.described.get("kept-1")?.organizationId).toBe("org-a");
    const other = setUp({
      account: ELSEWHERE,
      initial: readBack(disk),
      outcomes: [],
    });
    await other.store.load();
    expect(other.store.views()).toEqual([]);
  });

  test("the server answering for another one deletes nothing, and says why", async () => {
    const { disk, retried, store, time } = setUp({
      outcomes: [
        {
          type: "failed",
          pieces: AUDIO,
          model: MODEL,
          error: new TokenError({
            message: "synthetic",
            otherOrganization: true,
          }),
        },
      ],
    });
    keepOne({ disk, retried, store, time }, [
      { type: "audio", uri: "file:///tmp/piece.m4a" },
    ]);
    await store.retryWaiting();
    await store.retryWaiting();
    expect(retried).toEqual(["kept-1"]);
    expect(store.views()).toMatchObject([{ status: "other-organization" }]);
    expect(readBack(disk)).toHaveLength(1);
    expect(disk.recordings.get("kept-1")).toEqual(new Set(["0.m4a"]));
  });
});

describe("a text open on a screen", () => {
  test("stays on the phone, offered nowhere else, until it is let go", async () => {
    const { disk, got, store } = await openedOnScreen();
    expect(got).toEqual([
      { text: "Once.", names: [], partly: false, keptId: "kept-1" },
    ]);
    const end = store.showing("kept-1");
    expect(readBack(disk)).toMatchObject([
      { id: "kept-1", state: { type: "recovered", text: "Once." } },
    ]);
    expect(disk.recordings.get("kept-1")?.size).toBe(0);
    expect(store.views()).toEqual([]);
    store.discard("kept-1");
    expect(disk.described.size).toBe(0);
    end();
    expect(store.views()).toEqual([]);
  });

  test("is offered again when the screen goes without letting it go", async () => {
    const { store } = await openedOnScreen();
    store.showing("kept-1")();
    expect(store.views()).toMatchObject([
      { id: "kept-1", status: "recovered" },
    ]);
  });

  test("is offered again when the app ends under it", async () => {
    const { disk } = await openedOnScreen();
    const later = setUp({ initial: readBack(disk), outcomes: [] });
    await later.store.load();
    expect(later.store.views()).toMatchObject([
      { id: "kept-1", status: "recovered" },
    ]);
    expect(later.store.open("kept-1")).toEqual({
      text: "Once.",
      names: [],
      partly: false,
      keptId: "kept-1",
    });
    expect(later.disk.described.size).toBe(1);
  });

  test("counts once in what signing out deletes, edited after a copy too", async () => {
    const { store } = await openedOnScreen();
    await store.load();
    const release = store.hold("kept-1");
    expect(await store.held()).toBe(1);
    // Its file outlasts a restart, the changes in hand do not.
    expect(store.unsaved()).toBe(1);
    store.discard("kept-1");
    expect(await store.held()).toBe(1);
    release();
    expect(await store.held()).toBe(0);
  });

  describe("sent to a chat", () => {
    const destination = {
      session: ACCOUNT,
      matterId: undefined,
      threadId: "thread-1",
      fresh: true,
    };
    /** The chat as it opens with the text, its draft written by `write`. */
    const sendTo = async (
      store: ReturnType<typeof setUp>["store"],
      write: () => Promise<void>,
    ) => {
      const chats = createChatDrafts({
        read: async () => await Promise.resolve(""),
        write,
        forget: async () => await Promise.resolve(),
      });
      const leave = store.showing("kept-1");
      store.handOn("kept-1");
      leave();
      expect(store.views()).toEqual([]);
      const editor = chats.open(destination);
      editor.subscribe(() => undefined);
      await chats.settled();
      const chat = editor.snapshot();
      chat?.drafts.receiveShare({ text: "Once.", attachments: [] });
      return store.draftedIn(
        "kept-1",
        chat?.written ?? (async () => await Promise.resolve(false)),
      );
    };

    test("goes once the chat's draft is written", async () => {
      const { disk, store } = await openedOnScreen();
      const write = Promise.withResolvers<undefined>();
      const reached = Promise.withResolvers<undefined>();
      const done = sendTo(store, async () => {
        reached.resolve(undefined);
        await write.promise;
      });
      await reached.promise;
      // The app may end here: a later run still finds it.
      expect(readBack(disk)).toMatchObject([{ id: "kept-1" }]);
      expect(store.views()).toEqual([]);
      write.resolve(undefined);
      await done;
      expect(disk.described.size).toBe(0);
      expect(store.views()).toEqual([]);
    });

    test("is offered again when the person leaves before the chat is ready", async () => {
      const { store } = await openedOnScreen();
      store.handOn("kept-1");
      expect(store.views()).toEqual([]);
      store.showing("kept-1")();
      expect(store.views()).toMatchObject([{ status: "recovered" }]);
    });

    test("is offered again when that cannot be written", async () => {
      const { disk, store } = await openedOnScreen();
      await sendTo(store, async () => {
        await Promise.reject(new TypeError("synthetic full disk"));
      });
      expect(readBack(disk)).toMatchObject([{ id: "kept-1" }]);
      expect(store.views()).toMatchObject([{ status: "recovered" }]);
    });
  });

  test("is offered when the screen takes none", async () => {
    const kept = setUp({
      outcomes: [
        { type: "transcribed", dictated: { text: "Once.", names: [] } },
      ],
    });
    kept.store.own("screen", { ...takes(() => false), opens: true });
    keepOne(kept, [{ type: "audio", uri: "file:///tmp/piece.m4a" }]);
    await kept.store.retry("kept-1", "screen");
    expect(kept.store.views()).toMatchObject([{ status: "recovered" }]);
  });
});

describe("kept dictations", () => {
  const whole = { text: "First. Third.", names: [] };

  test("a missing piece is told of with the text, after a failed retry too", async () => {
    const kept = setUp({
      outcomes: [
        {
          type: "failed",
          pieces: [
            { type: "text", text: "First." },
            { type: "lost" },
            { type: "audio", file: "2.m4a" },
          ],
          model: MODEL,
          error: new ApiRequestError({ message: "synthetic", status: 503 }),
        },
        { type: "transcribed", dictated: whole },
      ],
    });
    const delivered: Dictated[] = [];
    kept.store.own(
      "field-1",
      takes((dictated) => {
        delivered.push(dictated);
        return true;
      }),
    );
    keepOne(kept);
    await kept.store.retry("kept-1", "field-1");
    await kept.store.retry("kept-1", "field-1");
    expect(delivered).toEqual([{ ...whole, partly: true }]);
  });

  test("a missing piece is told of after the app restarts, and with a pasted text", async () => {
    const before = setUp({ outcomes: [] });
    keepOne(before);
    const after = setUp({
      initial: readBack(before.disk),
      outcomes: [{ type: "transcribed", dictated: whole }],
    });
    await after.store.load();
    await after.store.retry("kept-1", "field-1");
    const offered = setUp({ initial: readBack(after.disk), outcomes: [] });
    // The offer lasts from when the text was recovered.
    await offered.store.load();
    expect(offered.store.take("kept-1")).toEqual({ ...whole, partly: true });
  });

  const EMPTY = [
    { pieces: FIRST_AND_LOST, notice: "failed" },
    {
      pieces: [{ type: "audio", uri: "file:///tmp/piece.m4a" }],
      notice: "silent",
    },
  ] as const;

  const listener = (field: DictationField = SETUP.field) => {
    const told: string[] = [];
    const state = { taking: true };
    return {
      told,
      state,
      owner: {
        field,
        opens: false,
        deliver: () => state.taking,
        onNothing: (notice: string) => {
          if (state.taking) {
            told.push(notice);
          }
          return state.taking;
        },
      },
    };
  };

  test.each(EMPTY)(
    "a retry without words tells its open field, once ($notice)",
    async ({ pieces, notice }) => {
      const kept = setUp({ outcomes: [{ type: "silent" }] });
      const other = listener();
      const own = listener();
      kept.store.own("field-0", other.owner);
      kept.store.own("field-1", own.owner);
      keepOne(kept, pieces);
      await kept.store.retry("kept-1", "field-1");
      kept.store.own("field-2", other.owner);
      expect(own.told).toEqual([notice]);
      expect(other.told).toEqual([]);
      expect(kept.disk.described.size).toBe(0);
      expect(kept.store.views()).toEqual([]);
    },
  );

  test.each(EMPTY)(
    "a retry without words waits for a field of its kind, over a restart too ($notice)",
    async ({ pieces, notice }) => {
      const before = setUp({ outcomes: [{ type: "silent" }] });
      keepOne(before, pieces);
      await before.store.retry("kept-1", "field-1");
      expect(before.store.views()).toEqual([]);

      const after = setUp({ initial: readBack(before.disk), outcomes: [] });
      const elsewhere = listener("task");
      after.store.own("task", elsewhere.owner);
      await after.store.load();
      expect(elsewhere.told).toEqual([]);
      expect(after.disk.described.size).toBe(1);

      const later = listener();
      after.store.own("later", later.owner);
      expect(later.told).toEqual([notice]);
      expect(after.disk.described.size).toBe(0);
    },
  );

  test("a field that takes nothing is told once it does, and once only", async () => {
    const kept = setUp({ outcomes: [{ type: "silent" }] });
    const closed = listener();
    const release = kept.store.own("field-1", closed.owner);
    keepOne(kept);
    release();
    const field = listener();
    field.state.taking = false;
    kept.store.own("field-2", field.owner);
    await kept.store.retry("kept-1", "field-2");
    kept.store.tellNothing();
    expect(field.told).toEqual([]);
    expect(kept.disk.described.size).toBe(1);

    field.state.taking = true;
    kept.store.tellNothing();
    kept.store.tellNothing();
    expect(field.told).toEqual(["failed"]);
    expect(closed.told).toEqual([]);
    expect(kept.disk.described.size).toBe(0);
  });

  test("another field tells while the one dictated into takes nothing", async () => {
    const kept = setUp({ outcomes: [{ type: "silent" }] });
    const own = listener();
    own.state.taking = false;
    const other = listener();
    kept.store.own("field-1", own.owner);
    kept.store.own("field-2", other.owner);
    keepOne(kept);
    await kept.store.retry("kept-1", "field-1");
    expect(own.told).toEqual([]);
    expect(other.told).toEqual(["failed"]);
  });

  test.each(EMPTY)(
    "untold, only missing speech outlasts an offer, and neither holds a recording ($notice)",
    async ({ pieces, notice }) => {
      const kept = setUp({ outcomes: [{ type: "silent" }] });
      keepOne(kept, pieces);
      await kept.store.retry("kept-1", "field-1");
      expect(kept.disk.recordings.get("kept-1")?.size).toBe(0);
      const stored = readBack(kept.disk);
      kept.time.advance(SILENT_NOTICE_MS - 1);
      expect(kept.disk.described.size).toBe(1);
      kept.time.advance(1);
      expect(kept.disk.described.size).toBe(notice === "failed" ? 1 : 0);

      // The same when the app was closed meanwhile.
      const later = setUp({ initial: stored, outcomes: [] });
      later.disk.recordings.set("kept-1", new Set(["2.m4a"]));
      later.time.advance(SILENT_NOTICE_MS);
      await later.store.load();
      expect(later.disk.recordings.get("kept-1")?.size ?? 0).toBe(0);
      const field = listener();
      later.store.own("later", field.owner);
      expect(field.told).toEqual(notice === "failed" ? ["failed"] : []);
      expect(later.disk.described.size).toBe(0);
    },
  );

  test("missing speech is told of last, so its notice stays", async () => {
    const kept = setUp({ outcomes: [] });
    for (const { pieces } of EMPTY) {
      keepOne(kept, pieces);
    }
    await kept.store.retry("kept-1", "closed");
    await kept.store.retry("kept-2", "closed");
    const { told, owner } = listener();
    kept.store.own("later", owner);
    expect(told).toEqual(["silent", "failed"]);
  });

  test("a text kept before missing pieces were stored reads as whole", () => {
    const { disk, store } = setUp({ outcomes: [] });
    store.deliver({
      owner: "closed",
      setup: SETUP,
      dictated: { ...whole, partly: false },
    });
    const [kept] = disk.described.values();
    const { partly: _, ...state } =
      kept?.state.type === "recovered" ? kept.state : { partly: true };
    expect(v.parse(keptDictationSchema, { ...kept, state }).state).toEqual({
      type: "recovered",
      ...whole,
      partly: false,
      recoveredAt: 1_000_000,
    });
  });

  test("a failed dictation is kept and goes to its open field once transcribed", async () => {
    const { disk, store, time } = setUp({
      outcomes: [
        {
          type: "transcribed",
          dictated: { text: "Call the court.", names: [] },
        },
      ],
    });
    const delivered: string[] = [];
    store.own(
      "field-1",
      takes(({ text }) => {
        delivered.push(text);
        return true;
      }),
    );
    expect(
      store.keep({
        owner: "field-1",
        setup: SETUP,
        pieces: [{ type: "audio", uri: "file:///tmp/piece.m4a" }],
        refused: false,
        refusedFor: null,
      }),
    ).toBe(true);
    expect(disk.recordings.get("kept-1")).toEqual(new Set(["0.m4a"]));
    expect(store.views()).toEqual([
      {
        id: "kept-1",
        field: "chat",
        owner: "field-1",
        status: "waiting",
        keptAt: 1_000_000,
        recordings: ["0.m4a"],
        triedModel: MODEL,
        refused: false,
        refusedAgain: false,
        unbound: false,
      },
    ]);

    time.advance(30_000);
    // The retry the timer started.
    await store.retryWaiting();
    expect(delivered).toEqual(["Call the court."]);
    expect(store.views()).toEqual([]);
    expect(disk.described.size).toBe(0);
  });

  test("a closed field's text is offered for pasting for ten minutes", async () => {
    const { disk, store, time } = setUp({
      outcomes: [
        {
          type: "transcribed",
          dictated: { text: "Recovered words.", names: [] },
        },
      ],
    });
    const release = store.own(
      "field-1",
      takes(() => true),
    );
    store.keep({
      owner: "field-1",
      setup: SETUP,
      pieces: [{ type: "audio", uri: "file:///tmp/piece.m4a" }],
      refused: false,
      refusedFor: null,
    });
    release();
    await store.retryWaiting();

    expect(store.views()).toEqual([
      {
        id: "kept-1",
        field: "chat",
        owner: null,
        status: "recovered",
        keptAt: 1_000_000,
        recordings: [],
        triedModel: MODEL,
        refused: false,
        refusedAgain: false,
        unbound: false,
      },
    ]);
    expect(disk.recordings.get("kept-1")).toEqual(new Set());
    // No clock takes it: it waits until the person does.
    time.advance(365 * 24 * 60 * 60 * 1000);
    expect(store.views()).toHaveLength(1);
    expect(disk.described.size).toBe(1);
    store.discard("kept-1");
    expect(store.views()).toEqual([]);
    expect(disk.described.size).toBe(0);
  });

  test("a recovered text is taken once", async () => {
    const { store } = setUp({
      outcomes: [
        {
          type: "transcribed",
          dictated: { text: "Once.", names: [] },
        },
      ],
    });
    store.keep({
      owner: "gone",
      setup: SETUP,
      pieces: [{ type: "audio", uri: "file:///tmp/piece.m4a" }],
      refused: false,
      refusedFor: null,
    });
    await store.retryWaiting();
    expect(store.take("kept-1")?.text).toBe("Once.");
    expect(store.take("kept-1")).toBeUndefined();
  });

  test("offline, it waits longer after each try; a refusal waits for the person", async () => {
    const { retried, store, time } = setUp({
      outcomes: [
        offline(),
        {
          type: "failed",
          pieces: [{ type: "audio", file: "0.m4a" }],
          model: MODEL,
          error: new ApiRequestError({ message: "synthetic", status: 400 }),
        },
        {
          type: "transcribed",
          dictated: { text: "At last.", names: [] },
        },
      ],
    });
    const delivered: string[] = [];
    store.own(
      "field-1",
      takes(({ text }) => {
        delivered.push(text);
        return true;
      }),
    );
    store.keep({
      owner: "field-1",
      setup: SETUP,
      pieces: [{ type: "audio", uri: "file:///tmp/piece.m4a" }],
      refused: false,
      refusedFor: null,
    });
    time.advance(30_000);
    // The retry the timer started.
    await store.retryWaiting();
    expect(retried).toEqual(["kept-1"]);
    // The second try waits a minute, not half of one.
    time.advance(30_000);
    expect(retried).toHaveLength(1);
    time.advance(30_000);
    // The retry the timer started.
    await store.retryWaiting();
    expect(retried).toHaveLength(2);
    expect(store.views().at(0)?.status).toBe("needs-person");
    expect(time.pending()).toBe(0);

    await store.retryWaiting();
    expect(retried).toHaveLength(2);
    await store.retry("kept-1", "field-1");
    expect(delivered).toEqual(["At last."]);
  });

  test("a retry keeps what it transcribed and deletes those recordings", async () => {
    const { disk, store } = setUp({
      outcomes: [
        {
          type: "failed",
          pieces: [
            { type: "text", text: "First." },
            { type: "audio", file: "1.m4a" },
          ],
          model: MODEL,
          error: new ApiRequestError({ message: "synthetic", status: 503 }),
        },
      ],
    });
    store.keep({
      owner: "field-1",
      setup: SETUP,
      pieces: [
        { type: "audio", uri: "file:///tmp/a.m4a" },
        { type: "audio", uri: "file:///tmp/b.m4a" },
      ],
      refused: false,
      refusedFor: null,
    });
    await store.retryWaiting();
    expect(disk.recordings.get("kept-1")).toEqual(new Set(["1.m4a"]));
    expect(disk.described.get("kept-1")?.state).toEqual({
      type: "waiting",
      refused: false,
      refusedFor: null,
      pieces: [
        { type: "text", text: "First." },
        { type: "audio", file: "1.m4a" },
      ],
    });
  });

  test("discarding deletes the recordings, even while a retry runs", async () => {
    const { disk, store } = setUp({
      outcomes: [
        {
          type: "transcribed",
          dictated: { text: "Too late.", names: [] },
        },
      ],
    });
    const delivered: string[] = [];
    store.own(
      "field-1",
      takes(({ text }) => {
        delivered.push(text);
        return true;
      }),
    );
    store.keep({
      owner: "field-1",
      setup: SETUP,
      pieces: [{ type: "audio", uri: "file:///tmp/piece.m4a" }],
      refused: false,
      refusedFor: null,
    });
    const retrying = store.retryWaiting();
    store.discard("kept-1");
    await retrying;
    expect(delivered).toEqual([]);
    expect(store.views()).toEqual([]);
    expect(disk.described.size).toBe(0);
  });

  test("a field closed while its dictation was transcribed gets the offer instead", () => {
    const { store } = setUp({ outcomes: [] });
    store.deliver({
      owner: "closed",
      setup: SETUP,
      dictated: { text: "Not lost.", names: ["Novák"], partly: false },
    });
    expect(store.views()).toEqual([
      {
        id: "kept-1",
        field: "chat",
        owner: null,
        status: "recovered",
        keptAt: 1_000_000,
        recordings: [],
        triedModel: MODEL,
        refused: false,
        refusedAgain: false,
        unbound: false,
      },
    ]);
    expect(store.take("kept-1")).toEqual({
      text: "Not lost.",
      names: ["Novák"],
      partly: false,
    });
  });

  test("an earlier run's dictations load for their own account only, and word that nothing was said goes", async () => {
    const waiting: KeptDictation = {
      id: "earlier",
      ...ACCOUNT,
      ...SETUP,
      keptAt: 1,
      state: {
        type: "waiting",
        refused: false,
        refusedFor: null,
        pieces: [{ type: "audio", file: "0.m4a" }],
      },
    };
    const otherAccount: KeptDictation = {
      ...waiting,
      id: "other",
      userId: "user-2",
    };
    const expired: KeptDictation = {
      ...waiting,
      id: "expired",
      state: {
        type: "nothing",
        notice: "silent",
        endedAt: 0,
      },
    };
    const { disk, retried, store } = setUp({
      initial: [waiting, otherAccount, expired],
      outcomes: [offline()],
    });
    expect(await store.load()).toBe(true);
    await store.retryWaiting();
    expect(retried).toEqual(["earlier"]);
    expect(store.views().map(({ id }) => id)).toEqual(["earlier"]);
    expect([...disk.described.keys()]).toEqual(["earlier", "other"]);
  });

  test("of three kept, the one shown is discarded and the others outlive a restart", async () => {
    const { disk, store, time } = setUp({ outcomes: [] });
    for (const owner of ["first", "second", "third"]) {
      store.keep({
        owner,
        setup: SETUP,
        pieces: [{ type: "audio", uri: "file:///tmp/piece.m4a" }],
        refused: true,
        refusedFor: "unanswered",
      });
      time.advance(1000);
    }
    const shownIn = (from: typeof store) =>
      keptForField(from.views(), { owner: "open", field: SETUP.field }).shownId;
    expect(shownIn(store)).toBe("kept-3");
    store.discard("kept-3");
    expect(shownIn(store)).toBe("kept-2");
    const later = setUp({ initial: readBack(disk), outcomes: [] }).store;
    expect(await later.load()).toBe(true);
    expect(later.views().map(({ id }) => id)).toEqual(["kept-1", "kept-2"]);
    expect(shownIn(later)).toBe("kept-2");
  });

  test("a discard confirmed late touches only the one it asked about", async () => {
    const { disk, store, time } = setUp({
      outcomes: [
        { type: "transcribed", dictated: { text: "First.", names: [] } },
      ],
    });
    const taken: string[] = [];
    store.own(
      "field-1",
      takes(({ text }) => {
        taken.push(text);
        return true;
      }),
    );
    const keep = () => {
      store.keep({
        owner: "field-1",
        setup: SETUP,
        pieces: [{ type: "audio", uri: "file:///tmp/piece.m4a" }],
        refused: true,
        refusedFor: null,
      });
      time.advance(1000);
    };
    const shown = () =>
      keptForField(store.views(), { owner: "field-1", field: SETUP.field })
        .shownId;
    keep();
    expect(shown()).toBe("kept-1");
    // While the question stands, another is kept and the first gets its text.
    keep();
    await store.retry("kept-1", "field-1");
    expect(taken).toEqual(["First."]);
    store.discard("kept-1");
    expect(shown()).toBe("kept-2");
    expect([...disk.described.keys()]).toEqual(["kept-2"]);
    expect(disk.recordings.get("kept-2")).toEqual(new Set(["0.m4a"]));
  });

  test("tried again from another field, its text goes there; refused, it stays where it was", async () => {
    const refused: RetryOutcome = {
      type: "failed",
      pieces: [{ type: "audio", file: "2.m4a" }],
      model: MODEL,
      error: new ApiRequestError({ message: "synthetic", status: 503 }),
    };
    const kept = setUp({
      outcomes: [refused, { type: "transcribed", dictated: whole }],
    });
    const texts: string[] = [];
    kept.store.own(
      "here",
      takes(({ text }) => {
        texts.push(text);
        return true;
      }),
    );
    keepOne(kept);
    await kept.store.retry("kept-1", "here");
    expect(kept.store.views().map(({ owner }) => owner)).toEqual([null]);
    expect(texts).toEqual([]);
    await kept.store.retry("kept-1", "here");
    expect(texts).toEqual([whole.text]);
  });

  test("asked from two fields at once, a later try by itself writes into neither", async () => {
    const { store } = setUp({
      outcomes: [offline(), { type: "transcribed", dictated: whole }],
    });
    const texts: string[] = [];
    for (const field of ["one", "two"]) {
      store.own(
        field,
        takes(({ text }) => {
          texts.push(`${field}: ${text}`);
          return true;
        }),
      );
    }
    store.keep({
      owner: "closed",
      setup: SETUP,
      pieces: [{ type: "audio", uri: "file:///tmp/piece.m4a" }],
      refused: false,
      refusedFor: null,
    });
    await Promise.all([
      store.retry("kept-1", "one"),
      store.retry("kept-1", "two"),
    ]);
    expect(store.views().map(({ owner }) => owner)).toEqual([null]);
    await store.retryWaiting();
    expect(texts).toEqual([]);
    expect(store.views().map(({ status }) => status)).toEqual(["recovered"]);
  });

  test("what signing out deletes: kept ones and those in hand", async () => {
    const { store } = setUp({ outcomes: [] });
    expect(await store.held()).toBe(0);
    const release = store.hold();
    expect(await store.held()).toBe(1);
    expect(store.unsaved()).toBe(1);
    store.keep({
      owner: "here",
      setup: SETUP,
      pieces: [{ type: "audio", uri: "file:///tmp/piece.m4a" }],
      refused: true,
      refusedFor: null,
    });
    release();
    release();
    expect(await store.held()).toBe(1);
    // Kept on the phone, it outlasts a restart.
    expect(store.unsaved()).toBe(0);
  });

  test("an earlier run's dictations count even before they were read", async () => {
    const { disk, store } = setUp({ outcomes: [] });
    store.keep({
      owner: "here",
      setup: SETUP,
      pieces: [{ type: "audio", uri: "file:///tmp/piece.m4a" }],
      refused: true,
      refusedFor: null,
    });
    const next = setUp({
      initial: [...disk.described.values()],
      outcomes: [],
    });
    expect(await next.store.held()).toBe(1);
  });

  test("never says none when the phone could not read them", async () => {
    const { disk, store } = setUp({ outcomes: [] });
    disk.writes.unlisted = true;
    await store.load();
    expect(await store.held()).toBe("unknown");
    disk.writes.unlisted = false;
    disk.writes.unread = 1;
    expect(await store.held()).toBe("unknown");
    disk.writes.unread = 0;
    expect(await store.held()).toBe(0);
  });

  test("a phone that does not answer in time is one that could not say", async () => {
    const { disk, store, time } = setUp({ outcomes: [] });
    disk.writes.silent = true;
    const held = store.held();
    time.advance(3000);
    expect(await held).toBe("unknown");
  });

  test("the model it was last tried with is the one it goes on with", async () => {
    const picked = { modelId: "picked", modelClass: null };
    const { disk, store } = setUp({
      outcomes: [
        {
          type: "failed",
          pieces: [{ type: "audio", file: "0.m4a" }],
          model: picked,
          error: new ApiRequestError({ message: "synthetic", status: 503 }),
        },
      ],
    });
    store.keep({
      owner: "here",
      setup: SETUP,
      pieces: [{ type: "audio", uri: "file:///tmp/piece.m4a" }],
      refused: true,
      refusedFor: "model",
    });
    await store.retry("kept-1", "here");
    expect(store.views().at(0)?.triedModel).toEqual(picked);
    expect(disk.described.get("kept-1")).toMatchObject(picked);
  });

  test("a model that leaves the person's retry unanswered too is marked", async () => {
    const unanswered: RetryOutcome = {
      type: "failed",
      pieces: [{ type: "audio", file: "0.m4a" }],
      model: MODEL,
      error: new ApiRequestError({
        message: "synthetic",
        status: 502,
        refusal: { retryable: false },
      }),
    };
    const { store } = setUp({ outcomes: [unanswered, unanswered] });
    store.keep({
      owner: "here",
      setup: SETUP,
      pieces: [{ type: "audio", uri: "file:///tmp/piece.m4a" }],
      refused: false,
      refusedFor: null,
    });
    const marks = () => store.views().map((view) => view.refusedAgain);
    await store.retry("kept-1", "here");
    expect(marks()).toEqual([false]);
    await store.retry("kept-1", "here");
    expect(marks()).toEqual([true]);
  });

  test("one recorded outside the app shows in the dictation screen's field, not in a chat", () => {
    const { store } = setUp({ outcomes: [] });
    store.keep({
      owner: "no open field",
      setup: { ...SETUP, field: "document" },
      pieces: [{ type: "audio", uri: "file:///tmp/piece.m4a" }],
      refused: true,
      refusedFor: "unanswered",
    });
    const waitingIn = (field: DictationField) =>
      keptForField(store.views(), { owner: "open", field }).waiting.map(
        ({ status }) => status,
      );
    expect(waitingIn("document")).toEqual(["unanswered"]);
    expect(waitingIn("chat")).toEqual([]);
  });

  test("recordings stay while the text that replaces them cannot be written", async () => {
    const { disk, store } = setUp({
      outcomes: [
        {
          type: "transcribed",
          dictated: { text: "Unsaved.", names: [] },
        },
      ],
    });
    store.keep({
      owner: "closed",
      setup: SETUP,
      pieces: [{ type: "audio", uri: "file:///tmp/piece.m4a" }],
      refused: false,
      refusedFor: null,
    });
    disk.writes.fail = true;
    await store.retryWaiting();
    expect(disk.recordings.get("kept-1")).toEqual(new Set(["0.m4a"]));
  });

  test("after sign-out nothing more is kept or offered", () => {
    const { disk, store } = setUp({ outcomes: [] });
    store.stop();
    expect(
      store.keep({
        owner: "field-1",
        setup: SETUP,
        pieces: [{ type: "audio", uri: "file:///tmp/piece.m4a" }],
        refused: false,
        refusedFor: null,
      }),
    ).toBe(false);
    store.deliver({
      owner: "closed",
      setup: SETUP,
      dictated: { text: "Late.", names: [], partly: false },
    });
    expect(disk.described.size).toBe(0);
  });

  test("a field that takes no text now, as while sending, gets the offer instead", async () => {
    const { store } = setUp({
      outcomes: [
        {
          type: "transcribed",
          dictated: {
            text: "Not into the sent draft.",
            names: [],
          },
        },
      ],
    });
    store.own(
      "field-1",
      takes(() => false),
    );
    store.keep({
      owner: "field-1",
      setup: SETUP,
      pieces: [{ type: "audio", uri: "file:///tmp/piece.m4a" }],
      refused: false,
      refusedFor: null,
    });
    await store.retryWaiting();
    expect(store.views()).toEqual([
      {
        id: "kept-1",
        field: "chat",
        owner: null,
        status: "recovered",
        keptAt: 1_000_000,
        recordings: [],
        triedModel: MODEL,
        refused: false,
        refusedAgain: false,
        unbound: false,
      },
    ]);
  });

  test("a refusal waits for the person after a restart too", async () => {
    const refused: KeptDictation = {
      id: "refused",
      ...ACCOUNT,
      ...SETUP,
      keptAt: 1,
      state: {
        type: "waiting",
        refused: true,
        refusedFor: null,
        pieces: [{ type: "audio", file: "0.m4a" }],
      },
    };
    const { retried, store } = setUp({ initial: [refused], outcomes: [] });
    await store.load();
    await store.retryWaiting();
    expect(retried).toEqual([]);
    expect(store.views().at(0)?.status).toBe("needs-person");
  });

  test("a dictation refused for its withdrawn model asks for another model", async () => {
    const { disk, store } = setUp({
      outcomes: [
        {
          type: "failed",
          pieces: [{ type: "audio", file: "0.m4a" }],
          model: MODEL,
          error: new ApiRequestError({
            message: "synthetic",
            status: 503,
            code: "transcription_model_unavailable",
          }),
        },
      ],
    });
    store.keep({
      owner: "field-1",
      setup: SETUP,
      pieces: [{ type: "audio", uri: "file:///tmp/piece.m4a" }],
      refused: false,
      refusedFor: null,
    });
    await store.retryWaiting();
    expect(store.views().at(0)?.status).toBe("needs-model");
    expect(disk.described.get("kept-1")?.state).toMatchObject({
      refused: true,
      refusedFor: "model",
    });
  });

  test("a dictation its model did not answer stays with the person, not with a timer", async () => {
    const { disk, store } = setUp({
      outcomes: [
        {
          type: "failed",
          pieces: [{ type: "audio", file: "0.m4a" }],
          model: MODEL,
          error: new ApiRequestError({
            message: "synthetic",
            status: 502,
            code: "provider_unavailable",
            refusal: { code: "provider_unavailable", retryable: false },
          }),
        },
      ],
    });
    store.keep({
      owner: "field-1",
      setup: SETUP,
      pieces: [{ type: "audio", uri: "file:///tmp/piece.m4a" }],
      refused: false,
      refusedFor: null,
    });
    await store.retryWaiting();
    expect(store.views().at(0)?.status).toBe("unanswered");
    expect(disk.described.get("kept-1")?.state).toMatchObject({
      refused: true,
      refusedFor: "unanswered",
    });
  });
});

test("one gone while the phone's files are read stays gone", async () => {
  const kept = setUp({ outcomes: [] });
  keepOne(kept);
  const reading = kept.store.load();
  kept.store.discard("kept-1");
  await reading;
  expect(kept.store.views()).toEqual([]);
  expect(await kept.store.held()).toBe(0);
});
