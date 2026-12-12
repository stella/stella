import {
  assert,
  type Choice,
  choice,
  expect,
  host,
  test,
} from "@anomaly/tear/mbt";
import { EventType, type StreamChunk } from "@tanstack/ai";

import { type ChunkCoalescer, createChunkCoalescer } from "./chunk-coalescer";

const MAX_DELTA_BYTES = 16;

type ScheduledTimer = {
  timerId: number;
  cancelled: boolean;
  fired: boolean;
  run: () => void;
};

type CoalescerHarness = {
  coalescer: ChunkCoalescer;
  nextTimerId: number;
  nextSeq: number;
  timers: ScheduledTimer[];
  pushed: StreamChunk[];
  emitted: StreamChunk[];
  oversizedDeltas: Set<string>;
  expectIdleAfterLastOp: boolean;
};

type Act =
  | {
      op: "pushText";
      messageId: "m1" | "m2";
      size: "small" | "large" | "multibyte" | "over";
    }
  | { op: "pushReasoning"; messageId: "m1" | "m2"; size: "small" | "large" }
  | { op: "pushBoundary" }
  | { op: "fireTimer"; timerId: number }
  | { op: "flush" };

type Reply = { op: Act["op"]; ok: boolean };

type Snap = {
  activeTimerIds: number[];
  pushed: StreamChunk[];
  emitted: StreamChunk[];
  oversizedDeltas: string[];
  expectIdleAfterLastOp: boolean;
};

const encoder = new TextEncoder();

const deltaFor = (
  seq: number,
  size: "small" | "large" | "multibyte" | "over",
): string => {
  if (size === "small") {
    return `a${seq}|`;
  }
  if (size === "multibyte") {
    // 2-byte UTF-8 diacritics: 6 chars, 9+ UTF-8 bytes.
    return `čářž${seq}|`;
  }
  if (size === "large") {
    return `bbbbbbbb${seq}|`;
  }
  // Exceeds MAX_DELTA_BYTES (16) on its own; must pass through unchanged.
  return `cccccccccccccccc${seq}|`;
};

const foldSegments = (
  chunks: readonly StreamChunk[],
): { kind: string; text: string }[] => {
  const out: { kind: string; text: string }[] = [];
  for (const chunk of chunks) {
    if (
      chunk.type === EventType.TEXT_MESSAGE_CONTENT ||
      chunk.type === EventType.REASONING_MESSAGE_CONTENT
    ) {
      const kind = `${chunk.type}:${chunk.messageId}`;
      const prev = out.at(-1);
      if (prev?.kind === kind) {
        prev.text += chunk.delta;
      } else {
        out.push({ kind, text: chunk.delta });
      }
    } else if (chunk.type === EventType.TOOL_CALL_START) {
      out.push({ kind: `tool:${chunk.toolCallId}`, text: "" });
    }
  }
  return out;
};

