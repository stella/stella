import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  CHAT_LOCAL_FILES_UNDO_COMPUTER_REFUSALS,
  CHAT_LOCAL_FILES_UNDO_REFUSALS,
  CHAT_LOCAL_FILES_UNDO_SETTLED_STATES,
  CHAT_LOCAL_FILES_UNDO_STATES,
  type ChatLocalFilesUndo,
  type ChatLocalFilesUndoComputerRefusal,
  type ChatLocalFilesUndoFiles,
  type ChatLocalFilesUndoRead,
  type ChatLocalFilesUndoState,
} from "@stll/api-contract/chat-local-files-undo";

import {
  editDiffDecision,
  editRestartsConversation,
  editSubmitAction,
  followLocalFilesUndo,
  localFilesUndoPollMs,
  localFilesUndoProblemKey,
  type LocalFilesUndoRequested,
} from "@/features/chat/local-files-undo.logic";

const AVAILABLE: ChatLocalFilesUndoFiles = { type: "available" };

const SETTLED: ReadonlySet<ChatLocalFilesUndoState> = new Set(
  CHAT_LOCAL_FILES_UNDO_SETTLED_STATES,
);
/** The states the computer may still answer. */
const PENDING_STATES = CHAT_LOCAL_FILES_UNDO_STATES.filter(
  (state) => !SETTLED.has(state),
);

const undoIn = (
  state: ChatLocalFilesUndoState,
  reason: ChatLocalFilesUndoComputerRefusal | null = null,
): ChatLocalFilesUndo => ({ restoreId: "restore-1", state, reason });

const readOf = (
  files: ChatLocalFilesUndoFiles,
  undo: ChatLocalFilesUndo | null = null,
): ChatLocalFilesUndoRead => ({
  files,
  conversation: { type: "continues" },
  undo,
});

describe("the edit form's on-submit file decision", () => {
  test("submits directly until the read arrives, for cloud chats, and when unavailable or already restored", () => {
    expect(editSubmitAction(undefined)).toEqual({ type: "send" });
    expect(editSubmitAction(readOf({ type: "none" }))).toEqual({
      type: "send",
    });
    for (const reason of CHAT_LOCAL_FILES_UNDO_REFUSALS) {
      expect(editSubmitAction(readOf({ type: "unavailable", reason }))).toEqual(
        { type: "send" },
      );
    }
    expect(editSubmitAction(readOf(AVAILABLE, undoIn("restored")))).toEqual({
      type: "send",
    });
  });

  test("waits on a pending undo regardless of files availability", () => {
    for (const files of [
      AVAILABLE,
      { type: "unavailable", reason: "desktop_offline" } as const,
    ]) {
      for (const state of PENDING_STATES) {
        expect(editSubmitAction(readOf(files, undoIn(state)))).toEqual({
          type: "wait_pending_undo",
        });
      }
    }
  });

  test("checks the count-only diff when files are available and not yet restored", () => {
    expect(editSubmitAction(readOf(AVAILABLE))).toEqual({ type: "check_diff" });
    for (const ended of [undoIn("refused", "folder_busy"), undoIn("expired")]) {
      expect(editSubmitAction(readOf(AVAILABLE, ended))).toEqual({
        type: "check_diff",
      });
    }
  });

  test("diff decision submits immediately for 0 changes and prompts with count or safe null fallback otherwise", () => {
    expect(
      editDiffDecision(readOf({ type: "available", changedFileCount: 0 })),
    ).toEqual({ type: "send" });
    expect(
      editDiffDecision(readOf({ type: "available", changedFileCount: 3 })),
    ).toEqual({ type: "confirm", changedFileCount: 3 });
    expect(
      editDiffDecision(readOf({ type: "available", changedFileCount: null })),
    ).toEqual({ type: "confirm", changedFileCount: null });
    expect(editDiffDecision(readOf({ type: "available" }))).toEqual({
      type: "confirm",
      changedFileCount: null,
    });
    expect(
      editDiffDecision(
        readOf({ type: "unavailable", reason: "no_checkpoint" }),
      ),
    ).toEqual({ type: "send" });
    expect(
      editDiffDecision(
        readOf({ type: "available", changedFileCount: 2 }, undoIn("restored")),
      ),
    ).toEqual({ type: "send" });
  });

  test("maps every refusal and computer refusal to a distinct message key", () => {
    const refusalKeys = CHAT_LOCAL_FILES_UNDO_REFUSALS.map((reason) =>
      localFilesUndoProblemKey({ type: "refused", reason }),
    );
    expect(new Set(refusalKeys).size).toBe(
      CHAT_LOCAL_FILES_UNDO_REFUSALS.length,
    );

    const computerKeys = [...CHAT_LOCAL_FILES_UNDO_COMPUTER_REFUSALS, null].map(
      (reason) =>
        localFilesUndoProblemKey({ type: "computer-refused", reason }),
    );
    // A computer that names no reason reads as a failed undo.
    expect(new Set(computerKeys).size).toBe(
      CHAT_LOCAL_FILES_UNDO_COMPUTER_REFUSALS.length,
    );
    expect(
      localFilesUndoProblemKey({
        type: "computer-refused",
        reason: "not_newest",
      }),
    ).toBe("chat.localFilesUndo.computer.updateForEarlier");
    expect(localFilesUndoProblemKey({ type: "expired" })).toBe(
      "chat.localFilesUndo.expired",
    );
  });

  test("the agent starts over only when the read says the previous reply did not finish", () => {
    expect(editRestartsConversation(undefined)).toBe(false);
    expect(editRestartsConversation(readOf(AVAILABLE))).toBe(false);
    expect(
      editRestartsConversation({
        ...readOf({ type: "none" }),
        conversation: { type: "restarts", reason: "previous_not_finished" },
      }),
    ).toBe(true);
  });
});

