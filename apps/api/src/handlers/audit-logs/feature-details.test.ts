/**
 * What a change to a feature's records was is shown only to someone who has
 * that feature. That the change happened, when and by whom stays visible.
 */

import { panic } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";
import * as v from "valibot";

import {
  AUDIT_CHANGES_STATUS,
  LEGAL_LIST_ITEM_OPERATION,
} from "@stll/api-contract/audit-log";
import { createTestState } from "@stll/test-state";

import type { SafeDb } from "@/api/db/safe-db";
import { auditLogs } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import type { AuditEvent } from "@/api/lib/audit-log";
import {
  LEGAL_LISTS_FEATURE_ID,
  LIST_VERIFICATION_FEATURE_ID,
} from "@/api/lib/feature-access/registry";
import type { FeatureId } from "@/api/lib/feature-access/registry";
import { buildFeatureAccessSnapshot } from "@/api/lib/feature-access/snapshot";
import { mapHandlerResult } from "@/api/mcp/capability-tools";
import { CAPABILITY_DISPATCH } from "@/api/mcp/generated/capability-dispatch/audit-logs.list";
import { RESEARCH_ADMIN_TOOL_SET } from "@/api/mcp/research-admin-tools";
import { isMcpEgressPlan } from "@/api/mcp/tool-types";
import { serializeToolResult } from "@/api/mcp/tool-utils";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { mcpToolHandler } from "@/api/tests/helpers/mcp-tool-args";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import exportAuditLogs from "./export";
import readAuditLogs from "./list";

const testState = createTestState({ file: import.meta.path, config: env });
const ids = createTestIds();
const TIME_BILLING_FEATURE_ID = "time-billing" satisfies FeatureId;
const CHANGES = { amount: { old: 100, new: 200 } };

const BILLING_RESOURCES = [
  AUDIT_RESOURCE_TYPE.BILLING_CODE,
  AUDIT_RESOURCE_TYPE.EXPENSE,
  AUDIT_RESOURCE_TYPE.INVOICE,
  AUDIT_RESOURCE_TYPE.NUMBER_SERIES,
  AUDIT_RESOURCE_TYPE.RATE_ENTRY,
  AUDIT_RESOURCE_TYPE.RATE_TABLE,
  AUDIT_RESOURCE_TYPE.SAVED_TIME_NARRATIVE,
  AUDIT_RESOURCE_TYPE.SELLER_PROFILE,
  AUDIT_RESOURCE_TYPE.TIME_DAILY_TARGET,
  AUDIT_RESOURCE_TYPE.TIME_ENTRY,
  AUDIT_RESOURCE_TYPE.TIME_TIMER,
  AUDIT_RESOURCE_TYPE.VAT_RATE,
] as const;
const VERIFICATION_OPERATIONS = [
  LEGAL_LIST_ITEM_OPERATION.factDetailsSet,
  LEGAL_LIST_ITEM_OPERATION.sourceVerificationChanged,
] as const;

const MATTER = "a matter's own change";
const LIST = LEGAL_LIST_ITEM_OPERATION.itemUpdated;

/** One recorded change per kind, and the id of what was changed. */
const RECORDED = new Map<string, string>(
  [MATTER, ...BILLING_RESOURCES, LIST, ...VERIFICATION_OPERATIONS].map(
    (name) => [name, Bun.randomUUIDv7()],
  ),
);
const idOf = (name: string) =>
  RECORDED.get(name) ?? panic(`${name} is not recorded`);

let database: TestDatabase;

const recorder = () =>
  createAuditRecorder({
    organizationId: ids.orgA,
    workspaceId: null,
    userId: ids.userAdmin,
    request: new Request("https://example.test/v1/audit-logs"),
    server: null,
  });

const change = { action: AUDIT_ACTION.UPDATE, changes: CHANGES };
const listItemChange = (
  operation: (typeof LEGAL_LIST_ITEM_OPERATION)[keyof typeof LEGAL_LIST_ITEM_OPERATION],
): AuditEvent => ({
  ...change,
  resourceType: AUDIT_RESOURCE_TYPE.LEGAL_LIST_ITEM,
  resourceId: idOf(operation),
  metadata: { operation },
});

// timeout: migrates and seeds the shared test database on a first run.
testState.beforeAll(async () => {
  testState.setConfig("FEATURE_TIME_BILLING", true);
  testState.setConfig("FEATURE_LEGAL_LISTS", true);
  database = await getTestDb();
  await setupRlsTestData(database, ids);
  await database.transaction(async (tx) => {
    await recorder()(tx, [
      {
        ...change,
        resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
        resourceId: idOf(MATTER),
      },
      ...BILLING_RESOURCES.map((resourceType) => ({
        ...change,
        resourceType,
        resourceId: idOf(resourceType),
      })),
      listItemChange(LIST),
      ...VERIFICATION_OPERATIONS.map(listItemChange),
    ]);
  });
}, 120_000);

afterAll(async () => {
  await database
    .delete(auditLogs)
    .where(inArray(auditLogs.organizationId, [ids.orgA]));
  await releaseTestDb();
});

