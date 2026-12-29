import {
  assert,
  type Choice,
  choice,
  expect,
  host,
  test,
} from "@anomaly/tear/mbt";
import { panic } from "better-result";
import { setImmediate } from "node:timers/promises";

import {
  CHAT_COMMAND_ERROR_CODE,
  CHAT_COMMAND_ID_HEADER,
  CHAT_COMMAND_MAX_RETRIES,
} from "@stll/api-contract/chat-command";
import type { ChatUndelivered } from "@stll/api-contract/chat-command";
import { createChatCommandLedger } from "@stll/api-contract/chat-command-ledger";
import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";
import { CHAT_THREAD_EXPECTATION } from "@stll/api-contract/chat-thread-state";

import {
  createAccessTokenSource,
  createSessionStore,
  type StoredSession,
} from "@/connection/session";

import {
  sendChatMessage,
  type StreamBreak,
  type StreamEnd,
  type StreamFetch,
} from "./chat-stream";

const SESSION: StoredSession = {
  serverUrl: "https://app.stella.law",
  issuer: "https://app.stella.law/api/auth",
  clientId: "https://app.stella.law/v1/mcp/oauth/mobile-client-metadata.json",
  tokenEndpoint: "https://app.stella.law/api/auth/oauth2/token",
  resource: "https://app.stella.law/v1",
  signInId: "sign-in-1",
  refreshToken: "refresh-1",
  userId: "user-1",
};

type PendingRequest = {
  reqId: number;
  commandId: string;
  aborted: boolean;
  resolve: (response: Response) => void;
  reject: (error: Error) => void;
};

type ActiveStream = {
  streamId: number;
  reqId: number;
  turnId: string;
  controller: ReadableStreamDefaultController<Uint8Array>;
  closed: boolean;
  cancelled: boolean;
  errored: boolean;
  enqueuedEventIds: string[];
  enqueuedDeltas: string[];
};

/** What went out under one command id, over every try of the same words. */
type CommandTally = {
  sent: number;
  refused: number;
  /** The refusals the phone has read by the end of the try. */
  refusalsHeard: number;
};

/** A refusal whose body is still on its way. */
type HeldRefusal = {
  reqId: number;
  turnId: string | null;
  finish: () => void;
};

type ChatStreamHarness = {
  controller: AbortController;
  /** The phone says the same words, once more when the last try ended. */
  say: () => void;
  /** The hedges that wait for an answer. */
  waits: Set<() => void>;
  commandId: string | null;
  command: CommandTally;
  heldRefusals: HeldRefusal[];
  /** Requests the phone left before the server had decided them. */
  abandoned: { reqId: number; commandId: string }[];
  /** The turn of each command the server accepted, by its id. */
  receipts: Map<string, string>;
  /** The ids under which the server accepted what the person says now. */
  acceptedAs: Set<string>;
  aborted: boolean;
  abortedBeforeResponse: boolean;
  nextReqId: number;
  nextStreamId: number;
  nextEventNum: number;
  totalRequests: number;
  failedRequests: number;
  badCommandHeaders: number;
  pendingRequests: PendingRequest[];
  activeStreams: ActiveStream[];
  turnIds: string[];
  eventsBeforeTurn: number;
  deliveredEventIds: string[];
  deliveredDeltas: string[];
  settled: boolean;
  outcome:
    | { kind: "ok"; value: StreamEnd }
    | { kind: "err"; error: StreamBreak }
    | null;
  trackedPromises: Promise<unknown>[];
};

type Act =
  | { op: "sayAgain" }
  | { op: "stall" }
  | { op: "acceptAbandoned"; reqId: number }
  | { op: "failFetch"; reqId: number; accepted: boolean }
  | { op: "respondStream"; reqId: number; turnId: string }
  | {
      op: "respondRefusal";
      reqId: number;
      turnId: string | null;
      body: "whole" | "held";
    }
  | { op: "finishRefusal"; reqId: number }
  | { op: "emitChunk"; streamId: number; split: boolean }
  | { op: "closeStream"; streamId: number }
  | { op: "errorStream"; streamId: number }
  | { op: "abort" };

type Reply = { op: Act["op"]; ok: boolean };

