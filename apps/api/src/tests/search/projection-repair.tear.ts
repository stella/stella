import "@/api/tests/setup-env";

import { choice, expect, host, test } from "@anomaly/tear/mbt";
import { TaggedError } from "better-result";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { organization } from "@/api/db/auth-schema";
import {
  contacts,
  contactSearchDocuments,
  searchProjectionRepairQueue,
  workspaces,
  workspaceSearchDocuments,
} from "@/api/db/schema";
import { toSafeId } from "@/api/lib/branded-types";
import {
  drainSearchProjectionRepairQueue,
  enqueueContactSearchRepairs,
  enqueueWorkspaceSearchRepairs,
  flushSearchRepairs,
  SEARCH_PROJECTION_KIND,
  type SearchProjectionRepairDeps,
} from "@/api/lib/search/projection-repair-queue";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";
import { pgliteSearchRepairDeps } from "@/api/tests/search/projection-repair-pglite";

const organizationId = toSafeId<"organization">("org-search-repair-schedule");
const contactId = toSafeId<"contact">("00000000-0000-4000-8000-000000000311");
const workspaceId = toSafeId<"workspace">(
  "00000000-0000-4000-8000-000000000312",
);
const seededName = "Harper Field";
const contactName = (step: number) => `${seededName} ${step}`;
const matterName = "Westmarsh lease review";
const reference = "LEASE-312";
const seededAt = new Date("2026-01-01T00:00:00.000Z");

class InterruptedRepair extends TaggedError("InterruptedRepair")<{
  message: string;
}> {}

const openDatabase = async () => {
  const client = await createTestPglite();
  const db = drizzle({ client });
  await db.insert(organization).values({
    createdAt: seededAt,
    id: organizationId,
    name: "Westmarsh Legal",
    slug: organizationId,
  });
  return { db, deps: pgliteSearchRepairDeps(client) };
};

