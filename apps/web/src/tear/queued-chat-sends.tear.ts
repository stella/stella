import {
  assert,
  type Choice,
  choice,
  expect,
  host,
  test,
} from "@anomaly/tear/mbt";

import {
  claimQueuedChatSend,
  findQueuedChatSend,
  queueChatSend,
  queuedChatSendStatus,
  settleQueuedChatSend,
  subscribeQueuedChatSend,
} from "../features/chat/queued-chat-sends";
import type { ChatThreadRef } from "../lib/chat-thread-ref";
import { toSafeId } from "../lib/safe-id";

type ThreadKey = "t1" | "t2";
type HtmlKey = "h1" | "h2";

const THREAD_KEYS: readonly ThreadKey[] = ["t1", "t2"];

const THREAD_REFS: Record<ThreadKey, ChatThreadRef> = {
  t1: { scope: "global", threadId: toSafeId<"chatThread">("tear-thread-1") },
  t2: { scope: "global", threadId: toSafeId<"chatThread">("tear-thread-2") },
};

const HTML_BODY: Record<HtmlKey, string> = {
  h1: "<p>Question one</p>",
  h2: "<p>Question two</p>",
};

/** A message asked for. Every ask that queues one has its own number. */
type Ask = { ask: number; html: HtmlKey };

type ExpectedEntry = Ask & {
  status: "queued" | "sending" | "refused";
  /** Asked while this one is being sent, and waits for it. */
  next: Ask | null;
};

type QueuedSendsHarness = {
  asks: number;
  claimsByAsk: Map<number, number>;
  mostClaimsForOneAsk: number;
  expected: Record<ThreadKey, ExpectedEntry | null>;
  /** The sends claimed and not yet settled. */
  openSends: Record<ThreadKey, number>;
  mostOpenSendsInOneThread: number;
  notifications: Record<ThreadKey, number>;
  expectedNotifications: Record<ThreadKey, number>;
  unexpectedClaims: number;
  unsubs: (() => void)[];
};

type Act =
  | { op: "queue"; thread: ThreadKey; html: HtmlKey }
  | { op: "claim"; thread: ThreadKey }
  | { op: "settle"; thread: ThreadKey; outcome: "sent" | "refused" };

type Reply = { op: Act["op"]; ok: boolean };

type Snap = {
  expected: Record<ThreadKey, ExpectedEntry | null>;
  actualStatus: Record<ThreadKey, ExpectedEntry["status"] | null>;
  mostClaimsForOneAsk: number;
  mostOpenSendsInOneThread: number;
  actualFoundForH1: ThreadKey | null;
  actualFoundForH2: ThreadKey | null;
  notifications: Record<ThreadKey, number>;
  expectedNotifications: Record<ThreadKey, number>;
  unexpectedClaims: number;
};

const threadKeyOfRef = (ref: ChatThreadRef | undefined): ThreadKey | null => {
  if (ref === undefined) {
    return null;
  }
  if (ref.threadId === THREAD_REFS.t1.threadId) {
    return "t1";
  }
  if (ref.threadId === THREAD_REFS.t2.threadId) {
    return "t2";
  }
  return null;
};

const resetGlobalStore = () => {
  for (const key of THREAD_KEYS) {
    const ref = THREAD_REFS[key];
    // Whatever a run left being sent ends; asked anew, the rest leaves too.
    settleQueuedChatSend(ref, "sent");
    queueChatSend(ref, "<p>Cleared</p>");
    claimQueuedChatSend(ref);
    settleQueuedChatSend(ref, "sent");
  }
};

