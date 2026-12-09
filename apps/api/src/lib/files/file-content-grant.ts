import { panic, Result } from "better-result";
import { createHmac, timingSafeEqual } from "node:crypto";
import * as v from "valibot";

import {
  FILE_PART_KINDS,
  FILE_PART_MAX_DEPTH,
  FILE_PART_MAX_INDEX,
  type FilePart,
  filePartId,
  parseFilePartId,
} from "@stll/api-contract/file-parts";

import type { RootSignedGrantKey } from "@/api/lib/auth/signing-keys";
import type { SafeId } from "@/api/lib/branded-types";
import {
  brandPersistedFieldId,
  brandPersistedOrganizationId,
  brandPersistedUserId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";

/**
 * The grant format and the key it is signed with: `fc2` grants carry the
 * file-content purpose key; `fc1` grants were signed with the auth secret
 * itself and are redeemable only within the window the caller passes.
 */
const FILE_CONTENT_GRANT_VERSION = {
  purposeKey: "fc2",
  rootSigned: "fc1",
} as const;

export const FILE_CONTENT_GRANT_TTL_MS = 15 * 60 * 1000;

const FILE_CONTENT_PURPOSES = [
  "download",
  "display",
  "native-display",
] as const;
export type FileContentPurpose = (typeof FILE_CONTENT_PURPOSES)[number];

const longest = <T extends string>(values: readonly T[]): T =>
  values.toSorted((a, b) => b.length - a.length).at(0) ??
  panic("A longest value needs at least one value");

/** A part `depth` containers deep, at the longest kind and position. */
const longestFilePart = (depth: number): FilePart => ({
  kind: longest(Object.values(FILE_PART_KINDS)),
  index: FILE_PART_MAX_INDEX,
  ...(depth > 1 ? { within: longestFilePart(depth - 1) } : {}),
});

/** Characters of a UUID in its canonical form (fields and workspaces). */
const UUID_CHARS = 36;
/** Characters of the longest id `AUTH_PROVIDER_ID_PATTERN` admits (users, organizations). */
const AUTH_PROVIDER_ID_MAX_CHARS = 128;

/** The longest base64url payload a grant carries: its JSON at every field's widest. */
const FILE_CONTENT_GRANT_PAYLOAD_MAX_LENGTH = Math.ceil(
  (Buffer.byteLength(
    JSON.stringify({
      expiresAt: Number.MAX_SAFE_INTEGER,
      fieldId: "0".repeat(UUID_CHARS),
      organizationId: "0".repeat(AUTH_PROVIDER_ID_MAX_CHARS),
      part: filePartId(longestFilePart(FILE_PART_MAX_DEPTH)),
      purpose: longest(FILE_CONTENT_PURPOSES),
      userId: "0".repeat(AUTH_PROVIDER_ID_MAX_CHARS),
      workspaceId: "0".repeat(UUID_CHARS),
    }),
  ) *
    4) /
    3,
);
const FILE_CONTENT_GRANT_PATTERN = new RegExp(
  `^(fc[12])\\.([A-Za-z0-9_-]{1,${String(FILE_CONTENT_GRANT_PAYLOAD_MAX_LENGTH)}})\\.([A-Za-z0-9_-]{43})$`,
  "u",
);
/** The route parameter that names a grant: the grant format above. */
export const fileContentGrantParam = v.pipe(
  v.string(),
  v.regex(FILE_CONTENT_GRANT_PATTERN),
);

const isFileContentPurpose = (value: unknown): value is FileContentPurpose =>
  FILE_CONTENT_PURPOSES.some((purpose) => purpose === value);

type FileContentGrant = {
  expiresAt: number;
  fieldId: SafeId<"field">;
  organizationId: SafeId<"organization">;
  /** A part of the file (an attachment, a signed document's content), or null for the file itself. */
  part: FilePart | null;
  purpose: FileContentPurpose;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
};

type CreateFileContentGrantOptions = Omit<
  FileContentGrant,
  "expiresAt" | "part"
> & {
  part?: FilePart | null;
  /** An earlier session-bound deadline; omitted grants use the default TTL. */
  expiresAt?: number;
  now: number;
  key: Uint8Array;
};

const signedGrant = ({
  key,
  payload,
  version,
}: {
  key: Uint8Array | string;
  payload: string;
  version: string;
}): string =>
  `${version}.${payload}.${createHmac("sha256", key)
    .update(`${version}.${payload}`)
    .digest("base64url")}`;

export const createFileContentGrant = ({
  expiresAt,
  fieldId,
  now,
  organizationId,
  part = null,
  purpose,
  key,
  userId,
  workspaceId,
}: CreateFileContentGrantOptions): string => {
  const grantExpiresAt = expiresAt ?? now + FILE_CONTENT_GRANT_TTL_MS;
  if (
    !Number.isSafeInteger(grantExpiresAt) ||
    grantExpiresAt <= now ||
    grantExpiresAt > now + FILE_CONTENT_GRANT_TTL_MS
  ) {
    return panic("File content grant expiry must be within its maximum TTL");
  }
  const payload = Buffer.from(
    JSON.stringify({
      expiresAt: grantExpiresAt,
      fieldId,
      organizationId,
      ...(part === null ? {} : { part: filePartId(part) }),
      purpose,
      userId,
      workspaceId,
    }),
  ).toString("base64url");
  if (payload.length > FILE_CONTENT_GRANT_PAYLOAD_MAX_LENGTH) {
    return panic("File content grant payload exceeds its maximum length");
  }
  return signedGrant({
    key,
    payload,
    version: FILE_CONTENT_GRANT_VERSION.purposeKey,
  });
};

type FileContentGrantCheck =
  | { status: "valid"; grant: FileContentGrant }
  | { status: "expired" | "invalid" };

type CheckFileContentGrantOptions = {
  grant: string;
  now: number;
  key: Uint8Array;
  /** The auth secret's window for grants the previous release issued. */
  rootSigned: RootSignedGrantKey | null;
};

/** The key a grant's version names, or null when that version is refused. */
const verificationKey = (
  version: string,
  { key, rootSigned }: Pick<CheckFileContentGrantOptions, "key" | "rootSigned">,
): Uint8Array | string | null => {
  switch (version) {
    case FILE_CONTENT_GRANT_VERSION.purposeKey:
      return key;
    case FILE_CONTENT_GRANT_VERSION.rootSigned:
      return rootSigned?.secret ?? null;
    default:
      return null;
  }
};

export const checkFileContentGrant = ({
  grant,
  now,
  key,
  rootSigned,
}: CheckFileContentGrantOptions): FileContentGrantCheck => {
  const match = FILE_CONTENT_GRANT_PATTERN.exec(grant);
  const version = match?.at(1);
  const payload = match?.at(2);
  if (version === undefined || payload === undefined) {
    return { status: "invalid" };
  }
  const verifying = verificationKey(version, { key, rootSigned });
  if (verifying === null) {
    return { status: "invalid" };
  }
  const expected = signedGrant({ key: verifying, payload, version });
  if (
    expected.length !== grant.length ||
    !timingSafeEqual(Buffer.from(grant), Buffer.from(expected))
  ) {
    return { status: "invalid" };
  }

  const decoded = Result.try({
    try: (): unknown =>
      JSON.parse(Buffer.from(payload, "base64url").toString("utf-8")),
    catch: (cause) => cause,
  });
  if (Result.isError(decoded) || !isRecord(decoded.value)) {
    return { status: "invalid" };
  }
  const value = decoded.value;
  const expiresAt = value["expiresAt"];
  const fieldId = value["fieldId"];
  const organizationId = value["organizationId"];
  const purpose = value["purpose"];
  const userId = value["userId"];
  const workspaceId = value["workspaceId"];
  const partValue = value["part"];
  const part =
    typeof partValue === "string" ? parseFilePartId(partValue) : null;
  if (
    (partValue !== undefined && part === null) ||
    typeof expiresAt !== "number" ||
    !Number.isSafeInteger(expiresAt) ||
    typeof fieldId !== "string" ||
    typeof organizationId !== "string" ||
    !isFileContentPurpose(purpose) ||
    typeof userId !== "string" ||
    typeof workspaceId !== "string" ||
    expiresAt > now + FILE_CONTENT_GRANT_TTL_MS
  ) {
    return { status: "invalid" };
  }
  if (now > expiresAt) {
    return { status: "expired" };
  }

  return {
    status: "valid",
    grant: {
      expiresAt,
      fieldId: brandPersistedFieldId(fieldId),
      organizationId: brandPersistedOrganizationId(organizationId),
      part,
      purpose,
      userId: brandPersistedUserId(userId),
      workspaceId: brandPersistedWorkspaceId(workspaceId),
    },
  };
};
