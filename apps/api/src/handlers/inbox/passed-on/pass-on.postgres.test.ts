import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import fc from "fast-check";

import { INBOX_ITEM_TYPE, INBOX_LIST } from "@stll/api-contract/inbox";
import { WORK_OBLIGATION_STATUS } from "@stll/api-contract/workflow-status";
import { assertProperty } from "@stll/property-testing";

import {
  auditLogs,
  owedWork,
  signals,
  taskAssignees,
  workObligations,
} from "@/api/db/schema";
import { passInboxItemOn } from "@/api/handlers/inbox/passed-on/pass-on";
import type { InboxItemRef } from "@/api/lib/signals/inbox/marks";
import {
  FIRM_PEOPLE,
  requestEvidence,
  withInboxFirm,
} from "@/api/tests/helpers/inbox-firm";
import type { FirmPerson, InboxFirm } from "@/api/tests/helpers/inbox-firm";

// timeout: the property passes items along on a real database many times
setDefaultTimeout(180_000);
const databaseUrl = process.env["DATABASE_URL"];
const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const TODAY = "2026-12-28";
const { NEEDS_YOU, WITH_OTHERS, DONE } = INBOX_LIST;

const PASSED_ON = "passed-on";

const passOn = async (
  firm: InboxFirm,
  { by, to, item }: { by: FirmPerson; to: FirmPerson; item: InboxItemRef },
) => {
  const sent = firm.request(by, {
    method: "PUT",
    route: "/v1/inbox/passed-on",
  });
  let refusal: string | number | undefined;
  const answer = await firm.write(by, async (tx) => {
    const result = await passInboxItemOn({
      tx,
      reader: firm.reader(by, TODAY),
      item,
      toUserId: firm.people[to],
      recordAuditEvent: sent.audit,
    });
    // As the handler does: a refusal takes everything back.
    if (result.isErr()) {
      refusal = result.error.code ?? result.error.status;
      return tx.rollback();
    }
    return result.value.toUserId;
  });
  if (refusal !== undefined) {
    return refusal;
  }
  // A failure that is no refusal is a fault, not an answer.
  expect(answer.unwrap()).toBe(firm.people[to]);
  return PASSED_ON;
};

const idsOf = async (
  firm: InboxFirm,
  person: FirmPerson,
  view: "needs-you" | "with-others" | "done",
) => (await firm.inbox(person, view, TODAY)).map(({ id }) => id);

const lease = async (firm: InboxFirm, assigned: readonly FirmPerson[]) =>
  await firm.matter({ name: "Harbour Lane lease", assigned });

