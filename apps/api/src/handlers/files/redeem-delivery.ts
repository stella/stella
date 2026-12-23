import { panic, Result } from "better-result";
import * as v from "valibot";

import { linkDeliveryQuerySchema } from "@stll/api-contract/storage-link";
import { classifyFailure } from "@stll/errors";
import { Temporal } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { CACHE_CONTROL_HEADER, PRIVATE_CACHE_CONTROL } from "@/api/http/cache";
import type { TokenHandlerConfig, VerifyCaller } from "@/api/lib/api-handlers";
import { ACCOUNT_ACCESS, createSafeTokenHandler } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { fileDeliveryUnavailable } from "@/api/lib/file-delivery/delivery";
import {
  deliveryGrantParam,
  type FileDeliveryGrant,
  readFileDeliveryGrant,
} from "@/api/lib/file-delivery/grant";
import {
  deliveryMatterIds,
  fileDeliveryReaderUnavailable,
  mayOpenDelivery,
} from "@/api/lib/file-delivery/reader-rights";
import { markContentDeliveryIntent } from "@/api/lib/files/content-delivery";
import { deliverStorageLink } from "@/api/lib/files/storage-link-delivery";
import { openWithinDeadline } from "@/api/lib/files/storage-open-deadline";
import { createRootMembershipScopedDb } from "@/api/lib/root-scoped-db";
import { openS3ObjectStreamWithSignal } from "@/api/lib/s3";
import { isS3KeyInSigningScope } from "@/api/lib/s3-presign";
import {
  brandPersistedFileComparisonUploadId,
  brandPersistedOrganizationId,
  brandPersistedUserId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";
import { sanitizeFilenamePreservingExtension } from "@/api/lib/sanitize-filename";
import { secureDocumentResponse } from "@/api/lib/secure-document-response";
import { fileComparisonObjectKey } from "@/api/lib/uploads/file-comparison/uploads";

const STORAGE_OPEN_TIMEOUT_MS = 30_000;

const config = {
  effect: "unverified",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.sandbox,
  contentDelivery: {
    type: "public",
    reason:
      "Redeems an expiring encrypted grant issued for an authorized storage download.",
  },
  mcp: { type: "internal", reason: "upload_mechanics" },
  params: v.strictObject({ grant: deliveryGrantParam }),
  query: linkDeliveryQuerySchema,
} satisfies TokenHandlerConfig;

const unavailable = () =>
  new HandlerError({
    status: 404,
    code: "not_found",
    message: "File delivery grant not found.",
    hint: "The download link is unknown or expired; request the file again for a new link.",
  });

type RedeemDeliveryDependencies = {
  database?: (grantee: {
    organizationId: SafeId<"organization">;
    userId: SafeId<"user">;
  }) => ScopedDb;
  openObject?: typeof openS3ObjectStreamWithSignal;
};

/**
 * A grant proves its caller only while its reader may still open the file, so
 * nothing else about a request is answered before that is known.
 */
const deliveryGrantVerifier =
  (
    database: NonNullable<RedeemDeliveryDependencies["database"]>,
  ): VerifyCaller<FileDeliveryGrant> =>
  async ({ params }) => {
    const grant = await readFileDeliveryGrant(params["grant"] ?? "");
    if (Result.isError(grant)) {
      return Result.err(fileDeliveryUnavailable(grant.error));
    }
    if (grant.value === null) {
      return Result.err(unavailable());
    }
    const caller = grant.value;
    const file = caller.ownedFile;
    const scopedDb = database({
      organizationId: brandPersistedOrganizationId(file.organizationId),
      userId: brandPersistedUserId(file.userId),
    });
    const mayOpen = await Result.tryPromise({
      try: async () =>
        await scopedDb(
          async (tx) => await mayOpenDelivery(tx, file, { type: "link" }),
        ),
      catch: (cause) =>
        fileDeliveryUnavailable(fileDeliveryReaderUnavailable(cause)),
    });
    if (Result.isError(mayOpen)) {
      return mayOpen;
    }
    return mayOpen.value ? Result.ok(caller) : Result.err(unavailable());
  };

export const createRedeemDeliveryEndpoint = ({
  database = createRootMembershipScopedDb,
  openObject = openS3ObjectStreamWithSignal,
}: RedeemDeliveryDependencies = {}) =>
  createSafeTokenHandler(
    config,
    deliveryGrantVerifier(database),
    async function* ({ caller, request, query }) {
      const file = caller.ownedFile;
      const { source } = file;
      const organizationId = brandPersistedOrganizationId(file.organizationId);
      if (deliveryMatterIds(source).length > 0) {
        let key: string;
        switch (source.type) {
          case "temporary":
            key = fileComparisonObjectKey({
              organizationId,
              uploadId: brandPersistedFileComparisonUploadId(source.uploadId),
            });
            break;
          case "stored":
            if (
              !isS3KeyInSigningScope(source.key, {
                organizationId,
                workspaceId:
                  source.workspaceId === null
                    ? null
                    : brandPersistedWorkspaceId(source.workspaceId),
                keyspace: source.keyspace,
              })
            ) {
              return Result.err(unavailable());
            }
            key = source.key;
            break;
          default:
            source satisfies never;
            return panic("Unhandled matter delivery source");
        }
        // Serve matter reads here so the grant is checked on every download.
        const opened = yield* Result.await(
          Result.tryPromise(
            async () =>
              await openWithinDeadline({
                open: async (signal) => await openObject(key, signal),
                signal: request.signal,
                timeoutMs: STORAGE_OPEN_TIMEOUT_MS,
              }),
          ),
        );
        return Result.ok(
          secureDocumentResponse({
            body: opened.body,
            ...(opened.contentLength === undefined
              ? {}
              : { contentLength: opened.contentLength }),
            disposition: "attachment",
            contentType: file.contentType,
            fileName: sanitizeFilenamePreservingExtension(file.fileName),
            additionalHeaders: {
              [CACHE_CONTROL_HEADER]: PRIVATE_CACHE_CONTROL,
            },
          }),
        );
      }

      markContentDeliveryIntent();
      const response = yield* Result.try({
        try: () => {
          const result = deliverStorageLink(query.delivery, {
            url: caller.url,
            expiresAt: Temporal.Instant.fromEpochMilliseconds(caller.expiresAt),
          });
          if (result instanceof Response) {
            result.headers.set("Referrer-Policy", "no-referrer");
          }
          return result;
        },
        catch: () =>
          classifyFailure(
            new HandlerError({
              status: 500,
              message: "File link could not be redeemed.",
            }),
            "response_invalid",
          ),
      });
      return Result.ok(response);
    },
  );

export const redeemDeliveryEndpoint = createRedeemDeliveryEndpoint();
