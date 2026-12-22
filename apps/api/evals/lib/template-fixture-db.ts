import { panic } from "better-result";

import type { ScopedDb } from "@/api/db/safe-db";
import { organizationSettings } from "@/api/db/schema";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";

// Both evaluations render in an organization with no registry credentials
// and no letterhead. Keep the production rendering defaults in force.
export const templateFixtureDb: ScopedDb = async (run) =>
  await run(
    transactionDouble({
      query: {
        businessRegistryCredentials: { findMany: () => [] },
      },
      select: () => ({
        from: (table: unknown) => {
          if (table !== organizationSettings) {
            return panic("Unexpected template evaluation query");
          }
          return { where: () => ({ limit: () => [] }) };
        },
      }),
    }),
  );