describe("reading again while the read may change", () => {
  test("the reads land at a doubling pause from a second, capped at fifteen, and stop once settled", () => {
    const readsAt: number[] = [];
    let followedFor = 0;
    for (let reads = 0; reads < 8; reads += 1) {
      const pause = localFilesUndoPollMs({
        read: readOf(AVAILABLE, undoIn("sent")),
        pendingForMs: followedFor,
      });
      if (pause === false) {
        throw new TypeError("Expected a pending undo to be followed");
      }
      followedFor += pause;
      readsAt.push(followedFor);
    }
    expect(readsAt).toEqual([
      1000, 2000, 4000, 8000, 16_000, 31_000, 46_000, 61_000,
    ]);
    for (const state of CHAT_LOCAL_FILES_UNDO_SETTLED_STATES) {
      expect(
        localFilesUndoPollMs({
          read: readOf(AVAILABLE, undoIn(state)),
          pendingForMs: 1000,
        }),
      ).toBe(false);
    }
    expect(localFilesUndoPollMs({ read: undefined, pendingForMs: 0 })).toBe(
      false,
    );
  });

  test("a turn still ending is read again until the chat is idle; any other refusal is not", () => {
    expect(
      localFilesUndoPollMs({
        read: readOf({ type: "unavailable", reason: "thread_busy" }),
        pendingForMs: 0,
      }),
    ).toBe(1000);
    for (const reason of CHAT_LOCAL_FILES_UNDO_REFUSALS.filter(
      (refusal) => refusal !== "thread_busy",
    )) {
      expect(
        localFilesUndoPollMs({
          read: readOf({ type: "unavailable", reason }),
          pendingForMs: 0,
        }),
      ).toBe(false);
    }
  });
});

type FollowScript = {
  answer: LocalFilesUndoRequested;
  /** What each read answers, in order; `"fail"` is a failed read. */
  reads: (ChatLocalFilesUndoRead | "fail")[];
  /** The form closes before this wait (0-based); never by default. */
  closesAt?: number;
};

/** Follow an undo against scripted answers; what was asked, in order. */
const follow = async ({ answer, reads, closesAt }: FollowScript) => {
  const calls: string[] = [];
  const waits: number[] = [];
  let clock = 0;
  const end = await followLocalFilesUndo({
    request: async () => {
      calls.push("request");
      return await Promise.resolve(answer);
    },
    read: async () => {
      calls.push("read");
      const next = reads.shift();
      if (next === undefined) {
        throw new TypeError("Read more often than scripted");
      }
      return await Promise.resolve(
        next === "fail"
          ? Result.err(new TypeError("offline"))
          : Result.ok(next),
      );
    },
    wait: async (ms) => {
      if (closesAt === waits.length) {
        return await Promise.resolve(false);
      }
      waits.push(ms);
      clock += ms;
      return await Promise.resolve(true);
    },
    now: () => clock,
  });
  return { end, calls, waits };
};

describe("following an undo the form asked for", () => {
  test("a refused request ends at once with its reason and reads nothing", async () => {
    expect(
      await follow({
        answer: { type: "refused", reason: "desktop_offline" },
        reads: [],
      }),
    ).toEqual({
      end: { type: "refused", reason: "desktop_offline" },
      calls: ["request"],
      waits: [],
    });
  });

  test("an undo answered as done needs no read", async () => {
    expect(
      await follow({
        answer: { type: "accepted", undo: undoIn("restored") },
        reads: [],
      }),
    ).toEqual({ end: { type: "restored" }, calls: ["request"], waits: [] });
  });

  test("a pending undo is read at a growing pause until the computer answers, through a failed read", async () => {
    const { end, waits } = await follow({
      answer: { type: "accepted", undo: undoIn("queued") },
      reads: [
        readOf(AVAILABLE, undoIn("sent")),
        "fail",
        // The computer went away after it restored: the undo still counts.
        readOf(
          { type: "unavailable", reason: "desktop_offline" },
          undoIn("restored"),
        ),
      ],
    });
    expect(end).toEqual({ type: "restored" });
    expect(waits).toEqual([1000, 1000, 2000]);
  });

  test("an undo the computer refused or never got ends with why", async () => {
    expect(
      (
        await follow({
          answer: { type: "accepted", undo: undoIn("sent") },
          reads: [readOf(AVAILABLE, undoIn("refused", "folder_busy"))],
        })
      ).end,
    ).toEqual({ type: "computer-refused", reason: "folder_busy" });
    expect(
      (
        await follow({
          answer: { type: "accepted", undo: undoIn("queued") },
          reads: [readOf(AVAILABLE, undoIn("expired"))],
        })
      ).end,
    ).toEqual({ type: "expired" });
  });

  test("a read that lost the undo ends with the read's reason, or as expired", async () => {
    expect(
      (
        await follow({
          answer: { type: "accepted", undo: undoIn("queued") },
          reads: [readOf({ type: "unavailable", reason: "thread_busy" })],
        })
      ).end,
    ).toEqual({ type: "refused", reason: "thread_busy" });
    expect(
      (
        await follow({
          answer: { type: "accepted", undo: undoIn("queued") },
          reads: [readOf(AVAILABLE)],
        })
      ).end,
    ).toEqual({ type: "expired" });
  });

  test("a form that closed stops following and reads no more", async () => {
    expect(
      await follow({
        answer: { type: "accepted", undo: undoIn("queued") },
        reads: [readOf(AVAILABLE, undoIn("sent"))],
        closesAt: 1,
      }),
    ).toEqual({
      end: { type: "abandoned" },
      calls: ["request", "read"],
      waits: [1000],
    });
  });
});
