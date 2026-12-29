import { panic } from "better-result";
import { and, eq, inArray } from "drizzle-orm";

import type { TaskStatus } from "@stll/api-contract/entity-options";
import type { InboxList } from "@stll/api-contract/inbox";
import {
  SCOUT_KEY,
  SIGNAL_KIND,
  SIGNAL_KIND_ORIGIN,
  SIGNAL_SEVERITY,
  SIGNAL_STATUS,
  SUGGESTION_KIND,
} from "@stll/api-contract/signals";
import type {
  SignalEvidence,
  SignalSubject,
  SignalSuggestion,
} from "@stll/api-contract/signals";
import { WORK_OBLIGATION_STATUS } from "@stll/api-contract/workflow-status";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { Temporal } from "@stll/time";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  entities,
  inboxItemMarks,
  owedWork,
  SIGNAL_EVENT_TYPE,
  signalEvents,
  signals,
  taskAssignees,
  workObligations,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import {
  createMembershipSafeDb,
  createMembershipScopedDb,
  markRlsDatabase,
} from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { InboxItemRef } from "@/api/lib/signals/inbox/marks";
import {
  countInboxItems,
  readInboxItem,
  readInboxPage,
} from "@/api/lib/signals/inbox/read";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { memberReachesMatterSql } from "@/api/lib/workspaces/authorized-workspace-ids";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";

const ROLES = {
  petra: "owner",
  alice: "member",
  bob: "member",
  iva: "intern",
} as const;
export type FirmPerson = keyof typeof ROLES;
export const FIRM_PEOPLE = [
  "petra",
  "alice",
  "bob",
  "iva",
] as const satisfies readonly FirmPerson[];

const NAMES = {
  petra: "Petra Dvořáková",
  alice: "Alice Johnson",
  bob: "Bob Tallis",
  iva: "Iva Horáková",
} as const satisfies Record<FirmPerson, string>;

type NewTask = {
  matter: SafeId<"workspace">;
  title?: string;
  due?: string | null;
  deadline?: string | null;
  status?: TaskStatus | null;
  people?: readonly FirmPerson[];
  owner?: FirmPerson | null;
  acknowledged?: boolean;
  /** The obligation is closed although the task may be open. */
  closedWork?: boolean;
  readOnly?: boolean;
};

type NewSignal = {
  matter: SafeId<"workspace"> | null;
  evidence: SignalEvidence;
  title?: string;
  assignee?: FirmPerson | null;
  createdBy?: FirmPerson | null;
  suggestions?: SignalSuggestion[];
  /** The entry of the matter it reports on; otherwise the matter itself. */
  about?: SafeId<"entity"> | null;
};

type NewMark = {
  by: FirmPerson;
  item:
    | { task: SafeId<"entity">; matter: SafeId<"workspace"> }
    | { signal: SafeId<"signal">; matter: SafeId<"workspace"> | null };
  laterUntil?: string | undefined;
  seen?: boolean;
  passedOnTo?: FirmPerson | undefined;
};

const signalSubject = (
  workspaceId: SafeId<"workspace"> | null,
  about: SafeId<"entity"> | null,
): SignalSubject => {
  if (workspaceId === null) {
    return { type: "none" };
  }
  return about === null
    ? { type: "workspace", workspaceId }
    : { type: "entity", workspaceId, entityId: about };
};

