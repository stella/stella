import { panic } from "better-result";
import type { ReservedSQL, SQL } from "bun";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";
import { systemClock } from "@stll/test-kit";

import { member, organization, user } from "@/api/db/auth-schema";
import { INVOICE_SELLER_NUMBER_UNIQUE_INDEXES } from "@/api/db/online-unique-indexes";
import {
  contacts,
  featureEnrolments,
  INVOICE_STATUS,
  invoices,
  numberSeries,
  numberSeriesAllocations,
  numberSeriesCounters,
  sellerProfiles,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import readInvoiceById from "@/api/handlers/invoices/get";
import transitionInvoice from "@/api/handlers/invoices/transition";
import updateNumberSeries from "@/api/handlers/number-series/update";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import type { AuditEvent } from "@/api/lib/audit-log";
import {
  isNumberOnOtherInvoice,
  readTakenInvoiceNumbers,
} from "@/api/lib/billing/invoice-number";
import { INVOICE_NUMBER_DUPLICATE_REPAIR } from "@/api/lib/billing/invoice-number-duplicates";
import { NUMBER_ALLOCATION_OWNER_BACKFILL } from "@/api/lib/billing/number-allocation-owner-backfill";
import { allocateNumber } from "@/api/lib/billing/number-series";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { getPgErrorCode, PG_ERROR } from "@/api/lib/pg-error";
import {
  openGatedTestDatabase,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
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
import {
  installRecordingAnalytics,
  installRecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";

// timeout: each scenario seeds an organization, and one of them a thousand
// invoices, against the real engine
setDefaultTimeout(120_000);
const databaseUrl = process.env["DATABASE_URL"];
const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const RACES = 8;

if (!databaseUrl || !runPostgres) {
  describe.skip("taken invoice numbers (postgres)", () => {
    test("requires Postgres test gate and database URL", () => {
      expect(runPostgres && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("taken invoice numbers (postgres)", () => {
    const { db, cleanUp } = openGatedTestDatabase(databaseUrl);
    const orgIds: SafeId<"organization">[] = [];
    const userIds: SafeId<"user">[] = [];
    cleanUp(async () => {
      if (orgIds.length > 0) {
        await deleteOrganizationsForTest(db, orgIds);
      }
      if (userIds.length > 0) {
        await db.delete(user).where(inArray(user.id, userIds));
      }
    });

    /** Two matters the member works in, one they do not, and two sellers. */
    const seedFirm = async () => {
      const orgId = mintAuthProviderId<"organization">();
      const userId = mintAuthProviderId<"user">();
      const matter = createSafeId<"workspace">();
      const secondMatter = createSafeId<"workspace">();
      const hiddenMatter = createSafeId<"workspace">();
      const seller = createSafeId<"sellerProfile">();
      const otherSeller = createSafeId<"sellerProfile">();
      const series = createSafeId<"numberSeries">();
      const otherSeries = createSafeId<"numberSeries">();
      const sharedSeries = createSafeId<"numberSeries">();
      orgIds.push(orgId);
      userIds.push(userId);
      await db.insert(user).values({
        id: userId,
        name: "Taken numbers",
        email: `${userId}@example.test`,
        emailVerified: true,
      });
      await db.insert(organization).values({
        id: orgId,
        name: "Taken numbers",
        slug: orgId,
        createdAt: new Date(systemClock.now()),
      });
      await db.insert(member).values({
        id: mintAuthProviderIdValue(),
        organizationId: orgId,
        userId,
        role: "owner",
        createdAt: new Date(systemClock.now()),
      });
      await db.insert(featureEnrolments).values({
        organizationId: orgId,
        userId,
        featureId: "time-billing",
      });
      await db.insert(workspaces).values(
        [matter, secondMatter, hiddenMatter].map((id, index) => ({
          id,
          organizationId: orgId,
          name: `Matter ${String(index + 1)}`,
          reference: `M-${String(index + 1)}`,
        })),
      );
      await db.insert(workspaceMembers).values(
        [matter, secondMatter].map((workspaceId) => ({
          id: createSafeId<"workspaceMember">(),
          workspaceId,
          userId,
        })),
      );
      const scoped = createScopedDb(
        markRlsDatabase(db),
        [matter, secondMatter],
        orgId,
        userId,
      );
      await scoped(async (tx) => {
        await tx.insert(sellerProfiles).values(
          [seller, otherSeller].map((id) => ({
            id,
            organizationId: orgId,
            legalName: id,
            defaultCurrency: "EUR",
          })),
        );
        await tx.insert(numberSeries).values([
          {
            id: series,
            organizationId: orgId,
            sellerProfileId: seller,
            documentType: "invoice",
            name: "Invoices",
            pattern: "INV-{SEQ}",
            padding: 3,
            isDefault: true,
          },
          {
            id: otherSeries,
            organizationId: orgId,
            sellerProfileId: otherSeller,
            documentType: "invoice",
            name: "Other invoices",
            pattern: "OTHER-{SEQ}",
            padding: 3,
            isDefault: true,
          },
          {
            id: sharedSeries,
            organizationId: orgId,
            sellerProfileId: null,
            documentType: "advance",
            name: "Advances",
            pattern: "ADV-{SEQ}",
            padding: 3,
            isDefault: true,
          },
        ]);
      });
      return {
        orgId,
        userId,
        matter,
        secondMatter,
        hiddenMatter,
        seller,
        otherSeller,
        series,
        otherSeries,
        sharedSeries,
        scoped,
      };
    };
    type Firm = Awaited<ReturnType<typeof seedFirm>>;

    type SeedInvoiceOptions = {
      number: string | null;
      matter?: SafeId<"workspace">;
      seller?: SafeId<"sellerProfile">;
      documentType?: "invoice" | "advance" | "credit_note";
      /** When it was issued; a draft that never was without it. */
      issuedAt?: Date;
      /** Marked by the repair as a later invoice of a repeated number. */
      numberDuplicate?: boolean;
    };
    const invoiceRow = (
      firm: Firm,
      {
        number,
        matter = firm.matter,
        seller = firm.seller,
        documentType = "invoice",
        issuedAt,
        numberDuplicate = false,
      }: SeedInvoiceOptions,
    ) => ({
      id: createSafeId<"invoice">(),
      organizationId: firm.orgId,
      workspaceId: matter,
      sellerProfileId: seller,
      documentType,
      invoiceNumber: number,
      numberDuplicate,
      invoiceDate: "2026-10-02",
      currency: "EUR",
      ...(issuedAt === undefined
        ? {}
        : { status: INVOICE_STATUS.FINALIZED, finalizedAt: issuedAt }),
    });
    const seedInvoice = async (firm: Firm, options: SeedInvoiceOptions) => {
      const row = invoiceRow(firm, options);
      await db.insert(invoices).values(row);
      return row.id;
    };

    type TransitionOptions = {
      action?: "finalize" | "revert_to_draft";
      connection?: GatedTestDb;
      matter?: SafeId<"workspace">;
    };
    const transition = async (
      firm: Firm,
      invoiceId: SafeId<"invoice">,
      {
        action = "finalize",
        connection = db,
        matter = firm.matter,
      }: TransitionOptions = {},
    ) =>
      await transitionInvoice.handler(
        asTestRaw<Parameters<typeof transitionInvoice.handler>[0]>({
          params: { workspaceId: matter, invoiceId },
          workspaceId: matter,
          body: { action },
          safeDb: createSafeDb(
            markRlsDatabase(connection),
            [matter],
            firm.orgId,
            firm.userId,
          ),
          user: { id: firm.userId, email: `${firm.userId}@example.test` },
          memberRole: sessionMemberRole("owner"),
          session: { activeOrganizationId: firm.orgId },
          request: new Request(
            `https://example.test/v1/invoices/${matter}/${invoiceId}/transition`,
            { method: "POST" },
          ),
          route:
            "/v1/invoices/:workspaceId/:invoiceId/transition" satisfies ApiRoutePath,
          recordAuditEvent: auditRecorderDouble(),
        }),
      );

    const stored = async (id: SafeId<"invoice">) =>
      await db.query.invoices.findFirst({
        where: { id: { eq: id } },
        columns: {
          invoiceNumber: true,
          numberDuplicate: true,
          status: true,
          updatedAt: true,
        },
      });
    const numberOf = async (id: SafeId<"invoice">) =>
      (await stored(id))?.invoiceNumber;
    const counterOf = async (firm: Firm, seriesId: SafeId<"numberSeries">) =>
      await firm.scoped(
        async (tx) =>
          (
            await tx
              .select({ lastValue: numberSeriesCounters.lastValue })
              .from(numberSeriesCounters)
              .where(eq(numberSeriesCounters.seriesId, seriesId))
          ).at(0)?.lastValue,
      );
    const setCounter = async (
      firm: Firm,
      seriesId: SafeId<"numberSeries">,
      lastValue: number,
    ) =>
      await firm.scoped(
        async (tx) =>
          await tx
            .update(numberSeriesCounters)
            .set({ lastValue })
            .where(eq(numberSeriesCounters.seriesId, seriesId)),
      );
    const refusal = (code: string) => ({ code: 409, response: { code } });

    const pidOf = async (sql: SQL | ReservedSQL) =>
      (await sql<{ pid: number }[]>`select pg_backend_pid() as pid`).at(0)
        ?.pid ?? panic("The session has no process id");
    type RepairSession = {
      connection: Parameters<typeof INVOICE_NUMBER_DUPLICATE_REPAIR.repair>[0];
      pid: number;
    };
    const withRepairSession = async <T>(
      use: (session: RepairSession) => Promise<T>,
    ) =>
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const session = await openClient().sql.reserve();
        try {
          const connection = {
            query: async (
              statement: string,
              parameters: readonly unknown[] = [],
            ) => await session.unsafe<unknown[]>(statement, [...parameters]),
            execute: async (
              statement: string,
              parameters: readonly unknown[] = [],
            ) => {
              await session.unsafe(statement, [...parameters]);
            },
            release: async () => {
              await session.release();
            },
          };
          return await use({ connection, pid: await pidOf(session) });
        } finally {
          await session.release();
        }
      });
    const runRepair = async () =>
      await withRepairSession(
        async ({ connection }) =>
          await INVOICE_NUMBER_DUPLICATE_REPAIR.repair(connection),
      );
    const readCompletion = async () =>
      await withRepairSession(
        async ({ connection }) =>
          await INVOICE_NUMBER_DUPLICATE_REPAIR.readCompletion(connection),
      );

    const [numberIndex] = INVOICE_SELLER_NUMBER_UNIQUE_INDEXES;
    let indexDropped = false;
    const dropNumberIndex = async () => {
      indexDropped = true;
      await withRepairSession(async ({ connection }) => {
        await connection.execute(
          `DROP INDEX IF EXISTS public.${numberIndex.name}`,
        );
      });
    };
    /** Restores the index; the build fails if a repeat is left unmarked. */
    const buildNumberIndex = async () => {
      await withRepairSession(async ({ connection }) => {
        await connection.execute(numberIndex.createSql);
      });
      indexDropped = false;
    };
    // A test that failed before its build leaves the index to the next one.
    afterEach(async () => {
      if (!indexDropped) {
        return;
      }
      await dropNumberIndex();
      await runRepair();
      await buildNumberIndex();
    });

    type CorrectedPair = {
      originalId: SafeId<"invoice">;
      creditNoteId: SafeId<"invoice">;
    };
    /** Runs the repair of both beside an operation on the credit note. */
    const expectOneInvoiceHeld = async (
      { repair }: Pick<typeof INVOICE_NUMBER_DUPLICATE_REPAIR, "repair">,
      { originalId, creditNoteId }: CorrectedPair,
      whileItWaits: () => Promise<unknown> = async () => undefined,
    ) => {
      // The repair takes ids in order, so it reaches the original first.
      expect(originalId < creditNoteId).toBe(true);
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const observer = openClient().sql;
        const holder = openClient();
        const holdingPid = await pidOf(holder.sql);
        await withRepairSession(async ({ connection, pid: waitingPid }) => {
          const pending: Promise<unknown>[] = [];
          try {
            await holder.db.transaction(async (tx) => {
              const row = (id: SafeId<"invoice">) =>
                tx
                  .select({ id: invoices.id })
                  .from(invoices)
                  .where(eq(invoices.id, id));
              // The order of an operation on a credit note.
              await row(creditNoteId).for("update");
              pending.push(repair(connection));
              await waitForBlockedPid(observer, { waitingPid, holdingPid });
              expect(
                await row(originalId).for("update", { noWait: true }),
              ).toHaveLength(1);
              await whileItWaits();
            });
            expect(await Promise.all(pending)).toEqual([{ type: "complete" }]);
          } finally {
            await Promise.allSettled(pending);
          }
        });
      });
    };

    test("an issue waits for another one under its seller, and then sees its number", async () => {
      const firm = await seedFirm();
      const { secondMatter } = firm;
      const first = await seedInvoice(firm, { number: "WAIT-1" });
      const second = await seedInvoice(firm, {
        number: "wait-1",
        matter: secondMatter,
      });
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const observer = openClient().sql;
        const holder = openClient();
        const issuer = openClient();
        const pair = {
          waitingPid: await pidOf(issuer.sql),
          holdingPid: await pidOf(holder.sql),
        };
        const pending: ReturnType<typeof transition>[] = [];
        try {
          await createScopedDb(
            markRlsDatabase(holder.db),
            [firm.matter],
            firm.orgId,
            firm.userId,
          )(async (tx) => {
            // A shared lock: an issue that only shared the seller would pass.
            const held = await tx
              .select({ id: sellerProfiles.id })
              .from(sellerProfiles)
              .where(eq(sellerProfiles.id, firm.seller))
              .for("share");
            expect(held).toHaveLength(1);
            pending.push(
              transition(firm, second, {
                connection: issuer.db,
                matter: secondMatter,
              }),
            );
            await waitForBlockedPid(observer, pair);
            await tx
              .update(invoices)
              .set({
                status: INVOICE_STATUS.FINALIZED,
                finalizedAt: new Date("2026-10-01T10:00:00Z"),
              })
              .where(eq(invoices.id, first));
          });
          expect(await Promise.all(pending)).toMatchObject([
            refusal("invoice_number_taken"),
          ]);
        } finally {
          await Promise.allSettled(pending);
        }
      });
      expect(await stored(second)).toMatchObject({
        status: INVOICE_STATUS.DRAFT,
      });
    });

    test("an issue takes no number from a series that went to another seller while it waited", async () => {
      const firm = await seedFirm();
      const draft = await seedInvoice(firm, { number: null });
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const observer = openClient().sql;
        const editor = openClient();
        const issuer = openClient();
        const pair = {
          waitingPid: await pidOf(issuer.sql),
          holdingPid: await pidOf(editor.sql),
        };
        const pending: ReturnType<typeof transition>[] = [];
        try {
          await createScopedDb(
            markRlsDatabase(editor.db),
            [firm.matter],
            firm.orgId,
            firm.userId,
          )(async (tx) => {
            await tx
              .update(numberSeries)
              .set({ sellerProfileId: firm.otherSeller, isDefault: false })
              .where(eq(numberSeries.id, firm.series));
            pending.push(transition(firm, draft, { connection: issuer.db }));
            await waitForBlockedPid(observer, pair);
          });
          expect(await Promise.all(pending)).toMatchObject([
            refusal("conflict"),
          ]);
        } finally {
          await Promise.allSettled(pending);
        }
      });
      expect(await stored(draft)).toMatchObject({
        invoiceNumber: null,
        status: INVOICE_STATUS.DRAFT,
      });
    });

    type SetNextSequenceOptions = {
      connection: GatedTestDb;
      nextSequence: number;
      events: AuditEvent[];
    };
    const setNextSequence = async (
      firm: Firm,
      { connection, nextSequence, events }: SetNextSequenceOptions,
    ) =>
      await updateNumberSeries.handler(
        createTestHandlerContext<
          Parameters<typeof updateNumberSeries.handler>[0]
        >({
          params: { numberSeriesId: firm.series },
          body: { nextSequence },
          query: {},
          safeDb: createSafeDb(
            markRlsDatabase(connection),
            [],
            firm.orgId,
            firm.userId,
          ),
          scopedDb: NO_DB,
          audit: auditRecorderDouble((recorded) => {
            events.push(...recorded);
          }),
          user: { id: firm.userId },
          memberRole: sessionMemberRole("owner"),
          session: { activeOrganizationId: firm.orgId },
        }),
      );

    test("setting the next number waits for an issue that holds the series, and counts from what it left", async () => {
      const firm = await seedFirm();
      const draft = await seedInvoice(firm, { number: null });
      const events: AuditEvent[] = [];
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const observer = openClient().sql;
        const issuer = openClient();
        const editor = openClient();
        const pair = {
          waitingPid: await pidOf(editor.sql),
          holdingPid: await pidOf(issuer.sql),
        };
        const pending: ReturnType<typeof setNextSequence>[] = [];
        try {
          await createScopedDb(
            markRlsDatabase(issuer.db),
            [firm.matter],
            firm.orgId,
            firm.userId,
          )(async (tx) => {
            const given = await allocateNumber(
              tx,
              firm.series,
              new Date("2026-10-02T00:00:00Z"),
              { id: draft, sellerProfileId: firm.seller },
            );
            expect(given.unwrap().number).toBe("INV-001");
            pending.push(
              setNextSequence(firm, {
                connection: editor.db,
                nextSequence: 50,
                events,
              }),
            );
            await waitForBlockedPid(observer, pair);
          });
          expect(await Promise.all(pending)).toEqual([{ id: firm.series }]);
        } finally {
          await Promise.allSettled(pending);
        }
      });
      // Read before the wait, the old next number would be 1.
      expect(events).toMatchObject([
        { changes: { nextSequence: { old: 2, new: 50 } } },
      ]);
      expect(await counterOf(firm, firm.series)).toBe(49);
    });

    test("an issue and a new next number at once never lose each other", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const issuer = openClient().db;
        const editor = openClient().db;
        for (let race = 0; race < RACES; race += 1) {
          const firm = await seedFirm();
          const draft = await seedInvoice(firm, { number: null });
          const events: AuditEvent[] = [];
          const [issued, saved] = await Promise.all([
            transition(firm, draft, { connection: issuer }),
            setNextSequence(firm, {
              connection: editor,
              nextSequence: 50,
              events,
            }),
          ]);
          expect(issued).toEqual({ id: draft });
          expect(saved).toEqual({ id: firm.series });
          const issuedFirst = (await numberOf(draft)) === "INV-001";
          expect({
            number: await numberOf(draft),
            lastValue: await counterOf(firm, firm.series),
            changes: events.map(({ changes }) => changes),
          }).toEqual(
            issuedFirst
              ? {
                  number: "INV-001",
                  lastValue: 49,
                  changes: [{ nextSequence: { old: 2, new: 50 } }],
                }
              : {
                  number: "INV-050",
                  lastValue: 50,
                  changes: [{ nextSequence: { old: 1, new: 50 } }],
                },
          );
        }
      });
    });

    test("whether another invoice has a number is told only about an invoice the member can open", async () => {
      const firm = await seedFirm();
      const issuedAt = new Date("2026-10-01T10:00:00Z");
      const own = await seedInvoice(firm, { number: "SAME-1", issuedAt });
      const hidden = await seedInvoice(firm, {
        number: "same -1",
        matter: firm.hiddenMatter,
        issuedAt,
        numberDuplicate: true,
      });
      const alone = await seedInvoice(firm, { number: "ALONE-1", issuedAt });
      const ask = async (
        { orgId, userId }: Pick<Firm, "orgId" | "userId">,
        invoiceId: SafeId<"invoice">,
      ) =>
        await createScopedDb(
          markRlsDatabase(db),
          [firm.matter, firm.secondMatter],
          orgId,
          userId,
        )(async (tx) => await isNumberOnOtherInvoice(tx, invoiceId));
      expect(await ask(firm, own)).toBe(true);
      expect(await ask(firm, alone)).toBe(false);
      const stranger = await seedFirm();
      for (const refused of [
        { asker: firm, invoice: hidden },
        { asker: stranger, invoice: own },
        {
          asker: { orgId: firm.orgId, userId: stranger.userId },
          invoice: own,
        },
        { asker: firm, invoice: createSafeId<"invoice">() },
      ]) {
        const answer = ask(refused.asker, refused.invoice);
        expect(getPgErrorCode(await rejectionOf(answer))).toBe(
          PG_ERROR.INSUFFICIENT_PRIVILEGE,
        );
      }
    });

    test("a draft says before its issue whether its number is taken, also by a matter the member cannot open", async () => {
      const firm = await seedFirm();
      await seedInvoice(firm, {
        number: "HELD-1",
        matter: firm.hiddenMatter,
        issuedAt: new Date("2026-10-01T10:00:00Z"),
      });
      await seedInvoice(firm, {
        number: "DRAFTED-1",
        matter: firm.secondMatter,
      });
      const draftNumber = async (invoiceId: SafeId<"invoice">) => {
        const read = await readInvoiceById.handler(
          asTestRaw<Parameters<typeof readInvoiceById.handler>[0]>({
            params: { workspaceId: firm.matter, invoiceId },
            workspaceId: firm.matter,
            safeDb: createSafeDb(
              markRlsDatabase(db),
              [firm.matter],
              firm.orgId,
              firm.userId,
            ),
            user: { id: firm.userId, email: `${firm.userId}@example.test` },
            memberRole: sessionMemberRole("owner"),
            session: { activeOrganizationId: firm.orgId },
            request: new Request(
              `https://example.test/v1/invoices/${firm.matter}/${invoiceId}`,
            ),
            route:
              "/v1/invoices/:workspaceId/:invoiceId" satisfies ApiRoutePath,
          }),
        );
        return "draftNumber" in read
          ? read.draftNumber
          : panic(`Expected an invoice, got ${JSON.stringify(read)}`);
      };

      const typed = await seedInvoice(firm, { number: "held - 1" });
      expect(await draftNumber(typed)).toBe("taken");
      expect(await transition(firm, typed)).toMatchObject(
        refusal("invoice_number_taken"),
      );
      // Another draft holds no number yet.
      const free = await seedInvoice(firm, { number: "DRAFTED-1" });
      expect(await draftNumber(free)).toBe("available");
      expect(await transition(firm, free)).toHaveProperty("id");

      expect(await draftNumber(free)).toBeNull();
      expect(
        await draftNumber(await seedInvoice(firm, { number: null })),
      ).toBeNull();
      // Issued before, it keeps its number and is not asked again.
      expect(
        await transition(firm, free, { action: "revert_to_draft" }),
      ).toHaveProperty("id");
      expect(await draftNumber(free)).toBeNull();
    });

    test("the repair never holds an invoice while it waits for its credit note", async () => {
      await dropNumberIndex();
      const firm = await seedFirm();
      const day = (date: number) => new Date(Date.UTC(2026, 8, date));
      const earlierOriginal = await seedInvoice(firm, {
        number: "O1",
        matter: firm.secondMatter,
        issuedAt: day(1),
      });
      await db.insert(invoices).values({
        ...invoiceRow(firm, {
          number: "C1",
          documentType: "credit_note",
          matter: firm.secondMatter,
          issuedAt: day(1),
        }),
        originalInvoiceId: earlierOriginal,
      });
      const original = invoiceRow(firm, { number: "O1", issuedAt: day(2) });
      const creditNote = {
        ...invoiceRow(firm, {
          number: "C1",
          documentType: "credit_note",
          issuedAt: day(2),
        }),
        originalInvoiceId: original.id,
      };
      await db.insert(invoices).values(original);
      await db.insert(invoices).values(creditNote);
      await expectOneInvoiceHeld(INVOICE_NUMBER_DUPLICATE_REPAIR, {
        originalId: original.id,
        creditNoteId: creditNote.id,
      });
      expect(
        await Promise.all([original.id, creditNote.id].map(stored)),
      ).toMatchObject([{ numberDuplicate: true }, { numberDuplicate: true }]);
      await buildNumberIndex();
    });

    /** Links the numbers O2 and C2 while the credit note C2 is held. */
    const linkAllocatedPair = async (
      whileItWaits?: (firm: Firm) => Promise<unknown>,
    ) => {
      const firm = await seedFirm();
      const issuedAt = new Date(Date.UTC(2026, 8, 1));
      const originalId = await seedInvoice(firm, { number: "O2", issuedAt });
      const creditNote = {
        ...invoiceRow(firm, {
          number: "C2",
          documentType: "credit_note",
          issuedAt,
        }),
        originalInvoiceId: originalId,
      };
      await db.insert(invoices).values(creditNote);
      const allocated = [
        { documentType: "invoice", number: "O2" },
        { documentType: "credit_note", number: "C2" },
      ] as const;
      await firm.scoped(
        async (tx) =>
          await tx.insert(numberSeriesAllocations).values(
            allocated.map((allocation) => ({
              ...allocation,
              organizationId: firm.orgId,
              seriesId: firm.series,
              issuedAt,
            })),
          ),
      );
      await expectOneInvoiceHeld(
        NUMBER_ALLOCATION_OWNER_BACKFILL,
        { originalId, creditNoteId: creditNote.id },
        async () => await whileItWaits?.(firm),
      );
      const linked = await firm.scoped(
        async (tx) =>
          await tx
            .select({
              number: numberSeriesAllocations.number,
              invoiceId: numberSeriesAllocations.invoiceId,
            })
            .from(numberSeriesAllocations)
            .where(eq(numberSeriesAllocations.organizationId, firm.orgId)),
      );
      return {
        links: new Map(linked.map((row) => [row.number, row.invoiceId])),
        originalId,
        creditNoteId: creditNote.id,
      };
    };

    test("linking allocated numbers never holds an invoice while it waits for its credit note", async () => {
      const { links, originalId, creditNoteId } = await linkAllocatedPair();
      expect(links).toEqual(
        new Map([
          ["O2", originalId],
          ["C2", creditNoteId],
        ]),
      );
    });

    test("a number that a second invoice takes while the repair waits is linked to neither", async () => {
      const { links, originalId } = await linkAllocatedPair(
        async (firm) =>
          await seedInvoice(firm, { number: "C2", matter: firm.secondMatter }),
      );
      expect(links).toEqual(
        new Map([
          ["O2", originalId],
          ["C2", null],
        ]),
      );
    });

    test("an invoice that becomes the only one of its number while the repair waits stays unmarked, and the next is still marked", async () => {
      await dropNumberIndex();
      const firm = await seedFirm();
      const day = (date: number) => new Date(Date.UTC(2026, 8, date));
      const seedPair = async (number: string) => ({
        earlier: await seedInvoice(firm, {
          number,
          matter: firm.secondMatter,
          issuedAt: day(1),
        }),
        later: await seedInvoice(firm, { number, issuedAt: day(2) }),
      });
      const settled = await seedPair("SETTLED-1");
      const alone = await seedPair("ALONE-1");
      const repeated = await seedPair("REPEATED-1");
      const inOrder = [settled.later, alone.later, repeated.later];
      expect(inOrder.toSorted()).toEqual(inOrder);
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const observer = openClient().sql;
        const firstHolder = openClient();
        const firstHoldingPid = await pidOf(firstHolder.sql);
        const holder = openClient();
        const holdingPid = await pidOf(holder.sql);
        await withRepairSession(async ({ connection, pid: waitingPid }) => {
          const pending: Promise<unknown>[] = [];
          try {
            await holder.db.transaction(async (tx) => {
              await tx
                .select({ id: invoices.id })
                .from(invoices)
                .where(eq(invoices.id, alone.later))
                .for("update");
              // The first candidate is no longer one when its lock is free.
              await firstHolder.db.transaction(async (firstTx) => {
                await firstTx
                  .update(invoices)
                  .set({ numberDuplicate: true })
                  .where(eq(invoices.id, settled.later));
                pending.push(
                  INVOICE_NUMBER_DUPLICATE_REPAIR.repair(connection),
                );
                await waitForBlockedPid(observer, {
                  waitingPid,
                  holdingPid: firstHoldingPid,
                });
              });
              // The second loses its earlier one while its lock is awaited.
              await waitForBlockedPid(observer, { waitingPid, holdingPid });
              await db.delete(invoices).where(eq(invoices.id, alone.earlier));
            });
            expect(await Promise.all(pending)).toEqual([{ type: "complete" }]);
          } finally {
            await Promise.allSettled(pending);
          }
        });
      });
      expect(
        (await Promise.all(inOrder.map(stored))).map(
          (row) => row?.numberDuplicate,
        ),
      ).toEqual([true, false, true]);
      await buildNumberIndex();
    });

    test("one number typed in two matters is issued once, however close the two issues are", async () => {
      // Until the index is built, only the check under the seller's lock holds.
      await dropNumberIndex();
      const firm = await seedFirm();
      const { matter, secondMatter } = firm;
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const sessions = [openClient().db, openClient().db] as const;
        for (let race = 0; race < RACES; race += 1) {
          const drafts = await Promise.all(
            [matter, secondMatter].map(async (id) => ({
              matter: id,
              invoiceId: await seedInvoice(firm, {
                number: `TYPED-${String(race)}`,
                matter: id,
              }),
            })),
          );
          const outcomes = await Promise.all(
            drafts.map(
              async ({ invoiceId, matter: id }, index) =>
                await transition(firm, invoiceId, {
                  connection:
                    sessions[index] ?? panic("Expected a session per draft"),
                  matter: id,
                }),
            ),
          );
          expect(outcomes.filter((outcome) => "id" in outcome)).toHaveLength(1);
          expect(
            outcomes.filter((outcome) => !("id" in outcome)),
          ).toMatchObject([refusal("invoice_number_taken")]);
        }
      });
      await buildNumberIndex();
    });

    test.each([
      { from: "typed", number: "HELD-1", held: "HELD-1" },
      { from: "given by the series", number: null, held: "INV-001" },
    ])(
      "an issue the seller's number index refuses changes nothing, is reported once, and can be tried again: a number $from",
      async ({ number, held }) => {
        const firm = await seedFirm();
        const draft = await seedInvoice(firm, { number });
        const readState = async () => ({
          invoice: await stored(draft),
          counter: await counterOf(firm, firm.series),
          given: await db
            .select({ number: numberSeriesAllocations.number })
            .from(numberSeriesAllocations)
            .where(eq(numberSeriesAllocations.seriesId, firm.series)),
        });
        const before = await readState();
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const observer = openClient().sql;
          const holder = openClient();
          const issuer = openClient();
          const pair = {
            waitingPid: await pidOf(issuer.sql),
            holdingPid: await pidOf(holder.sql),
          };
          const analytics = installRecordingAnalytics();
          const logs = installRecordingLogger();
          const pending: ReturnType<typeof transition>[] = [];
          try {
            // Written past the seller's lock, so the issue cannot see it.
            await holder.db.transaction(async (tx) => {
              await tx.insert(invoices).values(
                invoiceRow(firm, {
                  number: held,
                  matter: firm.secondMatter,
                  issuedAt: new Date("2026-10-01T10:00:00Z"),
                }),
              );
              pending.push(transition(firm, draft, { connection: issuer.db }));
              await waitForBlockedPid(observer, pair);
            });
            // Tried again by itself it would find the number, now committed.
            expect(await Promise.all(pending)).toMatchObject([{ code: 500 }]);
            expect(
              logs
                .at("ERROR")
                .filter(({ message }) => message === "request.failed"),
            ).toHaveLength(1);
            expect(analytics.exceptions()).toHaveLength(1);
          } finally {
            await Promise.allSettled(pending);
            logs.restore();
            analytics.restore();
          }
        });
        expect(await readState()).toEqual(before);

        if (number === null) {
          expect(await transition(firm, draft)).toHaveProperty("id");
          expect(await numberOf(draft)).toBe("INV-002");
          return;
        }
        expect(await transition(firm, draft)).toMatchObject(
          refusal("invoice_number_taken"),
        );
        await db
          .update(invoices)
          .set({ invoiceNumber: "HELD-2" })
          .where(eq(invoices.id, draft));
        expect(await transition(firm, draft)).toHaveProperty("id");
      },
    );

    test("without any number index, a client's invoices issued at the same moment never share a number", async () => {
      const firm = await seedFirm();
      const clientId = createSafeId<"contact">();
      await firm.scoped(
        async (tx) =>
          await tx.insert(contacts).values({
            id: clientId,
            organizationId: firm.orgId,
            type: "organization",
            displayName: "Client",
          }),
      );
      await db
        .update(workspaces)
        .set({ clientId })
        .where(inArray(workspaces.id, [firm.matter, firm.secondMatter]));
      // Through one matter each: an issue also locks the matter it goes through.
      const matters = [firm.matter, firm.secondMatter] as const;
      const seedClientInvoice = async (number: string | null) => {
        const row = {
          ...invoiceRow(firm, { number }),
          workspaceId: null,
          clientId,
        };
        await db.insert(invoices).values(row);
        return row.id;
      };
      await dropNumberIndex();
      try {
        await withRepairSession(async ({ connection }) => {
          await connection.execute(
            "DROP INDEX IF EXISTS public.invoices_client_number_uidx",
          );
        });
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const sessions = [openClient().db, openClient().db] as const;
          const issueAtOnce = async (
            numbers: readonly [string | null, string | null],
          ) => {
            const ids = await Promise.all(numbers.map(seedClientInvoice));
            const outcomes = await Promise.all(
              ids.map(
                async (id, index) =>
                  await transition(firm, id, {
                    connection:
                      sessions[index] ?? panic("Expected a session per draft"),
                    matter:
                      matters[index] ?? panic("Expected a matter per draft"),
                  }),
              ),
            );
            return outcomes.map((outcome, index) => ({
              id: ids[index] ?? panic("Expected an invoice per outcome"),
              outcome,
              issued: "id" in outcome,
            }));
          };
          for (let race = 0; race < RACES; race += 1) {
            const typed = await issueAtOnce([
              `TYPED-${String(race)}`,
              `TYPED-${String(race)}`,
            ]);
            expect(typed.filter(({ issued }) => issued)).toHaveLength(1);
            expect(
              typed
                .filter(({ issued }) => !issued)
                .map(({ outcome }) => outcome),
            ).toMatchObject([refusal("invoice_number_taken")]);

            // Both numbers come from the seller's series.
            const given = await issueAtOnce([null, null]);
            expect(given.every(({ issued }) => issued)).toBe(true);
            const numbers = await Promise.all(
              given.map(async ({ id }) => await numberOf(id)),
            );
            expect(new Set(numbers).size).toBe(2);

            // One is typed as the very number the series gives next. Whichever
            // comes second gives way: it is refused, or steps over.
            const next = (await counterOf(firm, firm.series)) ?? 0;
            const mixed = await issueAtOnce([
              `INV-${String(next + 1).padStart(3, "0")}`,
              null,
            ]);
            const [typedNext, fromSeries] = mixed;
            expect(fromSeries?.issued).toBe(true);
            if (typedNext?.issued !== true) {
              expect(typedNext?.outcome).toMatchObject(
                refusal("invoice_number_taken"),
              );
            }
          }
          const issued = await db
            .select({ number: invoices.invoiceNumber })
            .from(invoices)
            .where(
              and(
                eq(invoices.sellerProfileId, firm.seller),
                eq(invoices.status, INVOICE_STATUS.FINALIZED),
              ),
            );
          expect(new Set(issued.map(({ number }) => number)).size).toBe(
            issued.length,
          );
        });
      } finally {
        // The refused drafts keep their numbers, which the client index forbids.
        await db.delete(invoices).where(eq(invoices.clientId, clientId));
        await withRepairSession(async ({ connection }) => {
          await connection.execute(
            "CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS invoices_client_number_uidx ON public.invoices USING btree (organization_id, client_id, invoice_number) WHERE workspace_id IS NULL",
          );
        });
      }
      await buildNumberIndex();
    });

    test("two credit notes of one invoice and its replacement are issued at once without a deadlock", async () => {
      const firm = await seedFirm();
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const sessions = [openClient().db, openClient().db, openClient().db];
        for (let race = 0; race < RACES; race += 1) {
          const original = await seedInvoice(firm, {
            number: `ORIGINAL-${String(race)}`,
            issuedAt: new Date("2026-10-01T10:00:00Z"),
          });
          const drafts = [
            {
              ...invoiceRow(firm, {
                number: `Credit ${String(race)}`,
                documentType: "credit_note",
              }),
              originalInvoiceId: original,
            },
            {
              ...invoiceRow(firm, {
                number: `CREDIT${String(race)}`,
                documentType: "credit_note",
              }),
              originalInvoiceId: original,
            },
            {
              ...invoiceRow(firm, { number: `REPLACEMENT-${String(race)}` }),
              correctsInvoiceId: original,
            },
          ];
          await db.insert(invoices).values(drafts);
          const [first, second, replacement] = await Promise.all(
            drafts.map(
              async ({ id }, index) =>
                await transition(firm, id, {
                  connection:
                    sessions[index] ?? panic("Expected a session per draft"),
                }),
            ),
          );
          const notes = [first, second].map(
            (outcome) => outcome ?? panic("Expected an outcome per note"),
          );
          expect(notes.filter((outcome) => "id" in outcome)).toHaveLength(1);
          expect(notes.filter((outcome) => !("id" in outcome))).toMatchObject([
            refusal("invoice_number_taken"),
          ]);
          // Which comes first is open; a deadlock or a timeout is neither.
          const issued = replacement ?? panic("Expected the replacement");
          if (!("id" in issued)) {
            expect(issued).toMatchObject(
              refusal("correction_credit_note_first"),
            );
          }
        }
      });
    });

    test("another organization learns nothing about a seller's numbers", async () => {
      const firm = await seedFirm();
      const stranger = await seedFirm();
      await seedInvoice(firm, {
        number: "SECRET-1",
        issuedAt: new Date("2026-10-01T10:00:00Z"),
      });
      const ask = async (
        organizationId: SafeId<"organization">,
        userId: SafeId<"user">,
      ) =>
        await createScopedDb(
          markRlsDatabase(db),
          [],
          organizationId,
          userId,
        )(
          async (tx) =>
            await readTakenInvoiceNumbers(tx, {
              sellerProfileId: firm.seller,
              documentType: "invoice",
              numbers: ["SECRET-1"],
            }),
        );
      expect([...(await ask(firm.orgId, firm.userId))]).toEqual(["SECRET-1"]);
      expect([...(await ask(stranger.orgId, stranger.userId))]).toEqual([]);
      expect(
        getPgErrorCode(await rejectionOf(ask(firm.orgId, stranger.userId))),
      ).toBe(PG_ERROR.INSUFFICIENT_PRIVILEGE);
    });

    test("a number is taken across case and white space, in matters the member cannot open too", async () => {
      const firm = await seedFirm();
      await seedInvoice(firm, {
        number: "Inv 2026-7",
        matter: firm.hiddenMatter,
        issuedAt: new Date("2026-10-01T10:00:00Z"),
      });
      const draft = await seedInvoice(firm, { number: "INV2026-7" });
      expect(await transition(firm, draft)).toMatchObject(
        refusal("invoice_number_taken"),
      );
      expect(await stored(draft)).toMatchObject({
        invoiceNumber: "INV2026-7",
        status: INVOICE_STATUS.DRAFT,
      });
    });

    test("another seller, another document type and a draft leave a number free", async () => {
      const firm = await seedFirm();
      const issuedAt = new Date("2026-10-01T10:00:00Z");
      await seedInvoice(firm, {
        number: "FREE-1",
        matter: firm.secondMatter,
        seller: firm.otherSeller,
        issuedAt,
      });
      await seedInvoice(firm, {
        number: "FREE-1",
        matter: firm.hiddenMatter,
        documentType: "advance",
        issuedAt,
      });
      const draft = await seedInvoice(firm, { number: "free-1" });
      await seedInvoice(firm, { number: "Free-1", matter: firm.secondMatter });
      expect(await transition(firm, draft)).toEqual({ id: draft });
    });

    test("an invoice issued before keeps its number when it is issued again", async () => {
      const firm = await seedFirm();
      const invoice = await seedInvoice(firm, { number: null });
      expect(await transition(firm, invoice)).toEqual({ id: invoice });
      expect(
        await transition(firm, invoice, { action: "revert_to_draft" }),
      ).toEqual({
        id: invoice,
      });
      // The number stays taken while its invoice is a draft again.
      const other = await seedInvoice(firm, {
        number: "inv-001",
        matter: firm.secondMatter,
      });
      expect(
        await transition(firm, other, { matter: firm.secondMatter }),
      ).toMatchObject(refusal("invoice_number_taken"));
      expect(await transition(firm, invoice)).toEqual({ id: invoice });
      expect(await numberOf(invoice)).toBe("INV-001");
    });

    test("a series steps over the numbers its seller already used", async () => {
      const firm = await seedFirm();
      const issuedAt = new Date("2026-10-01T10:00:00Z");
      await seedInvoice(firm, { number: "INV-001", issuedAt });
      await seedInvoice(firm, {
        number: "inv-002",
        matter: firm.hiddenMatter,
        issuedAt,
      });
      await seedInvoice(firm, { number: "INV-004", issuedAt });
      const drafts = [
        await seedInvoice(firm, { number: null }),
        await seedInvoice(firm, { number: null }),
      ];
      for (const draft of drafts) {
        expect(await transition(firm, draft)).toEqual({ id: draft });
      }
      expect(await Promise.all(drafts.map(numberOf))).toEqual([
        "INV-003",
        "INV-005",
      ]);
      expect(await counterOf(firm, firm.series)).toBe(5);
    });

    test("a counter set back in a series of two sellers reaches no number it gave", async () => {
      const firm = await seedFirm();
      const issue = async (seller: SafeId<"sellerProfile">) => {
        const id = await seedInvoice(firm, {
          number: null,
          seller,
          documentType: "advance",
        });
        expect(await transition(firm, id)).toEqual({ id });
        return await numberOf(id);
      };
      expect(await issue(firm.seller)).toBe("ADV-001");
      expect(await issue(firm.otherSeller)).toBe("ADV-002");
      expect(await issue(firm.otherSeller)).toBe("ADV-003");
      await setCounter(firm, firm.sharedSeries, 1);
      expect(await issue(firm.seller)).toBe("ADV-004");
    });

    test("a number another series gave is refused, not stepped over", async () => {
      const firm = await seedFirm();
      await firm.scoped(
        async (tx) =>
          await tx.insert(numberSeriesAllocations).values({
            organizationId: firm.orgId,
            seriesId: firm.otherSeries,
            documentType: "invoice",
            number: "INV-001",
            issuedAt: new Date("2026-10-01T10:00:00Z"),
          }),
      );
      const draft = await seedInvoice(firm, { number: null });
      expect(await transition(firm, draft)).toMatchObject(
        refusal("invoice_number_in_other_series"),
      );
      expect(await numberOf(draft)).toBeNull();
      expect(await counterOf(firm, firm.series)).toBeUndefined();
    });

    test("a series whose next thousand numbers are used asks for a typed one", async () => {
      const firm = await seedFirm();
      const issuedAt = new Date("2026-10-01T10:00:00Z");
      const used = Array.from({ length: 1000 }, (_, index) =>
        invoiceRow(firm, {
          number: `INV-${String(index + 1).padStart(3, "0")}`,
          issuedAt,
        }),
      );
      await db.insert(invoices).values(used);
      const draft = await seedInvoice(firm, { number: null });
      expect(await transition(firm, draft)).toMatchObject(
        refusal("invoice_series_numbers_taken"),
      );
      const last = used.at(-1) ?? panic("Expected the seeded invoices");
      await db.delete(invoices).where(eq(invoices.id, last.id));
      expect(await transition(firm, draft)).toEqual({ id: draft });
      expect(await numberOf(draft)).toBe("INV-1000");
    });

    test("the repair marks all but the earliest of a repeated number and changes nothing else", async () => {
      await dropNumberIndex();
      const firm = await seedFirm();
      const day = (date: number) => new Date(Date.UTC(2026, 8, date));
      const [third, first, second] = [
        await seedInvoice(firm, { number: "r 1", issuedAt: day(3) }),
        await seedInvoice(firm, {
          number: "R1",
          matter: firm.secondMatter,
          issuedAt: day(1),
        }),
        await seedInvoice(firm, {
          number: "R1",
          matter: firm.hiddenMatter,
          issuedAt: day(2),
        }),
      ];
      const draft = await seedInvoice(firm, { number: "R1" });
      const elsewhere = await seedInvoice(firm, {
        number: "r1",
        seller: firm.otherSeller,
        issuedAt: day(4),
      });
      const all = [first, second, third, draft, elsewhere];
      const read = async () => await Promise.all(all.map(stored));
      const before = await read();
      expect((await runRepair()).type).toBe("complete");
      const marked = await read();
      expect(marked).toEqual(
        before.map((row, index) => ({
          ...(row ?? panic("Expected the seeded invoice")),
          numberDuplicate: index === 1 || index === 2,
        })),
      );
      // Completion reads the rows: a duplicate an earlier release issues
      // between two runs is marked by the next.
      expect((await readCompletion()).type).toBe("complete");
      const late = await seedInvoice(firm, { number: "R 1", issuedAt: day(5) });
      expect((await readCompletion()).type).toBe("incomplete");
      expect((await runRepair()).type).toBe("complete");
      expect((await readCompletion()).type).toBe("complete");
      expect(await stored(late)).toMatchObject({ numberDuplicate: true });
      expect(await read()).toEqual(marked);
      // A marked invoice goes back to draft and is issued again as before.
      expect(
        await transition(firm, late, { action: "revert_to_draft" }),
      ).toEqual({ id: late });
      expect(await transition(firm, late)).toEqual({ id: late });
      expect(await stored(late)).toMatchObject({
        invoiceNumber: "R 1",
        numberDuplicate: true,
        status: INVOICE_STATUS.FINALIZED,
      });
      // A marked invoice still holds its number once the earliest is gone.
      await db.delete(invoices).where(eq(invoices.id, first));
      expect((await runRepair()).type).toBe("complete");
      await buildNumberIndex();
      const next = await seedInvoice(firm, {
        number: "R1",
        matter: firm.secondMatter,
      });
      expect(
        await transition(firm, next, { matter: firm.secondMatter }),
      ).toMatchObject(refusal("invoice_number_taken"));
    });
  });
}
