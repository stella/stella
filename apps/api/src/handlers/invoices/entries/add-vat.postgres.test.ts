import {
  type AddedWorkScenario,
  ALREADY_BILLED_REFUSAL,
  withAddedWorkWorkflow,
} from "@/api/tests/helpers/added-work-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

import addEntries from "./add";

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
  vat: Parameters<
    Parameters<Parameters<typeof withAddedWorkWorkflow>[2]>[0]["billedAt"]
  >[0];
}[];

for (const { title, scenario, vat } of DECIDED) {
  testPostgresWriteWorkflow(
    addEntries,
    title,
    async (verify, databaseUrl) => {
      await withAddedWorkWorkflow(
        databaseUrl,
        scenario,
        async ({ input, read, before, billedAt }) => {
          await verify({
            read,
            before,
            refused: input("intern"),
            refusal: {
              code: 403,
              response: { code: "forbidden", message: "Forbidden" },
            },
            retry: () => input(),
            replay: ALREADY_BILLED_REFUSAL,
            ...billedAt(vat),
          });
        },
      );
    },
    "STELLA_RUN_POSTGRES_TESTS",
  );
}