// Tear isolates trials serially in one host process. Reuse its in-memory
// schema and clear the rows so each trial starts from the same fixture.
let database: ReturnType<typeof openDatabase> | undefined;
const open = async () => {
  database ??= openDatabase();
  const { db, deps } = await database;
  await db
    .delete(searchProjectionRepairQueue)
    .where(eq(searchProjectionRepairQueue.organizationId, organizationId));
  await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
  await db.delete(contacts).where(eq(contacts.id, contactId));
  await db.insert(contacts).values({
    createdAt: seededAt,
    id: contactId,
    organizationId,
    type: "person",
    displayName: seededName,
    updatedAt: seededAt,
  });
  await db.insert(workspaces).values({
    createdAt: seededAt,
    id: workspaceId,
    organizationId,
    clientId: contactId,
    lastActivityAt: seededAt,
    name: matterName,
    reference,
  });

  const edit = async (displayName: string) =>
    await db.transaction(async (tx) => {
      await tx
        .update(contacts)
        .set({ displayName, updatedAt: seededAt })
        .where(eq(contacts.id, contactId));
      await enqueueContactSearchRepairs(testTransaction(tx), [contactId]);
    });

  const flushContact = async (repair = deps.repair.contact) =>
    await flushSearchRepairs({
      deps: { ...deps, repair: { ...deps.repair, contact: repair } },
      kind: SEARCH_PROJECTION_KIND.contact,
      sourceIds: [contactId],
    });

  const flushMatter = async (repair = deps.repair.workspace) =>
    await flushSearchRepairs({
      deps: { ...deps, repair: { ...deps.repair, workspace: repair } },
      kind: SEARCH_PROJECTION_KIND.workspace,
      sourceIds: [workspaceId],
    });

  const interrupt: SearchProjectionRepairDeps["repair"]["workspace"] = () => {
    throw new InterruptedRepair({ message: "Projection repair interrupted" });
  };
  const duplicateFailures = async () => {
    await db.transaction(async (tx) => {
      await enqueueWorkspaceSearchRepairs(testTransaction(tx), [workspaceId]);
    });
    let overlappingAttempts = 0;
    await flushMatter(async (claim, lookup) => {
      const first = await flushMatter(interrupt);
      overlappingAttempts += first.failed;
      return await interrupt(claim, lookup);
    });
    return overlappingAttempts;
  };

  const matterDocument = async () =>
    (
      await db
        .select({
          generation: workspaceSearchDocuments.previewGeneration,
          text: workspaceSearchDocuments.searchableText,
          title: workspaceSearchDocuments.title,
        })
        .from(workspaceSearchDocuments)
        .where(eq(workspaceSearchDocuments.workspaceId, workspaceId))
    ).at(0);
  const pendingMatter = async () =>
    (
      await db
        .select({
          attempts: searchProjectionRepairQueue.attempts,
          revision: searchProjectionRepairQueue.revision,
          delayed: sql<boolean>`${searchProjectionRepairQueue.nextAttemptAt} > now()`,
        })
        .from(searchProjectionRepairQueue)
        .where(eq(searchProjectionRepairQueue.sourceId, workspaceId))
    ).at(0);

  const snapshot = async () => {
    const [party, matter, dirty, delayed] = await Promise.all([
      db
        .select({ title: contactSearchDocuments.title })
        .from(contactSearchDocuments)
        .where(eq(contactSearchDocuments.contactId, contactId)),
      matterDocument(),
      db
        .select({ attempts: searchProjectionRepairQueue.attempts })
        .from(searchProjectionRepairQueue)
        .where(eq(searchProjectionRepairQueue.sourceId, contactId)),
      pendingMatter(),
    ]);
    return {
      partyName: party.at(0)?.title ?? null,
      matterText: matter?.text ?? null,
      contactDirty: dirty.length !== 0,
      matterAttempts: delayed?.attempts ?? null,
      matterDelayed: delayed?.delayed ?? false,
    };
  };

  const deleteContact = async () =>
    await db.transaction(async (tx) => {
      await tx
        .update(workspaces)
        .set({ clientId: null })
        .where(eq(workspaces.id, workspaceId));
      await tx.delete(contacts).where(eq(contacts.id, contactId));
      await enqueueWorkspaceSearchRepairs(testTransaction(tx), [workspaceId]);
    });

  const retryMatter = async () => {
    await db
      .update(searchProjectionRepairQueue)
      .set({ nextAttemptAt: sql`now()` })
      .where(eq(searchProjectionRepairQueue.sourceId, workspaceId));
    await drainSearchProjectionRepairQueue({ deps });
  };

  return {
    deps,
    deleteContact,
    duplicateFailures,
    edit,
    flushContact,
    flushMatter,
    matterDocument,
    pendingMatter,
    retryMatter,
    snapshot,
    step: 0,
    overlappingAttempts: 0,
    prematureRepairs: 0,
    lateWorkerStable: true,
  };
};

type Action = {
  op: "edit" | "flush" | "takeover" | "overlap" | "delete" | "retry";
};
type App = Awaited<ReturnType<typeof open>>;
type Snapshot = Awaited<ReturnType<App["snapshot"]>> & {
  overlappingAttempts: number;
  prematureRepairs: number;
  lateWorkerStable: boolean;
};

const search = host<App, Action, Action, Snapshot>({
  open,
  async act(app, action) {
    app.step++;
    app.overlappingAttempts = 0;
    app.prematureRepairs = 0;
    app.lateWorkerStable = true;
    switch (action.op) {
      case "edit":
        await app.edit(contactName(app.step));
        break;
      case "flush":
        await app.flushContact();
        break;
      case "takeover":
        // Make the first claim stale before replaying it. Only the newer
        // contact repair can publish and mark the related matter.
        await app.flushContact(async (claim, lookup) => {
          await app.edit(contactName(app.step));
          await app.flushContact();
          app.overlappingAttempts = await app.duplicateFailures();
          const before = {
            pending: await app.pendingMatter(),
            projection: await app.matterDocument(),
          };
          const repaired = await app.deps.repair.contact(claim, lookup);
          const after = {
            pending: await app.pendingMatter(),
            projection: await app.matterDocument(),
          };
          app.lateWorkerStable =
            before.pending?.revision === after.pending?.revision &&
            before.projection?.generation === after.projection?.generation;
          return repaired;
        });
        break;
      case "overlap": {
        app.overlappingAttempts = await app.duplicateFailures();
        const lateFlush = await app.flushMatter();
        app.prematureRepairs = lateFlush.repaired;
        break;
      }
      case "delete":
        await app.flushContact(async (claim, lookup) => {
          await app.deleteContact();
          return await app.deps.repair.contact(claim, lookup);
        });
        break;
      case "retry":
        await app.retryMatter();
        break;
    }
    return action;
  },
  async observe(app) {
    return {
      ...(await app.snapshot()),
      overlappingAttempts: app.overlappingAttempts,
      prematureRepairs: app.prematureRepairs,
      lateWorkerStable: app.lateWorkerStable,
    };
  },
});

