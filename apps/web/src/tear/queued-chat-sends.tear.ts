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
  hasQueuedChatSend,
  queueChatSend,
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
  html: HtmlKey;
  status: "queued" | "sending";
};

type QueuedSendsHarness = {
  expected: Record<ThreadKey, ExpectedEntry | null>;
  notifications: Record<ThreadKey, number>;
  expectedNotifications: Record<ThreadKey, number>;
  unexpectedClaims: number;
  unsubs: (() => void)[];
};

type Act =
  | { op: "queue"; thread: ThreadKey; html: HtmlKey }
  | { op: "claim"; thread: ThreadKey }
  | { op: "settle"; thread: ThreadKey; outcome: "sent" | "not-sent" };

type Reply = { op: Act["op"]; ok: boolean };

type Snap = {
  expected: Record<ThreadKey, ExpectedEntry | null>;
  actualHasQueued: Record<ThreadKey, boolean>;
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
    claimQueuedChatSend(ref);
    settleQueuedChatSend(ref, "sent");
  }
};

const queuedSendsHost = host<QueuedSendsHarness, Act, Reply, Snap>({
  open: () => {
    resetGlobalStore();
    const h: QueuedSendsHarness = {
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
        h.expected[a.thread] = { html: a.html, status: "queued" };
        h.expectedNotifications[a.thread] += 1;
      }
      return { op: "queue", ok: true };
    }

    if (a.op === "claim") {
      const claimed = claimQueuedChatSend(ref);
      if (current?.status === "queued") {
        if (claimed !== HTML_BODY[current.html]) {
          h.unexpectedClaims += 1;
        }
        h.expected[a.thread] = { html: current.html, status: "sending" };
      } else if (claimed !== null) {
        h.unexpectedClaims += 1;
      }
      return { op: "claim", ok: claimed !== null };
    }

    settleQueuedChatSend(ref, a.outcome);
    if (current?.status === "sending") {
      if (a.outcome === "sent") {
        h.expected[a.thread] = null;
      } else {
        h.expected[a.thread] = { html: current.html, status: "queued" };
        h.expectedNotifications[a.thread] += 1;
      }
    }
    return { op: "settle", ok: current?.status === "sending" };
  },
  observe: (h) => ({
    expected: {
      t1: h.expected.t1 === null ? null : { ...h.expected.t1 },
      t2: h.expected.t2 === null ? null : { ...h.expected.t2 },
    },
    actualHasQueued: {
      t1: hasQueuedChatSend(THREAD_REFS.t1),
      t2: hasQueuedChatSend(THREAD_REFS.t2),
    },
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
      choice<Act>({ op: "settle", thread: "t1", outcome: "sent" }, 2),
      choice<Act>({ op: "settle", thread: "t1", outcome: "not-sent" }, 2),
      choice<Act>({ op: "settle", thread: "t2", outcome: "sent" }, 2),
      choice<Act>({ op: "settle", thread: "t2", outcome: "not-sent" }, 2),
    ];
  },
  act(w, a) {
    w.hosts.sends.send(a);
  },
  check(w) {
    const snap = w.snapshots.sends;

    // Every claim returns either the exact queued html or null when not queued.
    expect(snap.unexpectedClaims, "claim-matches-model").toEqual(0);

    for (const key of THREAD_KEYS) {
      const exp = snap.expected[key];
      expect(snap.actualHasQueued[key], `${key}-has-queued-matches`).toEqual(
        exp?.status === "queued",
      );
      expect(snap.notifications[key], `${key}-notifications-match`).toEqual(
        snap.expectedNotifications[key],
      );
    }

    // findQueuedChatSend discovers any thread currently holding that html (queued or sending), and null if none holds it.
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
