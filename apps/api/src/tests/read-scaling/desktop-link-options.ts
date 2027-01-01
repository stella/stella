import readLinkOptions from "@/api/handlers/desktop-registry/read-link-options";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

/**
 * The link options are built from configuration alone, so a read costs no
 * statements however much data the deployment holds.
 */
export const desktopLinkOptionsScalingScenario = {
  name: "desktop link options",
  definition: readLinkOptions,
  measure: async () =>
    await runWithMeasuredQueryCounter(async (counter) => {
      const response = await readLinkOptions.handler(
        asTestRaw<Parameters<typeof readLinkOptions.handler>[0]>({
          request: new Request(
            "https://example.test/v1/desktop-registry/link-options",
          ),
          route: "/v1/desktop-registry/link-options",
          set: { headers: {} },
        }),
      );
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(response)),
        rows: 1,
      };
    }),
};
