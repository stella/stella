import { panic, Result } from "better-result";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import { INBOX_GROUP, INBOX_LIST } from "@stll/api-contract/inbox";
import { NOTIFICATION_KIND } from "@stll/api-contract/notifications";
import { SIGNAL_STATUS, SUGGESTION_KIND } from "@stll/api-contract/signals";
import type { SignalSuggestion } from "@stll/api-contract/signals";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";

import {
  entities,
  notifications,
  signals,
  taskAssignees,
  workObligations,
  workspaces,
} from "@/api/db/schema";
import { createAcceptSignal } from "@/api/handlers/signals/acceptances/create";
import type { SafeId } from "@/api/lib/branded-types";
import {
  AGENDA_ITEM_KIND,
  AGENDA_ITEM_SOURCE,
} from "@/api/lib/entity-constants";
import { emitInfoSoudHearingSignals } from "@/api/lib/scouts/infosoud-hearings";
import { updateTaskHandler } from "@/api/lib/tasks/update-task";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  hearingEvidence,
  requestEvidence,
  withInboxFirm,
} from "@/api/tests/helpers/inbox-firm";
import type { FirmPerson, InboxFirm } from "@/api/tests/helpers/inbox-firm";

// timeout: every case seeds a firm on a real database
setDefaultTimeout(120_000);
const databaseUrl = process.env["DATABASE_URL"];
const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const TODAY = "2026-12-28";
const NEXT_WEEK = "2027-01-04";

const acceptIn = (governedWorkflow: boolean) =>
  createAcceptSignal({
    flushEntitySearchRepairs: async () => ({ failed: 0, repaired: 0 }),
    taskFeatures: () => ({ governedWorkflow, legalLists: false }),
  });
const acceptSignal = acceptIn(true);
type Input = Parameters<typeof acceptSignal.handler>[0];

type Acceptance = {
  by: FirmPerson;
  signalId: SafeId<"signal">;
  suggestionKind: Input["body"]["suggestionKind"];
  dueDate?: string;
  result?: { type: "workspace"; workspaceId: SafeId<"workspace"> };
  governedWorkflow?: boolean;
};

const accept = async (
  firm: InboxFirm,
  { by, signalId, governedWorkflow = true, ...body }: Acceptance,
) =>
  await acceptIn(governedWorkflow).handler(
    createTestHandlerContext<Input>({
      ...firm.request(by, {
        method: "POST",
        route: "/v1/signals/:signalId/acceptances",
      }),
      params: { signalId },
      getWorkspaceAccess: async (id: SafeId<"workspace">) =>
        (await firm.reaches(by, id)) ? { id, status: "active" } : null,
      body,
    }),
  );

const tasksOf = async (firm: InboxFirm, matter: SafeId<"workspace">) =>
  await firm.db
    .select({ id: entities.id, due: entities.dueDate })
    .from(entities)
    .where(and(eq(entities.workspaceId, matter), eq(entities.kind, "task")));

const stateOf = async (firm: InboxFirm, id: SafeId<"signal">) => {
  const [row] = await firm.db
    .select({ status: signals.status, taken: signals.acceptedResult })
    .from(signals)
    .where(eq(signals.id, id));
  return row ?? panic("The signal is gone");
};

const listed = async (
  firm: InboxFirm,
  person: FirmPerson,
  view: "needs-you" | "with-others",
) => (await firm.inbox(person, view, TODAY)).map(({ id }) => id);

const taskSuggestion = (
  workspaceId: SafeId<"workspace">,
  dueAt: string | null,
): SignalSuggestion => ({
  kind: SUGGESTION_KIND.CREATE_TASK,
  workspaceId,
  name: "Check clause 4",
  dueAt,
});

const deadlineSuggestion = (
  workspaceId: SafeId<"workspace">,
  dueAt: string,
): SignalSuggestion => ({
  kind: SUGGESTION_KIND.CREATE_DEADLINE,
  workspaceId,
  name: "Appeal against the judgment",
  dueAt,
});

