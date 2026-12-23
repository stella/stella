import { panic, Result, TaggedError } from "better-result";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import * as v from "valibot";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { MCP_ADVANCED_RESOURCE_SCOPES } from "@stll/api-contract";
import { fileDeliveryLink } from "@stll/api-contract/storage-link";
import type { PermissionInput } from "@stll/permissions";
import { sha256Base64Url } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";

import { env } from "@/api/env";
import { deriveSigningKey } from "@/api/lib/auth/signing-keys";
import { DELIVERY_CAPABILITY_SCOPES } from "@/api/lib/file-delivery/capability-scopes";
import type { DeliveringCapability } from "@/api/lib/file-delivery/capability-scopes";
import {
  type FileDeliveryGrantStore,
  installedFileDeliveryGrantStore,
} from "@/api/lib/file-delivery/grant-store";
import { createValkeyFileDeliveryGrantStore } from "@/api/lib/file-delivery/valkey-grant-store";
import {
  machineApiKeyPermissionsSchema,
  parseMachineApiKeyPermissions,
} from "@/api/lib/machine-api-key-config";

/**
 * A delivery link names its grant by 32 random bytes and nothing else, so
 * every link has one short, fixed length whatever the file, its name or its
 * storage key: the grant itself (the storage URL and the owned-file record)
 * stays on the server, sealed, until the link expires.
 */
const GRANT_TOKEN_BYTES = 32;
/** base64url of `GRANT_TOKEN_BYTES`, unpadded. */
export const FILE_DELIVERY_GRANT_LENGTH = 43;
const GRANT_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const SIGV4_DATE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/u;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

/** A permission this release does not know keeps the grant shut. */
const knownPermissionsSchema = v.pipe(
  machineApiKeyPermissionsSchema,
  v.rawTransform(({ dataset, addIssue, NEVER }): PermissionInput => {
    const parsed = parseMachineApiKeyPermissions(dataset.value);
    if (parsed.type === "valid") {
      return parsed.permissions;
    }
    addIssue({ message: `Unusable delivery permissions: ${parsed.type}` });
    return NEVER;
  }),
);

const deliveryScopeSchema = v.picklist(MCP_ADVANCED_RESOURCE_SCOPES);

const ownedFileSchema = v.strictObject({
  organizationId: v.string(),
  userId: v.string(),
  // What the operation that made the file required of its reader, checked
  // again whenever the file is opened.
  rights: v.strictObject({
    permissions: knownPermissionsSchema,
    featureId: v.nullable(v.string()),
    // Every scope a token needs to call that operation.
    scopes: v.pipe(
      v.tupleWithRest([deliveryScopeSchema], deliveryScopeSchema),
      v.readonly(),
    ),
  }),
  source: v.variant("type", [
    v.strictObject({
      type: v.literal("temporary"),
      uploadId: v.pipe(v.string(), v.uuid()),
      workspaceId: v.optional(v.pipe(v.string(), v.uuid())),
    }),
    v.strictObject({
      type: v.literal("stored"),
      workspaceId: v.nullable(v.string()),
      // Every further matter the reader needs access to; empty when none.
      requiredWorkspaceIds: v.array(v.pipe(v.string(), v.uuid())),
      key: v.string(),
      keyspace: v.picklist(["tenant", "exports"]),
    }),
  ]),
  fileName: v.string(),
  contentType: v.string(),
  sizeBytes: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  sha256: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u)),
});

export type OwnedDeliveryFile = v.InferOutput<typeof ownedFileSchema>;
export type DeliveryRights = OwnedDeliveryFile["rights"];

type DeliveringOperation = {
  permissions: PermissionInput;
  featureAccess?: { featureId: string; type: "required" };
};

/** The rights to open a file, read from the capability that delivers it. */
export const deliveryRights = (
  { permissions, featureAccess }: DeliveringOperation,
  capability: DeliveringCapability,
): DeliveryRights => ({
  permissions,
  featureId: featureAccess?.featureId ?? null,
  scopes: DELIVERY_CAPABILITY_SCOPES[capability],
});

/** An address of this API whose own handler checks its reader. */
export const SELF_CHECKED_DELIVERY = "self-checked";

const grantSchema = v.strictObject({
  url: v.string(),
  expiresAt: v.number(),
  ownedFile: ownedFileSchema,
});

export type FileDeliveryGrant = v.InferOutput<typeof grantSchema>;

/** The route parameter that names a grant: exactly one token. */
export const deliveryGrantParam = v.pipe(
  v.string(),
  v.length(FILE_DELIVERY_GRANT_LENGTH),
  v.regex(GRANT_PATTERN),
);

export class FileDeliveryGrantStoreUnavailable extends TaggedError(
  "FileDeliveryGrantStoreUnavailable",
)<{
  message: string;
  cause: unknown;
}> {}

let valkeyStore: FileDeliveryGrantStore | undefined;

const grantStore = (): FileDeliveryGrantStore =>
  installedFileDeliveryGrantStore() ??
  (valkeyStore ??= createValkeyFileDeliveryGrantStore());

const slotOf = (token: string): string => sha256Base64Url(token);

const storageExpiry = (url: URL): number => {
  const date = url.searchParams
    .get("X-Amz-Date")
    ?.replace(SIGV4_DATE, "$1-$2-$3T$4:$5:$6Z");
  const ttl = url.searchParams.get("X-Amz-Expires");
  if (date === undefined || ttl === null) {
    return Infinity;
  }
  const seconds = parseIntegerToken(ttl, { sign: "unsigned", min: 1 });
  if (seconds.isErr()) {
    return panic("File delivery storage expiry must be a positive integer");
  }
  return Temporal.Instant.from(date).epochMilliseconds + seconds.value * 1000;
};

