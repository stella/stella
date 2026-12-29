import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import { assertProperty } from "@stll/property-testing";

import {
  defaultKeyboardLayout,
  handoffSession,
  KEEP_WARM_CHOICES,
  keepWarmOf,
  KEYBOARD_HANDOFF_WINDOW_MS,
  KEYBOARD_LAYOUTS,
  keyboardJobs,
  keyboardTimerHost,
  parseKeyboardPieces,
  parseKeyboardStatus,
  readKeyboardHandoff,
  startKeyboardHandoff,
  transcriptionLanguage,
} from "./keyboard-dictation";
import type {
  KeyboardOutcome,
  KeyboardPiece,
  KeyboardTimerNotice,
} from "./keyboard-dictation";
import type { KeyboardTimerAction, KeyboardTimerResult } from "./timers";

const JOB = "0b9f6c2e-4d1a-4e8b-9c3f-2a7d5e6f8b10";
const OTHER_JOB = "5c1d2e3f-6a7b-4c8d-9e0f-1a2b3c4d5e6f";
const NOW = 1_800_000_000_000;

describe("the keyboard's link", () => {
  const link = (at: number) => ({
    job: JOB,
    language: "cs",
    at: String(at),
  });

  /** The keyboard left exactly this dictation in the App Group. */
  const claimed = (jobId: string, language: string) =>
    jobId === JOB && language === "cs";

  test("a fresh link records the dictation it names", () => {
    expect(readKeyboardHandoff(link(NOW - 2000), NOW, claimed)).toEqual({
      type: "record",
      jobId: JOB,
      language: "cs",
    });
    expect(
      readKeyboardHandoff(link(NOW - KEYBOARD_HANDOFF_WINDOW_MS), NOW, claimed)
        .type,
    ).toBe("record");
  });

  test("a stale or future link is ignored", () => {
    expect(
      readKeyboardHandoff(
        link(NOW - KEYBOARD_HANDOFF_WINDOW_MS - 1),
        NOW,
        claimed,
      ),
    ).toEqual({
      type: "ignored",
    });
    expect(readKeyboardHandoff(link(NOW + 1), NOW, claimed)).toEqual({
      type: "ignored",
    });
  });

  test("a fresh link the keyboard did not leave in the App Group is ignored", () => {
    const asked: [string, string][] = [];
    expect(
      readKeyboardHandoff(link(NOW - 2000), NOW, (jobId, language) => {
        asked.push([jobId, language]);
        return false;
      }),
    ).toEqual({ type: "ignored" });
    expect(asked).toEqual([[JOB, "cs"]]);
  });

  test("a stale link is never claimed, so the keyboard's handoff stays for its own link", () => {
    let asked = false;
    readKeyboardHandoff(link(NOW - KEYBOARD_HANDOFF_WINDOW_MS - 1), NOW, () => {
      asked = true;
      return true;
    });
    expect(asked).toBe(false);
  });

  const partial: Readonly<Record<string, string | string[]>>[] = [
    {},
    { job: JOB, language: "cs" },
    { job: "not-a-job", language: "cs", at: String(NOW) },
    { job: JOB, language: "xx", at: String(NOW) },
    { job: JOB, language: "cs", at: "-5" },
    { job: [JOB, OTHER_JOB], language: "cs", at: String(NOW) },
  ];
  test.each(partial)("a partial or foreign link is ignored: %o", (params) => {
    expect(readKeyboardHandoff(params, NOW, () => true)).toEqual({
      type: "ignored",
    });
  });

  test("automatic tells the transcription no language", () => {
    expect(transcriptionLanguage("auto")).toBeUndefined();
    expect(transcriptionLanguage("sk")).toBe("sk");
  });
});

