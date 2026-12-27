import { panic } from "better-result";

import update from "@/api/handlers/rates/arrangement/update";
import { withArrangementWorkflow } from "@/api/tests/helpers/arrangement-workflow";
import { testRefusesStaleWrite } from "@/api/tests/helpers/stale-write-proof";

testRefusesStaleWrite(
  update,
  "a billing configuration uses the revision read before editing",
  async (verify, databaseUrl) => {
    await withArrangementWorkflow(databaseUrl, async ({ read, input }) => {
      await verify({
        conflict: "billing_arrangement_stale",
        read,
        countWrites: async () => (await read()).events.length,
        open: async () => {
          const { configuration } = await read();
          if (!("arrangement" in configuration)) {
            return panic("Cannot read the arrangement");
          }
          return configuration.arrangement?.revision ?? 0;
        },
        write: async (value, revision) =>
          await update.handler({
            ...input(revision),
            body: {
              mode: "flat_fee",
              currency: "EUR",
              flatFeeAmount:
                1000 + revision * 100 + (value === "two of two" ? 1 : 0),
              revision,
            },
          }),
      });
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
