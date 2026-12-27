import { describe, expect, test } from "bun:test";

import {
  createPieceClock,
  recordFirst,
  recordingLeaves,
  recordNext,
  SHORTEST_DICTATION_MS,
  stopRecording,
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

describe("how long a dictation ran", () => {
  const setUp = () => {
    let now = 5000;
    return {
      clock: createPieceClock(() => now),
      wait: (ms: number) => {
        now += ms;
      },
    };
  };

  test("a piece runs from its start to the first request to stop", () => {
    const { clock, wait } = setUp();
    wait(1000);
    expect(clock.ranMs()).toBe(0);
    clock.begin();
    wait(200);
    expect(clock.ranMs()).toBe(200);
    clock.stop();
    wait(900);
    clock.stop();
    expect(clock.end()).toBe(200);
    expect(clock.ranMs()).toBe(0);
    clock.begin();
    wait(50);
    // The recorder refused: the piece still runs.
    clock.stop();
    wait(50);
    clock.resume();
    expect(clock.end()).toBe(100);
  });

  test.each([
    [SHORTEST_DICTATION_MS - 1, "cancel"],
    [SHORTEST_DICTATION_MS, "finish"],
  ] as const)(
    "a dictation the system ends after %d ms, with nothing reported yet: %s",
    (ranMs, meaning) => {
      const { clock, wait } = setUp();
      clock.begin();
      wait(ranMs);
      expect(systemStop({ doneMs: 0, ranMs: clock.ranMs() })).toBe(meaning);
      // The same time decides whether the ended piece is a gap.
      expect(
        recordingLeaves(
          { url: null, hasError: true },
          { meaning: "finish", ranMs: clock.end() },
        ).gap,
      ).toBe(meaning === "finish");
    },
  );

  test("finished pieces count when the system ends the next one early", () => {
    expect(systemStop({ doneMs: 15_000, ranMs: 0 })).toBe("finish");
  });
});

describe("stopping a recording", () => {
  const meanings = ["cut", "finish", "cancel"] as const;

  test.each(meanings)(
    "a recorder that stops says the rest itself (%s)",
    async (meaning) => {
      const stop = async () => undefined;
      expect(
        await stopRecording({
          stop,
          meaning: () => meaning,
          wanted: () => true,
        }),
      ).toBe("stopping");
    },
  );

  test.each([
    ["cut", "again"],
    ["finish", "gap"],
    ["cancel", "ended"],
  ] as const)(
    "a recorder that refuses still ends a %s: %s",
    async (meaning, outcome) => {
      const stop = async () => refuse();
      expect(
        await stopRecording({
          stop,
          meaning: () => meaning,
          wanted: () => true,
        }),
      ).toBe(outcome);
      // Its finished status came first.
      expect(
        await stopRecording({
          stop,
          meaning: () => meaning,
          wanted: () => false,
        }),
      ).toBe("stopping");
    },
  );

  test("a person who finishes during a cut is heard", async () => {
    let meaning: "cut" | "finish" = "cut";
    const stop = async () => {
      meaning = "finish";
      refuse();
    };
    expect(
      await stopRecording({ stop, meaning: () => meaning, wanted: () => true }),
    ).toBe("gap");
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
