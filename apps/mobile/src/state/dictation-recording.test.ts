import { describe, expect, test } from "bun:test";

import {
  createPieceClock,
  recordingLeaves,
  recordNext,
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
        goesOn: meaning === "cut",
      });
      expect(recordingLeaves({ url, hasError: true }, at)).toEqual({
        audio: url,
        gap: true,
        goesOn: false,
      });
      expect(recordingLeaves({ url: null, hasError: true }, at)).toEqual({
        audio: null,
        gap: true,
        goesOn: false,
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
      ).toEqual({ audio: null, gap: true, goesOn: !hasError });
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
        goesOn: false,
      });
    }
  });

  test("a cancelled recording leaves nothing, however it ended", () => {
    expect(
      recordingLeaves(
        { url: null, hasError: true },
        { meaning: "cancel", ranMs: 2000 },
      ),
    ).toEqual({ audio: null, gap: false, goesOn: false });
    expect(
      recordingLeaves(
        { url, hasError: true },
        { meaning: "cancel", ranMs: 2000 },
      ),
    ).toEqual({ audio: null, gap: false, goesOn: false });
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
    expect(clock.end()).toBe(50);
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