/** A small firm on a real database, whose people read their own Inbox. */
export const seedInboxFirm = async (db: GatedTestDb) => {
  const organizationId = mintAuthProviderId<"organization">();
  const people = {
    petra: mintAuthProviderId<"user">(),
    alice: mintAuthProviderId<"user">(),
    bob: mintAuthProviderId<"user">(),
    iva: mintAuthProviderId<"user">(),
  } satisfies Record<FirmPerson, SafeId<"user">>;
  const createdAt = new Date("2026-01-05T08:00:00Z");
  await db.insert(user).values(
    FIRM_PEOPLE.map((person) => ({
      id: people[person],
      name: NAMES[person],
      email: `${people[person]}@example.test`,
      emailVerified: true,
    })),
  );
  await db.insert(organization).values({
    id: organizationId,
    name: "Dvořáková a partneři",
    slug: organizationId,
    createdAt,
  });
  await recordNewOrganizationAccessState(db, {
    organizationId,
    now: createdAt,
  });
  await db.insert(member).values(
    FIRM_PEOPLE.map((person) => ({
      id: mintAuthProviderIdValue(),
      organizationId,
      userId: people[person],
      role: ROLES[person],
      createdAt,
    })),
  );

  const matter = async ({
    name,
    assigned,
    lead = null,
    visibility = "assigned_only",
  }: {
    name: string;
    assigned: readonly FirmPerson[];
    lead?: FirmPerson | null;
    visibility?: "all_members" | "admins_and_assigned" | "assigned_only";
  }) => {
    const id = createSafeId<"workspace">();
    // Together, as the database asks: a restricted matter has its people.
    await db.transaction(async (tx) => {
      await tx.insert(workspaces).values({
        id,
        organizationId,
        name,
        reference: id.slice(-12),
        visibility,
        leadUserId: lead === null ? null : people[lead],
      });
      if (assigned.length > 0) {
        await tx.insert(workspaceMembers).values(
          assigned.map((person) => ({
            id: createSafeId<"workspaceMember">(),
            workspaceId: id,
            userId: people[person],
          })),
        );
      }
    });
    return id;
  };

  const task = async ({
    matter: workspaceId,
    title = "Send the signed lease to the client",
    due = null,
    deadline = null,
    status = "open",
    people: assigned = [],
    owner = null,
    acknowledged = true,
    closedWork = false,
    readOnly = false,
  }: NewTask) => {
    const id = createSafeId<"entity">();
    await db.insert(entities).values({
      id,
      workspaceId,
      kind: "task",
      name: title,
      status,
      dueDate: due,
      readOnly,
    });
    if (assigned.length > 0) {
      await db.insert(taskAssignees).values(
        assigned.map((person) => ({
          workspaceId,
          entityId: id,
          userId: people[person],
          role: "assignee" as const,
        })),
      );
    }
    if (owner !== null || deadline !== null) {
      const accepted = owner !== null && acknowledged;
      const openStatus = accepted
        ? WORK_OBLIGATION_STATUS.ACTIVE
        : WORK_OBLIGATION_STATUS.AWAITING_ACKNOWLEDGEMENT;
      const ownedStatus =
        owner === null ? WORK_OBLIGATION_STATUS.UNASSIGNED : openStatus;
      await db.insert(workObligations).values({
        entityId: id,
        workspaceId,
        status: closedWork ? WORK_OBLIGATION_STATUS.COMPLETED : ownedStatus,
        ownerUserId: owner === null ? null : people[owner],
        acknowledgedAt: accepted ? createdAt : null,
        acknowledgedByUserId: accepted ? people[owner] : null,
        hardDeadlineDate: deadline,
      });
    }
    return id;
  };

  const signal = async ({
    matter: workspaceId,
    evidence,
    title = "Check the rent review clause",
    assignee = null,
    createdBy = null,
    suggestions = [],
    about = null,
  }: NewSignal) => {
    const id = createSafeId<"signal">();
    const { kind } = evidence;
    await db.insert(signals).values({
      id,
      organizationId,
      workspaceId,
      kind,
      origin: SIGNAL_KIND_ORIGIN[kind],
      confidence: SIGNAL_KIND_ORIGIN[kind] === "model" ? 0.9 : null,
      scoutKey: SCOUT_KEY.MANUAL_REQUEST,
      severity: SIGNAL_SEVERITY.NOTICE,
      title,
      summary: title,
      subject: signalSubject(workspaceId, about),
      evidence,
      suggestions,
      dedupeKey: id,
      assigneeUserId: assignee === null ? null : people[assignee],
      createdByUserId: createdBy === null ? null : people[createdBy],
    });
    return id;
  };

  /** Accepts a request as a task, or dismisses it, as one person. */
  const decide = async (
    by: FirmPerson,
    signalId: SafeId<"signal">,
    becameTask: { task: SafeId<"entity">; matter: SafeId<"workspace"> } | null,
  ) => {
    const accepted = becameTask !== null;
    await db
      .update(signals)
      .set({
        status: accepted ? SIGNAL_STATUS.ACCEPTED : SIGNAL_STATUS.DISMISSED,
        resolvedAt: new Date(),
        acceptedResult: accepted
          ? {
              suggestionKind: SUGGESTION_KIND.CREATE_TASK,
              result: {
                type: "entity",
                entityId: becameTask.task,
                workspaceId: becameTask.matter,
              },
            }
          : null,
      })
      .where(eq(signals.id, signalId));
    await db.insert(signalEvents).values({
      id: createSafeId<"signalEvent">(),
      organizationId,
      signalId,
      type: accepted ? SIGNAL_EVENT_TYPE.ACCEPTED : SIGNAL_EVENT_TYPE.DISMISSED,
      actorUserId: people[by],
    });
  };

  const finish = async (id: SafeId<"entity">) => {
    await db
      .update(entities)
      .set({ status: "done", updatedAt: new Date() })
      .where(eq(entities.id, id));
  };

  const readerDb = (person: FirmPerson) =>
    createMembershipSafeDb(markRlsDatabase(db), {
      organizationId,
      userId: people[person],
      serverValidatedWorkspaceIds: [],
    });

  const mark = async ({
    by,
    item,
    laterUntil,
    seen = false,
    passedOnTo,
  }: NewMark) => {
    const values = {
      laterUntil: laterUntil ?? null,
      seenAt: seen ? new Date() : null,
      passedOnAt: passedOnTo === undefined ? null : new Date(),
      passedOnTo: passedOnTo === undefined ? null : people[passedOnTo],
    };
    // As the person, through the row policies: nobody else can write it.
    const written = await readerDb(by)(async (tx) => {
      await tx
        .insert(inboxItemMarks)
        .values({
          id: createSafeId<"inboxItemMark">(),
          organizationId,
          workspaceId: item.matter,
          userId: people[by],
          entityId: "task" in item ? item.task : null,
          signalId: "signal" in item ? item.signal : null,
          ...values,
        })
        .onConflictDoUpdate({
          target: [
            inboxItemMarks.userId,
            "task" in item ? inboxItemMarks.entityId : inboxItemMarks.signalId,
          ],
          set: values,
        });
    });
    written.unwrap();
  };

  const reader = (person: FirmPerson, asOf: string) => ({
    organizationId,
    userId: people[person],
    memberRole: sessionMemberRole(ROLES[person]),
    asOf,
    now: new Date(
      Temporal.PlainDate.from(asOf).toZonedDateTime({
        timeZone: "UTC",
        plainTime: "12:00",
      }).epochMilliseconds,
    ),
  });

  /** What a person's request to a root route carries. */
  const request = (
    person: FirmPerson,
    {
      method,
      route,
    }: { method: "GET" | "POST" | "PUT" | "PATCH"; route: string },
  ) => {
    const sent = new Request(`https://example.test${route}`, { method });
    const scope = {
      organizationId,
      userId: people[person],
      serverValidatedWorkspaceIds: [],
    };
    return {
      memberRole: sessionMemberRole(ROLES[person]),
      route,
      request: sent,
      session: { activeOrganizationId: organizationId },
      user: { id: people[person] },
      safeDb: createMembershipSafeDb(markRlsDatabase(db), scope),
      scopedDb: createMembershipScopedDb(markRlsDatabase(db), scope),
      audit: createAuditRecorder({
        organizationId,
        workspaceId: null,
        userId: people[person],
        request: sent,
        server: null,
      }),
    };
  };

  /** A person's view, page by page, as a request reads it. */
  const inbox = async (person: FirmPerson, view: InboxList, asOf: string) => {
    const page = await readerDb(person)(
      async (tx) =>
        await readInboxPage(tx, {
          view,
          reader: reader(person, asOf),
          limit: 100,
          cursor: undefined,
        }),
    );
    return page.unwrap().unwrap().items;
  };
  /** One item of a person's view, as a request for it alone reads it. */
  const inboxItem = async ({
    person,
    view,
    asOf,
    item,
  }: {
    person: FirmPerson;
    view: InboxList;
    asOf: string;
    item: InboxItemRef;
  }) =>
    (
      await readerDb(person)(
        async (tx) =>
          await readInboxItem(tx, { view, reader: reader(person, asOf), item }),
      )
    ).unwrap();
  const counts = async (person: FirmPerson, asOf: string) =>
    (
      await readerDb(person)(
        async (tx) => await countInboxItems(tx, reader(person, asOf)),
      )
    ).unwrap();

  /** Whether a person can open a matter now, by the database's own rule. */
  const reaches = async (person: FirmPerson, id: SafeId<"workspace">) => {
    const [row] = await db
      .select({
        reaches: memberReachesMatterSql(
          { organizationId, userId: people[person] },
          id,
        ),
      })
      .from(user)
      .where(eq(user.id, people[person]));
    return row?.reaches === true;
  };

  /** Takes a person out of a matter; what they held there stays recorded. */
  const leaveMatter = async (
    person: FirmPerson,
    workspaceId: SafeId<"workspace">,
  ) => {
    const rows = await db
      .select({ id: workspaceMembers.id, userId: workspaceMembers.userId })
      .from(workspaceMembers)
      .where(eq(workspaceMembers.workspaceId, workspaceId));
    const row =
      rows.find(({ userId }) => userId === people[person]) ??
      panic("The person is not in the matter");
    await db.delete(workspaceMembers).where(eq(workspaceMembers.id, row.id));
  };

  /** Waits until the news of signals is sent, which another pool does. */
  const newsSent = async () =>
    await waitForExternalState({
      description: "the news of signals is sent",
      read: async () =>
        (await db.$count(
          owedWork,
          and(
            eq(owedWork.organizationId, organizationId),
            eq(owedWork.kind, "signal_event"),
          ),
        )) === 0,
    });

  return {
    db,
    newsSent,
    organizationId,
    people,
    names: NAMES,
    matter,
    task,
    signal,
    decide,
    finish,
    mark,
    reader,
    write: async <T>(
      person: FirmPerson,
      run: (tx: Transaction) => Promise<T>,
    ) => await readerDb(person)(run),
    request,
    inbox,
    inboxItem,
    counts,
    leaveMatter,
    reaches,
  };
};
export type InboxFirm = Awaited<ReturnType<typeof seedInboxFirm>>;

