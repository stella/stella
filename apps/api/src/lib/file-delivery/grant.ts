import { panic, Result } from "better-result";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import * as v from "valibot";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { buildVersionedApiUrl } from "@stll/api-contract";
import { Temporal } from "@stll/time";

import { env } from "@/api/env";
import { deriveSigningKey } from "@/api/lib/auth/signing-keys";

const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const MAX_GRANT_LENGTH = 8192;
const GRANT_PATTERN = /^[A-Za-z0-9_-]+$/u;
const SIGV4_DATE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/u;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const ownedFileSchema = v.strictObject({
  organizationId: v.string(),
  userId: v.string(),
  source: v.variant("type", [
    v.strictObject({
      type: v.literal("temporary"),
      uploadId: v.pipe(v.string(), v.uuid()),
      workspaceId: v.optional(v.pipe(v.string(), v.uuid())),
    }),
    v.strictObject({
      type: v.literal("stored"),
      workspaceId: v.nullable(v.string()),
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

const grantSchema = v.strictObject({
  url: v.string(),
  expiresAt: v.number(),
  ownedFile: v.optional(ownedFileSchema),
});

export const deliveryGrantParam = v.pipe(
  v.string(),
  v.maxLength(MAX_GRANT_LENGTH),
  v.regex(GRANT_PATTERN),
);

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

/** Wrap a URL minted by the authorized download issuer. The envelope keeps
 * the storage credential and its object key out of the issued link. */
export const issueFileDeliveryLink = ({
  url,
  expiresAt,
  ownedFile,
}: {
  url: string;
  expiresAt: string;
  ownedFile: OwnedDeliveryFile | undefined;
}) => {
  const destination = new URL(url);
  if (destination.protocol !== "https:" && destination.protocol !== "http:") {
    return panic("File delivery destinations must use HTTP or HTTPS");
  }
  const baseUrl = env.PUBLIC_URL ?? env.BETTER_AUTH_URL;
  if (
    destination.origin === new URL(baseUrl).origin &&
    ownedFile === undefined
  ) {
    return { downloadUrl: url, expiresAt };
  }

  const deadline = Math.min(
    Temporal.Instant.from(expiresAt).epochMilliseconds,
    storageExpiry(destination),
  );
  const key = deriveSigningKey("fileDeliveryGrant");
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv("aes-256-gcm", key, iv, {
    authTagLength: TAG_LENGTH,
  });
  const grant = Buffer.concat([
    iv,
    cipher.update(
      JSON.stringify({ url, expiresAt: deadline, ownedFile }),
      "utf-8",
    ),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString("base64url");
  if (grant.length > MAX_GRANT_LENGTH) {
    return panic("File delivery grant exceeds its route limit");
  }
  return {
    downloadUrl: buildVersionedApiUrl(
      baseUrl,
      `/file-content/delivery/${grant}`,
    ),
    expiresAt: new Date(deadline).toISOString(),
  };
};

export const readFileDeliveryGrant = (
  grant: string,
  now = Temporal.Now.instant().epochMilliseconds,
): v.InferOutput<typeof grantSchema> | null => {
  if (!v.is(deliveryGrantParam, grant)) {
    return null;
  }
  const sealed = Buffer.from(grant, "base64url");
  if (sealed.length <= IV_LENGTH + TAG_LENGTH) {
    return null;
  }
  const opened = Result.try((): unknown => {
    const key = deriveSigningKey("fileDeliveryGrant");
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      sealed.subarray(0, IV_LENGTH),
      { authTagLength: TAG_LENGTH },
    );
    decipher.setAuthTag(sealed.subarray(-TAG_LENGTH));
    return JSON.parse(
      UTF8_DECODER.decode(
        Buffer.concat([
          decipher.update(sealed.subarray(IV_LENGTH, -TAG_LENGTH)),
          decipher.final(),
        ]),
      ),
    );
  });
  if (Result.isError(opened)) {
    return null;
  }
  const parsed = v.safeParse(grantSchema, opened.value);
  return parsed.success && parsed.output.expiresAt > now ? parsed.output : null;
};

export const redeemFileDeliveryLink = (
  grant: string,
  now?: number,
): string | null => readFileDeliveryGrant(grant, now)?.url ?? null;

/** Use the signed storage identity, never the download destination, for a save. */
export const ownedDeliveryFileFromUrl = (
  link: string,
  owner: Pick<OwnedDeliveryFile, "organizationId" | "userId">,
  now?: number,
): OwnedDeliveryFile | null => {
  const parsed = Result.try(() => new URL(link));
  if (Result.isError(parsed)) {
    return null;
  }
  const { pathname, origin } = parsed.value;
  const baseUrl = env.PUBLIC_URL ?? env.BETTER_AUTH_URL;
  const prefix = new URL(
    buildVersionedApiUrl(baseUrl, "/file-content/delivery/"),
  ).pathname;
  if (origin !== new URL(baseUrl).origin || !pathname.startsWith(prefix)) {
    return null;
  }
  const file = readFileDeliveryGrant(
    pathname.slice(prefix.length),
    now,
  )?.ownedFile;
  return file?.organizationId === owner.organizationId &&
    file.userId === owner.userId
    ? file
    : null;
};
