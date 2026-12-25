import { panic, Result } from "better-result";
import { expect, test } from "bun:test";
import fc from "fast-check";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import {
  CHAT_LOCAL_RUN_APPROVAL_CEILINGS,
  type ChatLocalRunApprovalCeiling,
  chatRunPlaceOf,
  type ChatRunTarget,
  runsInPlace,
} from "@stll/api-contract/chat-run-target";
import {
  DESKTOP_RUNNER_APPROVAL_MODES,
  type DesktopRunnerApprovalMode,
} from "@stll/api-contract/desktop-runner";
import { assertProperty } from "@stll/property-testing";

import { queuedSendBody } from "@/api/handlers/chat/queue/chat-queue-drain";
import { createSafeId } from "@/api/lib/branded-types";
import { queuedTurnRunTarget } from "@/api/lib/chat/run-target";

const LEVELS = DESKTOP_RUNNER_APPROVAL_MODES;
const rank = (level: DesktopRunnerApprovalMode) => LEVELS.indexOf(level);

const levelArb = fc.constantFrom(...LEVELS);
const targetArb: fc.Arbitrary<ChatRunTarget> = fc.oneof(
  fc.record({ kind: fc.constant("cloud" as const), approvals: levelArb }),
  fc.record({
    kind: fc.constant("local" as const),
    harness: fc.constantFrom("codex" as const, "claude-code" as const),
    model: fc.constantFrom("model-a", "model-b"),
    approvals: levelArb,
    reasoningEffort: fc.constant(null),
  }),
);

/** What a queued message meets: its thread, the limit, the agent's levels. */
type Settings = {
  thread: ChatRunTarget;
  limit: ChatLocalRunApprovalCeiling;
  /** Null while no computer reports the agent ready. */
  offered: DesktopRunnerApprovalMode[] | null;
};

const limitArb = fc.constantFrom(...CHAT_LOCAL_RUN_APPROVAL_CEILINGS);
const offeredArb = fc.option(fc.uniqueArray(levelArb, { minLength: 1 }), {
  nil: null,
});
const settingsArb: fc.Arbitrary<Settings> = fc.record({
  thread: targetArb,
  limit: limitArb,
  offered: offeredArb,
});
/** One change after the message was queued, in any order with others. */
const changeArb: fc.Arbitrary<(now: Settings) => Settings> = fc.oneof(
  targetArb.map((thread) => (now: Settings) => ({ ...now, thread })),
  levelArb.map((approvals) => (now: Settings) => ({
    ...now,
    thread: { ...now.thread, approvals },
  })),
  limitArb.map((limit) => (now: Settings) => ({ ...now, limit })),
  offeredArb.map((offered) => (now: Settings) => ({ ...now, offered })),
);
const changesArb = fc.array(changeArb, { maxLength: 4 });

const place = async (
  named: ChatRunTarget,
  { limit, offered, thread }: Settings,
) =>
  (
    await queuedTurnRunTarget({
      readAgentOnComputer: async (harness) =>
        await Promise.resolve(
          Result.ok({
            type: "found",
            // Another model than any message names: it keeps its own.
            agent: {
              kind: "local",
              harness,
              model: "model-default",
              reasoningEffort: null,
            },
            approvalModes: offered,
          }),
        ),
      readApprovalCeiling: async () => await Promise.resolve(Result.ok(limit)),
      send: { runTarget: named },
      shownPlace: undefined,
      thread,
    })
  ).unwrap();

test("a queued message runs in the place it names, at the lowest of its level, its chat's and the limit", async () => {
  await assertProperty(
    "queued-send-level: lowest of named, chat and limit",
    fc.asyncProperty(
      targetArb,
      settingsArb,
      changesArb,
      changesArb,
      async (named, queuedAt, whileQueued, whilePlacing) => {
        const apply = (from: Settings, changes: typeof whileQueued) => {
          let now = from;
          for (const change of changes) {
            now = change(now);
          }
          return now;
        };
        const placedAt = apply(queuedAt, whileQueued);
        const lockedAt = apply(placedAt, whilePlacing);
        const first = await place(named, placedAt);
        // Under the thread's lock a placement that no longer holds is made
        // again, with the settings of then.
        const isKept =
          first.type === "placed" &&
          first.placement.matchesThread(lockedAt.thread);
        const at = isKept ? placedAt : lockedAt;
        const placed = isKept ? first : await place(named, lockedAt);

        const isInPlace = runsInPlace(at.thread, chatRunPlaceOf(named));
        const most = Math.min(
          rank(named.approvals),
          rank(at.thread.approvals),
          rank(at.limit),
          ...(isInPlace ? [] : [rank("ask")]),
        );
        if (placed.type !== "placed") {
          expect(placed).toEqual({ type: "no-level" });
          expect(at.offered?.some((level) => rank(level) <= most)).toBe(false);
          return;
        }
        const { runTarget } = placed.placement;
        expect(placed.placement.matchesThread(lockedAt.thread)).toBe(true);
        expect(rank(runTarget.approvals)).toBeLessThanOrEqual(
          Math.min(most, rank(lockedAt.thread.approvals)),
        );
        expect({ ...runTarget, approvals: named.approvals }).toEqual(named);
        // Nothing lower than the rule asks for, unless the agent offers less.
        if (named.kind === "cloud" || at.offered === null) {
          expect(rank(runTarget.approvals)).toBe(most);
        }
      },
    ),
  );
});

test("a queued message names nothing for its chat to store", async () => {
  await assertProperty(
    "queued-send-level: stores no target",
    fc.asyncProperty(targetArb, async (named) => {
      const body = queuedSendBody(
        {
          sendMode: CHAT_SEND_MODE.rawOverride,
          message: {
            id: createSafeId<"chatMessage">(),
            role: "user",
            parts: [{ type: "text", content: "next" }],
          },
          runTarget: named,
          shownPlace: chatRunPlaceOf(named),
        },
        createSafeId<"chatThread">(),
      );
      const { forwardedProps } = body.success
        ? body.output
        : panic("The queued message is a valid send");
      await Promise.resolve();
      expect(forwardedProps).not.toHaveProperty("runTarget");
      expect(forwardedProps).not.toHaveProperty("shownPlace");
    }),
  );
});