type Snap = {
  aborted: boolean;
  abortedBeforeResponse: boolean;
  totalRequests: number;
  failedRequests: number;
  command: CommandTally;
  acceptedAs: string[];
  isWaiting: boolean;
  heldReqIds: number[];
  abandonedReqIds: number[];
  badCommandHeaders: number;
  pendingReqIds: number[];
  activeStreams: {
    streamId: number;
    reqId: number;
    turnId: string;
    closed: boolean;
    cancelled: boolean;
    errored: boolean;
    enqueuedEventIds: string[];
    enqueuedDeltas: string[];
  }[];
  turnIds: string[];
  eventsBeforeTurn: number;
  deliveredEventIds: string[];
  deliveredDeltas: string[];
  settled: boolean;
  outcome:
    | { kind: "ok"; lastEventId: string | undefined }
    | {
        kind: "err";
        lastEventId: string | undefined;
        status: number | undefined;
        undelivered: ChatUndelivered | null;
      }
    | null;
};

const encoder = new TextEncoder();

const summarizeOutcome = (
  outcome: ChatStreamHarness["outcome"],
): Snap["outcome"] => {
  if (outcome === null) {
    return null;
  }
  if (outcome.kind === "ok") {
    return { kind: "ok", lastEventId: outcome.value.lastEventId };
  }
  return {
    kind: "err",
    lastEventId: outcome.error.lastEventId,
    status:
      "status" in outcome.error.error ? outcome.error.error.status : undefined,
    undelivered: outcome.error.undelivered,
  };
};

const settleRequests = async () => {
  for (let turn = 0; turn < 8; turn += 1) {
    await setImmediate();
  }
};

const NOTHING_SENT: CommandTally = { sent: 0, refused: 0, refusalsHeard: 0 };

/** The server accepts a request's command, unless it did before: the turn the
 *  command is in from then on. */
const acceptCommand = (
  { acceptedAs, receipts }: ChatStreamHarness,
  { commandId, turnId }: { commandId: string; turnId: string },
): { isReplay: boolean; turnId: string } => {
  const receipt = receipts.get(commandId);
  if (receipt !== undefined) {
    return { isReplay: true, turnId: receipt };
  }
  receipts.set(commandId, turnId);
  acceptedAs.add(commandId);
  return { isReplay: false, turnId };
};

type RefusalOptions = {
  body: "whole" | "held";
  code: string;
  turnId: string | null;
};

/** A refusal of `req`, whose body may stay on its way for a while. */
const refusalOf = (
  h: ChatStreamHarness,
  { reqId }: PendingRequest,
  { body, code, turnId }: RefusalOptions,
): Response => {
  const envelope = JSON.stringify({ code });
  const init = {
    status: 409,
    headers: {
      "Content-Type": "application/json",
      ...(turnId === null ? {} : { [CHAT_RESPONSE_HEADER.turnId]: turnId }),
    },
  };
  if (body === "whole") {
    return new Response(envelope, init);
  }
  const held = new ReadableStream<Uint8Array>({
    start: (streamController) => {
      h.heldRefusals.push({
        reqId,
        turnId,
        finish: () => {
          streamController.enqueue(encoder.encode(envelope));
          streamController.close();
        },
      });
    },
  });
  return new Response(held, init);
};

type RequestAct = Extract<
  Act,
  { op: "failFetch" | "respondStream" | "respondRefusal" }
>;

