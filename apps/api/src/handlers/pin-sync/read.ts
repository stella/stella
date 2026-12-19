import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import type * as v from "valibot";

import { pinResponse } from "@stll/api-contract/pin-sync";

import { clipboardPinEnvelopes } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  ACCOUNT_ACCESS,
  createSafeRootHandler,
  safeHandlerResponseSchemas,
} from "@/api/lib/api-handlers";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";

type Row = typeof clipboardPinEnvelopes.$inferSelect;
type Envelope = NonNullable<v.InferOutput<typeof pinResponse>["envelope"]>;
// The replacement timestamp is internal bookkeeping.
true satisfies UnprojectedColumns<Row, Envelope, "updatedAt"> extends never
  ? true
  : never;
true satisfies UnbackedProjectionKeys<Row, Envelope, "updatedAt"> extends never
  ? true
  : never;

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
    response: safeHandlerResponseSchemas(pinResponse),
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
