import { assert, type Choice, choice, host, test } from "@anomaly/tear/mbt";
import { Result } from "better-result";

import {
  ChatReconnectError,
  type ChatResumeProbe,
  createDurableChatTransport,
} from "./durable-transport";

type ProbeOutcome =
  | { kind: "running"; runId: string }
  | { kind: "preparing" }
  | { kind: "transcript" }
  | { kind: "throw" };

type FetchOutcome =
  | { kind: "sse-done" }
  | { kind: "status"; status: 401 | 403 | 404 | 500 | 503 }
  | { kind: "json-preparing" }
  | { kind: "json-transcript" }
  | { kind: "network-error" };

type TransportHarness = {
  now: number;
  reconnecting: boolean;
  transcriptCalls: number;
  errors: { code: string | undefined; message: string }[];
  probeQueue: ProbeOutcome[];
  fetchQueue: FetchOutcome[];
  inFlight: boolean;
  lastOutcome: string;
  transport: ReturnType<typeof createDurableChatTransport>;
};

type Act =
  | { op: "queueProbe"; outcome: ProbeOutcome }
  | { op: "queueFetch"; outcome: FetchOutcome }
  | { op: "tick"; deltaMs: number }
  | { op: "joinRun"; runId: string; abortAfterWaits: number | null };

type Reply = { op: Act["op"]; outcome: string };

type Snap = {
  now: number;
  reconnecting: boolean;
  transcriptCalls: number;
  errorCount: number;
  inFlight: boolean;
  lastOutcome: string;
};

const sseFinishedBody = () =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close();
    },
  });