describe("keyboard microphone startup", () => {
  const request = { type: "record", jobId: JOB, language: "cs" } as const;
  const options = {
    current: () => true,
    active: () => true,
    wait: async () => undefined,
    claim: () => request,
    permission: async () => ({ granted: true }),
    open: () => "started" as const,
  };

  test("foreground and permission transitions retry one claim only", async () => {
    let active = false;
    let claims = 0;
    let attempts = 0;
    const waits: number[] = [];
    const result = await startKeyboardHandoff({
      ...options,
      active: () => active,
      wait: async (ms) => {
        waits.push(ms);
        active = true;
      },
      claim: () => {
        claims += 1;
        return request;
      },
      permission: async () => {
        active = false;
        return { granted: true };
      },
      open: (job) => {
        expect(job).toBe(request);
        attempts += 1;
        return attempts === 3 ? "started" : "failed";
      },
    });
    expect(result).toEqual({ type: "started", jobId: JOB });
    expect(claims).toBe(1);
    expect(waits).toEqual([100, 100, 250, 500]);
  });

  test("a departed screen cannot record after a permission prompt", async () => {
    let mounted = true;
    const result = await startKeyboardHandoff({
      ...options,
      current: () => mounted,
      permission: async () => {
        mounted = false;
        return { granted: true };
      },
    });
    expect(result.type).toBe("ignored");
  });

  test("losing the sign-in between retries prevents another microphone open", async () => {
    let signedIn = true;
    let attempts = 0;
    const result = await startKeyboardHandoff({
      ...options,
      current: () => signedIn,
      wait: async () => {
        signedIn = false;
      },
      open: () => {
        attempts += 1;
        return "failed";
      },
    });
    expect(result).toEqual({ type: "ignored" });
    expect(attempts).toBe(1);
  });

  test("a declined prompt and an unavailable audio session have distinct outcomes", async () => {
    expect(
      await startKeyboardHandoff({
        ...options,
        permission: async () => ({ granted: false }),
      }),
    ).toEqual({ type: "denied" });
    expect(
      await startKeyboardHandoff({ ...options, open: () => "failed" }),
    ).toEqual({ type: "failed", request });
  });
});

