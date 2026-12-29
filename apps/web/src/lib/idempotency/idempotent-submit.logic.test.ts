import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  createSubmitIntent,
  createSubmitState,
  datedRequest,
  runDatedSubmit,
} from "./idempotent-submit.logic";
import type { SubmitDay } from "./idempotent-submit.logic";
import { SubmissionFingerprint } from "./submission-fingerprint";

describe("idempotent submit intent", () => {
  test("retries retain the key and success or reset starts a new intent", () => {
    let sequence = 0;
    const intent = createSubmitIntent(() => String(++sequence));
    const first = intent.request().headers["Idempotency-Key"];
    expect(intent.request().headers["Idempotency-Key"]).toBe(first);
    intent.complete(first);
    const next = intent.request().headers["Idempotency-Key"];
    expect(next).not.toBe(first);
    expect(intent.request().headers["Idempotency-Key"]).toBe(next);
    intent.reset();
    expect(intent.request().headers["Idempotency-Key"]).not.toBe(next);
  });

  test("completion of an old request preserves a newer intent", () => {
    let sequence = 0;
    const intent = createSubmitIntent(() => String(++sequence));
    const first = intent.request().headers["Idempotency-Key"];
    intent.reset();
    const next = intent.request().headers["Idempotency-Key"];
    intent.complete(first);
    expect(intent.request().headers["Idempotency-Key"]).toBe(next);
  });
  test("edited submissions start a new intent after a failed attempt", () => {
    let sequence = 0;
    const intent = createSubmitIntent(() => String(++sequence));
    const first = intent.request("first payload").headers["Idempotency-Key"];
    expect(intent.request("first payload").headers["Idempotency-Key"]).toBe(
      first,
    );
    expect(
      intent.request("edited payload").headers["Idempotency-Key"],
    ).not.toBe(first);
  });
  test("interleaved submissions retain each failed intent independently", () => {
    let sequence = 0;
    const intent = createSubmitIntent(() => String(++sequence));
    const first = intent.request("first payload").headers["Idempotency-Key"];
    const second = intent.request("second payload").headers["Idempotency-Key"];
    expect(second).not.toBe(first);
    expect(intent.request("first payload").headers["Idempotency-Key"]).toBe(
      first,
    );
    intent.complete(second);
    expect(intent.request("first payload").headers["Idempotency-Key"]).toBe(
      first,
    );
    expect(
      intent.request("second payload").headers["Idempotency-Key"],
    ).not.toBe(second);
  });
});

const FIRST_DAY = 5;
const dayOf = (day: number) => `2026-01-${String(day).padStart(2, "0")}`;

type UndatedRequest = { operation: string; body: { amount: number } };

/** Two amounts on one invoice, and the first amount on another invoice. */
const UNDATED_REQUESTS: readonly UndatedRequest[] = [
  { operation: "invoice-1", body: { amount: 1 } },
  { operation: "invoice-1", body: { amount: 2 } },
  { operation: "invoice-2", body: { amount: 1 } },
];

const submitStep = fc.record({
  type: fc.constant("submit" as const),
  request: fc.constantFrom(...UNDATED_REQUESTS),
  // The picked days overlap the days the sequence passes through.
  picked: fc.option(fc.integer({ min: FIRST_DAY, max: FIRST_DAY + 3 }), {
    nil: null,
  }),
});
const answerStep = fc.record({
  type: fc.constant("answer" as const),
  index: fc.nat(),
  outcome: fc.constantFrom("lost", "refused", "confirmed"),
});
const step = fc.oneof(
  { weight: 4, arbitrary: submitStep },
  { weight: 4, arbitrary: answerStep },
  {
    weight: 2,
    arbitrary: fc.record({ type: fc.constant("midnight" as const) }),
  },
);
type Step = typeof step extends fc.Arbitrary<infer T> ? T : never;
type Answer = { data: string | null; error: { status: number } | null };

