import {
  CopyObjectCommand,
  GetObjectCommand,
  type GetObjectCommandOutput,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client as AwsS3Client,
} from "@aws-sdk/client-s3";
/**
 * AWS SDK v3 wrapper for presigned PUT uploads and the matching
 * post-upload verification calls.
 *
 * Bun's built-in `S3Client` (used everywhere else in this codebase,
 * see `apps/api/src/lib/s3.ts`) can presign GET URLs and content-type
 * but does not expose a way to sign `Content-Length`, the
 * `x-amz-checksum-sha256` integrity header, or read back the
 * checksum on `HeadObject`. SigV4 signing of those headers is the
 * critical security assumption of the presigned-upload migration
 * (see stella-infra issue #184): the URL binds the upload to an
 * exact size and an exact SHA-256, so a leaked URL within the
 * 5-minute expiry window cannot be reused to upload a different
 * payload or a different size.
 *
 * Base credential resolution is shared with the Bun client — both
 * routes call `resolveS3Credentials()`, so static env credentials,
 * ECS container credentials, and IMDSv2 fallback all behave
 * identically across the two SDKs. In AWS prod, client-visible
 * presigned URLs can then be issued through an STS session policy
 * scoped to one organization/workspace key prefix.
 */
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { isPanic, Result, TaggedError } from "better-result";
import { TransformStream } from "node:stream/web";

import {
  isAwsS3Endpoint,
  s3ForcePathStyle,
  signedObjectOrigin,
} from "@stll/api-contract/s3-addressing";
import { fetchWithTimeout } from "@stll/fetch";
import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";
import { readCappedBytes } from "@stll/skills/streaming";
import { Temporal } from "@stll/time";

import { envBase } from "@/api/env-base";
import { PRIVATE_CACHE_CONTROL } from "@/api/http/cache";
import { detached } from "@/api/lib/analytics/capture";
import { contentDisposition } from "@/api/lib/content-disposition";
import type { FileKey } from "@/api/lib/file-key";
import { markContentDeliveryIntent } from "@/api/lib/files/content-delivery";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import {
  meterStorageReadStream,
  recordReadWork,
} from "@/api/lib/observability/request-work";
import type { S3ObjectStream } from "@/api/lib/s3";
import {
  isMissingS3ObjectError,
  readableChunks,
  resolveS3Credentials,
  TEMP_UPLOAD_TAGGING,
} from "@/api/lib/s3";
import {
  createS3CredentialGuard,
  isExpiredCredentialsError,
} from "@/api/lib/s3/credential-guard";
import { parseContentLengthHeader } from "@/api/lib/secure-document-response";
import {
  issueSessionBoundCredentialTtl,
  requireSessionCredentialIssuer,
} from "@/api/lib/synthetic-principal/credential-policy";
import type { SyntheticSessionAuthorityReader } from "@/api/lib/synthetic-principal/session-authority";
import { isRecord } from "@/api/lib/type-guards";

export class S3PresignError extends TaggedError("S3PresignError")<{
  message: string;
  cause?: unknown;
}> {}

/**
 * The store confirmed the key holds no object. Every other read failure
 * (timeout, throttling, refused credentials) stays an `S3PresignError`,
 * which says nothing about the key, so a caller cannot record absence for a
 * store that did not answer.
 */
export class S3ObjectMissingError extends TaggedError("S3ObjectMissingError")<{
  message: string;
  cause: unknown;
}> {}

/**
 * The store refused a tenant object to its organization/workspace session.
 * No retry clears it: a grant, or the key, has to change.
 *
 * `refused_or_missing` is a read whose session may not list the bucket. The
 * store then answers a key it does not hold exactly as one it withholds, so
 * the error says both rather than guess.
 */
export class S3ObjectRefusedError extends TaggedError("S3ObjectRefusedError")<{
  message: string;
  established: "refused" | "refused_or_missing";
  cause: unknown;
}> {}

/** The object is larger than its reader accepts; no body was handed over. */
export class S3ObjectTooLargeError extends TaggedError(
  "S3ObjectTooLargeError",
)<{
  message: string;
  maxBytes: number;
}> {}

/** What a failed read of a stored object is graded as. */
export const storageFailureReason = (cause: unknown) => {
  if (S3ObjectMissingError.is(cause)) {
    return "storage_object_missing";
  }
  if (S3ObjectRefusedError.is(cause)) {
    return "storage_access_denied";
  }
  // Waiting clears neither: the reader's cap or the key's scope is wrong.
  if (S3ObjectTooLargeError.is(cause) || isPanic(cause)) {
    return "tagged_failure";
  }
  return "upstream_unavailable";
};

/**
 * Headers the API mandates the client must send when PUTting the
 * presigned URL. The SDK signs each of these so S3 rejects requests
 * that omit or rewrite them. Returned alongside the URL so the
 * client can attach them verbatim.
 */
export type PresignedUploadHeaders = {
  "content-type": string;
  "content-length": string;
  "x-amz-checksum-sha256": string;
  "x-amz-sdk-checksum-algorithm": "SHA256";
  "x-amz-tagging"?: string;
};

export type PresignUploadOptions = {
  userId: string | null;
  /** Final S3 key the client will write to. */
  key: string;
  /** Lifetime of the signed URL in seconds. Keep short — finalize is fast. */
  expiresIn: number;
  /** MIME type the client declared and the API allowed. Signed; client must echo. */
  contentType: string;
  /** Exact byte length. Signed; client must echo. */
  contentLength: number;
  /** SHA-256 of the bytes. Base64-encoded per the `x-amz-checksum-sha256` API. */
  sha256Base64: string;
  scope?: S3SigningScope;
  tagAsTemporaryUpload?: boolean;
};

export type PresignUploadResult = {
  url: string;
  headers: PresignedUploadHeaders;
};

type CachedClient = { client: AwsS3Client; createdAt: number };
type CachedStsClient = { client: STSClient; createdAt: number };
type CachedScopedClient = { client: AwsS3Client; expiresAt: number };
type ScopedClientCacheEntry = {
  cached?: CachedScopedClient;
  promise: Promise<CachedScopedClient>;
};
const S3_SIGNING_KEYSPACES = ["tenant", "exports"] as const;
export type S3SigningKeyspace = (typeof S3_SIGNING_KEYSPACES)[number];

type AssignedRead = (
  key: string,
  signal: AbortSignal,
) => Promise<{
  body: ReadableStream<Uint8Array>;
  sizeBytes: number;
}>;

export type S3SigningScope = {
  assignedRead?: AssignedRead;
  keyspace?: S3SigningKeyspace;
  organizationId: string;
  workspaceId?: string | null;
};
type S3SigningAction = "s3:GetObject" | "s3:PutObject" | "s3:PutObjectTagging";
type KmsSigningAction = "kms:Decrypt" | "kms:GenerateDataKey";

