import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import type { ChatLocalRunDocument } from "@stll/api-contract/chat-local-run-document-call";

import { toSafeId } from "@/api/lib/branded-types";
import type {
  DocumentCallView,
  OpenedDocumentCall,
} from "@/api/lib/desktop-runner/document-calls";
import { createLocalRunBell } from "@/api/lib/desktop-runner/doorbell";
import { createRunDocumentCalls } from "@/api/mcp/run-document-calls";

const CALL_ID = "018f0000-0000-7000-8000-0000000000a1";
const RUN_ID = "run-1";

const DOCUMENT: ChatLocalRunDocument = {
  workspaceId: "018f0000-0000-7000-8000-000000000001",
  entityId: "018f0000-0000-7000-8000-000000000002",
  fileFieldId: "018f0000-0000-7000-8000-000000000003",
};

type SetupOptions = {
  /** Null once the run was told to stop. */
  document?: ChatLocalRunDocument | null;
  /** What opening finds first; the time after, it opens a new call. */
  found?:
    | { type: "left_behind"; callId: string; claimedAt: Date }
    | { type: "answered"; callId: string };
  /** What opening finds the time after; by default it opens a new call. */
  foundNext?: OpenedDocumentCall;
  isStored?: boolean;
};

/** One stored call that moves through `views`, a step on each read of it. */
const setup = (
  views: (DocumentCallView | null)[],
  {
    document = DOCUMENT,
    found,
    foundNext = { type: "opened", callId: CALL_ID },
    isStored = false,
  }: SetupOptions = {},
) => {
  const leftBehind: string[] = [];
  /** The decided call named each time the change was asked for. */
  const opens: (string | null)[] = [];
  let time = 0;
  let reads = 0;
  const closed: string[] = [];
  const calls = createRunDocumentCalls({
    control: {
      readRunDocument: async () => Result.ok(document),
      readPlacedSuggestions: async () =>
        Result.ok({ threadId: null, suggestionIds: [] }),
      openDocumentCall: async ({ decidedCallId }) => {
        opens.push(decidedCallId);
        return Result.ok(
          found !== undefined && opens.length === 1 ? found : foundNext,
        );
      },
      readDocumentCall: async () => {
        if (closed.length > 0) {
          return Result.ok({ type: "closed", declineReason: "view_only" });
        }
        const view = views[Math.min(reads, views.length - 1)];
        reads += 1;
        // Each read is a second after the last.
        time += 1000;
        return Result.ok(view ?? null);
      },
      closeLeftBehindDocumentCall: async (callId) => {
        leftBehind.push(callId);
        return Result.ok(undefined);
      },
      closeUnclaimedDocumentCall: async (callId) => {
        closed.push(callId);
        return Result.ok(undefined);
      },
    },
    runBell: createLocalRunBell(),
    owner: {
      organizationId: toSafeId<"organization">("org-1"),
      userId: toSafeId<"user">("user-1"),
    },
    runId: RUN_ID,
    nowMs: () => time,
    pollMs: 0,
    claimMs: 5000,
    answerMs: 5000,
  });
  const request = async (signal = new AbortController().signal) =>
    (
      await calls.request({
        toolName: "suggest_changes",
        args: {},
        allDecided: async () => Result.ok(true),
        mayBeStored: async () => Result.ok(isStored),
        signal,
      })
    ).unwrap();
  return { closed, leftBehind, opens, request };
};

const OPEN: DocumentCallView = { type: "open" };
const CLAIMED: DocumentCallView = {
  type: "claimed",
  claimedAt: new Date(0),
};

describe("a run's wait for the page that changes its document", () => {
  test("ends unclaimed, with the page's own reason, and leaves no call open", async () => {
    const { closed, request } = setup([OPEN]);
    expect(await request()).toEqual({
      type: "closed",
      declineReason: "view_only",
    });
    expect(closed).toEqual([CALL_ID]);
  });

  test("ends unconfirmed when a page took it and went silent, and keeps the call for its late answer", async () => {
    const { closed, request } = setup([OPEN, CLAIMED]);
    expect(await request()).toEqual({ type: "unconfirmed" });
    expect(closed).toEqual([]);
  });

  test("gives the page its full time from the claim on", async () => {
    const answered: DocumentCallView = {
      type: "answered",
      claimedAt: new Date(0),
      result: { ok: true },
      suggestionIds: [],
    };
    const { request } = setup([
      ...Array.from({ length: 4 }, () => OPEN),
      ...Array.from({ length: 4 }, () => CLAIMED),
      answered,
    ]);
    expect(await request()).toEqual(answered);
  });

  test("says that the run was stopped, not that the document is closed", async () => {
    const { request } = setup([OPEN], { document: null });
    expect(await request()).toEqual({ type: "run_unavailable" });
  });

  test("says that the run is gone when its call was deleted during the wait", async () => {
    for (const views of [[null], [OPEN, null], [OPEN, CLAIMED, null]]) {
      const { request } = setup(views, { document: null });
      expect(await request()).toEqual({ type: "run_unavailable" });
    }
  });

  test("says that the run is gone when an answered call was deleted before it was read", async () => {
    const { opens, request } = setup([null], {
      document: null,
      found: { type: "answered", callId: CALL_ID },
    });
    expect(await request()).toEqual({ type: "run_unavailable" });
    expect(opens).toHaveLength(1);
  });

  describe("after a page took the same change and left", () => {
    const found = {
      type: "left_behind",
      callId: "018f0000-0000-7000-8000-0000000000b2",
      claimedAt: new Date(0),
    } as const;
    const answered: DocumentCallView = {
      type: "answered",
      claimedAt: new Date(0),
      result: { ok: true },
      suggestionIds: [],
    };

    test("makes it anew when nothing of it was stored", async () => {
      const { leftBehind, request } = setup([answered], { found });
      expect(await request()).toEqual(answered);
      expect(leftBehind).toEqual([found.callId]);
    });

    test("leaves it alone when it may be stored", async () => {
      const { leftBehind, request } = setup([answered], {
        found,
        isStored: true,
      });
      expect(await request()).toEqual({ type: "unconfirmed" });
      expect(leftBehind).toEqual([]);
    });

    test("makes a decided change anew, past the call that was decided", async () => {
      const { opens, request } = setup([answered, CLAIMED, answered], {
        found: { type: "answered", callId: found.callId },
      });
      expect(await request()).toEqual(answered);
      expect(opens).toEqual([null, found.callId]);
    });

    test("takes the answer that came between the two looks", async () => {
      const { opens, request } = setup([answered], {
        found,
        foundNext: { type: "answered", callId: found.callId },
      });
      expect(await request()).toEqual(answered);
      expect(opens).toEqual([null, null]);
    });

    test("asks no third time when another page left it meanwhile", async () => {
      const { opens, request } = setup([answered], { found, foundNext: found });
      expect(await request()).toEqual({ type: "unconfirmed" });
      expect(opens).toHaveLength(2);
    });
  });

  test("ends when the run's request is gone", async () => {
    const { closed, request } = setup([OPEN]);
    expect((await request(AbortSignal.abort())).type).toBe("closed");
    expect(closed).toEqual([CALL_ID]);
  });
});
