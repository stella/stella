import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { clipboardPinEnvelopes } from "@/api/db/schema";
import {
  ACCOUNT_ACCESS,
  createSafeRootHandler,
  safeHandlerResponseSchemas,
} from "@/api/lib/api-handlers";
import { userIdSchema } from "@/api/lib/custom-schema";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";

const envelope = v.strictObject({
  userId: userIdSchema,
  organizationId: v.string(),
  ciphertext: v.string(),
});

type Row = typeof clipboardPinEnvelopes.$inferSelect;
type Envelope = v.InferOutput<typeof envelope>;
// The replacement timestamp is internal bookkeeping.
true satisfies UnprojectedColumns<Row, Envelope, "updatedAt"> extends never
  ? true
  : never;
true satisfies UnbackedProjectionKeys<Row, Envelope, "updatedAt"> extends never
  ? true
  : never;

export default createSafeRootHandler(
  {
    effect: "read",
    contract: "patch",
    permissions: { workspace: ["read"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "internal", reason: "native_tool_ui" },
    access: "read",
    response: safeHandlerResponseSchemas(
      v.strictObject({ envelope: v.nullable(envelope) }),
    ),
  },
  async function* ({ safeDb, session, user }) {
    const organizationId = session.activeOrganizationId;
    const rows = yield* Result.await(
      safeDb(
        async (tx) =>
          await tx
            .select({ ciphertext: clipboardPinEnvelopes.ciphertext })
            .from(clipboardPinEnvelopes)
            .where(
              and(
                eq(clipboardPinEnvelopes.userId, user.id),
                eq(clipboardPinEnvelopes.organizationId, organizationId),
              ),
            )
            .limit(1),
      ),
    );
    const row = rows.at(0);
    return Result.ok({
      envelope:
        row === undefined
          ? null
          : {
              userId: user.id,
              organizationId,
              ciphertext: row.ciphertext.toString("base64"),
            },
    });
  },
);
