import { createStore } from "zustand";

import { SubmissionFingerprint } from "@/lib/idempotency/submission-fingerprint";

export const createSubmitIntent = (createKey: () => string) => {
  const keys = new Map<string, string>();
  return {
    has: (fingerprint: string) => keys.has(fingerprint),
    request: (fingerprint = "") => {
      let key = keys.get(fingerprint);
      if (key === undefined) {
        key = createKey();
        keys.set(fingerprint, key);
      }
      return { headers: { "Idempotency-Key": key } };
    },
    complete: (completedKey: string) => {
      for (const [fingerprint, key] of keys) {
        if (key === completedKey) {
          keys.delete(fingerprint);
          return;
        }
      }
    },
    reset: () => keys.clear(),
  };
};

type SubmitIntent = ReturnType<typeof createSubmitIntent>;
type SubmitRequest = ReturnType<SubmitIntent["request"]>;

/** The day of a dated request: the person picked it, or the form filled in today. */
export type SubmitDay =
  { type: "picked"; day: string } | { type: "automatic"; today: string };

/** A dated request carries the day it is sent with beside its key. */
type DatedSubmitRequest = SubmitRequest & { day: string };

export type SubmitOptions<TBody> = { body: TBody; operation: string };

/** One attempt of a write: `request` carries the key that makes it repeatable. */
export type RepeatableSend<TBody, TResult, TRequest = SubmitRequest> = (
  body: TBody,
  request: TRequest,
) => Promise<TResult>;

export type DatedSend<TBody, TResult> = RepeatableSend<
  TBody,
  TResult,
  DatedSubmitRequest
>;

/**
 * Refuses a send that does not take its request. TypeScript lets a callback
 * leave out parameters, so the send would keep a key the server never sees. A
 * route that cannot repeat a request does not accept the key either: write to
 * it without a repeat-safe send, or declare the replay on its handler.
 */
export type TakesRequest<TSend extends (...args: never[]) => unknown> =
  2 extends Parameters<TSend>["length"]
    ? unknown
    : "a repeat-safe send takes its request and passes it on";

type FingerprintedSubmit = {
  fingerprint: SubmissionFingerprint;
  operation: string;
};

export type SubmitRunOptions<TBody, TResult> = SubmitOptions<TBody> & {
  request?: SubmitRequest | undefined;
  send: RepeatableSend<TBody, TResult>;
};

/** `body` leaves the day out; `send` writes `request.day` into it. */
export type DatedSubmitRunOptions<TBody, TResult> = SubmitOptions<TBody> & {
  day: SubmitDay;
  send: DatedSend<TBody, TResult>;
};

const isConfirmed = (result: unknown) =>
  !(
    typeof result === "object" &&
    result !== null &&
    "error" in result &&
    result.error !== null
  );

/** The day an automatic request was first sent with, and the key it has. */
type SentDay = { day: string; key: string };

/**
 * The requests that have no confirmed answer yet. A repeated request keeps its
 * key, and one dated automatically keeps the day it was first sent with.
 *
 * Only a confirmed answer to that request releases them. The server records no
 * refused request, yet a refusal answers one attempt: an earlier attempt can
 * still be unanswered, and a send of several steps may have recorded its first.
 * A refused request therefore keeps its key and its day too.
 */
export const createSubmitState = (createToken: () => string) => {
  const intents = new Map<string, SubmitIntent>();
  /** By `undatedRequest`; observable, because a form shows the day it sends. */
  const sentDays = createStore<ReadonlyMap<string, SentDay>>(() => new Map());

  return {
    /** The last attempt under each key, while it is on its way. */
    pending: new Map<string, Promise<void>>(),
    sentDays,
    intentOf: (operation: string) => intents.get(operation),
    undatedRequest: ({ fingerprint, operation }: FingerprintedSubmit) =>
      JSON.stringify([operation, fingerprint.value]),
    prepare: ({ fingerprint, operation }: FingerprintedSubmit) => {
      let intent = intents.get(operation);
      if (intent === undefined) {
        intent = createSubmitIntent(createToken);
        intents.set(operation, intent);
      }
      return { intent, request: intent.request(fingerprint.value) };
    },
    keepDay: (undated: string, sent: SentDay) =>
      sentDays.setState(
        (days) => (days.has(undated) ? days : new Map(days).set(undated, sent)),
        true,
      ),
    release: (intent: SubmitIntent | undefined, key: string) => {
      intent?.complete(key);
      const days = sentDays.getState();
      const kept = [...days].filter(([, sent]) => sent.key !== key);
      if (kept.length < days.size) {
        sentDays.setState(new Map(kept), true);
      }
    },
    reset: () => {
      intents.clear();
      sentDays.setState(new Map(), true);
    },
  };
};

