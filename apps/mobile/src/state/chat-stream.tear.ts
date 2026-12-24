import {
  assert,
  type Choice,
  choice,
  expect,
  host,
  test,
} from "@anomaly/tear/mbt";

import {
  CHAT_COMMAND_ID_HEADER,
  CHAT_COMMAND_MAX_RETRIES,
} from "@stll/api-contract/chat-command";
import type { ChatUndelivered } from "@stll/api-contract/chat-command";
import { createChatCommandLedger } from "@stll/api-contract/chat-command-ledger";
import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";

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

const COMMAND_ID = "cmd-stella-1";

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
  commandHeader: string | null;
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

type ChatStreamHarness = {
  controller: AbortController;
  aborted: boolean;
  abortedBeforeResponse: boolean;
  nextReqId: number;
  nextStreamId: number;
  nextEventNum: number;
  totalRequests: number;
  failedRequests: number;
  refusedRequests: number;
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
  | { op: "failFetch"; reqId: number }
  | { op: "respondStream"; reqId: number; turnId: string }
  | { op: "respondRefusal"; reqId: number; turnId: string | null }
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
  refusedRequests: number;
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

const flushMicrotasks = async () => {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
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
      aborted: false,
      abortedBeforeResponse: false,
      nextReqId: 1,
      nextStreamId: 1,
      nextEventNum: 1,
      totalRequests: 0,
      failedRequests: 0,
      refusedRequests: 0,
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
      const commandHeader = init.headers[CHAT_COMMAND_ID_HEADER] ?? null;
      if (commandHeader !== COMMAND_ID) {
        h.badCommandHeaders += 1;
      }
      return await new Promise<Response>((resolve, reject) => {
        const entry: PendingRequest = {
          reqId,
          commandHeader,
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

    const run = sendChatMessage({
      anonymized: false,
      commands: createChatCommandLedger({
        digest: async (content) => await Promise.resolve(content),
      }),
      fetch: fakeFetch,
      matterId: undefined,
      newMessageId: COMMAND_ID,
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
      onMessageId: () => undefined,
      onTurn: (turnId) => {
        h.turnIds.push(turnId);
      },
      runId: "run-1",
      signal: controller.signal,
      source: createSource(),
      text: "Review the contract",
      threadId: "thread-1",
    }).then((result) => {
      h.settled = true;
      h.outcome = result.isOk()
        ? { kind: "ok", value: result.value }
        : { kind: "err", error: result.error };
      return true;
    });
    h.trackedPromises.push(run);

    await flushMicrotasks();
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
      await flushMicrotasks();
      return { op: "abort", ok: true };
    }

    if (
      a.op === "failFetch" ||
      a.op === "respondStream" ||
      a.op === "respondRefusal"
    ) {
      const idx = h.pendingRequests.findIndex((r) => r.reqId === a.reqId);
      if (idx === -1) {
        return { op: a.op, ok: false };
      }
      const [req] = h.pendingRequests.splice(idx, 1);
      if (req === undefined) {
        return { op: a.op, ok: false };
      }
      if (a.op === "failFetch") {
        h.failedRequests += 1;
        req.reject(new TypeError("network lost"));
      } else if (a.op === "respondRefusal") {
        if (a.turnId === null) {
          h.refusedRequests += 1;
        }
        const res = new Response(JSON.stringify({ code: "conflict" }), {
          status: 409,
          headers: {
            "Content-Type": "application/json",
            ...(a.turnId === null
              ? {}
              : { [CHAT_RESPONSE_HEADER.turnId]: a.turnId }),
          },
        });
        req.resolve(res);
      } else {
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
      await flushMicrotasks();
      return { op: a.op, ok: true };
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
      await flushMicrotasks();
      return { op: "emitChunk", ok: true };
    }

    if (a.op === "closeStream") {
      stream.closed = true;
      stream.controller.close();
      await flushMicrotasks();
      return { op: "closeStream", ok: true };
    }

    stream.closed = true;
    stream.errored = true;
    stream.controller.error(new TypeError("stream dropped"));
    await flushMicrotasks();
    return { op: "errorStream", ok: true };
  },
  observe: (h) => ({
    aborted: h.aborted,
    abortedBeforeResponse: h.abortedBeforeResponse,
    totalRequests: h.totalRequests,
    failedRequests: h.failedRequests,
    refusedRequests: h.refusedRequests,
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
    for (const s of h.activeStreams) {
      if (!s.closed && !s.cancelled) {
        s.closed = true;
        s.controller.close();
      }
    }
    await flushMicrotasks();
  },
});

export default test<
  Act,
  Record<string, never>,
  { stream: typeof chatStreamHost }
>({
  id: "mobile-chat-stream",
  maxSteps: 14,
  concurrency: 2,
  hosts: { stream: chatStreamHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.stream;
    const out: Choice<Act>[] = [];
    for (const reqId of snap.pendingReqIds) {
      out.push(choice<Act>({ op: "failFetch", reqId }, 3));
      out.push(
        choice<Act>({ op: "respondStream", reqId, turnId: `turn-${reqId}` }, 3),
      );
      out.push(
        choice<Act>(
          { op: "respondRefusal", reqId, turnId: `turn-${reqId}` },
          2,
        ),
      );
      out.push(choice<Act>({ op: "respondRefusal", reqId, turnId: null }, 2));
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
      assert(
        undelivered !== "not_sent" ||
          snap.refusedRequests === snap.totalRequests,
        "not-sent-only-when-every-request-was-refused",
        `${snap.refusedRequests} of ${snap.totalRequests} requests were refused`,
      );
      assert(
        undelivered !== "unknown" || snap.refusedRequests < snap.totalRequests,
        "not-sent-once-every-request-was-refused",
        `all ${snap.totalRequests} requests were refused`,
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
