import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { member, organization, user } from "@/api/db/auth-schema";
import { contacts } from "@/api/db/schema";
import { createSafeDb, markRlsDatabase } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";

import updateContact from "./update";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!databaseUrl || !runPostgresTests) {
  describe.skip("contact currency restatement (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  test("tax ID, VAT ID, VAT-payer status and invoice language persist and clear", async () => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient();
      const organizationId = mintAuthProviderId<"organization">();
      const userId = mintAuthProviderId<"user">();
      const contactId = createSafeId<"contact">();
      let userInserted = false;
      let organizationInserted = false;
      try {
        await db.insert(user).values({
          id: userId,
          name: "Billing",
          email: `${userId}@billing.test`,
        });
        userInserted = true;
        await db.insert(organization).values({
          id: organizationId,
          name: "Billing",
          slug: organizationId,
          createdAt: new Date("2026-01-01T00:00:00Z"),
        });
        organizationInserted = true;
        await db.insert(member).values({
          id: mintAuthProviderIdValue(),
          organizationId,
          userId,
          role: "owner",
          createdAt: new Date("2026-01-01T00:00:00Z"),
        });
        await db.transaction(async (tx) => {
          await tx.execute(
            sql`SELECT set_config('app.organization_id', ${organizationId}, true)`,
          );
          await tx.insert(contacts).values({
            id: contactId,
            organizationId,
            type: "organization",
            displayName: "Šťastný a Ďuriš s. r. o.",
          });
        });
        const update = async (
          body: Parameters<typeof updateContact.handler>[0]["body"],
        ) =>
          await updateContact.handler(
            createTestHandlerContext<
              Parameters<typeof updateContact.handler>[0]
            >({
              scopedDb: NO_DB,
              audit: auditRecorderDouble(),
              memberRole: sessionMemberRole("owner"),
              session: { activeOrganizationId: organizationId },
              user: { id: userId },
              params: { contactId },
              safeDb: createSafeDb(
                markRlsDatabase(db),
                [],
                organizationId,
                userId,
              ),
              body,
            }),
          );
        const read = async () =>
          await db.transaction(async (tx) => {
            await tx.execute(
              sql`SELECT set_config('app.organization_id', ${organizationId}, true)`,
            );
            return (
              await tx
                .select({
                  taxId: contacts.taxId,
                  vatId: contacts.vatId,
                  vatPayer: contacts.vatPayer,
                  invoiceLanguage: contacts.invoiceLanguage,
                })
                .from(contacts)
                .where(eq(contacts.id, contactId))
            ).at(0);
          });
        expect(
          await update({
            taxId: "2020123456",
            vatId: "SK2020123456",
            vatPayer: true,
            invoiceLanguage: "sk",
          }),
        ).toEqual({ id: contactId });
        expect(await read()).toEqual({
          taxId: "2020123456",
          vatId: "SK2020123456",
          vatPayer: true,
          invoiceLanguage: "sk",
        });
        expect(await update({ vatPayer: false })).toEqual({ id: contactId });
        expect(await read()).toEqual({
          taxId: "2020123456",
          vatId: "SK2020123456",
          vatPayer: false,
          invoiceLanguage: "sk",
        });
        expect(
          await update({
            taxId: null,
            vatId: null,
            vatPayer: null,
            invoiceLanguage: null,
          }),
        ).toEqual({ id: contactId });
        expect(await read()).toEqual({
          taxId: null,
          vatId: null,
          vatPayer: null,
          invoiceLanguage: null,
        });
      } finally {
        if (organizationInserted) {
          await deleteOrganizationsForTest(db, [organizationId]);
        }
        if (userInserted) {
          await db.delete(user).where(eq(user.id, userId));
        }
      }
    });
  });
}
