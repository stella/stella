import { panic, Result } from "better-result";
import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import type { ChatConsultRequest } from "@stll/api-contract/chat-consult";
import {
  CHAT_CLOUD_RUN_TARGET,
  CHAT_LOCAL_RUN_APPROVAL_CEILINGS,
  CHAT_LOCAL_RUN_HARNESSES,
  chatCloudRunTarget,
  type ChatLocalRunApprovalCeiling,
  type ChatLocalRunTarget,
  type ChatRunPlace,
  chatRunPlaceOf,
  type ChatRunTarget,
  runsInPlace,
} from "@stll/api-contract/chat-run-target";
import {
  CHAT_RUN_MODE,
  type ChatRunMode,
} from "@stll/api-contract/chat-turn-request";
import {
  DESKTOP_RUNNER_APPROVAL_MODES,
  DESKTOP_RUNNER_REASONING_EFFORTS,
  type DesktopRunnerApprovalMode,
} from "@stll/api-contract/desktop-runner";
import { assertProperty } from "@stll/property-testing";

import { queuedSendBody } from "@/api/handlers/chat/queue/chat-queue-drain";
import { createSafeId } from "@/api/lib/branded-types";
import {
  acceptedQueuedLevel,
  editedQueuedPlace,
  queuedTurnRunTarget,
} from "@/api/lib/chat/run-target";

const LEVELS = DESKTOP_RUNNER_APPROVAL_MODES;
const rank = (level: DesktopRunnerApprovalMode) => LEVELS.indexOf(level);

const levelArb = fc.constantFrom(...LEVELS);

const FOLDER_DESKTOP = "018f0000-0000-7000-8000-0000000000d1";
const FOLDER = {
  desktopId: FOLDER_DESKTOP,
  linkId: "018f0000-0000-7000-8000-0000000000d2",
  name: "Lease",
} as const;
const DEFAULT_MODEL = "model-default";

const cloudArb = levelArb.map((level) => chatCloudRunTarget(level));
const localArb: fc.Arbitrary<ChatLocalRunTarget> = fc
  .record({
    harness: fc.constantFrom(...CHAT_LOCAL_RUN_HARNESSES),
    model: fc.constantFrom("model-a", "model-b"),
    approvals: levelArb,
    reasoningEffort: fc.constantFrom(null, ...DESKTOP_RUNNER_REASONING_EFFORTS),
    inFolder: fc.boolean(),
  })
  .map(({ inFolder, ...target }) => ({
    kind: "local",
    ...target,
    ...(inFolder ? { folder: FOLDER } : {}),
  }));
const targetArb: fc.Arbitrary<ChatRunTarget> = fc.oneof(cloudArb, localArb);

/** What the client queued: the web names a target, the phone shows a place. */
type Queued = {
  runTarget?: ChatRunTarget | undefined;
  shownPlace?: ChatRunPlace | undefined;
  consult?: ChatConsultRequest;
  runMode?: ChatRunMode;
};
const CONSULT: ChatConsultRequest = {
  workers: [
    { kind: "local", harness: "claude-code", modelId: "claude-sonnet-4-6" },
    { kind: "local", harness: "codex", modelId: "gpt-5-codex" },
  ],
};
const queuedArb: fc.Arbitrary<Queued> = fc
  .tuple(
    fc.oneof(
      targetArb.map((runTarget): Queued => ({ runTarget })),
      targetArb.map((shown): Queued => ({ shownPlace: chatRunPlaceOf(shown) })),
      targetArb.map((runTarget): Queued => ({
        runTarget,
        shownPlace: chatRunPlaceOf(runTarget),
      })),
      fc.constant<Queued>({}),
    ),
    fc.constantFrom<Queued>(
      {},
      {},
      { consult: CONSULT },
      { runMode: CHAT_RUN_MODE.agent },
    ),
  )
  .map(([where, what]) => ({ ...where, ...what }));

/** Whether the send is neither a consult nor an agent sandbox run. */
const isPlain = ({ consult, runMode }: Queued): boolean =>
  consult === undefined && runMode === undefined;

/** The levels an agent offers; null while its computer does not report it. */
type Offered = DesktopRunnerApprovalMode[] | null;

/** What a queued message meets: its thread, the limit, the agents' levels. */
type Settings = {
  thread: ChatRunTarget;
  limit: ChatLocalRunApprovalCeiling;
  /** On the computer the linked folder is on, and on the one used without. */
  offered: { folder: Offered; other: Offered };
};

