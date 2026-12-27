import { beforeEach, describe, expect, test } from "bun:test";

import {
  AUDIT_CHANGES_STATUS,
  LEGAL_LIST_ITEM_OPERATION,
} from "@stll/api-contract/audit-log";
import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
} from "@/api/lib/audit-log.constants";
import { toSafeId } from "@/api/lib/branded-types";
import {
  createFeatureAccessSnapshot,
  decideFeatureAccess,
} from "@/api/lib/feature-access/policy";
import type { FeatureAccessSnapshot } from "@/api/lib/feature-access/policy";
import {
  FEATURE_REGISTRY,
  LEGAL_LISTS_FEATURE_ID,
  LIST_VERIFICATION_FEATURE_ID,
} from "@/api/lib/feature-access/registry";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

import readActivity from "./activity/list";

const testState = createTestState({ file: import.meta.path, config: env });
beforeEach(() => testState.setConfig("FEATURE_LEGAL_LISTS", true));
const principal = {
  organizationId: toSafeId<"organization">("org_test"),
  userId: toSafeId<"user">("user_test"),
};
const workspaceId = toSafeId<"workspace">(
  "00000000-0000-4000-8000-000000000001",
);
const listId = toSafeId<"legalList">("00000000-0000-4000-8000-000000000002");
const itemId = toSafeId<"entity">("00000000-0000-4000-8000-000000000003");
const createdAt = new Date("2026-07-16T12:00:00.000Z");
const changes = { confidence: { old: "low", new: "medium" } };
const snapshot = (enabled: boolean) => {
  const grants = {
    [LEGAL_LISTS_FEATURE_ID]: [
      {
        type: "organization" as const,
        organizationId: principal.organizationId,
      },
    ],
    ...(enabled
      ? {
          [LIST_VERIFICATION_FEATURE_ID]: [
            {
              type: "organization" as const,
              organizationId: principal.organizationId,
            },
          ],
        }
      : {}),
  };
  return createFeatureAccessSnapshot({
    ...principal,
    decisions: new Map(
      [LEGAL_LISTS_FEATURE_ID, LIST_VERIFICATION_FEATURE_ID].map(
        (featureId) => [
          featureId,
          decideFeatureAccess({
            ...principal,
            registry: FEATURE_REGISTRY,
            featureId,
            grants,
            user: { email: "reviewer@example.test", emailVerified: true },
            membership: true,
          }),
        ],
      ),
    ),
  });
};

const fixture = (
  featureAccessSnapshot: FeatureAccessSnapshot | undefined,
  operation: string | null,
) => {
  const chain = {
    from: () => chain,
    leftJoin: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: async () => [
      {
        id: toSafeId<"auditLog">("00000000-0000-4000-8000-000000000006"),
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.LEGAL_LIST_ITEM,
        performerName: "Reviewer",
        userName: "Reviewer",
        changes,
        metadata: operation === null ? null : { operation },
        createdAt,
        createdAtCursor: createdAt.toISOString(),
      },
    ],
  };
  const db = createScopedDbMock({
    query: {
      legalListItems: { findFirst: async () => ({ entityId: itemId }) },
    },
    select: () => chain,
  });
  return {
    context: {
      workspaceId,
      featureAccessSnapshot,
      safeDb: db.safeDb,
      scopedDb: NO_DB,
      audit: NO_AUDIT,
      query: {},
      params: { workspaceId, listId, itemEntityId: itemId },
    },
  };
};
describe("list activity verification details follow caller access", () => {
  for (const operation of [
    LEGAL_LIST_ITEM_OPERATION.factDetailsSet,
    LEGAL_LIST_ITEM_OPERATION.sourceVerificationChanged,
    LEGAL_LIST_ITEM_OPERATION.itemUpdated,
    null,
  ]) {
    for (const enrolled of [false, true]) {
      const visible =
        enrolled ||
        operation === LEGAL_LIST_ITEM_OPERATION.itemUpdated ||
        operation === null;
      test(`activity ${String(operation)} follows invitation ${enrolled}`, async () => {
        const f = fixture(snapshot(enrolled), operation);
        const result = await readActivity.handler(
          createTestHandlerContext<Parameters<typeof readActivity.handler>[0]>(
            f.context,
          ),
        );
        expect(result).toEqual(
          expect.objectContaining({
            items: [
              expect.objectContaining({
                action: AUDIT_ACTION.UPDATE,
                actorName: "Reviewer",
                createdAt,
                changesStatus: visible
                  ? AUDIT_CHANGES_STATUS.visible
                  : AUDIT_CHANGES_STATUS.featureUnavailable,
                changes: visible ? changes : null,
                operation: visible ? operation : null,
              }),
            ],
            nextCursor: null,
          }),
        );
      });
    }
  }
});
