import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { INVOICE_LINE_SOURCE } from "@stll/api-contract";
import { INVOICE_XML_REVIEW_ACCEPT } from "@stll/api-contract/invoice-report";
import { ZipArchive } from "@stll/docx-core/zip";
import { sha256Hex } from "@stll/sha256/bun";
import { readXlsxRows } from "@stll/spreadsheet/read-xlsx";

import { member, user as authUser } from "@/api/db/auth-schema";
import {
  featureEnrolments,
  INVOICE_STATUS,
  invoiceLines,
  invoices,
  sellerProfiles,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import type exportInvoices from "@/api/handlers/invoices/export";
import { createInvoicesExport } from "@/api/handlers/invoices/export";
import { createInvoicePdfExport } from "@/api/handlers/invoices/pdf/export";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import type { AuditEvent } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { ownedDeliveryFileFromUrl } from "@/api/lib/file-delivery/grant";
import { cents } from "@/api/lib/money";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { S3_OBJECT_WRITE_CERTAINTY } from "@/api/lib/s3";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import {
  expectUndeliveredExports,
  invoiceExportGrants,
  setInvoiceExportReaders,
} from "@/api/tests/helpers/invoice-export-fixture";
import {
  removeIssuingSeller,
  seedSellerProfile,
} from "@/api/tests/helpers/issuing-seller";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
const sellerId = createSafeId<"sellerProfile">();
const sellerIdentity = {
  legalName: "Novák & Partners s.r.o.",
  registrationId: "12345678",
};
const issuedId = createSafeId<"invoice">();
const draftId = createSafeId<"invoice">();
const clientInvoiceId = createSafeId<"invoice">();
const clientCreditId = createSafeId<"invoice">();
const clientMatterId = createSafeId<"workspace">();

beforeAll(async () => {
  fixture = await getRlsFixture();
  await setInvoiceExportReaders(fixture, true);
  const { testDb, ids } = fixture;
  await testDb
    .update(authUser)
    .set({ emailVerified: true })
    .where(inArray(authUser.id, [ids.userA1, ids.userB1]));
  await testDb
    .insert(featureEnrolments)
    .values([
      {
        organizationId: ids.orgA,
        userId: ids.userA1,
        featureId: "time-billing",
      },
      {
        organizationId: ids.orgB,
        userId: ids.userB1,
        featureId: "time-billing",
      },
    ])
    .onConflictDoNothing();
  await testDb.insert(sellerProfiles).values({
    id: sellerId,
    organizationId: ids.orgA,
    ...sellerIdentity,
    vatId: "CZ12345678",
    city: "Praha",
    country: "CZ",
    accountNumber: "19-2000145399/0800",
    defaultCurrency: "CZK",
  });
  const invoice = {
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    invoiceDate: "2026-09-30",
    taxableSupplyDate: "2026-09-30",
    dueDate: "2026-10-14",
    currency: "CZK",
    sellerProfileId: sellerId,
    buyerName: "Zelená louka a.s.",
    buyerRegistrationId: "87654321",
    buyerCountry: "CZ",
    netAmount: cents(500_000),
    vatAmount: cents(105_000),
    totalAmount: cents(605_000),
  };
  await testDb.insert(invoices).values([
    {
      ...invoice,
      id: issuedId,
      invoiceNumber: "20260016",
      status: INVOICE_STATUS.FINALIZED,
      finalizedAt: new Date("2026-09-30T10:00:00Z"),
    },
    { ...invoice, id: draftId, status: INVOICE_STATUS.DRAFT },
  ]);
  await testDb.insert(invoiceLines).values(
    [issuedId, draftId].map((invoiceId) => ({
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      invoiceId,
      position: 0,
      description: "Contract review",
      quantity: "2.5",
      unit: "h",
      unitPrice: cents(200_000),
      vatRateBps: 2100,
      vatTreatment: "domestic_vat" as const,
      netAmount: cents(500_000),
      vatAmount: cents(105_000),
      grossAmount: cents(605_000),
      source: INVOICE_LINE_SOURCE.MANUAL,
    })),
  );
});

afterAll(async () => {
  const { testDb } = fixture;
  await testDb
    .delete(invoiceLines)
    .where(
      inArray(invoiceLines.invoiceId, [
        issuedId,
        draftId,
        clientInvoiceId,
        clientCreditId,
      ]),
    );
  await testDb.delete(invoices).where(eq(invoices.id, clientCreditId));
  await testDb
    .delete(invoices)
    .where(inArray(invoices.id, [issuedId, draftId, clientInvoiceId]));
  await testDb
    .delete(workspaceMembers)
    .where(eq(workspaceMembers.workspaceId, clientMatterId));
  await testDb.delete(workspaces).where(eq(workspaces.id, clientMatterId));
  await testDb.delete(sellerProfiles).where(eq(sellerProfiles.id, sellerId));
  await setInvoiceExportReaders(fixture, false);
  await releaseRlsFixture();
});

type ExportBody = Parameters<typeof exportInvoices.handler>[0]["body"];

type ExportScope = "own" | "neighbour" | "other" | "client";
const exportContext = (scope: ExportScope, auditEvents: AuditEvent[]) => {
  const { testDb, ids } = fixture;
  const scopes = {
    client: {
      workspaceId: ids.wsA1,
      organizationId: ids.orgA,
      userId: ids.userA1,
    },
    own: {
      workspaceId: ids.wsA1,
      organizationId: ids.orgA,
      userId: ids.userA1,
    },
    neighbour: {
      workspaceId: ids.wsA2,
      organizationId: ids.orgA,
      userId: ids.userA1,
    },
    other: {
      workspaceId: ids.wsB1,
      organizationId: ids.orgB,
      userId: ids.userB1,
    },
  };
  const { workspaceId, organizationId, userId } = scopes[scope];
  const accessibleWorkspaceIds =
    scope === "client" ? [workspaceId, clientMatterId] : [workspaceId];
  const recordAuditEvent = async (
    _tx: unknown,
    events: AuditEvent | AuditEvent[],
  ) => {
    auditEvents.push(...(Array.isArray(events) ? events : [events]));
  };
  return {
    getActiveWorkspaceIds: async () => accessibleWorkspaceIds,
    getAccessibleWorkspaces: async () =>
      accessibleWorkspaceIds.map((id) => ({ id, status: "active" })),
    getWorkspaceAccess: async () => ({ id: workspaceId, status: "active" }),
    query: {},
    createAuditRecorder: () => recordAuditEvent,
    recordAuditEvent,
    memberRole: sessionMemberRole("member", true),
    getOrgAISettings: createTestOrgAISettingsGetter(),
    safeDb: createSafeDb(
      testDb,
      accessibleWorkspaceIds,
      organizationId,
      userId,
    ),
    scopedDb: createScopedDb(
      testDb,
      accessibleWorkspaceIds,
      organizationId,
      userId,
    ),
    session: { activeOrganizationId: organizationId },
    user: { id: userId },
    workspaceId,
  };
};

const context = (
  scope: ExportScope,
  body: ExportBody,
  auditEvents: AuditEvent[],
) => {
  const request = exportContext(scope, auditEvents);
  return asTestRaw<Parameters<typeof exportInvoices.handler>[0]>({
    ...request,
    params: { workspaceId: request.workspaceId },
    body,
    request: new Request("https://example.test/invoices/export", {
      method: "POST",
      headers: { "Accept-Language": "cs", Accept: INVOICE_XML_REVIEW_ACCEPT },
    }),
    route: "/v1/invoices/:workspaceId/export" satisfies ApiRoutePath,
  });
};

const capturingExport = () => {
  const writes: Parameters<
    NonNullable<Parameters<typeof createInvoicesExport>[0]>
  >[0][] = [];
  const handler = createInvoicesExport(async (object) => {
    writes.push(object);
    return S3_OBJECT_WRITE_CERTAINTY.CONFIRMED;
  });
  return { handler, writes };
};

const writtenBytes = (data: unknown) => {
  if (!(data instanceof Uint8Array)) {
    throw new TypeError("the export stored no bytes");
  }
  return data;
};

const writtenText = (data: unknown) =>
  new TextDecoder().decode(writtenBytes(data));

describe("invoice export", () => {
  test("XML reports every blocked number only for an authorized, complete selection", async () => {
    const { testDb } = fixture;
    const [source] = await testDb
      .select()
      .from(invoices)
      .where(eq(invoices.id, issuedId));
    const [line] = await testDb
      .select()
      .from(invoiceLines)
      .where(eq(invoiceLines.invoiceId, issuedId));
    if (!source || !line) {
      throw new TypeError("Missing issued fixture");
    }
    const cashId = createSafeId<"invoice">();
    const cardId = createSafeId<"invoice">();
    const twinId = createSafeId<"invoice">();
    const marked = [cashId, cardId, twinId];
    const secondName = "Beta s.r.o.";
    const secondSeller = await seedSellerProfile(testDb, fixture.ids.orgA, {
      legalName: secondName,
      country: "CZ",
      defaultCurrency: "CZK",
    });
    try {
      await testDb.insert(invoices).values([
        {
          ...source,
          id: cashId,
          invoiceNumber: "20260015",
          paymentInstruction: "cash",
        },
        {
          ...source,
          id: cardId,
          invoiceNumber: "20260018",
          paymentInstruction: "card",
        },
        {
          ...source,
          id: twinId,
          workspaceId: null,
          clientId: fixture.ids.contactA,
          sellerProfileId: secondSeller,
          invoiceNumber: "20260015",
          invoiceDate: "2026-10-01",
          paymentInstruction: "card",
        },
      ]);
      // A client invoice can share a matter invoice's number. Its billed
      // line supplies the matter link for the review.
      await testDb.insert(invoiceLines).values(
        marked.map((invoiceId) => ({
          ...line,
          id: createSafeId<"invoiceLine">(),
          invoiceId,
        })),
      );
      const events: AuditEvent[] = [];
      const { handler, writes } = capturingExport();
      const invoiceIds = [cardId, issuedId, cashId];
      await testDb
        .update(member)
        .set({ billingAccess: false })
        .where(eq(member.id, fixture.ids.memberA1org));
      const deniedBeforeGrant = await handler.handler(
        context("own", { format: "flexibee", invoiceIds }, events),
      );
      expect(deniedBeforeGrant).toMatchObject({ code: 404 });
      expect(JSON.stringify(deniedBeforeGrant)).not.toMatch(
        /blockedInvoiceDocuments|blockedInvoiceNumbers|20260015|20260018/u,
      );
      await testDb
        .update(member)
        .set({ billingAccess: true })
        .where(eq(member.id, fixture.ids.memberA1org));
      const legacy = context("own", { format: "flexibee", invoiceIds }, events);
      legacy.request.headers.delete("Accept");
      const numbers = await handler.handler(legacy);
      expect(numbers).toMatchObject({
        code: 409,
        response: { blockedInvoiceNumbers: ["20260015", "20260018"] },
      });
      expect(numbers).not.toHaveProperty("response.blockedInvoiceDocuments");
      const refusal = await handler.handler(
        context("own", { format: "flexibee", invoiceIds }, events),
      );
      expect(refusal).toMatchObject({
        code: 409,
        response: {
          code: "invoice_report_import_unsupported",
          blockedInvoiceDocuments: [
            {
              invoiceId: cashId,
              workspaceId: fixture.ids.wsA1,
              reason: "company_method",
              documentType: "invoice",
              number: "20260015",
              sellerName: sellerIdentity.legalName,
            },
            {
              invoiceId: cardId,
              workspaceId: fixture.ids.wsA1,
              reason: "company_method",
              documentType: "invoice",
              number: "20260018",
              sellerName: sellerIdentity.legalName,
            },
          ],
          blockedInvoiceNumbers: ["20260015", "20260018"],
        },
      });
      const subset = await handler.handler(
        context("own", { format: "peppol_sk", invoiceIds: [cardId] }, events),
      );
      expect(subset).toMatchObject({
        code: 409,
        response: {
          blockedInvoiceDocuments: [
            {
              invoiceId: cardId,
              workspaceId: fixture.ids.wsA1,
              reason: "slovak_invoice",
              documentType: "invoice",
              number: "20260018",
              sellerName: sellerIdentity.legalName,
            },
          ],
          blockedInvoiceNumbers: ["20260018"],
        },
      });
      expect(JSON.stringify(subset)).not.toContain("20260015");
      const repeated = await handler.handler(
        context(
          "own",
          { format: "flexibee", invoiceIds: [twinId, cashId] },
          events,
        ),
      );
      expect(repeated).toMatchObject({
        code: 409,
        response: {
          blockedInvoiceNumbers: ["20260015", "20260015"],
          blockedInvoiceDocuments: [
            { invoiceId: cashId, sellerName: sellerIdentity.legalName },
            {
              invoiceId: twinId,
              workspaceId: fixture.ids.wsA1,
              sellerName: secondName,
            },
          ],
        },
      });
      const denied = await Promise.all([
        handler.handler(
          context(
            "own",
            { format: "ubl", invoiceIds: [...invoiceIds, draftId] },
            events,
          ),
        ),
        handler.handler(
          context("neighbour", { format: "ubl", invoiceIds }, events),
        ),
        handler.handler(
          context("other", { format: "ubl", invoiceIds }, events),
        ),
      ]);
      for (const response of denied) {
        expect(response).toHaveProperty("code");
        expect(JSON.stringify(response)).not.toMatch(
          /blockedInvoiceDocuments|blockedInvoiceNumbers|20260015|20260018/u,
        );
      }
      const mixed = capturingExport();
      const mixedEvents: AuditEvent[] = [];
      const exported = await mixed.handler.handler(
        context("own", { format: "pohoda", invoiceIds }, mixedEvents),
      );
      expect(exported).toHaveProperty("fileName");
      expect(mixed.writes).toHaveLength(1);
      const xml = writtenText(mixed.writes.at(0)?.data);
      expect(xml).toContain("<typ:paymentType>cash</typ:paymentType>");
      expect(xml).toContain("<typ:paymentType>creditcard</typ:paymentType>");
      expect(xml.match(/<inv:account>/gu)).toHaveLength(1);
      expect(xml.match(/<inv:symVar>/gu)).toEqual(["<inv:symVar>"]);
      expect(xml).toContain("<inv:symVar>20260016</inv:symVar>");
      expect(mixedEvents).toHaveLength(1);

      await testDb
        .update(invoices)
        .set({ reference: "000123" })
        .where(eq(invoices.id, cardId));
      const withReference = await handler.handler(
        context("own", { format: "isdoc", invoiceIds }, events),
      );
      expect(withReference).toMatchObject({
        code: 409,
        response: {
          blockedInvoiceNumbers: ["20260018"],
          blockedInvoiceDocuments: [{ invoiceId: cardId, reason: "reference" }],
        },
      });
      expect(JSON.stringify(withReference)).not.toContain("000123");
      const outsideLine = createSafeId<"invoiceLine">();
      await testDb.insert(invoiceLines).values({
        ...line,
        id: outsideLine,
        invoiceId: cardId,
        position: 1,
        description: "Court fee",
        quantity: "1",
        unitPrice: cents(30_000),
        vatRateBps: 0,
        vatTreatment: "outside_scope",
        netAmount: cents(30_000),
        vatAmount: cents(0),
        grossAmount: cents(30_000),
      });
      await testDb
        .update(invoices)
        .set({ netAmount: cents(530_000), totalAmount: cents(635_000) })
        .where(eq(invoices.id, cardId));
      const mixedVat = await handler.handler(
        context("own", { format: "ubl", invoiceIds }, events),
      );
      expect(mixedVat).toMatchObject({
        code: 409,
        response: {
          blockedInvoiceNumbers: ["20260018"],
          blockedInvoiceDocuments: [{ invoiceId: cardId, reason: "vat_mix" }],
        },
      });
      expect(JSON.stringify(mixedVat)).not.toContain("000123");
      expect(writes).toHaveLength(0);
      expect(events).toHaveLength(0);
    } finally {
      await testDb
        .update(member)
        .set({ billingAccess: true })
        .where(eq(member.id, fixture.ids.memberA1org));
      await testDb
        .delete(invoiceLines)
        .where(inArray(invoiceLines.invoiceId, marked));
      await testDb.delete(invoices).where(inArray(invoices.id, marked));
      await removeIssuingSeller(testDb, secondSeller);
    }
  });
  test.each([
    "xlsx",
    "xlsx_lines",
    "xlsx_payments",
    "pohoda",
    "money_s3",
    "flexibee",
    "isdoc",
    "ubl",
    "ksef_fa3",
    "eso9",
    "ledes_1998b",
  ] as const)(
    "refuses %s when home-currency VAT would be omitted",
    async (format) => {
      await fixture.testDb
        .update(invoices)
        .set({
          vatExchangeRate: "25",
          vatExchangeRateSource: "CNB",
          vatExchangeRateDate: "2026-09-29",
          vatExchangeRateTaxPoint: "2026-09-30",
        })
        .where(eq(invoices.id, issuedId));
      try {
        const events: AuditEvent[] = [];
        const { handler, writes } = capturingExport();
        const response = await handler.handler(
          context("own", { format, invoiceIds: [issuedId] }, events),
        );
        expect(response).toMatchObject({
          code: 409,
          response: {
            hint: "This export cannot yet carry the home-currency VAT; use the PDF.",
          },
        });
        expect(writes).toHaveLength(0);
        expect(events).toHaveLength(0);
      } finally {
        await fixture.testDb
          .update(invoices)
          .set({
            vatExchangeRate: null,
            vatExchangeRateSource: null,
            vatExchangeRateDate: null,
            vatExchangeRateTaxPoint: null,
          })
          .where(eq(invoices.id, issuedId));
      }
    },
  );

  test("exports the matter's issued invoices and skips drafts", async () => {
    const events: AuditEvent[] = [];
    const { handler, writes } = capturingExport();
    const response = await handler.handler(
      context("own", { format: "pohoda" }, events),
    );
    expect(response).toMatchObject({
      fileName: expect.stringMatching(/^invoices-.*-pohoda\.xml$/u),
    });
    expect(writes).toHaveLength(1);
    const xml = writtenText(writes.at(0)?.data);
    expect(xml).toContain(
      "<typ:numberRequested>20260016</typ:numberRequested>",
    );
    expect(xml).toContain('ico="12345678"');
    expect(xml.match(/<inv:invoice /gu)).toHaveLength(1);
    expect(events.at(0)).toMatchObject({
      action: "download",
      resourceType: "workspace",
      resourceId: fixture.ids.wsA1,
    });
  });

  test("exports one selected invoice under its own number", async () => {
    const events: AuditEvent[] = [];
    const { handler, writes } = capturingExport();
    const response = await handler.handler(
      context(
        "own",
        { format: "ledes_1998b", invoiceIds: [issuedId], includeText: true },
        events,
      ),
    );
    const written = writes.at(0)?.data;
    if (!(written instanceof Uint8Array)) {
      throw new TypeError("the export stored no bytes");
    }
    expect(response).toMatchObject({
      fileName: "invoice-20260016-ledes-1998b.txt",
      contentType: "text/plain; charset=utf-8",
      sizeBytes: written.byteLength,
      sha256: sha256Hex(written),
      text: { status: "unsupported_format" },
    });
    const ledes = writtenText(written).split("\r\n");
    expect(ledes[0]).toBe("LEDES1998B[]");
    expect(ledes[2]).toContain("|20260016|87654321|");
    expect(events.at(0)).toMatchObject({
      resourceType: "invoice",
      resourceId: issuedId,
    });
  });

  test.each(["xlsx", "xlsx_lines"] as const)(
    "exports the seller and registration as text in %s",
    async (format) => {
      await fixture.testDb
        .update(sellerProfiles)
        .set({ legalName: "=1+2", registrationId: " 00123456 " })
        .where(eq(sellerProfiles.id, sellerId));
      try {
        const { handler, writes } = capturingExport();
        await handler.handler(context("own", { format }, []));
        expect(writes).toHaveLength(1);
        const data = writtenBytes(writes.at(0)?.data);
        const file = await readXlsxRows(new Uint8Array(data).buffer, {
          maxColumns: format === "xlsx" ? 30 : 20,
          maxRows: 2,
        });
        const rows = file.unwrap();
        if (format === "xlsx_lines") {
          const zip = await ZipArchive.read(data);
          const styles = await zip.entry("xl/styles.xml")?.text();
          expect(rows.at(1)?.cells.at(4)).toMatchObject({
            type: "n",
            value: "2.5",
          });
          expect(styles).toContain('formatCode="#,##0.####"');
        }
        expect(
          rows.map((row) => row.cells.slice(-2).map((cell) => cell?.value)),
        ).toEqual([
          ["Dodavatel", "IČO dodavatele"],
          ["=1+2", "00123456"],
        ]);
      } finally {
        await fixture.testDb
          .update(sellerProfiles)
          .set(sellerIdentity)
          .where(eq(sellerProfiles.id, sellerId));
      }
    },
  );

  test.each(["123456789012.3456", "12345678901234.5678"])(
    "refuses a lines workbook before storage if Excel would change %s units",
    async (quantity) => {
      const { ids, testDb } = fixture;
      const id = createSafeId<"invoiceLine">();
      // An unbilled line still has a quantity. Its fee leaves the totals unchanged.
      await testDb.insert(invoiceLines).values({
        id,
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        invoiceId: issuedId,
        position: 1,
        description: "Included storage",
        quantity,
        unit: "GB·h",
        unitPrice: cents(0),
        vatRateBps: 2100,
        vatTreatment: "domestic_vat",
        netAmount: cents(0),
        vatAmount: cents(0),
        grossAmount: cents(0),
        source: INVOICE_LINE_SOURCE.MANUAL,
      });
      try {
        const events: AuditEvent[] = [];
        const { handler, writes } = capturingExport();
        const response = await handler.handler(
          context(
            "own",
            { format: "xlsx_lines", invoiceIds: [issuedId] },
            events,
          ),
        );
        expect(response).toMatchObject({ code: 409 });
        expect(writes).toHaveLength(0);
        expect(events).toHaveLength(0);
      } finally {
        await testDb.delete(invoiceLines).where(eq(invoiceLines.id, id));
      }
    },
  );

  test("exports stored identifiers trimmed", async () => {
    await fixture.testDb
      .update(sellerProfiles)
      .set({ registrationId: " 12345678 " })
      .where(eq(sellerProfiles.id, sellerId));
    try {
      const { handler, writes } = capturingExport();
      await handler.handler(
        context("own", { format: "pohoda", invoiceIds: [issuedId] }, []),
      );
      expect(writtenText(writes.at(0)?.data)).toContain('ico="12345678"');
    } finally {
      await fixture.testDb
        .update(sellerProfiles)
        .set({ registrationId: "12345678" })
        .where(eq(sellerProfiles.id, sellerId));
    }
  });

  test("refuses a draft in the selection", async () => {
    const events: AuditEvent[] = [];
    const { handler, writes } = capturingExport();
    const response = await handler.handler(
      context(
        "own",
        { format: "xlsx", invoiceIds: [issuedId, draftId] },
        events,
      ),
    );
    expect(response).toMatchObject({ code: 409 });
    expect(writes).toHaveLength(0);
    expect(events).toHaveLength(0);
  });

  test("an ordinary spreadsheet needs current billing access before storage", async () => {
    const events: AuditEvent[] = [];
    const { handler, writes } = capturingExport();
    const request = context("own", { format: "xlsx" }, events);
    await setInvoiceExportReaders(fixture, false);
    try {
      const response = await expectUndeliveredExports(
        0,
        async () => await handler.handler(request),
      );
      expect(response).toMatchObject({ code: 404 });
      expect(response).not.toHaveProperty("downloadUrl");
      expect(writes).toHaveLength(0);
      expect(events).toHaveLength(0);
    } finally {
      await setInvoiceExportReaders(fixture, true);
    }
  });

  test.each(invoiceExportGrants)(
    "refuses delivery when %s access ends after rendering",
    async (_grant, setAccess) => {
      const events: AuditEvent[] = [];
      let writes = 0;
      const handler = createInvoicesExport(async () => {
        writes += 1;
        await setAccess(fixture, false);
        return S3_OBJECT_WRITE_CERTAINTY.CONFIRMED;
      });

      try {
        const response = await expectUndeliveredExports(
          1,
          async () =>
            await handler.handler(context("own", { format: "xlsx" }, events)),
        );
        expect(response).toMatchObject({ code: 404 });
        expect(response).not.toHaveProperty("downloadUrl");
        expect(writes).toBe(1);
        expect(events).toHaveLength(0);
      } finally {
        await setAccess(fixture, true);
      }
    },
  );

  test.each(["neighbour", "other"] as const)(
    "exports nothing from the %s scope",
    async (scope) => {
      const events: AuditEvent[] = [];
      const { handler, writes } = capturingExport();
      const response = await handler.handler(
        context(scope, { format: "xlsx", invoiceIds: [issuedId] }, events),
      );
      expect(response).toMatchObject({ code: expect.any(Number) });
      expect(response).not.toHaveProperty("downloadUrl");
      expect(writes).toHaveLength(0);
      expect(events).toHaveLength(0);
    },
  );
});

describe("invoices across two client matters", () => {
  beforeAll(async () => {
    const { testDb, ids } = fixture;
    await testDb.insert(workspaces).values({
      id: clientMatterId,
      organizationId: ids.orgA,
      clientId: ids.contactA,
      name: "Client second matter",
      reference: "REF-CLIENT-2",
      status: "active",
    });
    await testDb.insert(workspaceMembers).values({
      id: createSafeId<"workspaceMember">(),
      workspaceId: clientMatterId,
      userId: ids.userA1,
    });
    const clientDocument = {
      organizationId: ids.orgA,
      clientId: ids.contactA,
      workspaceId: null,
      currency: "CZK",
      sellerProfileId: sellerId,
      buyerName: "Invoice buyer",
      status: INVOICE_STATUS.FINALIZED,
      vatAmount: cents(0),
    };
    await testDb.insert(invoices).values({
      ...clientDocument,
      id: clientInvoiceId,
      invoiceNumber: "20260017",
      invoiceDate: "2026-10-01",
      netAmount: cents(200),
      totalAmount: cents(200),
    });
    const line = {
      organizationId: ids.orgA,
      quantity: "1",
      vatRateBps: 0,
      vatTreatment: "not_vat_payer",
      vatAmount: cents(0),
      source: INVOICE_LINE_SOURCE.MANUAL,
    } as const;
    await testDb.insert(invoiceLines).values(
      [ids.wsA1, clientMatterId].map((workspaceId, position) => ({
        ...line,
        workspaceId,
        invoiceId: clientInvoiceId,
        position,
        description: `Work ${position}`,
        unitPrice: cents(100),
        netAmount: cents(100),
        grossAmount: cents(100),
      })),
    );
    // Only the original includes the second matter.
    await testDb.insert(invoices).values({
      ...clientDocument,
      id: clientCreditId,
      invoiceNumber: "20260018",
      invoiceDate: "2026-10-02",
      documentType: "credit_note",
      originalInvoiceId: clientInvoiceId,
      netAmount: cents(-100),
      totalAmount: cents(-100),
    });
    await testDb.insert(invoiceLines).values({
      ...line,
      workspaceId: ids.wsA1,
      invoiceId: clientCreditId,
      position: 0,
      description: "Credit for work 0",
      unitPrice: cents(100),
      netAmount: cents(-100),
      grossAmount: cents(-100),
    });
  });

  test("exports a complete client invoice with each line's matter attribution", async () => {
    const { handler, writes } = capturingExport();
    const response = await handler.handler(
      context(
        "client",
        { format: "ledes_1998b", invoiceIds: [clientInvoiceId] },
        [],
      ),
    );
    expect(response).toMatchObject({
      fileName: "invoice-20260017-ledes-1998b.txt",
    });
    const rows = writtenText(writes.at(0)?.data)
      .trimEnd()
      .split("\r\n")
      .slice(2)
      .map((row) => row.split("|"));
    expect(rows.map((row) => row.at(3))).toEqual(["REF-A1", "REF-CLIENT-2"]);
    expect(rows.map((row) => row.at(4))).toEqual(["2.00", "2.00"]);
    const all = capturingExport();
    await all.handler.handler(context("client", { format: "ledes_1998b" }, []));
    expect(writtenText(all.writes.at(0)?.data)).toContain("|20260017|");
  });

  describe.each([
    { kind: "invoice", invoiceId: clientInvoiceId },
    { kind: "credit", invoiceId: clientCreditId },
  ])("client $kind", ({ invoiceId }) => {
    test.each(["xlsx", "isdoc", "pdf"] as const)(
      "%s delivery requires both original matters",
      async (format) => {
        const { testDb, ids } = fixture;
        const events: AuditEvent[] = [];
        let writes = 0;
        const download = async (
          access: "both" | "endsWhileWriting" | "firstOnly",
        ) => {
          const scope = access === "firstOnly" ? "own" : "client";
          const write = async () => {
            writes += 1;
            if (access === "endsWhileWriting") {
              await testDb
                .delete(workspaceMembers)
                .where(eq(workspaceMembers.workspaceId, clientMatterId));
            }
            return S3_OBJECT_WRITE_CERTAINTY.CONFIRMED;
          };
          if (format !== "pdf") {
            return await createInvoicesExport(write).handler(
              context(scope, { format, invoiceIds: [invoiceId] }, events),
            );
          }
          const pdf = createInvoicePdfExport(write);
          return await pdf.handler(
            asTestRaw<Parameters<typeof pdf.handler>[0]>({
              ...exportContext(scope, events),
              body: {},
              params: { workspaceId: ids.wsA1, invoiceId },
              route:
                "/v1/invoices/:workspaceId/:invoiceId/pdf" satisfies ApiRoutePath,
              request: new Request("https://example.test/invoice/pdf", {
                method: "POST",
              }),
            }),
          );
        };
        try {
          const delivered = await expectUndeliveredExports(
            0,
            async () => await download("both"),
          );
          if (!("downloadUrl" in delivered)) {
            throw new TypeError("expected a client invoice file");
          }
          expect(events).toHaveLength(1);
          expect(events.at(0)).toMatchObject({
            action: "download",
            resourceId: invoiceId,
          });
          expect(writes).toBe(1);

          const refused = await expectUndeliveredExports(
            1,
            async () => await download("endsWhileWriting"),
          );
          expect(refused).toMatchObject({ code: 404 });
          expect(refused).not.toHaveProperty("downloadUrl");
          expect(events).toHaveLength(1);
          expect(writes).toBe(2);

          const unavailable = await expectUndeliveredExports(
            0,
            async () => await download("firstOnly"),
          );
          expect(unavailable).toMatchObject({
            code: format === "pdf" ? 404 : 409,
          });
          expect(unavailable).not.toHaveProperty("downloadUrl");
          expect(events).toHaveLength(1);
          expect(writes).toBe(2);

          const file = await ownedDeliveryFileFromUrl(delivered.downloadUrl, {
            organizationId: ids.orgA,
            userId: ids.userA1,
          });
          expect(file.unwrap()?.source).toMatchObject({
            type: "stored",
            workspaceId: ids.wsA1,
            requiredWorkspaceIds: [ids.wsA1, clientMatterId],
          });
        } finally {
          await testDb
            .insert(workspaceMembers)
            .values({
              id: createSafeId<"workspaceMember">(),
              workspaceId: clientMatterId,
              userId: ids.userA1,
            })
            .onConflictDoNothing();
        }
      },
    );
  });
});