const queuedSendsHost = host<QueuedSendsHarness, Act, Reply, Snap>({
  open: () => {
    resetGlobalStore();
    const h: QueuedSendsHarness = {
      asks: 0,
      claimsByAsk: new Map(),
      mostClaimsForOneAsk: 0,
      openSends: { t1: 0, t2: 0 },
      mostOpenSendsInOneThread: 0,
      expected: { t1: null, t2: null },
      notifications: { t1: 0, t2: 0 },
      expectedNotifications: { t1: 0, t2: 0 },
      unexpectedClaims: 0,
      unsubs: [],
    };
    for (const key of THREAD_KEYS) {
      h.unsubs.push(
        subscribeQueuedChatSend(THREAD_REFS[key], () => {
          h.notifications[key] += 1;
        }),
      );
    }
    return h;
  },
  act: (h, a) => {
    const ref = THREAD_REFS[a.thread];
    const current = h.expected[a.thread];

    if (a.op === "queue") {
      queueChatSend(ref, HTML_BODY[a.html]);
      if (current?.status !== "sending") {
        h.asks += 1;
        h.expected[a.thread] = {
          ask: h.asks,
          html: a.html,
          status: "queued",
          next: null,
        };
        h.expectedNotifications[a.thread] += 1;
        return { op: "queue", ok: true };
      }
      // Pressing again while the exact same message is in flight is a no-op.
      if (current.html !== a.html) {
        h.asks += 1;
        h.expected[a.thread] = {
          ...current,
          next: { ask: h.asks, html: a.html },
        };
      }
      return { op: "queue", ok: true };
    }

    if (a.op === "claim") {
      const claimed = claimQueuedChatSend(ref);
      if (claimed !== null && current !== null) {
        const claims = (h.claimsByAsk.get(current.ask) ?? 0) + 1;
        h.claimsByAsk.set(current.ask, claims);
        h.mostClaimsForOneAsk = Math.max(h.mostClaimsForOneAsk, claims);
        h.openSends[a.thread] += 1;
        h.mostOpenSendsInOneThread = Math.max(
          h.mostOpenSendsInOneThread,
          h.openSends[a.thread],
        );
      }
      if (current?.status === "queued") {
        if (claimed !== HTML_BODY[current.html]) {
          h.unexpectedClaims += 1;
        }
        h.expected[a.thread] = { ...current, status: "sending" };
      } else if (claimed !== null) {
        h.unexpectedClaims += 1;
      }
      return { op: "claim", ok: claimed !== null };
    }

    // Only a composer that claimed a message settles one.
    if (h.openSends[a.thread] === 0 || current?.status !== "sending") {
      return { op: "settle", ok: false };
    }
    settleQueuedChatSend(ref, a.outcome);
    h.openSends[a.thread] -= 1;
    if (current.next !== null) {
      // The one that waited can go now, and the thread's composers are told.
      h.expected[a.thread] = { ...current.next, status: "queued", next: null };
      h.expectedNotifications[a.thread] += 1;
      return { op: "settle", ok: true };
    }
    h.expected[a.thread] =
      a.outcome === "sent" ? null : { ...current, status: "refused" };
    return { op: "settle", ok: true };
  },
  observe: (h) => ({
    expected: {
      t1: h.expected.t1 === null ? null : { ...h.expected.t1 },
      t2: h.expected.t2 === null ? null : { ...h.expected.t2 },
    },
    actualStatus: {
      t1: queuedChatSendStatus(THREAD_REFS.t1) ?? null,
      t2: queuedChatSendStatus(THREAD_REFS.t2) ?? null,
    },
    mostClaimsForOneAsk: h.mostClaimsForOneAsk,
    mostOpenSendsInOneThread: h.mostOpenSendsInOneThread,
    actualFoundForH1: threadKeyOfRef(findQueuedChatSend(HTML_BODY.h1)),
    actualFoundForH2: threadKeyOfRef(findQueuedChatSend(HTML_BODY.h2)),
    notifications: { ...h.notifications },
    expectedNotifications: { ...h.expectedNotifications },
    unexpectedClaims: h.unexpectedClaims,
  }),
  close: (h) => {
    for (const unsub of h.unsubs) {
      unsub();
    }
    h.unsubs.length = 0;
    resetGlobalStore();
  },
});

export default test<
  Act,
  Record<string, never>,
  { sends: typeof queuedSendsHost }
>({
  id: "queued-chat-sends",
  maxSteps: 18,
  hosts: { sends: queuedSendsHost },
  state: () => ({}),
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "queue", thread: "t1", html: "h1" }, 3),
      choice<Act>({ op: "queue", thread: "t1", html: "h2" }, 2),
      choice<Act>({ op: "queue", thread: "t2", html: "h1" }, 2),
      choice<Act>({ op: "queue", thread: "t2", html: "h2" }, 2),
      choice<Act>({ op: "claim", thread: "t1" }, 3),
      choice<Act>({ op: "claim", thread: "t2" }, 2),
      ...THREAD_KEYS.flatMap((thread) => [
        choice<Act>({ op: "settle", thread, outcome: "sent" }, 2),
        choice<Act>({ op: "settle", thread, outcome: "refused" }, 2),
      ]),
    ];
  },
  act(w, a) {
    w.hosts.sends.send(a);
  },
  check(w) {
    const snap = w.snapshots.sends;

    // Every claim returns either the exact queued html or null when not queued.
    expect(snap.unexpectedClaims, "claim-matches-model").toEqual(0);
    assert(
      snap.mostClaimsForOneAsk <= 1,
      "one-claim-for-one-ask",
      `an ask was claimed ${snap.mostClaimsForOneAsk} times`,
    );
    assert(
      snap.mostOpenSendsInOneThread <= 1,
      "one-send-at-a-time",
      `${snap.mostOpenSendsInOneThread} messages of one thread were being sent`,
    );

    for (const key of THREAD_KEYS) {
      const exp = snap.expected[key];
      // An ask not yet sent is waiting, being sent or refused: never gone.
      expect(snap.actualStatus[key], `${key}-status-matches`).toEqual(
        exp?.status ?? null,
      );
      // Told once for every message that can be claimed: when it is asked, or
      // when the one it waited for is settled. A refusal alone tells nobody.
      expect(snap.notifications[key], `${key}-notifications-match`).toEqual(
        snap.expectedNotifications[key],
      );
    }

    // findQueuedChatSend discovers any thread holding that html, waiting behind another one included, and null if none holds it.
    for (const [html, found] of [
      ["h1", snap.actualFoundForH1],
      ["h2", snap.actualFoundForH2],
    ] as const) {
      const holders = THREAD_KEYS.filter(
        (k) =>
          snap.expected[k]?.html === html ||
          snap.expected[k]?.next?.html === html,
      );
      if (holders.length === 0) {
        expect(found, `${html}-not-found-when-absent`).toEqual(null);
      } else {
        assert(
          found !== null && holders.includes(found),
          `${html}-found-in-holding-thread`,
          `expected one of [${holders.join(",")}], got ${String(found)}`,
        );
      }
    }
  },
});
