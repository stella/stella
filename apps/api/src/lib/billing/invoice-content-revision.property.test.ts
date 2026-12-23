import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  invoiceContentRevision,
  type StatedInvoice,
} from "@/api/lib/billing/invoice-content-revision";
import {
  INVOICE_DOCUMENT_COLUMNS,
  INVOICE_SELLER_COLUMNS,
} from "@/api/lib/billing/invoice-detail";
import { INVOICE_LINE_COLUMNS } from "@/api/lib/billing/invoice-lines";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

type Row = Record<string, unknown>;

/** Columns that place a row in the application and state nothing. */
const UNSTATED = {
  invoice: new Set([
    "id",
    "organizationId",
    "workspaceId",
    "clientId",
    "status",
    "paidAt",
  ]),
  seller: new Set(["defaultCurrency"]),
  lines: new Set(["releasedAt"]),
};

const COLUMNS = {
  invoice: [...Object.keys(INVOICE_DOCUMENT_COLUMNS), "vatAmount"],
  seller: Object.keys(INVOICE_SELLER_COLUMNS),
  lines: Object.keys(INVOICE_LINE_COLUMNS),
};

const valueArb = fc.oneof(
  fc.string(),
  fc.integer(),
  fc.boolean(),
  fc.constant(null),
);
const rowArb = (columns: readonly string[]): fc.Arbitrary<Row> =>
  fc.record(Object.fromEntries(columns.map((column) => [column, valueArb])));

const contentArb = fc.record({
  // An amount is stated on every invoice whose lines are its content.
  invoice: rowArb(COLUMNS.invoice).map((row): Row => ({
    ...row,
    netAmount: 0,
  })),
  seller: rowArb(COLUMNS.seller),
  lines: fc.uniqueArray(
    fc
      .tuple(rowArb(COLUMNS.lines), fc.uuid(), fc.string())
      .map(([row, id, name]): Row => ({ ...row, id, workspace: { name } })),
    { selector: ({ id }) => id, minLength: 1, maxLength: 6 },
  ),
  originalNumber: fc.option(fc.string()),
});
type Content = {
  invoice: Row;
  seller: Row;
  lines: Row[];
  originalNumber: string | null;
  matterName?: string;
};

const revisionOf = ({
  invoice,
  seller,
  lines,
  originalNumber,
  matterName = "Matter",
}: Content) =>
  invoiceContentRevision(
    asTestRaw<StatedInvoice>({
      ...invoice,
      lines,
      advanceDeductions: [],
      timeEntries: [],
      expenses: [],
      payments: [],
    }),
    {
      seller:
        asTestRaw<Parameters<typeof invoiceContentRevision>[1]["seller"]>(
          seller,
        ),
      originalNumber,
      matterName,
    },
  );

/** The same row, its columns read in the opposite order. */
const reversedColumns = (row: Row): Row =>
  Object.fromEntries(Object.entries(row).toReversed());

/** Another stored value than `value`. */
const changedValue = (value: unknown) => `${JSON.stringify(value)}-changed`;

describe("the content revision of an invoice", () => {
  test("is the same for the same content in any read order", () => {
    assertProperty(
      "invoice content revision ignores read order",
      fc.property(contentArb, (content) => {
        expect(
          revisionOf({
            ...content,
            invoice: reversedColumns(content.invoice),
            seller: reversedColumns(content.seller),
            lines: content.lines.map(reversedColumns).toReversed(),
          }),
        ).toBe(revisionOf(content));
      }),
    );
  });

  test("changes with any single stated value, and with no other", () => {
    assertProperty(
      "invoice content revision covers every stated value",
      fc.property(contentArb, (content) => {
        const revision = revisionOf(content);
        for (const column of COLUMNS.invoice) {
          const changed = {
            ...content.invoice,
            [column]: changedValue(content.invoice[column]),
          };
          expect(
            revisionOf({ ...content, invoice: changed }) === revision,
          ).toBe(UNSTATED.invoice.has(column));
        }
        for (const column of COLUMNS.seller) {
          const changed = {
            ...content.seller,
            [column]: changedValue(content.seller[column]),
          };
          expect(revisionOf({ ...content, seller: changed }) === revision).toBe(
            UNSTATED.seller.has(column),
          );
        }
        const [line = panic("A generated invoice has a line"), ...rest] =
          content.lines;
        for (const column of COLUMNS.lines) {
          const changed = { ...line, [column]: changedValue(line[column]) };
          expect(
            revisionOf({ ...content, lines: [changed, ...rest] }) === revision,
          ).toBe(UNSTATED.lines.has(column));
        }
        expect(revisionOf({ ...content, lines: rest })).not.toBe(revision);
        expect(
          revisionOf({
            ...content,
            originalNumber: `${content.originalNumber ?? ""}-changed`,
          }),
        ).not.toBe(revision);
      }),
    );
  });

  test("covers the matter's name where the work prints under it", () => {
    assertProperty(
      "invoice content revision covers a printed matter name",
      fc.property(contentArb, (content) => {
        const renamed = { ...content, matterName: "Renamed matter" };
        expect(revisionOf(renamed)).toBe(revisionOf(content));
        const unlined = {
          ...content,
          invoice: { ...content.invoice, netAmount: null },
        };
        expect(
          revisionOf({ ...unlined, matterName: "Renamed matter" }),
        ).not.toBe(revisionOf(unlined));
      }),
    );
  });
});
