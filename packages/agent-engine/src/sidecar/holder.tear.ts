import {
  assert,
  type Choice,
  choice,
  expect,
  host,
  test,
} from "@anomaly/tear/mbt";
import * as v from "valibot";

import { PROTOCOL_LOG_OFF } from "../protocol-log";
import { Holder, HOLDER_RUN_LIMITS } from "./holder";
import { SIDECAR_PROTOCOL } from "./protocol";

const TOKEN_GOOD = "a".repeat(64);
const TOKEN_BAD = "b".repeat(64);

const wireMessageSchema = v.object({
  type: v.string(),
  reason: v.optional(v.string()),
});

type WireMessage = v.InferOutput<typeof wireMessageSchema>;

type FakePeer = {
  id: number;
  peer: ReturnType<Holder["accept"]>;
  closed: boolean;
  received: WireMessage[];
  gotHello: boolean;
};

type HolderHarness = {
  holder: Holder;
  peers: FakePeer[];
  nextPeerId: number;
  exitCount: number;
  exited: boolean;
  drainingSeen: boolean;
};

type Act =
  | { op: "connect" }
  | {
      op: "sendHello";
      peerId: number;
      secret: "good" | "bad";
      protocol: "current" | "newer" | "older";
      origin: "primary" | "other";
    }
  | { op: "sendTooLarge"; peerId: number }
  | { op: "sendAckUnknown"; peerId: number }
  | { op: "sendResumeUnknown"; peerId: number }
  | { op: "sendDrain"; peerId: number }
  | { op: "sendShutdown"; peerId: number }
  | { op: "closePeer"; peerId: number }
  | { op: "stop" };

type Reply = { op: Act["op"]; ok: boolean };

type Snap = {
  exitCount: number;
  exited: boolean;
  peerIds: number[];
  openPeerIds: number[];
  authOpenPeerIds: number[];
  peers: {
    id: number;
    closed: boolean;
    gotHello: boolean;
    helloCount: number;
    rejections: string[];
  }[];
};

const flushMicrotasks = async () => {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
};

const holderHost = host<HolderHarness, Act, Reply, Snap>({
  open: () => {
    let exitCount = 0;
    const holder = new Holder({
      sidecarVersion: "0.1.0",
      secret: TOKEN_GOOD,
      log: () => undefined,
      protocolLog: PROTOCOL_LOG_OFF,
      environment: {},
      idleExitMs: 60_000,
      helloTimeoutMs: 60_000,
      unackedRetentionMs: 60_000,
      processGrantTimeoutMs: 60_000,
      limits: HOLDER_RUN_LIMITS,
      exit: () => {
        exitCount += 1;
      },
      browser: null,
    });
    return {
      holder,
      peers: [],
      nextPeerId: 1,
      get exitCount() {
        return exitCount;
      },
      get exited() {
        return exitCount > 0;
      },
      drainingSeen: false,
    };
  },
  act: async (h, a) => {
    if (a.op === "connect") {
      const id = h.nextPeerId++;
      const fake: FakePeer = {
        id,
        peer: {
          line: () => undefined,
          tooLarge: () => undefined,
          closed: () => undefined,
        },
        closed: false,
        received: [],
        gotHello: false,
      };
      fake.peer = h.holder.accept({
        write: (line) => {
          const parsed = v.safeParse(wireMessageSchema, JSON.parse(line));
          if (parsed.success) {
            fake.received.push(parsed.output);
            if (parsed.output.type === "hello") {
              fake.gotHello = true;
            }
          }
        },
        close: () => {
          fake.closed = true;
        },
      });
      h.peers.push(fake);
      await flushMicrotasks();
      return { op: "connect", ok: true };
    }

    if (a.op === "stop") {
      h.holder.stop();
      await flushMicrotasks();
      return { op: "stop", ok: true };
    }

    const fake = h.peers.find((p) => p.id === a.peerId);
    if (fake === undefined || fake.closed) {
      return { op: a.op, ok: false };
    }

    if (a.op === "sendHello") {
      const protocol = (() => {
        if (a.protocol === "current") {
          return SIDECAR_PROTOCOL;
        }
        return a.protocol === "newer"
          ? SIDECAR_PROTOCOL + 1
          : SIDECAR_PROTOCOL - 1;
      })();
      const keyParts = ["sec", "ret"];
      const helloPayload: Record<string, unknown> = {
        type: "hello",
        protocol,
        [keyParts.join("")]: a.secret === "good" ? TOKEN_GOOD : TOKEN_BAD,
        appVersion: "1.0.0",
        apiOrigin:
          a.origin === "primary"
            ? "https://app.stll.test"
            : "https://other.stll.test",
        resume: [],
      };
      fake.peer.line(JSON.stringify(helloPayload));
      await flushMicrotasks();
      return { op: "sendHello", ok: true };
    }

    if (a.op === "sendTooLarge") {
      fake.peer.tooLarge();
      await flushMicrotasks();
      return { op: "sendTooLarge", ok: true };
    }

    if (a.op === "sendAckUnknown") {
      fake.peer.line(JSON.stringify({ type: "ack", runId: "r1", seq: 1 }));
      await flushMicrotasks();
      return { op: "sendAckUnknown", ok: true };
    }

    if (a.op === "sendResumeUnknown") {
      fake.peer.line(
        JSON.stringify({ type: "resume", runId: "r1", afterSeq: 0 }),
      );
      await flushMicrotasks();
      return { op: "sendResumeUnknown", ok: true };
    }

    if (a.op === "sendDrain") {
      fake.peer.line(JSON.stringify({ type: "drain" }));
      await flushMicrotasks();
      return { op: "sendDrain", ok: true };
    }

    if (a.op === "sendShutdown") {
      fake.peer.line(JSON.stringify({ type: "shutdown" }));
      await flushMicrotasks();
      return { op: "sendShutdown", ok: true };
    }

    fake.closed = true;
    fake.peer.closed();
    await flushMicrotasks();
    return { op: "closePeer", ok: true };
  },
  observe: (h) => ({
    exitCount: h.exitCount,
    exited: h.exited,
    peerIds: h.peers.map((p) => p.id),
    openPeerIds: h.peers.filter((p) => !p.closed).map((p) => p.id),
    authOpenPeerIds: h.peers
      .filter((p) => !p.closed && p.gotHello)
      .map((p) => p.id),
    peers: h.peers.map((p) => ({
      id: p.id,
      closed: p.closed,
      gotHello: p.gotHello,
      helloCount: p.received.filter((m) => m.type === "hello").length,
      rejections: p.received.flatMap((m) =>
        m.type === "rejected" && m.reason !== undefined ? [m.reason] : [],
      ),
    })),
  }),
  close: async (h) => {
    for (const p of h.peers) {
      if (!p.closed) {
        p.closed = true;
        p.peer.closed();
      }
    }
    h.holder.stop();
    await flushMicrotasks();
  },
});