describe("the session's answers", () => {
  test("keep warm reads only the offered choices, anything else as off", () => {
    for (const choice of KEEP_WARM_CHOICES) {
      expect(keepWarmOf(choice)).toBe(choice);
    }
    expect(keepWarmOf(42)).toBe(0);
  });

  test("only the initiating link sees first audio, recording and transcription", () => {
    for (const phase of ["starting", "recording", "transcribing"] as const) {
      const status = parseKeyboardStatus({
        active: true,
        phase,
        keepWarmSeconds: 0,
        warmUntil: NOW,
        jobId: JOB,
      });
      expect(handoffSession(status, JOB)).toEqual({
        type: "warm",
        phase,
        warmUntil: NOW,
        jobId: JOB,
      });
      expect(handoffSession(status, OTHER_JOB)).toEqual({ type: "off" });
    }
  });

  test("only a recording exposes normalized energy, including silence", () => {
    const status = {
      active: true,
      phase: "recording",
      keepWarmSeconds: 0,
      jobId: JOB,
    };
    for (const audioLevel of [0, 0.3, 1]) {
      expect(
        parseKeyboardStatus({ ...status, audioLevel }).session,
      ).toMatchObject({ audioLevel });
    }
    for (const phase of ["ready", "starting", "transcribing"]) {
      expect(
        parseKeyboardStatus({ ...status, phase, audioLevel: 0.5 }).session,
      ).not.toHaveProperty("audioLevel");
    }
    for (const audioLevel of [-1, 1.01, Number.NaN]) {
      expect(() => parseKeyboardStatus({ ...status, audioLevel })).toThrow(
        v.ValiError,
      );
    }
  });

  test("a failed microphone start is scoped to the closed job and clears on retry", () => {
    const status = parseKeyboardStatus({
      active: false,
      phase: "ready",
      keepWarmSeconds: 0,
      failedStartJobId: JOB,
    });
    expect(handoffSession(status, JOB)).toEqual({ type: "failed" });
    expect(handoffSession(status, OTHER_JOB)).toEqual({ type: "off" });
    const retry = parseKeyboardStatus({
      active: true,
      phase: "starting",
      keepWarmSeconds: 0,
      jobId: OTHER_JOB,
    });
    expect(handoffSession(retry, JOB)).toEqual({ type: "off" });
    expect(handoffSession(retry, OTHER_JOB)).toMatchObject({
      phase: "starting",
    });
  });

  test("a status reads as a warm session or none", () => {
    expect(
      parseKeyboardStatus({
        active: true,
        phase: "recording",
        keepWarmSeconds: 900,
        warmUntil: NOW,
        jobId: JOB,
        keyboardSeenAt: NOW - 5,
        layout: "qwerty",
        language: "cs",
        haptics: "medium",
        selectedModelId: "openai/gpt-4o-transcribe",
      }),
    ).toEqual({
      session: { type: "warm", phase: "recording", warmUntil: NOW, jobId: JOB },
      keepWarm: 900,
      keyboardSeenAt: NOW - 5,
      layout: "qwerty",
      language: "cs",
      haptics: "medium",
      selectedModelId: "openai/gpt-4o-transcribe",
    });
    expect(
      parseKeyboardStatus({
        active: false,
        phase: "ready",
        keepWarmSeconds: 0,
      }),
    ).toEqual({
      session: { type: "off" },
      keepWarm: 0,
      keyboardSeenAt: null,
      layout: null,
      language: "auto",
      haptics: "off",
      selectedModelId: null,
    });
  });

  test("the active layout survives every native status read", () => {
    for (const layout of KEYBOARD_LAYOUTS) {
      expect(
        parseKeyboardStatus({
          active: false,
          phase: "ready",
          keepWarmSeconds: 0,
          layout,
        }).layout,
      ).toBe(layout);
    }
  });

  test("before a pick, Android defaults to QWERTZ for Czech and Slovak", () => {
    expect(defaultKeyboardLayout("cs")).toBe("qwertz");
    expect(defaultKeyboardLayout("sk")).toBe("qwertz");
    expect(defaultKeyboardLayout("en")).toBe("qwerty");
    expect(defaultKeyboardLayout("pt-BR")).toBe("qwerty");
  });

  test("a shape the native side never sends fails loudly", () => {
    expect(() => parseKeyboardStatus({ active: "yes" })).toThrow(v.ValiError);
    expect(() =>
      parseKeyboardPieces([{ jobId: JOB, index: -1, last: true }]),
    ).toThrow(v.ValiError);
  });
});

type Deferred = {
  readonly promise: Promise<string | null>;
  readonly resolve: (text: string | null) => void;
  readonly reject: (cause: unknown) => void;
};

const deferred = (): Deferred => {
  let settle: (text: string | null) => void = () => undefined;
  let fail: (cause: unknown) => void = () => undefined;
  const promise = new Promise<string | null>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  return { promise, resolve: settle, reject: fail };
};

const piece = (
  index: number,
  last: boolean,
  {
    jobId = JOB,
    uri = `file:///piece-${String(index)}.m4a`,
    language = "auto",
  }: {
    jobId?: string;
    uri?: string;
    language?: KeyboardPiece["language"];
  } = {},
): KeyboardPiece => ({
  jobId,
  index,
  uri,
  language,
  durationMs: 1000,
  last,
});

/** Jobs whose pieces each wait for `answers[uri]`; what they delivered, and how often setup was read. */
const harness = (
  finish = async (
    joined: string,
    _setup: string,
    _languages: readonly KeyboardPiece["language"][],
  ) => await Promise.resolve(joined),
) => {
  const answers = new Map<string, Deferred>();
  const delivered: { jobId: string; outcome: KeyboardOutcome }[] = [];
  let prepared = 0;
  const jobs = keyboardJobs({
    prepare: async () => {
      prepared += 1;
      return await Promise.resolve("setup");
    },
    transcribe: async ({ uri }) => {
      const answer = deferred();
      answers.set(uri, answer);
      return await answer.promise;
    },
    finish,
    deliver: (jobId, outcome) => {
      delivered.push({ jobId, outcome });
    },
  });
  const answer = (index: number) =>
    answers.get(`file:///piece-${String(index)}.m4a`) ?? deferred();
  return { jobs, answer, delivered, prepared: () => prepared };
};

