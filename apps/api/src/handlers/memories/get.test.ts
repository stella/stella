import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import type { SafeDb } from "@/api/db/safe-db";
import getMemory from "@/api/handlers/memories/get";
import { toSafeId } from "@/api/lib/branded-types";
import {
  createFeatureAccessSnapshot,
  decideFeatureAccess,
} from "@/api/lib/feature-access/policy";
import {
  AI_MEMORY_FEATURE_ID,
  FEATURE_REGISTRY,
} from "@/api/lib/feature-access/registry";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const ORGANIZATION_ID = mintAuthProviderId<"organization">();
const USER_ID = mintAuthProviderId<"user">();
const OTHER_USER_ID = mintAuthProviderId<"user">();
const MEMORY_ID = toSafeId<"aiMemory">(Bun.randomUUIDv7());

const featureAccessSnapshot = createFeatureAccessSnapshot({
  organizationId: ORGANIZATION_ID,
  userId: USER_ID,
  decisions: new Map([
    [
      AI_MEMORY_FEATURE_ID,
      decideFeatureAccess({
        registry: FEATURE_REGISTRY,
        featureId: AI_MEMORY_FEATURE_ID,
        organizationId: ORGANIZATION_ID,
        userId: USER_ID,
        membership: true,
        user: { email: "member@example.test", emailVerified: true },
        grants: {
          [AI_MEMORY_FEATURE_ID]: [
            { type: "organization", organizationId: ORGANIZATION_ID },
          ],
        },
      }),
    ],
  ]),
});

const createContext = (rows: readonly Record<string, unknown>[]) => {
  const safeDb = asTestRaw<SafeDb>(async () => Result.ok([...rows]));
  return createTestHandlerContext<Parameters<typeof getMemory.handler>[0]>({
    audit: NO_AUDIT,
    db: NO_DB,
    featureAccessSnapshot,
    memberRole: sessionMemberRole("member"),
    params: { memoryId: MEMORY_ID },
    safeDb,
    scopedDb: NO_DB,
    session: {
      activeOrganizationId: ORGANIZATION_ID,
    },
    user: {
      email: "member@example.test",
      id: USER_ID,
    },
  });
};

describe("GET /v1/memories/:memoryId", () => {
  test("returns the projected memory when found", async () => {
    const now = new Date("2026-12-15T08:00:00.000Z");
    const result = await getMemory.handler(
      createContext([
        {
          id: MEMORY_ID,
          scope: "user",
          kind: "preference",
          content: "Use OSCOLA citations.",
          language: null,
          status: "active",
          pinned: false,
          source: "explicit",
          workspaceId: null,
          sourceDataWorkspaceIds: [],
          createdBy: USER_ID,
          createdAt: now,
          updatedAt: now,
        },
      ]),
    );

    expect(result).toMatchObject({
      id: MEMORY_ID,
      scope: "user",
      kind: "preference",
      content: "Use OSCOLA citations.",
      status: "active",
    });
  });

  test("returns 404 when memory is not found", async () => {
    const result = await getMemory.handler(createContext([]));
    expect(result).toMatchObject({ code: 404 });
  });

  test("returns 404 for another user's unapproved suggested memory", async () => {
    const now = new Date("2026-12-15T08:00:00.000Z");
    const result = await getMemory.handler(
      createContext([
        {
          id: MEMORY_ID,
          scope: "workspace",
          kind: "fact",
          content: "Unapproved draft",
          language: null,
          status: "suggested",
          pinned: false,
          source: "extracted",
          workspaceId: null,
          sourceDataWorkspaceIds: [],
          createdBy: OTHER_USER_ID,
          createdAt: now,
          updatedAt: now,
        },
      ]),
    );

    expect(result).toMatchObject({ code: 404 });
  });
});