type SubmitState = ReturnType<typeof createSubmitState>;

type DispatchOptions<TResult> = {
  state: SubmitState;
  intent: SubmitIntent | undefined;
  key: string;
  send: () => Promise<TResult>;
};

/** Overlapping attempts under one key are sent in submission order. */
const dispatchSubmit = async <TResult>({
  state,
  intent,
  key,
  send,
}: DispatchOptions<TResult>) => {
  const { pending } = state;
  const previous = pending.get(key);
  const execute = async () => {
    const result = await send();
    if (isConfirmed(result)) {
      state.release(intent, key);
    }
    return result;
  };
  const execution = previous === undefined ? execute() : previous.then(execute);
  const clear = (): void => {
    if (pending.get(key) === settled) {
      pending.delete(key);
    }
  };
  // Each execution reaches its caller; waiters only need its settlement to replay or retry.
  const settled = Promise.allSettled([execution]).then(clear);
  pending.set(key, settled);
  return await execution;
};

// The two runs are functions of the module and name `send` in their
// parameters, so the write coverage check can follow a caller's write. A
// submission without unread files is on its way before its run returns.

export const runSubmit = async <TBody, TResult>({
  state,
  body,
  operation,
  request,
  send,
}: SubmitRunOptions<TBody, TResult> & { state: SubmitState }) => {
  let prepared: { intent: SubmitIntent | undefined; request: SubmitRequest };
  if (request === undefined) {
    const read = SubmissionFingerprint.of(body);
    const fingerprint = read instanceof Promise ? await read : read;
    prepared = state.prepare({ fingerprint, operation });
  } else {
    prepared = { intent: state.intentOf(operation), request };
  }
  return await dispatchSubmit({
    state,
    intent: prepared.intent,
    key: prepared.request.headers["Idempotency-Key"],
    send: async () => await send(body, prepared.request),
  });
};

/** Inspect the same day and identity as a send without allocating a key. */
export const datedRequest = ({
  state,
  fingerprint,
  operation,
  day,
  sentDays = state.sentDays.getState(),
}: FingerprintedSubmit & {
  state: SubmitState;
  day: SubmitDay;
  sentDays?: ReadonlyMap<string, SentDay>;
}) => {
  const undated = state.undatedRequest({ fingerprint, operation });
  const sentDay =
    day.type === "picked" ? day.day : (sentDays.get(undated)?.day ?? day.today);
  const dated = fingerprint.onDay(sentDay);
  return {
    undated,
    sentDay,
    fingerprint: dated,
    unconfirmed: state.intentOf(operation)?.has(dated.value) ?? false,
  };
};

export const runDatedSubmit = async <TBody, TResult>({
  state,
  body,
  day,
  operation,
  send,
}: DatedSubmitRunOptions<TBody, TResult> & { state: SubmitState }) => {
  const read = SubmissionFingerprint.of(body);
  const fingerprint = read instanceof Promise ? await read : read;
  const {
    undated,
    sentDay,
    fingerprint: dated,
  } = datedRequest({ state, fingerprint, operation, day });
  // The key belongs to the whole request, so picking the day an automatic
  // request was sent with repeats that request.
  const { intent, request } = state.prepare({
    fingerprint: dated,
    operation,
  });
  const key = request.headers["Idempotency-Key"];
  if (day.type === "automatic") {
    state.keepDay(undated, { day: sentDay, key });
  }
  return await dispatchSubmit({
    state,
    intent,
    key,
    send: async () => await send(body, { ...request, day: sentDay }),
  });
};
