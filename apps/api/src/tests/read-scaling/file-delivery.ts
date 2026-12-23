import { panic } from "better-result";
import { eq } from "drizzle-orm";

import { member, organization, user } from "@/api/db/auth-schema";
import { WORKSPACE_ACCESS_MODE } from "@/api/db/rls";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import type { CurrentMembershipScope } from "@/api/db/scoped";
import {
  createRedeemDeliveryEndpoint,
  redeemDeliveryEndpoint,
} from "@/api/handlers/files/redeem-delivery";
import { createResponseSet } from "@/api/http/context";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { issueFileDeliveryLink } from "@/api/lib/file-delivery/grant";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { applicationRoleDatabase } from "@/api/tests/helpers/test-transaction";

const STORAGE_URL = "https://storage.example.test/object";
const EXPIRY = "2099-01-01T00:00:00.000Z";
const ROUTE = "/v1/file-content/delivery/:grant";
const CREATED_AT = new Date("2026-12-01T09:00:00.000Z");
const CURRENT_MEMBERSHIP = {
  type: WORKSPACE_ACCESS_MODE.membership,
  serverValidatedWorkspaceIds: [],
} as const satisfies CurrentMembershipScope;

type FileDeliveryMeasurementOptions = {
  outstandingGrants: number;
  db: GatedTestDb;
};

export const fileDeliveryScalingScenario = {
  name: "redeeming a temporary file delivery grant",
  definition: redeemDeliveryEndpoint,
  measure: async ({
    outstandingGrants,
    db,
  }: FileDeliveryMeasurementOptions) => {
    const organizationId = mintAuthProviderId<"organization">();
    const userId = mintAuthProviderId<"user">();
    await db.insert(organization).values({
      id: organizationId,
      name: "File delivery scaling",
      slug: organizationId,
      createdAt: CREATED_AT,
    });
    await db.insert(user).values({
      id: userId,
      name: "File delivery reader",
      email: `${userId}@example.test`,
    });
    try {
      await db.insert(member).values({
        id: Bun.randomUUIDv7(),
        organizationId,
        userId,
        role: "owner",
        createdAt: CREATED_AT,
      });
      const links = await Promise.all(
        Array.from(
          { length: outstandingGrants },
          async (_, index) =>
            await issueFileDeliveryLink({
              url:
                index === 0 ? STORAGE_URL : `${STORAGE_URL}/${String(index)}`,
              expiresAt: EXPIRY,
              ownedFile: {
                organizationId,
                userId,
                rights: {
                  permissions: { workspace: ["read"] },
                  featureId: null,
                  scopes: ["stella:read"],
                },
                source: { type: "temporary", uploadId: Bun.randomUUIDv7() },
                fileName: "example.txt",
                contentType: "text/plain",
                sizeBytes: 1,
                sha256: "a".repeat(64),
              },
            }),
        ),
      );
      const link = (
        links.at(0) ?? panic("Expected a file delivery link")
      ).unwrap();
      const grant =
        new URL(link.downloadUrl).pathname.split("/").at(-1) ??
        panic("Expected a file delivery grant");
      const database = applicationRoleDatabase(markRlsDatabase(db));
      const endpoint = createRedeemDeliveryEndpoint({
        database: (grantee) =>
          createScopedDb(
            database,
            CURRENT_MEMBERSHIP,
            grantee.organizationId,
            grantee.userId,
          ),
      });

      return await runWithMeasuredQueryCounter(async (counter) => {
        const response = await endpoint.run({
          ctx: {
            request: new Request(link.downloadUrl),
            server: null,
            path: new URL(link.downloadUrl).pathname,
            route: ROUTE,
            routeEntry: undefined,
            params: { grant },
            query: {},
            set: createResponseSet(),
          },
          route: ROUTE,
          readBody: async () => await Promise.resolve(undefined),
        });
        if (
          !(response instanceof Response) ||
          response.status !== 302 ||
          response.headers.get("Location") !== STORAGE_URL
        ) {
          return panic(
            "Expected redemption to redirect to the signed destination",
          );
        }
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          responseBytes: Buffer.byteLength(
            JSON.stringify([...response.headers]),
          ),
          rows: 1,
        };
      });
    } finally {
      await deleteOrganizationsForTest(db, [organizationId]);
      await db.delete(user).where(eq(user.id, userId));
    }
  },
};
