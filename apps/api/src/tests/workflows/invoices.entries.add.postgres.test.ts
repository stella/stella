import addEntries from "@/api/handlers/invoices/entries/add";
import {
  ALREADY_BILLED_REFUSAL,
  withAddedWorkWorkflow,
} from "@/api/tests/helpers/added-work-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  addEntries,
  "work added to a VAT payer's draft takes the rate in force on its supply date, once",
  async (verify, databaseUrl) => {
    await withAddedWorkWorkflow(
      databaseUrl,
      async ({ input, read, before, billedAt }) => {
        const { success, after } = billedAt({
          vatRateBps: 2100,
          vatTreatment: "domestic_vat",
        });
        await verify({
          read,
          before,
          refused: input("owner", "sellerless"),
          refusal: {
            code: 409,
            response: {
              code: "invoice_seller_profile_missing",
              message:
                "The invoice has no seller profile to decide the VAT from",
              hint: "Set sellerProfileId with invoices.update, then add the entries again; or add each one with invoices.lines.create and state its VAT.",
            },
          },
          retry: () => input(),
          replay: ALREADY_BILLED_REFUSAL,
          success,
          after,
        });
      },
      {
        seller: { country: "CZ", vatId: "CZ12345678", vatPayer: true },
        buyer: { buyerCountry: "CZ", buyerVatId: null },
        taxableSupplyDate: "2026-01-31",
        draft: "hand_set_line",
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
