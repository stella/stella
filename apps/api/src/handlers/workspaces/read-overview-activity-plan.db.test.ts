import type { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";

import { WORKSPACE_ACCESS_MODE } from "@/api/db/rls";
import { setScopedTransactionSettings } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import {
  createStatementLog,
  EARLIER_ENTRIES,
  measurePagesOfUnknownMatter,
  mintEarlierOrganizations,
} from "@/api/tests/helpers/activity-page-reads";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { createTestPglite } from "@/api/tests/pglite-test-db";
import { allRelations } from "@/api/tests/security/test-utils";

const TEST_TIMEOUT_MS = 120_000;

let client: PGlite;

// timeout: boots a database of its own, so the table starts empty
beforeEach(async () => {
  client = await createTestPglite();
  // The entries name users, matters and organizations that need no rows here.
  await client.exec("SET session_replication_role = replica");
}, TEST_TIMEOUT_MS);

afterEach(async () => {
  await client.close();
});

const createMatter = () => ({
  organizationId: mintAuthProviderId<"organization">(),
  userId: mintAuthProviderId<"user">(),
  workspaceId: createSafeId<"workspace">(),
});

// timeout: reads some two hundred pages while the table grows
test.each(Object.entries(EARLIER_ENTRIES))(
  "a page stays in the index of its own rows, earlier entries: %s",
  async (_name, earlier) => {
    const { statements, logger } = createStatementLog();
    const db = drizzle({ client, relations: allRelations, logger });
    const measured = await measurePagesOfUnknownMatter(
      {
        statements,
        execute: async (query) => await db.execute(query),
        inScope: async ({ organizationId, userId, workspaceId }, run) =>
          await db.transaction(async (tx) => {
            await setScopedTransactionSettings({
              tx,
              organizationId,
              userId,
              workspaceScope: {
                type: WORKSPACE_ACCESS_MODE.membership,
                serverValidatedWorkspaceIds: [workspaceId],
              },
              featureIds: [],
            });
            return await run(tx);
          }),
      },
      {
        matter: createMatter(),
        other: createMatter(),
        earlier,
        earlierOrganizationIds: mintEarlierOrganizations(earlier),
      },
    );
    expect(measured.pages).toBeGreaterThan(0);
    expect(measured.beyond).toEqual([]);
  },
  TEST_TIMEOUT_MS,
);