type Model = {
  step: number;
  liveContact: string | null;
  partyName: string | null;
  matterText: string | null;
  contactDirty: boolean;
  matterAttempts: number | null;
  matterDelayed: boolean;
  overlappingAttempts: number;
};

const initial = (): Model => ({
  step: 0,
  liveContact: seededName,
  partyName: null,
  matterText: null,
  contactDirty: false,
  matterAttempts: null,
  matterDelayed: false,
  overlappingAttempts: 0,
});

export default test<
  Action,
  ReturnType<typeof initial>,
  { search: typeof search }
>({
  id: "search-projection-repair-schedules",
  hosts: { search },
  maxSteps: 14,
  state: initial,
  choices: ({ state }) => [
    choice<Action>({ op: "overlap" }),
    choice<Action>({ op: "retry" }, 2),
    ...(state.liveContact === null ? [] : [choice<Action>({ op: "edit" }, 3)]),
    ...(state.contactDirty
      ? [
          choice<Action>({ op: "flush" }, 2),
          choice<Action>({ op: "takeover" }, 3),
          choice<Action>({ op: "delete" }),
        ]
      : []),
  ],
  act(w, action) {
    const s = w.state;
    s.step++;
    s.overlappingAttempts = 0;
    switch (action.op) {
      case "edit":
        s.liveContact = contactName(s.step);
        s.contactDirty = true;
        break;
      case "flush":
      case "retry":
      case "takeover":
        if (action.op === "takeover") {
          s.liveContact = contactName(s.step);
        }
        if (s.contactDirty || s.matterAttempts !== null) {
          s.matterText =
            s.liveContact === null
              ? reference
              : `${reference} ${s.liveContact}`;
        }
        if (s.contactDirty) {
          s.partyName = s.liveContact;
          s.contactDirty = false;
        }
        s.matterAttempts = action.op === "takeover" ? 1 : null;
        s.matterDelayed = action.op === "takeover";
        s.overlappingAttempts = action.op === "takeover" ? 1 : 0;
        break;
      case "overlap":
        s.matterAttempts = 1;
        s.matterDelayed = true;
        s.overlappingAttempts = 1;
        break;
      case "delete":
        s.liveContact = null;
        s.partyName = null;
        s.contactDirty = false;
        s.matterAttempts = 0;
        s.matterDelayed = false;
        break;
    }
    w.hosts.search.send(action);
  },
  check({ state, snapshots }) {
    const actual = snapshots.search;
    expect(actual.partyName, "latest-contact-name").toEqual(state.partyName);
    expect(actual.matterText, "related-matter-search-text").toEqual(
      state.matterText,
    );
    expect(actual.contactDirty, "durable-contact-work").toEqual(
      state.contactDirty,
    );
    expect(
      [actual.matterAttempts, actual.matterDelayed],
      "durable-matter-retry",
    ).toEqual([state.matterAttempts, state.matterDelayed]);
    expect(actual.overlappingAttempts, "duplicate-claim-exercised").toEqual(
      state.overlappingAttempts,
    );
    expect(actual.prematureRepairs, "delayed-flush-respects-backoff").toEqual(
      0,
    );
    expect(
      actual.lateWorkerStable,
      "retired-contact-leaves-matter-untouched",
    ).toEqual(true);
  },
});
