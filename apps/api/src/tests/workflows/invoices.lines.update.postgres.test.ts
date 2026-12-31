import { panic } from "better-result";
import { setSystemTime } from "bun:test";
import { and, eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import { invoiceLines, invoices } from "@/api/db/schema";
import updateLine from "@/api/handlers/invoices/lines/update";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withInvoiceWorkflow } from "@/api/tests/helpers/invoice-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateLine,
  "editing and resetting a draft line preserves its original work and replay leaves the line and totals unchanged",
  async (verify, databaseUrl) => {
    await withInvoiceWorkflow(
      databaseUrl,
      async ({
        context,
        workspaceId,
        userId,
        scopedRead,
        read,
        before,
        target,
        sibling,
      }) => {
        const line =
          target.lines.find((row) => row.timeEntryId === target.time.id) ??
          panic("Missing time line");
        const invoiceId = target.invoice.id;
        const input = (
          id: SafeId<"invoice">,
          body: Parameters<typeof updateLine.handler>[0]["body"],
        ) =>
          createTestHandlerContext<Parameters<typeof updateLine.handler>[0]>({
            ...context("PATCH", "owner", {
              invoiceId: id,
              child: { path: `/lines/${line.id}`, route: "/lines/:lineId" },
            }),
            params: { workspaceId, invoiceId: id, lineId: line.id },
            body: v.parse(updateLine.config.body, body),
          });
        // The database sets the invoice's version, so it is counted: a change
        // adds one, a refusal or a replay none.
        const versions: number[] = [];
        const readState = async () => {
          const state = await read();
          const rows = await scopedRead(
            async (tx) =>
              await tx
                .select({
                  description: invoiceLines.description,
                  quantity: invoiceLines.quantity,
                  unitPrice: invoiceLines.unitPrice,
                  netAmount: invoiceLines.netAmount,
                  recordedDescription: invoiceLines.recordedDescription,
                  recordedQuantity: invoiceLines.recordedQuantity,
                  recordedUnitPrice: invoiceLines.recordedUnitPrice,
                  recordedNetAmount: invoiceLines.recordedNetAmount,
                  updatedAt: invoiceLines.updatedAt,
                  invoiceUpdatedAt: invoices.updatedAt,
                })
                .from(invoiceLines)
                .innerJoin(invoices, eq(invoices.id, invoiceLines.invoiceId))
                .where(
                  and(
                    eq(invoiceLines.workspaceId, workspaceId),
                    eq(invoiceLines.id, line.id),
                    eq(invoices.id, invoiceId),
                  ),
                ),
          );
          return {
            ...state,
            details: rows.map(({ invoiceUpdatedAt, ...row }) => {
              const version = invoiceUpdatedAt.getTime();
              if (!versions.includes(version)) {
                versions.push(version);
              }
              return { ...row, invoiceChanges: versions.indexOf(version) };
            }),
          };
        };
        const original = {
          description: "Review lease",
          quantity: "1.0000",
          unitPrice: cents(12_000),
          netAmount: cents(12_000),
        };
        const recorded = {
          recordedDescription: original.description,
          recordedQuantity: original.quantity,
          recordedUnitPrice: original.unitPrice,
          recordedNetAmount: original.netAmount,
        };
        const update = {
          description: "Review revised lease",
          quantity: "1.50",
          unitPriceMinor: 10_000,
        };
        const receipt = (total: number) => {
          const amounts = {
            netAmountMinor: cents(total),
            vatAmountMinor: cents(0),
            grossAmountMinor: cents(total),
          };
          return {
            id: line.id,
            totals: {
              ...amounts,
              vatBreakdown: [
                { ...amounts, vatRateBps: 0, vatTreatment: "domestic_vat" },
              ],
            },
          };
        };
        const event = {
          action: AUDIT_ACTION.UPDATE,
          resourceId: invoiceId,
          userId,
        };
        const updatedAt = new Date("2026-01-03T10:00:00Z");
        let requestTime = updatedAt;
        try {
          await verify({
            read: readState,
            before: {
              ...before,
              details: [
                {
                  ...original,
                  recordedDescription: null,
                  recordedQuantity: null,
                  recordedUnitPrice: null,
                  recordedNetAmount: null,
                  updatedAt: target.seededAt,
                  invoiceChanges: 0,
                },
              ],
            },
            refused: input(sibling.invoice.id, update),
            refusal: {
              code: 404,
              response: { message: "Invoice line not found" },
            },
            retry: () => {
              setSystemTime(requestTime);
              requestTime = new Date("2026-01-03T10:05:00Z");
              return input(invoiceId, update);
            },
            replay: "same-success",
            success: receipt(16_500),
            after: {
              ...before,
              invoices: new Set([
                sibling.invoice,
                {
                  ...target.invoice,
                  netAmount: cents(16_500),
                  totalAmount: cents(16_500),
                },
              ]),
              lines: new Set(
                [...before.lines].map((row) =>
                  row.id === line.id
                    ? { ...row, grossAmount: cents(15_000) }
                    : row,
                ),
              ),
              details: [
                {
                  ...recorded,
                  description: update.description,
                  quantity: "1.5000",
                  unitPrice: cents(10_000),
                  netAmount: cents(15_000),
                  updatedAt,
                  invoiceChanges: 1,
                },
              ],
              events: new Set([event, { ...event }]),
            },
          });

          const reset = async () =>
            await updateLine.handler(
              input(invoiceId, { resetToRecorded: true }),
            );
          const resetAt = new Date("2026-01-03T10:10:00Z");
          setSystemTime(resetAt);
          deepStrictEqual(await reset(), receipt(13_500));
          const restored = {
            ...before,
            details: [
              {
                ...recorded,
                ...original,
                updatedAt: resetAt,
                invoiceChanges: 2,
              },
            ],
            events: new Set([event, { ...event }, { ...event }, { ...event }]),
          };
          deepStrictEqual(await readState(), restored);
          setSystemTime(new Date("2026-01-03T10:15:00Z"));
          deepStrictEqual(await reset(), receipt(13_500));
          deepStrictEqual(await readState(), restored);
        } finally {
          setSystemTime();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