export const requestEvidence = (description: string): SignalEvidence => ({
  kind: SIGNAL_KIND.REQUEST_SUBMITTED,
  description,
  attachments: [],
});

export const hearingEvidence = (currentAt: string): SignalEvidence => ({
  kind: SIGNAL_KIND.HEARING_CHANGED,
  courtName: "Městský soud v Brně",
  caseNumber: "24 C 117/2026",
  previousAt: null,
  currentAt,
  hearingType: "Jednání",
  sourceUrl: null,
});

export const unacknowledgedEvidence = (
  obligationEntityId: SafeId<"entity">,
  ownerUserId: SafeId<"user">,
): SignalEvidence => ({
  kind: SIGNAL_KIND.WORK_UNACKNOWLEDGED,
  obligationEntityId,
  ownerUserId,
  assignedAt: "2026-12-20T09:00:00.000Z",
  daysWaiting: 8,
  workingTargetDate: null,
  hardDeadlineDate: null,
});

/** Runs against one such firm and removes it afterwards. */
export const withInboxFirm = async (
  databaseUrl: string,
  run: (firm: InboxFirm) => Promise<void>,
) =>
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const { db } = openClient({ max: 2 });
    const firm = await seedInboxFirm(db);
    try {
      await run(firm);
      await firm.newsSent();
    } finally {
      await deleteOrganizationsForTest(db, [firm.organizationId]);
      await db.delete(user).where(inArray(user.id, Object.values(firm.people)));
    }
  });