const coalescerHost = host<CoalescerHarness, Act, Reply, Snap>({
  open: () => {
    const state: Omit<CoalescerHarness, "coalescer"> = {
      nextTimerId: 1,
      nextSeq: 1,
      timers: [],
      pushed: [],
      emitted: [],
      oversizedDeltas: new Set(),
      expectIdleAfterLastOp: true,
    };

    const coalescer = createChunkCoalescer({
      maxDeltaBytes: MAX_DELTA_BYTES,
      windowMs: 150,
      emit: (chunk) => {
        state.emitted.push(chunk);
      },
      schedule: (run) => {
        const entry: ScheduledTimer = {
          timerId: state.nextTimerId++,
          cancelled: false,
          fired: false,
          run,
        };
        state.timers.push(entry);
        return () => {
          entry.cancelled = true;
        };
      },
    });

    return {
      coalescer,
      get nextTimerId() {
        return state.nextTimerId;
      },
      set nextTimerId(v: number) {
        state.nextTimerId = v;
      },
      get nextSeq() {
        return state.nextSeq;
      },
      set nextSeq(v: number) {
        state.nextSeq = v;
      },
      timers: state.timers,
      pushed: state.pushed,
      emitted: state.emitted,
      oversizedDeltas: state.oversizedDeltas,
      get expectIdleAfterLastOp() {
        return state.expectIdleAfterLastOp;
      },
      set expectIdleAfterLastOp(v: boolean) {
        state.expectIdleAfterLastOp = v;
      },
    };
  },
  act: (h, a) => {
    if (a.op === "pushText") {
      const seq = h.nextSeq++;
      const delta = deltaFor(seq, a.size);
      if (encoder.encode(delta).byteLength > MAX_DELTA_BYTES) {
        h.oversizedDeltas.add(delta);
      }
      const chunk: StreamChunk = {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: a.messageId,
        delta,
        timestamp: seq,
      };
      h.pushed.push(chunk);
      h.coalescer.push(chunk);
      h.expectIdleAfterLastOp = false;
      return { op: "pushText", ok: true };
    }

    if (a.op === "pushReasoning") {
      const seq = h.nextSeq++;
      const delta = deltaFor(seq, a.size);
      const chunk: StreamChunk = {
        type: EventType.REASONING_MESSAGE_CONTENT,
        messageId: a.messageId,
        delta,
        timestamp: seq,
      };
      h.pushed.push(chunk);
      h.coalescer.push(chunk);
      h.expectIdleAfterLastOp = false;
      return { op: "pushReasoning", ok: true };
    }

    if (a.op === "pushBoundary") {
      const seq = h.nextSeq++;
      const chunk: StreamChunk = {
        type: EventType.TOOL_CALL_START,
        toolCallId: `tc-${seq}`,
        toolCallName: "search",
        timestamp: seq,
      };
      h.pushed.push(chunk);
      h.coalescer.push(chunk);
      h.expectIdleAfterLastOp = true;
      return { op: "pushBoundary", ok: true };
    }

    if (a.op === "fireTimer") {
      const entry = h.timers.find(
        (t) => t.timerId === a.timerId && !t.cancelled && !t.fired,
      );
      if (entry === undefined) {
        return { op: "fireTimer", ok: false };
      }
      entry.fired = true;
      entry.run();
      h.expectIdleAfterLastOp = true;
      return { op: "fireTimer", ok: true };
    }

    h.coalescer.flush();
    h.expectIdleAfterLastOp = true;
    return { op: "flush", ok: true };
  },
  observe: (h) => ({
    activeTimerIds: h.timers
      .filter((t) => !t.cancelled && !t.fired)
      .map((t) => t.timerId),
    pushed: [...h.pushed],
    emitted: [...h.emitted],
    oversizedDeltas: [...h.oversizedDeltas],
    expectIdleAfterLastOp: h.expectIdleAfterLastOp,
  }),
});

export default test<
  Act,
  Record<string, never>,
  { coalescer: typeof coalescerHost }
>({
  id: "harness-chunk-coalescer",
  maxSteps: 18,
  hosts: { coalescer: coalescerHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.coalescer;
    const out: Choice<Act>[] = [
      choice<Act>({ op: "pushText", messageId: "m1", size: "small" }, 3),
      choice<Act>({ op: "pushText", messageId: "m1", size: "multibyte" }, 2),
      choice<Act>({ op: "pushText", messageId: "m1", size: "large" }, 3),
      choice<Act>({ op: "pushText", messageId: "m1", size: "over" }, 1),
      choice<Act>({ op: "pushText", messageId: "m2", size: "small" }, 2),
      choice<Act>({ op: "pushReasoning", messageId: "m1", size: "small" }, 2),
      choice<Act>({ op: "pushReasoning", messageId: "m2", size: "large" }, 1),
      choice<Act>({ op: "pushBoundary" }, 2),
      choice<Act>({ op: "flush" }, 2),
    ];
    for (const timerId of snap.activeTimerIds) {
      out.push(choice<Act>({ op: "fireTimer", timerId }, 2));
    }
    return out;
  },
  act(w, a) {
    w.hosts.coalescer.send(a);
  },
  check(w) {
    const snap = w.snapshots.coalescer;

    // Never schedule more than one coalescing timer at once.
    assert(
      snap.activeTimerIds.length <= 1,
      "at-most-one-coalesce-timer",
      `saw ${snap.activeTimerIds.length} active timers`,
    );

    // Every emitted content chunk respects MAX_DELTA_BYTES unless it is a standalone oversized input.
    const oversized = new Set(snap.oversizedDeltas);
    for (const chunk of snap.emitted) {
      if (
        chunk.type === EventType.TEXT_MESSAGE_CONTENT ||
        chunk.type === EventType.REASONING_MESSAGE_CONTENT
      ) {
        const bytes = encoder.encode(chunk.delta).byteLength;
        assert(
          bytes <= MAX_DELTA_BYTES || oversized.has(chunk.delta),
          "merged-delta-within-byte-cap",
          `emitted ${bytes} bytes exceeding cap ${MAX_DELTA_BYTES} for delta ${chunk.delta}`,
        );
      }
    }

    // Flush, timer expiry, and non-content boundaries must leave zero active timers.
    if (snap.expectIdleAfterLastOp) {
      expect(snap.activeTimerIds.length, "idle-has-no-leaked-timer").toEqual(0);
    }

    // When no timer is active (nothing held), emitted folds to the exact pushed sequence.
    if (snap.activeTimerIds.length === 0) {
      expect(
        foldSegments(snap.emitted),
        "stream-to-reload-parity-at-rest",
      ).toEqual(foldSegments(snap.pushed));
    }
  },
});
