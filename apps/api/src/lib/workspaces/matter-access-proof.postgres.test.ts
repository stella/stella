import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { member, organization, user } from "@/api/db/auth-schema";
import { workspaceMembers, workspaces } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withMatterAccess } from "@/api/lib/workspaces/matter-access-proof";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { testTransaction } from "@/api/tests/helpers/test-transaction";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

// Two organizations; the member belongs to the first and is assigned to its
// `assigned` matter only. Each organization also holds a matter of its own.
const seed = async (db: GatedTestDb) => {
  const suffix = Bun.randomUUIDv7().replaceAll("-", "");
  const home = mintAuthProviderId<"organization">();
  const other = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  const assigned = createSafeId<"workspace">();
  const unassigned = createSafeId<"workspace">();
  const foreign = createSafeId<"workspace">();
  await db.insert(organization).values([
    {
      id: home,
      name: "Kancelář Novák",
      slug: `proof-home-${suffix}`,
      createdAt: new Date(),
    },
    {
      id: other,
      name: "Advokátní kancelář Černá",
      slug: `proof-other-${suffix}`,
      createdAt: new Date(),
    },
  ]);
  await db.insert(user).values({
    id: userId,
    name: "Jiří Dvořák",
    email: `proof-member-${suffix}@example.test`,
  });
  await db.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId: home,
    userId,
    role: "member",
    createdAt: new Date(),
  });
  await db.insert(workspaces).values([
    {
      id: assigned,
      organizationId: home,
      name: "Smlouva o dílo",
      reference: `a-${suffix}`,
    },
    {
      id: unassigned,
      organizationId: home,
      name: "Spor o nájem",
      reference: `u-${suffix}`,
    },
    {
      id: foreign,
      organizationId: other,
      name: "Cizí věc",
      reference: `f-${suffix}`,
    },
  ]);
  await db.insert(workspaceMembers).values({ workspaceId: assigned, userId });
  const cleanUp = async () => {
    await deleteOrganizationsForTest(db, [home]);
    await deleteOrganizationsForTest(db, [other]);
    await db.delete(user).where(eq(user.id, userId));
  };
  return { assigned, cleanUp, foreign, home, unassigned, userId };
};

type AttemptOptions = {
  need?: "read" | "write";
  role?: "member" | "external";
  lock?: () => Promise<Result<void, HandlerError>>;
};

if (!databaseUrl || !runPostgresTests) {
  describe.skip("matter access evidence (postgres)", () => {
    test("requires DATABASE_URL and STELLA_RUN_POSTGRES_TESTS=true", () =>
      expect(true).toBe(true));
  });
} else {
  test("evidence is issued only for a matter the member reaches and may use, as it stands once the locks are held", async () => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient({ max: 1 });
      const seeded = await seed(db);
      try {
        const attempt = async (
          workspaceId: typeof seeded.assigned,
          { need = "read", role = "member", lock }: AttemptOptions = {},
        ) => {
          let runs = 0;
          const outcome = await db.transaction(
            async (tx) =>
              await withMatterAccess(
                {
                  tx: testTransaction(tx),
                  organizationId: seeded.home,
                  userId: seeded.userId,
                  workspaceId,
                  need,
                  role: sessionMemberRole(role),
                  ...(lock === undefined ? {} : { lock }),
                },
                async ({ actor, matter, proof }) => {
                  runs += 1;
                  expect(actor.value).toBe(seeded.userId);
                  expect(matter.value).toBe(workspaceId);
                  expect(proof.organizationId.value).toBe(seeded.home);
                  expect(proof.kind).toBe(
                    need === "write" ? "MatterWritable" : "MatterReadable",
                  );
                  return Result.ok("ran");
                },
              ),
          );
          return { outcome, runs };
        };
        const free = async () => await Promise.resolve(Result.ok(undefined));

        for (const allowed of [
          await attempt(seeded.assigned),
          await attempt(seeded.assigned, { need: "write" }),
          await attempt(seeded.assigned, { role: "external" }),
          await attempt(seeded.assigned, { need: "write", lock: free }),
        ]) {
          expect(allowed.runs).toBe(1);
          expect(allowed.outcome.unwrap()).toBe("ran");
        }

        // An existing matter of another organization, an unassigned matter
        // of the member's own organization, and a write by a role that only
        // reads are all refused before the continuation runs.
        for (const refused of [
          await attempt(seeded.foreign),
          await attempt(seeded.foreign, { need: "write" }),
          await attempt(seeded.unassigned),
          await attempt(seeded.unassigned, { need: "write" }),
          await attempt(seeded.assigned, { need: "write", role: "external" }),
        ]) {
          expect(refused.runs).toBe(0);
          expect(refused.outcome).toMatchObject({ error: { status: 403 } });
        }

        const taken = await attempt(seeded.assigned, {
          lock: async () =>
            Result.err(new HandlerError({ status: 409, message: "Taken" })),
        });
        expect(taken.runs).toBe(0);
        expect(taken.outcome).toMatchObject({ error: { status: 409 } });

        // Access withdrawn while the lock was awaited counts at once.
        const { db: administrator } = openClient({ max: 1 });
        const withdrawn = await attempt(seeded.assigned, {
          lock: async () => {
            await administrator
              .delete(workspaceMembers)
              .where(eq(workspaceMembers.workspaceId, seeded.assigned));
            return Result.ok(undefined);
          },
        });
        expect(withdrawn.runs).toBe(0);
        expect(withdrawn.outcome).toMatchObject({ error: { status: 403 } });
      } finally {
        await seeded.cleanUp();
      }
    });
  });
}
