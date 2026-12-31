import { Result } from "better-result";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import * as fc from "fast-check";
import * as v from "valibot";

import {
  INBOX_DAYS_AHEAD,
  INBOX_ITEM_TYPE,
  INBOX_LIST,
  INBOX_LISTS,
} from "@stll/api-contract/inbox";
import { SIGNAL_KIND, SIGNAL_STATUS } from "@stll/api-contract/signals";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { assertProperty } from "@stll/property-testing";
import { RUNTIME_MODE } from "@stll/runtime-mode";
import { createTestState } from "@stll/test-state";
import { Temporal } from "@stll/time";

import { user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import {
  auditLogs,
  entities,
  signals,
  workObligations,
  workspaces,
} from "@/api/db/schema";
import { env } from "@/api/env";
import reopenSignal from "@/api/handlers/signals/reopenings/create";
import type { SafeId } from "@/api/lib/branded-types";
import { AGENDA_ITEM_KIND } from "@/api/lib/entity-constants";
import {
  markInboxItemSeen,
  putInboxItemOff,
} from "@/api/lib/signals/inbox/marks";
import { deployedTaskFeatures } from "@/api/lib/tasks/deployment-features";
import {
  updateTaskBodySchema,
  updateTaskHandler,
} from "@/api/lib/tasks/update-task";
import { settleWorkObligation } from "@/api/lib/work-obligations/settle-work-obligation";
import { resolveWorkObligationTransition } from "@/api/lib/work-obligations/transitions";
import { setRuntimeModeForTesting } from "@/api/runtime-mode";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  FIRM_PEOPLE,
  hearingEvidence,
  requestEvidence,
  seedInboxFirm,
  unacknowledgedEvidence,
} from "@/api/tests/helpers/inbox-firm";
import type { FirmPerson } from "@/api/tests/helpers/inbox-firm";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";

// timeout: the property seeds a firm for each run and reads every person's list on several days
setDefaultTimeout(180_000);
const testState = createTestState({ file: import.meta.path, config: env });
const databaseUrl = process.env["DATABASE_URL"];
const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const TODAY = "2026-12-28";
const inDays = (days: number, from = TODAY) =>
  Temporal.PlainDate.from(from).add({ days }).toString();
const ids = (items: readonly { id: string }[]) => items.map(({ id }) => id);

