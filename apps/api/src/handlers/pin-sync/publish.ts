import { Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { safeDbFromScoped } from "@/api/db/safe-db";
import { clipboardPinEnvelopes } from "@/api/db/schema";
import {
  ACCOUNT_ACCESS,
  createSafeBoundedPublicHandler,
  safePublicHandlerResponseSchemasWithStatusText,
} from "@/api/lib/api-handlers";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { authorizeDesktopAccount } from "@/api/lib/business-registries/desktop/auth";
import { lockMemberAccessRow } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

// The desktop owns the selection and encryption key. The server sees a
// single bounded envelope, with no group ids, source metadata or search.
const maxBytes = 65_536;
const change = v.variant("type", [
  v.strictObject({ type: v.literal("remove") }),
  v.strictObject({
    type: v.literal("replace"),
    ciphertext: v.pipe(
      v.string(),
      v.maxLength(4 * Math.ceil(maxBytes / 3)),
      v.base64(),
      v.check((value) => {
        const bytes = Buffer.from(value, "base64");
        return (
          bytes.length >= 29 &&
          bytes.length <= maxBytes &&
          bytes.toString("base64") === value
        );
      }),
    ),
  }),
]);

export const createPinPublisher = (
  authorize: typeof authorizeDesktopAccount = authorizeDesktopAccount,
) =>
  createSafeBoundedPublicHandler(
    {
      effect: "write",
      aggregateMutation: {
        type: "independent",
        reason:
          "Replaces or deletes one personal envelope under a membership row lock, with uniqueness enforced by its member key.",
      },
      contract: "patch",
      accountAccess: ACCOUNT_ACCESS.sandbox,
      mcp: { type: "internal", reason: "auth_plumbing" },
      cache: { kind: "none" },
      body: change,
      response: safePublicHandlerResponseSchemasWithStatusText(
        v.strictObject({ saved: v.literal(true) }),
      ),
    },
    async function* ({ request, body }) {
      const { userId, organizationId, scopedDb } = yield* Result.await(
        authorize(request),
      );
      const record = createAuditRecorder({
        userId,
        organizationId,
        workspaceId: null,
        request,
        server: null,
      });
      const applied = yield* Result.await(
        safeDbFromScoped(scopedDb)(async (tx) => {
          // Membership removal locks the same row before deleting private data.
          const current = await lockMemberAccessRow({
            tx,
            organizationId,
            userId,
            mode: "share",
          });
          if (current === undefined) {
            return false;
          }
          switch (body.type) {
            case "remove":
              await tx
                .delete(clipboardPinEnvelopes)
                .where(
                  and(
                    eq(clipboardPinEnvelopes.organizationId, organizationId),
                    eq(clipboardPinEnvelopes.userId, userId),
                  ),
                );
              break;
            case "replace": {
              const ciphertext = Buffer.from(body.ciphertext, "base64");
              await tx
                .insert(clipboardPinEnvelopes)
                .values({ userId, organizationId, ciphertext })
                .onConflictDoUpdate({
                  target: [
                    clipboardPinEnvelopes.organizationId,
                    clipboardPinEnvelopes.userId,
                  ],
                  set: { ciphertext, updatedAt: sql`clock_timestamp()` },
                });
              break;
            }
          }
          await record(tx, {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
            resourceId: userId,
            metadata: { settings: "personal-pin-sync", change: body.type },
          });
          return true;
        }),
      );
      if (!applied) {
        return Result.err(
          new HandlerError({ status: 403, message: "Membership required" }),
        );
      }
      return Result.ok({ saved: true } as const);
    },
  );

export default createPinPublisher();