/** Settles a request that is on its way; false when it no longer is. */
const answerRequest = (h: ChatStreamHarness, a: RequestAct): boolean => {
  const idx = h.pendingRequests.findIndex((r) => r.reqId === a.reqId);
  if (idx === -1) {
    return false;
  }
  const [req] = h.pendingRequests.splice(idx, 1);
  if (req === undefined) {
    return false;
  }
  if (a.op === "failFetch") {
    h.failedRequests += 1;
    if (a.accepted) {
      acceptCommand(h, {
        commandId: req.commandId,
        turnId: `turn-${String(req.reqId)}`,
      });
    }
    req.reject(new TypeError("network lost"));
  } else if (a.op === "respondRefusal") {
    const { turnId } =
      a.turnId === null
        ? a
        : acceptCommand(h, { commandId: req.commandId, turnId: a.turnId });
    if (turnId === null) {
      h.command.refused += 1;
      h.command.refusalsHeard += a.body === "whole" ? 1 : 0;
    }
    req.resolve(refusalOf(h, req, { body: a.body, code: "conflict", turnId }));
  } else {
    const { isReplay, turnId } = acceptCommand(h, {
      commandId: req.commandId,
      turnId: a.turnId,
    });
    if (isReplay) {
      req.resolve(
        refusalOf(h, req, {
          body: "whole",
          code: CHAT_COMMAND_ERROR_CODE.replayed,
          turnId,
        }),
      );
      return true;
    }
    const streamId = h.nextStreamId++;
    let entry: ActiveStream | null = null;
    const body = new ReadableStream<Uint8Array>({
      start: (streamController) => {
        entry = {
          streamId,
          reqId: req.reqId,
          turnId: a.turnId,
          controller: streamController,
          closed: false,
          cancelled: false,
          errored: false,
          enqueuedEventIds: [],
          enqueuedDeltas: [],
        };
        h.activeStreams.push(entry);
      },
      cancel: () => {
        if (entry !== null) {
          entry.cancelled = true;
          entry.closed = true;
        }
      },
    });
    const res = new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream",
        [CHAT_RESPONSE_HEADER.turnId]: a.turnId,
      },
    });
    req.resolve(res);
  }
  return true;
};

const createSource = () => {
  const store = createSessionStore({
    read: async () => await Promise.resolve(SESSION),
    write: async () => await Promise.resolve(),
    prepareClear: async () => await Promise.resolve(),
    clear: async () => await Promise.resolve(),
  });
  return createAccessTokenSource({
    fetch: async () =>
      await Promise.resolve(
        Response.json({
          access_token: "access-1",
          expires_in: 3600,
          refresh_token: "refresh-2",
          token_type: "Bearer",
        }),
      ),
    initialAccess: { token: "access-0", expiresAt: Number.MAX_SAFE_INTEGER },
    now: () => 0,
    session: SESSION,
    store,
    generation: store.generation(),
  });
};

