import { Result } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { entities, workspaces } from "@/api/db/schema";
import type { LinkMetadata } from "@/api/db/schema";
import { entityFileRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { createErrorCapture, detached } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { defaultVarcharSchema } from "@/api/lib/custom-schema";
import { allocateEntityStamp } from "@/api/lib/document-counter";
import { normalizeEntityName } from "@/api/lib/entities/entity-name";
import { lockWorkspacesForEntityCap } from "@/api/lib/entity-cap-lock";
import { insertEntityVersion } from "@/api/lib/entity-versions/insert-entity-version";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { flushEntitySearchRepairs } from "@/api/lib/search/projection-repair-flush";
import { enqueueEntitySearchRepairs } from "@/api/lib/search/projection-repair-queue";
import { flushSearchAfterCommit } from "@/api/lib/search/search-after-commit";

const clipBodySchema = v.object({
  title: defaultVarcharSchema,
  url: v.pipe(v.string(), v.minLength(1), v.maxLength(2048)),
  snippet: v.exactOptional(v.pipe(v.string(), v.maxLength(10_000))),
  citation: v.exactOptional(v.pipe(v.string(), v.maxLength(1000))),
  jurisdiction: v.exactOptional(v.pipe(v.string(), v.maxLength(128))),
  sourceType: v.exactOptional(v.pipe(v.string(), v.maxLength(64))),
});

export default createSafeHandler(
  {
    effect: "write",
    contract: "patch",
    description:
      "Save an external source as a link entity in the current matter: a " +
      "title and url, plus optional snippet, citation, jurisdiction, and " +
      "source type. No file is stored, only the reference and its metadata. " +
      "Refused once the matter holds its maximum number of entities.",
    body: clipBodySchema,
    permissions: { entity: ["create"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    realtime: entityFileRealtimeUpdates,
    mcp: {
      type: "capability",
      reason: "document_processing",
      consumesServices: false,
    },
  },
  async function* (ctx) {
    const {
      safeDb,
      workspaceId,
      user,
      recordAuditEvent,
      body: { title, url, snippet, citation, jurisdiction, sourceType },
    } = ctx;
    const name = normalizeEntityName(title);

    // Non-authoritative fast-fail: cheap, unlocked, avoids doing
    // metadata work for a request that's obviously over the limit.
    // The authoritative check is inside the write transaction below,
    // behind the workspace-row lock.
    const entityCount = yield* Result.await(
      safeDb((tx) =>
        tx.$count(entities, eq(entities.workspaceId, workspaceId)),
      ),
    );

    if (entityCount >= LIMITS.entitiesCount) {
      return Result.err(
        new HandlerError({ status: 400, message: "Entities limit reached" }),
      );
    }

    const metadata: LinkMetadata = {
      url,
      ...(snippet !== undefined && { snippet }),
      ...(citation !== undefined && { citation }),
      ...(jurisdiction !== undefined && { jurisdiction }),
      ...(sourceType !== undefined && { sourceType }),
    };

    const entityId = createSafeId<"entity">();
    const entityVersionId = createSafeId<"entityVersion">();

    const writeResult = yield* Result.await(
      safeDb(async (tx) => {
        // See `lockWorkspacesForEntityCap` for the canonical lock
        // order every entity-creating path follows (issue #1139).
        await lockWorkspacesForEntityCap(tx, [workspaceId]);

        const authoritativeEntityCount = await tx.$count(
          entities,
          eq(entities.workspaceId, workspaceId),
        );
        if (authoritativeEntityCount >= LIMITS.entitiesCount) {
          return { ok: false as const };
        }

        const entityStamp = await allocateEntityStamp(tx, workspaceId);

        await tx.insert(entities).values({
          id: entityId,
          workspaceId,
          kind: "link",
          name,
          metadata,
          createdBy: user.id,
          docSequence: entityStamp.docSequence,
        });

        await insertEntityVersion(tx, {
          id: entityVersionId,
          workspaceId,
          entityId,
          versionNumber: 1,
          stamp: entityStamp.stamp,
        });

        await tx
          .update(entities)
          .set({ currentVersionId: entityVersionId })
          .where(eq(entities.id, entityId));

        await tx
          .update(workspaces)
          .set({ lastActivityAt: new Date() })
          .where(eq(workspaces.id, workspaceId));

        await recordAuditEvent(tx, [
          {
            action: AUDIT_ACTION.CREATE,
            resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
            resourceId: entityId,
            changes: {
              created: {
                old: null,
                new: {
                  kind: "link",
                  name,
                  metadata,
                  currentVersionId: entityVersionId,
                },
              },
            },
          },
          {
            action: AUDIT_ACTION.CREATE,
            resourceType: AUDIT_RESOURCE_TYPE.ENTITY_VERSION,
            resourceId: entityVersionId,
            changes: {
              created: {
                old: null,
                new: {
                  entityId,
                  versionNumber: 1,
                },
              },
            },
          },
        ]);

        await enqueueEntitySearchRepairs(tx, [entityId]);

        return { ok: true as const };
      }),
    );

    if (!writeResult.ok) {
      return Result.err(
        new HandlerError({ status: 400, message: "Entities limit reached" }),
      );
    }

    flushSearchAfterCommit(() => {
      detached(
        async () =>
          flushEntitySearchRepairs([entityId]).catch(
            createErrorCapture(
              handlerErrorContext("clip.flushEntitySearchRepairs"),
            ),
          ),
        "entities-clip.flush-entity-search-repairs",
      );
    });

    return Result.ok({ entityId });
  },
);
