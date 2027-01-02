import { panic, Result } from "better-result";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import { parseXmlDocument } from "slimdom";
import * as v from "valibot";

import {
  INVOICE_LINE_INPUT_LIMITS,
  INVOICE_LINE_SOURCE,
  INVOICE_SEND_LIMITS,
} from "@stll/api-contract";
import { INVOICE_PAYMENT_INSTRUCTIONS } from "@stll/api-contract/billing";
import {
  INVOICE_EXPORT_FORMATS,
  isInvoiceXmlFormat,
} from "@stll/api-contract/invoice-report";
import { compareCodeUnit } from "@stll/collation";
import {
  buildCzechQrPaymentPayload,
  buildInvoiceSummaryTable,
  buildIsdocFiles,
  buildMoneyS3Xml,
  buildUblFiles,
  calculateDocumentTotals,
  INVOICE_PDF_LABELS,
  variableSymbolOf,
} from "@stll/invoicing";
import type { InvoiceExportRecord } from "@stll/invoicing";
import { amountDueCents } from "@stll/invoicing/payment-amounts";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { RUNTIME_MODE } from "@stll/runtime-mode";
import { sha256Hex } from "@stll/sha256/bun";
import { createTestClock } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import { member, user as authUser } from "@/api/db/auth-schema";
import {
  auditLogs,
  featureEnrolments,
  INVOICE_PAYMENT_ORIGIN,
  INVOICE_STATUS,
  invoiceLines,
  invoicePayments,
  invoices,
  invoiceSends,
  sellerProfiles,
  timeEntries,
  workspaces,
} from "@/api/db/schema";
import type { InvoiceStatus } from "@/api/db/schema";
import {
  createSafeDb,
  createScopedDb,
  createTenantlessDb,
} from "@/api/db/scoped";
import { env } from "@/api/env";
import {
  INVOICE_LINK_DOCUMENT_PROJECTION,
  loadLinkedInvoiceData,
} from "@/api/handlers/invoice-links/document";
import { createDownloadInvoiceLinkFile } from "@/api/handlers/invoice-links/download";
import { buildLinkedEInvoice } from "@/api/handlers/invoice-links/e-invoice";
import { parseInvoiceLinkInvoiceRow } from "@/api/handlers/invoice-links/function-rows";
import { invoiceLinksRoute } from "@/api/handlers/invoice-links/routes";
import { createViewInvoiceLink } from "@/api/handlers/invoice-links/view";
import readInvoiceById from "@/api/handlers/invoices/get";
import type { InvoiceLinkMessage } from "@/api/handlers/invoices/sends/create";
import {
  createSendInvoice,
  prepareInvoiceSend,
} from "@/api/handlers/invoices/sends/create";
import listInvoiceSends from "@/api/handlers/invoices/sends/list";
import revokeInvoiceSend from "@/api/handlers/invoices/sends/revoke";
import transitionInvoice from "@/api/handlers/invoices/transition";
import updateInvoice from "@/api/handlers/invoices/update";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { createHttpApp } from "@/api/http/app";
import { routes } from "@/api/http/route";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  auditEventChanges,
  createBackgroundAuditRecorder,
} from "@/api/lib/audit-log";
import type { AuditEvent } from "@/api/lib/audit-log";
import { buildInvoiceExportFile } from "@/api/lib/billing/invoice-export-file";
import {
  loadInvoiceExport,
  toExportRecords,
} from "@/api/lib/billing/invoice-export-records";
import { invoiceLinkResponsePolicy } from "@/api/lib/billing/invoice-link-response-policy";
import {
  createInvoiceLinkToken,
  hashInvoiceLinkToken,
  INVOICE_SENDS_PER_INVOICE_PER_DAY,
  INVOICE_SENDS_PER_ORGANIZATION_PER_DAY,
  resolveInvoiceLink,
} from "@/api/lib/billing/invoice-links";
import { paidAmountOf } from "@/api/lib/billing/invoice-payments";
import type { InvoicePdfRenderer } from "@/api/lib/billing/invoice-pdf/document";
import {
  invoiceDocumentRenderOptions,
  layOutInvoiceDocument,
  loadInvoiceDocument,
  renderInvoiceDocumentPdf,
  UNREADABLE_LOGO,
} from "@/api/lib/billing/invoice-pdf/document";
import { assertInvoicePaymentRequest } from "@/api/lib/billing/invoice-pdf/payment.test-helpers";
import { createInvoiceFormatters } from "@/api/lib/billing/invoice-pdf/render-helpers";
import { qrSvg } from "@/api/lib/billing/invoice-pdf/typst/data";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { executedRows } from "@/api/lib/db/executed-rows";
import { TRANSITIONS as DATABASE_TRANSITIONS } from "@/api/lib/db/transition-specs";
import {
  transition as transitionStatus,
  transitionBatch,
} from "@/api/lib/db/transitions";
import { EMAIL_DELIVERY_MAX_MS } from "@/api/lib/email/email";
import { readEInvoiceFile } from "@/api/lib/files/e-invoice-document";
import { cents } from "@/api/lib/money";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { getPgErrorCode } from "@/api/lib/pg-error";
import { createInvoiceEmailAdmission } from "@/api/lib/rate-limit/invoice-email-admission";
import {
  createInvoiceLinkTokenAdmission,
  INVOICE_LINK_TOKEN_BUDGET,
} from "@/api/lib/rate-limit/invoice-link-admission";
import {
  InMemoryRateLimitContext,
  isRateLimitMiddleware,
  rateLimit,
  scopedGenerator,
} from "@/api/lib/rate-limit/rate-limit";
import type { TokenScopedDatabase } from "@/api/lib/root-scoped-db";
import { setRuntimeModeForTesting } from "@/api/runtime-mode";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { inspectPdfPages } from "@/api/tests/helpers/pdf-pages";
import {
  installRecordingAnalytics,
  installRecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import { serveForTest } from "@/api/tests/helpers/test-server";
import type { TestServer } from "@/api/tests/helpers/test-server";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { replacePgliteInvoiceLinkDocument } from "@/api/tests/pglite-schema";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: the shared PGlite fixture applies every migration on first use.
setDefaultTimeout(120_000);

const testState = createTestState({ file: import.meta.path, config: env });

let testDb: TestDatabase;
let ids: TestIds;
const buyerLegalName = "Example Client";
const sellerLegalName = "Example Law Office";
let sellerA: SafeId<"sellerProfile">;
let server: TestServer;
let limitedServer: TestServer;

const seededInvoiceIds: SafeId<"invoice">[] = [];
const seededSellerIds: SafeId<"sellerProfile">[] = [];

/** Every email the send handler hands to the transport. */
const delivered: InvoiceLinkMessage[] = [];
/** Addresses the fake transport refuses. */
const refused = new Set<string>();
const verifiedSellerUserId = mintAuthProviderId<"user">();

const sendInvoice = createSendInvoice({
  deliver: async (message) => {
    if (refused.has(message.to)) {
      throw new Error("Mailbox unavailable");
    }
    delivered.push(message);
  },
  isDeliveryConfigured: () => true,
  admitEmail: async () =>
    Result.ok({
      release: async () => {},
      commit: async () => {},
    }),
});

const PDF_BYTES = new TextEncoder().encode("%PDF-1.7 invoice");

const tokenDb = (): TokenScopedDatabase => ({
  scoped: ({ organizationId, userId, workspaceIds }) =>
    driverScopedDb(
      createScopedDb(testDb, workspaceIds, organizationId, userId),
    ),
  tenantless: driverScopedDb(createTenantlessDb(testDb)),
});

type LinkRouteOptions = {
  budget: ReturnType<typeof rateLimit>;
  database?: TokenScopedDatabase;
  isAvailable?: () => boolean;
  admitToken?: ReturnType<typeof createInvoiceLinkTokenAdmission>;
  renderInvoice?: InvoicePdfRenderer;
  buildEInvoice?: typeof buildLinkedEInvoice;
};

/** The production route table's shape, with test doubles for its seams. */
const linkRoutes = ({
  budget,
  database = tokenDb(),
  isAvailable,
  admitToken = createInvoiceLinkTokenAdmission(new InMemoryRateLimitContext()),
  buildEInvoice = buildLinkedEInvoice,
  renderInvoice = async () =>
    Result.ok({
      status: "rendered" as const,
      pdf: PDF_BYTES,
      compileMs: 1,
      peakRssBytes: 1,
    }),
}: LinkRouteOptions) =>
  routes(
    {
      "/view": {
        POST: createViewInvoiceLink({
          db: database,
          ...(isAvailable === undefined ? {} : { isAvailable }),
          buildEInvoice,
          admitToken,
        }),
      },
      "/download": {
        POST: createDownloadInvoiceLinkFile({
          db: database,
          ...(isAvailable === undefined ? {} : { isAvailable }),
          renderInvoice,
          buildEInvoice,
          admitToken,
        }),
      },
    },
    {
      prefix: "/public/invoice-links",
      middleware: [invoiceLinkResponsePolicy, budget],
    },
  );

const budgetOf = (max: number) =>
  rateLimit({
    context: new InMemoryRateLimitContext(),
    generator: scopedGenerator("invoice-link-test"),
    duration: 60_000,
    max,
  });

const testClock = createTestClock();

// Link lifetimes run on the database clock; the test clock jumps there.
const syncTestClockToDatabase = async () => {
  const databaseTime = v.parse(
    v.object({ now: v.string() }),
    executedRows(
      await testDb.execute(
        sql`SELECT (extract(epoch FROM pg_catalog.clock_timestamp()) * 1000)::bigint::text AS now`,
      ),
    ).at(0),
  );
  testClock.setTime(Number(databaseTime.now));
};

const createSeller = async (vatId: string | null) => {
  const id = createSafeId<"sellerProfile">();
  seededSellerIds.push(id);
  await testDb.insert(sellerProfiles).values({
    id,
    vatId,
    vatPayer: vatId !== null,
    organizationId: ids.orgA,
    legalName: sellerLegalName,
    country: "CZ",
    registrationId: "12345678",
    registerEntry: "C 12345 vedená u Městského soudu v Praze",
    addressLine1: "Example street 1",
    city: "Prague",
    postalCode: "110 00",
    email: "billing@firm.example.test",
    defaultCurrency: "CZK",
    iban: "CZ3301000000000002970297",
    // Not the default, so a link that dropped the issuer's layout would show.
    invoiceLayout: "chambers",
  });
  return id;
};

testState.beforeAll(async () => {
  testState.setConfig("FEATURE_INVOICE_LINKS", true);
  testState.setConfig("FEATURE_TIME_BILLING", true);
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  await syncTestClockToDatabase();
  testState.setConfig("API_FEATURE_ACCESS_GRANTS", {
    "invoice-links": [ids.orgA, ids.orgB].map((organizationId) => ({
      type: "organization",
      organizationId,
    })),
  });
  await testDb
    .update(authUser)
    .set({ emailVerified: true })
    .where(inArray(authUser.id, [ids.userA1, ids.userB1]));
  await testDb.insert(authUser).values({
    id: verifiedSellerUserId,
    name: "Verified billing contact",
    email: "billing@firm.example.test",
    emailVerified: true,
  });
  await testDb.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId: ids.orgA,
    userId: verifiedSellerUserId,
    role: "member",
    createdAt: new Date(testClock.now()),
  });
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
  sellerA = await createSeller(null);
  server = serveForTest(
    createHttpApp({
      routes: linkRoutes({ budget: budgetOf(1000) }),
      middleware: [errorBoundary],
    }),
  );
  limitedServer = serveForTest(
    createHttpApp({
      routes: linkRoutes({ budget: budgetOf(2) }),
      middleware: [errorBoundary],
    }),
  );
});

afterAll(async () => {
  try {
    await server.stop();
    await limitedServer.stop();
    await testDb.delete(authUser).where(eq(authUser.id, verifiedSellerUserId));
    if (seededInvoiceIds.length > 0) {
      await testDb
        .delete(invoices)
        .where(inArray(invoices.id, seededInvoiceIds));
    }
    if (seededSellerIds.length > 0) {
      await testDb
        .delete(sellerProfiles)
        .where(inArray(sellerProfiles.id, seededSellerIds));
    }
  } finally {
    await releaseRlsFixture();
  }
});

type Tenant = "A" | "B";

/** UUIDv7 ids share their time prefix, so the number takes the random tail. */
const numberOf = (invoiceId: string) => `LINK-${invoiceId.slice(-12)}`;

const tenantOf = (tenant: Tenant) =>
  tenant === "A"
    ? { organizationId: ids.orgA, workspaceId: ids.wsA1, userId: ids.userA1 }
    : { organizationId: ids.orgB, workspaceId: ids.wsB1, userId: ids.userB1 };

const seedInvoice = async ({
  tenant = "A",
  status,
  lineCount = 1,
  paymentInstruction = null,
  reference = null,
  vatTreatment = "not_vat_payer",
  number,
}: {
  paymentInstruction?: (typeof INVOICE_PAYMENT_INSTRUCTIONS)[number] | null;
  reference?: string | null;
  vatTreatment?: "not_vat_payer" | "domestic_vat";
  number?: string;
  tenant?: Tenant;
  status: InvoiceStatus;
  lineCount?: number;
}) => {
  const { organizationId, workspaceId } = tenantOf(tenant);
  const vatAmount = vatTreatment === "domestic_vat" ? 21_000 : 0;
  const sellerProfileId =
    vatTreatment === "domestic_vat"
      ? await createSeller("CZ12345678")
      : sellerA;
  const invoiceId = createSafeId<"invoice">();
  seededInvoiceIds.push(invoiceId);
  await testDb.insert(invoices).values({
    id: invoiceId,
    organizationId,
    workspaceId,
    invoiceNumber: number ?? numberOf(invoiceId),
    reference,
    paymentInstruction,
    invoiceDate: "2026-10-01",
    taxableSupplyDate: "2026-10-01",
    dueDate: "2026-10-15",
    currency: "CZK",
    language: "cs",
    status,
    sellerProfileId: tenant === "A" ? sellerProfileId : null,
    buyerName: buyerLegalName,
    buyerRegistrationId: "87654321",
    buyerAddressLine1: "Client street 2",
    buyerCity: "Brno",
    buyerPostalCode: "602 00",
    buyerCountry: "CZ",
    finalizedAt:
      status === INVOICE_STATUS.DRAFT ? null : new Date(testClock.now()),
    netAmount: cents(100_000 * lineCount),
    vatAmount: cents(vatAmount * lineCount),
    totalAmount: cents((100_000 + vatAmount) * lineCount),
  });
  await testDb.insert(invoiceLines).values(
    Array.from({ length: lineCount }, (_, position) => ({
      organizationId,
      workspaceId,
      invoiceId,
      position,
      description: "Contract review",
      quantity: "1",
      unit: "h",
      unitPrice: cents(100_000),
      vatRateBps: vatTreatment === "domestic_vat" ? 2100 : 0,
      vatTreatment,
      netAmount: cents(100_000),
      vatAmount: cents(vatAmount),
      grossAmount: cents(100_000 + vatAmount),
      source: INVOICE_LINE_SOURCE.MANUAL,
    })),
  );
  return invoiceId;
};

/** A credit note against `originalInvoiceId` for `amount`, in `status`. */
const seedCreditNote = async (
  originalInvoiceId: SafeId<"invoice">,
  { amount, status }: { amount: number; status: InvoiceStatus },
) => {
  const creditNoteId = createSafeId<"invoice">();
  seededInvoiceIds.push(creditNoteId);
  await testDb.insert(invoices).values({
    id: creditNoteId,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    documentType: "credit_note",
    originalInvoiceId,
    invoiceNumber: numberOf(creditNoteId),
    invoiceDate: "2026-10-03",
    taxableSupplyDate: "2026-10-03",
    dueDate: "2026-10-15",
    currency: "CZK",
    language: "cs",
    status,
    sellerProfileId: sellerA,
    buyerName: buyerLegalName,
    buyerRegistrationId: "87654321",
    buyerAddressLine1: "Client street 2",
    buyerCity: "Brno",
    buyerPostalCode: "602 00",
    buyerCountry: "CZ",
    finalizedAt:
      status === INVOICE_STATUS.DRAFT ? null : new Date(testClock.now()),
    netAmount: cents(-amount),
    vatAmount: cents(0),
    totalAmount: cents(-amount),
  });
  return creditNoteId;
};

const memberContext = ({
  tenant,
  invoiceId,
  route,
  body = {},
  extraParams = {},
  auditEvents = [],
  senderId,
  idempotencyKey,
}: {
  tenant: Tenant;
  invoiceId: SafeId<"invoice">;
  route: ApiRoutePath;
  body?: unknown;
  extraParams?: Record<string, string>;
  auditEvents?: AuditEvent[];
  senderId?: SafeId<"user">;
  idempotencyKey?: string;
}) => {
  const { organizationId, workspaceId } = tenantOf(tenant);
  const userId = senderId ?? tenantOf(tenant).userId;
  const recordAuditEvent = async (
    _tx: unknown,
    events: AuditEvent | AuditEvent[],
  ) => {
    auditEvents.push(...(Array.isArray(events) ? events : [events]));
  };
  return {
    getActiveWorkspaceIds: async () => [workspaceId],
    getAccessibleWorkspaces: async () => [
      { id: workspaceId, status: "active" },
    ],
    getWorkspaceAccess: async () => ({ id: workspaceId, status: "active" }),
    params: { workspaceId, invoiceId, ...extraParams },
    query: {},
    set: { headers: {} },
    body,
    createAuditRecorder: () => recordAuditEvent,
    recordAuditEvent,
    memberRole: sessionMemberRole("owner"),
    getOrgAISettings: createTestOrgAISettingsGetter(),
    request: new Request("https://example.test/invoice/sends", {
      method: "POST",
      headers:
        idempotencyKey === undefined
          ? {}
          : { "Idempotency-Key": idempotencyKey },
    }),
    route,
    safeDb: createSafeDb(testDb, [workspaceId], organizationId, userId),
    scopedDb: createScopedDb(testDb, [workspaceId], organizationId, userId),
    session: { id: null, activeOrganizationId: organizationId },
    user: { id: userId, email: `${userId}@member.example.test` },
    workspaceId,
  };
};

const send = async (
  invoiceId: SafeId<"invoice">,
  recipients: string[],
  {
    tenant = "A",
    auditEvents = [],
    senderId,
  }: {
    tenant?: Tenant;
    auditEvents?: AuditEvent[];
    senderId?: SafeId<"user">;
  } = {},
) =>
  await sendInvoice.handler(
    asTestRaw<Parameters<typeof sendInvoice.handler>[0]>(
      memberContext({
        tenant,
        invoiceId,
        route: "/v1/invoices/:workspaceId/:invoiceId/sends",
        body: { recipients, message: "For October." },
        auditEvents,
        ...(senderId === undefined ? {} : { senderId }),
      }),
    ),
  );

const revoke = async (
  invoiceId: SafeId<"invoice">,
  sendId: string,
  tenant: Tenant = "A",
) =>
  await revokeInvoiceSend.handler(
    asTestRaw<Parameters<typeof revokeInvoiceSend.handler>[0]>(
      memberContext({
        tenant,
        invoiceId,
        route: "/v1/invoices/:workspaceId/:invoiceId/sends/:sendId/revoke",
        extraParams: { sendId },
      }),
    ),
  );

const listSendHistory = async (
  invoiceId: SafeId<"invoice">,
  query: { cursor?: string; limit?: number } = {},
) => {
  const result = await listInvoiceSends.handler(
    asTestRaw<Parameters<typeof listInvoiceSends.handler>[0]>({
      ...memberContext({
        tenant: "A",
        invoiceId,
        route: "/v1/invoices/:workspaceId/:invoiceId/sends",
      }),
      query,
    }),
  );
  if (!("items" in result)) {
    return panic("Expected invoice send history to remain available");
  }
  return result;
};

const transitionLinkedInvoice = async (
  invoiceId: SafeId<"invoice">,
  {
    action,
    auditEvents = [],
  }: {
    action: "finalize" | "revert_to_draft" | "void";
    auditEvents?: AuditEvent[];
  },
) =>
  await transitionInvoice.handler(
    asTestRaw<Parameters<typeof transitionInvoice.handler>[0]>(
      memberContext({
        tenant: "A",
        invoiceId,
        route: "/v1/invoices/:workspaceId/:invoiceId/transition",
        body: { action },
        auditEvents,
      }),
    ),
  );