if (!databaseUrl || !runPostgres) {
  describe.skip("passing an inbox item on (postgres)", () => {
    test("requires Postgres test gate and database URL", () => {
      expect(runPostgres && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("passing an inbox item on (postgres)", () => {
    test("a deadline goes to the colleague, who answers for it and is told once, and stays with others until done", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const { db } = firm;
        const matter = await lease(firm, ["alice", "bob"]);
        const task = await firm.task({
          matter,
          people: ["alice"],
          owner: "alice",
          deadline: "2026-12-30",
        });
        const item = { type: INBOX_ITEM_TYPE.TASK, taskId: task } as const;
        expect(await passOn(firm, { by: "alice", to: "bob", item })).toBe(
          PASSED_ON,
        );
        // The reply was lost and the request comes again.
        expect(await passOn(firm, { by: "alice", to: "bob", item })).toBe(
          PASSED_ON,
        );

        expect(await idsOf(firm, "alice", NEEDS_YOU)).toEqual([]);
        expect(await firm.inbox("bob", NEEDS_YOU, TODAY)).toMatchObject([
          { id: task, reason: "passed-on" },
        ]);
        expect(await idsOf(firm, "alice", WITH_OTHERS)).toEqual([task]);
        expect(
          await db
            .select({
              owner: workObligations.ownerUserId,
              status: workObligations.status,
              deadline: workObligations.hardDeadlineDate,
            })
            .from(workObligations)
            .where(eq(workObligations.entityId, task)),
        ).toEqual([
          {
            owner: firm.people.bob,
            status: WORK_OBLIGATION_STATUS.AWAITING_ACKNOWLEDGEMENT,
            deadline: "2026-12-30",
          },
        ]);
        expect(
          await db
            .select({ userId: taskAssignees.userId })
            .from(taskAssignees)
            .where(eq(taskAssignees.entityId, task)),
        ).toEqual([{ userId: firm.people.bob }]);
        expect(
          await db
            .select({ kind: owedWork.kind })
            .from(owedWork)
            .where(eq(owedWork.organizationId, firm.organizationId)),
        ).toEqual([{ kind: "task_assigned" }]);
        const audited = await db
          .select({ matter: auditLogs.workspaceId })
          .from(auditLogs)
          .where(
            and(
              eq(auditLogs.organizationId, firm.organizationId),
              eq(auditLogs.resourceId, task),
            ),
          );
        expect(audited).toEqual([{ matter }, { matter }]);

        await firm.finish(task);
        expect(await idsOf(firm, "alice", WITH_OTHERS)).toEqual([]);
        expect(await idsOf(firm, "alice", DONE)).toEqual([task]);
      });
    });

    test("somebody who cannot open the matter gets nothing, and nothing changes", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const matter = await lease(firm, ["alice"]);
        const task = await firm.task({
          matter,
          people: ["alice"],
          due: "2026-12-29",
        });
        const request = await firm.signal({
          matter,
          evidence: requestEvidence("Is the cap still there?"),
          assignee: "alice",
        });
        const items = [
          { type: INBOX_ITEM_TYPE.TASK, taskId: task },
          { type: INBOX_ITEM_TYPE.SIGNAL, signalId: request },
        ] as const;
        const before = await idsOf(firm, "alice", NEEDS_YOU);
        for (const item of items) {
          expect(await passOn(firm, { by: "alice", to: "bob", item })).toBe(
            "inbox_person_without_access",
          );
          expect(await passOn(firm, { by: "alice", to: "alice", item })).toBe(
            "inbox_pass_on_to_self",
          );
          expect(await passOn(firm, { by: "bob", to: "alice", item })).toBe(
            "inbox_item_not_found",
          );
        }
        expect(before.toSorted()).toEqual([task, request].toSorted());
        expect(await idsOf(firm, "alice", NEEDS_YOU)).toEqual(before);
        expect(await idsOf(firm, "bob", NEEDS_YOU)).toEqual([]);
      });
    });

    test("somebody who may not change tasks cannot pass one on and keeps it", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const matter = await lease(firm, ["iva", "petra"]);
        const task = await firm.task({
          matter,
          people: ["iva"],
          due: "2026-12-29",
        });
        const item = { type: INBOX_ITEM_TYPE.TASK, taskId: task } as const;
        expect(await passOn(firm, { by: "iva", to: "petra", item })).toBe(403);
        expect(await idsOf(firm, "iva", NEEDS_YOU)).toEqual([task]);
        expect(await idsOf(firm, "petra", NEEDS_YOU)).toEqual([]);
      });
    });

    test("a request without a matter goes only to somebody who may decide it", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const request = await firm.signal({
          matter: null,
          evidence: requestEvidence("May we act for the seller?"),
          assignee: "petra",
        });
        const item = {
          type: INBOX_ITEM_TYPE.SIGNAL,
          signalId: request,
        } as const;
        expect(await passOn(firm, { by: "petra", to: "iva", item })).toBe(
          "inbox_person_without_access",
        );
        expect(await idsOf(firm, "petra", NEEDS_YOU)).toEqual([request]);
        expect(await passOn(firm, { by: "petra", to: "alice", item })).toBe(
          PASSED_ON,
        );
        expect(await idsOf(firm, "alice", NEEDS_YOU)).toEqual([request]);
        expect(await idsOf(firm, "petra", WITH_OTHERS)).toEqual([request]);
      });
    });

    test("the person who answers for a deadline keeps it unless they lost the matter", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const matter = await lease(firm, ["alice", "bob", "petra"]);
        const task = await firm.task({
          matter,
          people: ["alice"],
          owner: "bob",
          deadline: "2026-12-30",
        });
        const item = { type: INBOX_ITEM_TYPE.TASK, taskId: task } as const;
        const owner = async () => {
          const [row] = await firm.db
            .select({ owner: workObligations.ownerUserId })
            .from(workObligations)
            .where(eq(workObligations.entityId, task));
          return row?.owner;
        };
        expect(await passOn(firm, { by: "alice", to: "petra", item })).toBe(
          PASSED_ON,
        );
        expect(await owner()).toBe(firm.people.bob);
        await firm.leaveMatter("bob", matter);
        expect(await passOn(firm, { by: "petra", to: "alice", item })).toBe(
          PASSED_ON,
        );
        expect(await owner()).toBe(firm.people.alice);
      });
    });

    test("a request put off by one person is on the colleague's list at once", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const matter = await lease(firm, ["alice", "bob"]);
        const request = await firm.signal({
          matter,
          evidence: requestEvidence("Is the cap still there?"),
          assignee: "alice",
        });
        await firm.db
          .update(signals)
          .set({
            status: "snoozed",
            snoozedUntil: new Date("2027-02-01T08:00:00Z"),
          })
          .where(eq(signals.id, request));
        const item = {
          type: INBOX_ITEM_TYPE.SIGNAL,
          signalId: request,
        } as const;
        expect(await passOn(firm, { by: "alice", to: "bob", item })).toBe(
          PASSED_ON,
        );
        expect(await idsOf(firm, "bob", NEEDS_YOU)).toEqual([request]);
        expect(await idsOf(firm, "alice", NEEDS_YOU)).toEqual([]);
        expect(await idsOf(firm, "alice", WITH_OTHERS)).toEqual([request]);
      });
    });

    test("however often a deadline is passed along, somebody who can open it has it on their list", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const person = fc.constantFrom(...FIRM_PEOPLE);
        await assertProperty(
          "a deadline passed along is always on the list of somebody who can open it",
          fc.asyncProperty(
            fc.uniqueArray(person, { minLength: 1 }),
            fc.option(person, { nil: null }),
            fc.array(fc.record({ by: person, to: person }), { maxLength: 6 }),
            async (assigned, owner, moves) => {
              const matter = await lease(firm, assigned);
              const task = await firm.task({
                matter,
                people: assigned.slice(0, 1),
                owner,
                deadline: "2026-12-29",
              });
              const item = {
                type: INBOX_ITEM_TYPE.TASK,
                taskId: task,
              } as const;
              for (const move of moves) {
                await passOn(firm, { ...move, item });
                const holders: FirmPerson[] = [];
                for (const candidate of FIRM_PEOPLE) {
                  const list = await idsOf(firm, candidate, NEEDS_YOU);
                  if (list.includes(task)) {
                    holders.push(candidate);
                  }
                }
                expect(holders).not.toEqual([]);
                for (const holder of holders) {
                  expect(await firm.reaches(holder, matter)).toBe(true);
                }
              }
              await firm.finish(task);
            },
          ),
          { numRuns: 25 },
        );
      });
    });
  });
}
