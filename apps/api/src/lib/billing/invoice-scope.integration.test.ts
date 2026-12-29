import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { INVOICE_LINE_SOURCE } from "@stll/api-contract";

import {
  invoiceLines,
  invoices,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createMembershipScopedDb, createScopedDb } from "@/api/db/scoped";
import { invoiceTouchesMatter } from "@/api/lib/billing/invoice-scope";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { explainRoot, planNodes } from "@/api/tests/query-plans/plan-walker";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

const OTHER_ORGANIZATION_INVOICES = 120;

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;

/** A second matter of the client the fixture's first matter belongs to. */
const secondMatterId = createSafeId<"workspace">();
const seeded = {
  first: createSafeId<"invoice">(),
  firstWithoutLines: createSafeId<"invoice">(),
  second: createSafeId<"invoice">(),
  clientOverBoth: createSafeId<"invoice">(),
  clientForSecond: createSafeId<"invoice">(),
  secondBillingFirst: createSafeId<"invoice">(),
};
const elsewhere = Array.from({ length: OTHER_ORGANIZATION_INVOICES }, () =>
  createSafeId<"invoice">(),
);

/** The invoices a matter is billed on, stated without the organization. */
const billedOn = (workspaceId: SafeId<"workspace">) =>
  sql`(${invoices.workspaceId} = ${workspaceId} OR EXISTS (SELECT 1 FROM public.invoice_lines line WHERE line.invoice_id = "invoices"."id" AND line.workspace_id = ${workspaceId}))`;

const readers = () => {
  const {
    testDb,
    ids: { orgA, orgB, userA1, userAdmin, userB1, wsA1, wsB1 },
  } = fixture;
  const withMatters = (
    organizationId: SafeId<"organization">,
    userId: SafeId<"user">,
    workspaceIds: SafeId<"workspace">[],
  ) => ({
    organizationId,
    scopedDb: createScopedDb(testDb, workspaceIds, organizationId, userId),
  });
  const withMembership = (
    organizationId: SafeId<"organization">,
    userId: SafeId<"user">,
  ) => ({
    organizationId,
    scopedDb: createMembershipScopedDb(testDb, {
      organizationId,
      userId,
      serverValidatedWorkspaceIds: [],
    }),
  });
  return {
    "both matters": withMatters(orgA, userA1, [wsA1, secondMatterId]),
    "first matter": withMatters(orgA, userA1, [wsA1]),
    "matter elsewhere": withMatters(orgB, userB1, [wsB1]),
    member: withMembership(orgA, userA1),
    owner: withMembership(orgA, userAdmin),
    "member elsewhere": withMembership(orgB, userA1),
  };
};
type Reader = ReturnType<typeof readers>[keyof ReturnType<typeof readers>];

const read = async ({ scopedDb }: Reader, condition: SQL) => {
  const rows = await scopedDb(
    async (tx) =>
      await tx
        .select({ id: invoices.id })
        .from(invoices)
        .where(condition)
        .orderBy(invoices.id),
  );
  return rows.map(({ id }) => id);
};

beforeAll(async () => {
  fixture = await getRlsFixture();
  const { testDb, ids } = fixture;
  const invoice = (
    id: SafeId<"invoice">,
    workspaceId: SafeId<"workspace"> | null,
    { organizationId = ids.orgA, clientId = ids.contactA } = {},
  ) => ({
    organizationId,
    clientId,
    id,
    workspaceId,
    invoiceNumber: `SCOPE-${id}`,
    invoiceDate: "2026-09-30",
    currency: "CZK",
  });
  const line = (
    invoiceId: SafeId<"invoice">,
    workspaceId: SafeId<"workspace">,
    { organizationId = ids.orgA, position = 0 } = {},
  ) => ({
    organizationId,
    workspaceId,
    invoiceId,
    position,
    description: "Contract review",
    quantity: "1",
    unitPrice: cents(10_000),
    vatRateBps: 2100,
    vatTreatment: "domestic_vat" as const,
    netAmount: cents(10_000),
    vatAmount: cents(2100),
    grossAmount: cents(12_100),
    source: INVOICE_LINE_SOURCE.MANUAL,
  });
  await testDb.insert(workspaces).values({
    id: secondMatterId,
    organizationId: ids.orgA,
    clientId: ids.contactA,
    name: "Client second matter",
    reference: "REF-SCOPE-2",
    status: "active",
  });
  await testDb.insert(workspaceMembers).values({
    id: createSafeId<"workspaceMember">(),
    workspaceId: secondMatterId,
    userId: ids.userA1,
  });
  await testDb.insert(invoices).values([
    invoice(seeded.first, ids.wsA1),
    invoice(seeded.firstWithoutLines, ids.wsA1),
    invoice(seeded.second, secondMatterId),
    invoice(seeded.clientOverBoth, null),
    invoice(seeded.clientForSecond, null),
    invoice(seeded.secondBillingFirst, secondMatterId),
    ...elsewhere.map((id) =>
      invoice(id, ids.wsB1, {
        organizationId: ids.orgB,
        clientId: ids.contactB,
      }),
    ),
  ]);
  await testDb
    .insert(invoiceLines)
    .values([
      line(seeded.first, ids.wsA1),
      line(seeded.second, secondMatterId),
      line(seeded.clientOverBoth, ids.wsA1),
      line(seeded.clientOverBoth, secondMatterId, { position: 1 }),
      line(seeded.clientForSecond, secondMatterId),
      ...elsewhere.map((id) =>
        line(id, ids.wsB1, { organizationId: ids.orgB }),
      ),
    ]);
  await testDb.transaction(async (tx) => {
    // The guard on new lines refuses a line in another matter than its
    // invoice's own; the list still has to find such an invoice.
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    await tx
      .insert(invoiceLines)
      .values(line(seeded.secondBillingFirst, ids.wsA1));
  });
  await testDb.execute(sql`ANALYZE invoices, invoice_lines`);
});