let _clientPromise: Promise<CachedClient> | null = null;
let _stsClientPromise: Promise<CachedStsClient> | null = null;
let _scopedClientCache = new Map<string, ScopedClientCacheEntry>();
const CLIENT_MAX_AGE_MS = 50 * 60 * 1000;
const SCOPED_SESSION_SECONDS = 3600;
const SCOPED_CLIENT_REFRESH_SKEW_MS = 60 * 1000;
/** Bound the process-wide STS client cache across organizations/workspaces. */
export const SCOPED_CLIENT_CACHE_MAX_ENTRIES = 256;
const AWS_SDK_REQUEST_TIMEOUT_MS = 30_000;
const S3_GET_OBJECT_ACTION = "s3:GetObject" as const;

// Set only by `configureS3PresignForTesting`; production always uses the env.
let _endpointOverride: string | null = null;
const s3Endpoint = (): string => _endpointOverride ?? envBase.S3_ENDPOINT;

const buildAwsS3Client = async (): Promise<CachedClient> => {
  const creds = await resolveS3Credentials();
  const client = new AwsS3Client({
    region: envBase.S3_REGION,
    endpoint: s3Endpoint(),
    forcePathStyle: s3ForcePathStyle(s3Endpoint()),
    ...(creds
      ? {
          credentials: {
            accessKeyId: creds.accessKeyId,
            secretAccessKey: creds.secretAccessKey,
            ...(creds.sessionToken ? { sessionToken: creds.sessionToken } : {}),
          },
        }
      : {}),
  });
  return { client, createdAt: Temporal.Now.instant().epochMilliseconds };
};

const buildStsClient = async (): Promise<CachedStsClient> => {
  const creds = await resolveS3Credentials();
  const client = new STSClient({
    region: envBase.S3_REGION,
    ...(creds
      ? {
          credentials: {
            accessKeyId: creds.accessKeyId,
            secretAccessKey: creds.secretAccessKey,
            ...(creds.sessionToken ? { sessionToken: creds.sessionToken } : {}),
          },
        }
      : {}),
  });
  return { client, createdAt: Temporal.Now.instant().epochMilliseconds };
};

/**
 * Lazily-built SDK v3 client, cached as a Promise so concurrent
 * callers that arrive while the first build is in flight share the
 * same client instead of each kicking off their own credential
 * resolution. Recycled every 50 minutes so STS session tokens are
 * refreshed before they expire — mirrors Bun's `getS3()` lifecycle
 * so both clients share the same credential horizon.
 *
 * A failed build clears the slot: credential resolution reaches the
 * network, so caching its rejection would replay one transient
 * failure to every later caller for the life of the process.
 */
const getAwsS3Client = async (): Promise<AwsS3Client> => {
  for (;;) {
    const observed = _clientPromise;
    if (!observed) {
      break;
    }
    const cached = await observed;
    // Another waiter may already have replaced this expired client.
    if (_clientPromise !== observed) {
      continue;
    }
    if (
      Temporal.Now.instant().epochMilliseconds - cached.createdAt <
      CLIENT_MAX_AGE_MS
    ) {
      return cached.client;
    }
    break;
  }
  const nextPromise = buildAwsS3Client().catch((error: unknown) => {
    if (_clientPromise === nextPromise) {
      _clientPromise = null;
    }
    throw error;
  });
  _clientPromise = nextPromise;
  const built = await nextPromise;
  return built.client;
};

const getStsClient = async (): Promise<STSClient> => {
  for (;;) {
    const observed = _stsClientPromise;
    if (!observed) {
      break;
    }
    const cached = await observed;
    // Another waiter may already have replaced this expired client.
    if (_stsClientPromise !== observed) {
      continue;
    }
    if (
      Temporal.Now.instant().epochMilliseconds - cached.createdAt <
      CLIENT_MAX_AGE_MS
    ) {
      return cached.client;
    }
    break;
  }

  const nextPromise = buildStsClient().catch((error: unknown) => {
    if (_stsClientPromise === nextPromise) {
      _stsClientPromise = null;
    }
    throw error;
  });
  _stsClientPromise = nextPromise;
  const built = await nextPromise;
  return built.client;
};

const shouldUseScopedSigning = (): boolean =>
  !!envBase.S3_SCOPED_SIGNING_ROLE_ARN && isAwsS3Endpoint(envBase.S3_ENDPOINT);
let isScopedSigningEnabled = shouldUseScopedSigning;

const s3SigningScopePrefix = ({
  keyspace = "tenant",
  organizationId,
  workspaceId,
}: S3SigningScope): string => {
  const tenantPrefix = workspaceId
    ? `${organizationId}/${workspaceId}/`
    : `${organizationId}/`;
  return keyspace === "exports" ? `exports/${tenantPrefix}` : tenantPrefix;
};

export const isS3KeyInSigningScope = (
  key: string,
  scope: S3SigningScope,
): boolean => key.startsWith(s3SigningScopePrefix(scope));

const assertKeyInSigningScope = (key: string, scope: S3SigningScope): void => {
  if (!isS3KeyInSigningScope(key, scope)) {
    throw new S3PresignError({
      message: "S3 key is outside the requested signing scope",
    });
  }
};

const roleSessionName = (scope: S3SigningScope): string => {
  const scopeHash = hashSha256Hex(s3SigningScopePrefix(scope)).slice(0, 24);
  return `s3-scope-${scopeHash}`;
};

const scopedSessionPolicy = (
  scope: S3SigningScope,
  actions: readonly S3SigningAction[],
): string => {
  const kmsActions = kmsSigningActionsForS3Actions(actions);
  return JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Action: actions,
        Resource: `arn:aws:s3:::${envBase.S3_BUCKET}/${s3SigningScopePrefix(scope)}*`,
      },
      ...(kmsActions.length > 0
        ? [
            {
              Effect: "Allow",
              Action: kmsActions,
              Resource: "*",
              Condition: {
                StringEquals: {
                  "kms:ViaService": `s3.${envBase.S3_REGION}.amazonaws.com`,
                },
              },
            },
          ]
        : []),
    ],
  });
};

const kmsSigningActionsForS3Actions = (
  actions: readonly S3SigningAction[],
): KmsSigningAction[] => {
  const kmsActions: KmsSigningAction[] = [];
  if (actions.includes("s3:GetObject")) {
    kmsActions.push("kms:Decrypt");
  }
  if (actions.includes("s3:PutObject")) {
    kmsActions.push("kms:GenerateDataKey");
  }
  return kmsActions;
};