/** One submit, with the day and the key the rules give it. */
type Attempt = {
  request: UndatedRequest;
  dated: "picked" | "automatic";
  day: string;
  /** Attempts with one expected key have one number. */
  keyOf: number;
  /** An answer under its key was confirmed after it was submitted. */
  released: boolean;
  sent: { key: string; day: string; body: unknown } | null;
  answer: PromiseWithResolvers<Answer>;
  outcome: Promise<unknown>;
  settled: boolean;
};

const flushMicrotasks = async () => {
  for (let turn = 0; turn < 8; turn += 1) {
    await Promise.resolve();
  }
};

const runSubmitSequence = async (steps: readonly Step[]) => {
  let sequence = 0;
  const state = createSubmitState(() => {
    sequence += 1;
    return `key-${sequence}`;
  });
  const attempts: Attempt[] = [];
  let today = FIRST_DAY;

  const submit = ({ request, picked }: Extract<Step, { type: "submit" }>) => {
    const unconfirmed = attempts.filter(
      (attempt) => !attempt.released && attempt.request === request,
    );
    const automaticDay =
      unconfirmed.find(({ dated }) => dated === "automatic")?.day ??
      dayOf(today);
    // A form opened now shows the day an automatic request would be sent with.
    expect(
      state.sentDays.getState().get(
        state.undatedRequest({
          fingerprint: SubmissionFingerprint.ofFileFree(request.body),
          operation: request.operation,
        }),
      )?.day ?? dayOf(today),
    ).toBe(automaticDay);
    const day = picked === null ? automaticDay : dayOf(picked);
    const requestedDay: SubmitDay =
      picked === null
        ? { type: "automatic", today: dayOf(today) }
        : { type: "picked", day };
    const tokensBefore = sequence;
    const match = datedRequest({
      state,
      fingerprint: SubmissionFingerprint.ofFileFree(request.body),
      operation: request.operation,
      day: requestedDay,
    });
    expect(sequence).toBe(tokensBefore);
    expect(match.sentDay).toBe(day);
    expect(match.unconfirmed).toBe(
      unconfirmed.some((earlier) => earlier.day === day),
    );
    const attempt: Attempt = {
      request,
      dated: picked === null ? "automatic" : "picked",
      day,
      keyOf:
        unconfirmed.find((earlier) => earlier.day === day)?.keyOf ??
        attempts.length,
      released: false,
      sent: null,
      answer: Promise.withResolvers<Answer>(),
      outcome: Promise.resolve(),
      settled: false,
    };
    attempt.outcome = Promise.allSettled([
      runDatedSubmit({
        state,
        ...request,
        day: requestedDay,
        send: async (body, { day: sentDay, headers }) => {
          attempt.sent = {
            key: headers["Idempotency-Key"],
            day: sentDay,
            body,
          };
          return await attempt.answer.promise;
        },
      }),
    ]);
    attempts.push(attempt);
  };

  const answer = async (
    attempt: Attempt,
    outcome: Extract<Step, { type: "answer" }>["outcome"],
  ) => {
    attempt.settled = true;
    switch (outcome) {
      case "lost":
        attempt.answer.reject(new TypeError("The answer was lost"));
        break;
      case "refused":
        attempt.answer.resolve({ data: null, error: { status: 409 } });
        break;
      case "confirmed":
        attempt.answer.resolve({ data: "recorded", error: null });
        for (const earlier of attempts) {
          earlier.released ||= earlier.keyOf === attempt.keyOf;
        }
        break;
      default:
        outcome satisfies never;
        panic("Unknown answer");
    }
    await attempt.outcome;
    await flushMicrotasks();
  };

  for (const next of steps) {
    switch (next.type) {
      case "submit":
        submit(next);
        break;
      case "answer": {
        const open = attempts.filter(
          ({ sent, settled }) => sent !== null && !settled,
        );
        const attempt = open.at(next.index % Math.max(open.length, 1));
        if (attempt !== undefined) {
          await answer(attempt, next.outcome);
        }
        break;
      }
      case "midnight":
        today += 1;
        break;
      default:
        next satisfies never;
        panic("Unknown step");
    }
  }
  for (const attempt of attempts) {
    if (!attempt.settled) {
      await answer(attempt, "confirmed");
    }
  }
  return { attempts, state };
};

