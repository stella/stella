import { describe, expect, test } from "bun:test";

import {
  recordingLeaves,
  recordNext,
  SHORTEST_DICTATION_MS,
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
