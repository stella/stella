import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db";
import {
  mcpConnectorAuthorizationReviews,
  mcpConnectors,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import listMcpConnectors from "@/api/handlers/mcp-connectors/list-connectors";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import {
  getTestDb,
  releaseTestDb,
  withQueryLogger,
} from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const ISSUER = "https://authorization.example.test";

const ids = createTestIds();
const seeded: SafeId<"mcpConnector">[] = [];
let database: TestDatabase;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
  await setupRlsTestData(database, ids);
}, 120_000);

afterAll(async () => {
  // Connectors of the catalogue belong to every organization.
  await database.delete(mcpConnectors).where(inArray(mcpConnectors.id, seeded));
  await releaseTestDb();
});

const addConnector = async (
  changes: Partial<typeof mcpConnectors.$inferInsert> = {},
) => {
  const id = createSafeId<"mcpConnector">();
  seeded.push(id);
  await database.insert(mcpConnectors).values({
    id,
    organizationId: ids.orgA,
    slug: `connector-${id}`,
    displayName: "Register search",
    description: "",
    url: `https://tools.example.test/${id}`,
    authType: "oauth2",
    ...changes,
  });
  return id;
};

const waitForApproval = async (
  connectorId: SafeId<"mcpConnector">,
  organizationId: SafeId<"organization">,
) => {
  await database.insert(mcpConnectorAuthorizationReviews).values({
    connectorId,
    organizationId,
    observedIssuer: ISSUER,
    observedEndpointOrigins: [ISSUER],
    status: "needs_reapproval",
  });
};

test("each connector says whether its sign-in waits for the organization's own approval", async () => {
  const shared = { organizationId: null, isCurated: true };
  const waiting = await addConnector(shared);
  await waitForApproval(waiting, ids.orgA);
  // Only the other organization's administrators have to look at this one.
  const waitingElsewhere = await addConnector({
    ...shared,
    oauthIssuer: ISSUER,
  });
  await waitForApproval(waitingElsewhere, ids.orgB);
  const unconfigured = await addConnector();
  const withToken = await addConnector({ authType: "bearer" });
  await waitForApproval(withToken, ids.orgA);
  const foreign = await addConnector({ organizationId: ids.orgB });

  const connectorReads: string[] = [];
  const watched = withQueryLogger(database, {
    logQuery: (query) => {
      if (query.includes("mcp_connector")) {
        connectorReads.push(query);
      }
    },
  });
  const answer = await listMcpConnectors.handler(
    createTestHandlerContext<Parameters<typeof listMcpConnectors.handler>[0]>({
      audit: NO_AUDIT,
      safeDb: asTestRaw<SafeDb>(
        createSafeDb(watched, [], ids.orgA, ids.userA1),
      ),
      scopedDb: NO_DB,
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
    }),
  );
  if (!("connectors" in answer)) {
    panic("Expected a connector list response");
  }

  const listed = new Map(
    answer.connectors.map((row) => [
      row.id,
      { status: row.authorizationStatus, review: row.authorizationReview },
    ]),
  );
  const observed = { issuer: ISSUER, endpointOrigins: [ISSUER] };
  expect(listed.get(waiting)).toEqual({
    status: "needs_reapproval",
    review: observed,
  });
  expect(listed.get(waitingElsewhere)).toEqual({
    status: "approved",
    review: null,
  });
  expect(listed.get(unconfigured)).toEqual({
    status: "unconfigured",
    review: null,
  });
  expect(listed.get(withToken)).toEqual({
    status: "not_required",
    review: observed,
  });
  expect(listed.has(foreign)).toBe(false);
  // However many connectors there are, their approvals come with them.
  expect(connectorReads).toHaveLength(1);
});