const scopedClientCacheKey = (
  scope: S3SigningScope,
  actions: readonly S3SigningAction[],
): string => `${s3SigningScopePrefix(scope)}|${actions.toSorted().join(",")}`;

export const hasScopedSessionTimeForPresign = ({
  expiresAt,
  expiresIn,
  now = Temporal.Now.instant().epochMilliseconds,
}: {
  expiresAt: number;
  expiresIn: number;
  now?: number;
}): boolean =>
  expiresAt - now > expiresIn * 1000 + SCOPED_CLIENT_REFRESH_SKEW_MS;

const buildScopedAwsS3Client = async (
  scope: S3SigningScope,
  actions: readonly S3SigningAction[],
): Promise<CachedScopedClient> => {
  const roleArn = envBase.S3_SCOPED_SIGNING_ROLE_ARN;
  if (!roleArn) {
    throw new S3PresignError({
      message: "Scoped S3 signing role ARN is not configured",
    });
  }

  const sts = await getStsClient();
  const assumed = await sts.send(
    new AssumeRoleCommand({
      RoleArn: roleArn,
      RoleSessionName: roleSessionName(scope),
      DurationSeconds: SCOPED_SESSION_SECONDS,
      Policy: scopedSessionPolicy(scope, actions),
    }),
    { abortSignal: AbortSignal.timeout(AWS_SDK_REQUEST_TIMEOUT_MS) },
  );
  const credentials = assumed.Credentials;
  if (
    !credentials?.AccessKeyId ||
    !credentials.SecretAccessKey ||
    !credentials.SessionToken
  ) {
    throw new S3PresignError({
      message: "STS returned incomplete scoped S3 credentials",
    });
  }

  const client = new AwsS3Client({
    region: envBase.S3_REGION,
    endpoint: s3Endpoint(),
    forcePathStyle: s3ForcePathStyle(s3Endpoint()),
    credentials: {
      accessKeyId: credentials.AccessKeyId,
      secretAccessKey: credentials.SecretAccessKey,
      sessionToken: credentials.SessionToken,
    },
  });

  return {
    client,
    expiresAt:
      credentials.Expiration?.getTime() ??
      Temporal.Now.instant().epochMilliseconds + SCOPED_SESSION_SECONDS * 1000,
  };
};

export type ScopedS3ClientFactory = typeof buildScopedAwsS3Client;
let scopedS3ClientFactory: ScopedS3ClientFactory = buildScopedAwsS3Client;

const disposeScopedClient = (entry: ScopedClientCacheEntry): void => {
  detached(
    async () => entry.promise.then(({ client }) => client.destroy()),
    "s3-presign.dispose-scoped-client",
  );
};

const removeScopedClient = (
  cacheKey: string,
  entry: ScopedClientCacheEntry,
): void => {
  if (_scopedClientCache.get(cacheKey) !== entry) {
    return;
  }
  _scopedClientCache.delete(cacheKey);
  disposeScopedClient(entry);
};

/** Remove expired entries and enforce least-recently-used capacity. */
const pruneScopedClientCache = (): void => {
  for (const [cacheKey, entry] of _scopedClientCache) {
    if (
      entry.cached &&
      !hasScopedSessionTimeForPresign({
        expiresAt: entry.cached.expiresAt,
        expiresIn: 0,
      })
    ) {
      removeScopedClient(cacheKey, entry);
    }
  }

  while (_scopedClientCache.size > SCOPED_CLIENT_CACHE_MAX_ENTRIES) {
    const leastRecentlyUsed = _scopedClientCache.entries().next().value;
    if (!leastRecentlyUsed) {
      return;
    }
    const [cacheKey, entry] = leastRecentlyUsed;
    removeScopedClient(cacheKey, entry);
  }
};

const touchScopedClient = (
  cacheKey: string,
  entry: ScopedClientCacheEntry,
): void => {
  _scopedClientCache.delete(cacheKey);
  _scopedClientCache.set(cacheKey, entry);
};

const getScopedAwsS3Client = async (
  scope: S3SigningScope,
  actions: readonly S3SigningAction[],
  expiresIn: number,
): Promise<AwsS3Client> => {
  const cacheKey = scopedClientCacheKey(scope, actions);
  pruneScopedClientCache();
  const existing = _scopedClientCache.get(cacheKey);
  if (existing) {
    touchScopedClient(cacheKey, existing);
    // A rejected entry has already evicted itself through the handler
    // attached where it was created, so a failure simply propagates.
    const cached = await existing.promise;
    if (
      hasScopedSessionTimeForPresign({ expiresAt: cached.expiresAt, expiresIn })
    ) {
      return cached.client;
    }
    removeScopedClient(cacheKey, existing);
  }

  const entry: ScopedClientCacheEntry = {
    promise: scopedS3ClientFactory(scope, actions),
  };
  entry.promise = entry.promise.catch((error: unknown) => {
    removeScopedClient(cacheKey, entry);
    throw error;
  });
  detached(
    async () =>
      entry.promise.then((cached) => {
        entry.cached = cached;
        pruneScopedClientCache();
        return undefined;
      }),
    "s3-presign.cache-entry-settled",
  );
  _scopedClientCache.set(cacheKey, entry);
  pruneScopedClientCache();
  const built = await entry.promise;
  return built.client;
};

/** Test seam for cache lifecycle checks without enabling production STS mode. */
export const getScopedAwsS3ClientForTesting = async ({
  actions,
  expiresIn,
  scope,
}: {
  actions: readonly S3SigningAction[];
  expiresIn: number;
  scope: S3SigningScope;
}): Promise<AwsS3Client> =>
  await getScopedAwsS3Client(scope, actions, expiresIn);

/** Test seam for deterministic scoped-client factory and cache assertions. */
export const setScopedS3ClientFactoryForTesting = (
  factory: ScopedS3ClientFactory,
): void => {
  scopedS3ClientFactory = factory;
};

/** Test seam for scoped-signing paths without mutating process environment. */
export const setScopedSigningEnabledForTesting = (
  predicate: () => boolean,
): void => {
  isScopedSigningEnabled = predicate;
};

export const getScopedClientCacheSizeForTesting = (): number =>
  _scopedClientCache.size;

const getTenantAwsS3Client = async ({
  actions,
  key,
  scope,
}: {
  actions: readonly S3SigningAction[];
  key: string;
  scope: S3SigningScope;
}): Promise<AwsS3Client> => {
  assertKeyInSigningScope(key, scope);
  if (!isScopedSigningEnabled()) {
    return await getAwsS3Client();
  }
  return await getScopedAwsS3Client(scope, actions, 0);
};

type TenantReadBounds = { maxBytes: number; signal: AbortSignal };