if (!databaseUrl || !runPostgres) {
  describe.skip("inbox items (postgres)", () => {
    test("requires Postgres test gate and database URL", () => {
      expect(runPostgres && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("inbox items (postgres)", () => {
    const { db, cleanUp } = openGatedTestDatabase(databaseUrl, {
      max: 2,
    });
    const organizationIds: SafeId<"organization">[] = [];
    const userIds: SafeId<"user">[] = [];
    const newFirm = async () => {
      const firm = await seedInboxFirm(db);
      organizationIds.push(firm.organizationId);
      userIds.push(...Object.values(firm.people));
      return firm;
    };
    cleanUp(async () => {
      if (organizationIds.length > 0) {
        await deleteOrganizationsForTest(db, organizationIds);
        await db.delete(user).where(inArray(user.id, userIds));
      }
    });

    const { NEEDS_YOU, LATER, WITH_OTHERS, DONE } = INBOX_LIST;

    const complete = async (
      firm: Awaited<ReturnType<typeof newFirm>>,
      workspaceId: SafeId<"workspace">,
      taskId: SafeId<"entity">,
    ) => {
      const { safeDb, audit } = firm.request("alice", {
        method: "PATCH",
        route: "/v1/tasks/:workspaceId",
      });
      const answer = await Result.gen(() =>
        updateTaskHandler({
          safeDb,
          workspaceId,
          userId: firm.people.alice,
          recordAuditEvent: audit,
          body: { taskId, status: "done" },
          features: { governedWorkflow: false, legalLists: false },
        }),
      );
      answer.unwrap();
    };

    test("Done includes what I finished while I can still open the matter", async () => {
      const firm = await newFirm();
      const matter = await firm.matter({
        name: "Harbour Lane lease",
        assigned: ["alice", "bob"],
      });
      const unassigned = await firm.task({ matter, due: TODAY });
      const assigned = await firm.task({ matter, people: ["bob"] });
      await complete(firm, matter, unassigned);
      await complete(firm, matter, assigned);
      expect(ids(await firm.inbox("alice", DONE, TODAY)).toSorted()).toEqual(
        [assigned, unassigned].toSorted(),
      );
      expect(ids(await firm.inbox("bob", DONE, TODAY))).not.toContain(
        unassigned,
      );
      await firm.leaveMatter("alice", matter);
      expect(await firm.inbox("alice", DONE, TODAY)).toEqual([]);
    });

    test("an old Undo cannot replace a colleague's later completion", async () => {
      const firm = await newFirm();
      const matter = await firm.matter({
        name: "Harbour Lane lease",
        assigned: ["alice", "bob"],
      });
      const taskId = await firm.task({
        matter,
        people: ["alice", "bob"],
        status: "in_review",
      });
      const change = async (
        person: "alice" | "bob",
        status: string,
        expectedUpdatedAt?: string,
      ) => {
        const { safeDb, audit } = firm.request(person, {
          method: "PATCH",
          route: "/v1/tasks/:workspaceId",
        });
        const body = v.parse(updateTaskBodySchema, {
          taskId,
          status,
          expectedUpdatedAt:
            expectedUpdatedAt ?? (await current())?.updatedAt?.toISOString(),
        });
        return await Result.gen(() =>
          updateTaskHandler({
            safeDb,
            workspaceId: matter,
            userId: firm.people[person],
            recordAuditEvent: audit,
            body,
            features: { governedWorkflow: false, legalLists: false },
          }),
        );
      };
      const current = async () =>
        (
          await db
            .select({ updatedAt: entities.updatedAt, status: entities.status })
            .from(entities)
            .where(eq(entities.id, taskId))
        ).at(0);
      (await change("alice", "done")).unwrap();
      const [original] = await firm.inbox("alice", DONE, TODAY);
      expect(original).toMatchObject({
        restoreStatus: "in_review",
        updatedAt: (await current())?.updatedAt?.toISOString(),
      });
      (await change("bob", "in_progress")).unwrap();
      (await change("bob", "done")).unwrap();
      const latest = await current();
      const count = async () =>
        await db.$count(auditLogs, eq(auditLogs.resourceId, taskId));
      const events = await count();
      const stale = await change("alice", "in_review", original?.updatedAt);
      expect(stale.isErr() && stale.error).toMatchObject({
        status: 409,
        code: "version_conflict",
      });
      expect(await current()).toEqual(latest);
      expect(await count()).toBe(events);
      const [row] = await firm.inbox("alice", DONE, TODAY);
      expect(row).toMatchObject({
        restoreStatus: "in_progress",
        updatedAt: latest?.updatedAt?.toISOString(),
      });
      (await change("alice", "in_progress", row?.updatedAt)).unwrap();
      expect((await current())?.status).toBe("in_progress");
      expect(await count()).toBe(events + 1);
    });

    test("a later governed completion does not restore the status of an earlier completion", async () => {
      const firm = await newFirm();
      const matter = await firm.matter({
        name: "Harbour Lane lease",
        assigned: ["alice"],
      });
      const taskId = await firm.task({
        matter,
        owner: "alice",
        status: "in_review",
      });
      await complete(firm, matter, taskId);
      const { audit } = firm.request("alice", {
        method: "POST",
        route: "/v1/work-obligations",
      });
      for (const action of ["reopen", "complete"] as const) {
        await db.transaction(async (tx) => {
          const [current] = await tx
            .select()
            .from(workObligations)
            .where(eq(workObligations.entityId, taskId))
            .for("update");
          if (!current) {
            return;
          }
          const transition = resolveWorkObligationTransition(action, current);
          expect(transition.type).toBe("allowed");
          if (transition.type !== "allowed") {
            return;
          }
          expect(
            await settleWorkObligation({
              tx,
              action,
              transition,
              previousStatus: current.status,
              reason: null,
              entityId: taskId,
              workspaceId: matter,
              actorUserId: firm.people.alice,
              recordAuditEvent: audit,
            }),
          ).toBe("settled");
        });
      }
      expect(await firm.inbox("alice", DONE, TODAY)).toMatchObject([
        { id: taskId, restoreStatus: null },
      ]);
      testState.setConfig("FEATURE_GOVERNED_WORKFLOW", false);
      const restore = setRuntimeModeForTesting({ mode: RUNTIME_MODE.strict });
      try {
        expect(deployedTaskFeatures().governedWorkflow).toBe(false);
        expect(await firm.inbox("alice", DONE, TODAY)).toMatchObject([
          { id: taskId, restoreStatus: null },
        ]);
      } finally {
        restore();
      }
    });

    test("Done offers the recorded previous status only for completed tasks", async () => {
      const firm = await newFirm();
      const matter = await firm.matter({
        name: "Harbour Lane lease",
        assigned: ["alice"],
      });
      for (const status of ["in_review", "in_progress", "open"] as const) {
        const id = await firm.task({ matter, people: ["alice"], status });
        await complete(firm, matter, id);
        expect(
          (await firm.inbox("alice", DONE, TODAY)).find((row) => row.id === id),
        ).toMatchObject({ restoreStatus: status });
      }
      for (const status of ["cancelled", "done"] as const) {
        const id = await firm.task({ matter, people: ["alice"], status });
        expect(
          (await firm.inbox("alice", DONE, TODAY)).find((row) => row.id === id),
        ).toMatchObject({
          restoreStatus: null,
          outcome: "done",
          cancelled: status === "cancelled",
        });
      }
    });

    test("Later distinguishes a shared snooze from a personal choice", async () => {
      const firm = await newFirm();
      const matter = await firm.matter({
        name: "Harbour Lane lease",
        assigned: ["alice", "bob"],
      });
      const signal = await firm.signal({
        matter,
        evidence: requestEvidence("Check the lease."),
      });
      const until = new Date("2026-12-31T12:00:00.000Z");
      await db
        .update(signals)
        .set({ status: SIGNAL_STATUS.SNOOZED, snoozedUntil: until })
        .where(eq(signals.id, signal));
      await firm.mark({
        by: "alice",
        item: { signal, matter },
        laterUntil: inDays(5),
      });
      for (const person of ["alice", "bob"] as const) {
        expect(await firm.inbox(person, LATER, TODAY)).toMatchObject([
          { id: signal, snoozedUntil: until.toISOString() },
        ]);
      }
      expect(await firm.inbox("alice", LATER, inDays(4))).toMatchObject([
        { id: signal, snoozedUntil: null },
      ]);
    });

    test("an agenda deadline without an obligation still reads as a deadline", async () => {
      const firm = await newFirm();
      const matter = await firm.matter({
        name: "Harbour Lane lease",
        assigned: ["alice"],
      });
      const id = await firm.task({ matter, due: TODAY, people: ["alice"] });
      await db
        .update(entities)
        .set({ agendaKind: AGENDA_ITEM_KIND.DEADLINE })
        .where(eq(entities.id, id));
      expect(await firm.inbox("alice", NEEDS_YOU, TODAY)).toMatchObject([
        { id, isDeadline: true },
      ]);
    });

    test("the list holds the reader's own late, present and near work in that order", async () => {
      const firm = await newFirm();
      const lease = await firm.matter({
        name: "Harbour Lane lease",
        assigned: ["alice", "bob"],
      });
      const mine = { matter: lease, people: ["alice"] as const };
      const near = await firm.task({ ...mine, due: inDays(3) });
      const late = await firm.task({ ...mine, due: inDays(-1) });
      const today = await firm.task({ ...mine, due: TODAY });
      // The hard deadline counts, also where the working date is missing.
      const deadline = await firm.task({
        matter: lease,
        owner: "alice",
        deadline: inDays(5),
      });
      await firm.task({ ...mine, due: inDays(INBOX_DAYS_AHEAD + 1) });
      await firm.task({ ...mine, due: inDays(-1), status: "done" });
      await firm.task({ matter: lease, people: ["bob"], due: TODAY });

      const items = await firm.inbox("alice", NEEDS_YOU, TODAY);
      expect(
        items.filter((item) => item.isDeadline).map((item) => item.id),
      ).toEqual([deadline]);
      expect(items.map(({ id, group, reason }) => [id, group, reason])).toEqual(
        [
          [late, "overdue", "yours"],
          [today, "today", "yours"],
          [near, "next-days", "yours"],
          [deadline, "next-days", "yours"],
        ],
      );
      expect(await firm.counts("alice", TODAY)).toEqual({
        needsYou: 4,
        later: 0,
        withOthers: 0,
      });
    });

    test("an item read alone is the row its view lists, and nothing in any other view", async () => {
      const firm = await newFirm();
      const lease = await firm.matter({
        name: "Harbour Lane lease",
        assigned: ["alice", "bob"],
      });
      const tasks = {
        waiting: await firm.task({
          matter: lease,
          people: ["alice"],
          due: TODAY,
        }),
        later: await firm.task({
          matter: lease,
          people: ["alice"],
          due: inDays(5),
        }),
        passedOn: await firm.task({
          matter: lease,
          people: ["bob"],
          due: TODAY,
        }),
        done: await firm.task({ matter: lease, people: ["alice"], due: TODAY }),
      };
      await firm.mark({
        by: "alice",
        item: { task: tasks.later, matter: lease },
        laterUntil: inDays(3),
      });
      await firm.mark({
        by: "alice",
        item: { task: tasks.passedOn, matter: lease },
        passedOnTo: "bob",
      });
      await complete(firm, lease, tasks.done);
      const signal = await firm.signal({
        matter: lease,
        evidence: requestEvidence("Check the lease."),
        assignee: "alice",
        createdBy: "bob",
      });
      const items = [
        ...Object.values(tasks).map((taskId) => ({
          type: INBOX_ITEM_TYPE.TASK,
          taskId,
        })),
        { type: INBOX_ITEM_TYPE.SIGNAL, signalId: signal },
      ];

      const held = new Set<string>();
      for (const person of FIRM_PEOPLE) {
        for (const view of INBOX_LISTS) {
          const listed = await firm.inbox(person, view, TODAY);
          for (const item of items) {
            const id = "taskId" in item ? item.taskId : item.signalId;
            const row = listed.find((candidate) => candidate.id === id) ?? null;
            expect(
              await firm.inboxItem({ person, view, asOf: TODAY, item }),
            ).toEqual(row);
            if (row !== null) {
              held.add(`${person}:${view}`);
            }
          }
        }
      }
      for (const view of INBOX_LISTS) {
        expect([...held]).toContain(`alice:${view}`);
      }
      expect([...held].some((key) => key.startsWith("iva:"))).toBe(false);
    });

    test("work whose only holder lost the matter goes to the matter's people", async () => {
      const firm = await newFirm();
      const lease = await firm.matter({
        name: "Harbour Lane lease",
        assigned: ["alice", "bob"],
      });
      const task = await firm.task({
        matter: lease,
        people: ["bob"],
        due: TODAY,
      });
      expect(await firm.inbox("alice", NEEDS_YOU, TODAY)).toEqual([]);

      await firm.leaveMatter("bob", lease);

      const [item] = await firm.inbox("alice", NEEDS_YOU, TODAY);
      expect(item).toMatchObject({ id: task, reason: "nobodys" });
      expect(await firm.inbox("bob", NEEDS_YOU, TODAY)).toEqual([]);
      // Not everyone who could open it: the matter still has its people.
      expect(await firm.inbox("petra", NEEDS_YOU, TODAY)).toEqual([]);
    });

    test("work put off returns on its own day at the latest", async () => {
      const firm = await newFirm();
      const matter = await firm.matter({
        name: "Northwind share purchase",
        assigned: ["alice"],
      });
      const task = await firm.task({
        matter,
        people: ["alice"],
        due: inDays(2),
      });
      await firm.mark({
        by: "alice",
        item: { task, matter },
        laterUntil: inDays(30),
      });
      expect(ids(await firm.inbox("alice", NEEDS_YOU, TODAY))).toEqual([]);
      expect(ids(await firm.inbox("alice", LATER, TODAY))).toEqual([task]);
      expect(ids(await firm.inbox("alice", NEEDS_YOU, inDays(1)))).toEqual([]);
      expect(ids(await firm.inbox("alice", NEEDS_YOU, inDays(2)))).toEqual([
        task,
      ]);
    });

    test("a request names a member who cannot see the matter", async () => {
      const firm = await newFirm();
      const matter = await firm.matter({
        name: "Orchard Mills v. Tallis",
        assigned: ["alice"],
      });
      const request = await firm.signal({
        matter,
        evidence: requestEvidence("Check the hearing date"),
        assignee: "bob",
      });
      expect(await firm.inbox("bob", NEEDS_YOU, TODAY)).toEqual([]);
      expect((await firm.counts("bob", TODAY)).needsYou).toBe(0);
      expect(ids(await firm.inbox("alice", NEEDS_YOU, TODAY))).toEqual([
        request,
      ]);
      expect((await firm.counts("alice", TODAY)).needsYou).toBe(1);
    });

    test("a hearing waits for each of the matter's people until they have seen it", async () => {
      const firm = await newFirm();
      const matter = await firm.matter({
        name: "Orchard Mills v. Tallis",
        assigned: ["alice", "bob"],
      });
      const signal = await firm.signal({
        matter,
        evidence: hearingEvidence("2027-01-05T08:30:00.000Z"),
      });
      await firm.mark({ by: "alice", item: { signal, matter }, seen: true });
      expect(await firm.inbox("alice", NEEDS_YOU, TODAY)).toEqual([]);
      expect(ids(await firm.inbox("bob", NEEDS_YOU, TODAY))).toEqual([signal]);
    });

    test("a reopened hearing waits again until each reader sees it again", async () => {
      const firm = await newFirm();
      const matter = await firm.matter({
        name: "Harbour Lane lease",
        assigned: ["alice", "bob"],
      });
      const signalId = await firm.signal({
        matter,
        evidence: hearingEvidence(`${TODAY}T08:30:00.000Z`),
      });
      const see = async () =>
        (
          await firm.write(
            "alice",
            async (tx) =>
              await markInboxItemSeen({
                tx,
                reader: firm.reader("alice", TODAY),
                item: { type: INBOX_ITEM_TYPE.SIGNAL, signalId },
                seen: true,
                recordAuditEvent: async () => await Promise.resolve(),
              }),
          )
        )
          .unwrap()
          .unwrap();
      await see();
      expect(ids(await firm.inbox("alice", DONE, TODAY))).toEqual([signalId]);
      await firm.decide("bob", signalId, null);
      const request = firm.request("bob", {
        method: "POST",
        route: "/v1/signals/:signalId/reopenings",
      });
      await reopenSignal.handler(
        createTestHandlerContext<Parameters<typeof reopenSignal.handler>[0]>({
          ...request,
          params: { signalId },
        }),
      );
      expect(ids(await firm.inbox("alice", NEEDS_YOU, TODAY))).toEqual([
        signalId,
      ]);
      expect(await firm.inbox("alice", DONE, TODAY)).toEqual([]);
      expect((await firm.counts("alice", TODAY)).needsYou).toBe(1);
      await see();
      expect(await firm.inbox("alice", NEEDS_YOU, TODAY)).toEqual([]);
      expect(ids(await firm.inbox("alice", DONE, TODAY))).toEqual([signalId]);
      expect(ids(await firm.inbox("bob", NEEDS_YOU, TODAY))).toEqual([
        signalId,
      ]);
    });

    test("a decision just after reopening does not replace the answer to reopening", async () => {
      const firm = await newFirm();
      const matter = await firm.matter({
        name: "Harbour Lane lease",
        assigned: ["alice", "bob"],
      });
      const signalId = await firm.signal({
        matter,
        evidence: requestEvidence("Check the lease."),
      });
      await firm.decide("alice", signalId, null);
      const request = firm.request("alice", {
        method: "POST",
        route: "/v1/signals/:signalId/reopenings",
      });
      let decided = false;
      const safeDb: SafeDb = async (operation, retry) => {
        const answer = await request.safeDb(operation, retry);
        if (!decided && answer.isOk()) {
          decided = true;
          await firm.decide("bob", signalId, null);
        }
        return answer;
      };
      const answer = await reopenSignal.handler(
        createTestHandlerContext<Parameters<typeof reopenSignal.handler>[0]>({
          ...request,
          safeDb,
          params: { signalId },
        }),
      );
      expect(answer).toMatchObject({
        status: SIGNAL_STATUS.NEW,
        resolvedAt: null,
      });
      expect(
        await db
          .select({ status: signals.status })
          .from(signals)
          .where(eq(signals.id, signalId)),
      ).toEqual([{ status: SIGNAL_STATUS.DISMISSED }]);
    });

    test("a request belongs to the person asked, and to the asker as waiting", async () => {
      const firm = await newFirm();
      const matter = await firm.matter({
        name: "Harbour Lane lease",
        assigned: ["alice", "bob", "petra"],
      });
      const signal = await firm.signal({
        matter,
        evidence: requestEvidence("Is the cap still there?"),
        assignee: "bob",
        createdBy: "alice",
      });
      expect(await firm.inbox("bob", NEEDS_YOU, TODAY)).toMatchObject([
        { id: signal, reason: "yours", askedBy: firm.names.alice },
      ]);
      expect(await firm.inbox("petra", NEEDS_YOU, TODAY)).toEqual([]);
      expect(await firm.inbox("alice", NEEDS_YOU, TODAY)).toEqual([]);
      expect(await firm.inbox("alice", WITH_OTHERS, TODAY)).toMatchObject([
        { id: signal, with: firm.names.bob },
      ]);
    });

    test("a warning about a task is never a second row", async () => {
      const firm = await newFirm();
      const matter = await firm.matter({
        name: "Orchard Mills v. Tallis",
        assigned: ["alice"],
      });
      const task = await firm.task({
        matter,
        owner: "alice",
        deadline: inDays(2),
      });
      await firm.signal({
        matter,
        evidence: {
          kind: SIGNAL_KIND.WORK_DEADLINE_AT_RISK,
          obligationEntityId: task,
          ownerUserId: firm.people.alice,
          hardDeadlineDate: inDays(2),
          workingTargetDate: null,
          daysUntilDeadline: 2,
          obligationStatus: "active",
        },
      });
      expect(ids(await firm.inbox("alice", NEEDS_YOU, TODAY))).toEqual([task]);
      await firm.finish(task);
      expect(await firm.inbox("alice", NEEDS_YOU, TODAY)).toEqual([]);
      expect((await firm.counts("alice", TODAY)).needsYou).toBe(0);
    });

    test("work passed on without a date is on the colleague's list, and with others until done", async () => {
      const firm = await newFirm();
      const matter = await firm.matter({
        name: "Harbour Lane lease",
        assigned: ["alice", "bob"],
      });
      const task = await firm.task({ matter, people: ["bob"] });
      await firm.mark({
        by: "alice",
        item: { task, matter },
        passedOnTo: "bob",
      });
      expect(await firm.inbox("bob", NEEDS_YOU, TODAY)).toMatchObject([
        { id: task, reason: "passed-on", passedOnBy: firm.names.alice },
      ]);
      expect(await firm.inbox("alice", WITH_OTHERS, TODAY)).toMatchObject([
        { id: task, with: firm.names.bob },
      ]);
      expect(await firm.counts("alice", TODAY)).toEqual({
        needsYou: 0,
        later: 0,
        withOthers: 1,
      });
      expect(await firm.inbox("bob", DONE, TODAY)).toEqual([]);

      await firm.finish(task);
      for (const person of ["alice", "bob"] as const) {
        expect(await firm.inbox(person, WITH_OTHERS, TODAY)).toEqual([]);
        expect(await firm.inbox(person, DONE, TODAY)).toMatchObject([
          { id: task, outcome: "done" },
        ]);
      }
    });

    test("an open task keeps its deadline when its obligation is closed", async () => {
      const firm = await newFirm();
      const matter = await firm.matter({
        name: "Orchard Mills v. Tallis",
        assigned: ["alice"],
      });
      const task = await firm.task({
        matter,
        owner: "alice",
        deadline: TODAY,
        closedWork: true,
      });
      expect(ids(await firm.inbox("alice", NEEDS_YOU, TODAY))).toEqual([task]);
    });

    test("a warning whose owner lost the matter brings its undated task to the matter's people", async () => {
      const firm = await newFirm();
      const matter = await firm.matter({
        name: "Harbour Lane lease",
        assigned: ["alice", "bob"],
      });
      const task = await firm.task({
        matter,
        owner: "bob",
        acknowledged: false,
      });
      await firm.signal({
        matter,
        evidence: unacknowledgedEvidence(task, firm.people.bob),
      });
      expect(await firm.inbox("bob", NEEDS_YOU, TODAY)).toMatchObject([
        {
          id: task,
          taskAction: deployedTaskFeatures().governedWorkflow
            ? "acknowledge"
            : "done",
        },
      ]);
      expect(await firm.inbox("alice", NEEDS_YOU, TODAY)).toEqual([]);
      await firm.leaveMatter("bob", matter);
      expect(await firm.inbox("bob", NEEDS_YOU, TODAY)).toEqual([]);
      // Nobody has it now, so the row does not name who had it.
      expect(await firm.inbox("alice", NEEDS_YOU, TODAY)).toMatchObject([
        {
          id: task,
          reason: "nobodys",
          with: null,
          taskAction: deployedTaskFeatures().governedWorkflow ? "open" : "done",
        },
      ]);
    });

    test("a request that became a task is followed as that task, by the asker too", async () => {
      const firm = await newFirm();
      const matter = await firm.matter({
        name: "Harbour Lane lease",
        assigned: ["alice", "bob"],
      });
      const signal = await firm.signal({
        matter,
        evidence: requestEvidence("Please check the cap"),
        assignee: "bob",
        createdBy: "alice",
      });
      const task = await firm.task({ matter, people: ["bob"] });
      await firm.decide("bob", signal, { task, matter });
      expect(ids(await firm.inbox("alice", WITH_OTHERS, TODAY))).toEqual([
        task,
      ]);
      expect(await firm.inbox("bob", WITH_OTHERS, TODAY)).toEqual([]);
      expect(await firm.inbox("alice", DONE, TODAY)).toEqual([]);

      await firm.finish(task);
      expect(await firm.inbox("alice", WITH_OTHERS, TODAY)).toEqual([]);
      for (const person of ["alice", "bob"] as const) {
        expect(ids(await firm.inbox(person, DONE, TODAY))).toEqual([task]);
      }
    });

    test("storing or clearing the same mark twice records it once, with its matter", async () => {
      const firm = await newFirm();
      const matter = await firm.matter({
        name: "Harbour Lane lease",
        assigned: ["alice"],
      });
      const taskId = await firm.task({
        matter,
        people: ["alice"],
        due: inDays(5),
      });
      const events: { workspaceId: unknown; metadata: unknown }[] = [];
      const putOff = async (laterUntil: string | null) =>
        (
          await firm.write(
            "alice",
            async (tx) =>
              await putInboxItemOff({
                tx,
                reader: firm.reader("alice", TODAY),
                item: { type: INBOX_ITEM_TYPE.TASK, taskId },
                laterUntil,
                recordAuditEvent: async (_tx, event) => {
                  for (const { workspaceId, metadata } of [event].flat()) {
                    events.push({ workspaceId, metadata });
                  }
                  await Promise.resolve();
                },
              }),
          )
        ).unwrap();
      const laterUntil = inDays(2);
      expect((await putOff(laterUntil)).isOk()).toBe(true);
      expect((await putOff(laterUntil)).isOk()).toBe(true);
      expect((await putOff(null)).isOk()).toBe(true);
      expect((await putOff(null)).isOk()).toBe(true);
      expect(events).toEqual([
        {
          workspaceId: matter,
          metadata: { change: "inbox-put-off", laterUntil },
        },
        {
          workspaceId: matter,
          metadata: { change: "inbox-put-off", laterUntil: null },
        },
      ]);
    });

    test("a hearing seen twice, or brought back twice, is recorded once each time", async () => {
      const firm = await newFirm();
      const matter = await firm.matter({
        name: "Harbour Lane lease",
        assigned: ["alice"],
      });
      const hearing = await firm.signal({
        matter,
        evidence: hearingEvidence("2027-01-05T08:30:00.000Z"),
      });
      const recorded: unknown[] = [];
      const see = async (seen: boolean) =>
        (
          await firm.write(
            "alice",
            async (tx) =>
              await markInboxItemSeen({
                tx,
                reader: firm.reader("alice", TODAY),
                item: { type: INBOX_ITEM_TYPE.SIGNAL, signalId: hearing },
                seen,
                recordAuditEvent: async (_tx, event) => {
                  recorded.push(...[event].flat().map((e) => e.metadata));
                  await Promise.resolve();
                },
              }),
          )
        ).unwrap();
      for (const seen of [true, true, false, false]) {
        expect((await see(seen)).unwrap()).toEqual({ seen });
        const left = await firm.inbox("alice", NEEDS_YOU, TODAY);
        expect(left.map(({ id }) => id)).toEqual(seen ? [] : [hearing]);
      }
      expect(recorded).toEqual([
        { change: "inbox-seen" },
        { change: "inbox-unseen" },
      ]);
    });

    test("a request outside a matter names its holder only while they may answer it", async () => {
      const firm = await newFirm();
      const signal = await firm.signal({
        matter: null,
        evidence: requestEvidence("Who takes the new enquiry?"),
        assignee: "iva",
      });
      expect(await firm.inbox("petra", NEEDS_YOU, TODAY)).toMatchObject([
        { id: signal, reason: "nobodys", with: null },
      ]);
    });

    test("a dismissed request is done for the asker and for who dismissed it", async () => {
      const firm = await newFirm();
      const matter = await firm.matter({
        name: "Harbour Lane lease",
        assigned: ["alice", "bob", "petra"],
      });
      const signal = await firm.signal({
        matter,
        evidence: requestEvidence("Please check the cap"),
        assignee: "bob",
        createdBy: "alice",
      });
      await firm.decide("bob", signal, null);
      for (const person of ["alice", "bob"] as const) {
        expect(await firm.inbox(person, DONE, TODAY)).toMatchObject([
          { id: signal, outcome: "dismissed" },
        ]);
      }
      expect(await firm.inbox("petra", DONE, TODAY)).toEqual([]);
    });

    const person = fc.constantFrom(...FIRM_PEOPLE);
    const day = fc.integer({ min: -20, max: 25 }).map((days) => inDays(days));
    const generatedTask = fc.record({
      matter: fc.nat({ max: 3 }),
      due: fc.option(day),
      deadline: fc.option(day),
      status: fc.constantFrom("open", "in_progress", "done", null),
      people: fc.uniqueArray(person, { maxLength: 2 }),
      owner: fc.option(person),
      acknowledged: fc.boolean(),
      closedWork: fc.boolean(),
      warned: fc.boolean(),
      readOnly: fc.boolean(),
    });
    const generatedMark = fc.record({
      by: person,
      task: fc.nat({ max: 7 }),
      laterUntil: fc.option(day, { nil: undefined }),
      seen: fc.boolean(),
      passedOnTo: fc.option(person, { nil: undefined }),
    });

    test("no unfinished work with a near or past day is missing from every list", async () => {
      await assertProperty(
        "no unfinished work with a near or past day is missing from every list",
        fc.property(
          fc.array(generatedTask, { minLength: 1, maxLength: 8 }),
          fc.array(generatedMark, { maxLength: 8 }),
          fc.record({
            leaves: fc.option(fc.constantFrom("alice", "bob"), { nil: null }),
            archives: fc.boolean(),
          }),
          fc.uniqueArray(fc.integer({ min: 0, max: 24 }), {
            minLength: 2,
            maxLength: 2,
          }),
          async (tasks, marks, { leaves, archives }, days) => {
            const firm = await newFirm();
            const matters = [
              await firm.matter({
                name: "Harbour Lane lease",
                assigned: ["alice", "bob"],
                lead: "petra",
              }),
              await firm.matter({
                name: "Northwind share purchase",
                assigned: [],
                visibility: "all_members",
                lead: "iva",
              }),
              await firm.matter({
                name: "Orchard Mills v. Tallis",
                assigned: ["bob"],
                visibility: "admins_and_assigned",
              }),
              await firm.matter({
                name: "Quayside licence",
                assigned: [],
                visibility: "admins_and_assigned",
                lead: "alice",
              }),
            ] as const;
            const seeded: {
              id: SafeId<"entity">;
              matter: SafeId<"workspace">;
              day: string | null;
              open: boolean;
              finishable: boolean;
              warned: boolean;
              named: readonly FirmPerson[];
            }[] = [];
            for (const generated of tasks) {
              const matter = matters.at(generated.matter) ?? matters[0];
              // db-await-in-loop: the generated firm is small and its rows depend on each other.
              const id = await firm.task({ ...generated, matter });
              if (generated.warned) {
                // db-await-in-loop: the warning names the task just made.
                await firm.signal({
                  matter,
                  evidence: unacknowledgedEvidence(id, firm.people.petra),
                });
              }
              seeded.push({
                id,
                matter,
                day:
                  [generated.due, generated.deadline]
                    .filter((value) => value !== null)
                    .toSorted()
                    .at(0) ?? null,
                open: generated.status !== "done",
                warned: generated.warned,
                named: [
                  ...generated.people,
                  ...(generated.owner === null ? [] : [generated.owner]),
                ],
                finishable:
                  !generated.readOnly && !(archives && generated.matter === 0),
              });
            }
            const seen = new Set<string>();
            for (const generated of marks) {
              const task = seeded.at(generated.task);
              // db-await-in-loop: only who can open an item can mark it.
              if (
                task !== undefined &&
                (await firm.reaches(generated.by, task.matter))
              ) {
                // db-await-in-loop: a later mark replaces an earlier one of the same person.
                await firm.mark({
                  ...generated,
                  item: { task: task.id, matter: task.matter },
                });
                const key = `${generated.by}:${task.id}`;
                if (generated.seen) {
                  seen.add(key);
                } else {
                  seen.delete(key);
                }
              }
            }
            if (leaves !== null) {
              await firm.leaveMatter(leaves, matters[0]);
            }
            if (archives) {
              await db
                .update(workspaces)
                .set({ status: WORKSPACE_STATUS.archived })
                .where(eq(workspaces.id, matters[0]));
            }

            const reach = new Map<string, FirmPerson[]>();
            for (const matter of matters) {
              const admitted: FirmPerson[] = [];
              for (const name of FIRM_PEOPLE) {
                // db-await-in-loop: the database's own rule is the oracle, asked for each pair.
                if (await firm.reaches(name, matter)) {
                  admitted.push(name);
                }
              }
              reach.set(matter, admitted);
            }

            for (const asOf of days.map((offset) => inDays(offset))) {
              const lists = new Map<
                FirmPerson,
                { now: Set<string>; later: Set<string> }
              >();
              for (const name of FIRM_PEOPLE) {
                // db-await-in-loop: one reader after another on one small firm.
                const now = await firm.inbox(name, NEEDS_YOU, asOf);
                const later = await firm.inbox(name, LATER, asOf);
                lists.set(name, {
                  now: new Set(ids(now)),
                  later: new Set(ids(later)),
                });
                expect(await firm.counts(name, asOf)).toMatchObject({
                  needsYou: now.length,
                  later: later.length,
                });
              }
              for (const task of seeded) {
                const admitted = reach.get(task.matter) ?? [];
                const holders = FIRM_PEOPLE.filter((name) =>
                  lists.get(name)?.now.has(task.id),
                );
                const waiting = FIRM_PEOPLE.filter((name) =>
                  lists.get(name)?.later.has(task.id),
                );
                // Nobody reads what they cannot open, and nothing finished waits.
                expect(admitted).toEqual(
                  expect.arrayContaining([...holders, ...waiting]),
                );
                if (!task.open) {
                  expect([...holders, ...waiting]).toEqual([]);
                  continue;
                }
                const near =
                  task.day !== null &&
                  task.day <= inDays(INBOX_DAYS_AHEAD, asOf);
                // Seeing it ends it for that person alone.
                const hasSeen = (name: FirmPerson) =>
                  seen.has(`${name}:${task.id}`);
                const having = task.named.filter((name) =>
                  admitted.includes(name),
                );
                const ended =
                  !task.finishable &&
                  (having.length === 0
                    ? admitted.some(hasSeen)
                    : having.every(hasSeen));
                if ((!near && !task.warned) || admitted.length === 0 || ended) {
                  continue;
                }
                expect([...holders, ...waiting]).not.toEqual([]);
                if (task.day !== null && task.day <= asOf) {
                  // On its day and after it, putting it off hides nothing.
                  expect(waiting).toEqual([]);
                }
              }
            }
          },
        ),
        { numRuns: 25 },
      );
    });
  });
}
