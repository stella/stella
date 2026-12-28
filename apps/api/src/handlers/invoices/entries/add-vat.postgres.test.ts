import { describe, expect, test } from "bun:test";
import { deepStrictEqual } from "node:assert";

import {
  type AddedWorkScenario,
  type AddedWorkVat,
  withAddedWorkWorkflow,
} from "@/api/tests/helpers/added-work-workflow";

import addEntries from "./add";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const VAT_PAYER = { country: "CZ", vatId: "CZ12345678", vatPayer: true };
const DOMESTIC_BUYER = { buyerCountry: "CZ", buyerVatId: null };

const DECIDED = [
  {
    title: "a seller that is not a VAT payer adds none",
    scenario: {
      seller: { country: "CZ", vatId: null, vatPayer: false },
      buyer: DOMESTIC_BUYER,
      taxableSupplyDate: "2026-01-31",
      draft: "hand_set_line",
    },
    vat: { vatRateBps: 0, vatTreatment: "not_vat_payer" },
  },
  {
    title: "a business client in another member state is reverse charged",
    scenario: {
      seller: VAT_PAYER,
      buyer: { buyerCountry: "DE", buyerVatId: "DE123456789" },
      taxableSupplyDate: "2026-01-31",
      draft: "hand_set_line",
    },
    vat: { vatRateBps: 0, vatTreatment: "reverse_charge" },
  },
  {
    title: "a draft without lines or a supply date uses its invoice date",
    scenario: {
      seller: VAT_PAYER,
      buyer: DOMESTIC_BUYER,
      taxableSupplyDate: null,
      draft: "no_lines",
    },
    vat: { vatRateBps: 2300, vatTreatment: "domestic_vat" },
  },
  {
    title: "an archived seller still decides the VAT of its draft",
    scenario: {
      seller: { ...VAT_PAYER, archivedAt: new Date("2026-02-03T09:00:00Z") },
      buyer: DOMESTIC_BUYER,
      taxableSupplyDate: "2026-01-31",
      draft: "no_lines",
    },
    vat: { vatRateBps: 2100, vatTreatment: "domestic_vat" },
  },
  {
    title: "work attached before invoice lines keeps its stored total",
    scenario: {
      seller: VAT_PAYER,
      buyer: DOMESTIC_BUYER,
      taxableSupplyDate: "2026-01-31",
      draft: "before_lines",
    },
    vat: { vatRateBps: 2100, vatTreatment: "domestic_vat" },
  },
] as const satisfies readonly {
  title: string;
  scenario: AddedWorkScenario;
  vat: AddedWorkVat;
}[];

if (!databaseUrl || !runPostgresTests) {
  describe.skip("VAT of work added to a draft (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("VAT of work added to a draft (postgres)", () => {
    for (const { title, scenario, vat } of DECIDED) {
      test(title, async () => {
        await withAddedWorkWorkflow(
          databaseUrl,
          async ({ input, read, before, billedAt }) => {
            const { success, after } = billedAt(vat);
            deepStrictEqual(await read(), before);
            deepStrictEqual(await addEntries.handler(input()), success);
            deepStrictEqual(await read(), after);
          },
          scenario,
        );
      });
    }
  });
}