type TenantS3OperationHooks = {
  resolveClient: typeof getTenantAwsS3Client;
  headObjectSize: (
    client: AwsS3Client,
    command: HeadObjectCommand,
    signal: AbortSignal,
  ) => Promise<number | null>;
  readObject: (
    client: AwsS3Client,
    command: GetObjectCommand,
    bounds: TenantReadBounds,
  ) => Promise<Uint8Array>;
  openObject: (
    client: AwsS3Client,
    command: GetObjectCommand,
    signal: AbortSignal,
  ) => Promise<S3ObjectStream>;
  writeObject: (
    client: AwsS3Client,
    command: PutObjectCommand,
    signal: AbortSignal,
  ) => Promise<void>;
};

export const createTenantS3RequestSignal = (
  signal: AbortSignal,
  timeoutMs = AWS_SDK_REQUEST_TIMEOUT_MS,
): AbortSignal => AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);

const readTenantObjectBody = async (
  { Body, ContentLength }: GetObjectCommandOutput,
  maxBytes: number,
): Promise<Result<Uint8Array, S3ObjectTooLargeError | S3PresignError>> => {
  if (ContentLength === undefined) {
    return Result.err(
      new S3PresignError({
        message: "S3 returned an object without a length",
      }),
    );
  }
  if (ContentLength > maxBytes) {
    return Result.err(
      new S3ObjectTooLargeError({
        message: "S3 object length exceeds the byte limit of its reader",
        maxBytes,
      }),
    );
  }
  if (!Body) {
    return Result.err(
      new S3PresignError({
        message: "S3 returned an object without a response body",
      }),
    );
  }
  const body: ReadableStream<unknown> = Body.transformToWebStream();
  const bytes = await readCappedBytes(
    body.pipeThrough(
      new TransformStream<unknown, Uint8Array>({
        transform(chunk, controller) {
          if (chunk instanceof Uint8Array) {
            controller.enqueue(chunk);
          } else {
            controller.error(
              new S3PresignError({
                message: "S3 returned an invalid response chunk",
              }),
            );
          }
        },
      }),
    ),
    maxBytes,
  );
  return bytes === null
    ? Result.err(
        new S3ObjectTooLargeError({
          message: "S3 object body exceeds the byte limit of its reader",
          maxBytes,
        }),
      )
    : Result.ok(bytes);
};

const openTenantObjectBody = async ({
  Body,
  ContentLength,
}: GetObjectCommandOutput): Promise<Result<S3ObjectStream, S3PresignError>> => {
  const body = Body?.transformToWebStream();
  if (body === undefined || ContentLength === undefined) {
    await body?.cancel();
    return Result.err(
      new S3PresignError({
        message: "S3 returned an object without a body or a length",
      }),
    );
  }
  return Result.ok({
    sizeBytes: ContentLength,
    chunks: readableChunks(meterStorageReadStream(body)),
  });
};

/** A body the operation can use, or its defect as the operation's failure. */
const usableTenantBody = <T>(
  body: Result<T, S3ObjectTooLargeError | S3PresignError>,
): T => {
  if (Result.isError(body)) {
    throw body.error;
  }
  return body.value;
};

const DEFAULT_TENANT_S3_OPERATION_HOOKS: TenantS3OperationHooks = {
  resolveClient: getTenantAwsS3Client,
  headObjectSize: async (client, command, signal) => {
    const response = await client.send(command, {
      abortSignal: createTenantS3RequestSignal(signal),
    });
    return response.ContentLength ?? null;
  },
  readObject: async (client, command, { maxBytes, signal }) => {
    const operation = new AbortController();
    try {
      const response = await client.send(command, {
        abortSignal: createTenantS3RequestSignal(
          AbortSignal.any([signal, operation.signal]),
        ),
      });
      return usableTenantBody(await readTenantObjectBody(response, maxBytes));
    } finally {
      // Header refusal must close the unread body without aborting its caller.
      operation.abort();
    }
  },
  openObject: async (client, command, signal) => {
    // No request deadline here: the signal also ends the body, which runs on
    // for as long as its reader needs.
    const response = await client.send(command, { abortSignal: signal });
    return usableTenantBody(await openTenantObjectBody(response));
  },
  writeObject: async (client, command, signal) => {
    await client.send(command, {
      abortSignal: createTenantS3RequestSignal(signal),
    });
  },
};

let tenantS3OperationHooks = DEFAULT_TENANT_S3_OPERATION_HOOKS;

/**
 * Replace tenant-object I/O seams for unit tests; seams left out keep their
 * production implementation.
 */
export const setTenantS3OperationHooksForTesting = (
  hooks: Partial<TenantS3OperationHooks>,
): void => {
  tenantS3OperationHooks = { ...DEFAULT_TENANT_S3_OPERATION_HOOKS, ...hooks };
};

/**
 * Drop the cached client a tenant operation was refused with, so the next
 * resolution signs with fresh credentials. Only that client is evicted: a
 * concurrent operation may already have replaced it. When resolution itself
 * failed, the STS client that signs AssumeRole holds the stale credentials.
 */
const evictTenantAwsS3Client = async ({
  actions,
  client,
  scope,
}: {
  actions: readonly S3SigningAction[];
  client: AwsS3Client | null;
  scope: S3SigningScope;
}): Promise<void> => {
  if (client === null) {
    _stsClientPromise = null;
    return;
  }
  const cacheKey = scopedClientCacheKey(scope, actions);
  const scoped = _scopedClientCache.get(cacheKey);
  if (scoped?.cached?.client === client) {
    removeScopedClient(cacheKey, scoped);
  }
  const unscoped = _clientPromise;
  if (unscoped === null) {
    return;
  }
  // A rejected build has already cleared its own slot, so only a settled
  // client can still need evicting.
  const cached = await Result.tryPromise({
    try: async () => await unscoped,
    catch: (cause) => cause,
  });
  if (
    Result.isOk(cached) &&
    cached.value.client === client &&
    _clientPromise === unscoped
  ) {
    _clientPromise = null;
  }
};

type TenantObjectStage = "session" | "object";

/**
 * An access decision that stands until a grant or the key changes, which the
 * service names `AccessDenied`. A 403 under any other name is about the
 * credential or the request, and a later attempt may carry a good one.
 */
const isAccessRefusal = (error: unknown): boolean =>
  isRecord(error) &&
  error["name"] === "AccessDenied" &&
  !isExpiredCredentialsError(error);

/** What the SDK names an answer without a body. */
const SDK_UNNAMED_ERROR = "Unknown";

/**
 * A 403 without a reason, as every refused HeadObject is: the answer has no
 * body to name one. The key may be withheld or absent, or the credential
 * stale, so it decides nothing about the object.
 */
