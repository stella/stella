import { panic, Result } from "better-result";
import * as v from "valibot";

import { CATEGORY_NOT_FOUND_ERROR_CODE } from "@stll/api-contract/error";
import { CLAUSE_LANGUAGE_MAX_LENGTH } from "@stll/api-contract/limits";

import { resultTx, type SafeDb } from "@/api/db/safe-db";
import { clauses, clauseVersions } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { clauseRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { captureError } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { clauseBodySchema } from "@/api/lib/clauses/body-schema";
import { validateClauseBodyDirectives } from "@/api/lib/clauses/clause-directives";
import type { ClauseBody } from "@/api/lib/clauses/types";
import {
  defaultVarcharSchema,
  resourceIdSchema,
  withDescription,
} from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { authorizeOrganizationReplayWith } from "@/api/lib/idempotency/organization-replay-authorization";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";

import { lockClauseCapacity } from "./capacity";
import { normalizeClauseMetadata } from "./metadata";
import { updateSearchVector } from "./search-vector";

const createClauseBodySchema = v.object({
  title: withDescription(
    defaultVarcharSchema,
    "Clause title; required when creating",
  ),
  categoryId: v.exactOptional(resourceIdSchema("clauseCategory")),
  language: v.exactOptional(
    v.pipe(v.string(), v.maxLength(CLAUSE_LANGUAGE_MAX_LENGTH)),
  ),
  body: withDescription(
    clauseBodySchema,
    "Ordered clause body paragraphs; required when creating. Each paragraph " +
      "carries text and optional formatting.",
  ),
  description: v.exactOptional(v.pipe(v.string(), v.maxLength(2000))),
  usageNotes: v.exactOptional(v.pipe(v.string(), v.maxLength(2000))),
  metadata: v.exactOptional(
    v.pipe(v.record(v.string(), v.unknown()), v.maxEntries(64)),
  ),
});

type CreateClauseProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  body: {
    title: string;
    categoryId?: SafeId<"clauseCategory">;
    language?: string;
    body: ClauseBody;
    description?: string;
    usageNotes?: string;
    metadata?: Record<string, unknown>;
  };
  recordAuditEvent: AuditRecorder;
};

type RequireClauseCategoryOptions = {
  organizationId: SafeId<"organization">;
  categoryId: SafeId<"clauseCategory"> | undefined;
};

/** A new clause goes into a category of its organization, or into none. */
const requireClauseCategory = async (
  tx: Transaction,
  { organizationId, categoryId }: RequireClauseCategoryOptions,
): Promise<Result<void, HandlerError>> => {
  if (categoryId === undefined) {
    return Result.ok(undefined);
  }
  const category = await tx.query.clauseCategories.findFirst({
    where: {
      id: { eq: categoryId },
      organizationId: { eq: organizationId },
    },
    columns: { id: true },
  });
  return category === undefined
    ? Result.err(
        new HandlerError({
          status: 404,
          code: CATEGORY_NOT_FOUND_ERROR_CODE,
          message: "Category not found",
        }),
      )
    : Result.ok(undefined);
};

export const createClauseHandler = async function* ({
  safeDb,
  organizationId,
  userId,
  body,
  recordAuditEvent,
}: CreateClauseProps) {
  yield* validateClauseBodyDirectives(body.body);

  const clauseId = createSafeId<"clause">();
  const versionId = createSafeId<"clauseVersion">();

  const inserted = yield* Result.await(
    resultTx(safeDb, async (tx) => {
      const capacity = await lockClauseCapacity(tx, organizationId);
      if (capacity.isErr()) {
        return capacity;
      }
      const category = await requireClauseCategory(tx, {
        organizationId,
        categoryId: body.categoryId,
      });
      if (category.isErr()) {
        return category;
      }

      const [row] = await tx
        .insert(clauses)
        .values({
          id: clauseId,
          organizationId,
          categoryId: body.categoryId ?? null,
          title: body.title,
          description: body.description ?? null,
          usageNotes: body.usageNotes ?? null,
          language: body.language ?? null,
          body: body.body,
          metadata: normalizeClauseMetadata(body.metadata) ?? null,
          currentVersion: 1,
          createdBy: userId,
          updatedBy: userId,
        })
        .returning({
          id: clauses.id,
          title: clauses.title,
          categoryId: clauses.categoryId,
          currentVersion: clauses.currentVersion,
          createdAt: clauses.createdAt,
        });

      await tx.insert(clauseVersions).values({
        id: versionId,
        organizationId,
        clauseId,
        version: 1,
        body: body.body,
      });

      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.CREATE,
        resourceType: AUDIT_RESOURCE_TYPE.CLAUSE,
        resourceId: clauseId,
        changes: {
          created: {
            old: null,
            new: {
              title: body.title,
              categoryId: body.categoryId ?? null,
              language: body.language ?? null,
              currentVersion: 1,
            },
          },
        },
      });

      return Result.ok(row ?? panic("Failed to create clause"));
    }),
  );

  // Best-effort: if the search vector update fails the clause
  // is still persisted; it will be unsearchable until the next
  // update re-indexes it.
  const searchVectorResult = await updateSearchVector({
    safeDb,
    clauseId,
    title: body.title,
    description: body.description,
    body: body.body,
  });
  if (Result.isError(searchVectorResult)) {
    captureError(
      searchVectorResult.error,
      handlerErrorContext(
        "clauses.createClauseHandler.searchVectorResult_error",
        { clauseId },
      ),
    );
  }

  return Result.ok(inserted);
};

const config = {
  effect: "write",
  contract: "patch",
  idempotency: { type: "replay" },
  description:
    "Create a clause in the organization's clause library: a title and an " +
    "ordered body of paragraphs, plus optional category, language, " +
    "description, usage notes, and metadata. The clause starts at version 1 " +
    "with a matching version snapshot. Refused when the organization is at " +
    "its clause limit or the category does not exist.",
  permissions: { clause: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: clauseRealtimeUpdates,
  mcp: { type: "tool", name: "save_clause" },
  body: createClauseBodySchema,
} satisfies HandlerConfig;

const createClause = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, user, body, recordAuditEvent }) {
    return yield* createClauseHandler({
      safeDb,
      organizationId: session.activeOrganizationId,
      userId: user.id,
      body,
      recordAuditEvent,
    });
  },
  {
    // The metadata is kept as it is sent and names nothing that is read.
    authorize: authorizeOrganizationReplayWith(
      async ({ body, scopedDb, session }) =>
        await scopedDb(
          async (tx) =>
            await requireClauseCategory(tx, {
              organizationId: session.activeOrganizationId,
              categoryId: body.categoryId,
            }),
        ),
    ),
  },
);

export default createClause;
