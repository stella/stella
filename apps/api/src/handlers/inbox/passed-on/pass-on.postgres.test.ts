import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import * as fc from "fast-check";

import { INBOX_ITEM_TYPE, INBOX_LIST } from "@stll/api-contract/inbox";
import { SIGNAL_KIND } from "@stll/api-contract/signals";
import { WORK_OBLIGATION_STATUS } from "@stll/api-contract/workflow-status";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { assertProperty } from "@stll/property-testing";

import {
  agentSkills,
  auditLogs,
  owedWork,
  signals,
  taskAssignees,
  workObligations,
  workspaces,
} from "@/api/db/schema";
import { passInboxItemOn } from "@/api/handlers/inbox/passed-on/pass-on";
import { readInboxRecipients } from "@/api/handlers/inbox/recipients";
import { createSafeId } from "@/api/lib/branded-types";
import {
  markInboxItemSeen,
  putInboxItemOff,
} from "@/api/lib/signals/inbox/marks";
import type { InboxItemRef } from "@/api/lib/signals/inbox/marks";
import {
  FIRM_PEOPLE,
  hearingEvidence,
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

type PassOn = { by: FirmPerson; to: FirmPerson; item: InboxItemRef };

const passOn = async (
  firm: InboxFirm,
  { by, to, item }: PassOn,
  reader = firm.reader(by, TODAY),
) => {
  const sent = firm.request(by, {
    method: "PUT",
    route: "/v1/inbox/passed-on",
  });
  let refusal: string | number | undefined;
  const answer = await firm.write(by, async (tx) => {
    const result = await passInboxItemOn({
      tx,
      reader,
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

const recipients = async (
  firm: InboxFirm,
  by: FirmPerson,
  item: InboxItemRef,
) =>
  (
    await firm.write(
      by,
      async (tx) => await readInboxRecipients(tx, firm.reader(by, TODAY), item),
    )
  )
    .unwrap()
    .map((person) => person.userId);

const idsOf = async (
  firm: InboxFirm,
  person: FirmPerson,
  view: "needs-you" | "with-others" | "done",
) => (await firm.inbox(person, view, TODAY)).map(({ id }) => id);

const seeOrPutOff = async (
  firm: InboxFirm,
  person: FirmPerson,
  item: InboxItemRef,
  laterUntil?: string,
) => {
  const options = {
    reader: firm.reader(person, TODAY),
    item,
    recordAuditEvent: firm.request(person, {
      method: "PUT",
      route: "/v1/inbox/seen",
    }).audit,
  };
  const written = await firm.write(person, async (tx) =>
    laterUntil === undefined
      ? await markInboxItemSeen({ ...options, tx, seen: true })
      : await putInboxItemOff({ ...options, tx, laterUntil }),
  );
  return written.unwrap().isOk();
};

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
    test("the picker follows matter access, the role needed to finish and who still holds the item", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const matter = await lease(firm, ["alice", "bob", "iva"]);
        const taskId = await firm.task({
          matter,
          people: ["alice"],
          due: TODAY,
        });
        const signalId = await firm.signal({
          matter,
          evidence: requestEvidence("Please review"),
          assignee: "alice",
        });
        const task = { type: INBOX_ITEM_TYPE.TASK, taskId } as const;
        const request = { type: INBOX_ITEM_TYPE.SIGNAL, signalId } as const;
        for (const item of [task, request]) {
          const choices = await recipients(firm, "alice", item);
          expect(choices).toContain(firm.people.bob);
          expect(choices).not.toContain(firm.people.iva);
          expect(choices).not.toContain(firm.people.alice);
          expect(await recipients(firm, "bob", item)).toEqual([]);
        }
        expect(await passOn(firm, { by: "alice", to: "bob", item: task })).toBe(
          PASSED_ON,
        );
        expect(await recipients(firm, "alice", task)).toEqual([]);
        await firm.leaveMatter("bob", matter);
        expect(await recipients(firm, "alice", request)).not.toContain(
          firm.people.bob,
        );
      });
    });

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
        const choices = await recipients(firm, "petra", item);
        expect(choices).toContain(firm.people.alice);
        expect(choices).not.toContain(firm.people.iva);
        expect(choices).not.toContain(firm.people.petra);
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

    test("a task goes only to somebody who may finish it", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const matter = await lease(firm, ["alice", "iva"]);
        const task = await firm.task({
          matter,
          people: ["alice"],
          owner: "alice",
          deadline: "2026-12-30",
        });
        const item = { type: INBOX_ITEM_TYPE.TASK, taskId: task } as const;
        expect(await passOn(firm, { by: "alice", to: "iva", item })).toBe(
          "inbox_person_cannot_finish",
        );
        expect(await idsOf(firm, "alice", NEEDS_YOU)).toEqual([task]);
      });
    });

    test("what a colleague saw or put off before is on their list again once it is passed on to them", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const matter = await lease(firm, ["alice", "bob"]);
        const hearing = await firm.signal({
          matter,
          evidence: hearingEvidence("2027-01-20T08:30:00.000Z"),
        });
        const request = await firm.signal({
          matter,
          evidence: requestEvidence("Is the cap still there?"),
        });
        const seen = {
          type: INBOX_ITEM_TYPE.SIGNAL,
          signalId: hearing,
        } as const;
        const later = {
          type: INBOX_ITEM_TYPE.SIGNAL,
          signalId: request,
        } as const;
        const laterUntil = "2027-01-10";
        const list = async () =>
          (await idsOf(firm, "bob", NEEDS_YOU)).toSorted();
        await seeOrPutOff(firm, "bob", seen);
        await seeOrPutOff(firm, "bob", later, laterUntil);
        expect(await list()).toEqual([]);
        for (const item of [seen, later]) {
          expect(
            await passOn(
              firm,
              { by: "alice", to: "bob", item },
              // Sent before Bob did that, and carried out after it.
              { ...firm.reader("alice", TODAY), now: new Date(0) },
            ),
          ).toBe(PASSED_ON);
        }
        expect(await list()).toEqual([hearing, request].toSorted());
        expect(await idsOf(firm, "bob", DONE)).toEqual([]);
        // What Bob decides after that counts again, also when it is the same.
        await seeOrPutOff(firm, "bob", seen);
        await seeOrPutOff(firm, "bob", later, laterUntil);
        expect(await list()).toEqual([]);
        expect(await idsOf(firm, "bob", DONE)).toEqual([hearing]);
      });
    });

    test("a day chosen before the hand-over does not come back with a later change of mind", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const matter = await lease(firm, ["alice", "bob"]);
        const { audit } = firm.request("bob", {
          method: "PUT",
          route: "/v1/inbox/seen",
        });
        for (const changes of [[false], [true, false]]) {
          const signalId = await firm.signal({
            matter,
            evidence: hearingEvidence("2027-01-20T08:30:00.000Z"),
          });
          const item = { type: INBOX_ITEM_TYPE.SIGNAL, signalId } as const;
          await seeOrPutOff(firm, "bob", item, "2027-01-10");
          await seeOrPutOff(firm, "bob", item);
          await passOn(firm, { by: "alice", to: "bob", item });
          for (const seen of changes) {
            await firm.write(
              "bob",
              async (tx) =>
                await markInboxItemSeen({
                  tx,
                  reader: firm.reader("bob", TODAY),
                  item,
                  seen,
                  recordAuditEvent: audit,
                }),
            );
          }
          expect(await idsOf(firm, "bob", NEEDS_YOU)).toContain(signalId);
        }
      });
    });

    test("nobody can mark an item while it is being passed on", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const matter = await lease(firm, ["alice", "bob"]);
        const signalId = await firm.signal({
          matter,
          evidence: hearingEvidence("2027-01-20T08:30:00.000Z"),
        });
        const item = { type: INBOX_ITEM_TYPE.SIGNAL, signalId } as const;
        // A stored mark, so that writing it again waits for no other row.
        await seeOrPutOff(firm, "bob", item, "2027-01-10");
        const requestOf = (person: FirmPerson) =>
          firm.request(person, { method: "PUT", route: "/v1/inbox/seen" })
            .audit;
        const passed = await firm.write("alice", async (tx) => {
          const given = await passInboxItemOn({
            tx,
            reader: firm.reader("alice", TODAY),
            item,
            toUserId: firm.people.bob,
            recordAuditEvent: requestOf("alice"),
          });
          const marked = await firm.write("bob", async (other) => {
            await other.execute(sql`SET LOCAL lock_timeout = '200ms'`);
            return await markInboxItemSeen({
              tx: other,
              reader: firm.reader("bob", TODAY),
              item,
              seen: true,
              recordAuditEvent: requestOf("bob"),
            });
          });
          return { given: given.isOk(), marked: marked.isOk() };
        });
        expect(passed.unwrap()).toEqual({ given: true, marked: false });
        expect(await idsOf(firm, "bob", NEEDS_YOU)).toEqual([signalId]);
      });
    });

    test("a repeated request does not claim a task is still with somebody who was taken off it", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const matter = await lease(firm, ["alice", "bob", "petra"]);
        const task = await firm.task({
          matter,
          people: ["alice", "petra"],
          due: "2026-12-29",
        });
        const same = {
          by: "alice",
          to: "bob",
          item: { type: INBOX_ITEM_TYPE.TASK, taskId: task },
        } as const;
        expect(await passOn(firm, same)).toBe(PASSED_ON);
        await firm.db
          .delete(taskAssignees)
          .where(
            and(
              eq(taskAssignees.entityId, task),
              eq(taskAssignees.userId, firm.people.bob),
            ),
          );
        expect(await passOn(firm, same)).toBe("inbox_item_not_found");
        expect(await idsOf(firm, "petra", NEEDS_YOU)).toEqual([task]);
      });
    });

    test("a colleague who was on the task before hears of it when it is passed on to them", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const matter = await lease(firm, ["alice", "bob"]);
        const task = await firm.task({
          matter,
          people: ["alice", "bob"],
          owner: "alice",
          deadline: "2026-12-30",
        });
        const item = { type: INBOX_ITEM_TYPE.TASK, taskId: task } as const;
        expect(await passOn(firm, { by: "alice", to: "bob", item })).toBe(
          PASSED_ON,
        );
        expect(
          await firm.db.$count(
            owedWork,
            eq(owedWork.organizationId, firm.organizationId),
          ),
        ).toBe(1);
      });
    });

    test("of two requests at once one decides, and the same request twice counts once", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const matter = await lease(firm, ["alice", "bob", "petra"]);
        const items = async (): Promise<InboxItemRef[]> => [
          {
            type: INBOX_ITEM_TYPE.TASK,
            taskId: await firm.task({
              matter,
              people: ["alice"],
              due: "2026-12-29",
            }),
          },
          {
            type: INBOX_ITEM_TYPE.SIGNAL,
            signalId: await firm.signal({
              matter,
              evidence: requestEvidence("Is the cap still there?"),
              assignee: "alice",
            }),
          },
        ];
        for (const item of await items()) {
          const answers = await Promise.all([
            passOn(firm, { by: "alice", to: "bob", item }),
            passOn(firm, { by: "alice", to: "petra", item }),
          ]);
          expect(answers.toSorted()).toEqual([
            "inbox_item_not_found",
            PASSED_ON,
          ]);
          const id = item.type === "task" ? item.taskId : item.signalId;
          const winner = answers.at(0) === PASSED_ON ? "bob" : "petra";
          const loser = winner === "bob" ? "petra" : "bob";
          expect(await idsOf(firm, winner, NEEDS_YOU)).toContain(id);
          expect(await idsOf(firm, loser, NEEDS_YOU)).not.toContain(id);
        }
        for (const item of await items()) {
          const same = { by: "alice", to: "bob", item } as const;
          expect(
            await Promise.all([passOn(firm, same), passOn(firm, same)]),
          ).toEqual([PASSED_ON, PASSED_ON]);
          const id = item.type === "task" ? item.taskId : item.signalId;
          const once = await firm.db
            .select({ metadata: auditLogs.metadata })
            .from(auditLogs)
            .where(
              and(
                eq(auditLogs.organizationId, firm.organizationId),
                eq(auditLogs.resourceId, id),
              ),
            );
          expect(
            once.filter(({ metadata }) =>
              JSON.stringify(metadata).includes("inbox-passed-on"),
            ),
          ).toHaveLength(1);
        }
      });
    });

    test("a law change stays with those who manage the skill, and a task of an archived matter stays where it is", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const matter = await lease(firm, ["alice", "bob"]);
        const task = await firm.task({
          matter,
          people: ["alice"],
          due: "2026-12-29",
        });
        await firm.db
          .update(workspaces)
          .set({ status: WORKSPACE_STATUS.archived })
          .where(eq(workspaces.id, matter));
        const skillId = createSafeId<"agentSkill">();
        await firm.db.insert(agentSkills).values({
          id: skillId,
          organizationId: firm.organizationId,
          userId: firm.people.petra,
          scope: "team",
          origin: "authored",
          publication: "published",
          slug: `lease-review-${skillId}`,
          name: "Lease review",
          description: "Checks a lease against the current rules",
          metadata: {},
          contentHash: "0".repeat(64),
          body: "Read the lease clause by clause.",
          enabled: true,
        });
        const change = await firm.signal({
          matter: null,
          evidence: {
            kind: SIGNAL_KIND.LAW_CHANGE,
            proposalId: null,
            skillId,
            skillName: "Lease review",
            provision: "Section 1",
            versionKey: "2026-01-01",
            passageCount: 1,
            previously: "Thirty days",
            now: "Sixty days",
            inForce: null,
            transitional: null,
          },
        });
        expect(
          await passOn(firm, {
            by: "alice",
            to: "bob",
            item: { type: INBOX_ITEM_TYPE.TASK, taskId: task },
          }),
        ).toBe("inbox_item_not_passable");
        expect(
          await passOn(firm, {
            by: "petra",
            to: "alice",
            item: { type: INBOX_ITEM_TYPE.SIGNAL, signalId: change },
          }),
        ).toBe("inbox_item_not_passable");
        expect(await idsOf(firm, "petra", NEEDS_YOU)).toEqual([change]);
      });
    });

    test("a repeated request from somebody who may no longer see the item says no more than for an unknown one", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const request = await firm.signal({
          matter: null,
          evidence: requestEvidence("May we act for the seller?"),
          assignee: "alice",
        });
        const same = {
          by: "alice",
          to: "bob",
          item: { type: INBOX_ITEM_TYPE.SIGNAL, signalId: request },
        } as const;
        expect(await passOn(firm, same)).toBe(PASSED_ON);
        expect(await passOn(firm, same)).toBe(PASSED_ON);
        const { memberRole } = firm.reader("iva", TODAY);
        expect(
          await passOn(firm, same, {
            ...firm.reader("alice", TODAY),
            memberRole,
          }),
        ).toBe("inbox_item_not_found");
      });
    });

    test("an item passed on is on the list of whoever got it", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const person = fc.constantFrom("petra", "alice", "bob");
        const step = fc.oneof(
          fc.record({ type: fc.constant("mark"), by: person }),
          fc.record({ type: fc.constant("pass"), by: person, to: person }),
        );
        await assertProperty(
          "an item passed on is on the list of whoever got it",
          fc.asyncProperty(
            fc.constantFrom("hearing", "request"),
            fc.array(step, { minLength: 2, maxLength: 8 }),
            async (kind, steps) => {
              const matter = await lease(firm, ["petra", "alice", "bob"]);
              const signalId = await firm.signal({
                matter,
                evidence:
                  kind === "hearing"
                    ? hearingEvidence("2027-01-20T08:30:00.000Z")
                    : requestEvidence("Is the cap still there?"),
              });
              const item = { type: INBOX_ITEM_TYPE.SIGNAL, signalId } as const;
              for (const move of steps) {
                if (!("to" in move)) {
                  await seeOrPutOff(
                    firm,
                    move.by,
                    item,
                    kind === "request" ? "2027-01-10" : undefined,
                  );
                  continue;
                }
                const answer = await passOn(firm, {
                  by: move.by,
                  to: move.to,
                  item,
                });
                if (answer === PASSED_ON) {
                  expect(await idsOf(firm, move.to, NEEDS_YOU)).toContain(
                    signalId,
                  );
                }
              }
            },
          ),
          { numRuns: 25 },
        );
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

    test("a deadline passed along is always on the list of somebody who can open it", async () => {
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