export const isUnexplainedS3Refusal = (error: unknown): boolean => {
  if (!isRecord(error)) {
    return false;
  }
  const { name, $metadata: metadata } = error;
  return (
    name === SDK_UNNAMED_ERROR &&
    isRecord(metadata) &&
    metadata["httpStatusCode"] === 403
  );
};

type TenantObjectFailureOptions = {
  actions: readonly S3SigningAction[];
  error: unknown;
  /** Where the operation stopped: opening its session, or on the object. */
  stage: TenantObjectStage;
};

/** The typed reason a tenant operation cannot heal, or null for any other. */
const tenantObjectFailure = ({
  actions,
  error,
  stage,
}: TenantObjectFailureOptions):
  S3ObjectMissingError | S3ObjectRefusedError | null => {
  if (isMissingS3ObjectError(error)) {
    return new S3ObjectMissingError({
      message: "The store holds no object for the key",
      cause: error,
    });
  }
  if (!isAccessRefusal(error)) {
    return null;
  }
  return stage === "object" && actions.includes("s3:GetObject")
    ? new S3ObjectRefusedError({
        established: "refused_or_missing",
        message: "The store refused the object, or does not hold it",
        cause: error,
      })
    : new S3ObjectRefusedError({
        established: "refused",
        message: "The store refused access to the object",
        cause: error,
      });
};

/**
 * Run one tenant-object operation on a freshly resolved client. Cached
 * clients carry credentials that can expire (the task role rotates; a scoped
 * session ends), so an expired-credential refusal evicts the client and
 * replays the operation once, as the unscoped documents helpers do. A missing
 * or refused object leaves typed; every other failure leaves as the SDK
 * raised it.
 */
const runTenantS3Operation = async <T>({
  actions,
  key,
  operation,
  scope,
}: {
  actions: readonly S3SigningAction[];
  key: string;
  operation: (client: AwsS3Client) => Promise<T>;
  scope: S3SigningScope;
}): Promise<T> => {
  assertKeyInSigningScope(key, scope);
  if (scope.assignedRead) {
    return usableTenantBody<never>(
      Result.err(
        new S3PresignError({
          message: "Assigned sources support only document reads",
        }),
      ),
    );
  }
  let client: AwsS3Client | null = null;
  const credentials = createS3CredentialGuard({
    // Both client caches age out their own entries on resolution.
    isStale: () => false,
    refresh: async () => {
      await evictTenantAwsS3Client({ actions, client, scope });
    },
  });
  let stage: TenantObjectStage = "session";
  const attempted = credentials.run(async () => {
    stage = "session";
    client = await tenantS3OperationHooks.resolveClient({
      actions,
      key,
      scope,
    });
    stage = "object";
    return await operation(client);
  });
  const outcome = await Result.tryPromise({
    try: async () => await attempted,
    catch: (cause) => cause,
  });
  if (Result.isOk(outcome)) {
    return outcome.value;
  }
  const failure = tenantObjectFailure({ actions, error: outcome.error, stage });
  if (failure !== null) {
    throw failure;
  }
  return await attempted;
};

/**
 * An object's size without reading it, after enforcing its
 * organization/workspace key scope. Null when storage does not report a
 * length.
 */
export const readTenantS3ObjectSize = async ({
  key,
  scope,
  signal,
}: {
  key: string;
  scope: S3SigningScope;
  signal: AbortSignal;
}): Promise<number | null> =>
  await runTenantS3Operation({
    // HeadObject is authorized by s3:GetObject, so the size check and the
    // following read share one scoped session.
    actions: ["s3:GetObject"],
    key,
    operation: async (client) =>
      await tenantS3OperationHooks.headObjectSize(
        client,
        new HeadObjectCommand({ Bucket: envBase.S3_BUCKET, Key: key }),
        signal,
      ),
    scope,
  });

/**
 * An object's stored size and modification time without reading it, after
 * enforcing its organization/workspace key scope.
 */
export const readTenantS3ObjectMetadata = async ({
  key,
  scope,
  signal,
}: {
  key: string;
  scope: S3SigningScope;
  signal: AbortSignal;
}): Promise<Pick<HeadObjectResult, "contentLength" | "lastModified">> =>
  await runTenantS3Operation({
    actions: ["s3:GetObject"],
    key,
    operation: async (client) => {
      const response = await client.send(
        new HeadObjectCommand({ Bucket: envBase.S3_BUCKET, Key: key }),
        { abortSignal: createTenantS3RequestSignal(signal) },
      );
      return {
        contentLength: response.ContentLength ?? 0,
        lastModified: response.LastModified ?? null,
      };
    },
    scope,
  });

/**
 * Open an object as a stream of chunks after enforcing its
 * organization/workspace key scope. Memory holds one network chunk at a time;
 * `signal` cancels the open and the whole body.
 */
export const openTenantS3ObjectStream = async ({
  key,
  scope,
  signal,
}: {
  key: string;
  scope: S3SigningScope;
  signal: AbortSignal;
}): Promise<S3ObjectStream> => {
  if (scope.assignedRead) {
    assertKeyInSigningScope(key, scope);
    const { sizeBytes, body } = await scope.assignedRead(key, signal);
    return { sizeBytes, chunks: readableChunks(meterStorageReadStream(body)) };
  }
  return await runTenantS3Operation({
    actions: ["s3:GetObject"],
    key,
    operation: async (client) =>
      await tenantS3OperationHooks.openObject(
        client,
        new GetObjectCommand({ Bucket: envBase.S3_BUCKET, Key: key }),
        signal,
      ),
    scope,
  });
};

/**
 * Read an object of at most `maxBytes` (a document, unless given) after
 * enforcing its organization/workspace key scope.
 */
export const readTenantS3ArrayBuffer = async ({
  key,
  maxBytes = FILE_SIZE_LIMIT_BYTES.document,
  scope,
  signal,
}: {
  key: string;
  maxBytes?: number;
  scope: S3SigningScope;
  signal: AbortSignal;
}): Promise<ArrayBuffer> => {
  const bytes = scope.assignedRead
    ? await readAssignedBytes(scope.assignedRead, scope, key, {
        signal,
        maxBytes,
      })
    : await runTenantS3Operation({
        actions: ["s3:GetObject"],
        key,
        operation: async (client) =>
          await tenantS3OperationHooks.readObject(
            client,
            new GetObjectCommand({ Bucket: envBase.S3_BUCKET, Key: key }),
            { maxBytes, signal },
          ),
        scope,
      });
  recordReadWork("storageReadBytes", bytes.byteLength);
  if (bytes.buffer instanceof ArrayBuffer) {
    return bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    );
  }
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
};