/** The token the last email to `to` carried. */
const tokenSentTo = (to: string) => {
  const message = delivered.findLast((candidate) => candidate.to === to);
  const token = message?.link.split("#").at(1);
  if (token === undefined) {
    throw new Error(`No link was emailed to ${to}`);
  }
  return token;
};

const post = async (
  target: TestServer,
  path: "view" | "download",
  body: unknown,
) =>
  await target.fetch(`http://localhost/public/invoice-links/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const sendRows = async (invoiceId: SafeId<"invoice">) =>
  await testDb
    .select()
    .from(invoiceSends)
    .where(eq(invoiceSends.invoiceId, invoiceId));

const createStandaloneLink = async (
  invoiceId: SafeId<"invoice">,
  {
    expiresAt = new Date(testClock.now() + 86_400_000),
    deliveryStatus = "delivered",
  }: { expiresAt?: Date; deliveryStatus?: "pending" | "delivered" } = {},
) => {
  const token = createInvoiceLinkToken();
  const tokenHash = hashInvoiceLinkToken(token);
  await testDb.insert(invoiceSends).values({
    id: createSafeId<"invoiceSend">(),
    organizationId: ids.orgA,
    invoiceId,
    sentByUserId: ids.userA1,
    recipients: ["settlement@example.test"],
    language: "cs",
    replyTo: "billing@firm.example.test",
    tokenHash,
    expiresAt,
    deliveryStatus: "pending",
  });
  if (deliveryStatus === "delivered") {
    await testDb
      .update(invoiceSends)
      .set({ deliveryStatus })
      .where(eq(invoiceSends.tokenHash, tokenHash));
  }
  return { token, tokenHash };
};

type InvoiceGraph = typeof DATABASE_TRANSITIONS.invoices.edges;
type InvoiceGraphEdge = {
  [From in keyof InvoiceGraph]: {
    from: readonly [From];
    to: InvoiceGraph[From][number];
  };
}[keyof InvoiceGraph];

const isInvoiceGraphEdge = (edge: {
  from: readonly [string];
  to: string;
}): edge is InvoiceGraphEdge =>
  Object.entries(DATABASE_TRANSITIONS.invoices.edges).some(
    ([from, targets]) =>
      from === edge.from[0] && targets.some((to) => to === edge.to),
  );

const invoiceGraphEdges = Object.entries(DATABASE_TRANSITIONS.invoices.edges)
  .flatMap(([from, targets]) =>
    targets.map((to) => ({ from: [from] as const, to })),
  )
  .filter(isInvoiceGraphEdge);

const invoiceTransitionRecorder = () =>
  createBackgroundAuditRecorder({
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    userId: ids.userA1,
    execution: {
      performer: { type: "user", id: ids.userA1 },
      trigger: { type: "system", source: "invoice_link_transition_test" },
    },
  });

const addPayment = async (
  invoiceId: SafeId<"invoice">,
  {
    amount,
    paidOn,
    origin = INVOICE_PAYMENT_ORIGIN.RECORDED,
    voided = false,
  }: {
    amount: number;
    paidOn: string;
    origin?: (typeof INVOICE_PAYMENT_ORIGIN)[keyof typeof INVOICE_PAYMENT_ORIGIN];
    voided?: boolean;
  },
) =>
  await testDb.insert(invoicePayments).values({
    id: createSafeId<"invoicePayment">(),
    organizationId: ids.orgA,
    invoiceId,
    amount: cents(amount),
    paidOn,
    method: "bank_transfer",
    origin,
    recordedBy: origin === INVOICE_PAYMENT_ORIGIN.LEGACY ? null : ids.userA1,
    voidedAt: voided ? new Date("2026-10-05T12:00:00.000Z") : null,
    voidedBy: voided ? ids.userA1 : null,
  });

const paidDateOf = (
  result: ReturnType<typeof toExportRecords>,
): string | null => {
  if (result.isErr()) {
    return panic("Expected invoice export records for settlement parity");
  }
  const record = result.value.at(0);
  if (!record) {
    return panic("Expected one invoice export record for settlement parity");
  }
  return record.paidDate;
};

const readPublicAndAuthenticatedPaidDates = async (
  invoiceId: SafeId<"invoice">,
  token: string,
) => {
  const { organizationId, workspaceId, userId } = tenantOf("A");
  const database = tokenDb();
  const scope = await resolveInvoiceLink(database, token);
  if (scope === null) {
    return panic("Expected a resolvable invoice link for settlement parity");
  }
  const publicScope = database.scoped({
    organizationId,
    userId: null,
    workspaceIds: [],
  });
  const linked = await publicScope(
    async (tx) =>
      await loadLinkedInvoiceData(tx, { ...scope, scopedDb: publicScope }),
  );
  if (linked === null) {
    return panic("Expected a linked invoice for settlement parity");
  }
  const publicRecords = toExportRecords(linked.exportData, [invoiceId]);
  const authenticated = await database.scoped({
    organizationId,
    userId,
    workspaceIds: [workspaceId],
  })(
    async (tx) =>
      await loadInvoiceExport(tx, {
        organizationId,
        workspaceId,
        invoiceIds: [invoiceId],
      }),
  );
  const authenticatedRecords = toExportRecords(authenticated, [invoiceId]);
  return {
    publicPaidDate: paidDateOf(publicRecords),
    authenticatedPaidDate: paidDateOf(authenticatedRecords),
  };
};

const readSettlementFunction = async (tenant: Tenant, tokenHash: string) => {
  const { organizationId } = tenantOf(tenant);
  return await tokenDb().scoped({
    organizationId,
    userId: null,
    workspaceIds: [],
  })(
    async (tx) =>
      await tx
        .select({
          latest_paid_on: sql`latest_paid_on::text`,
          paid_amount: sql`paid_amount`.mapWith(Number),
        })
        .from(sql`public.invoice_link_balance(${tokenHash})`),
  );
};

const invoiceStatus = async (invoiceId: SafeId<"invoice">) =>
  (
    await testDb
      .select({ status: invoices.status })
      .from(invoices)
      .where(eq(invoices.id, invoiceId))
  ).at(0)?.status;

const DISABLED_INVOICE_LINK_CASES = [
  RUNTIME_MODE.strict,
  RUNTIME_MODE.open,
].flatMap((mode) => [10, 100].map((lineCount) => ({ mode, lineCount })));

describe("sending an invoice by link", () => {
  test("keyed invoice email retries are refused before any delivery or send mutation", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    let deliveries = 0;
    let reservations = 0;
    const guarded = createSendInvoice({
      isDeliveryConfigured: () => true,
      deliver: async () => {
        deliveries += 1;
      },
      admitEmail: async () => {
        reservations += 1;
        return Result.ok({ release: async () => {}, commit: async () => {} });
      },
    });
    const invoke = async (idempotencyKey: string) =>
      await guarded.handler(
        asTestRaw<Parameters<typeof guarded.handler>[0]>(
          memberContext({
            tenant: "A",
            invoiceId,
            route: "/v1/invoices/:workspaceId/:invoiceId/sends",
            body: { recipients: ["keyed-send@example.test"] },
            idempotencyKey,
          }),
        ),
      );
    const first = await invoke("invoice-send-intent-a");
    expect(first).toMatchObject({
      code: 400,
      response: {
        message:
          "This endpoint does not support Idempotency-Key. Omit the header and use its documented submission flow.",
      },
    });
    expect(await invoke("invoice-send-intent-a")).toEqual(first);
    expect(await invoke("invoice-send-intent-b")).toEqual(first);
    expect({ deliveries, reservations }).toEqual({
      deliveries: 0,
      reservations: 0,
    });
    expect(await sendRows(invoiceId)).toEqual([]);
    expect(await invoiceStatus(invoiceId)).toBe(INVOICE_STATUS.FINALIZED);
  });

  test.each(DISABLED_INVOICE_LINK_CASES)(
    "a disabled deployment refuses sending before reservation, email or invoice changes in $mode mode with $lineCount invoice lines",
    async ({ mode, lineCount }) => {
      const restoreMode = setRuntimeModeForTesting({ mode });
      try {
        const invoiceId = await seedInvoice({
          status: INVOICE_STATUS.FINALIZED,
          lineCount,
        });
        expect(
          await testDb
            .select({ id: invoiceLines.id })
            .from(invoiceLines)
            .where(eq(invoiceLines.invoiceId, invoiceId)),
        ).toHaveLength(lineCount);
        const before = await testDb
          .select()
          .from(invoices)
          .where(eq(invoices.id, invoiceId));
        const auditEvents: AuditEvent[] = [];
        let admissions = 0;
        let deliveries = 0;
        const gated = createSendInvoice({
          isDeliveryConfigured: () => true,
          admitEmail: async () => {
            admissions += 1;
            return Result.ok({
              release: async () => {},
              commit: async () => {},
            });
          },
          deliver: async () => {
            deliveries += 1;
          },
        });
        testState.setConfig("FEATURE_INVOICE_LINKS", false);
        const context = memberContext({
          tenant: "A",
          invoiceId,
          route: "/v1/invoices/:workspaceId/:invoiceId/sends",
          body: { recipients: ["disabled@example.test"] },
          auditEvents,
        });
        const result = await gated.handler(
          asTestRaw<Parameters<typeof gated.handler>[0]>(context),
        );
        expect(result).toMatchObject({
          code: 404,
        });
        expect(admissions).toBe(0);
        expect(deliveries).toBe(0);
        expect(auditEvents).toEqual([]);
        expect(await sendRows(invoiceId)).toEqual([]);
        expect(
          await testDb
            .select()
            .from(invoices)
            .where(eq(invoices.id, invoiceId)),
        ).toEqual(before);
      } finally {
        restoreMode();
      }
    },
  );

  test.each([
    {
      code: "invoice_not_renderable",
      seed: async () => {
        const invoiceId = await seedInvoice({
          status: INVOICE_STATUS.FINALIZED,
        });
        const sellerProfileId = createSafeId<"sellerProfile">();
        seededSellerIds.push(sellerProfileId);
        await testDb.insert(sellerProfiles).values({
          id: sellerProfileId,
          organizationId: ids.orgA,
          legalName: "Mistyped account",
          country: "CZ",
          defaultCurrency: "CZK",
          iban: "CZ3301000000000002970298",
        });
        await testDb
          .update(invoices)
          .set({ sellerProfileId })
          .where(eq(invoices.id, invoiceId));
        return invoiceId;
      },
    },
    {
      code: "invoice_original_unavailable",
      seed: async () => {
        const originalId = await seedInvoice({ status: INVOICE_STATUS.DRAFT });
        await testDb
          .update(invoices)
          .set({ invoiceNumber: null })
          .where(eq(invoices.id, originalId));
        return await seedCreditNote(originalId, {
          amount: 1000,
          status: INVOICE_STATUS.FINALIZED,
        });
      },
    },
  ])(
    "an invoice whose page would answer $code is refused with it before any email",
    async ({ code, seed }) => {
      const invoiceId = await seed();
      const recipient = `${code}@example.test`;
      expect(await send(invoiceId, [recipient])).toMatchObject({
        code: 409,
        response: { code },
      });
      expect(delivered.some(({ to }) => to === recipient)).toBe(false);
      expect(await sendRows(invoiceId)).toEqual([]);
      expect(await invoiceStatus(invoiceId)).toBe(INVOICE_STATUS.FINALIZED);

      const { token } = await createStandaloneLink(invoiceId);
      const page = await post(server, "view", { token });
      expect(page.status).toBe(409);
      expect(await page.json()).toMatchObject({ code });
    },
  );

  test.each([
    { deployed: false, granted: false },
    { deployed: false, granted: true },
    { deployed: true, granted: false },
    { deployed: true, granted: true },
  ])(
    "organization invoice link admission covers every entry point: $deployed/$granted",
    async ({ deployed, granted }) => {
      const invoiceId = await seedInvoice({
        status: INVOICE_STATUS.FINALIZED,
      });
      const recipient = `grant-matrix-${deployed}-${granted}@example.test`;
      await send(invoiceId, [recipient]);
      const existing = { invoiceId, token: tokenSentTo(recipient) };
      const pending = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
      const other = await seedInvoice({
        status: INVOICE_STATUS.FINALIZED,
        tenant: "B",
      });
      testState.setConfig("FEATURE_INVOICE_LINKS", deployed);
      testState.setConfig("API_FEATURE_ACCESS_GRANTS", {
        "invoice-links": granted
          ? [{ type: "organization", organizationId: ids.orgA }]
          : [],
      });
      await using admissionServer = serveForTest(
        createHttpApp({
          routes: linkRoutes({ budget: async (_ctx, next) => await next() }),
          middleware: [errorBoundary],
        }),
      );
      const enabled = deployed && granted;
      const sent = await send(pending, ["grant-send@example.test"]);
      expect(sent).toMatchObject(
        enabled ? { deliveryStatus: "delivered" } : { code: 404 },
      );
      expect(
        await send(other, ["other-org@example.test"], { tenant: "B" }),
      ).toMatchObject({ code: 404 });
      const listed = await listInvoiceSends.handler(
        asTestRaw<Parameters<typeof listInvoiceSends.handler>[0]>(
          memberContext({
            tenant: "A",
            invoiceId: existing.invoiceId,
            route: "/v1/invoices/:workspaceId/:invoiceId/sends",
          }),
        ),
      );
      expect(listed).toMatchObject({
        items: [expect.objectContaining({ deliveryStatus: "delivered" })],
      });
      for (const [path, extra] of [
        ["view", {}],
        ["download", { file: "pdf" }],
        ["download", { file: "e_invoice" }],
      ] as const) {
        const response = await post(admissionServer, path, {
          token: existing.token,
          ...extra,
        });
        if (
          enabled &&
          path === "download" &&
          "file" in extra &&
          extra.file === "e_invoice"
        ) {
          // This fixture has no supported e-invoice profile.
          expect(response.status).not.toBe(404);
        } else {
          expect(response.status).toBe(enabled ? 200 : 404);
        }
        if (!enabled) {
          const unknown = await post(admissionServer, path, {
            token: createInvoiceLinkToken(),
            ...extra,
          });
          expect(await response.json()).toEqual(await unknown.json());
          expect(
            [...response.headers].filter(([key]) => key !== "date"),
          ).toEqual([...unknown.headers].filter(([key]) => key !== "date"));
        }
      }
      const row =
        (await sendRows(existing.invoiceId)).at(0) ??
        panic("Expected existing send");
      expect(await revoke(existing.invoiceId, row.id)).toHaveProperty(
        "revokedAt",
      );
      const persisted = await sendRows(existing.invoiceId);
      expect(persisted).toHaveLength(1);
      expect(persisted.at(0)?.revokedAt).toBeInstanceOf(Date);
    },
  );

  test("removing an organization grant after reservation prevents delivery and leaves history", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    let deliveries = 0;
    const queued = createSendInvoice({
      isDeliveryConfigured: () => true,
      admitEmail: async () => {
        testState.setConfig("API_FEATURE_ACCESS_GRANTS", {});
        return Result.ok({ release: async () => {}, commit: async () => {} });
      },
      deliver: async () => {
        deliveries += 1;
      },
    });
    const result = await queued.handler(
      asTestRaw<Parameters<typeof queued.handler>[0]>(
        memberContext({
          tenant: "A",
          invoiceId,
          route: "/v1/invoices/:workspaceId/:invoiceId/sends",
          body: { recipients: ["removed@example.test"] },
        }),
      ),
    );
    expect(result).toMatchObject({ code: 502 });
    expect(deliveries).toBe(0);
    expect(await sendRows(invoiceId)).toMatchObject([
      { deliveryStatus: "failed", revokedAt: expect.any(Date) },
    ]);
    expect(await invoiceStatus(invoiceId)).toBe(INVOICE_STATUS.FINALIZED);
  });

  test("revoking while the organization grant is removed stays revoked when the grant returns", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    const sent = await send(invoiceId, ["withdrawn-grant@example.test"]);
    if (!("id" in sent)) {
      panic("Expected an invoice link before grant removal");
    }
    const token = tokenSentTo("withdrawn-grant@example.test");
    expect((await post(server, "view", { token })).status).toBe(200);
    const grants = env.API_FEATURE_ACCESS_GRANTS;
    testState.setConfig("API_FEATURE_ACCESS_GRANTS", {});
    expect((await listSendHistory(invoiceId)).items).toMatchObject([
      { id: sent.id, linkStatus: "active" },
    ]);
    expect(await revoke(invoiceId, sent.id)).toMatchObject({ id: sent.id });
    expect((await sendRows(invoiceId)).at(0)?.revokedAt).toBeInstanceOf(Date);
    testState.setConfig("API_FEATURE_ACCESS_GRANTS", grants);
    for (const [path, extra] of [
      ["view", {}],
      ["download", { file: "pdf" }],
    ] as const) {
      const revoked = await post(server, path, { token, ...extra });
      const unknown = await post(server, path, {
        token: createInvoiceLinkToken(),
        ...extra,
      });
      expect(revoked.status).toBe(404);
      expect(revoked.status).toBe(unknown.status);
      expect(await revoked.json()).toEqual(await unknown.json());
      expect(revoked.headers.get("cache-control")).toBe(
        unknown.headers.get("cache-control"),
      );
      expect(revoked.headers.get("referrer-policy")).toBe(
        unknown.headers.get("referrer-policy"),
      );
    }
  });

  test("disabling invoice links preserves authenticated history and revocation", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    const sent = await send(invoiceId, ["disabled-cleanup@example.test"]);
    if (!("id" in sent) || typeof sent.id !== "string") {
      panic("Expected a delivered invoice link before disabling it");
    }
    testState.setConfig("FEATURE_INVOICE_LINKS", false);
    expect(
      await listInvoiceSends.handler(
        asTestRaw<Parameters<typeof listInvoiceSends.handler>[0]>(
          memberContext({
            tenant: "A",
            invoiceId,
            route: "/v1/invoices/:workspaceId/:invoiceId/sends",
          }),
        ),
      ),
    ).toMatchObject({ items: [{ id: sent.id }] });
    expect(await revoke(invoiceId, sent.id)).toMatchObject({ id: sent.id });
    expect((await sendRows(invoiceId)).at(0)?.revokedAt).toBeInstanceOf(Date);
  });

  test("unenrolling preserves invoice link management while refusing new sends", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    const firstSend = await send(invoiceId, [
      "cleanup-after-unenrolment@example.test",
    ]);
    if (!("id" in firstSend) || typeof firstSend.id !== "string") {
      panic("Expected a successful send before unenrolment");
    }
    const sendId = firstSend.id;
    const existing = {
      invoiceId,
      token: tokenSentTo("cleanup-after-unenrolment@example.test"),
    };
    const pending = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    await testDb
      .delete(featureEnrolments)
      .where(
        and(
          eq(featureEnrolments.organizationId, ids.orgA),
          eq(featureEnrolments.userId, ids.userA1),
          eq(featureEnrolments.featureId, "time-billing"),
        ),
      );
    try {
      const listed = await listInvoiceSends.handler(
        asTestRaw<Parameters<typeof listInvoiceSends.handler>[0]>(
          memberContext({
            tenant: "A",
            invoiceId: existing.invoiceId,
            route: "/v1/invoices/:workspaceId/:invoiceId/sends",
          }),
        ),
      );
      expect(listed).toMatchObject({ items: [{ id: sendId }] });
      expect(await revoke(existing.invoiceId, sendId)).toMatchObject({
        id: sendId,
      });
      expect(
        (await sendRows(existing.invoiceId)).at(0)?.revokedAt,
      ).toBeInstanceOf(Date);
      expect(
        (await post(server, "view", { token: existing.token })).status,
      ).toBe(404);
      expect(
        await send(pending, ["still-disabled@example.test"]),
      ).toMatchObject({ code: 404 });
      expect(await sendRows(pending)).toEqual([]);
    } finally {
      await testDb
        .insert(featureEnrolments)
        .values({
          organizationId: ids.orgA,
          userId: ids.userA1,
          featureId: "time-billing",
        })
        .onConflictDoNothing();
    }
  });

  test.each([
    {
      refusal: "draft",
      status: INVOICE_STATUS.DRAFT,
      historyCount: 0,
      expectedCode: 409,
    },
    {
      refusal: "void",
      status: INVOICE_STATUS.VOID,
      historyCount: 0,
      expectedCode: 409,
    },
    {
      refusal: "invoice cap",
      status: INVOICE_STATUS.FINALIZED,
      historyCount: INVOICE_SENDS_PER_INVOICE_PER_DAY,
      expectedCode: 429,
    },
    {
      refusal: "organization cap",
      status: INVOICE_STATUS.FINALIZED,
      historyCount: INVOICE_SENDS_PER_ORGANIZATION_PER_DAY,
      expectedCode: 429,
    },
    {
      refusal: "unverified",
      status: INVOICE_STATUS.FINALIZED,
      historyCount: 0,
      expectedCode: 404,
    },
  ] as const)(
    "$refusal refusal never reserves shared email quota",
    async ({ refusal, status, historyCount, expectedCode }) => {
      const invoiceId = await seedInvoice({ status });
      const historyInvoiceId =
        refusal === "organization cap"
          ? await seedInvoice({ status: INVOICE_STATUS.SENT })
          : invoiceId;
      const history = Array.from({ length: historyCount }, () => ({
        id: createSafeId<"invoiceSend">(),
        organizationId: ids.orgA,
        invoiceId: historyInvoiceId,
        recipients: ["prior-reservation@example.test"],
        language: "en" as const,
        replyTo: "billing@firm.example.test",
        tokenHash: hashInvoiceLinkToken(createInvoiceLinkToken()),
        expiresAt: new Date(testClock.now() + 86_400_000),
        deliveryStatus: "pending" as const,
      }));
      if (history.length > 0) {
        await testDb.insert(invoiceSends).values(history);
      }
      const counter = new InMemoryRateLimitContext();
      const keys = new Set<string>();
      const admit = createInvoiceEmailAdmission({
        increment: (key, duration) => {
          keys.add(key);
          return counter.increment(key, duration);
        },
        decrement: (key) => counter.decrement(key),
        complete: (key) => counter.complete(key),
      });
      let admissions = 0;
      const transported: InvoiceLinkMessage[] = [];
      const guarded = createSendInvoice({
        isDeliveryConfigured: () => true,
        admitEmail: async (options) => {
          admissions += 1;
          return await admit(options);
        },
        deliver: async (message) => {
          transported.push(message);
        },
      });
      if (refusal === "unverified") {
        await testDb
          .update(authUser)
          .set({ emailVerified: false })
          .where(eq(authUser.id, ids.userA1));
      }
      try {
        const result = await guarded.handler(
          asTestRaw<Parameters<typeof guarded.handler>[0]>(
            memberContext({
              tenant: "A",
              invoiceId,
              route: "/v1/invoices/:workspaceId/:invoiceId/sends",
              body: { recipients: ["refused-before-quota@example.test"] },
            }),
          ),
        );
        expect(result).toMatchObject({
          code: expectedCode,
        });
        expect(admissions).toBe(0);
        expect([...keys]).toEqual([]);
        expect(transported).toEqual([]);
        expect(await sendRows(invoiceId)).toHaveLength(
          historyInvoiceId === invoiceId ? historyCount : 0,
        );
      } finally {
        counter.kill();
        if (refusal === "unverified") {
          await testDb
            .update(authUser)
            .set({ emailVerified: true })
            .where(eq(authUser.id, ids.userA1));
        }
        if (history.length > 0) {
          await testDb.delete(invoiceSends).where(
            inArray(
              invoiceSends.id,
              history.map(({ id }) => id),
            ),
          );
        }
      }
    },
  );

  test("a change after quota reservation refunds every slot without transport or a send row", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    const counter = new InMemoryRateLimitContext();
    const keys = new Set<string>();
    const admit = createInvoiceEmailAdmission({
      increment: (key, duration) => {
        keys.add(key);
        return counter.increment(key, duration);
      },
      decrement: (key) => counter.decrement(key),
      complete: (key) => counter.complete(key),
    });
    let admissions = 0;
    let releases = 0;
    let commits = 0;
    const transported: InvoiceLinkMessage[] = [];
    const racing = createSendInvoice({
      isDeliveryConfigured: () => true,
      admitEmail: async (options) => {
        admissions += 1;
        const reserved = await admit(options);
        if (reserved.isErr()) {
          return reserved;
        }
        expect(keys.size).toBeGreaterThan(0);
        expect([...keys].every((key) => counter.read(key)?.count === 1)).toBe(
          true,
        );
        expect(
          await transitionLinkedInvoice(invoiceId, { action: "void" }),
        ).toEqual({ id: invoiceId });
        return Result.ok({
          release: async () => {
            releases += 1;
            await reserved.value.release();
          },
          commit: async () => {
            commits += 1;
            await reserved.value.commit();
          },
        });
      },
      deliver: async (message) => {
        transported.push(message);
      },
    });
    try {
      const result = await racing.handler(
        asTestRaw<Parameters<typeof racing.handler>[0]>(
          memberContext({
            tenant: "A",
            invoiceId,
            route: "/v1/invoices/:workspaceId/:invoiceId/sends",
            body: {
              recipients: ["race-a@example.test", "race-b@example.test"],
            },
          }),
        ),
      );
      expect(result).toMatchObject({ code: 409 });
      expect(admissions).toBe(1);
      expect(releases).toBe(1);
      expect(commits).toBe(0);
      expect([...keys].every((key) => counter.read(key)?.count === 0)).toBe(
        true,
      );
      expect(transported).toEqual([]);
      expect(await sendRows(invoiceId)).toEqual([]);
      expect(await invoiceStatus(invoiceId)).toBe(INVOICE_STATUS.VOID);
    } finally {
      counter.kill();
    }
  });

  test.each(["quota", "unavailable"] as const)(
    "a refused %s email admission creates no send and calls no transport",
    async (refusal) => {
      const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
      const transported: InvoiceLinkMessage[] = [];
      const admitEmail = createInvoiceEmailAdmission({
        increment: () => {
          if (refusal === "unavailable") {
            throw new Error("Shared email counter unavailable");
          }
          return { count: 1001, start: 0, nextReset: new Date(86_400_000) };
        },
        decrement: () => {},
        complete: () => {},
      });
      const limitedSend = createSendInvoice({
        isDeliveryConfigured: () => true,
        admitEmail,
        deliver: async (message) => {
          transported.push(message);
        },
      });
      const result = await limitedSend.handler(
        asTestRaw<Parameters<typeof limitedSend.handler>[0]>(
          memberContext({
            tenant: "A",
            invoiceId,
            route: "/v1/invoices/:workspaceId/:invoiceId/sends",
            body: { recipients: ["limited@example.test"] },
          }),
        ),
      );
      expect(result).toMatchObject({ code: refusal === "quota" ? 429 : 503 });
      expect(transported).toEqual([]);
      expect(await sendRows(invoiceId)).toEqual([]);
      expect(await invoiceStatus(invoiceId)).toBe(INVOICE_STATUS.FINALIZED);
    },
  );

  test("the request note boundary accepts one thousand characters and refuses a longer note", () => {
    expect(INVOICE_SEND_LIMITS.messageMaxChars).toBe(1000);
    expect(
      v.safeParse(sendInvoice.config.body, {
        recipients: ["note@example.test"],
        message: "x".repeat(INVOICE_SEND_LIMITS.messageMaxChars),
      }).success,
    ).toBe(true);
    expect(
      v.safeParse(sendInvoice.config.body, {
        recipients: ["note@example.test"],
        message: "x".repeat(INVOICE_SEND_LIMITS.messageMaxChars + 1),
      }).success,
    ).toBe(false);
  });

  test.each(["unverified member", "verified nonmember"] as const)(
    "a seller email owned by an %s falls back to the sender's verified address",
    async (sellerIdentity) => {
      const userId = mintAuthProviderId<"user">();
      const email = `${userId}@seller.example.test`;
      await testDb.insert(authUser).values({
        id: userId,
        name: "Seller contact",
        email,
        emailVerified: sellerIdentity === "verified nonmember",
      });
      if (sellerIdentity === "unverified member") {
        await testDb.insert(member).values({
          id: mintAuthProviderIdValue(),
          organizationId: ids.orgA,
          userId,
          role: "member",
          createdAt: new Date(testClock.now()),
        });
      }
      try {
        await testDb
          .update(sellerProfiles)
          .set({ email })
          .where(eq(sellerProfiles.id, sellerA));
        const [sender] = await testDb
          .select({ email: authUser.email })
          .from(authUser)
          .where(eq(authUser.id, ids.userA1));
        const invoiceId = await seedInvoice({
          status: INVOICE_STATUS.FINALIZED,
        });
        const recipient = `${userId}@recipient.example.test`;
        expect(await send(invoiceId, [recipient])).toMatchObject({
          deliveryStatus: "delivered",
          replyTo: sender?.email,
        });
        expect(delivered.findLast(({ to }) => to === recipient)?.replyTo).toBe(
          sender?.email,
        );
        expect((await sendRows(invoiceId)).at(0)?.replyTo).toBe(sender?.email);
        const listed = await listInvoiceSends.handler(
          asTestRaw<Parameters<typeof listInvoiceSends.handler>[0]>(
            memberContext({
              tenant: "A",
              invoiceId,
              route: "/v1/invoices/:workspaceId/:invoiceId/sends",
            }),
          ),
        );
        expect(listed).toMatchObject({ replyTo: sender?.email });
      } finally {
        await testDb
          .update(sellerProfiles)
          .set({ email: "billing@firm.example.test" })
          .where(eq(sellerProfiles.id, sellerA));
        await testDb.delete(authUser).where(eq(authUser.id, userId));
      }
    },
  );

  test.each([-7, 7])(
    "preparation derives expiry from the database clock despite a %s-day application clock skew",
    async (skewDays) => {
      const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
      const prepared = await tokenDb().scoped({
        organizationId: ids.orgA,
        userId: ids.userA1,
        workspaceIds: [ids.wsA1],
      })(async (tx) => {
        const result = await prepareInvoiceSend(tx, {
          invoiceId,
          workspaceId: ids.wsA1,
          organizationId: ids.orgA,
          userId: ids.userA1,
          recipients: ["clock-skew@example.test"],
          message: null,
          tokenHash: hashInvoiceLinkToken(createInvoiceLinkToken()),
          now: new Date(testClock.now() + skewDays * 86_400_000),
          recordAuditEvent: invoiceTransitionRecorder(),
        });
        if (result.isErr()) {
          return panic("Valid preparation must survive application clock skew");
        }
        const [clock] = await tx
          .select({
            expectedExpiry: sql`now() + interval '60 days'`.mapWith(
              invoiceSends.expiresAt,
            ),
            storedExpiry: invoiceSends.expiresAt,
          })
          .from(invoiceSends)
          .where(eq(invoiceSends.id, result.value.sendId))
          .limit(1);
        if (clock === undefined) {
          return panic("Prepared invoice send must persist its expiry");
        }
        return { returnedExpiry: result.value.expiresAt, ...clock };
      });
      expect(prepared.returnedExpiry).toEqual(prepared.expectedExpiry);
      expect(prepared.storedExpiry).toEqual(prepared.expectedExpiry);
    },
  );

  test("an in-flight send is pending until delivery activates its link", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    const entered = Promise.withResolvers<InvoiceLinkMessage>();
    const release = Promise.withResolvers<undefined>();
    const blocked = createSendInvoice({
      isDeliveryConfigured: () => true,
      admitEmail: async () =>
        Result.ok({
          release: async () => {},
          commit: async () => {},
        }),
      deliver: async (message) => {
        entered.resolve(message);
        await release.promise;
      },
    });
    const sending = blocked.handler(
      asTestRaw<Parameters<typeof blocked.handler>[0]>(
        memberContext({
          tenant: "A",
          invoiceId,
          route: "/v1/invoices/:workspaceId/:invoiceId/sends",
          body: { recipients: ["pending-projection@example.test"] },
        }),
      ),
    );
    const message = await entered.promise;
    const token = message.link.split("#").at(1);
    if (token === undefined) {
      release.resolve(undefined);
      await sending;
      panic("The blocked transport must carry an invoice token");
    }
    try {
      const listed = await listSendHistory(invoiceId);
      expect(listed.items).toMatchObject([
        { deliveryStatus: "pending", linkStatus: "pending" },
      ]);
      expect((await post(server, "view", { token })).status).toBe(404);
    } finally {
      release.resolve(undefined);
      await sending;
    }
    expect(await sending).toMatchObject({ deliveryStatus: "delivered" });
    expect((await listSendHistory(invoiceId)).items).toMatchObject([
      { deliveryStatus: "delivered", linkStatus: "active" },
    ]);
    expect((await post(server, "view", { token })).status).toBe(200);
  });

  const requestedSend = (
    invoiceId: SafeId<"invoice">,
    body: { requestId: string; recipients: string[]; message?: string },
  ) =>
    asTestRaw<Parameters<typeof sendInvoice.handler>[0]>(
      memberContext({
        tenant: "A",
        invoiceId,
        route: "/v1/invoices/:workspaceId/:invoiceId/sends",
        body,
      }),
    );

  test("a repeated request answers with its first send and emails nobody, and a new request sends again", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    const requestId = createSafeId<"invoiceSend">();
    const recipients = ["same-request@example.test"];
    const mails = () => delivered.filter(({ to }) => to === recipients.at(0));
    const request = async (body: Parameters<typeof requestedSend>[1]) =>
      await sendInvoice.handler(requestedSend(invoiceId, body));

    const first = await request({ requestId, recipients, message: "January" });
    expect(first).toMatchObject({
      id: requestId,
      deliveryStatus: "delivered",
      invoiceStatus: INVOICE_STATUS.SENT,
    });
    expect(
      await request({ requestId, recipients, message: "January" }),
    ).toEqual(first);
    expect(mails()).toHaveLength(1);
    expect(await sendRows(invoiceId)).toHaveLength(1);

    expect(
      await request({ requestId, recipients, message: "February" }),
    ).toMatchObject({
      code: 422,
      response: { code: "idempotency_key_reused" },
    });
    expect(mails()).toHaveLength(1);

    const again = createSafeId<"invoiceSend">();
    expect(
      await request({ requestId: again, recipients, message: "January" }),
    ).toMatchObject({ id: again, deliveryStatus: "delivered" });
    expect(mails()).toHaveLength(2);
    expect(await sendRows(invoiceId)).toHaveLength(2);
  });

  test("a request repeated while its first email is still leaving starts no second one", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    const body = {
      requestId: createSafeId<"invoiceSend">(),
      recipients: ["still-leaving@example.test"],
    };
    const transported: InvoiceLinkMessage[] = [];
    const during: unknown[] = [];
    const slow = createSendInvoice({
      isDeliveryConfigured: () => true,
      admitEmail: async () =>
        Result.ok({ release: async () => {}, commit: async () => {} }),
      deliver: async (message) => {
        transported.push(message);
        if (transported.length === 1) {
          during.push(await slow.handler(requestedSend(invoiceId, body)));
        }
      },
    });
    const first = await slow.handler(requestedSend(invoiceId, body));
    expect(first).toMatchObject({ id: body.requestId });
    expect(during).toMatchObject([
      { code: 409, response: { code: "idempotency_in_progress" } },
    ]);
    expect(await slow.handler(requestedSend(invoiceId, body))).toEqual(first);
    expect(transported).toHaveLength(1);
    expect(await sendRows(invoiceId)).toHaveLength(1);
  });

  test("a request overtaken by its own repeat before it is stored returns that send", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    const body = {
      requestId: createSafeId<"invoiceSend">(),
      recipients: ["overtaken@example.test"],
    };
    const transported: InvoiceLinkMessage[] = [];
    const overtaking: unknown[] = [];
    let admissions = 0;
    const settled: string[] = [];
    const racing = createSendInvoice({
      isDeliveryConfigured: () => true,
      admitEmail: async () => {
        admissions += 1;
        const admission = `admission-${admissions}`;
        if (admissions === 1) {
          overtaking.push(await racing.handler(requestedSend(invoiceId, body)));
        }
        return Result.ok({
          release: async () => {
            settled.push(`${admission} released`);
          },
          commit: async () => {
            settled.push(`${admission} committed`);
          },
        });
      },
      deliver: async (message) => {
        transported.push(message);
      },
    });
    const overtaken = await racing.handler(requestedSend(invoiceId, body));
    expect(overtaken).toMatchObject({ id: body.requestId });
    expect(overtaking).toEqual([overtaken]);
    expect(transported).toHaveLength(1);
    expect(settled).toEqual(["admission-2 committed", "admission-1 released"]);
    expect(await sendRows(invoiceId)).toHaveLength(1);
  });

  test("a repeated request repeats a failed delivery's answer until a new request is made", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    const recipients = ["repeat-refused@example.test"];
    const requestId = createSafeId<"invoiceSend">();
    const request = async (id: string) =>
      await sendInvoice.handler(
        requestedSend(invoiceId, { requestId: id, recipients }),
      );
    refused.add("repeat-refused@example.test");
    try {
      const failure = {
        code: 502,
        response: { code: "invoice_email_failed" },
      };
      expect(await request(requestId)).toMatchObject(failure);
      expect(await request(requestId)).toMatchObject(failure);
      expect(await sendRows(invoiceId)).toHaveLength(1);
    } finally {
      refused.delete("repeat-refused@example.test");
    }
    const next = createSafeId<"invoiceSend">();
    expect(await request(next)).toMatchObject({ id: next });
  });

  test("a request whose delivery never finished has an unknown outcome, and only a new request emails again", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    const recipients = ["never-finished@example.test"];
    const mails = () => delivered.filter(({ to }) => to === recipients.at(0));
    const request = async (requestId: SafeId<"invoiceSend">) =>
      await sendInvoice.handler(
        requestedSend(invoiceId, { requestId, recipients }),
      );
    const unfinished = async (startedMsAgo: number) => {
      const id = createSafeId<"invoiceSend">();
      await testDb.insert(invoiceSends).values({
        id,
        organizationId: ids.orgA,
        invoiceId,
        sentByUserId: ids.userA1,
        recipients,
        language: "cs",
        replyTo: "sender@firm.example.test",
        tokenHash: hashInvoiceLinkToken(createInvoiceLinkToken()),
        createdAt: sql`now() - (${startedMsAgo} * interval '1 millisecond')`,
      });
      return id;
    };
    const running = await unfinished(EMAIL_DELIVERY_MAX_MS / 2);
    const stopped = await unfinished(EMAIL_DELIVERY_MAX_MS * 2);
    expect(await request(running)).toMatchObject({
      code: 409,
      response: { code: "idempotency_in_progress" },
    });
    const unknown = {
      code: 409,
      response: { code: "invoice_send_outcome_unknown" },
    };
    expect(await request(stopped)).toMatchObject(unknown);
    expect(await request(stopped)).toMatchObject(unknown);
    expect(mails()).toHaveLength(0);

    for (const withdrawn of [running, stopped]) {
      await revoke(invoiceId, withdrawn);
      expect(await request(withdrawn)).toMatchObject({
        code: 409,
        response: { code: "invoice_link_withdrawn" },
      });
    }
    expect(mails()).toHaveLength(0);

    const next = createSafeId<"invoiceSend">();
    expect(await request(next)).toMatchObject({
      id: next,
      deliveryStatus: "delivered",
    });
    expect(mails()).toHaveLength(1);
  });

  test("a request id another organization's send holds is refused without an email", async () => {
    const foreign = await seedInvoice({
      tenant: "B",
      status: INVOICE_STATUS.FINALIZED,
    });
    const requestId = createSafeId<"invoiceSend">();
    await testDb.insert(invoiceSends).values({
      id: requestId,
      organizationId: ids.orgB,
      invoiceId: foreign,
      sentByUserId: ids.userB1,
      recipients: ["foreign@example.test"],
      language: "cs",
      replyTo: "foreign@firm.example.test",
      tokenHash: hashInvoiceLinkToken(createInvoiceLinkToken()),
    });
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    const recipients = ["not-mailed@example.test"];
    expect(
      await sendInvoice.handler(
        requestedSend(invoiceId, { requestId, recipients }),
      ),
    ).toMatchObject({
      code: 422,
      response: { code: "idempotency_key_reused" },
    });
    expect(delivered.some(({ to }) => to === recipients.at(0))).toBe(false);
    expect(await sendRows(invoiceId)).toEqual([]);
  });

  test("a pending send cannot advance a revised and re-finalized invoice or reactivate its withdrawn link", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    const auditEvents: AuditEvent[] = [];
    const transported: InvoiceLinkMessage[] = [];
    const withdrawalStamps: Date[] = [];
    const racing = createSendInvoice({
      isDeliveryConfigured: () => true,
      admitEmail: async () =>
        Result.ok({
          release: async () => {},
          commit: async () => {},
        }),
      deliver: async (message) => {
        transported.push(message);
        expect(
          await transitionLinkedInvoice(invoiceId, {
            action: "revert_to_draft",
            auditEvents,
          }),
        ).toEqual({ id: invoiceId });
        const original = (await sendRows(invoiceId)).at(0);
        if (original?.revokedAt === undefined || original.revokedAt === null) {
          panic("Reverting must withdraw the in-flight invoice link");
        }
        withdrawalStamps.push(original.revokedAt);
        expect(
          await updateInvoice.handler(
            asTestRaw<Parameters<typeof updateInvoice.handler>[0]>(
              memberContext({
                tenant: "A",
                invoiceId,
                route: "/v1/invoices/:workspaceId/:invoiceId",
                body: {
                  reference: "REVISED-DURING-SEND",
                  notes: "Revised document",
                },
              }),
            ),
          ),
        ).toEqual({ id: invoiceId });
        expect(
          await transitionLinkedInvoice(invoiceId, {
            action: "finalize",
            auditEvents,
          }),
        ).toEqual({ id: invoiceId });
      },
    });
    const result = await racing.handler(
      asTestRaw<Parameters<typeof racing.handler>[0]>(
        memberContext({
          tenant: "A",
          invoiceId,
          route: "/v1/invoices/:workspaceId/:invoiceId/sends",
          body: { recipients: ["revised-during-send@example.test"] },
          auditEvents,
        }),
      ),
    );
    expect(result).toMatchObject({
      code: 409,
      response: { code: "invoice_link_withdrawn" },
    });
    expect(transported).toHaveLength(1);
    const token = transported.at(0)?.link.split("#").at(1);
    if (token === undefined) {
      panic("The successful transport must have carried the original token");
    }
    const original = (await sendRows(invoiceId)).at(0);
    expect(original).toEqual(
      expect.objectContaining({
        deliveryStatus: "failed",
        revokedByUserId: ids.userA1,
        revokedAt: withdrawalStamps.at(0),
        failedRecipients: [],
      }),
    );
    const invoice = await testDb.query.invoices.findFirst({
      where: { id: { eq: invoiceId } },
      columns: { status: true, sentAt: true, reference: true },
    });
    expect(invoice).toEqual({
      status: INVOICE_STATUS.FINALIZED,
      sentAt: null,
      reference: "REVISED-DURING-SEND",
    });
    expect(
      auditEvents.filter(
        (event) =>
          event.resourceType === AUDIT_RESOURCE_TYPE.INVOICE &&
          auditEventChanges(event)?.["action"]?.new === "send",
      ),
    ).toEqual([]);
    expect((await post(server, "view", { token })).status).toBe(404);
    for (const file of ["pdf", "e_invoice"]) {
      expect((await post(server, "download", { token, file })).status).toBe(
        404,
      );
    }
    expect(
      await send(invoiceId, ["revised-new-link@example.test"]),
    ).toMatchObject({
      deliveryStatus: "delivered",
    });
    expect(
      (
        await post(server, "view", {
          token: tokenSentTo("revised-new-link@example.test"),
        })
      ).status,
    ).toBe(200);
    expect((await post(server, "view", { token })).status).toBe(404);
  });

  test.each([
    ["void", INVOICE_STATUS.VOID, "delivered"],
    ["revert_to_draft", INVOICE_STATUS.DRAFT, "delivered"],
    ["void", INVOICE_STATUS.VOID, "failed"],
    ["revert_to_draft", INVOICE_STATUS.DRAFT, "failed"],
  ] as const)(
    "completion after %s keeps the invoice %s and records the %s transport outcome without reopening its link",
    async (action, status, outcome) => {
      const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
      const auditEvents: AuditEvent[] = [];
      const transported: InvoiceLinkMessage[] = [];
      const revokedDuringTransport: Date[] = [];
      const racingSend = createSendInvoice({
        isDeliveryConfigured: () => true,
        admitEmail: async () =>
          Result.ok({
            release: async () => {},
            commit: async () => {},
          }),
        deliver: async (message) => {
          transported.push(message);
          const [reserved] = await sendRows(invoiceId);
          expect(reserved?.deliveryStatus).toBe("pending");
          expect(reserved?.revokedAt).toBeNull();
          expect(
            await transitionLinkedInvoice(invoiceId, { action, auditEvents }),
          ).toEqual({ id: invoiceId });
          const [revoked] = await sendRows(invoiceId);
          if (revoked?.revokedAt === null || revoked?.revokedAt === undefined) {
            panic("Invoice transition did not revoke its pending send");
          }
          expect(revoked.deliveryStatus).toBe("pending");
          revokedDuringTransport.push(revoked.revokedAt);
          if (outcome === "failed") {
            throw new Error("Mailbox refused the invoice after its transition");
          }
          delivered.push(message);
        },
      });
      const recipient = `${action}-${outcome}@example.test`;
      const result = await racingSend.handler(
        asTestRaw<Parameters<typeof racingSend.handler>[0]>(
          memberContext({
            tenant: "A",
            invoiceId,
            route: "/v1/invoices/:workspaceId/:invoiceId/sends",
            body: { recipients: [recipient] },
            auditEvents,
          }),
        ),
      );
      const transportedMessage = transported.at(0);
      if (transportedMessage === undefined) {
        panic("Expected one transport attempt before checking its outcome");
      }
      expect(result).toMatchObject({
        code: 409,
        response: { code: "invoice_link_withdrawn" },
      });
      if (outcome === "delivered") {
        expect(delivered).toContainEqual(transportedMessage);
      } else {
        expect(delivered).not.toContainEqual(transportedMessage);
      }
      expect(transported).toHaveLength(1);
      expect(revokedDuringTransport).toHaveLength(1);
      expect(await invoiceStatus(invoiceId)).toBe(status);
      const rows = await sendRows(invoiceId);
      expect(rows).toHaveLength(1);
      const row = rows.at(0);
      expect(row?.deliveryStatus).toBe("failed");
      expect(row?.failedRecipients).toEqual(
        outcome === "failed" ? [recipient] : [],
      );
      expect(row?.revokedAt).toEqual(revokedDuringTransport.at(0));
      expect(row?.revokedByUserId).toBe(ids.userA1);
      expect(
        auditEvents.filter(
          (event) =>
            event.resourceType === AUDIT_RESOURCE_TYPE.INVOICE &&
            event.changes?.["linkRevoked"]?.new === true,
        ),
      ).toMatchObject([{ metadata: { invoiceSendId: row?.id } }]);
      expect(
        auditEvents.filter(
          (event) =>
            event.resourceType === AUDIT_RESOURCE_TYPE.INVOICE &&
            event.changes?.["emailDelivery"] !== undefined,
        ),
      ).toMatchObject([
        {
          changes: { emailDelivery: { old: "pending", new: "failed" } },
          metadata: { invoiceSendId: row?.id },
        },
      ]);
      const token = transportedMessage.link.split("#").at(1);
      if (token === undefined) {
        panic("The transport did not receive an invoice link");
      }
      expect(row?.tokenHash).toBe(hashInvoiceLinkToken(token));
      const opened = await post(server, "view", { token });
      expect(opened.status).toBe(404);
      expect(await opened.json()).toMatchObject({
        code: "invoice_link_unavailable",
      });
      for (const file of ["pdf", "e_invoice"]) {
        expect((await post(server, "download", { token, file })).status).toBe(
          404,
        );
      }
    },
  );

  test("a member without time-billing enrolment cannot create an invoice link", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    const deliveredBefore = delivered.length;
    const auditEvents: AuditEvent[] = [];
    await testDb
      .delete(featureEnrolments)
      .where(
        and(
          eq(featureEnrolments.organizationId, ids.orgA),
          eq(featureEnrolments.userId, ids.userA1),
          eq(featureEnrolments.featureId, "time-billing"),
        ),
      );
    try {
      // The safe handler resolves the member's feature-access decision before
      // running its callback; no deployment-flag override is involved.
      expect(
        await send(invoiceId, ["not-enrolled@example.test"], { auditEvents }),
      ).toMatchObject({ code: 404 });
      expect(await sendRows(invoiceId)).toEqual([]);
      expect(delivered).toHaveLength(deliveredBefore);
      expect(auditEvents).toEqual([]);
      expect(await invoiceStatus(invoiceId)).toBe(INVOICE_STATUS.FINALIZED);
    } finally {
      await testDb
        .insert(featureEnrolments)
        .values({
          organizationId: ids.orgA,
          userId: ids.userA1,
          featureId: "time-billing",
        })
        .onConflictDoNothing();
    }
  });

  test("emails each recipient a link, replies to the seller, and marks it sent", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    const auditEvents: AuditEvent[] = [];
    const result = await send(
      invoiceId,
      ["client@example.test", "accounts@example.test"],
      {
        auditEvents,
      },
    );

    expect(result).toMatchObject({
      deliveryStatus: "delivered",
      failedRecipients: [],
      replyTo: "billing@firm.example.test",
      invoiceStatus: INVOICE_STATUS.SENT,
    });
    expect(await invoiceStatus(invoiceId)).toBe(INVOICE_STATUS.SENT);
    const emails = delivered.filter((message) =>
      ["client@example.test", "accounts@example.test"].includes(message.to),
    );
    expect(emails.map((message) => message.to).toSorted()).toEqual([
      "accounts@example.test",
      "client@example.test",
    ]);
    for (const email of emails) {
      expect(email.replyTo).toBe("billing@firm.example.test");
      expect(email.lang).toBe("cs");
      expect(email.firmName).toBe("Example Law Office");
      expect(email.message).toBe("For October.");
      expect(email.link).toMatch(/\/invoice-link#[a-f0-9]{64}$/u);
      const link = new URL(email.link);
      expect(link.pathname).toBe("/invoice-link");
      expect(link.search).toBe("");
      expect(link.hash).toMatch(/^#[a-f0-9]{64}$/u);
      expect(`${link.pathname}${link.search}`).not.toContain(
        link.hash.slice(1),
      );
    }
    const [row] = await sendRows(invoiceId);
    const token = tokenSentTo("client@example.test");
    // Only the hash is stored; the raw token never reaches the database.
    expect(row?.tokenHash).toBe(sha256Hex(token));
    expect(row?.tokenHash).not.toBe(token);
    expect(row?.recipients.toSorted()).toEqual([
      "accounts@example.test",
      "client@example.test",
    ]);
    expect(row?.sentByUserId).toBe(ids.userA1);
    expect(auditEvents.map((event) => event.changes)).toContainEqual({
      sentTo: {
        old: null,
        new: ["client@example.test", "accounts@example.test"],
      },
    });
    expect(auditEvents.map((event) => event.changes)).toContainEqual({
      status: { old: INVOICE_STATUS.FINALIZED, new: INVOICE_STATUS.SENT },
      action: { old: null, new: "send" },
    });
  });

  test("sending a zero-total invoice settles it and resending preserves its first sent time", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    await testDb
      .update(invoices)
      .set({ netAmount: cents(0), totalAmount: cents(0) })
      .where(eq(invoices.id, invoiceId));
    expect(await send(invoiceId, ["zero@example.test"])).toMatchObject({
      invoiceStatus: INVOICE_STATUS.PAID,
      deliveryStatus: "delivered",
    });
    const first = await testDb.query.invoices.findFirst({
      where: { id: { eq: invoiceId } },
    });
    expect(first?.status).toBe(INVOICE_STATUS.PAID);
    expect(first?.sentAt).toBeInstanceOf(Date);
    expect(await send(invoiceId, ["zero-again@example.test"])).toMatchObject({
      invoiceStatus: INVOICE_STATUS.PAID,
    });
    const again = await testDb.query.invoices.findFirst({
      where: { id: { eq: invoiceId } },
    });
    expect(again?.sentAt).toEqual(first?.sentAt);
    expect(await sendRows(invoiceId)).toHaveLength(2);
  });

  test("never sends a draft or a void invoice", async () => {
    for (const status of [INVOICE_STATUS.DRAFT, INVOICE_STATUS.VOID]) {
      const invoiceId = await seedInvoice({ status });
      const before = delivered.length;
      expect(await send(invoiceId, ["client@example.test"])).toMatchObject({
        code: 409,
        response: { code: "invoice_not_sendable" },
      });
      expect(delivered.length).toBe(before);
      expect(await sendRows(invoiceId)).toEqual([]);
    }
  });

  test("records refused recipients, and a send that reached nobody revokes its link", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    refused.add("bounce@example.test");
    refused.add("bounce-too@example.test");
    try {
      expect(
        await send(invoiceId, ["bounce@example.test", "partial@example.test"]),
      ).toMatchObject({
        deliveryStatus: "partial",
        failedRecipients: ["bounce@example.test"],
      });
      const failed = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
      expect(await send(failed, ["bounce-too@example.test"])).toMatchObject({
        code: 502,
      });
      const [row] = await sendRows(failed);
      expect(row?.deliveryStatus).toBe("failed");
      expect(row?.revokedAt).not.toBeNull();
      expect(await invoiceStatus(failed)).toBe(INVOICE_STATUS.FINALIZED);
    } finally {
      refused.clear();
    }
  });

  test("limits sends per invoice", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect(await send(invoiceId, ["repeat@example.test"])).toMatchObject({
        deliveryStatus: "delivered",
      });
    }
    const before = delivered.length;
    expect(await send(invoiceId, ["repeat@example.test"])).toMatchObject({
      code: 429,
      response: { code: "invoice_send_limit" },
    });
    expect(delivered.length).toBe(before);
    expect(await sendRows(invoiceId)).toHaveLength(5);
  });

  test("limits sends per organization, counting every invoice of it", async () => {
    const busy = await seedInvoice({
      tenant: "B",
      status: INVOICE_STATUS.SENT,
    });
    await testDb.insert(invoiceSends).values(
      Array.from({ length: 200 }, () => ({
        id: createSafeId<"invoiceSend">(),
        organizationId: ids.orgB,
        invoiceId: busy,
        sentByUserId: ids.userB1,
        recipients: ["earlier@example.test"],
        language: "cs" as const,
        replyTo: "b@example.test",
        tokenHash: sha256Hex(Bun.randomUUIDv7()),
        expiresAt: new Date(testClock.now() + 86_400_000),
        deliveryStatus: "pending" as const,
      })),
    );
    await testDb
      .update(invoiceSends)
      .set({ deliveryStatus: "delivered" })
      .where(eq(invoiceSends.invoiceId, busy));
    const next = await seedInvoice({
      tenant: "B",
      status: INVOICE_STATUS.FINALIZED,
    });
    expect(
      await send(next, ["client-b@example.test"], { tenant: "B" }),
    ).toMatchObject({
      code: 429,
      response: { code: "invoice_send_limit" },
    });
    expect(await sendRows(next)).toEqual([]);
    // The other suites send for this organization too.
    await testDb.delete(invoiceSends).where(eq(invoiceSends.invoiceId, busy));
  });

  test("refuses when this server cannot send email", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    const unconfigured = createSendInvoice({
      deliver: async () => {},
      isDeliveryConfigured: () => false,
    });
    expect(
      await unconfigured.handler(
        asTestRaw<Parameters<typeof unconfigured.handler>[0]>(
          memberContext({
            tenant: "A",
            invoiceId,
            route: "/v1/invoices/:workspaceId/:invoiceId/sends",
            body: { recipients: ["client@example.test"] },
          }),
        ),
      ),
    ).toMatchObject({ code: 503, response: { code: "email_unavailable" } });
    expect(await sendRows(invoiceId)).toEqual([]);
  });

  test("send history pages newest first beyond one hundred sends and keeps active links revocable", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    const baseTime = Date.UTC(2026, 9, 1);
    const entries = Array.from({ length: 101 }, (_, position) => {
      const id = createSafeId<"invoiceSend">();
      return {
        id,
        organizationId: ids.orgA,
        invoiceId,
        sentByUserId: ids.userA1,
        recipients: [`history-${position}@example.test`],
        language: "cs" as const,
        replyTo: "billing@firm.example.test",
        tokenHash: sha256Hex(id),
        // Adjacent rows share a timestamp, so page boundaries also exercise id ordering.
        createdAt: new Date(
          baseTime +
            (position >= 99 ? position : Math.floor(position / 2)) * 1000,
        ),
        expiresAt: new Date(
          position >= 99 ? testClock.now() + 86_400_000 : baseTime,
        ),
        deliveryStatus: "pending" as const,
      };
    });
    await testDb.insert(invoiceSends).values(entries);
    await testDb
      .update(invoiceSends)
      .set({ deliveryStatus: "delivered" })
      .where(eq(invoiceSends.invoiceId, invoiceId));
    const expected = entries.toSorted(
      (left, right) =>
        right.createdAt.getTime() - left.createdAt.getTime() ||
        compareCodeUnit(right.id, left.id),
    );
    const first = await listSendHistory(invoiceId, { limit: 20 });
    expect(first.limit).toBe(20);
    expect(first.items).toHaveLength(20);
    expect(first.items.slice(0, 2).map(({ linkStatus }) => linkStatus)).toEqual(
      ["active", "active"],
    );
    expect(first.nextCursor).not.toBeNull();
    const newest = first.items.at(0);
    if (newest === undefined) {
      panic("Expected the newest active invoice link on the first page");
    }
    expect(await revoke(invoiceId, newest.id)).toMatchObject({ id: newest.id });
    expect((await listSendHistory(invoiceId)).items.at(0)).toMatchObject({
      id: newest.id,
      linkStatus: "revoked",
    });
    const collectedIds = first.items.map(({ id }) => id);
    const cursors = new Set<string>();
    let cursor = first.nextCursor;
    while (cursor !== null) {
      expect(cursors.has(cursor)).toBe(false);
      cursors.add(cursor);
      const page = await listSendHistory(invoiceId, { limit: 20, cursor });
      expect(page.items.length).toBeLessThanOrEqual(20);
      collectedIds.push(...page.items.map(({ id }) => id));
      cursor = page.nextCursor;
    }
    expect(collectedIds).toEqual(expected.map(({ id }) => id));
    expect(new Set(collectedIds).size).toBe(101);
    expect(collectedIds.at(-1)).toBe(expected.at(-1)?.id);
  });

  test("an unverified member can list and revoke invoice links but cannot send", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    const sent = await send(invoiceId, ["unverified-reader@example.test"]);
    if (!("id" in sent)) {
      panic("Expected a live link before the member becomes unverified");
    }
    const token = tokenSentTo("unverified-reader@example.test");
    await testDb
      .update(authUser)
      .set({ emailVerified: false })
      .where(eq(authUser.id, ids.userA1));
    try {
      const listed = await listInvoiceSends.handler(
        asTestRaw<Parameters<typeof listInvoiceSends.handler>[0]>(
          memberContext({
            tenant: "A",
            invoiceId,
            route: "/v1/invoices/:workspaceId/:invoiceId/sends",
          }),
        ),
      );
      expect(listed).toMatchObject({ items: [{ id: sent.id }], replyTo: null });
      expect(await revoke(invoiceId, sent.id)).toMatchObject({ id: sent.id });
      expect((await post(server, "view", { token })).status).toBe(404);
      const transportedBefore = delivered.length;
      expect(
        await send(invoiceId, ["unverified-refused@example.test"]),
      ).toMatchObject({ code: 404 });
      expect(delivered).toHaveLength(transportedBefore);
      expect(await sendRows(invoiceId)).toHaveLength(1);
    } finally {
      await testDb
        .update(authUser)
        .set({ emailVerified: true })
        .where(eq(authUser.id, ids.userA1));
    }
  });

  test("lists the sends with the client's addresses to start from", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    await send(invoiceId, ["listed@example.test"]);
    const listed = await listInvoiceSends.handler(
      asTestRaw<Parameters<typeof listInvoiceSends.handler>[0]>(
        memberContext({
          tenant: "A",
          invoiceId,
          route: "/v1/invoices/:workspaceId/:invoiceId/sends",
        }),
      ),
    );
    expect(listed).toMatchObject({
      replyTo: "billing@firm.example.test",
      items: [
        {
          recipients: ["listed@example.test"],
          linkStatus: "active",
          deliveryStatus: "delivered",
          firstViewedAt: null,
          sentBy: { id: ids.userA1 },
        },
      ],
    });
  });
});

describe("invoice send row security", () => {
  test("the app role cannot insert or update an organization A send to reference an organization B invoice", async () => {
    const ownInvoice = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    const foreignInvoice = await seedInvoice({
      tenant: "B",
      status: INVOICE_STATUS.FINALIZED,
    });
    await send(ownInvoice, ["tenant-fence@example.test"]);
    const [existing] = await sendRows(ownInvoice);
    expect(existing).toBeDefined();
    if (existing === undefined) {
      panic("Expected the recorded invoice send");
    }
    const own = createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1);
    const inserted = await own(
      async (tx) =>
        await tx.insert(invoiceSends).values({
          id: createSafeId<"invoiceSend">(),
          organizationId: ids.orgA,
          invoiceId: foreignInvoice,
          recipients: ["foreign@example.test"],
          language: "cs",
          replyTo: "billing@firm.example.test",
          tokenHash: sha256Hex(createSafeId<"invoiceSend">()),
          expiresAt: existing.expiresAt,
        }),
    );
    expect(inserted.isErr()).toBe(true);
    const updated = await own(
      async (tx) =>
        await tx
          .update(invoiceSends)
          .set({ invoiceId: foreignInvoice })
          .where(eq(invoiceSends.id, existing.id)),
    );
    expect(updated.isErr()).toBe(true);
    expect(await sendRows(foreignInvoice)).toEqual([]);
    expect(await sendRows(ownInvoice)).toHaveLength(1);
  });

  test("a send is visible only with its invoice, and the app role cannot delete one", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    await send(invoiceId, ["rls@example.test"]);
    const readAs = async (
      workspaceId: SafeId<"workspace">,
      userId: SafeId<"user">,
    ) =>
      await createScopedDb(
        testDb,
        [workspaceId],
        ids.orgA,
        userId,
      )(
        async (tx) =>
          await tx
            .select({ id: invoiceSends.id })
            .from(invoiceSends)
            .where(eq(invoiceSends.invoiceId, invoiceId)),
      );
    expect(await readAs(ids.wsA1, ids.userA1)).toHaveLength(1);
    // Another matter's member reaches neither the invoice nor its sends.
    expect(await readAs(ids.wsA2, ids.userA2)).toEqual([]);
    // The app role holds no DELETE on sends: the statement is refused and
    // its transaction rolls back.
    const deleted = await Result.tryPromise(
      async () =>
        await createScopedDb(
          testDb,
          [ids.wsA1],
          ids.orgA,
          ids.userA1,
        )(
          async (tx) =>
            await tx
              .delete(invoiceSends)
              .where(eq(invoiceSends.invoiceId, invoiceId))
              .returning({ id: invoiceSends.id }),
        ),
    );
    expect(deleted.isErr()).toBe(true);
    if (deleted.isErr()) {
      expect(getPgErrorCode(deleted.error)).toBe("42501");
    }
    expect(await sendRows(invoiceId)).toHaveLength(1);
  });
});

describe("opening an invoice link", () => {
  test("replacing the document projection refuses changed privileges and rolls back", async () => {
    const { token } = await sentInvoice("access-check@example.test");
    const replacement = await Result.tryPromise(
      async () =>
        await testDb.transaction(async (tx) => {
          await tx.execute(
            sql`REVOKE EXECUTE ON FUNCTION public.invoice_link_invoice(text) FROM stella`,
          );
          await replacePgliteInvoiceLinkDocument(tx);
          return tx.rollback();
        }),
    );
    expect(replacement.isErr()).toBe(true);
    if (replacement.isErr()) {
      expect(getPgErrorCode(replacement.error)).toBe("P0001");
    }
    expect((await post(server, "view", { token })).status).toBe(200);
  });

  test("public token scopes have no matter authority while authenticated matter reads remain available", async () => {
    const { token } = await sentInvoice("narrow-public-scope@example.test");
    const base = tokenDb();
    const authenticated = await base.scoped({
      organizationId: ids.orgA,
      userId: ids.userA1,
      workspaceIds: [ids.wsA1],
    })(
      async (tx) =>
        await tx
          .select({ id: workspaces.id })
          .from(workspaces)
          .where(eq(workspaces.id, ids.wsA1)),
    );
    expect(authenticated).toEqual([{ id: ids.wsA1 }]);
    let checkedScopes = 0;
    const database = {
      tenantless: base.tenantless,
      scoped: (scope) => {
        expect(scope.userId).toBeNull();
        expect(scope.workspaceIds).toEqual([]);
        return async (read) =>
          await base.scoped(scope)(async (tx) => {
            expect(
              await tx
                .select({ id: workspaces.id })
                .from(workspaces)
                .where(eq(workspaces.id, ids.wsA1)),
            ).toEqual([]);
            checkedScopes += 1;
            return await read(tx);
          });
      },
    } satisfies TokenScopedDatabase;
    await using target = serveForTest(
      createHttpApp({
        routes: linkRoutes({ database, budget: budgetOf(1000) }),
        middleware: [errorBoundary],
      }),
    );
    expect((await post(target, "view", { token })).status).toBe(200);
    for (const file of ["pdf", "e_invoice"]) {
      expect((await post(target, "download", { token, file })).status).toBe(
        200,
      );
    }
    expect(checkedScopes).toBeGreaterThan(0);
  });

  test("view and both downloads share one token budget while another link remains available", async () => {
    const own = await sentInvoice("shared-token-budget@example.test");
    const other = await sentInvoice("independent-token-budget@example.test");
    await using target = serveForTest(
      createHttpApp({
        routes: linkRoutes({ budget: budgetOf(1000) }),
        middleware: [errorBoundary],
      }),
    );
    const operations = ["view", "pdf", "e_invoice"] as const;
    for (let attempt = 0; attempt < INVOICE_LINK_TOKEN_BUDGET.max; attempt++) {
      const operation = operations[attempt % operations.length];
      const response =
        operation === "view"
          ? await post(target, "view", { token: own.token })
          : await post(target, "download", {
              token: own.token,
              file: operation,
            });
      expect(response.status).toBe(200);
    }
    for (const operation of operations) {
      const response =
        operation === "view"
          ? await post(target, "view", { token: own.token })
          : await post(target, "download", {
              token: own.token,
              file: operation,
            });
      expect(response.status).toBe(429);
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    }
    expect((await post(target, "view", { token: other.token })).status).toBe(
      200,
    );
  });

  test("repeated unknown-token lookups cool down before another database lookup", async () => {
    const database = tokenDb();
    let lookups = 0;
    const measuredDatabase = {
      scoped: database.scoped,
      tenantless: async (read) => {
        lookups += 1;
        return await database.tenantless(read);
      },
    } satisfies TokenScopedDatabase;
    await using target = serveForTest(
      createHttpApp({
        routes: linkRoutes({
          budget: budgetOf(1000),
          database: measuredDatabase,
        }),
        middleware: [errorBoundary],
      }),
    );
    const token = createInvoiceLinkToken();
    for (let attempt = 0; attempt < INVOICE_LINK_TOKEN_BUDGET.max; attempt++) {
      expect((await post(target, "view", { token })).status).toBe(404);
    }
    expect(lookups).toBe(INVOICE_LINK_TOKEN_BUDGET.max);
    for (const file of ["pdf", "e_invoice"]) {
      expect((await post(target, "download", { token, file })).status).toBe(
        429,
      );
    }
    expect(lookups).toBe(INVOICE_LINK_TOKEN_BUDGET.max);
    expect(
      (await post(target, "view", { token: createInvoiceLinkToken() })).status,
    ).toBe(404);
    expect(lookups).toBe(INVOICE_LINK_TOKEN_BUDGET.max + 1);
  });

  test("send, view, downloads and refused lookups keep plaintext tokens out of telemetry and audits", async () => {
    const logs = installRecordingLogger();
    const analytics = installRecordingAnalytics();
    try {
      const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
      const auditEvents: AuditEvent[] = [];
      expect(
        await send(invoiceId, ["token-secrecy@example.test"], { auditEvents }),
      ).toMatchObject({ deliveryStatus: "delivered" });
      const token = tokenSentTo("token-secrecy@example.test");
      expect((await post(server, "view", { token })).status).toBe(200);
      for (const file of ["pdf", "e_invoice"]) {
        expect((await post(server, "download", { token, file })).status).toBe(
          200,
        );
      }
      const [sendRow] = await sendRows(invoiceId);
      if (sendRow === undefined) {
        panic("Expected send history for token secrecy coverage");
      }
      expect(await revoke(invoiceId, sendRow.id)).toMatchObject({
        revokedAt: expect.any(String),
      });
      expect((await post(server, "view", { token })).status).toBe(404);
      expect(
        (await post(server, "download", { token, file: "pdf" })).status,
      ).toBe(404);
      const recordedAudits = await testDb
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.resourceId, invoiceId));
      expect(recordedAudits.map(({ action }) => action).toSorted()).toEqual([
        "access",
        "download",
        "download",
      ]);
      expect(auditEvents.length).toBeGreaterThan(0);
      for (const recorded of [
        logs.records,
        analytics.events,
        analytics.groupIdentifies,
        auditEvents,
        recordedAudits,
        await sendRows(invoiceId),
      ]) {
        expect(JSON.stringify(recorded)).not.toContain(token);
      }
    } finally {
      analytics.restore();
      logs.restore();
    }
  });

  test("public summaries and every download disable caching and referrers, including refused lookups", async () => {
    const { token } = await sentInvoice("response-headers@example.test");
    for (const candidate of [token, "0".repeat(64)]) {
      const expectedStatus = candidate === token ? 200 : 404;
      const responses = [
        await post(server, "view", { token: candidate }),
        await post(server, "download", { token: candidate, file: "pdf" }),
        await post(server, "download", {
          token: candidate,
          file: "e_invoice",
        }),
      ];
      for (const response of responses) {
        expect(response.status).toBe(expectedStatus);
        expect(response.headers.get("cache-control")).toContain("no-store");
        expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      }
    }
  });

  const sentInvoice = async (to: string, lineCount = 1) => {
    const invoiceId = await seedInvoice({
      status: INVOICE_STATUS.FINALIZED,
      lineCount,
    });
    await send(invoiceId, [to]);
    return { invoiceId, token: tokenSentTo(to) };
  };

  test("shows the invoice, stamps the first view, and audits every open", async () => {
    const { invoiceId, token } = await sentInvoice("view@example.test");
    const response = await post(server, "view", { token });
    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    expect(body).toMatchObject({
      language: "cs",
      seller: "Example Law Office",
      buyer: { label: INVOICE_PDF_LABELS.cs.buyer, value: buyerLegalName },
      settlement: { kind: "open" },
      files: {
        pdf: { fileName: expect.stringContaining("LINK-") },
        eInvoice: { format: "isdoc" },
      },
    });
    const [row] = await sendRows(invoiceId);
    const firstViewedAt = row?.firstViewedAt;
    expect(firstViewedAt).toBeInstanceOf(Date);

    expect((await post(server, "view", { token })).status).toBe(200);
    const [again] = await sendRows(invoiceId);
    expect(again?.firstViewedAt).toEqual(firstViewedAt ?? null);
    const opens = await testDb
      .select({ action: auditLogs.action })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.resourceId, invoiceId),
          eq(auditLogs.action, "access"),
        ),
      );
    expect(opens).toHaveLength(2);
  });

  test("streams the PDF and the e-invoice, each recorded as a download", async () => {
    const { invoiceId, token } = await sentInvoice("files@example.test");
    const pdf = await post(server, "download", { token, file: "pdf" });
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    expect(pdf.headers.get("content-disposition")).toContain("attachment");
    expect(new Uint8Array(await pdf.arrayBuffer())).toEqual(PDF_BYTES);

    const eInvoice = await post(server, "download", {
      token,
      file: "e_invoice",
    });
    expect(eInvoice.status).toBe(200);
    const downloaded = await readEInvoiceFile(
      new Uint8Array(await eInvoice.arrayBuffer()),
    );
    expect(downloaded.unwrap()?.preview).toMatchObject({
      syntax: "isdoc",
      version: "6.0.2",
      invoices: [
        {
          number: numberOf(invoiceId),
          currency: "CZK",
          seller: { name: sellerLegalName },
          buyer: { name: buyerLegalName },
          lines: [{ description: "Contract review", netAmount: "1000.00" }],
          totals: {
            netAmount: "1000.00",
            taxAmount: "0.00",
            grossAmount: "1000.00",
            alreadyClaimedGross: "0.00",
            grossDifference: "1000.00",
            prepaidAmount: "0.00",
            payableAmount: "1000.00",
          },
        },
      ],
    });

    const downloads = await testDb
      .select({ action: auditLogs.action })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.resourceId, invoiceId),
          eq(auditLogs.action, "download"),
        ),
      );
    expect(downloads).toHaveLength(2);
  });

  test.each([
    ["view", "revoked"],
    ["view", "expired"],
    ["pdf", "revoked"],
    ["pdf", "expired"],
    ["e_invoice", "revoked"],
    ["e_invoice", "expired"],
    ["view", "undeployed"],
    ["pdf", "undeployed"],
    ["e_invoice", "undeployed"],
    ["view", "ungranted"],
    ["pdf", "ungranted"],
    ["e_invoice", "ungranted"],
  ] as const)(
    "%s refuses delivery and access audit when the link becomes %s after its work",
    async (responseKind, invalidation) => {
      const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
      // A link about to expire is measured from the database's current time.
      await syncTestClockToDatabase();
      const expiresAt = new Date(
        testClock.now() + (invalidation === "expired" ? 2000 : 86_400_000),
      );
      const { token } = await createStandaloneLink(invoiceId, { expiresAt });
      let completedWork = false;
      const invalidate = async () => {
        if (invalidation === "undeployed") {
          testState.setConfig("FEATURE_INVOICE_LINKS", false);
        } else if (invalidation === "ungranted") {
          testState.setConfig("API_FEATURE_ACCESS_GRANTS", {});
        } else if (invalidation === "revoked") {
          await testDb
            .update(invoiceSends)
            .set({ revokedAt: new Date(testClock.now()) })
            .where(eq(invoiceSends.invoiceId, invoiceId));
        } else {
          await waitForExternalState({
            description:
              "the invoice link passes its stored expiry while its response is prepared",
            read: async () => {
              const [clock] = await testDb
                .select({
                  expired:
                    sql`pg_catalog.clock_timestamp() >= ${expiresAt.toISOString()}::timestamptz`.mapWith(
                      Boolean,
                    ),
                })
                .from(sql`(VALUES (1)) AS clock(value)`);
              return clock?.expired === true;
            },
          });
        }
        completedWork = true;
      };
      const target = serveForTest(
        createHttpApp({
          routes: linkRoutes({
            budget: budgetOf(1000),
            renderInvoice: async () => {
              await invalidate();
              return Result.ok({
                status: "rendered" as const,
                pdf: PDF_BYTES,
                compileMs: 1,
                peakRssBytes: 1,
              });
            },
            buildEInvoice: async (linked) => {
              const built = await buildLinkedEInvoice(linked);
              if (built.isErr() || built.value === null) {
                return panic(
                  "Expected a built e-invoice before invalidating its link",
                );
              }
              await invalidate();
              return built;
            },
          }),
          middleware: [errorBoundary],
        }),
      );
      try {
        const response =
          responseKind === "view"
            ? await post(target, "view", { token })
            : await post(target, "download", { token, file: responseKind });
        expect(completedWork).toBe(true);
        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({
          code: "invoice_link_unavailable",
        });
        const [sendRow] = await sendRows(invoiceId);
        expect(sendRow?.firstViewedAt).toBeNull();
        const accesses = await testDb
          .select({ action: auditLogs.action })
          .from(auditLogs)
          .where(
            and(
              eq(auditLogs.resourceId, invoiceId),
              eq(
                auditLogs.action,
                responseKind === "view" ? "access" : "download",
              ),
            ),
          );
        expect(accesses).toEqual([]);
      } finally {
        await target.stop();
      }
    },
  );

  test("a wrong or malformed token opens nothing", async () => {
    await sentInvoice("wrong@example.test");
    for (const token of ["0".repeat(64), "not-a-token", "A".repeat(64), 42]) {
      const response = await post(server, "view", { token });
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({
        code: "invoice_link_unavailable",
      });
      expect(
        (await post(server, "download", { token, file: "pdf" })).status,
      ).toBe(404);
      expect(
        (await post(server, "download", { token, file: "e_invoice" })).status,
      ).toBe(404);
    }
  });

  test("an expired link opens nothing", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
    const { token } = await createStandaloneLink(invoiceId, {
      expiresAt: new Date(testClock.now() - 1000),
    });
    expect((await post(server, "view", { token })).status).toBe(404);
    expect(
      (await post(server, "download", { token, file: "pdf" })).status,
    ).toBe(404);
    expect(
      (await post(server, "download", { token, file: "e_invoice" })).status,
    ).toBe(404);
  });

  test("a revoked link opens nothing, and revoking keeps the first revocation", async () => {
    const { invoiceId, token } = await sentInvoice("revoked@example.test");
    expect((await post(server, "view", { token })).status).toBe(200);
    for (const file of ["pdf", "e_invoice"]) {
      const response = await post(server, "download", { token, file });
      expect(response.status).toBe(200);
      expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0);
    }
    const [row] = await sendRows(invoiceId);
    const sendId = row?.id ?? "";
    const first = await revoke(invoiceId, sendId);
    expect(first).toMatchObject({ id: sendId });
    // Revocation selects only live sends: a repeated revocation writes no row.
    const rowVersion = async () =>
      await testDb
        .select({ version: sql<string>`xmin::text` })
        .from(invoiceSends)
        .where(eq(invoiceSends.invoiceId, invoiceId));
    const revokedVersion = await rowVersion();
    expect(await revoke(invoiceId, sendId)).toEqual(first);
    expect(await rowVersion()).toEqual(revokedVersion);
    expect((await post(server, "view", { token })).status).toBe(404);
    expect(
      (await post(server, "download", { token, file: "pdf" })).status,
    ).toBe(404);
    expect(
      (await post(server, "download", { token, file: "e_invoice" })).status,
    ).toBe(404);
  });

  test("the invoice link transition matrix exercises the entire canonical graph", () => {
    expect(
      invoiceGraphEdges.map(({ from, to }) => `${from[0]}:${to}`).toSorted(),
    ).toEqual(
      Object.entries(DATABASE_TRANSITIONS.invoices.edges)
        .flatMap(([from, targets]) => targets.map((to) => `${from}:${to}`))
        .toSorted(),
    );
  });

  test.each(invoiceGraphEdges)(
    "the canonical invoice engine applies link authority for %j",
    async (edge) => {
      const invoiceId = await seedInvoice({ status: edge.from[0] });
      await createStandaloneLink(invoiceId);
      await createStandaloneLink(invoiceId, {
        deliveryStatus: "pending",
      });
      const now = new Date(testClock.now());
      const recordAuditEvent = invoiceTransitionRecorder();
      const moved = await tokenDb().scoped({
        organizationId: ids.orgA,
        userId: ids.userA1,
        workspaceIds: [ids.wsA1],
      })(
        async (tx) =>
          await transitionStatus({
            tx,
            spec: DATABASE_TRANSITIONS.invoices,
            id: invoiceId,
            options: edge,
            effectContext: {
              organizationId: ids.orgA,
              actorUserId: ids.userA1,
              now,
              recordAuditEvent,
            },
            recordTransitionAuditEvent: async (auditTx, row) =>
              await recordAuditEvent(auditTx, {
                action: AUDIT_ACTION.UPDATE,
                resourceType: AUDIT_RESOURCE_TYPE.INVOICE,
                resourceId: row.id,
                changes: { status: { old: edge.from[0], new: row.status } },
              }),
          }),
      );
      expect(moved.type).toBe("transitioned");
      const shouldRevoke =
        edge.from[0] !== INVOICE_STATUS.DRAFT &&
        (edge.to === INVOICE_STATUS.DRAFT || edge.to === INVOICE_STATUS.VOID);
      const rows = await sendRows(invoiceId);
      for (const row of rows) {
        expect(row.revokedAt).toEqual(shouldRevoke ? now : null);
        expect(row.revokedByUserId).toEqual(shouldRevoke ? ids.userA1 : null);
      }
      const audits = await testDb
        .select({ metadata: auditLogs.metadata })
        .from(auditLogs)
        .where(eq(auditLogs.resourceId, invoiceId));
      expect(
        audits.filter(
          ({ metadata }) => metadata?.["invoiceSendId"] !== undefined,
        ),
      ).toHaveLength(shouldRevoke ? 2 : 0);
    },
  );

  test("a mixed-source invoice batch revokes only rows that actually leave issued states", async () => {
    const draftId = await seedInvoice({ status: INVOICE_STATUS.DRAFT });
    const finalizedId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    await createStandaloneLink(draftId);
    await createStandaloneLink(finalizedId);
    const now = new Date(testClock.now());
    const recordAuditEvent = invoiceTransitionRecorder();
    const moved = await tokenDb().scoped({
      organizationId: ids.orgA,
      userId: ids.userA1,
      workspaceIds: [ids.wsA1],
    })(
      async (tx) =>
        await transitionBatch({
          tx,
          spec: DATABASE_TRANSITIONS.invoices,
          ids: [draftId, finalizedId],
          options: {
            from: [INVOICE_STATUS.DRAFT, INVOICE_STATUS.FINALIZED],
            to: INVOICE_STATUS.DRAFT,
          },
          effectContext: {
            organizationId: ids.orgA,
            actorUserId: ids.userA1,
            now,
            recordAuditEvent,
          },
          recordTransitionAuditEvent: async (auditTx, rows) =>
            await recordAuditEvent(
              auditTx,
              rows.map((row) => ({
                action: AUDIT_ACTION.UPDATE,
                resourceType: AUDIT_RESOURCE_TYPE.INVOICE,
                resourceId: row.id,
                changes: {
                  status: {
                    old:
                      row.id === draftId
                        ? INVOICE_STATUS.DRAFT
                        : INVOICE_STATUS.FINALIZED,
                    new: row.status,
                  },
                },
              })),
            ),
        }),
    );
    expect(moved).toHaveLength(2);
    expect((await sendRows(draftId)).at(0)?.revokedAt).toBeNull();
    expect((await sendRows(finalizedId)).at(0)?.revokedAt).toEqual(now);
  });

  test("reverting a finalized invoice permanently revokes its historical and pending links before edits and re-finalizing", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    // A historical delivered link may predate the current send owner, which
    // moves a newly delivered finalized invoice to sent.
    const original = await createStandaloneLink(invoiceId);
    const pending = await createStandaloneLink(invoiceId, {
      deliveryStatus: "pending",
    });
    expect((await post(server, "view", { token: original.token })).status).toBe(
      200,
    );

    const revocationAudits: AuditEvent[] = [];
    expect(
      await transitionLinkedInvoice(invoiceId, {
        action: "revert_to_draft",
        auditEvents: revocationAudits,
      }),
    ).toEqual({ id: invoiceId });
    const revoked = await sendRows(invoiceId);
    expect(revoked).toHaveLength(2);
    for (const row of revoked) {
      expect(row.revokedAt).toBeInstanceOf(Date);
      expect(row.revokedByUserId).toBe(ids.userA1);
    }
    expect(
      revocationAudits
        .filter(
          (event) =>
            event.resourceType === AUDIT_RESOURCE_TYPE.INVOICE &&
            event.changes?.["linkRevoked"]?.new === true,
        )
        .map((event) =>
          v.parse(
            resourceIdSchema("invoiceSend"),
            event.metadata?.["invoiceSendId"],
          ),
        )
        .toSorted(compareCodeUnit),
    ).toEqual(revoked.map(({ id }) => id).toSorted(compareCodeUnit));
    expect(
      await updateInvoice.handler(
        asTestRaw<Parameters<typeof updateInvoice.handler>[0]>(
          memberContext({
            tenant: "A",
            invoiceId,
            route: "/v1/invoices/:workspaceId/:invoiceId",
            body: {
              reference: "EDITED-REF",
              notes: "Reissued payment details",
            },
          }),
        ),
      ),
    ).toEqual({ id: invoiceId });
    expect(
      await transitionLinkedInvoice(invoiceId, { action: "finalize" }),
    ).toEqual({ id: invoiceId });

    expect((await post(server, "view", { token: original.token })).status).toBe(
      404,
    );
    expect(
      (await post(server, "download", { token: original.token, file: "pdf" }))
        .status,
    ).toBe(404);
    expect(
      (
        await post(server, "download", {
          token: original.token,
          file: "e_invoice",
        })
      ).status,
    ).toBe(404);
    expect((await post(server, "view", { token: pending.token })).status).toBe(
      404,
    );
    expect(await send(invoiceId, ["reissued@example.test"])).toMatchObject({
      deliveryStatus: "delivered",
    });
    const opened = await post(server, "view", {
      token: tokenSentTo("reissued@example.test"),
    });
    expect(opened.status).toBe(200);
    expect(JSON.stringify(await opened.json())).toContain("EDITED-REF");
  });

  test("reverting with an advanced application clock permanently revokes live and expired links", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    const [clock] = await testDb
      .select({
        now: sql`pg_catalog.clock_timestamp()`.mapWith(invoiceSends.expiresAt),
      })
      .from(sql`(VALUES (1)) AS clock(value)`);
    if (clock === undefined) {
      panic("Expected the database clock for invoice link expiry");
    }
    const expiresAt = new Date(clock.now.getTime() + 86_400_000);
    const applicationNow = new Date(expiresAt.getTime() + 86_400_000);
    const live = await createStandaloneLink(invoiceId, { expiresAt });
    await createStandaloneLink(invoiceId, {
      expiresAt: new Date(clock.now.getTime() - 1000),
    });
    expect(expiresAt.getTime()).toBeLessThan(applicationNow.getTime());
    expect((await post(server, "view", { token: live.token })).status).toBe(
      200,
    );

    const recordAuditEvent = invoiceTransitionRecorder();
    const moved = await tokenDb().scoped({
      organizationId: ids.orgA,
      userId: ids.userA1,
      workspaceIds: [ids.wsA1],
    })(
      async (tx) =>
        await transitionStatus({
          tx,
          spec: DATABASE_TRANSITIONS.invoices,
          id: invoiceId,
          options: {
            from: [INVOICE_STATUS.FINALIZED],
            to: INVOICE_STATUS.DRAFT,
          },
          effectContext: {
            organizationId: ids.orgA,
            actorUserId: ids.userA1,
            now: applicationNow,
            recordAuditEvent,
          },
          recordTransitionAuditEvent: async (auditTx, row) =>
            await recordAuditEvent(auditTx, {
              action: AUDIT_ACTION.UPDATE,
              resourceType: AUDIT_RESOURCE_TYPE.INVOICE,
              resourceId: row.id,
              changes: {
                status: { old: INVOICE_STATUS.FINALIZED, new: row.status },
              },
            }),
        }),
    );
    expect(moved.type).toBe("transitioned");
    expect(
      await updateInvoice.handler(
        asTestRaw<Parameters<typeof updateInvoice.handler>[0]>(
          memberContext({
            tenant: "A",
            invoiceId,
            route: "/v1/invoices/:workspaceId/:invoiceId",
            body: { reference: "CLOCK-SKEW-REISSUED" },
          }),
        ),
      ),
    ).toEqual({ id: invoiceId });
    expect(
      await transitionLinkedInvoice(invoiceId, { action: "finalize" }),
    ).toEqual({ id: invoiceId });
    expect((await post(server, "view", { token: live.token })).status).toBe(
      404,
    );
    const revoked = await sendRows(invoiceId);
    expect(revoked).toHaveLength(2);
    for (const row of revoked) {
      expect(row.revokedAt).toEqual(applicationNow);
      expect(row.revokedByUserId).toBe(ids.userA1);
    }
  });

  test("the real sent-to-void transition revokes every send and preserves other invoices' links", async () => {
    const closed = await sentInvoice("void-transition@example.test");
    expect(
      await send(closed.invoiceId, ["void-transition-again@example.test"]),
    ).toMatchObject({ deliveryStatus: "delivered" });
    const sibling = await sentInvoice("void-sibling@example.test");
    const revocationAudits: AuditEvent[] = [];
    expect(
      await transitionLinkedInvoice(closed.invoiceId, {
        action: "void",
        auditEvents: revocationAudits,
      }),
    ).toEqual({ id: closed.invoiceId });
    const revoked = await sendRows(closed.invoiceId);
    expect(revoked).toHaveLength(2);
    for (const row of revoked) {
      expect(row.revokedAt).toBeInstanceOf(Date);
    }
    expect(
      revocationAudits.filter(
        (event) =>
          event.resourceType === AUDIT_RESOURCE_TYPE.INVOICE &&
          event.changes?.["linkRevoked"]?.new === true,
      ),
    ).toHaveLength(2);
    expect((await post(server, "view", { token: closed.token })).status).toBe(
      404,
    );
    expect(
      (
        await post(server, "view", {
          token: tokenSentTo("void-transition-again@example.test"),
        })
      ).status,
    ).toBe(404);
    expect((await post(server, "view", { token: sibling.token })).status).toBe(
      200,
    );
  });

  test("a voided invoice closes the link", async () => {
    const voided = await sentInvoice("voided@example.test");
    await testDb
      .update(invoices)
      .set({ status: INVOICE_STATUS.VOID })
      .where(eq(invoices.id, voided.invoiceId));
    expect((await post(server, "view", { token: voided.token })).status).toBe(
      404,
    );
    expect(
      (await post(server, "download", { token: voided.token, file: "pdf" }))
        .status,
    ).toBe(404);
    expect(
      (
        await post(server, "download", {
          token: voided.token,
          file: "e_invoice",
        })
      ).status,
    ).toBe(404);
  });

  test("a live link keeps opening and downloading after its sender leaves and deletes their account", async () => {
    const senderId = mintAuthProviderId<"user">();
    const memberId = mintAuthProviderIdValue();
    await testDb.insert(authUser).values({
      id: senderId,
      name: "Invoice sender",
      email: `${senderId}@example.test`,
      emailVerified: true,
    });
    await testDb.insert(member).values({
      id: memberId,
      organizationId: ids.orgA,
      userId: senderId,
      role: "owner",
      createdAt: new Date(testClock.now()),
    });
    await testDb.insert(featureEnrolments).values({
      organizationId: ids.orgA,
      userId: senderId,
      featureId: "time-billing",
    });
    try {
      const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
      const result = await send(invoiceId, ["departed@example.test"], {
        senderId,
      });
      expect(result).toMatchObject({
        deliveryStatus: "delivered",
        invoiceStatus: INVOICE_STATUS.SENT,
      });
      const token = tokenSentTo("departed@example.test");
      expect((await sendRows(invoiceId)).at(0)?.sentByUserId).toBe(senderId);
      await testDb.delete(member).where(eq(member.id, memberId));
      expect(
        await testDb
          .select({ id: member.id })
          .from(member)
          .where(eq(member.userId, senderId)),
      ).toEqual([]);
      for (const state of ["removed", "deleted"]) {
        if (state === "deleted") {
          await testDb.delete(authUser).where(eq(authUser.id, senderId));
          expect((await sendRows(invoiceId)).at(0)?.sentByUserId).toBeNull();
        }
        const opened = await post(server, "view", { token });
        expect(opened.status).toBe(200);
        expect(await opened.json()).toMatchObject({
          buyer: { value: buyerLegalName },
        });
        for (const file of ["pdf", "e_invoice"]) {
          const downloaded = await post(server, "download", { token, file });
          expect(downloaded.status).toBe(200);
          expect((await downloaded.arrayBuffer()).byteLength).toBeGreaterThan(
            0,
          );
        }
      }
      expect((await sendRows(invoiceId)).at(0)?.firstViewedAt).toBeInstanceOf(
        Date,
      );
    } finally {
      await testDb.delete(authUser).where(eq(authUser.id, senderId));
    }
  });

  test("a link reaches only its own invoice, never another invoice or tenant", async () => {
    const own = await sentInvoice("tenant-a@example.test");
    const sibling = await sentInvoice("same-tenant@example.test");
    const other = await seedInvoice({
      tenant: "B",
      status: INVOICE_STATUS.FINALIZED,
    });
    await send(other, ["tenant-b@example.test"], { tenant: "B" });
    const otherToken = tokenSentTo("tenant-b@example.test");

    const ownView: unknown = await (
      await post(server, "view", { token: own.token })
    ).json();
    const otherView: unknown = await (
      await post(server, "view", { token: otherToken })
    ).json();
    expect(JSON.stringify(ownView)).toContain(numberOf(own.invoiceId));
    expect(JSON.stringify(ownView)).not.toContain(numberOf(other));
    expect(JSON.stringify(ownView)).not.toContain(numberOf(sibling.invoiceId));
    const projected = await tokenDb().tenantless(
      async (tx) =>
        await tx
          .select(INVOICE_LINK_DOCUMENT_PROJECTION)
          .from(
            sql`public.invoice_link_invoice(${sha256Hex(own.token)}) AS invoices`,
          ),
    );
    expect(
      projected.map(parseInvoiceLinkInvoiceRow).map(({ id }) => id),
    ).toEqual([own.invoiceId]);
    expect(JSON.stringify(otherView)).toContain(numberOf(other));
    expect(JSON.stringify(otherView)).not.toContain("Example Law Office");

    // Another organization cannot revoke this organization's link.
    const [ownRow] = await sendRows(own.invoiceId);
    expect(await revoke(own.invoiceId, ownRow?.id ?? "", "B")).toMatchObject({
      code: 404,
    });
    const [still] = await sendRows(own.invoiceId);
    expect(still?.revokedAt).toBeNull();
  });

  test.each(DISABLED_INVOICE_LINK_CASES)(
    "disabled invoice links refuse public access before admission or lookup in $mode mode with $lineCount invoice lines",
    async ({ mode, lineCount }) => {
      const restoreMode = setRuntimeModeForTesting({ mode });
      try {
        const { invoiceId, token } = await sentInvoice(
          `disabled-${mode}-${lineCount}@example.test`,
          lineCount,
        );
        expect(
          await testDb
            .select({ id: invoiceLines.id })
            .from(invoiceLines)
            .where(eq(invoiceLines.invoiceId, invoiceId)),
        ).toHaveLength(lineCount);
        const missing = await post(server, "view", {
          token: createInvoiceLinkToken(),
        });
        expect(missing.status).toBe(404);
        const unavailable = await missing.json();
        const database = tokenDb();
        let lookups = 0;
        let scopes = 0;
        let admissions = 0;
        let availabilityChecks = 0;
        const measuredDatabase = {
          scoped: (scope) => {
            scopes += 1;
            return database.scoped(scope);
          },
          tenantless: async (read) => {
            lookups += 1;
            return await database.tenantless(read);
          },
        } satisfies TokenScopedDatabase;
        const admit = createInvoiceLinkTokenAdmission(
          new InMemoryRateLimitContext(),
        );
        await using target = serveForTest(
          createHttpApp({
            routes: linkRoutes({
              budget: budgetOf(1000),
              database: measuredDatabase,
              // Even an injected availability check cannot open a disabled deployment.
              isAvailable: () => {
                availabilityChecks += 1;
                return true;
              },
              admitToken: async (hash) => {
                admissions += 1;
                return await admit(hash);
              },
            }),
            middleware: [errorBoundary],
          }),
        );
        testState.setConfig("FEATURE_INVOICE_LINKS", false);
        for (const candidate of [
          token,
          createInvoiceLinkToken(),
          "not-a-token",
        ]) {
          const responses = [
            await post(target, "view", { token: candidate }),
            await post(target, "download", { token: candidate, file: "pdf" }),
            await post(target, "download", {
              token: candidate,
              file: "e_invoice",
            }),
          ];
          for (const response of responses) {
            expect(response.status).toBe(404);
            expect(await response.json()).toEqual(unavailable);
            expect(response.headers.get("cache-control")).toContain("no-store");
            expect(response.headers.get("referrer-policy")).toBe("no-referrer");
          }
        }
        expect({ lookups, scopes, admissions, availabilityChecks }).toEqual({
          lookups: 0,
          scopes: 0,
          admissions: 0,
          availabilityChecks: 0,
        });
        testState.setConfig("FEATURE_INVOICE_LINKS", true);
        expect((await post(target, "view", { token })).status).toBe(200);
        expect(admissions).toBe(1);
        expect(lookups).toBeGreaterThan(0);
        expect(scopes).toBeGreaterThan(0);
      } finally {
        restoreMode();
      }
    },
  );

  test("a deployment without time billing answers like a dead link", async () => {
    const { token } = await sentInvoice("disabled@example.test");
    await using disabled = serveForTest(
      createHttpApp({
        routes: linkRoutes({
          budget: budgetOf(1000),
          isAvailable: () => false,
        }),
        middleware: [errorBoundary],
      }),
    );
    expect((await post(disabled, "view", { token })).status).toBe(404);
    expect(
      (await post(disabled, "download", { token, file: "pdf" })).status,
    ).toBe(404);
    expect((await post(server, "view", { token })).status).toBe(200);
  });

  test("the mounted routes spend the per-address budget", () => {
    expect(invoiceLinksRoute.map(({ path }) => path).toSorted()).toEqual([
      "/public/invoice-links/download",
      "/public/invoice-links/view",
    ]);
    for (const entry of invoiceLinksRoute) {
      expect(entry.middleware.some(isRateLimitMiddleware)).toBe(true);
    }
  });

  test("the per-address budget refuses rapid attempts", async () => {
    const { token } = await sentInvoice("budget@example.test");
    expect((await post(limitedServer, "view", { token })).status).toBe(200);
    expect((await post(limitedServer, "view", { token })).status).toBe(200);
    expect((await post(limitedServer, "view", { token })).status).toBe(429);
    expect(
      (await post(limitedServer, "view", { token: "0".repeat(64) })).status,
    ).toBe(429);
  });
});

describe("invoice payment requests", () => {
  test.each([60_000, 100_000])(
    "PDF download requests only the balance after %s paid",
    async (paidAmount) => {
      const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
      await addPayment(invoiceId, { amount: paidAmount, paidOn: "2026-10-02" });
      if (paidAmount === 100_000) {
        await testDb
          .update(invoices)
          .set({
            status: INVOICE_STATUS.PAID,
            paidAt: new Date("2026-10-02T10:00:00Z"),
          })
          .where(eq(invoices.id, invoiceId));
      }
      const { token } = await createStandaloneLink(invoiceId);
      let renders = 0;
      const target = serveForTest(
        createHttpApp({
          routes: linkRoutes({
            budget: budgetOf(1000),
            renderInvoice: async ({ invoice }) => {
              renders += 1;
              assertInvoicePaymentRequest({
                invoice,
                grossAmountMinor: 100_000,
                outstandingAmount: 100_000 - paidAmount,
              });
              return Result.ok({
                status: "rendered" as const,
                pdf: PDF_BYTES,
                compileMs: 1,
                peakRssBytes: 1,
              });
            },
          }),
          middleware: [errorBoundary],
        }),
      );
      try {
        const downloaded = await post(target, "download", {
          token,
          file: "pdf",
        });
        expect(downloaded.status).toBe(200);
        expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(
          PDF_BYTES,
        );
        expect(renders).toBe(1);
      } finally {
        await target.stop();
      }
    },
  );

  test("email and public payment details/QR use the authenticated outstanding balance and restore it after voiding", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
    await addPayment(invoiceId, { amount: 60_000, paidOn: "2026-10-02" });
    const { money } = createInvoiceFormatters({
      currency: "CZK",
      locale: "cs",
    });
    const firstSend = await send(invoiceId, ["outstanding@example.test"]);
    expect(firstSend).toMatchObject({ deliveryStatus: "delivered" });
    expect(
      delivered.findLast(({ to }) => to === "outstanding@example.test")
        ?.amountDue,
    ).toBe(money(40_000));
    const token = tokenSentTo("outstanding@example.test");
    const assertBalance = async (outstandingAmount: number) => {
      const authenticated = await readInvoiceById.handler(
        asTestRaw<Parameters<typeof readInvoiceById.handler>[0]>(
          memberContext({
            tenant: "A",
            invoiceId,
            route: "/v1/invoices/:workspaceId/:invoiceId",
          }),
        ),
      );
      expect(authenticated).toMatchObject({ outstandingAmount });
      const response = await post(server, "view", { token });
      expect(response.status).toBe(200);
      const page: unknown = await response.json();
      expect(page).not.toHaveProperty("paidAmount");
      const variableSymbol = variableSymbolOf({
        number: numberOf(invoiceId),
        reference: null,
      });
      const payload = buildCzechQrPaymentPayload({
        documentType: "invoice",
        iban: "CZ3301000000000002970297",
        beneficiaryName: sellerLegalName,
        amountMinor: cents(outstandingAmount),
        currency: "CZK",
        dueDate: "2026-10-15",
        message: numberOf(invoiceId),
        ...(variableSymbol === null ? {} : { variableSymbol }),
      }).unwrap();
      if (payload.status !== "payable") {
        panic("Expected a payable Czech invoice QR");
      }
      expect(page).toMatchObject({
        outstandingAmount,
        totals: expect.arrayContaining([
          { label: expect.any(String), value: money(100_000) },
        ]),
        payment: {
          amountDue: {
            label: expect.any(String),
            value: money(outstandingAmount),
          },
          qrSvg: qrSvg(payload.payload, "M"),
        },
      });
      // The due date stands beside the amount, so the dates leave it out.
      const stated = v.parse(
        v.object({
          meta: v.array(v.object({ label: v.string(), value: v.string() })),
          payment: v.object({
            dueBy: v.object({ label: v.string(), value: v.string() }),
            details: v.array(
              v.strictObject({ label: v.string(), value: v.string() }),
            ),
          }),
        }),
        page,
      );
      expect(stated.payment.dueBy.label).toBe("K úhradě do");
      expect(stated.payment.details.length).toBeGreaterThan(0);
      expect(stated.meta.map(({ label }) => label)).toContain(
        INVOICE_PDF_LABELS.cs.issueDate,
      );
      expect(stated.meta.map(({ label }) => label)).not.toContain(
        INVOICE_PDF_LABELS.cs.dueDate,
      );
    };
    await assertBalance(40_000);
    await testDb
      .update(invoicePayments)
      .set({ voidedAt: new Date(testClock.now()), voidedBy: ids.userA1 })
      .where(eq(invoicePayments.invoiceId, invoiceId));
    expect(await send(invoiceId, ["restored@example.test"])).toMatchObject({
      deliveryStatus: "delivered",
    });
    expect(
      delivered.findLast(({ to }) => to === "restored@example.test")?.amountDue,
    ).toBe(money(100_000));
    await assertBalance(100_000);
  });
});

describe("the amount a client page and email state as due", () => {
  const { money } = createInvoiceFormatters({ currency: "CZK", locale: "cs" });
  const pageOf = async (token: string) => {
    const response = await post(server, "view", { token });
    expect(response.status).toBe(200);
    return v.parse(
      v.object({
        refunded: v.nullable(v.string()),
        settlement: v.variant("kind", [
          v.object({ kind: v.literal("open") }),
          v.object({ kind: v.literal("paid") }),
          v.object({ kind: v.literal("credited") }),
          v.object({ kind: v.literal("overpaid"), refund: v.string() }),
        ]),
        outstandingAmount: v.number(),
        payment: v.nullable(
          v.object({
            amountDue: v.object({ label: v.string(), value: v.string() }),
            qrSvg: v.nullable(v.string()),
          }),
        ),
      }),
      await response.json(),
    );
  };
  const memberBalance = async (invoiceId: SafeId<"invoice">) => {
    const read = await readInvoiceById.handler(
      asTestRaw<Parameters<typeof readInvoiceById.handler>[0]>(
        memberContext({
          tenant: "A",
          invoiceId,
          route: "/v1/invoices/:workspaceId/:invoiceId",
        }),
      ),
    );
    return v.parse(v.object({ outstandingAmount: v.number() }), read)
      .outstandingAmount;
  };
  const memberSettlement = async (invoiceId: SafeId<"invoice">) => {
    const read = await readInvoiceById.handler(
      asTestRaw<Parameters<typeof readInvoiceById.handler>[0]>(
        memberContext({
          tenant: "A",
          invoiceId,
          route: "/v1/invoices/:workspaceId/:invoiceId",
        }),
      ),
    );
    return v.parse(v.object({ settlement: v.unknown() }), read).settlement;
  };
  const qrFor = (invoiceId: SafeId<"invoice">, amount: number) => {
    const variableSymbol = variableSymbolOf({
      number: numberOf(invoiceId),
      reference: null,
    });
    const payload = buildCzechQrPaymentPayload({
      documentType: "invoice",
      iban: "CZ3301000000000002970297",
      beneficiaryName: sellerLegalName,
      amountMinor: cents(amount),
      currency: "CZK",
      dueDate: "2026-10-15",
      message: numberOf(invoiceId),
      ...(variableSymbol === null ? {} : { variableSymbol }),
    }).unwrap("Credited fixture must build a Czech QR payload");
    return payload.status === "payable"
      ? qrSvg(payload.payload, "M")
      : panic("Expected a payable Czech invoice QR");
  };
  const sendTo = async (invoiceId: SafeId<"invoice">, to: string) => {
    expect(await send(invoiceId, [to])).toMatchObject({
      deliveryStatus: "delivered",
    });
    const message =
      delivered.findLast((candidate) => candidate.to === to) ??
      panic("Expected the invoice email");
    return { amountDue: message.amountDue, token: tokenSentTo(to) };
  };

  test.each(INVOICE_PAYMENT_INSTRUCTIONS)(
    "a link requests %s for the remaining amount without bank details",
    async (paymentInstruction) => {
      const invoiceId = await seedInvoice({
        status: INVOICE_STATUS.SENT,
        paymentInstruction,
      });
      await addPayment(invoiceId, { amount: 60_000, paidOn: "2026-10-02" });
      const { token, amountDue } = await sendTo(
        invoiceId,
        `terms-${paymentInstruction}@example.test`,
      );
      expect(amountDue).toBe(money(40_000));
      expect(await memberBalance(invoiceId)).toBe(40_000);
      const response = await post(server, "view", { token });
      expect(response.status).toBe(200);
      const page: unknown = await response.json();
      const labels = INVOICE_PDF_LABELS.cs;
      expect(page).toMatchObject({
        title: expect.stringContaining(numberOf(invoiceId)),
        settlement: { kind: "open" },
        outstandingAmount: 40_000,
        payment: {
          amountDue: { value: money(40_000) },
          details: [
            { label: labels.paymentMethod, value: labels[paymentInstruction] },
          ],
          qrSvg: null,
        },
        files: {
          eInvoice: {
            format: "isdoc",
            fileName: `invoice-${numberOf(invoiceId)}-isdoc.isdoc`,
          },
        },
      });
      expect(JSON.stringify(page)).not.toContain("IBAN");
      const download = await post(server, "download", {
        token,
        file: "e_invoice",
      });
      expect(download.status).toBe(200);
      expect(download.headers.get("content-disposition")).toContain(
        `invoice-${numberOf(invoiceId)}-isdoc.isdoc`,
      );
      expect(download.headers.get("content-type")).toContain("application/xml");
      const xml = await download.text();
      expect(xml).toContain(
        `<PaymentMeansCode>${paymentInstruction === "cash" ? "10" : "48"}</PaymentMeansCode>`,
      );
      expect(xml).toContain("<PaidAmount>1000.00</PaidAmount>");
      expect(xml).not.toContain("<Details>");
      expect(
        (await post(server, "download", { token, file: "pdf" })).status,
      ).toBe(200);
    },
  );

  test("a link with an unrepresentable reference keeps the PDF without exposing the internal refusal", async () => {
    const invoiceId = await seedInvoice({
      status: INVOICE_STATUS.SENT,
      paymentInstruction: "cash",
      reference: "ORDER-\r23",
    });
    const { token } = await createStandaloneLink(invoiceId);
    const response = await post(server, "view", { token });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ files: { eInvoice: null } });
    const unsupported = await post(server, "download", {
      token,
      file: "e_invoice",
    });
    expect(unsupported.status).toBe(409);
    const refusal: unknown = await unsupported.json();
    expect(refusal).toMatchObject({ code: "e_invoice_not_buildable" });
    expect(JSON.stringify(refusal)).not.toMatch(
      /blockedInvoice|preserve|ORDER|reference/iu,
    );
    expect(JSON.stringify(refusal)).not.toContain(numberOf(invoiceId));
    expect(
      (await post(server, "download", { token, file: "pdf" })).status,
    ).toBe(200);
  });

  test("a fully credited invoice states nothing due and requests no payment, and the link stays open", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
    const { token } = await sendTo(invoiceId, "credited-full@example.test");
    await seedCreditNote(invoiceId, {
      amount: 100_000,
      status: INVOICE_STATUS.FINALIZED,
    });
    expect(await pageOf(token)).toMatchObject({
      settlement: { kind: "credited" },
      outstandingAmount: 0,
      payment: null,
    });
    expect(await memberBalance(invoiceId)).toBe(0);
    expect(await memberSettlement(invoiceId)).toEqual({ kind: "credited" });
    const resent = await sendTo(invoiceId, "credited-full-again@example.test");
    expect(resent.amountDue).toBeNull();
  });

  test("a partially credited invoice asks for what the credit leaves, with a QR for exactly that", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
    await seedCreditNote(invoiceId, {
      amount: 30_000,
      status: INVOICE_STATUS.SENT,
    });
    const { amountDue, token } = await sendTo(
      invoiceId,
      "credited-part@example.test",
    );
    expect(amountDue).toBe(money(70_000));
    const page = await pageOf(token);
    expect(page).toMatchObject({
      settlement: { kind: "open" },
      outstandingAmount: 70_000,
    });
    expect(page.payment?.qrSvg).toBe(qrFor(invoiceId, 70_000));
    expect(page.payment?.amountDue.value).toBe(money(70_000));
    expect(await memberBalance(invoiceId)).toBe(70_000);
  });

  test("a credit after a partial payment leaves only the remainder due", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
    await addPayment(invoiceId, { amount: 60_000, paidOn: "2026-10-02" });
    const { token } = await sendTo(invoiceId, "credited-paid@example.test");
    await seedCreditNote(invoiceId, {
      amount: 25_000,
      status: INVOICE_STATUS.FINALIZED,
    });
    const partly = await pageOf(token);
    expect(partly).toMatchObject({
      settlement: { kind: "open" },
      outstandingAmount: 15_000,
    });
    expect(partly.payment?.qrSvg).toBe(qrFor(invoiceId, 15_000));
    await seedCreditNote(invoiceId, {
      amount: 15_000,
      status: INVOICE_STATUS.FINALIZED,
    });
    // Payment and credit together cover it: paid, by the payment.
    expect(await pageOf(token)).toMatchObject({
      settlement: { kind: "paid" },
      outstandingAmount: 0,
      payment: null,
    });
    expect(await memberBalance(invoiceId)).toBe(0);
    expect(await memberSettlement(invoiceId)).toEqual({ kind: "paid" });
  });

  test("draft and voided credit notes take nothing off the amount due", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
    await seedCreditNote(invoiceId, {
      amount: 100_000,
      status: INVOICE_STATUS.DRAFT,
    });
    const creditNoteId = await seedCreditNote(invoiceId, {
      amount: 100_000,
      status: INVOICE_STATUS.FINALIZED,
    });
    const { token } = await sendTo(invoiceId, "credited-void@example.test");
    expect(await pageOf(token)).toMatchObject({
      settlement: { kind: "credited" },
      outstandingAmount: 0,
    });
    await testDb
      .update(invoices)
      .set({ status: INVOICE_STATUS.VOID })
      .where(eq(invoices.id, creditNoteId));
    const reopened = await pageOf(token);
    expect(reopened).toMatchObject({
      settlement: { kind: "open" },
      outstandingAmount: 100_000,
    });
    expect(reopened.payment?.qrSvg).toBe(qrFor(invoiceId, 100_000));
    expect(await memberBalance(invoiceId)).toBe(100_000);
  });

  test("a full credit after a partial payment states the refund the client is owed", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
    await addPayment(invoiceId, { amount: 60_000, paidOn: "2026-10-02" });
    const { token } = await sendTo(invoiceId, "credited-over@example.test");
    const creditId = await seedCreditNote(invoiceId, {
      amount: 100_000,
      status: INVOICE_STATUS.FINALIZED,
    });
    expect(await pageOf(token)).toMatchObject({
      settlement: { kind: "overpaid", refund: money(60_000) },
      outstandingAmount: 0,
      payment: null,
    });
    expect(await memberSettlement(invoiceId)).toEqual({
      kind: "overpaid",
      refundAmount: 60_000,
    });
    await addPayment(creditId, { amount: 25_000, paidOn: "2026-10-04" });
    await addPayment(creditId, {
      amount: 5000,
      paidOn: "2026-10-04",
      voided: true,
    });
    expect(await pageOf(token)).toMatchObject({
      settlement: { kind: "overpaid", refund: money(35_000) },
      refunded: money(25_000),
      outstandingAmount: 0,
      payment: null,
    });
    await addPayment(creditId, { amount: 35_000, paidOn: "2026-10-05" });
    expect(await pageOf(token)).toMatchObject({
      settlement: { kind: "paid" },
      refunded: money(60_000),
      outstandingAmount: 0,
      payment: null,
    });
  });
});

describe("invoice exports state a payment only for money received", () => {
  const exportRecords = async (invoiceId: SafeId<"invoice">) => {
    const { token } = await createStandaloneLink(invoiceId);
    const { organizationId, workspaceId, userId } = tenantOf("A");
    const database = tokenDb();
    const scope =
      (await resolveInvoiceLink(database, token)) ??
      panic("Expected a resolvable invoice link");
    const publicScope = database.scoped({
      organizationId,
      userId: null,
      workspaceIds: [],
    });
    const linked =
      (await publicScope(
        async (tx) =>
          await loadLinkedInvoiceData(tx, { ...scope, scopedDb: publicScope }),
      )) ?? panic("Expected a linked invoice");
    const authenticated = await database.scoped({
      organizationId,
      userId,
      workspaceIds: [workspaceId],
    })(
      async (tx) =>
        await loadInvoiceExport(tx, {
          organizationId,
          workspaceId,
          invoiceIds: [invoiceId],
        }),
    );
    const records = (loaded: Parameters<typeof toExportRecords>[0]) =>
      toExportRecords(loaded, [invoiceId]).unwrap(
        "Credited export fixture must build its records",
      );
    return {
      token,
      linked,
      document: linked.document,
      ledger: linked.ledger,
      amountDue: linked.amountDue,
      public: records(linked.exportData),
      authenticated: records(authenticated),
    };
  };
  const issuedPdfText = async (
    issued: Awaited<ReturnType<typeof exportRecords>>,
  ) => {
    const pdf = (
      await renderInvoiceDocumentPdf({
        loaded: issued.document,
        ledger: issued.ledger,
        unreadableLogo: UNREADABLE_LOGO.omit,
      })
    ).unwrap();
    return (await inspectPdfPages(pdf))
      .map(({ text }) => text)
      .join(" ")
      .replaceAll(/\s/gu, "");
  };

  test.each(
    INVOICE_PAYMENT_INSTRUCTIONS.flatMap((paymentInstruction) =>
      (["not_vat_payer", "domestic_vat"] as const).map((vatTreatment) => ({
        paymentInstruction,
        vatTreatment,
      })),
    ),
  )(
    "a link with a separate reference offers a labelled UBL invoice for $paymentInstruction and $vatTreatment",
    async ({ paymentInstruction, vatTreatment }) => {
      const vat = vatTreatment === "domestic_vat";
      const invoiceId = await seedInvoice({
        status: INVOICE_STATUS.SENT,
        paymentInstruction,
        vatTreatment,
        reference: "00037",
      });
      await testDb
        .update(invoices)
        .set({ buyerCountry: "Česká republika" })
        .where(eq(invoices.id, invoiceId));
      const fileName = `invoice-${numberOf(invoiceId)}-ubl.xml`;
      const issued = await exportRecords(invoiceId);
      const { token } = issued;
      const printed = await issuedPdfText(issued);
      const { money } = createInvoiceFormatters({
        currency: "CZK",
        locale: "cs",
      });
      const gross = vat ? 121_000 : 100_000;
      for (const field of [
        numberOf(invoiceId),
        "00037",
        INVOICE_PDF_LABELS.cs[paymentInstruction],
        money(gross),
      ]) {
        expect(printed).toContain(field.replaceAll(/\s/gu, ""));
      }
      let original: string | undefined;
      for (const amount of [0, 60_000, vat ? 61_000 : 40_000]) {
        if (amount) {
          await addPayment(invoiceId, { amount, paidOn: "2026-10-04" });
        }
        const response = await post(server, "view", { token });
        expect(response.status).toBe(200);
        const page: unknown = await response.json();
        expect(page).toMatchObject({
          files: {
            eInvoice: { format: "ubl", fileName },
            pdf: { fileName: expect.stringMatching(/\.pdf$/u) },
          },
        });
        expect(JSON.stringify(page)).not.toMatch(
          /blockedInvoice|ISDOC|payment_refusal/u,
        );
        const download = await post(server, "download", {
          token,
          file: "e_invoice",
        });
        expect(download.status).toBe(200);
        expect(download.headers.get("content-disposition")).toContain(fileName);
        expect(download.headers.get("content-type")).toContain(
          "application/xml",
        );
        const xml = await download.text();
        expect(xml).toContain("<cbc:BuyerReference>00037</cbc:BuyerReference>");
        expect(xml).toContain(
          `<cbc:PaymentMeansCode>${paymentInstruction === "cash" ? "10" : "48"}</cbc:PaymentMeansCode>`,
        );
        expect(xml).toContain(
          `<cbc:PayableAmount currencyID="CZK">${vat ? "1210.00" : "1000.00"}</cbc:PayableAmount>`,
        );
        expect(
          xml.match(/<cbc:IdentificationCode>CZ<\/cbc:IdentificationCode>/gu),
        ).toHaveLength(2);
        const supplier = parseXmlDocument(xml)
          .getElementsByTagNameNS("*", "AccountingSupplierParty")
          .at(0);
        const legal = supplier
          ?.getElementsByTagNameNS("*", "PartyLegalEntity")
          .at(0);
        expect(
          legal?.getElementsByTagNameNS("*", "CompanyID").at(0)?.textContent,
        ).toBe("12345678");
        expect(xml.includes("<cbc:CompanyID>CZ12345678</cbc:CompanyID>")).toBe(
          vat,
        );
        expect(xml).not.toMatch(
          /<cbc:PaymentID>|<cbc:PrepaidAmount|<cac:PayeeFinancialAccount>|2970297/u,
        );
        original ??= xml;
        expect(xml).toBe(original);
      }
      expect(
        (await post(server, "download", { token, file: "pdf" })).status,
      ).toBe(200);
    },
  );

  test.each([null, "00037"])(
    "a link with mixed VAT keeps the PDF and only compatible XML for reference %s",
    async (reference) => {
      const invoiceId = await seedInvoice({
        status: INVOICE_STATUS.SENT,
        reference,
        paymentInstruction: "card",
        vatTreatment: "domestic_vat",
      });
      await testDb.insert(invoiceLines).values({
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        invoiceId,
        position: 1,
        description: "Court fee",
        quantity: "1",
        unitPrice: cents(30_000),
        vatRateBps: 0,
        vatTreatment: "outside_scope",
        netAmount: cents(30_000),
        vatAmount: cents(0),
        grossAmount: cents(30_000),
        source: INVOICE_LINE_SOURCE.MANUAL,
      });
      await testDb
        .update(invoices)
        .set({ netAmount: cents(130_000), totalAmount: cents(151_000) })
        .where(eq(invoices.id, invoiceId));
      const { token } = await createStandaloneLink(invoiceId);
      const response = await post(server, "view", { token });
      expect(response.status).toBe(200);
      const page: unknown = await response.json();
      expect(page).toMatchObject({
        files: {
          eInvoice: reference === null ? { format: "isdoc" } : null,
          pdf: { fileName: expect.stringMatching(/\.pdf$/u) },
        },
      });
      expect(JSON.stringify(page)).not.toMatch(
        /blockedInvoice|vat_mix|BR-O-|e_invoice_not_buildable/u,
      );
      expect(
        (await post(server, "download", { token, file: "pdf" })).status,
      ).toBe(200);
      const request = await post(server, "download", {
        token,
        file: "e_invoice",
      });
      if (reference === null) {
        expect(request.status).toBe(200);
        const xml = await request.text();
        expect(xml).toContain("<PaymentMeansCode>48</PaymentMeansCode>");
        expect(xml).toContain("<PayableAmount>1510.00</PayableAmount>");
        expect(xml).toContain("Court fee");
      } else {
        expect(request.status).toBe(409);
        const blocked = await request.text();
        expect(blocked).toContain("e_invoice_not_buildable");
        expect(blocked).not.toMatch(
          /blockedInvoice|00037|vat_mix|BR-O-|outside the scope/iu,
        );
      }
    },
  );

  test("a link without a payment conflict serves the member's original ISDOC bytes", async () => {
    const invoiceId = await seedInvoice({
      status: INVOICE_STATUS.SENT,
      reference: "00037",
    });
    const { token, authenticated } = await exportRecords(invoiceId);
    const [issued] = buildIsdocFiles(authenticated).unwrap();
    const response = await post(server, "view", { token });
    const fileName = `invoice-${numberOf(invoiceId)}-isdoc.isdoc`;
    expect(await response.json()).toMatchObject({
      files: {
        eInvoice: { format: "isdoc", fileName },
        pdf: { fileName: expect.stringMatching(/\.pdf$/u) },
      },
    });
    const download = await post(server, "download", {
      token,
      file: "e_invoice",
    });
    expect(download.status).toBe(200);
    expect(download.headers.get("content-disposition")).toContain(fileName);
    expect(download.headers.get("content-type")).toContain("application/xml");
    expect(await download.text()).toBe(
      issued?.content ?? panic("Expected one ISDOC file"),
    );
  });

  test("a linked record that cannot be exported has only a public file error", async () => {
    const invoiceId = await seedInvoice({
      status: INVOICE_STATUS.SENT,
      paymentInstruction: "cash",
      reference: "00037",
    });
    const { linked } = await exportRecords(invoiceId);
    const result = await buildLinkedEInvoice({
      ...linked,
      exportData: { ...linked.exportData, sellers: new Map() },
    });
    if (result.isOk()) {
      panic("An incomplete record produced a download");
    }
    expect(result.error.code).toBe("e_invoice_not_buildable");
    expect(result.error.message).not.toContain(numberOf(invoiceId));
    expect(result.error.message).not.toMatch(/seller|profile|reference/iu);
  });

  const formats = INVOICE_EXPORT_FORMATS.filter(isInvoiceXmlFormat);
  const paymentTerms = INVOICE_PAYMENT_INSTRUCTIONS.flatMap(
    (paymentInstruction, index) =>
      [null, "00037"].map((reference, refIndex) => ({
        paymentInstruction,
        reference,
        number: `2026-${index}0${refIndex}`,
      })),
  );

  test.each(paymentTerms)(
    "the issued PDF and XML keep the same payment terms after partial and full receipts for $number",
    async ({ paymentInstruction, reference, number }) => {
      // Read an already issued invoice without creating a new draft or enabling writes.
      const invoiceId = await seedInvoice({
        status: INVOICE_STATUS.SENT,
        paymentInstruction,
        reference,
        number,
      });
      const issued = await exportRecords(invoiceId);
      const labels = INVOICE_PDF_LABELS.cs;
      const { money } = createInvoiceFormatters({
        currency: "CZK",
        locale: "cs",
      });
      const printed = await issuedPdfText(issued);
      for (const field of [
        number,
        labels[paymentInstruction],
        money(100_000),
        ...(reference ? [reference] : []),
      ]) {
        expect(printed).toContain(field.replaceAll(/\s/gu, ""));
      }
      expect(printed).not.toContain(
        labels.variableSymbol.replaceAll(/\s/gu, ""),
      );
      expect(printed).not.toMatch(/IBAN|2970297/u);
      expect(
        layOutInvoiceDocument(issued.document, issued.ledger).unwrap().payment,
      ).toMatchObject({
        accountNumber: null,
        qr: null,
        details: [
          { label: labels.paymentMethod, value: labels[paymentInstruction] },
        ],
      });

      const readBack = async (records: InvoiceExportRecord[]) => {
        const exports = [];
        for (const format of formats) {
          const result = await buildInvoiceExportFile({
            records,
            format,
            lang: "cs",
            packageId: "TEST",
          });
          // The Czech seller has no Polish NIP. Only UBL can carry a separate reference here.
          if (
            format === "flexibee" ||
            format === "peppol_sk" ||
            format === "ksef_fa3" ||
            (reference !== null && format !== "ubl")
          ) {
            expect(result.isErr()).toBe(true);
            continue;
          }
          const xml = new TextDecoder().decode(result.unwrap().body);
          const document = parseXmlDocument(xml);
          const namespace = {
            isdoc: "http://isdoc.cz/namespace/2013",
            ubl: "urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2",
            pohoda: "http://www.stormware.cz/schema/version_2/type.xsd",
            money_s3: null,
          }[format];
          const fields = (tag: string) =>
            Array.from(
              document.getElementsByTagNameNS(namespace, tag),
              (node) => node.textContent,
            );
          const code = paymentInstruction === "cash" ? "10" : "48";
          switch (format) {
            case "isdoc":
              expect(fields("ID").at(0)).toBe(number);
              expect(fields("PaymentMeansCode")).toEqual([code]);
              expect(fields("PaidAmount")).toEqual(["1000.00"]);
              expect(fields("PayableAmount")).toEqual(["1000.00"]);
              break;
            case "ubl":
              expect(fields("ID").at(0)).toBe(number);
              expect(fields("PaymentMeansCode")).toEqual([code]);
              expect(fields("PayableAmount")).toEqual(["1000.00"]);
              expect(fields("BuyerReference")).toEqual(
                reference === null ? [] : [reference],
              );
              break;
            case "pohoda":
              expect(fields("numberRequested")).toEqual([number]);
              expect(fields("paymentType")).toEqual([
                paymentInstruction === "cash" ? "cash" : "creditcard",
              ]);
              expect(fields("priceSum")).toEqual(["1000.00"]);
              break;
            case "money_s3":
              expect(fields("Doklad")).toEqual([number]);
              expect(fields("Uhrada")).toEqual([
                paymentInstruction === "cash" ? "hotově" : "platební kartou",
              ]);
              expect(fields("Celkem")).toEqual(["1000.00"]);
              break;
            default:
              format satisfies never;
              return panic("Missing XML readback");
          }
          expect(xml).not.toMatch(
            /<Details>|<VariableSymbol>|<cbc:PaymentID>|<cbc:PrepaidAmount|<cac:PayeeFinancialAccount>|<inv:account>|<inv:symVar>|<VarSymbol>|<Uhrazeno>|2970297/u,
          );
          exports.push(xml);
        }
        return exports;
      };
      const original = await readBack(issued.authenticated);
      expect(await readBack(issued.public)).toEqual(original);
      for (const receipt of [
        { amount: 60_000, paidOn: "2026-10-02", balance: 40_000 },
        { amount: 40_000, paidOn: "2026-10-03", balance: 0 },
      ]) {
        await addPayment(invoiceId, receipt);
        const later = await exportRecords(invoiceId);
        expect(amountDueCents(later.amountDue)).toBe(cents(receipt.balance));
        for (const records of [later.public, later.authenticated]) {
          expect(records).toMatchObject([
            {
              paymentInstruction,
              paidDate: receipt.balance === 0 ? receipt.paidOn : null,
            },
          ]);
          expect(await readBack(records)).toEqual(original);
        }
      }
    },
  );
  const paidOnColumn = (table: ReturnType<typeof buildInvoiceSummaryTable>) => {
    const column = table.headers.indexOf("Paid on");
    return table.rows.map((row) => {
      const cell = row.at(column);
      return cell?.type === "text" ? cell.value : null;
    });
  };
  // Money S3 states the settlement day as Uhrazeno; the summary table has a
  // paid-on column; KSeF FA(3) states Zaplacono only from the same paidDate.
  // ISDOC, UBL and Peppol state the payable amount of the issued document,
  // never a payment, so a credit note leaves them unchanged.
  const paidMarkers = (records: InvoiceExportRecord[]) => ({
    paidDate: records.map(({ paidDate }) => paidDate),
    moneyS3: [
      // Money S3 numbers hold at most 10 characters.
      ...buildMoneyS3Xml(
        records.map((record) => ({ ...record, number: "2026-0001" })),
      )
        .unwrap("Credited export fixture must build Money S3 XML")
        .matchAll(/<Uhrazeno>([^<]*)<\/Uhrazeno>/gu),
    ].map(([, day]) => day),
    summaryPaidOn: paidOnColumn(buildInvoiceSummaryTable(records, "en")),
  });

  test("a credit note names the preceding invoice in both structured previews", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
    const creditId = await seedCreditNote(invoiceId, {
      amount: 40_000,
      status: INVOICE_STATUS.FINALIZED,
    });
    await testDb.insert(invoiceLines).values({
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      invoiceId: creditId,
      position: 0,
      description: "Consultation adjustment",
      quantity: "1",
      unitPrice: cents(40_000),
      vatRateBps: 0,
      vatTreatment: "not_vat_payer",
      netAmount: cents(-40_000),
      vatAmount: cents(0),
      grossAmount: cents(-40_000),
      source: INVOICE_LINE_SOURCE.MANUAL,
    });
    const { authenticated } = await exportRecords(creditId);
    const previews = await Promise.all(
      [buildIsdocFiles(authenticated), buildUblFiles(authenticated)].map(
        async (result) => {
          const [file] = result.unwrap();
          const document = (
            await readEInvoiceFile(new TextEncoder().encode(file?.content))
          ).unwrap();
          return document?.preview.invoices.at(0);
        },
      ),
    );
    expect(previews).toMatchObject([
      {
        number: numberOf(creditId),
        lineCount: 1,
        precedingInvoices: [{ number: numberOf(invoiceId), issueDate: null }],
      },
      {
        number: numberOf(creditId),
        lineCount: 1,
        precedingInvoices: [
          { number: numberOf(invoiceId), issueDate: "2026-10-01" },
        ],
      },
    ]);
  });

  test("a UBL final invoice shows its advance allowance separately from payments", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
    const { authenticated } = await exportRecords(invoiceId);
    const record = authenticated.at(0) ?? panic("Expected an issued invoice");
    const advanceDeductions = [
      {
        advanceNumber: "ADV-007",
        advanceIssueDate: "2026-09-01",
        vatRateBps: 0,
        vatTreatment: "not_vat_payer" as const,
        netAmountMinor: cents(40_000),
        vatAmountMinor: cents(0),
        grossAmountMinor: cents(40_000),
      },
    ];
    const { totals } = calculateDocumentTotals({
      documentType: record.documentType,
      lines: record.lines,
      advanceDeductions,
    }).unwrap();
    const [file] = buildUblFiles([
      { ...record, advanceDeductions, totals },
    ]).unwrap();
    const document = (
      await readEInvoiceFile(new TextEncoder().encode(file?.content))
    ).unwrap();
    expect(document?.preview.invoices.at(0)).toMatchObject({
      currency: "CZK",
      documentAdjustments: [
        {
          kind: "allowance",
          amount: "400.00",
          reasons: ["Paid advance invoice ADV-007"],
        },
      ],
      totals: {
        lineNetTotal: "1000.00",
        allowanceTotal: "400.00",
        chargeTotal: null,
        netAmount: "600.00",
        prepaidAmount: null,
        payableAmount: "600.00",
      },
    });
  });

  test("a fully credited invoice is exported without a payment", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
    await seedCreditNote(invoiceId, {
      amount: 100_000,
      status: INVOICE_STATUS.FINALIZED,
    });
    const records = await exportRecords(invoiceId);
    for (const exported of [records.public, records.authenticated]) {
      expect(paidMarkers(exported)).toEqual({
        paidDate: [null],
        moneyS3: [],
        summaryPaidOn: [""],
      });
    }
  });

  test("a partial credit with a payment covering the rest is exported paid on the payment day", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
    await seedCreditNote(invoiceId, {
      amount: 40_000,
      status: INVOICE_STATUS.FINALIZED,
    });
    await addPayment(invoiceId, { amount: 60_000, paidOn: "2026-10-02" });
    const records = await exportRecords(invoiceId);
    for (const exported of [records.public, records.authenticated]) {
      expect(paidMarkers(exported)).toEqual({
        paidDate: ["2026-10-02"],
        moneyS3: ["2026-10-02"],
        summaryPaidOn: ["2026-10-02"],
      });
    }
  });
});

describe("public invoice document descriptions", () => {
  test("legacy attached time prints the same descriptions as the authenticated PDF", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
    await testDb
      .update(invoices)
      .set({ netAmount: null })
      .where(eq(invoices.id, invoiceId));
    const descriptions = [
      { invoiceNarrative: null, narrative: "Legacy invoice work" },
      { invoiceNarrative: "", narrative: "Empty invoice narrative fallback" },
      { invoiceNarrative: " \t\r\n", narrative: "Whitespace fallback" },
      {
        invoiceNarrative: "\u00a0\u2007\ufeff",
        narrative: "Unicode whitespace fallback",
      },
      {
        invoiceNarrative:
          "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff",
        narrative: "Every document whitespace fallback",
      },
      {
        invoiceNarrative: "Client-facing invoice work",
        narrative: "Internal work detail",
      },
      {
        invoiceNarrative: "  Preserved invoice spacing  ",
        narrative: "Internal work detail",
      },
      { invoiceNarrative: null, narrative: " \t\u2028\u2029" },
      {
        invoiceNarrative: null,
        narrative: `${"x".repeat(INVOICE_LINE_INPUT_LIMITS.descriptionMaxChars - 1)}\u{1f4c4}`,
      },
    ];
    await testDb.insert(timeEntries).values(
      descriptions.map((description, index) => ({
        id: createSafeId<"timeEntry">(),
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        userId: ids.userA1,
        invoiceId,
        dateWorked: `2026-10-${String(index + 1).padStart(2, "0")}`,
        timezoneId: "Europe/Prague",
        durationMinutes: 60,
        billedMinutes: 60,
        rateAtEntry: cents(10_000),
        currency: "CZK",
        ...description,
        status: "approved" as const,
      })),
    );
    const { token } = await createStandaloneLink(invoiceId);
    const database = tokenDb();
    const scope = await resolveInvoiceLink(database, token);
    if (scope === null) {
      panic("Expected a live legacy invoice link");
    }
    const publicScope = database.scoped({
      organizationId: ids.orgA,
      userId: null,
      workspaceIds: [],
    });
    const linked = await publicScope(
      async (tx) =>
        await loadLinkedInvoiceData(tx, { ...scope, scopedDb: publicScope }),
    );
    const authenticated = await database.scoped({
      organizationId: ids.orgA,
      userId: ids.userA1,
      workspaceIds: [ids.wsA1],
    })(
      async (tx) =>
        await loadInvoiceDocument(tx, {
          organizationId: ids.orgA,
          workspaceId: ids.wsA1,
          invoiceId,
        }),
    );
    if (linked === null || authenticated === null) {
      panic("Expected both authorized legacy invoice documents");
    }
    const publicOptions = invoiceDocumentRenderOptions(
      linked.document,
      linked.ledger,
      null,
    );
    const authenticatedOptions = invoiceDocumentRenderOptions(
      authenticated,
      {
        paidAmount: paidAmountOf(authenticated.invoice.payments),
        creditedAmount: authenticated.invoice.creditedAmount,
      },
      null,
    );
    // The link prints in the issuer's layout, as the authenticated PDF does.
    expect(publicOptions.layout).toBe("chambers");
    expect(authenticatedOptions.layout).toBe("chambers");
    const publicLines = publicOptions.invoice.lines;
    const authenticatedLines = authenticatedOptions.invoice.lines;
    expect(authenticatedLines.map(({ description }) => description)).toContain(
      "Legacy invoice work",
    );
    expect(
      authenticatedLines.map(({ description }) => description),
    ).not.toContain("Internal work detail");
    expect(publicLines).toEqual(authenticatedLines);
  });
});

describe("public invoice settlement projection", () => {
  const expectPaidDateParity = async (
    invoiceId: SafeId<"invoice">,
    token: string,
  ) => {
    const dates = await readPublicAndAuthenticatedPaidDates(invoiceId, token);
    expect(dates.publicPaidDate).toBe(dates.authenticatedPaidDate);
    return dates.publicPaidDate;
  };

  test("unpaid and partially paid invoices have no settlement date", async () => {
    const unpaid = await seedInvoice({ status: INVOICE_STATUS.SENT });
    const unpaidLink = await createStandaloneLink(unpaid);
    expect(await expectPaidDateParity(unpaid, unpaidLink.token)).toBeNull();
    expect(await readSettlementFunction("A", unpaidLink.tokenHash)).toEqual([
      { latest_paid_on: null, paid_amount: 0 },
    ]);

    const partial = await seedInvoice({ status: INVOICE_STATUS.SENT });
    await addPayment(partial, { amount: 25_000, paidOn: "2026-10-02" });
    const partialLink = await createStandaloneLink(partial);
    expect(await expectPaidDateParity(partial, partialLink.token)).toBeNull();
    // The function reports the payment; the settlement finds it does not
    // cover the invoice, so no settlement date is projected.
    expect(await readSettlementFunction("A", partialLink.tokenHash)).toEqual([
      { latest_paid_on: "2026-10-02", paid_amount: 25_000 },
    ]);
  });

  test("a paid invoice uses its latest non-voided payment date", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.PAID });
    await testDb
      .update(invoices)
      .set({ paidAt: new Date("2026-10-05T12:00:00.000Z") })
      .where(eq(invoices.id, invoiceId));
    await addPayment(invoiceId, { amount: 60_000, paidOn: "2026-10-03" });
    await addPayment(invoiceId, { amount: 40_000, paidOn: "2026-10-04" });
    await addPayment(invoiceId, {
      amount: 100_000,
      paidOn: "2026-10-06",
      voided: true,
    });
    const link = await createStandaloneLink(invoiceId);
    expect(await expectPaidDateParity(invoiceId, link.token)).toBe(
      "2026-10-04",
    );
  });

  test("a paid invoice loses its settlement date when its payment is voided back to sent", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.PAID });
    await addPayment(invoiceId, { amount: 100_000, paidOn: "2026-10-03" });
    const link = await createStandaloneLink(invoiceId);
    expect(await expectPaidDateParity(invoiceId, link.token)).toBe(
      "2026-10-03",
    );
    await testDb
      .update(invoicePayments)
      .set({ voidedAt: new Date(testClock.now()), voidedBy: ids.userA1 })
      .where(eq(invoicePayments.invoiceId, invoiceId));
    await testDb
      .update(invoices)
      .set({ status: INVOICE_STATUS.SENT, paidAt: null })
      .where(eq(invoices.id, invoiceId));
    expect(await expectPaidDateParity(invoiceId, link.token)).toBeNull();
    expect(await readSettlementFunction("A", link.tokenHash)).toMatchObject([
      { latest_paid_on: null },
    ]);
  });

  test("a zero-total send uses the legacy paidAt date", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    await testDb
      .update(invoices)
      .set({ netAmount: cents(0), vatAmount: cents(0), totalAmount: cents(0) })
      .where(eq(invoices.id, invoiceId));
    await testDb
      .update(invoiceLines)
      .set({
        unitPrice: cents(0),
        netAmount: cents(0),
        vatAmount: cents(0),
        grossAmount: cents(0),
      })
      .where(eq(invoiceLines.invoiceId, invoiceId));
    expect(
      await send(invoiceId, ["zero-settlement@example.test"]),
    ).toMatchObject({
      invoiceStatus: INVOICE_STATUS.PAID,
    });
    const token = tokenSentTo("zero-settlement@example.test");
    expect(await expectPaidDateParity(invoiceId, token)).not.toBeNull();
    const page: unknown = await (await post(server, "view", { token })).json();
    expect(page).toMatchObject({ outstandingAmount: 0, payment: null });
    expect(page).not.toHaveProperty("paidAmount");
  });

  test("legacy payment rows retain their recorded paid date", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.PAID });
    await testDb
      .update(invoices)
      .set({ paidAt: new Date("2026-10-05T12:00:00.000Z") })
      .where(eq(invoices.id, invoiceId));
    await addPayment(invoiceId, {
      amount: 100_000,
      paidOn: "2026-09-28",
      origin: INVOICE_PAYMENT_ORIGIN.LEGACY,
    });
    const link = await createStandaloneLink(invoiceId);
    expect(await expectPaidDateParity(invoiceId, link.token)).toBe(
      "2026-09-28",
    );
  });

  test("settlement function returns no rows for revoked, expired, or foreign-tenant links", async () => {
    const revokedInvoice = await seedInvoice({ status: INVOICE_STATUS.PAID });
    await addPayment(revokedInvoice, {
      amount: 100_000,
      paidOn: "2026-10-03",
    });
    const revoked = await createStandaloneLink(revokedInvoice);
    expect(await readSettlementFunction("A", revoked.tokenHash)).toHaveLength(
      1,
    );
    await testDb
      .update(invoiceSends)
      .set({ revokedAt: new Date(testClock.now()) })
      .where(eq(invoiceSends.tokenHash, revoked.tokenHash));
    expect(await readSettlementFunction("A", revoked.tokenHash)).toEqual([]);

    const expiredInvoice = await seedInvoice({ status: INVOICE_STATUS.PAID });
    await addPayment(expiredInvoice, {
      amount: 100_000,
      paidOn: "2026-10-03",
    });
    const expired = await createStandaloneLink(expiredInvoice, {
      expiresAt: new Date(testClock.now() - 1000),
    });
    expect(await readSettlementFunction("A", expired.tokenHash)).toEqual([]);

    const foreignInvoice = await seedInvoice({ status: INVOICE_STATUS.PAID });
    await addPayment(foreignInvoice, {
      amount: 100_000,
      paidOn: "2026-10-03",
    });
    const foreign = await createStandaloneLink(foreignInvoice);
    expect(await readSettlementFunction("A", foreign.tokenHash)).toHaveLength(
      1,
    );
    expect(await readSettlementFunction("B", foreign.tokenHash)).toEqual([]);
  });
});
