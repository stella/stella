import { eq, inArray } from "drizzle-orm";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  auditLogs,
  contacts,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  searchProjectionRepairQueue,
  workspaceContacts,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import { withDeferredCommitEffects } from "@/api/lib/idempotency/commit-effects";
import { SEARCH_PROJECTION_KIND } from "@/api/lib/search/projection-repair-queue";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { insertOwnerContacts } from "@/api/tests/helpers/owner-contacts";

const contactParties = () => {
  const organizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  const client = { id: createSafeId<"contact">(), displayName: "Client" };
  const party = { id: createSafeId<"contact">(), displayName: "Witness" };
  const other = { id: createSafeId<"contact">(), displayName: "Witness" };
  const matter = {
    id: createSafeId<"workspace">(),
    clientId: client.id,
  };
  const sibling = {
    id: createSafeId<"workspace">(),
    clientId: null,
  };
  const target = {
    id: createSafeId<"workspaceContact">(),
    contactId: party.id,
    workspaceId: matter.id,
    role: "witness" as const,
    notes: "First statement",
  };
  const related = {
    ...target,
    id: createSafeId<"workspaceContact">(),
    workspaceId: sibling.id,
    notes: "Separate statement",
  };
  const retained = {
    ...target,
    id: createSafeId<"workspaceContact">(),
    contactId: other.id,
    notes: "Independent witness",
  };
  return {
    organizationId,
    userId,
    client,
    party,
    other,
    matter,
    sibling,
    target,
    related,
    retained,
  };
};

const seedParties = async (
  db: GatedTestDb,
  {
    organizationId,
    userId,
    client,
    party,
    other,
    matter,
    sibling,
    target,
    related,
    retained,
  }: ReturnType<typeof contactParties>,
) => {
  const createdAt = new Date("2026-01-01T00:00:00Z");
  await db.insert(user).values({
    id: userId,
    name: "Reviewer",
    email: `${userId}@parties.test`,
  });
  await db.insert(organization).values({
    id: organizationId,
    name: "Review",
    slug: organizationId,
    createdAt,
  });
  await db.insert(organizationAccessStates).values({
    organizationId,
    state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
  });
  await db.insert(member).values({
    id: mintAuthProviderIdValue(),
    userId,
    organizationId,
    role: "owner",
    createdAt,
  });
  await insertOwnerContacts(
    db,
    [client, party, other].map((contact) => ({
      ...contact,
      organizationId,
      type: "person" as const,
    })),
  );
  await db.insert(workspaces).values(
    [matter, sibling].map((row) => ({
      ...row,
      name: "Review",
      organizationId,
      reference: row.id,
    })),
  );
  await db.insert(workspaceMembers).values(
    [matter, sibling].map(({ id }) => ({
      userId,
      workspaceId: id,
    })),
  );
  await db.insert(workspaceContacts).values(
    [target, related, retained].map((row) => ({
      ...row,
      organizationId,
    })),
  );
};

const partyEvidence = (
  db: GatedTestDb,
  fixture: ReturnType<typeof contactParties>,
) => {
  const {
    organizationId,
    userId,
    client,
    party,
    other,
    matter,
    sibling,
    target,
    related,
    retained,
  } = fixture;
  const database = markRlsDatabase(db);
  const scope = [matter.id, sibling.id];
  const scopedDb = createScopedDb(database, scope, organizationId, userId);
  const read = async () =>
    await scopedDb(async (tx) => ({
      contacts: new Set(
        await tx
          .select({
            id: contacts.id,
            displayName: contacts.displayName,
          })
          .from(contacts)
          .where(eq(contacts.organizationId, organizationId)),
      ),
      matters: new Set(
        await tx
          .select({
            id: workspaces.id,
            clientId: workspaces.clientId,
          })
          .from(workspaces)
          .where(inArray(workspaces.id, scope)),
      ),
      parties: new Set(
        await tx
          .select({
            id: workspaceContacts.id,
            workspaceId: workspaceContacts.workspaceId,
            contactId: workspaceContacts.contactId,
            role: workspaceContacts.role,
            notes: workspaceContacts.notes,
          })
          .from(workspaceContacts)
          .where(eq(workspaceContacts.organizationId, organizationId)),
      ),
      events: await tx
        .select({
          workspaceId: auditLogs.workspaceId,
          userId: auditLogs.userId,
          action: auditLogs.action,
          resourceId: auditLogs.resourceId,
          resourceType: auditLogs.resourceType,
        })
        .from(auditLogs)
        .where(eq(auditLogs.organizationId, organizationId)),
      repairs: new Set(
        await tx
          .select({
            kind: searchProjectionRepairQueue.kind,
            sourceId: searchProjectionRepairQueue.sourceId,
          })
          .from(searchProjectionRepairQueue)
          .where(
            eq(searchProjectionRepairQueue.organizationId, organizationId),
          ),
      ),
    }));
  return {
    ...fixture,
    database,
    scopedDb,
    scope,
    read,
    before: {
      contacts: new Set([client, party, other]),
      matters: new Set([matter, sibling]),
      parties: new Set([target, related, retained]),
      events: [],
      repairs: new Set(),
    },
    repair: { kind: SEARCH_PROJECTION_KIND.workspace, sourceId: matter.id },
  };
};

export const withContactParties = async (
  databaseUrl: string,
  run: (fixture: ReturnType<typeof partyEvidence>) => Promise<void>,
) => {
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const { db } = openClient();
    const fixture = contactParties();
    try {
      await seedParties(db, fixture);
      // Inspect the committed repair marks without dispatching a background
      // worker against rows the fixture immediately removes.
      await withDeferredCommitEffects(
        async () => await run(partyEvidence(db, fixture)),
        () => false,
      );
    } finally {
      await deleteOrganizationsForTest(db, [fixture.organizationId]);
      await db.delete(user).where(eq(user.id, fixture.userId));
    }
  });
};