/** Lets the jobs' awaited setup and transcriptions reach the transcriber. */
const settle = async () => {
  for (let turn = 0; turn < 5; turn += 1) {
    await Promise.resolve();
  }
};

describe("keyboard dictations", () => {
  test("cancelling releases partial audio without delivering it or starting another job", async () => {
    const { jobs, answer, delivered, prepared } = harness();
    await jobs.take([piece(0, false)]);
    await settle();
    const cancelled = parseKeyboardPieces([
      {
        jobId: JOB,
        index: 1,
        language: "auto",
        durationMs: 0,
        last: true,
        cancelled: true,
      },
    ]);
    await jobs.take(cancelled);
    await jobs.take(cancelled);
    answer(0).resolve("discarded");
    await settle();
    expect(prepared()).toBe(1);
    expect(delivered).toEqual([]);
    const done = jobs.take([piece(0, true)]);
    await settle();
    answer(0).resolve("new");
    await done;
    expect(prepared()).toBe(2);
    expect(delivered).toEqual([
      { jobId: JOB, outcome: { type: "text", text: "new" } },
    ]);
  });

  test("texts join in spoken order whatever order they arrive in, and setup is read once", async () => {
    const { answer, delivered, jobs, prepared } = harness();
    const first = jobs.take([piece(0, false), piece(1, false)]);
    const done = jobs.take([piece(2, true)]);
    await settle();
    answer(2).resolve("third");
    answer(0).resolve("first");
    answer(1).resolve("second");
    await Promise.all([first, done]);
    expect(delivered).toEqual([
      { jobId: JOB, outcome: { type: "text", text: "first second third" } },
    ]);
    expect(prepared()).toBe(1);
  });

  test("the text is finished with the languages its pieces were recorded in", async () => {
    const languages: (readonly KeyboardPiece["language"][])[] = [];
    const { answer, jobs } = harness(async (joined, _setup, spoken) => {
      languages.push(spoken);
      return await Promise.resolve(joined);
    });
    const done = jobs.take([
      piece(0, false, { language: "sk" }),
      piece(1, true, { language: "sk" }),
    ]);
    await settle();
    answer(0).resolve("prvý");
    answer(1).resolve("druhý");
    await done;
    expect(languages).toEqual([["sk"]]);
  });

  test("a last piece taken before an earlier one waits for it", async () => {
    const { answer, delivered, jobs, prepared } = harness();
    const early = jobs.take([piece(0, false), piece(2, true)]);
    await settle();
    answer(0).resolve("first");
    answer(2).resolve("third");
    await early;
    expect(delivered).toEqual([]);
    const late = jobs.take([piece(1, false)]);
    await settle();
    answer(1).resolve("second");
    await late;
    expect(delivered).toEqual([
      { jobId: JOB, outcome: { type: "text", text: "first second third" } },
    ]);
    expect(prepared()).toBe(1);
  });

  test("text with a gap is delivered as partial", async () => {
    const { answer, delivered, jobs } = harness();
    const done = jobs.take([piece(0, false), piece(1, false), piece(2, true)]);
    await settle();
    answer(0).resolve("first");
    answer(1).reject(new Error("upload failed"));
    answer(2).resolve(null);
    await done;
    expect(delivered).toEqual([
      { jobId: JOB, outcome: { type: "partial", text: "first" } },
    ]);
  });

  test.each([0, 1, 2])("text without piece %d is partial", async (lost) => {
    const { answer, delivered, jobs } = harness();
    const done = jobs.take(
      parseKeyboardPieces(
        [0, 1, 2].map((index) => ({
          ...piece(index, index === 2),
          ...(index === lost ? { uri: undefined, lost: true } : {}),
        })),
      ),
    );
    await settle();
    const kept = [0, 1, 2].filter((index) => index !== lost);
    for (const index of kept) {
      answer(index).resolve(`text ${String(index)}`);
    }
    await done;
    expect(delivered).toEqual([
      {
        jobId: JOB,
        outcome: {
          type: "partial",
          text: kept.map((index) => `text ${String(index)}`).join(" "),
        },
      },
    ]);
  });

  test("a dictation of one marked piece is a failure, not silence", async () => {
    const { delivered, jobs } = harness();
    await jobs.take([{ ...piece(0, true), uri: undefined, lost: true }]);
    expect(delivered).toEqual([{ jobId: JOB, outcome: { type: "failed" } }]);
  });

  test("nothing heard is silent; nothing transcribed is a failure", async () => {
    const silent = harness();
    const quiet = silent.jobs.take([piece(0, true)]);
    await settle();
    silent.answer(0).resolve("  ");
    await quiet;
    expect(silent.delivered).toEqual([
      { jobId: JOB, outcome: { type: "silent" } },
    ]);

    const failing = harness();
    const broken = failing.jobs.take([piece(0, true)]);
    await settle();
    failing.answer(0).resolve(null);
    await broken;
    expect(failing.delivered).toEqual([
      { jobId: JOB, outcome: { type: "failed" } },
    ]);
  });

  test("a last piece with no audio ends the dictation on what came before", async () => {
    const { answer, delivered, jobs } = harness();
    const done = jobs.take([
      piece(0, false),
      { ...piece(1, true), uri: undefined },
    ]);
    await settle();
    answer(0).resolve("only");
    await done;
    expect(delivered).toEqual([
      { jobId: JOB, outcome: { type: "text", text: "only" } },
    ]);
  });

  test("a cleanup that fails delivers the words as heard", async () => {
    const { answer, delivered, jobs } = harness(async () => {
      await Promise.resolve();
      throw new Error("cleanup down");
    });
    const done = jobs.take([piece(0, true)]);
    await settle();
    answer(0).resolve("as heard");
    await done;
    expect(delivered).toEqual([
      { jobId: JOB, outcome: { type: "text", text: "as heard" } },
    ]);
  });

  test("two dictations keep their pieces apart", async () => {
    const { answer, delivered, jobs } = harness();
    const done = jobs.take([
      piece(0, false),
      piece(0, true, { jobId: OTHER_JOB, uri: "file:///piece-5.m4a" }),
      piece(1, true),
    ]);
    await settle();
    answer(5).resolve("other");
    answer(1).resolve("two");
    answer(0).resolve("one");
    await done;
    expect(delivered).toContainEqual({
      jobId: JOB,
      outcome: { type: "text", text: "one two" },
    });
    expect(delivered).toContainEqual({
      jobId: OTHER_JOB,
      outcome: { type: "text", text: "other" },
    });
  });

  test("however pieces arrive and their texts return, the text keeps spoken order", async () => {
    await assertProperty(
      "however pieces arrive and their texts return, the text keeps spoken order",
      fc.asyncProperty(
        fc.integer({ min: 1, max: 6 }).chain((count) =>
          fc.tuple(
            fc.constant(count),
            fc.shuffledSubarray(
              Array.from({ length: count }, (_, index) => index),
              {
                minLength: count,
                maxLength: count,
              },
            ),
            fc.integer({ min: 1, max: count }),
          ),
        ),
        async ([count, resolveOrder, batches]) => {
          const { answer, delivered, jobs } = harness();
          const pieces = Array.from({ length: count }, (_, index) => index).map(
            (index) => piece(index, index === count - 1),
          );
          const size = Math.ceil(count / batches);
          const taken: Promise<void>[] = [];
          for (let start = 0; start < count; start += size) {
            taken.push(jobs.take(pieces.slice(start, start + size)));
          }
          await settle();
          for (const index of resolveOrder) {
            answer(index).resolve(`w${String(index)}`);
          }
          await Promise.all(taken);
          expect(delivered).toEqual([
            {
              jobId: JOB,
              outcome: {
                type: "text",
                text: Array.from({ length: count }, (_, index) => index)
                  .map((index) => `w${String(index)}`)
                  .join(" "),
              },
            },
          ]);
        },
      ),
    );
  });
});