const chatStreamHost = host<ChatStreamHarness, Act, Reply, Snap>({
  open: async () => {
    const controller = new AbortController();
    const h: ChatStreamHarness = {
      controller,
      say: () => panic("The phone has said nothing yet"),
      waits: new Set(),
      commandId: null,
      command: { ...NOTHING_SENT },
      heldRefusals: [],
      abandoned: [],
      receipts: new Map(),
      acceptedAs: new Set(),
      aborted: false,
      abortedBeforeResponse: false,
      nextReqId: 1,
      nextStreamId: 1,
      nextEventNum: 1,
      totalRequests: 0,
      failedRequests: 0,
      badCommandHeaders: 0,
      pendingRequests: [],
      activeStreams: [],
      turnIds: [],
      eventsBeforeTurn: 0,
      deliveredEventIds: [],
      deliveredDeltas: [],
      settled: false,
      outcome: null,
      trackedPromises: [],
    };

    const fakeFetch: StreamFetch = async (_url, init) => {
      const reqId = h.nextReqId++;
      h.totalRequests += 1;
      h.command.sent += 1;
      const commandId =
        init.headers[CHAT_COMMAND_ID_HEADER] ??
        panic("A send that is no command");
      if (commandId !== h.commandId) {
        h.badCommandHeaders += 1;
      }
      return await new Promise<Response>((resolve, reject) => {
        const entry: PendingRequest = {
          reqId,
          commandId,
          aborted: init.signal.aborted,
          resolve,
          reject,
        };
        init.signal.addEventListener(
          "abort",
          () => {
            entry.aborted = true;
            const idx = h.pendingRequests.findIndex((r) => r.reqId === reqId);
            if (idx !== -1) {
              h.pendingRequests.splice(idx, 1);
              h.abandoned.push({ reqId, commandId });
              reject(new DOMException("Aborted", "AbortError"));
            }
          },
          { once: true },
        );
        if (init.signal.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        h.pendingRequests.push(entry);
      });
    };

    const commands = createChatCommandLedger({
      digest: async (content) => await Promise.resolve(content),
    });
    const source = createSource();
    let tries = 0;
    h.say = () => {
      tries += 1;
      h.deliveredDeltas = [];
      h.deliveredEventIds = [];
      h.eventsBeforeTurn = 0;
      h.failedRequests = 0;
      h.outcome = null;
      h.settled = false;
      h.totalRequests = 0;
      h.turnIds = [];
      // What the last try left unread it has given up by now.
      h.command.refusalsHeard = h.command.refused;
      const run = sendChatMessage({
        expectedThread: CHAT_THREAD_EXPECTATION.new,
        anonymized: false,
        commands,
        fetch: fakeFetch,
        matterId: undefined,
        newMessageId: `command-${String(tries)}`,
        onEvent: (event) => {
          if (h.turnIds.length === 0) {
            h.eventsBeforeTurn += 1;
          }
          if (event.type === "TEXT_MESSAGE_CONTENT") {
            h.deliveredDeltas.push(event.delta);
            if (event.delta.startsWith("d")) {
              h.deliveredEventIds.push(`ev-${event.delta.slice(1)}`);
            }
          }
        },
        onMessageId: (messageId) => {
          if (messageId !== h.commandId) {
            h.commandId = messageId;
            h.command = { ...NOTHING_SENT };
          }
        },
        onTurn: (turnId) => {
          h.turnIds.push(turnId);
          // The person sees it in the thread: the same words from now on say
          // it once more.
          h.acceptedAs.clear();
        },
        runId: "run-1",
        signal: controller.signal,
        source,
        text: "Review the contract",
        threadId: "thread-1",
        wait: async (_ms, signal) => {
          const { promise, resolve } = Promise.withResolvers<undefined>();
          const end = () => {
            h.waits.delete(end);
            resolve(undefined);
          };
          h.waits.add(end);
          signal.addEventListener("abort", end, { once: true });
          await promise;
        },
      }).then((result) => {
        h.settled = true;
        h.outcome = result.isOk()
          ? { kind: "ok", value: result.value }
          : { kind: "err", error: result.error };
        return true;
      });
      h.trackedPromises.push(run);
    };
    h.say();

    await settleRequests();
    return h;
  },
  act: async (h, a) => {
    if (a.op === "abort") {
      if (h.aborted) {
        return { op: "abort", ok: false };
      }
      if (h.turnIds.length === 0 && h.pendingRequests.length > 0) {
        h.abortedBeforeResponse = true;
      }
      h.aborted = true;
      h.controller.abort();
      for (const s of h.activeStreams) {
        if (!s.closed && !s.cancelled) {
          s.closed = true;
          s.errored = true;
          s.controller.error(new DOMException("Aborted", "AbortError"));
        }
      }
      await settleRequests();
      return { op: "abort", ok: true };
    }

    if (a.op === "sayAgain") {
      if (!h.settled || h.aborted) {
        return { op: a.op, ok: false };
      }
      h.say();
      await settleRequests();
      return { op: a.op, ok: true };
    }

    if (a.op === "stall") {
      for (const end of h.waits) {
        end();
      }
      await settleRequests();
      return { op: a.op, ok: true };
    }

    if (a.op === "acceptAbandoned") {
      const left = h.abandoned.find(({ reqId }) => reqId === a.reqId);
      if (left === undefined) {
        return { op: a.op, ok: false };
      }
      h.abandoned = h.abandoned.filter((request) => request !== left);
      acceptCommand(h, {
        commandId: left.commandId,
        turnId: `turn-${String(left.reqId)}`,
      });
      return { op: a.op, ok: true };
    }

    if (a.op === "finishRefusal") {
      const held = h.heldRefusals.find(({ reqId }) => reqId === a.reqId);
      if (held === undefined) {
        return { op: a.op, ok: false };
      }
      h.heldRefusals = h.heldRefusals.filter((refusal) => refusal !== held);
      if (held.turnId === null && !h.settled) {
        h.command.refusalsHeard += 1;
      }
      held.finish();
      await settleRequests();
      return { op: a.op, ok: true };
    }

    if (
      a.op === "failFetch" ||
      a.op === "respondStream" ||
      a.op === "respondRefusal"
    ) {
      const ok = answerRequest(h, a);
      await settleRequests();
      return { op: a.op, ok };
    }

    const stream = h.activeStreams.find(
      (s) => s.streamId === a.streamId && !s.closed && !s.cancelled,
    );
    if (stream === undefined) {
      return { op: a.op, ok: false };
    }

    if (a.op === "emitChunk") {
      const num = h.nextEventNum++;
      const eventId = `ev-${num}`;
      const delta = `d${num}`;
      const frame = `id: ${eventId}\ndata: ${JSON.stringify({
        type: "TEXT_MESSAGE_CONTENT",
        messageId: "m1",
        delta,
      })}\n\n`;
      stream.enqueuedEventIds.push(eventId);
      stream.enqueuedDeltas.push(delta);
      if (a.split) {
        const cut = Math.floor(frame.length / 2);
        stream.controller.enqueue(encoder.encode(frame.slice(0, cut)));
        stream.controller.enqueue(encoder.encode(frame.slice(cut)));
      } else {
        stream.controller.enqueue(encoder.encode(frame));
      }
      await settleRequests();
      return { op: "emitChunk", ok: true };
    }

    if (a.op === "closeStream") {
      stream.closed = true;
      stream.controller.close();
      await settleRequests();
      return { op: "closeStream", ok: true };
    }

    stream.closed = true;
    stream.errored = true;
    stream.controller.error(new TypeError("stream dropped"));
    await settleRequests();
    return { op: "errorStream", ok: true };
  },
  observe: (h) => ({
    aborted: h.aborted,
    abortedBeforeResponse: h.abortedBeforeResponse,
    totalRequests: h.totalRequests,
    failedRequests: h.failedRequests,
    command: { ...h.command },
    acceptedAs: [...h.acceptedAs],
    isWaiting: h.waits.size > 0,
    heldReqIds: h.heldRefusals.map(({ reqId }) => reqId),
    abandonedReqIds: h.abandoned.map(({ reqId }) => reqId),
    badCommandHeaders: h.badCommandHeaders,
    pendingReqIds: h.pendingRequests.map((r) => r.reqId),
    activeStreams: h.activeStreams.map((s) => ({
      streamId: s.streamId,
      reqId: s.reqId,
      turnId: s.turnId,
      closed: s.closed,
      cancelled: s.cancelled,
      errored: s.errored,
      enqueuedEventIds: [...s.enqueuedEventIds],
      enqueuedDeltas: [...s.enqueuedDeltas],
    })),
    turnIds: [...h.turnIds],
    eventsBeforeTurn: h.eventsBeforeTurn,
    deliveredEventIds: [...h.deliveredEventIds],
    deliveredDeltas: [...h.deliveredDeltas],
    settled: h.settled,
    outcome: summarizeOutcome(h.outcome),
  }),
  close: async (h) => {
    if (!h.aborted) {
      h.aborted = true;
      h.controller.abort();
    }
    for (const held of h.heldRefusals) {
      held.finish();
    }
    for (const s of h.activeStreams) {
      if (!s.closed && !s.cancelled) {
        s.closed = true;
        s.controller.close();
      }
    }
    await settleRequests();
  },
});

export default test<
  Act,
  Record<string, never>,
  { stream: typeof chatStreamHost }
>({
  id: "mobile-chat-stream",
  maxSteps: 20,
  concurrency: 2,
  hosts: { stream: chatStreamHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.stream;
    const out: Choice<Act>[] = [];
    if (snap.settled && !snap.aborted) {
      // Most of all the person says again what may not have arrived.
      const mayHaveArrived =
        snap.outcome?.kind === "err" && snap.outcome.undelivered === "unknown";
      out.push(choice<Act>({ op: "sayAgain" }, mayHaveArrived ? 12 : 2));
    }
    if (snap.isWaiting) {
      out.push(choice<Act>({ op: "stall" }, 8));
    }
    for (const reqId of snap.heldReqIds) {
      out.push(choice<Act>({ op: "finishRefusal", reqId }, 2));
    }
    for (const reqId of snap.abandonedReqIds) {
      out.push(choice<Act>({ op: "acceptAbandoned", reqId }, 2));
    }
    for (const reqId of snap.pendingReqIds) {
      out.push(
        choice<Act>({ op: "failFetch", reqId, accepted: false }, 2),
        choice<Act>({ op: "failFetch", reqId, accepted: true }, 1),
      );
      out.push(
        choice<Act>({ op: "respondStream", reqId, turnId: `turn-${reqId}` }, 3),
      );
      for (const body of ["whole", "held"] as const) {
        out.push(
          choice<Act>(
            { op: "respondRefusal", reqId, turnId: `turn-${reqId}`, body },
            1,
          ),
          choice<Act>({ op: "respondRefusal", reqId, turnId: null, body }, 2),
        );
      }
    }
    for (const s of snap.activeStreams) {
      if (!s.closed && !s.cancelled) {
        out.push(
          choice<Act>(
            { op: "emitChunk", streamId: s.streamId, split: false },
            3,
          ),
        );
        out.push(
          choice<Act>(
            { op: "emitChunk", streamId: s.streamId, split: true },
            2,
          ),
        );
        out.push(choice<Act>({ op: "closeStream", streamId: s.streamId }, 2));
        out.push(choice<Act>({ op: "errorStream", streamId: s.streamId }, 2));
      }
    }
    if (!snap.aborted && !snap.settled) {
      out.push(choice<Act>({ op: "abort" }, 1));
    }
    return out;
  },
  act(w, a) {
    w.hosts.stream.send(a);
  },
  check(w) {
    const snap = w.snapshots.stream;

    // Every hedged request carries the exact commandId header.
    expect(snap.badCommandHeaders, "command-id-preserved").toEqual(0);

    // Total fetch attempts stay within 1 + CHAT_COMMAND_MAX_RETRIES.
    assert(
      snap.totalRequests <= 1 + CHAT_COMMAND_MAX_RETRIES,
      "attempt-budget",
      `started ${snap.totalRequests} requests (max ${1 + CHAT_COMMAND_MAX_RETRIES})`,
    );

    // The same words, until the person sees them in the thread, are one
    // message, whichever attempt or try the server accepted.
    assert(
      snap.acceptedAs.length <= 1,
      "said-once-accepted-once",
      `the server accepted the words as ${snap.acceptedAs.join(" and ")}`,
    );

    // onTurn always precedes any onEvent.
    expect(snap.eventsBeforeTurn, "turn-before-events").toEqual(0);

    // onTurn fires at most once.
    assert(
      snap.turnIds.length <= 1,
      "at-most-one-turn",
      `onTurn fired ${snap.turnIds.length} times`,
    );

    if (snap.outcome?.kind === "err") {
      const { undelivered } = snap.outcome;
      const { refusalsHeard, refused, sent } = snap.command;
      assert(
        undelivered !== "not_sent" || refused === sent,
        "not-sent-only-when-every-request-was-refused",
        `${refused} of ${sent} requests were refused`,
      );
      assert(
        undelivered !== "unknown" || refusalsHeard < sent,
        "not-sent-once-every-request-was-refused",
        `all ${sent} requests were refused`,
      );
      assert(
        (undelivered === null) === snap.turnIds.length > 0,
        "delivered-once-a-turn-is-named",
        `undelivered is ${String(undelivered)} with ${snap.turnIds.length} turns named`,
      );
    }

    if (snap.settled && snap.outcome !== null) {
      const expectedLastId = snap.deliveredEventIds.at(-1);
      if (snap.abortedBeforeResponse) {
        expect(snap.outcome.kind, "abort-before-response-returns-ok").toEqual(
          "ok",
        );
        expect(
          snap.outcome.lastEventId,
          "abort-before-response-preserves-last-event-id",
        ).toEqual(expectedLastId);
      } else if (snap.aborted) {
        if (snap.outcome.kind === "ok") {
          expect(
            snap.outcome.lastEventId,
            "abort-preserves-last-event-id",
          ).toEqual(expectedLastId);
        }
      } else if (snap.outcome.kind === "ok") {
        expect(snap.outcome.lastEventId, "ok-preserves-last-event-id").toEqual(
          expectedLastId,
        );
        const winningTurn = snap.turnIds.at(0);
        const winningStream = snap.activeStreams.find(
          (s) => s.turnId === winningTurn && s.closed && !s.errored,
        );
        if (winningStream !== undefined) {
          expect(
            snap.deliveredDeltas,
            "normal-close-delivered-all-enqueued-deltas",
          ).toEqual(winningStream.enqueuedDeltas);
          expect(
            snap.outcome.lastEventId,
            "normal-close-matches-enqueued-last-id",
          ).toEqual(winningStream.enqueuedEventIds.at(-1));
        }
      } else {
        expect(snap.outcome.lastEventId, "err-preserves-last-event-id").toEqual(
          expectedLastId,
        );
      }

      if (
        !snap.aborted &&
        snap.failedRequests === 1 + CHAT_COMMAND_MAX_RETRIES &&
        snap.turnIds.length === 0
      ) {
        expect(snap.outcome.kind, "all-lost-returns-err").toEqual("err");
      }
    }
  },
});