/** Write an object after enforcing its organization/workspace key scope. */
export const writeTenantS3Object = async ({
  contentType,
  data,
  key,
  scope,
  signal,
}: {
  contentType: string;
  data: Uint8Array;
  key: string;
  scope: S3SigningScope;
  signal: AbortSignal;
}): Promise<void> => {
  await runTenantS3Operation({
    actions: ["s3:PutObject"],
    key,
    operation: async (client) => {
      await tenantS3OperationHooks.writeObject(
        client,
        new PutObjectCommand({
          Body: data,
          Bucket: envBase.S3_BUCKET,
          ContentType: contentType,
          Key: key,
        }),
        signal,
      );
    },
    scope,
  });
};

const getPresignClient = async ({
  actions,
  expiresIn,
  key,
  scope,
}: {
  actions: readonly S3SigningAction[];
  expiresIn: number;
  key: string;
  scope: S3SigningScope | undefined;
}): Promise<AwsS3Client> => {
  if (!isScopedSigningEnabled()) {
    return await getAwsS3Client();
  }

  if (!scope) {
    return await getAwsS3Client();
  }

  assertKeyInSigningScope(key, scope);

  return await getScopedAwsS3Client(scope, actions, expiresIn);
};

/**
 * Maximum lifetime (900 seconds / 15 minutes) for any presigned S3 download URL.
 *
 * Revocation-lag contract: a presigned S3 GET URL is a bearer credential that
 * S3 honors until `X-Amz-Expires` elapses; membership removal, workspace access
 * revocation, or file deletion cannot revoke an already-issued S3 signature
 * before expiry. Bounding every presigned download URL to at most 15 minutes
 * (and further capping synthetic-principal downloads to 60 seconds / remaining
 * session lifetime via `issueSessionBoundCredentialTtl`) limits the post-revocation
 * window, while STS scoped signing binds the signature to the tenant's
 * `org/` or `org/workspace/` key prefix.
 */
export const MAX_PRESIGNED_DOWNLOAD_URL_TTL_SECONDS = 15 * 60;

const downloadExpiryBoundsError = (expiresIn: number): S3PresignError | null =>
  !Number.isFinite(expiresIn) ||
  expiresIn < 1 ||
  expiresIn > MAX_PRESIGNED_DOWNLOAD_URL_TTL_SECONDS
    ? new S3PresignError({
        message: `Presigned download URL lifetime must be between 1 and ${MAX_PRESIGNED_DOWNLOAD_URL_TTL_SECONDS} seconds`,
      })
    : null;

/**
 * Longest presign expiry the warmed session must be able to cover. Matches
 * `MAX_PRESIGNED_DOWNLOAD_URL_TTL_SECONDS`: a warmed session passes
 * `hasScopedSessionTimeForPresign` for any presign up to this expiry.
 */
const PREWARM_PRESIGN_EXPIRES_IN_SECONDS =
  MAX_PRESIGNED_DOWNLOAD_URL_TTL_SECONDS;

/**
 * Fire-and-forget warmup of a workspace's scoped download-signing session.
 *
 * Under scoped signing (AWS prod), the FIRST presign for a given
 * organization/workspace scope pays a full STS AssumeRole round trip, which
 * surfaced as a >1s TTFB tail on the first `GET /files/:id/url` after
 * opening a workspace. Warming the session when the workspace is activated
 * (see handlers/workspaces/update-active.ts) moves that round trip off the
 * file-open path; the session is then cached for ~1h like any other scoped
 * client. No-op when scoped signing is not configured. Callers run this
 * detached and capture failures as telemetry — the real presign path keeps
 * its own error handling either way.
 */
export const prewarmScopedDownloadSigning = async (
  scope: S3SigningScope,
): Promise<void> => {
  if (!isScopedSigningEnabled()) {
    return;
  }
  await getScopedAwsS3Client(
    scope,
    [S3_GET_OBJECT_ACTION],
    PREWARM_PRESIGN_EXPIRES_IN_SECONDS,
  );
};

/**
 * Test seam: point the SDK clients this module builds at `endpoint`, an
 * in-process store speaking the S3 wire protocol (see
 * `tests/helpers/fake-s3.ts`), so `copyObject` and `headObject` run for real
 * instead of being replaced by a module mock.
 */
export const configureS3PresignForTesting = ({
  endpoint,
}: {
  endpoint: string;
}): void => {
  _endpointOverride = endpoint;
  _clientPromise = null;
};

/** Reset the cached client. Test seam; not used in prod. */
export const resetAwsS3ClientForTesting = (): void => {
  _endpointOverride = null;
  _clientPromise = null;
  _stsClientPromise = null;
  for (const entry of _scopedClientCache.values()) {
    disposeScopedClient(entry);
  }
  _scopedClientCache = new Map();
  scopedS3ClientFactory = buildScopedAwsS3Client;
  isScopedSigningEnabled = shouldUseScopedSigning;
  tenantS3OperationHooks = DEFAULT_TENANT_S3_OPERATION_HOOKS;
};

const transferSignedObject = async (
  url: string,
  init: Parameters<typeof fetchWithTimeout>[1],
) =>
  // oxlint-disable-next-line require-safe-outbound-target/require-safe-outbound-target -- internal upload reservations and reads on the configured S3 origin
  await fetchWithTimeout(url, init);

/**
 * PUT bytes to a presigned upload URL that Stella's own upload
 * reservation issued, with the headers it signed. Rejects on a
 * transport failure; the status is the caller's to judge.
 */
export const putPresignedUpload = async ({
  bytes,
  headers,
  timeoutMs,
  url,
}: {
  bytes: Uint8Array;
  headers: Record<string, string>;
  timeoutMs: number;
  url: string;
}): Promise<Response> =>
  await transferSignedObject(url, {
    method: "PUT",
    headers,
    // Copy into an ArrayBuffer-backed view. `safeOutboundFetchBytes` may
    // return a Uint8Array<ArrayBufferLike>; DOM fetch deliberately rejects
    // SharedArrayBuffer-backed bodies even though Bun's narrower fetch
    // types accept the wider view.
    body: new Uint8Array(bytes).buffer,
    timeoutMs,
  });

/**
 * Generate a presigned PUT URL bound to a specific object and an
 * exact set of headers. The returned `headers` map MUST be sent
 * verbatim by the client; deviating from any signed header makes
 * S3 reject the upload with `403 SignatureDoesNotMatch`.
 */
export const presignUploadUrl = async ({
  userId,
  key,
  expiresIn,
  contentType,
  contentLength,
  sha256Base64,
  scope,
  tagAsTemporaryUpload = false,
}: PresignUploadOptions): Promise<
  Result<PresignUploadResult, S3PresignError>