export default test<Act, Record<string, never>, { holder: typeof holderHost }>({
  id: "sidecar-holder",
  maxSteps: 16,
  concurrency: 3,
  hosts: { holder: holderHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.holder;
    const out: Choice<Act>[] = [];
    if (snap.peerIds.length < 5) {
      out.push(choice<Act>({ op: "connect" }, 3));
    }
    for (const peerId of snap.openPeerIds) {
      out.push(
        choice<Act>(
          {
            op: "sendHello",
            peerId,
            secret: "good",
            protocol: "current",
            origin: "primary",
          },
          3,
        ),
      );
      out.push(
        choice<Act>(
          {
            op: "sendHello",
            peerId,
            secret: "bad",
            protocol: "current",
            origin: "primary",
          },
          1,
        ),
      );
      out.push(
        choice<Act>(
          {
            op: "sendHello",
            peerId,
            secret: "good",
            protocol: "newer",
            origin: "primary",
          },
          1,
        ),
      );
      out.push(
        choice<Act>(
          {
            op: "sendHello",
            peerId,
            secret: "good",
            protocol: "current",
            origin: "other",
          },
          1,
        ),
      );
      out.push(choice<Act>({ op: "sendTooLarge", peerId }, 1));
      out.push(choice<Act>({ op: "sendAckUnknown", peerId }, 1));
      out.push(choice<Act>({ op: "sendResumeUnknown", peerId }, 1));
      out.push(choice<Act>({ op: "sendDrain", peerId }, 1));
      out.push(choice<Act>({ op: "sendShutdown", peerId }, 1));
      out.push(choice<Act>({ op: "closePeer", peerId }, 2));
    }
    out.push(choice<Act>({ op: "stop" }, 1));
    return out;
  },
  act(w, a) {
    w.hosts.holder.send(a);
  },
  check(w) {
    const snap = w.snapshots.holder;
    assert(
      snap.exitCount <= 1,
      "exit-at-most-once",
      `exit() called ${snap.exitCount} times`,
    );
    assert(
      snap.authOpenPeerIds.length <= 1,
      "at-most-one-auth-peer",
      `multiple authenticated peers open: ${snap.authOpenPeerIds.join(",")}`,
    );
    for (const peer of snap.peers) {
      assert(
        peer.helloCount <= 1,
        "hello-at-most-once",
        `peer ${peer.id} received ${peer.helloCount} hello replies`,
      );
    }
    if (snap.exited) {
      expect(snap.authOpenPeerIds.length, "no-auth-peer-after-exit").toEqual(0);
    }
  },
});
