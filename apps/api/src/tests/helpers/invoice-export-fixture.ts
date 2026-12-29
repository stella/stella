import { eq, inArray } from "drizzle-orm";

import { INVOICE_LINE_SOURCE } from "@stll/api-contract";
import { cents } from "@stll/money";

import { member, user } from "@/api/db/auth-schema";
import {
  featureEnrolments,
  INVOICE_STATUS,
  invoiceLines,
  invoicePayments,
  invoices,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import type { AuditEvent } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  ISSUABLE_BUYER_PARTICULARS,
  removeIssuingSeller,
  seedIssuingSeller,
} from "@/api/tests/helpers/issuing-seller";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

export const invoiceExportFixture = async () => {
  const { testDb, ids } = await getRlsFixture();
  const { orgA: organizationId, userA1: userId, wsA1: workspaceId } = ids;
  const store = startFakeS3();
  const target = createSafeId<"invoice">();
  const older = createSafeId<"invoice">();
  const hidden = createSafeId<"invoice">();
  const sellerProfileId = await seedIssuingSeller(testDb, organizationId);
  const invoiceIds = [target, older, hidden];
  const seed = async () => {
    await testDb
      .update(member)
      .set({ billingAccess: true })
      .where(eq(member.id, ids.memberA1org));
    await testDb
      .update(user)
      .set({ emailVerified: true })
      .where(eq(user.id, userId));
    await testDb
      .insert(featureEnrolments)
      .values({ organizationId, userId, featureId: "time-billing" })
      .onConflictDoNothing();
    const rows = invoiceIds.map((id, index) => ({
      id,
      organizationId,
      workspaceId: id === hidden ? ids.wsA2 : workspaceId,
      sellerProfileId,
      invoiceDate: id === older ? "2026-01-31" : "2026-02-01",
      taxableSupplyDate: id === target ? "2026-01-31" : null,
      invoiceNumber: `RE-2026-0${index + 1}`,
      status: INVOICE_STATUS.FINALIZED,
      finalizedAt: new Date("2026-02-01T10:00:00Z"),
      ...ISSUABLE_BUYER_PARTICULARS,
      currency: "USD",
      netAmount: cents(10_000),
      vatAmount: cents(0),
      totalAmount: cents(10_000),
    }));
    await testDb.insert(invoices).values(rows);
    await testDb.insert(invoiceLines).values(
      rows.map(({ id, workspaceId: matter }) => ({
        organizationId,
        workspaceId: matter,
        invoiceId: id,
        position: 0,
        description: "Vertragsprüfung",
        quantity: "1",
        unitPrice: cents(10_000),
        netAmount: cents(10_000),
        grossAmount: cents(10_000),
        vatAmount: cents(0),
        vatRateBps: 0,
        vatTreatment: "not_vat_payer" as const,
        source: INVOICE_LINE_SOURCE.MANUAL,
      })),
    );
    const events: AuditEvent[] = [];
    const context = {
      safeDb: createSafeDb(testDb, [workspaceId], organizationId, userId),
      scopedDb: createScopedDb(testDb, [workspaceId], organizationId, userId),
      memberRole: sessionMemberRole("member", true),
      session: { activeOrganizationId: organizationId },
      user: { id: userId },
      getActiveWorkspaceIds: async () => [workspaceId],
      audit: async (_tx: unknown, event: AuditEvent | AuditEvent[]) => {
        events.push(...(Array.isArray(event) ? event : [event]));
      },
    };
    return { context, events };
  };
  const cleanup = async () => {
    store.stop();
    await testDb
      .update(member)
      .set({ billingAccess: false })
      .where(eq(member.id, ids.memberA1org));
    await testDb
      .delete(invoicePayments)
      .where(inArray(invoicePayments.invoiceId, invoiceIds));
    await testDb
      .delete(invoiceLines)
      .where(inArray(invoiceLines.invoiceId, invoiceIds));
    await testDb.delete(invoices).where(inArray(invoices.id, invoiceIds));
    await removeIssuingSeller(testDb, sellerProfileId);
    await releaseRlsFixture();
  };
  return {
    seed,
    cleanup,
    testDb,
    ids,
    store,
    organizationId,
    workspaceId,
    userId,
    target,
    older,
    sellerProfileId,
    hidden,
  };
};
