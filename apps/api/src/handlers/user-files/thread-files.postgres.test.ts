import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  chatThreads,
  chatThreadShares,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  userFiles,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createMembershipSafeDb, markRlsDatabase } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import { createUserFileKey } from "@/api/lib/file-key";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";

// Who may delete a file of a shared chat thread, by the migrated schema's row
// policies: its uploader while they may write the thread, and the thread's
// owner while they reach the thread.

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const createdAt = new Date("2026-11-02T08:30:00.000Z");
const MEMBERS = ["owner", "uploader", "coworker", "reader"] as const;

const seedFixture = async (db: GatedTestDb) => {
  const organizationId = mintAuthProviderId<"organization">();
  const otherOrganizationId = mintAuthProviderId<"organization">();
  const people = {
    owner: mintAuthProviderId<"user">(),
    uploader: mintAuthProviderId<"user">(),
    coworker: mintAuthProviderId<"user">(),
    reader: mintAuthProviderId<"user">(),
    outsider: mintAuthProviderId<"user">(),
  };
  const organizationOf = (person: keyof typeof people) =>
    person === "outsider" ? otherOrganizationId : organizationId;
  await db.insert(organization).values(
    [organizationId, otherOrganizationId].map((id) => ({
      id,
      name: "Harbour Legal",
      slug: id,
      createdAt,
    })),
  );
  await db.insert(organizationAccessStates).values(
    [organizationId, otherOrganizationId].map((id) => ({
      organizationId: id,
      state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
    })),
  );
  const everyone = [...MEMBERS, "outsider"] as const;
  await db.insert(user).values(
    everyone.map((person) => ({
      id: people[person],
      name: person,
      email: `${people[person]}@harbour.example`,
    })),
  );
  await db.insert(member).values(
    everyone.map((person) => ({
      id: mintAuthProviderIdValue(),
      organizationId: organizationOf(person),
      userId: people[person],
      role: "member",
      createdAt,
    })),
  );
  const matter = createSafeId<"workspace">();
  await db.insert(workspaces).values({
    id: matter,
    organizationId,
    name: "Harbour lease",
    reference: `HL-${matter}`,
  });
  await db.insert(workspaceMembers).values(
    MEMBERS.map((person) => ({
      workspaceId: matter,
      userId: people[person],
    })),
  );
  const threadId = createSafeId<"chatThread">();
  await db.insert(chatThreads).values({
    id: threadId,
    organizationId,
    userId: people.owner,
    workspaceId: matter,
    dataWorkspaceIds: [matter],
    title: "Lease review",
  });
  await db.insert(chatThreadShares).values(
    (
      [
        ["uploader", "cowork"],
        ["coworker", "cowork"],
        ["reader", "view"],
      ] as const
    ).map(([person, role]) => ({
      threadId,
      organizationId,
      targetKind: "member" as const,
      userId: people[person],
      role,
      invitedByUserId: people.owner,
    })),
  );
  return { db, organizationId, organizationOf, people, matter, threadId };
};

type Fixture = Awaited<ReturnType<typeof seedFixture>>;
type Person = keyof Fixture["people"];

const withFixture = async (run: (fixture: Fixture) => Promise<void>) => {
  if (!databaseUrl) {
    panic("DATABASE_URL required for chat file policy tests");
  }
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const { db } = openClient();
    const fixture = await seedFixture(db);
    try {
      await run(fixture);
    } finally {
      await db
        .delete(userFiles)
        .where(eq(userFiles.threadId, fixture.threadId));
      await db.delete(chatThreads).where(eq(chatThreads.id, fixture.threadId));
      await db.delete(workspaces).where(eq(workspaces.id, fixture.matter));
      await deleteOrganizationsForTest(db, [
        fixture.organizationId,
        fixture.organizationOf("outsider"),
      ]);
      await db
        .delete(user)
        .where(inArray(user.id, Object.values(fixture.people)));
    }
  });
};

/** Whether `person` deletes, and whether they rename, a file of `uploader`. */
const writesOf = async (
  { db, organizationId, organizationOf, people, threadId }: Fixture,
  person: Person,
) => {
  const fileId = createSafeId<"userFile">();
  await db.insert(userFiles).values({
    id: fileId,
    userId: people.uploader,
    fileName: "exhibit.pdf",
    mimeType: "application/pdf",
    sizeBytes: 10,
    sha256Hex: "e".repeat(64),
    s3Key: createUserFileKey({
      fileId,
      mimeType: "application/pdf",
      organizationId,
    }),
    threadId,
  });
  const written = await createMembershipSafeDb(markRlsDatabase(db), {
    organizationId: organizationOf(person),
    serverValidatedWorkspaceIds: [],
    userId: people[person],
  })(async (tx) => ({
    renames:
      (
        await tx
          .update(userFiles)
          .set({ fileName: "renamed.pdf" })
          .where(eq(userFiles.id, fileId))
          .returning({ id: userFiles.id })
      ).length === 1,
    deletes:
      (
        await tx
          .delete(userFiles)
          .where(eq(userFiles.id, fileId))
          .returning({ id: userFiles.id })
      ).length === 1,
  }));
  return written.unwrap();
};

describe.skipIf(!runPostgresTests)(
  "a file a co-worker sent to a thread",
  () => {
    test("is deleted by its uploader and by the thread's owner, and changed by its uploader alone", async () => {
      await withFixture(async (fixture) => {
        expect({
          owner: await writesOf(fixture, "owner"),
          uploader: await writesOf(fixture, "uploader"),
          coworker: await writesOf(fixture, "coworker"),
          reader: await writesOf(fixture, "reader"),
          outsider: await writesOf(fixture, "outsider"),
        }).toEqual({
          owner: { deletes: true, renames: false },
          uploader: { deletes: true, renames: true },
          coworker: { deletes: false, renames: false },
          reader: { deletes: false, renames: false },
          outsider: { deletes: false, renames: false },
        });
      });
    });

    test("stays when the thread's owner no longer reaches its matter", async () => {
      await withFixture(async (fixture) => {
        await fixture.db
          .delete(workspaceMembers)
          .where(eq(workspaceMembers.userId, fixture.people.owner));
        expect(await writesOf(fixture, "owner")).toEqual({
          deletes: false,
          renames: false,
        });
      });
    });
  },
);