test("a repeated dated request keeps its day and its key until it is confirmed", async () => {
  await assertProperty(
    "a repeated dated request keeps its day and its key until it is confirmed",
    fc.asyncProperty(
      fc.array(step, { minLength: 1, maxLength: 24 }),
      async (steps) => {
        const { attempts, state } = await runSubmitSequence(steps);
        const wire = attempts.map(({ sent }) => sent ?? panic("Never sent"));
        expect(wire.map(({ body, day }) => ({ body, day }))).toEqual(
          attempts.map(({ day, request: { body } }) => ({ body, day })),
        );
        // One key per expected key, and no key with two bodies.
        const keys = new Set(wire.map(({ key }) => key)).size;
        const expected = attempts.map(({ keyOf }, index) =>
          JSON.stringify([keyOf, wire.at(index)?.key]),
        );
        expect(new Set(attempts.map(({ keyOf }) => keyOf)).size).toBe(keys);
        expect(new Set(expected).size).toBe(keys);
        const bodies = attempts.map(({ request, sent }) =>
          JSON.stringify([request, sent]),
        );
        expect(new Set(bodies).size).toBe(keys);
        // The days kept are those of the unconfirmed automatic requests.
        const unconfirmed = attempts.filter(({ released }) => !released);
        expect(state.sentDays.getState().size === 0).toBe(
          unconfirmed.every(({ dated }) => dated === "picked"),
        );
      },
    ),
    { numRuns: 300 },
  );
});

test("picking the day a request was sent with repeats that request", async () => {
  let sequence = 0;
  const state = createSubmitState(() => {
    sequence += 1;
    return `key-${sequence}`;
  });
  const sent: { key: string; day: string }[] = [];
  const pay = async (day: SubmitDay, status: number | null) =>
    await runDatedSubmit({
      state,
      operation: "invoice-1",
      body: { amount: 1 },
      day,
      send: async (_body, request) => {
        sent.push({
          key: request.headers["Idempotency-Key"],
          day: request.day,
        });
        return { error: status === null ? null : { status } };
      },
    });
  await pay({ type: "automatic", today: dayOf(5) }, 409);
  await pay({ type: "picked", day: dayOf(5) }, null);
  expect(sent.at(1)).toEqual(sent.at(0));
  // The confirmed answer releases the automatic day with the key.
  await pay({ type: "automatic", today: dayOf(6) }, null);
  expect(sent.at(2)?.day).toBe(dayOf(6));
  expect(sent.at(2)?.key).not.toBe(sent.at(0)?.key);
});

test("a dated request with a file repeats its key and its day for the same file", async () => {
  let sequence = 0;
  const state = createSubmitState(() => {
    sequence += 1;
    return `key-${sequence}`;
  });
  const sent: { key: string; day: string }[] = [];
  const pay = async (receipt: File, today: string) =>
    await runDatedSubmit({
      state,
      operation: "invoice-1",
      body: { receipt },
      day: { type: "automatic", today },
      send: async (_body, request) => {
        sent.push({
          key: request.headers["Idempotency-Key"],
          day: request.day,
        });
        return await Promise.resolve({ error: { status: 409 } });
      },
    });
  await pay(new File(["first"], "receipt.pdf"), dayOf(5));
  await pay(new File(["first"], "receipt.pdf"), dayOf(6));
  await pay(new File(["other"], "receipt.pdf"), dayOf(6));
  expect(sent.at(1)).toEqual(sent.at(0));
  expect(sent.at(2)?.day).toBe(dayOf(6));
  expect(sent.at(2)?.key).not.toBe(sent.at(0)?.key);
});
