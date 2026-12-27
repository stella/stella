import { describe, expect, test } from "bun:test";

import {
  createRecordedPiece,
  recordFirst,
  recordingLeaves,
  recordNext,
  REFUSED_STOP,
  SHORTEST_DICTATION_MS,
  systemStop,
} from "@/state/dictation-recording";

const url = "file:///piece.m4a";
const refuse = () => {
  throw new TypeError("refused");
};

describe("what an ended recording leaves", () => {
  test.each(["cut", "finish"] as const)(
    "audio is transcribed, and only a cut without an error goes on (%s)",
    (meaning) => {
      const at = { meaning, ranMs: 2000 };
      expect(recordingLeaves({ url, hasError: false }, at)).toEqual({
        audio: url,
        gap: false,
        next: meaning === "cut" ? "record" : "none",
      });
      expect(recordingLeaves({ url, hasError: true }, at)).toEqual({
        audio: url,
        gap: true,
        next: "none",
      });
      expect(recordingLeaves({ url: null, hasError: true }, at)).toEqual({
        audio: null,
        gap: true,
        next: "none",
      });
    },
  );

  test("a restart of the system's audio is a gap, and goes on while the recorder can", () => {
    for (const hasError of [false, true]) {
      expect(
        recordingLeaves(
          { url: null, hasError, mediaServicesDidReset: true },
          { meaning: "cut", ranMs: 0 },
        ),
      ).toEqual({ audio: null, gap: true, next: hasError ? "none" : "reopen" });
    }
  });

  test("a finished recording without audio is a gap once it ran long enough for words", () => {
    const end = { url: null, hasError: true };
    for (const [ranMs, gap] of [
      [0, false],
      [SHORTEST_DICTATION_MS - 1, false],
      [SHORTEST_DICTATION_MS, true],
    ] as const) {
      expect(recordingLeaves(end, { meaning: "finish", ranMs })).toEqual({
        audio: null,
        gap,
        next: "none",
      });
    }
  });

  test("a cancelled recording leaves nothing, however it ended", () => {
    expect(
      recordingLeaves(
        { url: null, hasError: true },
        { meaning: "cancel", ranMs: 2000 },
      ),
    ).toEqual({ audio: null, gap: false, next: "none" });
    expect(
      recordingLeaves(
        { url, hasError: true },
        { meaning: "cancel", ranMs: 2000 },
      ),
    ).toEqual({ audio: null, gap: false, next: "none" });
  });
});

describe("recording the next piece", () => {
  const ready = async () => undefined;
  const record = () => undefined;

  test("goes on while the person speaks", async () => {
    expect(
      await recordNext({ prepare: ready, record, wanted: () => true }),
    ).toBe("recording");
  });

  test("a recorder that cannot go on leaves a gap", async () => {
    const wanted = () => true;
    expect(
      await recordNext({ prepare: async () => refuse(), record, wanted }),
    ).toBe("gap");
    expect(await recordNext({ prepare: ready, record: refuse, wanted })).toBe(
      "gap",
    );
  });

  test("a dictation the person ended meanwhile records nothing more", async () => {
    for (const prepare of [ready, async () => refuse()]) {
      expect(
        await recordNext({ prepare, record: refuse, wanted: () => false }),
      ).toBe("ended");
    }
  });
});

describe("the piece being recorded", () => {
  const setUp = () => {
    let now = 5000;
    return {
      piece: createRecordedPiece(() => now),
      wait: (ms: number) => {
        now += ms;
      },
    };
  };
  const finish = () => "finish" as const;
  const stops = async () => undefined;
  const refuses = async () => refuse();

  test("it runs from its start to the first request to stop", async () => {
    const { piece, wait } = setUp();
    wait(1000);
    expect(piece.ranMs()).toBe(0);
    expect(await piece.stop({ stop: refuses, meaning: finish })).toBe("none");
    piece.begin();
    wait(200);
    expect(piece.isStopping()).toBe(false);
    expect(await piece.stop({ stop: stops, meaning: finish })).toBe("none");
    expect(piece.isStopping()).toBe(true);
    wait(900);
    // Asked once: the recorder's status is due.
    expect(await piece.stop({ stop: refuses, meaning: finish })).toBe("none");
    expect(piece.end()).toBe(200);
    expect(piece.ranMs()).toBe(0);
    expect(piece.isStopping()).toBe(false);
  });

  test("a refused cut lets the piece run on, and it can be stopped again", async () => {
    const { piece, wait } = setUp();
    piece.begin();
    wait(100);
    expect(await piece.stop({ stop: refuses, meaning: () => "cut" })).toBe(
      "again",
    );
    wait(100);
    expect(piece.ranMs()).toBe(200);
    for (const meaning of ["finish", "cancel"] as const) {
      const other = setUp().piece;
      other.begin();
      expect(await other.stop({ stop: refuses, meaning: () => meaning })).toBe(
        meaning,
      );
    }
    // The person finished while the cut was being refused.
    let meaning: "cut" | "finish" = "cut";
    const stop = async () => {
      meaning = "finish";
      refuse();
    };
    expect(await piece.stop({ stop, meaning: () => meaning })).toBe("finish");
  });

  test("a late refusal for an earlier piece leaves the next one alone", async () => {
    const { piece, wait } = setUp();
    const first = Promise.withResolvers<null>();
    const second = Promise.withResolvers<null>();
    piece.begin();
    wait(1000);
    const cut = piece.stop({
      stop: async () => {
        await first.promise;
      },
      meaning: finish,
    });
    // Its finished status comes first, and the next piece is stopped too.
    expect(piece.end()).toBe(1000);
    piece.begin();
    wait(400);
    const last = piece.stop({
      stop: async () => {
        await second.promise;
      },
      meaning: finish,
    });
    first.reject(new TypeError("refused late"));
    expect(await cut).toBe("none");
    expect(piece.isStopping()).toBe(true);
    second.resolve(null);
    expect(await last).toBe("none");
    expect(piece.end()).toBe(400);
  });

  test.each([
    [SHORTEST_DICTATION_MS - 1, false],
    [SHORTEST_DICTATION_MS, true],
  ] as const)(
    "after %d ms a refused stop, a recording without audio and the system agree: words %p",
    async (ranMs, words) => {
      const { piece, wait } = setUp();
      piece.begin();
      wait(ranMs);
      expect(systemStop({ doneMs: 0, ranMs: piece.ranMs() })).toBe(
        words ? "finish" : "cancel",
      );
      const stop = async () => {
        wait(500);
        refuse();
      };
      expect(await piece.stop({ stop, meaning: finish })).toBe("finish");
      expect(
        recordingLeaves(REFUSED_STOP, {
          meaning: "finish",
          ranMs: piece.end(),
        }),
      ).toEqual({ audio: null, gap: words, next: "none" });
    },
  );

  test("finished pieces count when the system ends the next one early", () => {
    expect(systemStop({ doneMs: 15_000, ranMs: 0 })).toBe("finish");
  });
});

test("a dictation whose recorder does not start is undone", async () => {
  let undone = 0;
  const undo = async () => {
    undone += 1;
  };
  expect(await recordFirst({ record: () => undefined, undo })).toBe(
    "recording",
  );
  expect(undone).toBe(0);
  expect(await recordFirst({ record: refuse, undo })).toBe("failed");
  expect(undone).toBe(1);
});