describe("keyboard timer requests", () => {
  test("only the first signal claims a tap while the server is responding", async () => {
    const result = Promise.withResolvers<KeyboardTimerResult>();
    let starts = 0;
    const replies: [string, KeyboardTimerNotice][] = [];
    const ids = [JOB, null, OTHER_JOB];
    const host = keyboardTimerHost({
      take: () => ids.shift() ?? null,
      run: async () => {
        starts++;
        return await result.promise;
      },
      finish: (id, notice) => {
        replies.push([id, notice]);
        return id === OTHER_JOB;
      },
    });
    const first = host.drain();
    await host.drain();
    expect(starts).toBe(1);
    expect(replies).toEqual([]);
    await host.drain();
    expect(starts).toBe(1);
    expect(replies).toEqual([[OTHER_JOB, "timerUnknown"]]);
    result.resolve({ action: "start", state: "running", id: JOB });
    await first;
    expect(replies).toEqual([
      [OTHER_JOB, "timerUnknown"],
      [JOB, "timerStarted"],
    ]);
  });

  test("old listeners cannot consume a new account's tap or report late success", async () => {
    let claims = 0;
    const replies: string[] = [];
    const host = keyboardTimerHost({
      take: () => {
        claims++;
        return JOB;
      },
      run: async () =>
        ({ action: "start", state: "running", id: JOB }) as const,
      finish: (id) => {
        replies.push(id);
        return true;
      },
    });
    const first = host.drain();
    host.close();
    await first;
    await host.drain();
    expect(claims).toBe(1);
    expect(replies).toEqual([]);
  });

  test("reports an uncertain write once without retrying", async () => {
    const ids = [JOB];
    const replies: KeyboardTimerNotice[] = [];
    const host = keyboardTimerHost({
      take: () => ids.shift() ?? null,
      run: async () => "timerUnknown" as const,
      finish: (_id, notice) => {
        replies.push(notice);
        return true;
      },
    });
    await host.drain();
    await host.drain();
    expect(replies).toEqual(["timerUnknown"]);
  });

  test("only a confirmed action accepted by this IME targets the same timer next", async () => {
    const actions: KeyboardTimerAction[] = [];
    const notices: KeyboardTimerNotice[] = [];
    const results: KeyboardTimerResult[] = [
      { id: JOB, action: "start", state: "running" },
      { id: JOB, action: "pause", state: "paused" },
      { id: JOB, action: "resume", state: "running" },
      "timerChoose",
      { id: OTHER_JOB, action: "pause", state: "paused" },
      "timerDenied",
    ];
    const host = keyboardTimerHost({
      take: () => String(actions.length),
      run: async (action) => {
        actions.push(action);
        return results.shift() ?? "timerUnknown";
      },
      finish: (id, notice) => {
        notices.push(notice);
        return id !== "4";
      },
    });
    for (let tap = 0; tap < 6; tap++) {
      await host.drain();
    }
    expect(actions).toEqual([
      { action: "quick" },
      { action: "quickPause", timerId: JOB },
      { action: "quickResume", timerId: JOB },
      { action: "quickPause", timerId: JOB },
      { action: "quick" },
      { action: "quick" },
    ]);
    expect(notices).toEqual([
      "timerStarted",
      "timerPaused",
      "timerResumed",
      "timerChoose",
      "timerPaused",
      "timerDenied",
    ]);
  });
});
