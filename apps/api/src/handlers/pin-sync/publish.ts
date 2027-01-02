import { Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";
import {
  MAX_PIN_BYTES,
  PIN_SALT_BYTES,
  pinCiphertext,
  pinResponse,
  snapshotKey,
} from "@stll/api-contract/pin-sync";

import { safeDbFromScoped } from "@/api/db/safe-db";
import { clipboardPinEnvelopes } from "@/api/db/schema";
import {
  ACCOUNT_ACCESS,
  createSafeBoundedPublicHandler,
  type SafeHandlerGenerator,
  safePublicHandlerResponseSchemasWithStatusText,
} from "@/api/lib/api-handlers";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { authorizeDesktopAccount } from "@/api/lib/business-registries/desktop/auth";
import { pinSnapshotKey } from "@/api/lib/content-encryption";
import { lockMemberAccessRow } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

import { readPinEnvelope, readPinSnapshot } from "./read";

// No clipboard access or group identifiers are needed to prepare a publication.
const saltSchema = v.pipe(
  v.string(),
  v.length(PIN_SALT_BYTES * 2),
  v.hexadecimal(),
);
const ciphertextSchema = v.pipe(
  pinCiphertext,
  v.check((value) => {
    const bytes = Buffer.from(value, "base64");
    return (
      bytes.length >= 29 &&
      bytes.length <= MAX_PIN_BYTES &&
      bytes.toString("base64") === value
    );
  }),
);
const envelopeFields = { salt: saltSchema, ciphertext: ciphertextSchema };
const change = v.variant("type", [
  v.strictObject({ type: v.literal("prepare") }),
  v.strictObject({ type: v.literal("receive") }),
  v.strictObject({ type: v.literal("remove") }),
  v.strictObject({
    type: v.literal("replace"),
    ...envelopeFields,
  }),
  v.strictObject({
    type: v.literal("sync"),
    expectedCiphertext: v.nullable(ciphertextSchema),
    next: v.nullable(v.strictObject(envelopeFields)),
  }),
]);

const reply = v.union([
  v.strictObject({ salt: saltSchema, key: snapshotKey }),
  pinResponse,
  v.strictObject({ saved: v.literal(true) }),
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
      response: safePublicHandlerResponseSchemasWithStatusText(reply),
    },
    async function* ({
      request,
      body,
    }): SafeHandlerGenerator<v.InferOutput<typeof reply>> {
      const { userId, organizationId, scopedDb } = yield* Result.await(
        authorize(request),
      );
      // Desktop credentials require a device proof. The phone uses the session GET.
      if (body.type === "prepare") {
        const salt = Buffer.from(
          crypto.getRandomValues(new Uint8Array(PIN_SALT_BYTES)),
        ).toString("hex");
        return Result.ok({
          salt,
          key: await pinSnapshotKey({ userId, organizationId }, salt),
        });
      }
      if (body.type === "receive") {
        const snapshot = yield* Result.await(
          safeDbFromScoped(scopedDb)(
            async (tx) => await readPinSnapshot(tx, { userId, organizationId }),
          ),
        );
        return Result.ok(snapshot);
      }
      const record = createAuditRecorder({
        userId,
        organizationId,
        workspaceId: null,
        request,
        server: null,
      });
      const outcome = yield* Result.await(
        safeDbFromScoped(scopedDb)(async (tx) => {
          // Serialize all publishers even when there is no envelope to lock.
          // Membership removal takes this row before deleting private data.
          const current = await lockMemberAccessRow({
            tx,
            organizationId,
            userId,
            mode: "update",
          });
          if (current === undefined) {
            return "forbidden" as const;
          }
          let next;
          switch (body.type) {
            case "sync": {
              const previous = await readPinEnvelope(tx, {
                userId,
                organizationId,
              });
              if ((previous?.ciphertext ?? null) !== body.expectedCiphertext) {
                return "stale" as const;
              }
              next = body.next;
              break;
            }
            case "replace":
              next = body;
              break;
            case "remove":
              next = null;
              break;
          }
          if (next === null) {
            await tx
              .delete(clipboardPinEnvelopes)
              .where(
                and(
                  eq(clipboardPinEnvelopes.organizationId, organizationId),
                  eq(clipboardPinEnvelopes.userId, userId),
                ),
              );
          } else {
            const ciphertext = Buffer.concat([
              Buffer.from(next.salt, "hex"),
              Buffer.from(next.ciphertext, "base64"),
            ]);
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
          }
          await record(tx, {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
            resourceId: userId,
            metadata: { settings: "personal-pin-sync", change: body.type },
          });
          return "saved" as const;
        }),
      );
      if (outcome === "stale") {
        return Result.err(
          new HandlerError({
            code: API_VERSION_CONFLICT_ERROR_CODE,
            status: 409,
            message: "Pin snapshot changed",
          }),
        );
      }
      if (outcome === "forbidden") {
        return Result.err(
          new HandlerError({ status: 403, message: "Membership required" }),
        );
      }
      return Result.ok({ saved: true } as const);
    },
  );

export default createPinPublisher();
