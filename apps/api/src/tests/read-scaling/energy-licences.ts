import { panic, Result } from "better-result";

import businessRegistryEnergyLicences, {
  type createBusinessRegistryEnergyLicencesRoute,
} from "@/api/handlers/contacts/business-registries/energy-licences/list";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { HttpStatusResponse } from "@/api/http/status";
import { toSafeId } from "@/api/lib/branded-types";
import type { BusinessRegistryHit } from "@/api/lib/business-registries/dispatch";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

/** Licence details one call reads at most; a broader search is refused. */
const DETAILS_PER_CALL = 5;

// Placeholder licences; no holder is a real company.
const licenceAt = (index: number): BusinessRegistryHit => ({
  registry: "eru",
  id: String(119_900_000 + index),
  name: `Teplárna ${String(index)}`,
  legalForm: null,
  address: null,
  registryUrl: `https://example.test/detail.php?lic-id=${String(119_900_000 + index)}`,
});

/**
 * A facility search over registers of two sizes. The register answer is
 * replaced by one page of matches, so the measurement is the route's own
 * database work, which must not grow with the register.
 */
export const energyLicenceFacilityScalingScenario = {
  name: "Czech energy licence facility search",
  definition: businessRegistryEnergyLicences,
  measure: async (
    size: number,
    createRoute: typeof createBusinessRegistryEnergyLicencesRoute,
  ) => {
    const register = Array.from({ length: size }, (_, index) =>
      licenceAt(index),
    );
    const route = createRoute(
      async () =>
        await Promise.resolve(
          Result.ok({
            type: "search" as const,
            registry: "eru" as const,
            hits: register.slice(0, DETAILS_PER_CALL),
          }),
        ),
    );
    return await runWithMeasuredQueryCounter(async (counter) => {
      const response = await route.handler(
        asTestRaw<Parameters<typeof route.handler>[0]>({
          query: { city: "Lhotice" },
          user: { id: toSafeId<"user">("user_scaling") },
          session: {
            activeOrganizationId: toSafeId<"organization">("org_scaling"),
          },
          memberRole: sessionMemberRole("member"),
          request: new Request(
            "https://example.test/v1/contacts/business-registries/energy-licences?city=Lhotice",
          ),
          route:
            "/v1/contacts/business-registries/energy-licences" satisfies ApiRoutePath,
        }),
      );
      if (
        response instanceof HttpStatusResponse ||
        response.type !== "search"
      ) {
        return panic("Energy licence scaling requires a search page");
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(response)),
        rows: response.hits.length,
      };
    });
  },
};