> => {
  requireSessionCredentialIssuer("signedUpload", {
    userId,
    organizationId: scope?.organizationId,
  });
  return await Result.tryPromise({
    try: async () => {
      const client = await getPresignClient({
        expiresIn,
        key,
        scope,
        actions: tagAsTemporaryUpload
          ? ["s3:PutObject", "s3:PutObjectTagging"]
          : ["s3:PutObject"],
      });
      const command = new PutObjectCommand({
        Bucket: envBase.S3_BUCKET,
        Key: key,
        ContentType: contentType,
        ContentLength: contentLength,
        ChecksumSHA256: sha256Base64,
        ChecksumAlgorithm: "SHA256",
        ...(tagAsTemporaryUpload ? { Tagging: TEMP_UPLOAD_TAGGING } : {}),
      });

      // SDK v3 hoists `x-amz-*` headers into the query string by
      // default when presigning. The SigV4 signature covers the
      // whole query string, so a hoisted header still can't be
      // tampered with — but a hoisted header doesn't *force* the
      // client to send the matching header to S3, and S3 only
      // verifies the body against `x-amz-checksum-sha256` when it
      // arrives as a request header. Without that, a client could
      // upload bytes that don't match the checksum and S3 would
      // silently accept them, breaking the integrity gate that
      // finalize relies on. `unhoistableHeaders` keeps the checksum
      // pair in the request-header list and `signableHeaders`
      // forces them into `X-Amz-SignedHeaders` so the client is
      // required to send them with the exact values the API
      // committed to. `signableHeaders` for `content-type` and
      // `content-length` pins those too.
      const url = await getSignedUrl(client, command, {
        expiresIn,
        signableHeaders: new Set([
          "content-type",
          "content-length",
          "x-amz-checksum-sha256",
          "x-amz-sdk-checksum-algorithm",
          ...(tagAsTemporaryUpload ? ["x-amz-tagging"] : []),
        ]),
        unhoistableHeaders: new Set([
          "x-amz-checksum-sha256",
          "x-amz-sdk-checksum-algorithm",
          ...(tagAsTemporaryUpload ? ["x-amz-tagging"] : []),
        ]),
      });

      const headers: PresignedUploadHeaders = {
        "content-type": contentType,
        "content-length": String(contentLength),
        "x-amz-checksum-sha256": sha256Base64,
        "x-amz-sdk-checksum-algorithm": "SHA256",
        ...(tagAsTemporaryUpload
          ? { "x-amz-tagging": TEMP_UPLOAD_TAGGING }
          : {}),
      };

      return { url, headers };
    },
    catch: (cause) =>
      new S3PresignError({
        message: "Failed to generate presigned upload URL",
        cause,
      }),
  });
};

export type SignedDownloadSource =
  | { kind: "request"; sessionId: string }
  | { kind: "background"; reason: string };

/**
 * The source of a download a caller asked for: bound to their browser session,
 * or, for a credential that has none (an MCP session), not bound to a session.
 */
export const callerDownloadSource = (session: {
  readonly id: string | null;
}): SignedDownloadSource =>
  session.id === null
    ? {
        kind: "background",
        reason: "requested with a credential that has no browser session",
      }
    : { kind: "request", sessionId: session.id };

export type PresignDownloadOptions = {
  userId: string | null;
  organizationId?: string | null;
  email?: string;
  expiresIn: number;
  source: SignedDownloadSource;
  readSessionAuthority: SyntheticSessionAuthorityReader;
  fileName?: string;
  scope?: S3SigningScope;
};

const refuseBackgroundSessionAuthority: SyntheticSessionAuthorityReader =
  async () => await Promise.resolve(null);

type PresignInternalDownloadOptions = Pick<
  PresignDownloadOptions,
  "expiresIn" | "fileName" | "scope"
>;

/** Sign a server-internal fetch. The URL must never be returned to a caller. */
const presignInternalDownloadUrl = async (
  key: string,
  { expiresIn, fileName, scope }: PresignInternalDownloadOptions,
): Promise<string> => {
  const expiryError = downloadExpiryBoundsError(expiresIn);
  if (expiryError !== null) {
    return await Promise.reject(expiryError);
  }
  const result = await Result.tryPromise({
    try: async () => {
      const client = await getPresignClient({
        expiresIn,
        key,
        scope,
        actions: ["s3:GetObject"],
      });
      return await getSignedUrl(
        client,
        new GetObjectCommand({
          Bucket: envBase.S3_BUCKET,
          Key: key,
          ResponseCacheControl: PRIVATE_CACHE_CONTROL,
          ...(fileName
            ? { ResponseContentDisposition: contentDisposition(fileName) }
            : {}),
        }),
        { expiresIn },
      );
    },
    catch: (cause) =>
      new S3PresignError({
        message: "Failed to generate presigned download URL",
        cause,
      }),
  });

  if (Result.isError(result)) {
    throw result.error;
  }

  return result.value;
};

/**
 * A signed download link and when it stops working. The expiry follows the
 * lifetime actually issued, which a session-bound principal may get shorter
 * than requested, and is taken before signing so the link outlives it.
 */
export type IssuedDownloadLink = {
  readonly url: string;
  readonly expiresAt: Temporal.Instant;
};

export const issueDownloadLink = async (
  key: string,
  {
    userId,
    email,
    scope,
    organizationId = scope?.organizationId,
    expiresIn,
    source,
    readSessionAuthority,
    fileName,
  }: PresignDownloadOptions,
): Promise<IssuedDownloadLink> => {
  const expiryError = downloadExpiryBoundsError(expiresIn);
  if (expiryError !== null) {
    return await Promise.reject(expiryError);
  }
  // SigV4 dates a signature to the whole second (X-Amz-Date), so the stated
  // expiry counts from that second, never later than storage's own.
  const issuedAt = Temporal.Now.instant().round({
    smallestUnit: "second",
    roundingMode: "floor",
  });
  const issuedExpiresIn = await issueSessionBoundCredentialTtl(
    "signedDownload",
    {
      userId,
      email,
      organizationId,
      fileOrganizationId: scope?.organizationId,
      requestedTtlSeconds: expiresIn,
      now: new Date(issuedAt.epochMilliseconds),
      sessionId: source.kind === "request" ? source.sessionId : null,
      readSessionAuthority:
        source.kind === "request"
          ? readSessionAuthority
          : refuseBackgroundSessionAuthority,
    },
  );
  const url = await presignInternalDownloadUrl(key, {
    expiresIn: issuedExpiresIn,
    ...(fileName === undefined ? {} : { fileName }),
    ...(scope === undefined ? {} : { scope }),
  });
  markContentDeliveryIntent();
  return { url, expiresAt: issuedAt.add({ seconds: issuedExpiresIn }) };
};

export const presignDownloadUrl = async (
  key: string,
  options: PresignDownloadOptions,
): Promise<string> => (await issueDownloadLink(key, options)).url;