/** An administrator of the organization who has these features. */
const reader = (features: readonly FeatureId[]) => {
  const caller = { organizationId: ids.orgA, userId: ids.userAdmin };
  return {
    ...caller,
    safeDb: asTestRaw<SafeDb>(
      createSafeDb(database, [ids.wsA1], ids.orgA, ids.userAdmin),
    ),
    featureAccessSnapshot: buildFeatureAccessSnapshot({
      ...caller,
      identity: { email: "administrator@example.test", emailVerified: true },
      enrolments: features.map((featureId) => ({ ...caller, featureId })),
      grants: Object.fromEntries(
        features.map((featureId) => [
          featureId,
          [{ type: "organization" as const, organizationId: ids.orgA }],
        ]),
      ),
    }),
  };
};
type Reader = ReturnType<typeof reader>;

/** Both read the same input: the list and its export. */
type ReadContext = Parameters<typeof readAuditLogs.handler>[0] &
  Parameters<typeof exportAuditLogs.handler>[0];

const handlerContext = ({
  featureAccessSnapshot,
  organizationId,
  safeDb,
  userId,
}: Reader) =>
  createTestHandlerContext<ReadContext>({
    audit: recorder(),
    featureAccessSnapshot,
    query: { limit: 100 },
    safeDb,
    scopedDb: NO_DB,
    session: { activeOrganizationId: organizationId },
    set: { headers: {} },
    user: { id: userId },
  });

const pageSchema = v.object({
  items: v.array(
    v.object({
      resourceId: v.string(),
      userId: v.string(),
      changes: v.unknown(),
      changesStatus: v.string(),
    }),
  ),
});

type Shown = Map<string, { changes: unknown; status: string }>;

/** What an answer shows of each recorded change. */
const shownIn = (page: unknown): Shown => {
  const { items } = v.parse(pageSchema, page);
  return new Map(
    [...RECORDED].flatMap(([name, id]) =>
      items
        .filter(
          ({ resourceId, userId }) =>
            resourceId === id && userId === ids.userAdmin,
        )
        .map(({ changes, changesStatus: status }) => [
          name,
          { changes, status },
        ]),
    ),
  );
};

const readList = async (caller: Reader) =>
  shownIn(await readAuditLogs.handler(handlerContext(caller)));

const readExport = async (caller: Reader): Promise<Shown> => {
  const csv: unknown = await exportAuditLogs.handler(handlerContext(caller));
  if (typeof csv !== "string") {
    return panic("The export must answer with its text", { cause: csv });
  }
  return new Map(
    [...RECORDED].flatMap(([name, id]) => {
      // The two last columns: the change as quoted JSON, or nothing, and
      // whether it is shown.
      const [, json, status] =
        new RegExp(`,${id},(?:"(.*)")?,([a-z_]+)$`, "mu").exec(csv) ?? [];
      if (status === undefined) {
        return [];
      }
      const changes: unknown =
        json === undefined ? null : JSON.parse(json.replaceAll('""', '"'));
      return [[name, { changes, status }]];
    }),
  );
};

const readTool = async (caller: Reader) => {
  const result = await mcpToolHandler(
    RESEARCH_ADMIN_TOOL_SET,
    "list_audit_log",
  )({
    args: { limit: 100 },
    context: asTestRaw<AuthorizedMcpRequestContext>({
      ...caller,
      memberRole: "owner",
      recordAuditEvent: recorder(),
    }),
  });
  if (isMcpEgressPlan(result)) {
    return panic("Audit reads return a tool result");
  }
  return shownIn(serializeToolResult(result).structuredContent);
};

const readCapability = async (caller: Reader) => {
  const { default: handler } =
    await CAPABILITY_DISPATCH["audit-logs.list"].load();
  // The generated entry must lead to the handler the application uses.
  expect(handler).toBe(readAuditLogs);
  const mapped = mapHandlerResult({
    id: "audit-logs.list",
    result: await readAuditLogs.handler(handlerContext(caller)),
  });
  if (!isMcpEgressPlan(mapped) || mapped.egress !== "structured") {
    return panic("Audit capabilities return structured results");
  }
  return shownIn(mapped.payload);
};

describe.each([
  { way: "the list", read: readList },
  { way: "the export", read: readExport },
  { way: "the assistant's tool", read: readTool },
  { way: "the generated tool", read: readCapability },
])("in $way", ({ read }) => {
  test.each<{
    has: string;
    features: FeatureId[];
    visible: readonly string[];
  }>([
    { has: "no feature", features: [], visible: [] },
    {
      has: "time and billing",
      features: [TIME_BILLING_FEATURE_ID],
      visible: BILLING_RESOURCES,
    },
    { has: "lists", features: [LEGAL_LISTS_FEATURE_ID], visible: [LIST] },
    {
      has: "lists and their verification",
      features: [LEGAL_LISTS_FEATURE_ID, LIST_VERIFICATION_FEATURE_ID],
      visible: [LIST, ...VERIFICATION_OPERATIONS],
    },
  ])(
    "someone with $has sees what changed only there",
    async ({ features, visible }) => {
      const open = new Set([MATTER, ...visible]);
      expect(await read(reader(features))).toEqual(
        new Map(
          [...RECORDED.keys()].map((name) => [
            name,
            open.has(name)
              ? { changes: CHANGES, status: AUDIT_CHANGES_STATUS.visible }
              : {
                  changes: null,
                  status: AUDIT_CHANGES_STATUS.featureUnavailable,
                },
          ]),
        ),
      );
    },
  );
});
