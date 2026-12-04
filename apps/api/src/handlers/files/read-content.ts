import { Result } from "better-result";
import * as v from "valibot";

import { Temporal } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db-types";
import type { TokenHandlerConfig, VerifyCaller } from "@/api/lib/api-handlers";
import { ACCOUNT_ACCESS, createSafeTokenHandler } from "@/api/lib/api-handlers";
import {
  deriveSigningKey,
  readRootSignedGrantKey,
} from "@/api/lib/auth/signing-keys";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  checkFileContentGrant,
  FILE_CONTENT_GRANT_MAX_LENGTH,
  FILE_CONTENT_GRANT_TTL_MS,
} from "@/api/lib/files/file-content-grant";
import {
  readFileContentHandler,
  readFilePartContentHandler,
} from "@/api/lib/files/read-file";
import { createRootMembershipScopedDb } from "@/api/lib/root-scoped-db";

const config = {
  effect: "unverified",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.sandbox,
  contentDelivery: {
    type: "public",
    reason:
      "Redeems a short-lived HMAC-bound grant that was audited when issued, reading under the grantee's current matter access and rechecking version liveness before reading storage.",
  },
  mcp: { type: "internal", reason: "upload_mechanics" },
  params: v.object({
    grant: v.pipe(v.string(), v.maxLength(FILE_CONTENT_GRANT_MAX_LENGTH)),
  }),
} satisfies TokenHandlerConfig;

/** Opens the grantee's current matter access; the grant names the user. */
type GranteeDatabase = (grantee: {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
}) => ScopedDb;

type ReadFileContentDependencies = {
  database?: GranteeDatabase;
  now?: () => number;
};

type VerifiedFileContentGrant = Extract<
  ReturnType<typeof checkFileContentGrant>,
  { status: "valid" }
>["grant"];

/** The grant in the path is the caller's only credential. */
const verifyFileContentGrant =
  ({
    now,
    startedAt,
  }: {
    now: () => number;
    startedAt: number;
  }): VerifyCaller<VerifiedFileContentGrant> =>
  ({ params }) => {
    const checkedAt = now();
    const checked = checkFileContentGrant({
      grant: params["grant"] ?? "",
      now: checkedAt,
      key: deriveSigningKey("fileContentGrant"),
      rootSigned: readRootSignedGrantKey({
        now: checkedAt,
        startedAt,
        grantLifetimeMs: FILE_CONTENT_GRANT_TTL_MS,
      }),
    });
    return checked.status === "valid"
      ? Result.ok(checked.grant)
      : Result.err(
          new HandlerError({
            status: 404,
            code: "not_found",
            message: "File grant not found.",
          }),
        );
  };

const openGranteeDatabase: GranteeDatabase = (grantee) =>
  createRootMembershipScopedDb(grantee);

/**
 * The mounted endpoint's factory; tests inject the database and clock. Its
 * creation time starts the window for grants the previous release issued.
 */
export const createReadFileContentEndpoint = ({
  database = openGranteeDatabase,
  now = () => Temporal.Now.instant().epochMilliseconds,
}: ReadFileContentDependencies = {}) =>
  createSafeTokenHandler(
    config,
    verifyFileContentGrant({ now, startedAt: now() }),
    async function* ({ caller: grant, request }) {
      // The grant is not the only authority: its reads run under the
      // grantee's matter access as it stands now, so a grantee who has lost
      // the matter or the organization reads nothing.
      const scopedDb = database({
        organizationId: grant.organizationId,
        userId: grant.userId,
      });
      if (grant.part !== null) {
        const { part } = grant;
        const delivered = yield* Result.await(
          Result.tryPromise(
            async () =>
              await readFilePartContentHandler({
                fieldId: grant.fieldId,
                organizationId: grant.organizationId,
                part,
                purpose: grant.purpose,
                scopedDb,
                workspaceId: grant.workspaceId,
              }),
          ),
        );
        return Result.ok(yield* delivered);
      }
      const response = yield* Result.await(
        Result.tryPromise(
          async () =>
            await readFileContentHandler({
              abortSignal: request.signal,
              fieldId: grant.fieldId,
              organizationId: grant.organizationId,
              purpose: grant.purpose,
              scopedDb,
              workspaceId: grant.workspaceId,
            }),
        ),
      );
      return Result.ok(response);
    },
  );

export const readFileContentEndpoint = createReadFileContentEndpoint();