if (!databaseUrl || !runPostgres) {
  describe.skip("accepting an inbox item as a task (postgres)", () => {
    test("requires Postgres test gate and database URL", () => {
      expect(runPostgres && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  const withRequest = async (
    dueAt: string | null,
    run: (scene: {
      firm: InboxFirm;
      matter: SafeId<"workspace">;
      signalId: SafeId<"signal">;
    }) => Promise<void>,
  ) =>
    await withInboxFirm(databaseUrl, async (firm) => {
      const matter = await firm.matter({
        name: "Harbour Lane lease",
        assigned: ["alice", "bob", "iva"],
      });
      const signalId = await firm.signal({
        matter,
        evidence: requestEvidence("Please check clause 4."),
        createdBy: "iva",
        suggestions: [taskSuggestion(matter, dueAt)],
      });
      await run({ firm, matter, signalId });
    });

  describe("accepting an inbox item as a task (postgres)", () => {
    test.each([{ governedWorkflow: true }, { governedWorkflow: false }])(
      "a request becomes the task of whoever accepts it, on the day they choose ($governedWorkflow)",
      async ({ governedWorkflow }) => {
        await withRequest(null, async ({ firm, matter, signalId }) => {
          await accept(firm, {
            by: "alice",
            signalId,
            suggestionKind: SUGGESTION_KIND.CREATE_TASK,
            dueDate: TODAY,
            governedWorkflow,
          });

          const [task, ...more] = await tasksOf(firm, matter);
          const taskId = task?.id ?? panic("No task was created");
          expect(more).toEqual([]);
          expect(task?.due).toBe(TODAY);
          expect(
            await firm.db
              .select({ userId: taskAssignees.userId })
              .from(taskAssignees)
              .where(eq(taskAssignees.entityId, taskId)),
          ).toEqual([{ userId: firm.people.alice }]);
          expect(
            await firm.db
              .select({ owner: workObligations.ownerUserId })
              .from(workObligations)
              .where(eq(workObligations.entityId, taskId)),
          ).toEqual(governedWorkflow ? [{ owner: firm.people.alice }] : []);
          expect({
            alice: await listed(firm, "alice", INBOX_LIST.NEEDS_YOU),
            bob: await listed(firm, "bob", INBOX_LIST.NEEDS_YOU),
            iva: await listed(firm, "iva", INBOX_LIST.WITH_OTHERS),
          }).toEqual({ alice: [taskId], bob: [], iva: [taskId] });
          await firm.newsSent();
          expect(
            await firm.db
              .select({ to: notifications.userId, kind: notifications.kind })
              .from(notifications)
              .where(eq(notifications.organizationId, firm.organizationId)),
          ).toEqual([
            { to: firm.people.iva, kind: NOTIFICATION_KIND.REQUEST_ACCEPTED },
          ]);
        });
      },
    );

    test.each([{ governedWorkflow: true }, { governedWorkflow: false }])(
      "accepting without a date stays on the reader's list through Done and Undo ($governedWorkflow)",
      async ({ governedWorkflow }) => {
        await withRequest(null, async ({ firm, matter, signalId }) => {
          await accept(firm, {
            by: "alice",
            signalId,
            suggestionKind: SUGGESTION_KIND.CREATE_TASK,
            governedWorkflow,
          });
          const [created] = await tasksOf(firm, matter);
          const taskId = created?.id ?? panic("No task was created");
          expect(created?.due).toBeNull();
          await firm.task({
            matter,
            people: ["alice"],
            title: "Sort the archive",
          });
          const dated = await firm.task({
            matter,
            people: ["alice"],
            due: NEXT_WEEK,
          });
          const page = async () =>
            await firm.inbox("alice", INBOX_LIST.NEEDS_YOU, TODAY);
          const checkOpen = async () => {
            expect(await page()).toMatchObject([
              { id: dated, group: INBOX_GROUP.NEXT_DAYS },
              { id: taskId, group: INBOX_GROUP.NO_DATE, day: null },
            ]);
            expect((await firm.counts("alice", TODAY)).needsYou).toBe(2);
            expect(await listed(firm, "bob", INBOX_LIST.NEEDS_YOU)).toEqual([]);
            expect(await listed(firm, "iva", INBOX_LIST.WITH_OTHERS)).toEqual([
              taskId,
            ]);
          };
          const change = async (status: "done" | "open") => {
            const { safeDb, audit } = firm.request("alice", {
              method: "PATCH",
              route: "/v1/tasks/:workspaceId",
            });
            const answer = await Result.gen(() =>
              updateTaskHandler({
                safeDb,
                workspaceId: matter,
                userId: firm.people.alice,
                recordAuditEvent: audit,
                body: { taskId, status },
                features: { governedWorkflow, legalLists: false },
              }),
            );
            answer.unwrap();
          };
          await checkOpen();
          await change("done");
          expect(await page()).toMatchObject([{ id: dated }]);
          expect((await firm.counts("alice", TODAY)).needsYou).toBe(1);
          expect(
            await firm.inbox("alice", INBOX_LIST.DONE, TODAY),
          ).toMatchObject([{ id: taskId, outcome: "done" }]);
          await change("open");
          await checkOpen();
          expect(await firm.inbox("alice", INBOX_LIST.DONE, TODAY)).toEqual([]);
        });
      },
    );

    test.each([
      { name: "keeps the day it named", chosen: undefined, due: NEXT_WEEK },
      { name: "takes the day chosen instead", chosen: TODAY, due: TODAY },
    ])("a request with a day $name", async ({ chosen, due }) => {
      await withRequest(NEXT_WEEK, async ({ firm, matter, signalId }) => {
        await accept(firm, {
          by: "alice",
          signalId,
          suggestionKind: SUGGESTION_KIND.CREATE_TASK,
          ...(chosen === undefined ? {} : { dueDate: chosen }),
        });
        expect((await tasksOf(firm, matter)).map((task) => task.due)).toEqual([
          due,
        ]);
      });
    });

    test("a suggested deadline cannot be moved by accepting it", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const matter = await firm.matter({
          name: "Harbour Lane lease",
          assigned: ["alice"],
        });
        const signalId = await firm.signal({
          matter,
          evidence: requestEvidence("The judgment was delivered."),
          suggestions: [deadlineSuggestion(matter, NEXT_WEEK)],
        });
        const acceptOn = async (dueDate: string) =>
          await accept(firm, {
            by: "alice",
            signalId,
            suggestionKind: SUGGESTION_KIND.CREATE_DEADLINE,
            dueDate,
          });

        expect(await acceptOn("2027-02-01")).toMatchObject({
          code: 400,
          response: { code: "signal_deadline_date_fixed" },
        });
        expect(await tasksOf(firm, matter)).toEqual([]);
        expect((await stateOf(firm, signalId)).status).toBe(SIGNAL_STATUS.NEW);

        await acceptOn(NEXT_WEEK);
        const [task] = await tasksOf(firm, matter);
        expect(task?.due).toBe(NEXT_WEEK);
        expect(
          await firm.db
            .select({ deadline: workObligations.hardDeadlineDate })
            .from(workObligations)
            .where(eq(workObligations.workspaceId, matter)),
        ).toEqual([{ deadline: NEXT_WEEK }]);
      });
    });

    test("a matter archived after access was granted takes no new task", async () => {
      await withRequest(null, async ({ firm, matter, signalId }) => {
        await firm.db
          .update(workspaces)
          .set({ status: WORKSPACE_STATUS.archived })
          .where(eq(workspaces.id, matter));
        expect(
          await accept(firm, {
            by: "alice",
            signalId,
            suggestionKind: SUGGESTION_KIND.CREATE_TASK,
            dueDate: TODAY,
          }),
        ).toMatchObject({ code: 404 });
        expect(await tasksOf(firm, matter)).toEqual([]);
        expect((await stateOf(firm, signalId)).status).toBe(SIGNAL_STATUS.NEW);
      });
    });

    test("promotion checks the reported matter again before saving the answer", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const matter = await firm.matter({
          name: "Harbour Lane lease",
          assigned: ["petra"],
        });
        const signalId = await firm.signal({
          matter: null,
          createdBy: "iva",
          evidence: requestEvidence("Open a matter for the lease."),
          suggestions: [{ kind: SUGGESTION_KIND.PROMOTE_TO_WORKSPACE }],
        });
        const report = async () =>
          await accept(firm, {
            by: "petra",
            signalId,
            suggestionKind: SUGGESTION_KIND.PROMOTE_TO_WORKSPACE,
            result: { type: "workspace", workspaceId: matter },
          });
        await firm.db
          .update(workspaces)
          .set({ status: WORKSPACE_STATUS.archived })
          .where(eq(workspaces.id, matter));
        expect(await report()).toMatchObject({ code: 404 });
        expect(await stateOf(firm, signalId)).toEqual({
          status: SIGNAL_STATUS.NEW,
          taken: null,
        });
        await firm.db
          .update(workspaces)
          .set({ status: WORKSPACE_STATUS.active })
          .where(eq(workspaces.id, matter));
        await report();
        expect(await stateOf(firm, signalId)).toEqual({
          status: SIGNAL_STATUS.ACCEPTED,
          taken: {
            suggestionKind: SUGGESTION_KIND.PROMOTE_TO_WORKSPACE,
            result: { type: "workspace", workspaceId: matter },
          },
        });
      });
    });

    test("a date cannot be lost to a suggestion that makes no task", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const matter = await firm.matter({
          name: "Harbour Lane lease",
          assigned: ["alice"],
        });
        const signalId = await firm.signal({
          matter,
          evidence: requestEvidence("Check the lease."),
          suggestions: [{ kind: SUGGESTION_KIND.ASSIGN }],
        });
        expect(
          await accept(firm, {
            by: "alice",
            signalId,
            suggestionKind: SUGGESTION_KIND.ASSIGN,
            dueDate: TODAY,
          }),
        ).toMatchObject({
          code: 400,
          response: { code: "signal_due_date_not_applicable" },
        });
        expect((await stateOf(firm, signalId)).status).toBe(SIGNAL_STATUS.NEW);
      });
    });

    test("a read-only task cannot stand in for an imported hearing", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const matter = await firm.matter({
          name: "Harbour Lane lease",
          assigned: ["alice"],
        });
        const task = await firm.task({ matter, readOnly: true });
        const signalId = await firm.signal({
          matter,
          about: task,
          evidence: hearingEvidence("2027-01-04T08:30:00.000Z"),
          suggestions: [deadlineSuggestion(matter, NEXT_WEEK)],
        });
        expect(
          await accept(firm, {
            by: "alice",
            signalId,
            suggestionKind: SUGGESTION_KIND.CREATE_DEADLINE,
          }),
        ).toMatchObject({ code: 404 });
        expect(await tasksOf(firm, matter)).toEqual([{ id: task, due: null }]);
        expect((await stateOf(firm, signalId)).status).toBe(SIGNAL_STATUS.NEW);
      });
    });

    test("a hearing the import put into the matter is never added again", async () => {
      await withInboxFirm(databaseUrl, async (firm) => {
        const matter = await firm.matter({
          name: "Harbour Lane lease",
          assigned: ["alice"],
        });
        const hearing = await firm.task({ matter, readOnly: true });
        await firm.db
          .update(entities)
          .set({
            agendaKind: AGENDA_ITEM_KIND.HEARING,
            agendaSource: AGENDA_ITEM_SOURCE.INFOSOUD,
            externalSource: AGENDA_ITEM_SOURCE.INFOSOUD,
            externalId: "24-C-117-2026",
          })
          .where(eq(entities.id, hearing));
        // What the import offers now.
        await firm.db.transaction(
          async (tx) =>
            await emitInfoSoudHearingSignals({
              tx,
              organizationId: firm.organizationId,
              workspaceId: matter,
              inserted: [
                {
                  entityId: hearing,
                  hearing: {
                    externalId: "24-C-117-2026",
                    caseMark: "24 C 117/2026",
                    court: "Městský soud v Brně",
                    hearingType: "Jednání",
                    startAt: new Date("2027-01-04T08:30:00Z"),
                    cancelled: false,
                    date: null,
                    time: null,
                  },
                },
              ],
              now: new Date("2026-12-28T12:00:00Z"),
            }),
        );
        const [reported] = await firm.db
          .select({ suggestions: signals.suggestions })
          .from(signals)
          .where(eq(signals.workspaceId, matter));
        expect(reported?.suggestions.map(({ kind }) => kind)).toEqual([
          SUGGESTION_KIND.OPEN_CHAT,
        ]);

        // What an earlier import offered and nobody has answered yet.
        const waiting = await firm.signal({
          matter,
          about: hearing,
          evidence: hearingEvidence("2027-01-04T08:30:00.000Z"),
          suggestions: [deadlineSuggestion(matter, NEXT_WEEK)],
        });
        await accept(firm, {
          by: "alice",
          signalId: waiting,
          suggestionKind: SUGGESTION_KIND.CREATE_DEADLINE,
        });
        expect((await tasksOf(firm, matter)).map(({ id }) => id)).toEqual([
          hearing,
        ]);
        expect(await stateOf(firm, waiting)).toEqual({
          status: SIGNAL_STATUS.ACCEPTED,
          taken: {
            suggestionKind: SUGGESTION_KIND.CREATE_DEADLINE,
            result: { type: "entity", entityId: hearing, workspaceId: matter },
          },
        });
      });
    });
  });
}