afterAll(async () => {
  const { testDb } = fixture;
  const all = [...Object.values(seeded), ...elsewhere];
  await testDb.delete(invoiceLines).where(inArray(invoiceLines.invoiceId, all));
  await testDb.delete(invoices).where(inArray(invoices.id, all));
  await testDb
    .delete(workspaceMembers)
    .where(eq(workspaceMembers.workspaceId, secondMatterId));
  await testDb.delete(workspaces).where(eq(workspaces.id, secondMatterId));
  await releaseRlsFixture();
});

describe("the invoices of a matter", () => {
  test("are its own and every one that bills it", async () => {
    const { ids } = fixture;
    const listed = await read(
      readers()["both matters"],
      invoiceTouchesMatter(invoices, {
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
      }),
    );
    expect(listed).toEqual(
      [
        ids.invoiceA1,
        seeded.first,
        seeded.firstWithoutLines,
        seeded.clientOverBoth,
        seeded.secondBillingFirst,
      ].toSorted(),
    );
  });

  const own = { first: 5, second: 4, elsewhere: 0 };
  const other = {
    first: 0,
    second: 0,
    elsewhere: OTHER_ORGANIZATION_INVOICES + 1,
  };
  test.each([
    ["both matters", own],
    ["first matter", { first: 3, second: 0, elsewhere: 0 }],
    ["matter elsewhere", other],
    ["member", own],
    ["owner", own],
    ["member elsewhere", other],
  ] as const)(
    "are the same with and without the organization: %s",
    async (name, expected) => {
      const { ids } = fixture;
      const reader = readers()[name];
      const readBothWays = async (workspaceId: SafeId<"workspace">) => {
        const listed = await read(
          reader,
          invoiceTouchesMatter(invoices, {
            organizationId: reader.organizationId,
            workspaceId,
          }),
        );
        expect(listed).toEqual(await read(reader, billedOn(workspaceId)));
        return listed.length;
      };
      expect({
        first: await readBothWays(ids.wsA1),
        second: await readBothWays(secondMatterId),
        elsewhere: await readBothWays(ids.wsB1),
      }).toEqual(expected);
    },
  );

  test("are found without reading another organization's", async () => {
    const { ids } = fixture;
    /** Rows of `invoices` the statement looked at, over every scan and loop. */
    const invoicesRead = async (condition: SQL) => {
      const explained = await readers()["both matters"].scopedDb(
        async (tx) =>
          await tx.execute(
            sql`EXPLAIN (ANALYZE, FORMAT JSON) SELECT id FROM invoices WHERE ${condition} ORDER BY created_at, id LIMIT 51`,
          ),
      );
      let total = 0;
      for (const node of planNodes(explainRoot(explained))) {
        if (node["Relation Name"] !== "invoices") {
          continue;
        }
        const rows =
          Number(node["Actual Rows"]) +
          Number(node["Rows Removed by Filter"] ?? 0) +
          Number(node["Rows Removed by Index Recheck"] ?? 0);
        total += rows * Number(node["Actual Loops"]);
      }
      return total;
    };
    // Every invoice of the organization once, and the invoice of each line of
    // the matter when the line's own access is checked.
    const ownInvoices = Object.keys(seeded).length + 1;
    const linesOfMatter = 3;

    expect(await invoicesRead(billedOn(ids.wsA1))).toBeGreaterThan(
      OTHER_ORGANIZATION_INVOICES,
    );
    expect(
      await invoicesRead(
        invoiceTouchesMatter(invoices, {
          organizationId: ids.orgA,
          workspaceId: ids.wsA1,
        }),
      ),
    ).toBeLessThanOrEqual(ownInvoices + linesOfMatter);
  });
});