const deliveryBaseUrl = (): string => env.PUBLIC_URL ?? env.BETTER_AUTH_URL;

const seal = (slot: string, grant: FileDeliveryGrant): string => {
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(
    "aes-256-gcm",
    deriveSigningKey("fileDeliveryGrant"),
    iv,
    { authTagLength: TAG_LENGTH },
  );
  // The slot is authenticated with the grant, so a sealed grant read back
  // under any other slot does not open.
  cipher.setAAD(Buffer.from(slot, "utf-8"));
  return Buffer.concat([
    iv,
    cipher.update(JSON.stringify(grant), "utf-8"),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString("base64url");
};

const open = (slot: string, sealed: string): FileDeliveryGrant | null => {
  const bytes = Buffer.from(sealed, "base64url");
  if (bytes.length <= IV_LENGTH + TAG_LENGTH) {
    return null;
  }
  const opened = Result.try((): unknown => {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      deriveSigningKey("fileDeliveryGrant"),
      bytes.subarray(0, IV_LENGTH),
      { authTagLength: TAG_LENGTH },
    );
    decipher.setAAD(Buffer.from(slot, "utf-8"));
    decipher.setAuthTag(bytes.subarray(-TAG_LENGTH));
    return JSON.parse(
      UTF8_DECODER.decode(
        Buffer.concat([
          decipher.update(bytes.subarray(IV_LENGTH, -TAG_LENGTH)),
          decipher.final(),
        ]),
      ),
    );
  });
  if (Result.isError(opened)) {
    return null;
  }
  const parsed = v.safeParse(grantSchema, opened.value);
  return parsed.success ? parsed.output : null;
};

/**
 * Wrap a URL minted by the authorized download issuer. The grant keeps the
 * storage credential and its object key out of the issued link, and the
 * link's length out of the file's hands.
 */
export const issueFileDeliveryLink = async ({
  url,
  expiresAt,
  ownedFile,
  now = Temporal.Now.instant().epochMilliseconds,
}: {
  url: string;
  expiresAt: string;
  ownedFile: OwnedDeliveryFile | typeof SELF_CHECKED_DELIVERY;
  now?: number;
}): Promise<
  Result<
    { downloadUrl: string; expiresAt: string },
    FileDeliveryGrantStoreUnavailable
  >
> => {
  const destination = new URL(url);
  if (destination.protocol !== "https:" && destination.protocol !== "http:") {
    return panic("File delivery destinations must use HTTP or HTTPS");
  }
  const baseUrl = deliveryBaseUrl();
  if (ownedFile === SELF_CHECKED_DELIVERY) {
    return destination.origin === new URL(baseUrl).origin
      ? Result.ok({ downloadUrl: url, expiresAt })
      : panic("A self-checked delivery must be an address of this API");
  }

  const deadline = Math.min(
    Temporal.Instant.from(expiresAt).epochMilliseconds,
    storageExpiry(destination),
  );
  if (deadline <= now) {
    return panic("File delivery grants must expire in the future");
  }
  const token = randomBytes(GRANT_TOKEN_BYTES).toString("base64url");
  const slot = slotOf(token);
  const written = await Result.tryPromise({
    try: async () =>
      await grantStore().write(
        slot,
        seal(slot, { url, expiresAt: deadline, ownedFile }),
        deadline - now,
      ),
    catch: (cause) =>
      new FileDeliveryGrantStoreUnavailable({
        message:
          "The download link could not be prepared. Try the request again in a moment.",
        cause,
      }),
  });
  return written.map(() => ({
    downloadUrl: fileDeliveryLink(baseUrl, token),
    expiresAt: new Date(deadline).toISOString(),
  }));
};

/** The live grant a token names, `null` for an unknown or expired one. */
export const readFileDeliveryGrant = async (
  token: string,
  now = Temporal.Now.instant().epochMilliseconds,
): Promise<
  Result<FileDeliveryGrant | null, FileDeliveryGrantStoreUnavailable>
> => {
  if (!v.is(deliveryGrantParam, token)) {
    return Result.ok(null);
  }
  const slot = slotOf(token);
  const sealed = await Result.tryPromise({
    try: async () => await grantStore().read(slot),
    catch: (cause) =>
      new FileDeliveryGrantStoreUnavailable({
        message:
          "The download link could not be checked. Try it again in a moment.",
        cause,
      }),
  });
  if (Result.isError(sealed)) {
    return sealed;
  }
  const grant = sealed.value === null ? null : open(slot, sealed.value);
  return Result.ok(grant !== null && grant.expiresAt > now ? grant : null);
};

/** Use the signed storage identity, never the download destination, for a save. */
export const ownedDeliveryFileFromUrl = async (
  link: string,
  owner: Pick<OwnedDeliveryFile, "organizationId" | "userId">,
  now?: number,
): Promise<
  Result<OwnedDeliveryFile | null, FileDeliveryGrantStoreUnavailable>
> => {
  const parsed = Result.try(() => new URL(link));
  if (Result.isError(parsed)) {
    return Result.ok(null);
  }
  const { pathname, origin } = parsed.value;
  const baseUrl = deliveryBaseUrl();
  const prefix = new URL(fileDeliveryLink(baseUrl, "")).pathname;
  if (origin !== new URL(baseUrl).origin || !pathname.startsWith(prefix)) {
    return Result.ok(null);
  }
  const grant = await readFileDeliveryGrant(pathname.slice(prefix.length), now);
  return grant.map((value) => {
    const file = value?.ownedFile;
    return file?.organizationId === owner.organizationId &&
      file.userId === owner.userId
      ? file
      : null;
  });
};
