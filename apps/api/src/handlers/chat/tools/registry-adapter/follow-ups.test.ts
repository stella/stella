import { panic, Result } from "better-result";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { operators } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { TIME_ENTRY_ACTIVITY_GROUP } from "@stll/api-contract";
import { cents } from "@stll/money";

import type { Transaction } from "@/api/db/root";
import { BILLING_STATUS, invoices } from "@/api/db/schema";
import { resolveToolWorkspaceIds } from "@/api/handlers/chat/tools/authorized-workspace-ids";
import { toSafeId } from "@/api/lib/branded-types";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { containsRawUuid } from "@/api/lib/chat/uuid-mask";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  brandPersistedEntityId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import {
  invoiceDetailRowFixture,
  invoiceListRowFixture,
} from "@/api/tests/helpers/invoice-tool-fixtures";
import { installRecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import type { RecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import { enrolledTimeBillingSnapshot } from "@/api/tests/helpers/time-billing-enrolment";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

import { buildMcpContextFromChat } from "./mcp-chat-context";
import { runRegistryReadTool } from "./run-registry-tool";

// Every case here is a projection that must succeed, so the recorded sink is
// the assertion that no fail-closed refusal was reported behind the payload.
let analytics: RecordingAnalytics;

beforeEach(() => {
  analytics = installRecordingAnalytics();
});

afterEach(() => {
  analytics.restore();
});

const WS_UUID = "0dc54d0c-10d7-501d-897e-e801dbd0998c";
const ENTITY_UUID = "11111111-1111-4111-8111-111111111111";
const PROP_UUID = "22222222-2222-4222-8222-222222222222";
const FIELD_UUID = "33333333-3333-4333-8333-333333333333";
const TE_UUID = "55555555-5555-4555-8555-555555555555";
const INV_UUID = "66666666-6666-4666-8666-666666666666";

const buildContext = (tx: unknown): AuthorizedMcpRequestContext => {
  const { safeDb, scopedDb } = createScopedDbMock(tx);
  return authorizedMcpContextForTest(
    buildMcpContextFromChat({
      featureAccessSnapshot: enrolledTimeBillingSnapshot({
        organizationId: "org_1",
        userId: "user_1",
      }),
      memberRole: sessionMemberRole("owner"),
      organizationId: toSafeId<"organization">("org_1"),
      safeDb,
      scopedDb,
      toolWorkspaceIds: resolveToolWorkspaceIds({
        accessibleWorkspaceIds: [toSafeId<"workspace">(WS_UUID)],
        pinnedIds: [],
      }),
      workspaceStatusById: new Map([[WS_UUID, "active" as const]]),
      userId: toSafeId<"user">("user_1"),
      userEmail: "standard@example.test",
    }),
  );
};

const chainable = (rows: readonly unknown[]) => {
  const builder = {
    from: () => builder,
    where: () => builder,
    orderBy: () => builder,
    limit: async () => rows,
  };
  return builder;
};

describe("follow-up (b): read_document propertyId path", () => {
  test("hydrates fields[].propertyId to a property ref and entityId to its input ref", async () => {
    const refRegistry = createChatRefRegistry();
    const entityRef = refRegistry.toEntityRef({
      entityId: brandPersistedEntityId(ENTITY_UUID),
      workspaceId: brandPersistedWorkspaceId(WS_UUID),
    });

    const tx = {
      query: {
        entities: {
          findFirst: async () => ({
            workspaceId: WS_UUID,
            kind: "document",
            name: "Doc",
            extractedContent: null,
            // readEntityByIdHandler reads the current version's fields via the
            // `currentVersion` relation (folded into one tombstone-safe query).
            currentVersion: {
              createdAt: new Date("2026-01-01T00:00:00.000Z"),
              id: "ver_current",
              stamp: null,
              fields: [
                {
                  id: FIELD_UUID,
                  propertyId: PROP_UUID,
                  content: { version: 1, type: "text", value: "hello" },
                },
              ],
            },
            versions: [{ id: "ver_current" }],
          }),
        },
        entityVersions: {
          findFirst: async () => ({ id: "ver_current" }),
        },
        extractedContent: { findFirst: async () => null },
        organizationSettings: {
          findFirst: async () => ({ documentProcessingMode: "off" }),
        },
        searchDocuments: { findFirst: async () => null },
      },
    };

    const result = await runRegistryReadTool({
      args: { document_id: entityRef },
      context: buildContext(tx),
      refRegistry,
      toolName: "read_document",
    });

    expect(Result.isError(result)).toBe(false);
    const payload = result.unwrap();
    expect(payload).toMatchObject({
      documentId: entityRef,
      fields: [{ propertyId: "prop_1", id: FIELD_UUID }],
    });
    // The property UUID is gone; only the passthrough field-row id (a non-tenant
    // handle declared in passthroughIdPaths) remains UUID-shaped.
    expect(JSON.stringify(payload)).not.toContain(PROP_UUID);
    expect(analytics.exceptions()).toEqual([]);
  });
});

describe("follow-up (a): detail-mode workspace resolution from the fetched row", () => {
  test("list_time_entries by one id in full resolves the entry's entity ref", async () => {
    const refRegistry = createChatRefRegistry();
    const tx = {
      query: {
        timeEntries: { findFirst: async () => ({ workspaceId: WS_UUID }) },
      },
      select: () =>
        chainable([
          {
            id: TE_UUID,
            activityGroup: TIME_ENTRY_ACTIVITY_GROUP.CLIENT,
            entityId: ENTITY_UUID,
            entityReference: { type: "available", id: ENTITY_UUID },
            userId: null,
            dateWorked: "2026-01-01",
            durationMinutes: 60,
            billedMinutes: 60,
            rateAtEntry: 100,
            currency: "EUR",
            narrative: "work",
            narrativeLanguage: null,
            invoiceNarrative: null,
            billable: true,
            noCharge: false,
            status: "draft",
          },
        ]),
    };

    const result = await runRegistryReadTool({
      // No matter_id: the workspace is unknowable from args and must come from
      // the fetched row. Before the fix this failed closed at entry.entityId.
      args: { ids: [TE_UUID], detail: "full" },
      context: buildContext(tx),
      refRegistry,
      toolName: "list_time_entries",
    });

    expect(Result.isError(result)).toBe(false);
    const payload = result.unwrap();
    expect(payload).toMatchObject({
      entries: [{ entityId: "ent_1", workspaceId: "mat_1" }],
    });
    expect(JSON.stringify(payload)).not.toContain(ENTITY_UUID);
    expect(analytics.exceptions()).toEqual([]);
  });

  test.each(["derived", "explicit"] as const)(
    "list_invoices detail resolves scoped predicates and nested refs (%s matter)",
    async (matterSource) => {
      const refRegistry = createChatRefRegistry();
      const predicates: ReturnType<PgDialect["sqlToQuery"]>[] = [];
      const dialect = new PgDialect();
      const tx = {
        // The listing the full read's one record comes from.
        select: () =>
          chainable([
            invoiceListRowFixture({ id: INV_UUID, reference: "REF-1" }),
          ]),
        query: {
          invoices: {
            findFirst: async (
              options?: Parameters<
                Transaction["query"]["invoices"]["findFirst"]
              >[0],
            ) => {
              const where = options?.where;
              const predicate =
                typeof where === "object" ? where.RAW : undefined;
              if (typeof predicate !== "function") {
                return panic(
                  "Invoice detail query omitted its scope predicate",
                );
              }
              const scope = predicate(invoices, operators);
              if (typeof scope === "symbol") {
                return panic("Invoice detail scope predicate must be SQL");
              }
              predicates.push(dialect.sqlToQuery(scope));
              return invoiceDetailRowFixture({
                id: toSafeId<"invoice">(INV_UUID),
                workspaceId: toSafeId<"workspace">(WS_UUID),
                invoiceNumber: "INV-1",
                reference: "REF-1",
                dueDate: "2026-02-01",
                totalAmount: cents(1000),
                timeEntries: [
                  {
                    id: toSafeId<"timeEntry">(TE_UUID),
                    workspaceId: toSafeId<"workspace">(WS_UUID),
                    workItemId: toSafeId<"entity">(ENTITY_UUID),
                    workItemReference: {
                      type: "available",
                      id: toSafeId<"entity">(ENTITY_UUID),
                    },
                    dateWorked: "2026-01-01",
                    billedMinutes: 60,
                    rateAtEntry: cents(100),
                    currency: "EUR",
                    narrative: "work",
                    invoiceNarrative: null,
                    noCharge: false,
                    status: BILLING_STATUS.BILLED,
                    invoiceAttachment: "charged",
                    workItem: {
                      id: toSafeId<"entity">(ENTITY_UUID),
                      name: "Deed",
                    },
                  },
                ],
              });
            },
          },
        },
      };

      const result = await runRegistryReadTool({
        args: {
          ids: [INV_UUID],
          detail: "full",
          ...(matterSource === "explicit"
            ? {
                matter_id: refRegistry.toMatterRef(
                  toSafeId<"workspace">(WS_UUID),
                ),
              }
            : {}),
        },
        context: buildContext(tx),
        refRegistry,
        toolName: "list_invoices",
      });

      expect(predicates).toHaveLength(2);
      for (const predicate of predicates) {
        expect(predicate.sql).toContain("invoice_lines");
        expect(predicate.params).toContain(WS_UUID);
      }
      expect(Result.isError(result)).toBe(false);
      const payload = result.unwrap();
      expect(payload).toMatchObject({
        invoices: [
          {
            detail: {
              workspaceId: "mat_1",
              timeEntries: [{ entityId: "ent_1", entity: { id: "ent_1" } }],
            },
          },
        ],
      });
      const serialized = JSON.stringify(payload);
      // The entity/workspace tenant UUIDs are fully replaced by refs.
      expect(serialized).not.toContain(ENTITY_UUID);
      expect(serialized).not.toContain(WS_UUID);
      // Invoice/line-item handles stay (declared passthrough), so some UUIDs
      // legitimately remain in the payload.
      expect(containsRawUuid(payload)).toBe(true);
      expect(serialized).toContain(INV_UUID);
      expect(analytics.exceptions()).toEqual([]);
    },
  );
});
