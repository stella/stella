import { panic } from "better-result";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, asc, desc, eq, sql } from "drizzle-orm";

import { INBOX_LIST } from "@stll/api-contract/inbox";
import type { InboxList } from "@stll/api-contract/inbox";
import {
  NOTIFICATION_ENTITY_TYPE,
  NOTIFICATION_KIND,
} from "@stll/api-contract/notifications";
import { SIGNAL_STATUS, SUGGESTION_KIND } from "@stll/api-contract/signals";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";

import {
  notifications,
  owedWork,
  SIGNAL_EVENT_TYPE,
  signalEvents,
  signals,
  workspaces,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { toNotificationListItem } from "@/api/handlers/notifications/read-model";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { toLiveNotification } from "@/api/lib/notifications/live-notifications";
import {
  inNotificationInbox,
  readNotificationItems,
} from "@/api/lib/notifications/notification-items";
import { signalEventWork } from "@/api/lib/signals/event-notifications";
import { withVisibleSignal } from "@/api/lib/signals/proofs/signal-visible-to";
import { transitionSignal } from "@/api/lib/signals/transition";
import type { SignalTransitionArgs } from "@/api/lib/signals/transition";
import {
  FIRM_PEOPLE,
  requestEvidence,
  withInboxFirm,
} from "@/api/tests/helpers/inbox-firm";
import type { FirmPerson, InboxFirm } from "@/api/tests/helpers/inbox-firm";

// timeout: every case seeds a firm on a real database
setDefaultTimeout(120_000);
const databaseUrl = process.env["DATABASE_URL"];
const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const {
  INBOX_ITEM_PASSED_ON,
  REQUEST_ACCEPTED,
  REQUEST_DECLINED,
  REQUEST_REOPENED,
} = NOTIFICATION_KIND;

const NOW = new Date("2026-12-28T12:00:00Z");

/** What a person's bell says, newest first, as the app reads it. */
const bell = async (firm: InboxFirm, person: FirmPerson) => {
  const read = await firm.write(person, async (tx) => {
    const storedRows = await tx
      .select()
      .from(notifications)
      .where(
        inNotificationInbox(notifications, {
          organizationId: firm.organizationId,
          userId: firm.people[person],
        }),
      )
      .orderBy(desc(notifications.createdAt), desc(notifications.id))
      .limit(20);
    const rows = storedRows.map(
      (row) =>
        toLiveNotification(row) ?? panic("The inbox holds only live kinds"),
    );
    const items = await readNotificationItems(tx, rows);
    return rows.map((row, index) => {
      const { kind, metadata, entityType, entityId, item } =
        toNotificationListItem(
          row,
          undefined,
          items[index] ?? panic("A notification has no item"),
        );
      return {
        kind,
        by: metadata["actorName"],
        about: [entityType, entityId],
        opens: item.status === "available",
      };
    });
  });
  return read.unwrap();
};

const bells = async (firm: InboxFirm) =>
  Object.fromEntries(
    await Promise.all(
      FIRM_PEOPLE.map(
        async (person) => [person, await bell(firm, person)] as const,
      ),
    ),
  );

type Change = Pick<
  SignalTransitionArgs<never, never, never, never>,
  "set" | "event"
>;

const passedTo = (userId: SafeId<"user">): Change => ({
  set: { assigneeUserId: userId },
  event: {
    type: SIGNAL_EVENT_TYPE.ASSIGNED,
    payload: { assigneeUserId: userId },
  },
});
const DISMISSED: Change = {
  set: { status: SIGNAL_STATUS.DISMISSED, resolvedAt: NOW },
  event: { type: SIGNAL_EVENT_TYPE.DISMISSED },
};
const ACCEPTED: Change = {
  set: {
    status: SIGNAL_STATUS.ACCEPTED,
    resolvedAt: NOW,
    acceptedResult: {
      suggestionKind: SUGGESTION_KIND.OPEN_CHAT,
      result: { type: "none" },
    },
  },
  event: { type: SIGNAL_EVENT_TYPE.ACCEPTED },
};
const REOPENED: Change = {
  set: { status: SIGNAL_STATUS.NEW, dismissReason: null, resolvedAt: null },
  event: { type: SIGNAL_EVENT_TYPE.REOPENED },
};
const SNOOZED: Change = {
  set: {
    status: SIGNAL_STATUS.SNOOZED,
    snoozedUntil: new Date("2027-01-10T08:00:00Z"),
  },
  event: { type: SIGNAL_EVENT_TYPE.SNOOZED },
};

/** The change every route makes, in the caller's transaction. */
const changeIn = async (
  transaction: Transaction,
  firm: InboxFirm,
  by: FirmPerson,
  signalId: SafeId<"signal">,
  { set, event }: Change,
) => {
  const sent = firm.request(by, { method: "POST", route: "/v1/signals" });
  const result = await withVisibleSignal(
    {
      tx: transaction,
      organizationId: firm.organizationId,
      actorUserId: firm.people[by],
      memberRole: sent.memberRole,
      signalId,
    },
    async ({ tx, signal, actor, proof, existing }) =>
      await transitionSignal({
        tx,
        visibility: proof,
        signalId: signal,
        actorUserId: actor,
        from: [
          SIGNAL_STATUS.NEW,
          SIGNAL_STATUS.SNOOZED,
          SIGNAL_STATUS.DISMISSED,
        ],
        set,
        event,
        audit: {
          recordAuditEvent: sent.audit,
          workspaceId: existing.workspaceId,
          previousStatus: existing.status,
          metadata: {},
        },
      }),
  );
  return result.isOk();
};

/** The change in a transaction of its own; answers whether it was made. */
const change = async (
  firm: InboxFirm,
  by: FirmPerson,
  signalId: SafeId<"signal">,
  wanted: Change,
) =>
  (
    await firm.write(
      by,
      async (tx) => await changeIn(tx, firm, by, signalId, wanted),
    )
  ).unwrap();

/** Runs the news of an item's events, oldest first, as a late run does. */
const tell = async (firm: InboxFirm, signalId: SafeId<"signal">) => {
  const events = await firm.db
    .select({ id: signalEvents.id, workspaceId: signals.workspaceId })
    .from(signalEvents)
    .innerJoin(signals, eq(signals.id, signalEvents.signalId))
    .where(eq(signalEvents.signalId, signalId))
    .orderBy(asc(signalEvents.createdAt), asc(signalEvents.id));
  expect(events.length).toBeGreaterThan(0);
  for (const { id, workspaceId } of events) {
    const ran = await signalEventWork.attempt(
      {
        kind: "signal_event",
        sourceId: id,
        organizationId: firm.organizationId,
        payload: { signalEventId: id, workspaceId },
        attempts: 1,
        runAt: NOW,
        keepUntil: null,
      },
      firm.db,
    );
    ran.unwrap();
  }
};

const recordPassedOn = async (
  firm: InboxFirm,
  signalId: SafeId<"signal">,
  { by, to }: { by: FirmPerson; to: FirmPerson },
) => {
  await firm.db.insert(signalEvents).values({
    id: createSafeId<"signalEvent">(),
    organizationId: firm.organizationId,
    signalId,
    type: SIGNAL_EVENT_TYPE.ASSIGNED,
    actorUserId: firm.people[by],
    payload: { assigneeUserId: firm.people[to] },
  });
};

if (!databaseUrl || !runPostgres) {
  describe.skip("news of an inbox item (postgres)", () => {
    test("requires Postgres test gate and database URL", () => {
      expect(runPostgres && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("news of an inbox item (postgres)", () => {
    test("whoever an item is passed on to hears of it once, and nobody else does", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const matter = await firm.matter({
          name: "Harbour Lane lease",
          assigned: ["alice", "bob", "iva"],
        });
        const item = await firm.signal({
          matter,
          evidence: requestEvidence("Please check clause 4."),
          assignee: "alice",
          createdBy: "iva",
        });

        expect(
          await change(firm, "alice", item, passedTo(firm.people.bob)),
        ).toBe(true);
        await tell(firm, item);
        await tell(firm, item);

        expect(await bells(firm)).toEqual({
          petra: [],
          alice: [],
          bob: [
            {
              kind: INBOX_ITEM_PASSED_ON,
              by: "Alice Johnson",
              about: [NOTIFICATION_ENTITY_TYPE.SIGNAL, item],
              opens: true,
            },
          ],
          iva: [],
        });
      });
    });

    test.each([
      { name: "accepted", decision: ACCEPTED, kind: REQUEST_ACCEPTED },
      { name: "dismissed", decision: DISMISSED, kind: REQUEST_DECLINED },
    ])(
      "whoever asked hears that their request was $name, also when they may not triage",
      async ({ decision, kind }) => {
        await withInboxFirm(databaseUrl, async (firm) => {
          const matter = await firm.matter({
            name: "Harbour Lane lease",
            assigned: ["alice", "iva"],
          });
          const inMatter = await firm.signal({
            matter,
            evidence: requestEvidence("Please check clause 4."),
            assignee: "alice",
            createdBy: "iva",
          });
          const outside = await firm.signal({
            matter: null,
            evidence: requestEvidence("Who can sign for the landlord?"),
            assignee: "alice",
            createdBy: "iva",
          });
          for (const item of [inMatter, outside]) {
            expect(await change(firm, "alice", item, decision)).toBe(true);
            await tell(firm, item);
          }

          const heard = (item: string) => ({
            kind,
            by: "Alice Johnson",
            about: [NOTIFICATION_ENTITY_TYPE.SIGNAL, item],
            opens: true,
          });
          expect(await bells(firm)).toEqual({
            petra: [],
            alice: [],
            bob: [],
            iva: [heard(outside), heard(inMatter)],
          });
        });
      },
    );

    test("a request opened again goes back to whoever had it, and whoever asked hears so", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const matter = await firm.matter({
          name: "Harbour Lane lease",
          assigned: ["alice", "bob", "iva"],
        });
        const item = await firm.signal({
          matter,
          evidence: requestEvidence("Please check clause 4."),
          assignee: "alice",
          createdBy: "iva",
        });
        const on = async (person: FirmPerson, view: InboxList) =>
          (await firm.inbox(person, view, "2026-12-28")).map(({ id }) => id);
        await change(firm, "alice", item, DISMISSED);
        await tell(firm, item);
        expect(await on("alice", INBOX_LIST.NEEDS_YOU)).toEqual([]);

        await change(firm, "alice", item, REOPENED);
        await tell(firm, item);
        await tell(firm, item);
        expect({
          alice: await on("alice", INBOX_LIST.NEEDS_YOU),
          bob: await on("bob", INBOX_LIST.NEEDS_YOU),
          iva: await on("iva", INBOX_LIST.WITH_OTHERS),
        }).toEqual({ alice: [item], bob: [], iva: [item] });
        expect((await bell(firm, "iva")).map(({ kind }) => kind)).toEqual([
          REQUEST_REOPENED,
          REQUEST_DECLINED,
        ]);
      });
    });

    test("decided, reopened and decided again before anything is sent is one answer", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const matter = await firm.matter({
          name: "Harbour Lane lease",
          assigned: ["alice", "iva"],
        });
        const item = await firm.signal({
          matter,
          evidence: requestEvidence("Please check clause 4."),
          assignee: "alice",
          createdBy: "iva",
        });
        // One transaction, so nothing is sent before the last change.
        await firm.write("alice", async (tx) => {
          for (const wanted of [DISMISSED, REOPENED, DISMISSED]) {
            // db-await-in-loop: each change needs the state the last one left.
            await changeIn(tx, firm, "alice", item, wanted);
          }
        });
        await tell(firm, item);
        expect((await bell(firm, "iva")).map(({ kind }) => kind)).toEqual([
          REQUEST_DECLINED,
        ]);
      });
    });

    test("deciding one's own request, or putting an item off, tells nobody", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const matter = await firm.matter({
          name: "Harbour Lane lease",
          assigned: ["alice", "iva"],
        });
        const own = await firm.signal({
          matter,
          evidence: requestEvidence("Remember the deposit."),
          assignee: "alice",
          createdBy: "alice",
        });
        const later = await firm.signal({
          matter,
          evidence: requestEvidence("Please check clause 4."),
          assignee: "alice",
          createdBy: "iva",
        });
        expect(await change(firm, "alice", own, DISMISSED)).toBe(true);
        expect(await change(firm, "alice", later, SNOOZED)).toBe(true);
        await tell(firm, own);
        await tell(firm, later);

        expect(await bells(firm)).toEqual({
          petra: [],
          alice: [],
          bob: [],
          iva: [],
        });
        // Putting it off records nothing to send at all.
        const [event] = await firm.db
          .select({ id: signalEvents.id })
          .from(signalEvents)
          .where(eq(signalEvents.signalId, later));
        expect(
          await firm.db
            .select({ sourceId: owedWork.sourceId })
            .from(owedWork)
            .where(
              and(
                eq(owedWork.organizationId, firm.organizationId),
                eq(owedWork.sourceId, event?.id ?? panic("No event")),
              ),
            ),
        ).toEqual([]);
      });
    });

    test("news that is over by the time it is sent reaches nobody", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const matter = await firm.matter({
          name: "Harbour Lane lease",
          assigned: ["alice", "bob", "iva"],
        });
        const request = async (assignee: FirmPerson) =>
          await firm.signal({
            matter,
            evidence: requestEvidence("Please check clause 4."),
            assignee,
            createdBy: "iva",
          });

        // It is with somebody else since.
        const movedOn = await request("petra");
        await recordPassedOn(firm, movedOn, { by: "alice", to: "bob" });
        await tell(firm, movedOn);

        // It is open again since.
        const reopened = await request("alice");
        await firm.decide("alice", reopened, null);
        await firm.db
          .update(signals)
          .set({ status: SIGNAL_STATUS.NEW, resolvedAt: null })
          .where(eq(signals.id, reopened));
        await tell(firm, reopened);

        // The people concerned left the matter since.
        const passedOn = await request("bob");
        await recordPassedOn(firm, passedOn, { by: "alice", to: "bob" });
        const decided = await request("alice");
        await firm.decide("alice", decided, null);
        await firm.leaveMatter("bob", matter);
        await firm.leaveMatter("iva", matter);
        await tell(firm, passedOn);
        await tell(firm, decided);

        const stored = await firm.db
          .select({ userId: notifications.userId, kind: notifications.kind })
          .from(notifications)
          .where(eq(notifications.organizationId, firm.organizationId));
        expect(stored).toEqual([]);
      });
    });

    test("an item passed on, back and on again is news once, from the last colleague", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const matter = await firm.matter({
          name: "Harbour Lane lease",
          assigned: ["alice", "bob", "petra"],
        });
        const item = await firm.signal({
          matter,
          evidence: requestEvidence("Please check clause 4."),
          assignee: "bob",
        });
        await recordPassedOn(firm, item, { by: "alice", to: "bob" });
        await recordPassedOn(firm, item, { by: "bob", to: "petra" });
        await recordPassedOn(firm, item, { by: "petra", to: "bob" });
        await tell(firm, item);
        const heard = await bells(firm);
        expect(heard["petra"]).toEqual([]);
        expect(heard["bob"]?.map(({ by }) => by)).toEqual(["Petra Dvořáková"]);
      });
    });

    test("of two people passing an item on at once, the later decides who hears of it", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const matter = await firm.matter({
          name: "Harbour Lane lease",
          assigned: ["alice", "bob", "petra", "iva"],
        });
        const item = await firm.signal({
          matter,
          evidence: requestEvidence("Please check clause 4."),
          assignee: "alice",
        });
        // Petra's transaction starts first and changes the item last.
        const passed = await firm.write("petra", async (tx) => {
          await tx.execute(sql`SELECT now()`);
          expect(
            await change(firm, "alice", item, passedTo(firm.people.bob)),
          ).toBe(true);
          return await changeIn(
            tx,
            firm,
            "petra",
            item,
            passedTo(firm.people.iva),
          );
        });
        expect(passed.unwrap()).toBe(true);
        await tell(firm, item);
        expect((await bells(firm))["iva"]?.map(({ by }) => by)).toEqual([
          "Petra Dvořáková",
        ]);
      });
    });

    test("an item given again to whoever has it is no news", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const matter = await firm.matter({
          name: "Harbour Lane lease",
          assigned: ["alice", "bob"],
        });
        const item = await firm.signal({
          matter,
          evidence: requestEvidence("Please check clause 4."),
          assignee: "alice",
        });
        for (const _again of [1, 2]) {
          await change(firm, "alice", item, passedTo(firm.people.bob));
          await tell(firm, item);
        }
        expect(await bell(firm, "bob")).toHaveLength(1);
      });
    });

    test("outside a matter, an item passed on is news only for somebody who may triage", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const heardBy = async (to: FirmPerson) => {
          const item = await firm.signal({
            matter: null,
            evidence: requestEvidence("Who can sign for the landlord?"),
            assignee: to,
          });
          await recordPassedOn(firm, item, { by: "alice", to });
          await tell(firm, item);
          return (await bell(firm, to)).length;
        };
        expect({
          bob: await heardBy("bob"),
          iva: await heardBy("iva"),
        }).toEqual({ bob: 1, iva: 0 });
      });
    });

    test("an archived matter sends no news", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const matter = await firm.matter({
          name: "Harbour Lane lease",
          assigned: ["alice", "iva"],
        });
        const item = await firm.signal({
          matter,
          evidence: requestEvidence("Please check clause 4."),
          assignee: "alice",
          createdBy: "iva",
        });
        await firm.decide("alice", item, null);
        await firm.db
          .update(workspaces)
          .set({ status: WORKSPACE_STATUS.archived })
          .where(eq(workspaces.id, matter));
        await tell(firm, item);
        expect(await bell(firm, "iva")).toEqual([]);
      });
    });

    test("the news is recorded with the change, and a change taken back leaves none", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const matter = await firm.matter({
          name: "Harbour Lane lease",
          assigned: ["alice", "bob"],
        });
        const item = await firm.signal({
          matter,
          evidence: requestEvidence("Please check clause 4."),
          assignee: "alice",
        });
        const sent = firm.request("alice", {
          method: "POST",
          route: "/v1/signals",
        });
        let recorded: unknown[] = [];
        const taken = await firm.write("alice", async (transaction) => {
          await withVisibleSignal(
            {
              tx: transaction,
              organizationId: firm.organizationId,
              actorUserId: firm.people.alice,
              memberRole: sent.memberRole,
              signalId: item,
            },
            async ({ tx, signal, actor, proof }) =>
              await transitionSignal({
                tx,
                visibility: proof,
                signalId: signal,
                actorUserId: actor,
                from: [SIGNAL_STATUS.NEW],
                ...passedTo(firm.people.bob),
                audit: {
                  recordAuditEvent: sent.audit,
                  workspaceId: matter,
                  previousStatus: SIGNAL_STATUS.NEW,
                  metadata: {},
                },
              }),
          );
          recorded = await transaction
            .select({ id: signalEvents.id })
            .from(signalEvents)
            .where(eq(signalEvents.signalId, item));
          return transaction.rollback();
        });
        expect(taken.isErr()).toBe(true);
        expect(recorded).toHaveLength(1);
        expect(
          await firm.db
            .select({ sourceId: owedWork.sourceId })
            .from(owedWork)
            .where(eq(owedWork.organizationId, firm.organizationId)),
        ).toEqual([]);
        expect(await bell(firm, "bob")).toEqual([]);
      });
    });
  });
}
