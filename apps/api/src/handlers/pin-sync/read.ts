import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import type * as v from "valibot";

import { PIN_SALT_BYTES, pinResponse } from "@stll/api-contract/pin-sync";

import { clipboardPinEnvelopes } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  ACCOUNT_ACCESS,
  createSafeRootHandler,
  safeHandlerResponseSchemas,
} from "@/api/lib/api-handlers";
import { pinSnapshotKey } from "@/api/lib/content-encryption";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";

type Row = typeof clipboardPinEnvelopes.$inferSelect;
// The response key is derived on demand, never a stored column.
type Envelope = Omit<
  NonNullable<v.InferOutput<typeof pinResponse>["envelope"]>,
  "key"
>;
// The replacement timestamp is internal bookkeeping.
true satisfies UnprojectedColumns<Row, Envelope, "updatedAt"> extends never
  ? true
  : never;
true satisfies UnbackedProjectionKeys<Row, Envelope, "updatedAt"> extends never
  ? true
  : never;

export const readPinEnvelope = async (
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
  return row === undefined
    ? null
    : {
        salt: row.ciphertext.subarray(0, PIN_SALT_BYTES).toString("hex"),
        ciphertext: row.ciphertext.subarray(PIN_SALT_BYTES).toString("base64"),
      };
};

export const readPinSnapshot = async (
  tx: Transaction,
  owner: Pick<Row, "userId" | "organizationId">,
) => {
  const envelope = await readPinEnvelope(tx, owner);
  return {
    envelope:
      envelope === null
        ? null
        : {
            userId: owner.userId,
            organizationId: owner.organizationId,
            key: await pinSnapshotKey(owner, envelope.salt),
            ciphertext: envelope.ciphertext,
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