const transportHost = host<TransportHarness, Act, Reply, Snap>({
  open: () => {
    let now = 0;
    let reconnecting = false;
    let transcriptCalls = 0;
    const errors: { code: string | undefined; message: string }[] = [];
    const probeQueue: ProbeOutcome[] = [];
    const fetchQueue: FetchOutcome[] = [];

    const fetchClient = async () => {
      const next = fetchQueue.shift() ?? { kind: "sse-done" };
      if (next.kind === "network-error") {
        return await Promise.reject(
          new ChatReconnectError({ message: "network down" }),
        );
      }
      if (next.kind === "status") {
        return await Promise.resolve(
          new Response(null, { status: next.status }),
        );
      }
      if (next.kind === "json-preparing") {
        return await Promise.resolve(
          new Response(JSON.stringify({ type: "preparing", turnId: "t1" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      if (next.kind === "json-transcript") {
        return await Promise.resolve(
          new Response(JSON.stringify({ type: "transcript", turnId: "t1" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return await Promise.resolve(
        new Response(sseFinishedBody(), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
      );
    };
    fetchClient.preconnect = () => undefined;

    const transport = createDurableChatTransport({
      initialMessages: [],
      initialTurn: { type: "active" },
      threadId: "thread-1",
      joinUrl: () => "https://api.stll.test/v1/chat/rejoin",
      sendUrl: "https://api.stll.test/v1/chat/send",
      onReconnectChange: (value) => {
        reconnecting = value;
      },
      onTranscript: () => {
        transcriptCalls += 1;
      },
      onError: (err) => {
        errors.push({ code: err.code, message: err.message });
      },
      random: () => 0.5,
      now: () => now,
      wait: async (delay, signal) => {
        if (signal?.aborted) {
          await Promise.reject(
            new ChatReconnectError({
              message: "Chat reconnect aborted.",
              cause: signal.reason,
            }),
          );
          return;
        }
        now += delay;
        await Promise.resolve();
      },
      probe: async (): Promise<ChatResumeProbe> => {
        const next = probeQueue.shift() ?? { kind: "transcript" };
        if (next.kind === "throw") {
          return await Promise.reject(
            new ChatReconnectError({ message: "probe failed" }),
          );
        }
        if (next.kind === "preparing") {
          return await Promise.resolve({ type: "preparing", turnId: "t1" });
        }
        if (next.kind === "running") {
          return await Promise.resolve({
            type: "running",
            turnId: "t1",
            runId: next.runId,
          });
        }
        return await Promise.resolve({
          type: "transcript",
          turnId: "t1",
        });
      },
      fetchClient,
    });

    return {
      get now() {
        return now;
      },
      set now(value: number) {
        now = value;
      },
      get reconnecting() {
        return reconnecting;
      },
      get transcriptCalls() {
        return transcriptCalls;
      },
      errors,
      probeQueue,
      fetchQueue,
      inFlight: false,
      lastOutcome: "none",
      transport,
    };
  },
  act: async (h, a) => {
    if (a.op === "queueProbe") {
      h.probeQueue.push(a.outcome);
      return { op: "queueProbe", outcome: a.outcome.kind };
    }
    if (a.op === "queueFetch") {
      h.fetchQueue.push(a.outcome);
      return { op: "queueFetch", outcome: a.outcome.kind };
    }
    if (a.op === "tick") {
      h.now += a.deltaMs;
      return { op: "tick", outcome: String(h.now) };
    }

    h.inFlight = true;
    const controller = new AbortController();
    if (a.abortAfterWaits === 0) {
      controller.abort("user-cancelled");
    }
    const outcome = await Result.tryPromise({
      try: async () => {
        for await (const _chunk of h.transport.connection.joinRun(
          a.runId,
          controller.signal,
        )) {
          if (a.abortAfterWaits === 1) {
            controller.abort("mid-stream-cancelled");
          }
        }
      },
      catch: (cause) => cause,
    });
    h.lastOutcome = Result.isError(outcome) ? "threw" : "completed";
    h.inFlight = false;
    return { op: "joinRun", outcome: h.lastOutcome };
  },
  observe: (h) => ({
    now: h.now,
    reconnecting: h.reconnecting,
    transcriptCalls: h.transcriptCalls,
    errorCount: h.errors.length,
    inFlight: h.inFlight,
    lastOutcome: h.lastOutcome,
  }),
});

export default test<
  Act,
  Record<string, never>,
  { transport: typeof transportHost }
>({
  id: "durable-transport",
  maxSteps: 14,
  concurrency: 2,
  hosts: { transport: transportHost },
  state: () => ({}),
  choices(): Choice<Act>[] {
    return [
      choice<Act>(
        { op: "queueProbe", outcome: { kind: "running", runId: "run-1" } },
        3,
      ),
      choice<Act>(
        { op: "queueProbe", outcome: { kind: "running", runId: "run-2" } },
        1,
      ),
      choice<Act>({ op: "queueProbe", outcome: { kind: "preparing" } }, 2),
      choice<Act>({ op: "queueProbe", outcome: { kind: "transcript" } }, 2),
      choice<Act>({ op: "queueProbe", outcome: { kind: "throw" } }, 2),
      choice<Act>({ op: "queueFetch", outcome: { kind: "sse-done" } }, 2),
      choice<Act>(
        { op: "queueFetch", outcome: { kind: "status", status: 403 } },
        2,
      ),
      choice<Act>(
        { op: "queueFetch", outcome: { kind: "status", status: 503 } },
        2,
      ),
      choice<Act>({ op: "queueFetch", outcome: { kind: "json-preparing" } }, 1),
      choice<Act>(
        { op: "queueFetch", outcome: { kind: "json-transcript" } },
        1,
      ),
      choice<Act>({ op: "queueFetch", outcome: { kind: "network-error" } }, 2),
      choice<Act>({ op: "tick", deltaMs: 100_000 }, 2),
      choice<Act>({ op: "joinRun", runId: "run-1", abortAfterWaits: null }, 3),
      choice<Act>({ op: "joinRun", runId: "run-1", abortAfterWaits: 0 }, 1),
      choice<Act>({ op: "joinRun", runId: "run-1", abortAfterWaits: 1 }, 1),
    ];
  },
  act(w, a) {
    w.hosts.transport.send(a);
  },
  check(w) {
    const snap = w.snapshots.transport;
    if (!snap.inFlight) {
      assert(
        !snap.reconnecting,
        "reconnecting-cleared-at-rest",
        `reconnecting remained true after joinRun settled (lastOutcome=${snap.lastOutcome})`,
      );
    }
  },
});
