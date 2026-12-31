import { expect, test } from "bun:test";
import * as v from "valibot";

import {
  type BlockedInvoiceDocument,
  invoiceXmlRefusalSchema,
} from "./invoice-report";

test("invoice XML review accepts every listed number once per document", () => {
  const first = {
    invoiceId: "019ccc01-1111-7ee1-8555-123456789011",
    workspaceId: "019ccc01-1111-7ee1-8555-123456789021",
    number: "001",
    documentType: "invoice",
    sellerName: "Alfa s.r.o.",
  } satisfies BlockedInvoiceDocument;
  const second = {
    ...first,
    invoiceId: "019ccc01-1111-7ee1-8555-123456789012",
    sellerName: "Beta s.r.o.",
  };
  const legacy = {
    code: "invoice_report_import_unsupported",
    blockedInvoiceNumbers: ["001", "001"],
  };
  const accepts = (documents: readonly BlockedInvoiceDocument[]) =>
    v.safeParse(invoiceXmlRefusalSchema, {
      ...legacy,
      blockedInvoiceDocuments: documents,
    }).success;
  expect(v.safeParse(invoiceXmlRefusalSchema, legacy).success).toBe(true);
  expect(accepts([first, second])).toBe(true);
  expect(
    accepts([
      { ...first, reason: "reference" },
      { ...second, reason: "number" },
    ]),
  ).toBe(true);
  expect(
    v.safeParse(invoiceXmlRefusalSchema, {
      ...legacy,
      blockedInvoiceDocuments: [{ ...first, reason: "invalid" }, second],
    }).success,
  ).toBe(false);
  expect(accepts([first])).toBe(false);
  expect(accepts([first, first])).toBe(false);
  expect(accepts([first, { ...second, number: "002" }])).toBe(false);
});
