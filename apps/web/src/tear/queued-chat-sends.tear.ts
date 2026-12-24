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

type ExpectedEntry = {
  /** The ask this entry stands for: every one that queues a message has its own. */
  ask: number;
  html: HtmlKey;
  status: "queued" | "sending" | "refused";
};

/** A send under way, and the ask it was claimed for. */
type OpenClaim = {
  ask: number;
  claimed: NonNullable<ReturnType<typeof claimQueuedChatSend>>;
};

type QueuedSendsHarness = {
  asks: number;
  claimsByAsk: Map<number, number>;
  mostClaimsForOneAsk: number;
  expected: Record<ThreadKey, ExpectedEntry | null>;
  /** In the order they were claimed: a send may outlive the next one. */
  openClaims: Record<ThreadKey, OpenClaim[]>;
  notifications: Record<ThreadKey, number>;
  expectedNotifications: Record<ThreadKey, number>;
  unexpectedClaims: number;
  unsubs: (() => void)[];
};

type Act =
  | { op: "queue"; thread: ThreadKey; html: HtmlKey }
  | { op: "claim"; thread: ThreadKey }
  | {
      op: "settle";
      thread: ThreadKey;
      which: "oldest" | "newest";
      outcome: "sent" | "refused";
    };

type Reply = { op: Act["op"]; ok: boolean };

type Snap = {
  expected: Record<ThreadKey, ExpectedEntry | null>;
  actualStatus: Record<ThreadKey, ExpectedEntry["status"] | null>;
  mostClaimsForOneAsk: number;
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
    // Asked anew, so whatever a run left there can be claimed and leaves.
    queueChatSend(ref, "<p>Cleared</p>");
    const claimed = claimQueuedChatSend(ref);
    if (claimed !== null) {
      settleQueuedChatSend(claimed, "sent");
    }
  }
};

const queuedSendsHost = host<QueuedSendsHarness, Act, Reply, Snap>({
  open: () => {
    resetGlobalStore();
    const h: QueuedSendsHarness = {
      asks: 0,
      claimsByAsk: new Map(),
      mostClaimsForOneAsk: 0,
      openClaims: { t1: [], t2: [] },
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
      // Pressing again while the exact same message is in flight is a no-op.
      if (!(current?.status === "sending" && current.html === a.html)) {
        h.asks += 1;
        h.expected[a.thread] = { ask: h.asks, html: a.html, status: "queued" };
        h.expectedNotifications[a.thread] += 1;
      }
      return { op: "queue", ok: true };
    }

    if (a.op === "claim") {
      const claimed = claimQueuedChatSend(ref);
      if (claimed !== null && current !== null) {
        const claims = (h.claimsByAsk.get(current.ask) ?? 0) + 1;
        h.claimsByAsk.set(current.ask, claims);
        h.mostClaimsForOneAsk = Math.max(h.mostClaimsForOneAsk, claims);
        h.openClaims[a.thread].push({ ask: current.ask, claimed });
      }
      if (current?.status === "queued") {
        if (claimed?.html !== HTML_BODY[current.html]) {
          h.unexpectedClaims += 1;
        }
        h.expected[a.thread] = { ...current, status: "sending" };
      } else if (claimed !== null) {
        h.unexpectedClaims += 1;
      }
      return { op: "claim", ok: claimed !== null };
    }

    const claims = h.openClaims[a.thread];
    const claim = a.which === "oldest" ? claims.shift() : claims.pop();
    if (claim === undefined) {
      return { op: "settle", ok: false };
    }
    settleQueuedChatSend(claim.claimed, a.outcome);
    // One asked after it is another message: this send says nothing of it.
    if (current?.ask === claim.ask) {
      h.expected[a.thread] =
        a.outcome === "sent" ? null : { ...current, status: "refused" };
    }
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
        choice<Act>(
          { op: "settle", thread, which: "oldest", outcome: "sent" },
          1,
        ),
        choice<Act>(
          { op: "settle", thread, which: "oldest", outcome: "refused" },
          1,
        ),
        choice<Act>(
          { op: "settle", thread, which: "newest", outcome: "sent" },
          1,
        ),
        choice<Act>(
          { op: "settle", thread, which: "newest", outcome: "refused" },
          1,
        ),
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

    for (const key of THREAD_KEYS) {
      const exp = snap.expected[key];
      // An ask not yet sent is waiting, being sent or refused: never gone.
      expect(snap.actualStatus[key], `${key}-status-matches`).toEqual(
        exp?.status ?? null,
      );
      // Heard once for every ask, and for nothing else: a refusal is no ask.
      expect(snap.notifications[key], `${key}-notifications-match`).toEqual(
        snap.expectedNotifications[key],
      );
    }

    // findQueuedChatSend discovers any thread currently holding that html (queued, sending or refused), and null if none holds it.
    for (const [html, found] of [
      ["h1", snap.actualFoundForH1],
      ["h2", snap.actualFoundForH2],
    ] as const) {
      const holders = THREAD_KEYS.filter(
        (k) => snap.expected[k]?.html === html,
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
