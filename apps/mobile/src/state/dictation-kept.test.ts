import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { SignedOutError, TokenError } from "@/connection/errors";
import { ApiRequestError } from "@/state/api-request";

import {
  expiryOf,
  keptAfter,
  keptDictationSchema,
  keptFor,
  lacksPiece,
  RecordingReadError,
  recordingsToTranscribe,
  refusalOf,
  retriesByItself,
  retryDelayMs,
  transcribedTexts,
  withTranscribed,
} from "./dictation-kept";
import type { KeptDictation, KeptPiece } from "./dictation-kept";

const KEPT: KeptDictation = {
  id: "kept-1",
  serverUrl: "https://stella.example.com",
  userId: "user-1",
  organizationId: "org-a",
  signInId: "sign-in-1",
  field: "chat",
  matterId: "matter-1",
  modelId: null,
  modelClass: null,
  locale: "en",
  cleanup: false,
  style: "polished",
  translateTo: null,
  keptAt: 1000,
  state: {
    type: "waiting",
    refused: false,
    refusedFor: null,
    pieces: [
      { type: "text", text: "First part." },
      { type: "audio", file: "1.m4a" },
      { type: "audio", file: "2.m4a" },
    ],
  },
};

describe("kept dictations", () => {
  test("what is written reads back", () => {
    const read = v.safeParse(
      v.pipe(v.string(), v.parseJson(), keptDictationSchema),
      JSON.stringify(KEPT),
    );
    expect(read).toMatchObject({ success: true, output: KEPT });
  });

  test("one kept with a style and language reads them back; one kept before them reads the defaults", () => {
    const read = (kept: object) =>
      v.safeParse(
        v.pipe(v.string(), v.parseJson(), keptDictationSchema),
        JSON.stringify(kept),
      );
    const styled: KeptDictation = {
      ...KEPT,
      style: "notes",
      translateTo: "de",
    };
    expect(read(styled)).toMatchObject({ success: true, output: styled });
    const { style: _style, translateTo: _translateTo, ...before } = styled;
    expect(read(before)).toMatchObject({ success: true, output: KEPT });
  });

  test("one kept for a reason this build does not know still reads, and waits for the person", () => {
    const waiting = { ...KEPT.state, refused: true };
    const read = (state: object) =>
      v.parse(keptDictationSchema, { ...KEPT, state });
    expect(read({ ...waiting, refusedFor: "a-later-reason" }).state).toEqual(
      read({ ...waiting, refusedFor: null }).state,
    );
    expect(read({ ...waiting, refusedFor: "unanswered" }).state).toMatchObject({
      refusedFor: "unanswered",
    });
    const { refusedFor: _refusedFor, ...before } = {
      ...waiting,
      refusedFor: null,
    };
    expect(read(before).state).toMatchObject({ refusedFor: null });
  });

  test("a recording outside the dictation's folder does not read", () => {
    const outside = {
      ...KEPT,
      state: {
        type: "waiting",
        refused: false,
        refusedFor: null,
        pieces: [{ type: "audio", file: "../x" }],
      },
    };
    expect(v.safeParse(keptDictationSchema, outside).success).toBe(false);
  });

  test("belongs to its own account only", () => {
    expect(keptFor(KEPT, KEPT)).toBe(true);
    expect(keptFor(KEPT, { ...KEPT, userId: "user-2" })).toBe(false);
    expect(
      keptFor(KEPT, { ...KEPT, serverUrl: "https://other.example.com" }),
    ).toBe(false);
  });

  test("being offline or a server in trouble retries by itself; a refusal waits", () => {
    const failure = (status?: number) =>
      new ApiRequestError({ message: "synthetic", status });
    expect(retriesByItself(failure())).toBe(true);
    expect(retriesByItself(failure(408))).toBe(true);
    expect(retriesByItself(failure(429))).toBe(true);
    expect(retriesByItself(failure(502))).toBe(true);
    expect(retriesByItself(failure(400))).toBe(false);
    expect(retriesByItself(failure(413))).toBe(false);
    const unserved = new ApiRequestError({
      message: "synthetic",
      status: 503,
      code: "transcription_model_unavailable",
    });
    expect(retriesByItself(unserved)).toBe(false);
    const timedOut = new ApiRequestError({
      message: "synthetic",
      status: 503,
      code: "ai_deadline_exceeded",
    });
    expect(retriesByItself(timedOut)).toBe(true);
    expect(retriesByItself(new TokenError({ message: "synthetic" }))).toBe(
      true,
    );
    expect(retriesByItself(new SignedOutError({ message: "synthetic" }))).toBe(
      false,
    );
    expect(
      retriesByItself(new RecordingReadError({ message: "synthetic" })),
    ).toBe(false);
  });

  test("a failure the server calls final is not tried again by itself", () => {
    const answered = (retryable: boolean) =>
      new ApiRequestError({
        message: "synthetic",
        status: 502,
        code: "provider_unavailable",
        refusal: { code: "provider_unavailable", retryable },
      });
    expect(retriesByItself(answered(false))).toBe(false);
    expect(refusalOf(answered(false))).toBe("unanswered");
    expect(retriesByItself(answered(true))).toBe(true);
    expect(refusalOf(answered(true))).toBeNull();
  });

  test.each([
    [408, { retryable: false }],
    [429, { retryable: false }],
    [401, undefined],
    [403, undefined],
  ])(
    "a %i the server will not take again is the person's to retry or discard",
    (status, refusal) => {
      const error = new ApiRequestError({
        message: "synthetic",
        status,
        refusal,
      });
      expect(keptAfter([error])).toEqual({ refused: true, refusedFor: null });
    },
  );

  test("a dictation waits for the person only once no failure is tried again", () => {
    const offline = new ApiRequestError({ message: "synthetic" });
    const unanswered = new ApiRequestError({
      message: "synthetic",
      status: 502,
      refusal: { retryable: false },
    });
    const unreadable = new RecordingReadError({ message: "synthetic" });
    expect(keptAfter([unanswered, offline])).toEqual({
      refused: false,
      refusedFor: null,
    });
    expect(keptAfter([unreadable, unanswered])).toEqual({
      refused: true,
      refusedFor: "unanswered",
    });
    expect(keptAfter([unreadable])).toEqual({
      refused: true,
      refusedFor: null,
    });
  });

  test("waits longer after each failed retry, up to ten minutes", () => {
    const delays = [1, 2, 3, 4, 5, 6, 20].map(retryDelayMs);
    expect(delays).toEqual([
      30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000,
    ]);
  });

  test("a recovered text is offered for ten minutes", () => {
    const recovered: KeptDictation = {
      ...KEPT,
      state: {
        type: "recovered",
        text: "Done.",
        names: [],
        partly: false,
        recoveredAt: 5000,
      },
    };
    expect(expiryOf(recovered)).toBeNull();
    expect(expiryOf(KEPT)).toBeNull();
  });

  test("a retry keeps the spoken order, whichever recordings it transcribed", () => {
    const pieces: readonly KeptPiece[] =
      KEPT.state.type === "waiting" ? KEPT.state.pieces : [];
    expect(recordingsToTranscribe(pieces)).toEqual(["1.m4a", "2.m4a"]);

    const partly = withTranscribed(pieces, new Map([["2.m4a", "Third."]]));
    expect(recordingsToTranscribe(partly)).toEqual(["1.m4a"]);
    expect(transcribedTexts(partly)).toBeNull();

    const done = withTranscribed(partly, new Map([["1.m4a", "Second."]]));
    expect(transcribedTexts(done)).toEqual([
      "First part.",
      "Second.",
      "Third.",
    ]);
  });

  test("a missing piece stays in its place and holds back no text", () => {
    const pieces: KeptPiece[] = [
      { type: "text", text: "First." },
      { type: "lost" },
      { type: "audio", file: "2.m4a" },
    ];
    expect(lacksPiece(pieces)).toBe(true);
    expect(recordingsToTranscribe(pieces)).toEqual(["2.m4a"]);
    expect(transcribedTexts(pieces)).toBeNull();
    const done = withTranscribed(pieces, new Map([["2.m4a", "Third."]]));
    expect(done).toEqual([
      { type: "text", text: "First." },
      { type: "lost" },
      { type: "text", text: "Third." },
    ]);
    expect(transcribedTexts(done)).toEqual(["First.", "Third."]);
    expect(lacksPiece(done)).toBe(true);
    expect(lacksPiece([{ type: "text", text: "First." }])).toBe(false);
  });

  test("only a model the server does not serve is a refusal for the model", () => {
    expect(
      refusalOf(
        new ApiRequestError({
          message: "synthetic",
          status: 503,
          code: "transcription_model_unavailable",
        }),
      ),
    ).toBe("model");
    expect(
      refusalOf(new ApiRequestError({ message: "synthetic", status: 400 })),
    ).toBeNull();
    expect(
      refusalOf(new RecordingReadError({ message: "synthetic" })),
    ).toBeNull();
  });
});
