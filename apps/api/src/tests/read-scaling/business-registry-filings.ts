import { panic, Result } from "better-result";

import businessRegistryFilings, {
  type createBusinessRegistryFilingsRoute,
} from "@/api/handlers/contacts/business-registries/filings/list";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { HttpStatusResponse } from "@/api/http/status";
import { toSafeId } from "@/api/lib/branded-types";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const ICO = "99000008";

// Placeholder filings in the register's shape; none names a real company.
const filingsOf = (size: number) =>
  Array.from({ length: size }, (_, index) => ({
    id: `cz-sbirka:${String(90_000_000 + index)}:10001:70001`,
    reference: `B 99999/SL${String(300 + index)}/MSPH`,
    types: ["výroční zpráva"],
    note: null,
    createdOn: null,
    receivedOn: null,
    filedOn: "2026-03-10",
    pages: 1,
    hasDigitalCopy: true,
    sourceUrl: `https://or.justice.cz/ias/ui/vypis-sl-detail?dokument=${String(90_000_000 + index)}&subjektId=10001&spis=70001`,
  }));

/**
 * A company's filing list at two sizes. The register answer is replaced, so
 * the measurement is the route's own work: one page of the list and no
 * database statement however long the company's list is.
 */
export const businessRegistryFilingsScalingScenario = {
  name: "Czech company filing list",
  definition: businessRegistryFilings,
  measure: async (
    size: number,
    createRoute: typeof createBusinessRegistryFilingsRoute,
  ) => {
    const filings = filingsOf(size);
    const route = createRoute({
      listSbirkaFilings: async () => await Promise.resolve(Result.ok(filings)),
    });
    return await runWithMeasuredQueryCounter(async (counter) => {
      const response = await route.handler(
        asTestRaw<Parameters<typeof route.handler>[0]>({
          query: { query: ICO },
          user: { id: toSafeId<"user">("user_scaling") },
          session: {
            activeOrganizationId: toSafeId<"organization">("org_scaling"),
          },
          memberRole: sessionMemberRole("member"),
          request: new Request(
            `https://example.test/v1/contacts/business-registries/filings?query=${ICO}`,
          ),
          route:
            "/v1/contacts/business-registries/filings" satisfies ApiRoutePath,
        }),
      );
      if (response instanceof HttpStatusResponse) {
        return panic("Filing list scaling requires a listed page");
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(response)),
        rows: response.filings.length,
      };
    });
  },
};