export type HeadObjectResult = {
  /** Size in bytes as reported by S3 (after the upload completed). */
  contentLength: number;
  /** Base64 SHA-256 stored on the object, if it was uploaded with one. */
  checksumSHA256: string | null;
  checksumType?: "COMPOSITE" | "FULL_OBJECT";
  lastModified: Date | null;
  /** The object's validator; a `-N` suffix marks an N-part upload. */
  etag?: string;
};

/**
 * Read an object's actual size and stored SHA-256 from S3. Used by
 * the finalize handler to verify the client uploaded what they
 * said they would. The checksum is only present when the upload
 * was made with `x-amz-checksum-sha256` and the client requested
 * checksum mode — both of which the presign helper above enforces.
 * Fails with `S3ObjectMissingError` only when the store confirms the key is
 * empty; any other failure is an `S3PresignError`.
 */
export const headObject = async (
  key: string,
  signal?: AbortSignal,
): Promise<Result<HeadObjectResult, S3ObjectMissingError | S3PresignError>> =>
  await Result.tryPromise({
    try: async () => {
      const requestTimeout = AbortSignal.timeout(AWS_SDK_REQUEST_TIMEOUT_MS);
      const client = await getAwsS3Client();
      const response = await client.send(
        new HeadObjectCommand({
          Bucket: envBase.S3_BUCKET,
          Key: key,
          ChecksumMode: "ENABLED",
        }),
        {
          abortSignal:
            signal === undefined
              ? requestTimeout
              : AbortSignal.any([signal, requestTimeout]),
        },
      );
      return {
        contentLength: response.ContentLength ?? 0,
        checksumSHA256: response.ChecksumSHA256 ?? null,
        ...(response.ChecksumType === undefined
          ? {}
          : { checksumType: response.ChecksumType }),
        lastModified: response.LastModified ?? null,
        ...(response.ETag === undefined ? {} : { etag: response.ETag }),
      };
    },
    catch: (cause) =>
      isMissingS3ObjectError(cause)
        ? new S3ObjectMissingError({ message: "Object not found", cause })
        : new S3PresignError({
            message: "Failed to head object",
            cause,
          }),
  });

/**
 * Server-side documents-bucket copy without pulling bytes through the API
 * task. Upload finalization promotes a scanned staged object; workspace and
 * entity duplication create independently owned durable objects. We prefer
 * this documented SDK v3 primitive over Bun's `write(target, file(source))`,
 * whose copy behaviour is not promised by its types.
 */
export const copyObject = async (
  sourceKey: string,
  destKey: string,
): Promise<Result<void, S3PresignError>> =>
  await Result.tryPromise({
    try: async () => {
      const client = await getAwsS3Client();
      await client.send(
        new CopyObjectCommand({
          Bucket: envBase.S3_BUCKET,
          // CopySource needs the bucket prefix and URL-encoded key.
          CopySource: `${envBase.S3_BUCKET}/${encodeURIComponent(sourceKey)}`,
          Key: destKey,
          // Staged uploads carry a lifecycle tag; durable objects must not.
          TaggingDirective: "REPLACE",
          Tagging: "",
        }),
        { abortSignal: AbortSignal.timeout(AWS_SDK_REQUEST_TIMEOUT_MS) },
      );
    },
    catch: (cause) =>
      new S3PresignError({
        message: "Failed to copy object",
        cause,
      }),
  });

const assignedObjectUrl = (key: string) => {
  const endpoint = s3Endpoint();
  const bucket = envBase.S3_BUCKET;
  const origin = signedObjectOrigin({ endpoint, bucket });
  const url = new URL(origin);
  url.pathname =
    origin === new URL(endpoint).origin ? `/${bucket}/${key}` : `/${key}`;
  return url;
};

const unavailable = () =>
  new S3PresignError({ message: "Assigned document unavailable" });

const rejectAssignedSource = (): never =>
  usableTenantBody<never>(Result.err(unavailable()));

export const presignAssignedSource = async (
  key: FileKey,
  scope: S3SigningScope,
) => {
  if (!isScopedSigningEnabled() || !scope.workspaceId || scope.assignedRead) {
    return rejectAssignedSource();
  }
  assertKeyInSigningScope(key, scope);
  const expiresAt = Temporal.Now.instant().epochMilliseconds + 120_000;
  const signed = URL.parse(
    await presignInternalDownloadUrl(key, { scope, expiresIn: 120 }),
  );
  const expected = assignedObjectUrl(key);
  if (
    !signed ||
    signed.origin !== expected.origin ||
    signed.pathname !== expected.pathname ||
    !signed.searchParams.has("X-Amz-Signature")
  ) {
    return rejectAssignedSource();
  }
  return { key, query: signed.search, expiresAt };
};

// The caller receives a function. Signed parameters stay out of logged scopes.
// Derive both authority and path locally, even for an authenticated envelope.
export const assignedSourceReader =
  (input: { key: string; query: string; expiresAt: number }): AssignedRead =>
  async (key, signal) => {
    if (
      input.key !== key ||
      Temporal.Now.instant().epochMilliseconds >= input.expiresAt
    ) {
      return rejectAssignedSource();
    }
    const url = assignedObjectUrl(key);
    url.search = input.query;
    if (!url.searchParams.has("X-Amz-Signature")) {
      return rejectAssignedSource();
    }
    const result = await Result.tryPromise({
      try: async () =>
        await transferSignedObject(url.href, {
          method: "GET",
          redirect: "error",
          credentials: "omit",
          signal,
          timeout: { type: "headers", ms: AWS_SDK_REQUEST_TIMEOUT_MS },
        }),
      catch: unavailable,
    });
    const response = usableTenantBody(result);
    const sizeBytes = parseContentLengthHeader(
      response.headers.get("content-length"),
    );
    if (response.status !== 200 || !response.body || sizeBytes === undefined) {
      await response.body?.cancel();
      return rejectAssignedSource();
    }
    return { body: response.body, sizeBytes };
  };

const readAssignedBytes = async (
  read: AssignedRead,
  scope: S3SigningScope,
  key: string,
  { signal, maxBytes }: TenantReadBounds,
) => {
  assertKeyInSigningScope(key, scope);
  const { body, sizeBytes } = await read(key, signal);
  if (sizeBytes > maxBytes) {
    await body.cancel();
    return usableTenantBody<never>(
      Result.err(
        new S3ObjectTooLargeError({
          message: "Document exceeds read limit",
          maxBytes,
        }),
      ),
    );
  }
  const bytes = await readCappedBytes(body, maxBytes);
  if (!bytes || bytes.byteLength !== sizeBytes) {
    return rejectAssignedSource();
  }
  return bytes;
};
