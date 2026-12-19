import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { clipboardPinEnvelopes } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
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

export const pinSnapshotSchema = v.strictObject({
  envelope: v.nullable(envelope),
});

export const readPinSnapshot = async (
  tx: Transaction,
  { userId, organizationId }: Pick<Row, "userId" | "organizationId">,
) => {
  const [row] = await tx
    .select({ ciphertext: clipboardPinEnvelopes.ciphertext })
    .from(clipboardPinEnvelopes)
    .where(
      and(
        eq(clipboardPinEnvelopes.userId, userId),
        eq(clipboardPinEnvelopes.organizationId, organizationId),
      ),
    )
    .limit(1);
  return {
    envelope:
      row === undefined
        ? null
        : {
            userId,
            organizationId,
            ciphertext: row.ciphertext.toString("base64"),
          },
  };
};

export default createSafeRootHandler(
  {
    effect: "read",
    contract: "patch",
    permissions: { workspace: ["read"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "internal", reason: "native_tool_ui" },
    access: "read",
    response: safeHandlerResponseSchemas(pinSnapshotSchema),
  },
  async function* ({ safeDb, session, user }) {
    const organizationId = session.activeOrganizationId;
    const snapshot = yield* Result.await(
      safeDb(
        async (tx) =>
          await readPinSnapshot(tx, { userId: user.id, organizationId }),
      ),
    );
    return Result.ok(snapshot);
  },
);
