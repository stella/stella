import { expect, test } from "bun:test";

import { E_INVOICE_TOTAL_FIELDS } from "@stll/api-contract/e-invoice-codes";
import { UI_LOCALES } from "@stll/locales";

import { CATALOGS } from "./catalogs";
import { at, webCatalog } from "./test-support/web-catalog";

test.each(UI_LOCALES)(
  "invoice totals have the same labels on mobile and web (%s)",
  (locale) => {
    const web = webCatalog(locale);
    const mobile = CATALOGS[locale].eInvoice;
    for (const [, label] of E_INVOICE_TOTAL_FIELDS) {
      expect(at(web, ["eInvoice", label])).toBe(mobile[label]);
    }
  },
);