const limitArb = fc.constantFrom(...CHAT_LOCAL_RUN_APPROVAL_CEILINGS);
const levelsArb = fc.option(fc.uniqueArray(levelArb, { minLength: 1 }), {
  nil: null,
});
const offeredArb = fc.record({ folder: levelsArb, other: levelsArb });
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

const offeredOn = (
  { offered }: Settings,
  desktopId: string | undefined,
): Offered => (desktopId === FOLDER_DESKTOP ? offered.folder : offered.other);

/** The level a message is stored at; null for a row stored without one. */
type Accepted = DesktopRunnerApprovalMode | null;

const acceptedAs = ({ shownPlace, ...send }: Queued, at: Settings) =>
  acceptedQueuedLevel({ limit: at.limit, send, shownPlace, thread: at.thread });

const place = async (
  { shownPlace, ...send }: Queued,
  accepted: Accepted,
  settings: Settings,
) =>
  await queuedTurnRunTarget({
    accepted,
    readAgentOnComputer: async ({ desktopId, harness }) =>
      await Promise.resolve(
        Result.ok({
          type: "found",
          // Another model than any message names: it keeps its own.
          agent: {
            kind: "local",
            harness,
            model: DEFAULT_MODEL,
            reasoningEffort: null,
          },
          approvalModes: offeredOn(settings, desktopId),
        }),
      ),
    readApprovalCeiling: async () =>
      await Promise.resolve(Result.ok(settings.limit)),
    send,
    shownPlace,
    thread: settings.thread,
  });

/** Where the message goes with these settings, and the levels none of which it
 *  may exceed: of when it was queued and of when it runs. */
const expectedOf = (
  { consult, runMode, runTarget, shownPlace }: Queued,
  { limit, thread }: Settings,
): { target: ChatRunTarget; within: DesktopRunnerApprovalMode[] } => {
  if (runTarget !== undefined) {
    return {
      target: runTarget,
      within: [
        runTarget.approvals,
        thread.approvals,
        limit,
        ...(runsInPlace(thread, chatRunPlaceOf(runTarget))
          ? []
          : ["ask" as const]),
      ],
    };
  }
  if (consult !== undefined || runMode === CHAT_RUN_MODE.agent) {
    return {
      target: CHAT_CLOUD_RUN_TARGET,
      within: [
        thread.approvals,
        limit,
        ...(thread.kind === "cloud" ? [] : ["ask" as const]),
      ],
    };
  }
  if (shownPlace === undefined || runsInPlace(thread, shownPlace)) {
    return { target: thread, within: [thread.approvals, limit] };
  }
  return {
    target:
      shownPlace.kind === "cloud"
        ? CHAT_CLOUD_RUN_TARGET
        : {
            kind: "local",
            harness: shownPlace.harness,
            model: DEFAULT_MODEL,
            approvals: "ask",
            reasoningEffort: null,
          },
    within: [thread.approvals, limit, "ask"],
  };
};

test("a queued message runs in its place, at the highest level offered there within what it was accepted at, its chat's and the limit", async () => {
  await assertProperty(
    "a queued message runs in its place, at the highest level offered there within what it was accepted at, its chat's and the limit",
    fc.asyncProperty(
      queuedArb,
      fc.constantFrom("stored", "stored-without-level"),
      settingsArb,
      changesArb,
      changesArb,
      async (queued, row, queuedAt, whileQueued, whilePlacing) => {
        const sentAt = Math.min(
          ...expectedOf(queued, queuedAt).within.map(rank),
        );
        const accepted = acceptedAs(queued, queuedAt);
        expect(rank(accepted)).toBe(sentAt);
        const stored = row === "stored" ? accepted : null;
        const apply = (from: Settings, changes: typeof whileQueued) => {
          let now = from;
          for (const change of changes) {
            now = change(now);
          }
          return now;
        };
        const placedAt = apply(queuedAt, whileQueued);
        const acceptedAt = apply(placedAt, whilePlacing);
        const first = (await place(queued, stored, placedAt)).unwrap();
        // The send holds its placement to the limit, then to the thread under
        // its lock. One that no longer holds is made again, with the settings
        // of then.
        const isKept =
          first.type === "placed" &&
          rank(first.placement.runTarget.approvals) <= rank(acceptedAt.limit) &&
          first.placement.matchesThread(acceptedAt.thread);
        const at = isKept ? placedAt : acceptedAt;
        const placed = isKept
          ? first
          : (await place(queued, stored, acceptedAt)).unwrap();

        const { target, within } = expectedOf(queued, at);
        const most = Math.min(rank(stored ?? "ask"), ...within.map(rank));
        const offered =
          target.kind === "local"
            ? offeredOn(at, target.folder?.desktopId)
            : null;
        const level = LEVELS.findLast(
          (mode) =>
            rank(mode) <= most && (offered === null || offered.includes(mode)),
        );
        if (level === undefined) {
          expect(placed).toEqual({ type: "no-level" });
          return;
        }
        const { placement } =
          placed.type === "placed" ? placed : panic("A level is offered");
        expect(placement.runTarget).toEqual({ ...target, approvals: level });
        expect(placement.matchesThread(acceptedAt.thread)).toBe(true);
        expect(rank(level)).toBeLessThanOrEqual(
          Math.min(rank(acceptedAt.thread.approvals), rank(acceptedAt.limit)),
        );
        if (row === "stored") {
          expect(rank(level)).toBeLessThanOrEqual(sentAt);
        }
      },
    ),
  );
});

