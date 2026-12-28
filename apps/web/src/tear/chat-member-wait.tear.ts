import {
  assert,
  type Choice,
  choice,
  expect,
  host,
  test,
} from "@anomaly/tear/mbt";
import type { QueryClient } from "@tanstack/react-query";
import { panic } from "better-result";

import { CLOUD_CHAT_SURFACE } from "@/__fixtures__/chat-surface-context";
import { installMemberWaitStream } from "@/__fixtures__/member-wait-stream";
import { openMemberWaitKeys } from "@/components/chat/chat-ui-tools";
import {
  __resetChatRequestStateForTests,
  currentChatRuntime,
} from "@/features/chat/chat-runtime-registry";
import {
  answeredThread,
  buildThreadData,
  LOCAL_RUN_REQUEST_ID,
  MEMBER_WAITS,
  storedPausedMessages,
  streamMemberWait,
  TOOL_CALL_ID,
} from "@/features/chat/member-wait-test-fixtures";
import { createAppQueryClient } from "@/lib/react-query";

const readPoints = {
  before: "before",
  streaming: "streaming",
  confirmed: "confirmed",
} as const;
type Read = keyof typeof readPoints;
type Act =
  | { op: "pause"; kind: string }
  | { op: "deliver"; read: Read; surface: "page" | "inspector" }
  | { op: "answer"; surface: "page" | "inspector" };

const inspector = {
  ...CLOUD_CHAT_SURFACE,
  allowMissingThread: true,
  getContextMatterIds: () => [],
};

type Trial = {
  client: QueryClient;
  transport: ReturnType<typeof installMemberWaitStream>;
};

const startPage = async (kind: string, { client, transport }: Trial) => {
  const wait =
    MEMBER_WAITS.find((candidate) => candidate.kind === kind) ??
    panic("Unknown member wait");
  const page = await streamMemberWait(wait, client, transport);
  const live = page.runtime.getSnapshot();

  // Freeze each response at the point its read set out. Tear schedules
  // delivery, including redelivery after the answer from another device.
  const reads = {
    before: buildThreadData({
      readAt: page.previousReadAt,
      threadRevision: "revision-before",
    }),
    streaming: buildThreadData({
      readAt: page.streamingReadAt,
      threadRevision: "revision-streaming",
    }),
    confirmed: buildThreadData({
      lastActivityAt: "2026-07-08T10:00:00.000Z",
      messages: storedPausedMessages(live.messages, wait),
      threadRevision: "revision-paused",
    }),
  } satisfies Record<Read, ReturnType<typeof buildThreadData>>;
  return {
    ...page,
    reads,
    answer: answeredThread(),
    expectedKeys:
      wait.wait.type === "local-run-request"
        ? [`part:${TOOL_CALL_ID}`, `interrupt:${LOCAL_RUN_REQUEST_ID}`]
        : [`part:${TOOL_CALL_ID}`],
    shown: page.runtime,
  };
};

type Page = Awaited<ReturnType<typeof startPage>>;
type Harness = Trial & {
  page: Page | null;
};

type Snap = {
  ready: boolean;
  originalRuntime: boolean;
  current: boolean;
  expectedKeys: readonly string[];
  keys: readonly string[];
  answerVisible: boolean;
  userText: string | null;
  requests: number;
};

const registry = host<Harness, Act, Act["op"], Snap | null>({
  open: () => {
    __resetChatRequestStateForTests();
    return {
      client: createAppQueryClient(),
      // Own cleanup before the first async action can fail to return a page.
      transport: installMemberWaitStream(),
      page: null,
    };
  },
  act: async (h, action) => {
    switch (action.op) {
      case "pause":
        h.page = await startPage(action.kind, h);
        break;
      case "deliver": {
        const page = h.page ?? panic("Read before the member wait");
        page.shown = page.acquire(
          page.reads[action.read],
          action.surface === "inspector" ? inspector : undefined,
        );
        break;
      }
      case "answer": {
        const page = h.page ?? panic("Answer before the member wait");
        page.shown = page.acquire(
          page.answer,
          action.surface === "inspector" ? inspector : undefined,
        );
        break;
      }
      default:
        action satisfies never;
        return panic("Unknown chat read");
    }
    return action.op;
  },
  observe: ({ page }) => {
    if (page === null) {
      return null;
    }
    const live = page.shown.getSnapshot();
    const part = live.messages.at(-1)?.parts.at(0);
    const user = live.messages
      .find((message) => message.role === "user")
      ?.parts.at(0);
    return {
      ready: live.status === "ready" && !live.isLoading,
      originalRuntime: page.shown === page.runtime,
      current: currentChatRuntime(page.shown) === page.shown,
      expectedKeys: page.expectedKeys,
      userText: user?.type === "text" ? user.content : null,
      keys: openMemberWaitKeys(live),
      answerVisible:
        part?.type === "text" && part.content === "Answered on another device.",
      requests: page.requests.length,
    };
  },
  close: (h) => {
    h.transport.restore();
    h.client.clear();
    __resetChatRequestStateForTests();
  },
});

// Deliveries are serialized: each one is a synchronous registry acquisition.
// The reads themselves overlap the live stream and one another.
export default test<
  Act,
  { phase: "start" | "waiting" | "answered" },
  { registry: typeof registry }
>({
  id: "chat-member-wait",
  maxSteps: 14,
  hosts: { registry },
  state: () => ({ phase: "start" }),
  choices(w): Choice<Act>[] {
    if (w.state.phase === "start") {
      return MEMBER_WAITS.map(({ kind }) =>
        choice<Act>({ op: "pause", kind }, 1),
      );
    }
    const out = [choice<Act>({ op: "answer", surface: "page" }, 2)];
    for (const read of Object.values(readPoints)) {
      out.push(choice<Act>({ op: "deliver", read, surface: "page" }, 2));
      out.push(choice<Act>({ op: "deliver", read, surface: "inspector" }, 1));
    }
    out.push(choice<Act>({ op: "answer", surface: "inspector" }, 2));
    return out;
  },
  act(w, a) {
    if (a.op === "pause") {
      w.state.phase = "waiting";
    } else if (a.op === "answer") {
      w.state.phase = "answered";
    }
    w.hosts.registry.send(a);
  },
  check(w) {
    const snap = w.snapshots.registry;
    if (snap === null) {
      expect(w.state.phase, "pause-reached").toEqual("start");
      return;
    }
    assert(
      snap.ready && snap.expectedKeys.length > 0,
      "parked-turn",
      "expected a completed stream with a member wait",
    );
    if (w.state.phase === "waiting") {
      assert(
        snap.originalRuntime,
        "registry-ownership",
        "a pending wait was replaced",
      );
    }
    assert(
      snap.current,
      "held-runtime",
      "the displayed transcript lost its owner",
    );
    const answered = w.state.phase === "answered";
    if (answered) {
      assert(
        !snap.originalRuntime,
        "retired-wait",
        "the answered wait still owns the transcript",
      );
    }
    expect(snap.keys, "exact-member-waits").toEqual(
      answered ? [] : snap.expectedKeys,
    );
    expect(snap.answerVisible, "remote-answer-visible").toEqual(answered);
    expect(snap.userText, "original-request-retained").toEqual(
      "Draft the lease",
    );
    expect(snap.requests, "one-stream").toEqual(1);
  },
});
