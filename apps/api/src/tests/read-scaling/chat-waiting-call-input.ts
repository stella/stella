import type { SafeDb } from "@/api/db/safe-db";
import getWaitingCallInput from "@/api/handlers/chat/waiting-call-input";
import { readWaitingCallInput } from "@/api/lib/chat/waiting-call-inputs";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";

type ChatWaitingCallInputFixture = {
  /** The member's own scoped connection. */
  safeDb: SafeDb;
  call: Parameters<typeof readWaitingCallInput>[1];
};

/** One waiting call is read by its thread and id in one statement: nothing it
 *  reads or answers grows with the turn's other calls. */
export const chatWaitingCallInputScalingScenario = {
  name: "chat waiting call input",
  definition: getWaitingCallInput,
  measure: async ({ safeDb, call }: ChatWaitingCallInputFixture) =>
    await runWithMeasuredQueryCounter(async (counter) => {
      const waiting = (await readWaitingCallInput(safeDb, call)).unwrap();
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(waiting)),
        rows: waiting === null ? 0 : 1,
      };
    }),
};