test("a queued message names nothing for its chat to store", async () => {
  await assertProperty(
    "a queued message names nothing for its chat to store",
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

/** A message or an edit, often one that shows a place and says nothing else. */
const saidArb: fc.Arbitrary<Queued> = fc.oneof(
  queuedArb,
  targetArb.map((shown): Queued => ({ shownPlace: chatRunPlaceOf(shown) })),
);

/** Whether an edit names no target yet shows an agent the row does not go to. */
const showsAnotherAgent = (stored: Queued, edited: Queued): boolean => {
  const { runTarget, shownPlace } = edited;
  if (
    runTarget !== undefined ||
    !isPlain(edited) ||
    shownPlace?.kind !== "local"
  ) {
    return false;
  }
  if (stored.runTarget !== undefined) {
    return !runsInPlace(stored.runTarget, shownPlace);
  }
  if (!isPlain(stored)) {
    return true;
  }
  return (
    stored.shownPlace !== undefined &&
    !(
      stored.shownPlace.kind === "local" &&
      stored.shownPlace.harness === shownPlace.harness
    )
  );
};

test("an edited message keeps the place it does not name again, and never runs above the level it was accepted at or any it was edited with", async () => {
  await assertProperty(
    "an edited message keeps the place it does not name again, and never runs above the level it was accepted at or any it was edited with",
    fc.asyncProperty(
      saidArb,
      fc.array(saidArb, { maxLength: 4 }),
      settingsArb,
      settingsArb,
      async (queued, edits, queuedAt, now) => {
        let row = queued;
        const sentAt = acceptedAs(queued, queuedAt);
        let accepted: Accepted = sentAt;
        const named = [queued.runTarget?.approvals];
        for (const edited of edits) {
          const before = row;
          const outcome = editedQueuedPlace({
            accepted,
            edited,
            stored: before,
          });
          if (outcome.type === "target-required") {
            // Only a target could say what the message may do there.
            expect(showsAnotherAgent(before, edited)).toBe(true);
            continue;
          }
          expect(showsAnotherAgent(before, edited)).toBe(false);
          row = { ...edited, ...outcome.place };
          expect(rank(outcome.accepted)).toBeLessThanOrEqual(rank(accepted));
          ({ accepted } = outcome);
          named.push(edited.runTarget?.approvals);
          expect(
            before.runTarget === undefined || row.runTarget !== undefined,
          ).toBe(true);
          if (
            edited.runTarget === undefined &&
            edited.shownPlace === undefined &&
            isPlain(edited)
          ) {
            if (before.runTarget !== undefined || isPlain(before)) {
              expect(row.runTarget).toEqual(before.runTarget);
              expect(row.shownPlace).toEqual(
                before.runTarget === undefined ? before.shownPlace : undefined,
              );
            } else {
              // A consult or sandbox run stays on stella without them.
              expect(row.runTarget?.kind).toBe("cloud");
            }
          }
        }
        const placed = (await place(row, accepted, now)).unwrap();
        if (placed.type === "placed") {
          const within = [
            now.thread.approvals,
            now.limit,
            sentAt,
            ...named.filter((level) => level !== undefined),
          ];
          expect(
            rank(placed.placement.runTarget.approvals),
          ).toBeLessThanOrEqual(Math.min(...within.map(rank)));
        }
      },
    ),
  );
});
