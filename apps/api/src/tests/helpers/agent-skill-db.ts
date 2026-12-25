import { panic } from "better-result";
import { desc, eq } from "drizzle-orm";

import type { roles } from "@stll/permissions";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import {
  agentSkillDrafts,
  agentSkillProposals,
  agentSkillRevisions,
  agentSkills,
} from "@/api/db/schema";
import type { AgentSkillOrigin, AgentSkillScope } from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { isHttpStatusResponse } from "@/api/http/status";
import { type SkillBinding, UNBOUND } from "@/api/lib/agent-skills/binding";
import { workingCopyVersion } from "@/api/lib/agent-skills/copy-version";
import type { AuditEvent } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { FeatureAccessSnapshot } from "@/api/lib/feature-access/policy";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/**
 * PGlite-backed handler contexts and rows for agent skill handler tests. Every
 * context runs its queries through the same RLS-scoped `safeDb` production
 * handlers receive.
 */

type SkillHandlerContextOptions = {
  testDb: TestDatabase;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  role?: keyof typeof roles;
  /** The matters the caller can open. */
  workspaceIds?: SafeId<"workspace">[];
  auditEvents?: AuditEvent[];
  featureAccessSnapshot?: FeatureAccessSnapshot;
  body?: unknown;
  params?: unknown;
  query?: unknown;
  /** Left out, the same caller's scope as `safeDb`. */
  scopedDb?: ScopedDb;
};

// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- the type parameter IS the API: callers pin the handler's own context type per call
export const skillHandlerContext = <TContext>({
  auditEvents = [],
  organizationId,
  role = "owner",
  testDb,
  userId,
  workspaceIds = [],
  ...fields
}: SkillHandlerContextOptions): TContext => {
  // Keeps the production delivery contract, so an audited download works.
  const recordAuditEvent = auditRecorderDouble((events) => {
    auditEvents.push(...events);
  });
  return createTestHandlerContext<TContext>({
    scopedDb: driverScopedDb(
      createScopedDb(testDb, workspaceIds, organizationId, userId),
    ),
    ...fields,
    memberRole: sessionMemberRole(role),
    audit: recordAuditEvent,
    safeDb: asTestRaw<SafeDb>(
      createSafeDb(testDb, workspaceIds, organizationId, userId),
    ),
    session: { activeOrganizationId: organizationId },
    user: { id: userId },
  });
};

type HandlerFailure = {
  code: number;
  message: string;
  refusal?: string;
};

/**
 * The status, message and refusal code of a handler result, or null when it
 * succeeded.
 */
export const handlerFailure = (result: unknown): HandlerFailure | null => {
  if (!isHttpStatusResponse(result)) {
    return null;
  }
  const response: unknown = result.response;
  if (typeof response !== "object" || response === null) {
    return { code: result.code, message: "" };
  }
  const message =
    "message" in response && typeof response.message === "string"
      ? response.message
      : "";
  return {
    code: result.code,
    message,
    ...("code" in response && typeof response.code === "string"
      ? { refusal: response.code }
      : {}),
  };
};

type InsertTestSkillOptions = {
  edit?: { updatedAt: Date; updatedBy: string | null } | undefined;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  scope?: AgentSkillScope;
  origin?: AgentSkillOrigin;
  binding?: SkillBinding;
  /** Edits of an unpublished skill write its own rows, not a draft. */
  publication?: (typeof agentSkills.$inferSelect)["publication"];
  slug?: string;
  name?: string;
  description?: string;
  body?: string;
  command?: string | null;
  contentHash?: string;
  sourceUrl?: string | null;
};

export const insertTestSkill = async (
  testDb: TestDatabase,
  {
    organizationId,
    userId,
    edit,
    scope = "private",
    origin = "authored",
    binding = UNBOUND,
    publication = "published",
    slug = `skill-${Bun.randomUUIDv7()}`,
    name = slug,
    description = "Agent skill test fixture",
    body = "Follow the fixture instructions.",
    command = null,
    contentHash = "0".repeat(64),
    sourceUrl = null,
  }: InsertTestSkillOptions,
): Promise<SafeId<"agentSkill">> => {
  const id = toSafeId<"agentSkill">(Bun.randomUUIDv7());
  await testDb.insert(agentSkills).values({
    id,
    organizationId,
    userId,
    scope,
    origin,
    ...binding,
    publication,
    slug,
    name,
    description,
    metadata: {},
    contentHash,
    body,
    enabled: publication === "published",
    ...edit,
    command,
    sourceUrl,
  });
  return id;
};

export const latestTestSkillRevisionId = async (
  testDb: TestDatabase,
  skillId: SafeId<"agentSkill">,
): Promise<SafeId<"agentSkillRevision">> => {
  const rows = await testDb
    .select({ id: agentSkillRevisions.id })
    .from(agentSkillRevisions)
    .where(eq(agentSkillRevisions.skillId, skillId))
    .orderBy(desc(agentSkillRevisions.revisionNumber))
    .limit(1);
  const row = rows.at(0);
  if (!row) {
    return panic("agent skill fixture has no revision");
  }
  return row.id;
};

/** The version an editor who has just read the skill holds. */
export const skillBase = async (db: TestDatabase, id: SafeId<"agentSkill">) => {
  const [row] = await db
    .select({
      draftWrites: agentSkillDrafts.copyWrites,
      skillWrites: agentSkills.copyWrites,
    })
    .from(agentSkills)
    .leftJoin(agentSkillDrafts, eq(agentSkillDrafts.skillId, agentSkills.id))
    .where(eq(agentSkills.id, id));
  return row === undefined
    ? panic("Missing skill fixture")
    : workingCopyVersion({
        draftWrites: row.draftWrites ?? 0,
        skillWrites: row.skillWrites,
      });
};

export const proposalBase = async (
  db: TestDatabase,
  id: SafeId<"agentSkillProposal">,
) => {
  const [row] = await db
    .select({ updatedAt: agentSkillProposals.updatedAt })
    .from(agentSkillProposals)
    .where(eq(agentSkillProposals.id, id));
  return row?.updatedAt.toISOString() ?? panic("Missing proposal fixture");
};
