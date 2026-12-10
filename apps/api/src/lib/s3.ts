import {
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  GetObjectTaggingCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  PutObjectTaggingCommand,
  S3Client as AwsS3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { panic, Result, TaggedError } from "better-result";
import { S3Client } from "bun";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";

import { backoffDelay } from "@stll/concurrency/backoff-delay";
import { classifyFailure } from "@stll/errors";
import {
  BodyByteLimitError,
  readBodyWithIdleDeadline,
} from "@stll/fetch/body-reader";
import { createSha256 } from "@stll/sha256/bun";
import { readCappedBytes } from "@stll/skills/streaming";
import { Temporal } from "@stll/time";

import { envBase } from "@/api/env-base";
import type { SafeId } from "@/api/lib/branded-types";
import { errorSystemFields, safeErrorCode } from "@/api/lib/errors/utils";
import { withPublicReadIo } from "@/api/lib/legal-search/public-read-timeout-context";
import { logger } from "@/api/lib/observability/logger";
import {
  meterStorageRead,
  meterStorageReadStream,
  recordReadWork,
} from "@/api/lib/observability/request-work";
import {
  createS3CredentialGuard,
  type S3CredentialGuard,
  type S3CredentialRefreshOptions,
} from "@/api/lib/s3/credential-guard";
import {
  credentialsFromEnvValues,
  isUsableStaticCredential,
  type OptionalS3Credentials,
} from "@/api/lib/s3/credentials";
import {
  createMultipartSink,
  MULTIPART_MAX_PARTS,
} from "@/api/lib/s3/multipart-sink";
import { isRecord } from "@/api/lib/type-guards";
import { withTimeout } from "@/api/lib/with-timeout";

type S3Credentials = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
};

class S3ObjectReadError extends TaggedError("S3ObjectReadError")<{
  message: string;
  cause?: unknown;
  status?: number;
  code?: string;
}> {}

type CredentialRuntimeEnv = Record<string, string | undefined>;
type Fetcher = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => ReturnType<typeof fetch>;
type S3CredentialsProvider = "auto" | "env" | "aws-runtime" | "none";

const ECS_CREDENTIALS_BASE_URL = "http://169.254.170.2";

const isCredentialsShape = (
  value: unknown,
): value is {
  AccessKeyId: string;
  SecretAccessKey: string;
  Token: string;
} =>
  typeof value === "object" &&
  value !== null &&
  "AccessKeyId" in value &&
  "SecretAccessKey" in value &&
  "Token" in value &&
  typeof value.AccessKeyId === "string" &&
  typeof value.SecretAccessKey === "string" &&
  typeof value.Token === "string";

type CredentialResponseOptions<T> = {
  url: string;
  fetchImpl: Fetcher;
  consume: (bytes: Uint8Array) => T | Promise<T>;
  signal?: AbortSignal | undefined;
  headers?: Record<string, string> | undefined;
  method?: string;
};

const readCredentialResponse = async <T>({
  url,
  fetchImpl,
  consume,
  signal,
  headers,
  method,
}: CredentialResponseOptions<T>): Promise<Result<T, unknown>> => {
  const fetched = await Result.tryPromise({
    try: async () =>
      await withPublicReadIo(
        "object-storage",
        async (io) =>
          await io.fetch(
            // oxlint-disable-next-line require-safe-outbound-target/require-safe-outbound-target -- url comes only from this module's AWS metadata endpoints or the operator's AWS_CONTAINER_CREDENTIALS_FULL_URI, never request input
            url,
            {
              ...(headers === undefined ? {} : { headers }),
              ...(method === undefined ? {} : { method }),
              signal,
              timeout: { type: "headers", ms: 2000 },
            },
            async (response) => {
              if (!response.ok) {
                return Result.err(
                  new S3ObjectReadError({
                    message: "Credential endpoint did not answer successfully",
                    status: response.status,
                  }),
                );
              }
              const bytes = await readBodyWithIdleDeadline(response, {
                idleMs: 2000,
                signal,
              });
              return Result.ok(await consume(bytes));
            },
            fetchImpl,
          ),
      ),
    catch: (error: unknown) => error,
  });
  return Result.isError(fetched) ? fetched : fetched.value;
};

const fetchCredentialJson = async (
  url: string,
  {
    fetchImpl,
    headers,
    signal,
  }: {
    signal?: AbortSignal;
    fetchImpl: Fetcher;
    headers?: Record<string, string>;
  },
): Promise<S3Credentials | null> => {
  // An unreachable or malformed endpoint means this credential source is not
  // available here; the caller falls through to the next one.
  signal?.throwIfAborted();
  const fetched = await readCredentialResponse({
    url,
    fetchImpl,
    headers,
    signal,
    consume: (bytes) => {
      const creds: unknown = JSON.parse(new TextDecoder().decode(bytes));
      if (!isCredentialsShape(creds)) {
        return null;
      }
      return {
        accessKeyId: creds.AccessKeyId,
        secretAccessKey: creds.SecretAccessKey,
        sessionToken: creds.Token,
      };
    },
  });
  signal?.throwIfAborted();
  return fetched.unwrapOr(null);
};

/**
 * The container credential endpoint this runtime is configured to use, or null
 * when it is not configured or the configuration is unusable.
 *
 * A URL here means a task role is intended and reachable, which is what makes
 * an IMDS fallback a widening rather than a retry. A malformed URI returns null
 * and keeps its long-standing "ignore and carry on" behaviour.
 */
const containerCredentialsUrl = (
  runtimeEnv: CredentialRuntimeEnv,
): string | null => {
  const relativeUri = runtimeEnv["AWS_CONTAINER_CREDENTIALS_RELATIVE_URI"];
  const fullUri = runtimeEnv["AWS_CONTAINER_CREDENTIALS_FULL_URI"];

  if (relativeUri) {
    if (!relativeUri.startsWith("/")) {
      return null;
    }
    return `${ECS_CREDENTIALS_BASE_URL}${relativeUri}`;
  }

  if (!fullUri) {
    return null;
  }

  const parsedUrl = URL.parse(fullUri);
  if (
    parsedUrl === null ||
    (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:")
  ) {
    return null;
  }
  return parsedUrl.toString();
};

const fetchEcsCredentials = async ({
  fetchImpl = fetch,
  runtimeEnv = process.env,
  signal,
}: {
  signal?: AbortSignal;
  fetchImpl?: Fetcher;
  runtimeEnv?: CredentialRuntimeEnv;
} = {}): Promise<
  | { status: "loaded"; credentials: S3Credentials }
  | { status: "unconfigured" }
  | { status: "unavailable" }
> => {
  signal?.throwIfAborted();
  const url = containerCredentialsUrl(runtimeEnv);
  if (!url) {
    return { status: "unconfigured" };
  }

  const headers: Record<string, string> = {};
  const authorizationToken = runtimeEnv["AWS_CONTAINER_AUTHORIZATION_TOKEN"];
  const authorizationTokenFile =
    runtimeEnv["AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE"];

  if (authorizationToken) {
    headers["Authorization"] = authorizationToken;
  } else if (authorizationTokenFile) {
    // The token file is configured, so an unreadable one is a
    // misconfiguration, not an optional read. Sending the credential request
    // without the header can only fail at the endpoint, several layers away
    // from the cause; report it here and let the caller fall through to the
    // next credential source.
    const token = await Result.tryPromise(async () =>
      signal === undefined
        ? await Bun.file(authorizationTokenFile).text()
        : await readFile(authorizationTokenFile, {
            encoding: "utf-8",
            signal,
          }),
    );
    signal?.throwIfAborted();
    if (token.isErr()) {
      logger.warn(
        "s3.container_credentials_token_unreadable",
        errorSystemFields(
          classifyFailure(token.error, "credentials_token_unreadable"),
        ),
      );
      return { status: "unavailable" };
    }
    headers["Authorization"] = token.value.trim();
  }

  const credentials = await fetchCredentialJson(url, {
    fetchImpl,
    headers,
    ...(signal === undefined ? {} : { signal }),
  });
  return credentials === null
    ? { status: "unavailable" }
    : { status: "loaded", credentials };
};

/**
 * Fetch temporary credentials from EC2 Instance Metadata
 * Service (IMDSv2). Bun's S3Client resolves credentials
 * from constructor options or AWS_* env vars but does NOT
 * query IMDS directly.
 *
 * Returns null when not running on EC2 (local dev).
 */
const fetchImdsCredentials = async ({
  fetchImpl = fetch,
  signal,
}: {
  signal?: AbortSignal;
  fetchImpl?: Fetcher;
} = {}): Promise<S3Credentials | null> => {
  // Off EC2 the metadata endpoint does not answer; that is the local-dev case,
  // not a failure.
  signal?.throwIfAborted();
  const token = await readCredentialResponse({
    url: "http://169.254.169.254/latest/api/token",
    fetchImpl,
    method: "PUT",
    headers: { "X-aws-ec2-metadata-token-ttl-seconds": "300" },
    signal,
    consume: (bytes) => new TextDecoder().decode(bytes),
  });
  const fetched = await token.andThenAsync(async (imdsToken) => {
    const role = await readCredentialResponse({
      url: "http://169.254.169.254/latest/meta-data/iam/security-credentials/",
      fetchImpl,
      headers: { "X-aws-ec2-metadata-token": imdsToken },
      signal,
      consume: (bytes) => new TextDecoder().decode(bytes).trim(),
    });
    return await role.andThenAsync(async (roleName) => {
      const credentials = await readCredentialResponse({
        url: `http://169.254.169.254/latest/meta-data/iam/security-credentials/${roleName}`,
        fetchImpl,
        headers: { "X-aws-ec2-metadata-token": imdsToken },
        signal,
        consume: (bytes): unknown =>
          JSON.parse(new TextDecoder().decode(bytes)),
      });
      return credentials.map((creds) => {
        if (!isCredentialsShape(creds)) {
          return null;
        }
        return {
          accessKeyId: creds.AccessKeyId,
          secretAccessKey: creds.SecretAccessKey,
          sessionToken: creds.Token,
        };
      });
    });
  });
  signal?.throwIfAborted();
  return fetched.unwrapOr(null);
};

// Set only by `configureS3ForTesting`; production always uses the env.
let _endpointOverride: string | null = null;
let _writeTimeoutOverride: number | null = null;
const s3Endpoint = (): string => _endpointOverride ?? envBase.S3_ENDPOINT;

const buildS3Client = (
  bucket: string,
  creds?: OptionalS3Credentials | null,
): S3Client =>
  new S3Client({
    acl: "private",
    bucket,
    endpoint: s3Endpoint(),
    region: envBase.S3_REGION,
    ...(creds
      ? {
          accessKeyId: creds.accessKeyId,
          secretAccessKey: creds.secretAccessKey,
          ...(creds.sessionToken ? { sessionToken: creds.sessionToken } : {}),
        }
      : {}),
  });

const isAwsS3Endpoint = (endpoint: string): boolean => {
  const host = URL.parse(endpoint)?.hostname.toLowerCase();
  return (
    host !== undefined && host.includes("s3") && host.endsWith(".amazonaws.com")
  );
};

const isPathStyleRequired = (endpoint: string): boolean =>
  !isAwsS3Endpoint(endpoint);

const buildAbortableS3Client = (
  creds?: OptionalS3Credentials | null,
): AwsS3Client =>
  new AwsS3Client({
    region: envBase.S3_REGION,
    endpoint: s3Endpoint(),
    forcePathStyle: isPathStyleRequired(s3Endpoint()),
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

/** The legal-corpus bucket; falls back to the default bucket in dev. */
const corpusBucket = (): string =>
  envBase.LEGAL_CORPUS_S3_BUCKET ?? envBase.S3_BUCKET;

type ResolveS3CredentialsOptions = {
  signal?: AbortSignal;
  endpoint?: string;
  fetchImpl?: Fetcher;
  provider?: S3CredentialsProvider;
  runtimeEnv?: CredentialRuntimeEnv;
  staticCredentials?: OptionalS3Credentials | null;
};

const staticCredentialsFromEnv = (): OptionalS3Credentials | null =>
  credentialsFromEnvValues(
    envBase.S3_ACCESS_KEY_ID,
    envBase.S3_SECRET_ACCESS_KEY,
  );

type ResolveAwsRuntimeCredentialsOptions = {
  fetchImpl: Fetcher;
  runtimeEnv: CredentialRuntimeEnv;
  signal?: AbortSignal;
};

const resolveAwsRuntimeCredentials = async ({
  fetchImpl,
  runtimeEnv,
  signal,
}: ResolveAwsRuntimeCredentialsOptions): Promise<S3Credentials | null> => {
  signal?.throwIfAborted();
  const ecsOutcome = await fetchEcsCredentials({
    fetchImpl,
    runtimeEnv,
    ...(signal === undefined ? {} : { signal }),
  });
  if (ecsOutcome.status === "loaded") {
    return ecsOutcome.credentials;
  }

  // A task configured for container credentials does not fall through to the
  // instance role. IMDS answers with the EC2 instance's role, which on ECS is
  // the host's and is routinely broader than the task's, so treating an
  // unreadable token file or a failed container request as "try the next
  // source" would quietly widen the credentials the process runs under. No
  // container configuration means no such boundary to cross, and IMDS is then
  // the ordinary next source.
  if (containerCredentialsUrl(runtimeEnv)) {
    logger.warn("s3.container_credentials_unavailable", {
      "fallback.suppressed": "imds",
    });
    return null;
  }

  const imdsCredentials = await fetchImdsCredentials({
    fetchImpl,
    ...(signal === undefined ? {} : { signal }),
  });
  if (imdsCredentials) {
    return imdsCredentials;
  }

  return null;
};

export const resolveS3Credentials = async ({
  endpoint = envBase.S3_ENDPOINT,
  fetchImpl = fetch,
  provider = envBase.S3_CREDENTIALS_PROVIDER,
  runtimeEnv = process.env,
  staticCredentials = staticCredentialsFromEnv(),
  signal,
}: ResolveS3CredentialsOptions = {}): Promise<OptionalS3Credentials | null> => {
  signal?.throwIfAborted();
  if (provider === "none") {
    return null;
  }

  if (provider === "env") {
    return staticCredentials;
  }

  if (provider === "aws-runtime") {
    return await resolveAwsRuntimeCredentials({
      fetchImpl,
      runtimeEnv,
      ...(signal === undefined ? {} : { signal }),
    });
  }

  if (!isAwsS3Endpoint(endpoint)) {
    return (
      staticCredentials ??
      (await resolveAwsRuntimeCredentials({
        fetchImpl,
        runtimeEnv,
        ...(signal === undefined ? {} : { signal }),
      }))
    );
  }

  const awsRuntimeCredentials = await resolveAwsRuntimeCredentials({
    fetchImpl,
    runtimeEnv,
    ...(signal === undefined ? {} : { signal }),
  });
  if (awsRuntimeCredentials) {
    return awsRuntimeCredentials;
  }

  return staticCredentials;
};

/** Imported by the isolated credential-refresh child process in s3.test.ts. @public */
export class S3DeadlineCredentialsError extends TaggedError(
  "S3DeadlineCredentialsError",
)<{
  message: string;
}> {}

/** A bounded job must not fall through to the SDK's unbounded credential chain. */
const resolveRefreshCredentials = async (
  s3Policy?: S3CredentialRefreshOptions,
) => {
  const signal = s3Policy?.signal;
  const credentials = await resolveS3Credentials({
    ...(signal === undefined ? {} : { signal }),
  });
  signal?.throwIfAborted();
  if (
    signal !== undefined &&
    (credentials === null ||
      !isUsableStaticCredential(credentials.accessKeyId) ||
      !isUsableStaticCredential(credentials.secretAccessKey))
  ) {
    throw new S3DeadlineCredentialsError({
      message:
        "Deadline-bound S3 operations require complete explicit credentials",
    });
  }
  return credentials;
};

/**
 * Recreate the S3 client with fresh credentials. The default
 * auto mode prefers AWS runtime roles for AWS S3 endpoints and
 * static env credentials for S3-compatible endpoints.
 *
 * Call at process startup and periodically in long-running
 * processes to prevent STS credential expiry.
 */
export const refreshS3 = async (
  s3Policy?: S3CredentialRefreshOptions,
): Promise<void> => {
  const credentials = await resolveRefreshCredentials(s3Policy);
  s3Policy?.signal.throwIfAborted();
  _client = buildS3Client(envBase.S3_BUCKET, credentials);
  _abortableClient = buildAbortableS3Client(credentials);
  _clientCreatedAt = Temporal.Now.instant().epochMilliseconds;
  _clientCredentialMode = s3Policy?.mode ?? "default";
};

const CREDENTIAL_MAX_AGE_MS = 50 * 60 * 1000;

// Lazily built so that importing this module's pure helpers does not
// construct an S3 client at import time. refreshS3() — called at startup and
// periodically — replaces the client with credentials resolved via
// the configured provider.
let _client: S3Client | null = null;
let _abortableClient: AwsS3Client | null = null;
let _clientCreatedAt = 0;
let _clientCredentialMode: "default" | S3CredentialRefreshOptions["mode"] =
  "default";

/**
 * Returns the S3 client, building one from static env credentials on
 * first use. In normal operation refreshS3() runs at startup before
 * any request, so the lazy build here is only a fallback.
 */
export const getS3 = (): S3Client => {
  _client ??= buildS3Client(envBase.S3_BUCKET, staticCredentialsFromEnv());
  return _client;
};

const getAbortableS3 = (): AwsS3Client => {
  _abortableClient ??= buildAbortableS3Client(staticCredentialsFromEnv());
  return _abortableClient;
};

/**
 * The AWS SDK client on the documents credentials, rebuilt first when they
 * are past their horizon, for readers that own their bucket and abort signal.
 */
export const getFreshAbortableS3 = async (): Promise<AwsS3Client> => {
  await documentsCredentials.refreshStale();
  return getAbortableS3();
};

/** True when credentials are older than 50 minutes (or not yet built). */
export const isS3Stale = (): boolean =>
  !_client ||
  Temporal.Now.instant().epochMilliseconds - _clientCreatedAt >
    CREDENTIAL_MAX_AGE_MS;

// Separate client for the legal-corpus bucket. Shares the credential
// resolver but targets a different bucket, with its own staleness clock
// so the long-running ingestion daemon refreshes both before STS expiry.
let _corpusClient: S3Client | null = null;
let _abortableCorpusClient: AwsS3Client | null = null;
let _corpusClientCreatedAt = 0;
let _corpusCredentialMode: "default" | S3CredentialRefreshOptions["mode"] =
  "default";

export const refreshCorpusS3 = async (
  s3Policy?: S3CredentialRefreshOptions,
): Promise<void> => {
  const credentials = await resolveRefreshCredentials(s3Policy);
  s3Policy?.signal.throwIfAborted();
  _corpusClient = buildS3Client(corpusBucket(), credentials);
  _abortableCorpusClient = buildAbortableS3Client(credentials);
  _corpusClientCreatedAt = Temporal.Now.instant().epochMilliseconds;
  _corpusCredentialMode = s3Policy?.mode ?? "default";
};

const getCorpusS3 = (): S3Client => {
  _corpusClient ??= buildS3Client(corpusBucket(), staticCredentialsFromEnv());
  return _corpusClient;
};

const getAbortableCorpusS3 = (): AwsS3Client => {
  _abortableCorpusClient ??= buildAbortableS3Client(staticCredentialsFromEnv());
  return _abortableCorpusClient;
};

export const isCorpusS3Stale = (): boolean =>
  !_corpusClient ||
  Temporal.Now.instant().epochMilliseconds - _corpusClientCreatedAt >
    CREDENTIAL_MAX_AGE_MS;

const documentsCredentials = createS3CredentialGuard({
  isStale: (options) =>
    isS3Stale() ||
    (options !== undefined && _clientCredentialMode !== options.mode),
  refresh: async (s3Policy) => {
    await refreshS3(s3Policy);
  },
});

const corpusCredentials = createS3CredentialGuard({
  isStale: (options) =>
    isCorpusS3Stale() ||
    (options !== undefined && _corpusCredentialMode !== options.mode),
  refresh: async (s3Policy) => {
    await refreshCorpusS3(s3Policy);
  },
});

/**
 * Rebuild the documents-bucket clients when their credentials are past the
 * horizon. Every operation in this module already does it, so this exists for
 * the server's periodic sweep, which refreshes while the process is idle
 * rather than making the next request pay for it.
 */
export const refreshStaleS3 = documentsCredentials.refreshStale;

/** {@link refreshStaleS3} for the legal-corpus bucket. */
export const refreshStaleCorpusS3 = corpusCredentials.refreshStale;

/** One bucket's Bun client plus the guard that keeps its credentials live. */
type ObjectStore = {
  client: () => S3Client;
  run: S3CredentialGuard["run"];
};

const documentsStore: ObjectStore = {
  client: getS3,
  run: documentsCredentials.run,
};

const corpusStore: ObjectStore = {
  client: getCorpusS3,
  run: corpusCredentials.run,
};

const S3_WRITE_TIMEOUT_MS = 15_000;
const S3_WRITE_MAX_ATTEMPTS = 3;
const S3_WRITE_RETRY_BASE_DELAY_MS = 100;

const TEMP_UPLOAD_TAG_KEY = "stella-upload-stage";
const TEMP_UPLOAD_TAG_VALUE = "tmp";
/**
 * The tag the documents bucket's lifecycle expires on. Owned here rather than
 * in the presign module because both a presigned client PUT and a server-side
 * write have to stamp the same value for the backstop to cover both.
 */
export const TEMP_UPLOAD_TAGGING = `${TEMP_UPLOAD_TAG_KEY}=${TEMP_UPLOAD_TAG_VALUE}`;

/**
 * Write failures the service decided on: it received the request, applied a
 * rule, and rejected it. Replaying the same bytes reproduces the same
 * rejection, so a retry only makes the failure arrive later.
 */
const TERMINAL_S3_WRITE_CODES: ReadonlySet<string> = new Set([
  "AccessDenied",
  "EntityTooLarge",
  "InvalidAccessKeyId",
  "InvalidArgument",
  "InvalidRequest",
  "NoSuchBucket",
  "SignatureDoesNotMatch",
]);

/**
 * Everything outside `TERMINAL_S3_WRITE_CODES` retries, including codes we do
 * not recognise. The direction is deliberate: an allowlist of known-transient
 * codes lets the next unrecognised transport failure wedge its caller, which
 * is the bug this helper exists to prevent, while over-retrying costs only the
 * bounded backoff below.
 */
const isTerminalS3WriteError = (error: unknown): boolean =>
  error instanceof Error &&
  TERMINAL_S3_WRITE_CODES.has(safeErrorCode(error) ?? "");

/** Full jitter: spreads concurrent writers instead of resynchronising them. */
const s3WriteRetryDelayMs = (attempt: number): number =>
  backoffDelay(attempt - 1, {
    baseMs: S3_WRITE_RETRY_BASE_DELAY_MS,
    jitter: { type: "full", random: Math.random() },
  });

type S3ObjectWrite = {
  s3Policy?: S3CredentialRefreshOptions;
  signal?: AbortSignal;
  contentType?: string | undefined;
  data: Uint8Array | string;
  /** Persist a full-object S3 checksum for callers that report exact digests. */
  checksumAlgorithm?: "SHA256";
  /**
   * Must be deterministic for the bytes written — a content-addressed key, or
   * one derived from the record's stable identity. A timed-out attempt cannot
   * be cancelled (Bun's S3 client takes no abort signal), so it may still land
   * server-side after this helper has moved on to the next attempt. With a
   * deterministic key that duplicate is a no-op; with a generated key it would
   * leave an orphan object per attempt.
   */
  key: string;
};

type S3ObjectWriter = (write: S3ObjectWrite) => Promise<unknown>;

export const S3_OBJECT_WRITE_CERTAINTY = {
  CONFIRMED: "confirmed",
  UNCERTAIN: "uncertain",
} as const;

export type S3ObjectWriteCertainty =
  (typeof S3_OBJECT_WRITE_CERTAINTY)[keyof typeof S3_OBJECT_WRITE_CERTAINTY];

const writeViaClient: S3ObjectWriter = async ({
  checksumAlgorithm,
  contentType,
  data,
  key,
  signal,
  s3Policy,
}) => {
  if (s3Policy !== undefined || checksumAlgorithm !== undefined) {
    const writeSignal = signal ?? panic("SDK object writes require a deadline");
    writeSignal.throwIfAborted();
    return await documentsCredentials.run(
      async () =>
        await getAbortableS3().send(
          new PutObjectCommand({
            Body: data,
            Bucket: envBase.S3_BUCKET,
            ContentType: contentType,
            Key: key,
            ChecksumAlgorithm: checksumAlgorithm,
          }),
          { abortSignal: writeSignal },
        ),
      s3Policy,
    );
  }
  return await documentsCredentials.run(
    async () =>
      await getS3().write(
        key,
        data,
        contentType === undefined ? undefined : { type: contentType },
      ),
  );
};

export type S3ObjectWriteOwnership =
  | {
      type: "cleanup-intent";
      intent: SafeId<"pendingUpload"> | readonly SafeId<"pendingUpload">[];
    }
  | { type: "fixed-key"; reason: string }
  | { type: "lifecycle-prefix"; prefix: string }
  | { type: "public-corpus" }
  | { type: "derivative"; source: string }
  | { type: "fixture" }
  | { type: "style-set-cleanup"; styleSetId: SafeId<"styleSet"> }
  /**
   * An issuer logo under its profile's logo prefix. The profile row names the
   * current one; every logo change deletes the others under that prefix, so
   * an object a failed change left behind goes with the next one.
   */
  | { type: "seller-logo"; sellerProfileId: SafeId<"sellerProfile"> };

/**
 * Write one object with a per-attempt deadline and a bounded, jittered retry.
 *
 * A bare `getS3().write` has neither. Bun's S3 client holds long-lived
 * connections, so a peer that drops an idle socket surfaces the next write as
 * a transport failure (`ConnectionClosed`) rather than a rejection by the
 * service — transient, and cleared by retrying. Without a retry that failure
 * propagates to the caller, and a caller that holds an ingestion cursor on
 * failure cannot make progress past it.
 *
 * Returns `uncertain` when any earlier attempt failed before a later success:
 * that attempt may still complete after this function returns, so a caller
 * rolling back the owning database pointer must retain durable cleanup.
 * `write` is injected only by tests; production always uses the shared client.
 */
export const writeS3ObjectWithRetry = async (
  object: S3ObjectWrite,
  ownership: S3ObjectWriteOwnership,
  write: S3ObjectWriter = writeViaClient,
): Promise<S3ObjectWriteCertainty> => {
  switch (ownership.type) {
    case "lifecycle-prefix":
      if (!object.key.startsWith(ownership.prefix)) {
        return panic("Object key is outside its cleanup lifecycle prefix");
      }
      break;
    case "cleanup-intent":
    case "fixed-key":
    case "public-corpus":
    case "derivative":
    case "fixture":
    case "style-set-cleanup":
    case "seller-logo":
      break;
    default:
      ownership satisfies never;
      return panic("Unhandled object write ownership");
  }
  const timeoutMs = _writeTimeoutOverride ?? S3_WRITE_TIMEOUT_MS;
  const operationSignal = object.signal ?? object.s3Policy?.signal;
  let lastError: unknown;
  let priorAttemptMayCompleteLate = false;
  for (let attempt = 1; attempt <= S3_WRITE_MAX_ATTEMPTS; attempt += 1) {
    operationSignal?.throwIfAborted();
    const written = await Result.tryPromise({
      try: async () =>
        await withTimeout(
          async (signal) =>
            await write(
              operationSignal === undefined &&
                object.checksumAlgorithm === undefined
                ? object
                : { ...object, signal },
            ),
          {
            signal: operationSignal,
            label: "s3 object write",
            timeoutMs,
          },
        ),
      catch: (cause) => cause,
    });
    operationSignal?.throwIfAborted();
    if (!Result.isError(written)) {
      return priorAttemptMayCompleteLate
        ? S3_OBJECT_WRITE_CERTAINTY.UNCERTAIN
        : S3_OBJECT_WRITE_CERTAINTY.CONFIRMED;
    }
    priorAttemptMayCompleteLate = true;
    lastError = written.error;
    if (isTerminalS3WriteError(written.error)) {
      break;
    }
    if (attempt < S3_WRITE_MAX_ATTEMPTS) {
      if (operationSignal === undefined) {
        await Bun.sleep(s3WriteRetryDelayMs(attempt));
      } else {
        await sleep(s3WriteRetryDelayMs(attempt), undefined, {
          signal: operationSignal,
        });
      }
    }
  }
  throw lastError;
};

export const S3_OBJECT_CREATE_STATUS = {
  WRITTEN: "written",
  EXISTING: "existing",
} as const;

type S3ObjectCreateStatus =
  (typeof S3_OBJECT_CREATE_STATUS)[keyof typeof S3_OBJECT_CREATE_STATUS];

/**
 * Write one object only when its key holds none, through the same deadline
 * and retry as {@link writeS3ObjectWithRetry}.
 *
 * For a key derived from the bytes it holds, an existing object already is
 * this write, so the store answers `412` and records nothing: no second
 * version on a versioned bucket, whether the duplicate comes from a replay,
 * a retried attempt that landed late, or a concurrent writer. A store that
 * does not implement conditional writes gets a plain PUT, which is what
 * every write was before.
 */
export const createS3ObjectIfAbsent = async (
  object: S3ObjectWrite,
): Promise<S3ObjectCreateStatus> => {
  let conditional = true;
  let status: S3ObjectCreateStatus = S3_OBJECT_CREATE_STATUS.WRITTEN;
  await writeS3ObjectWithRetry(
    object,
    {
      type: "fixed-key",
      reason: "Content-addressed bytes are immutable at this key",
    },
    async ({ contentType, data, key, signal, s3Policy }): Promise<void> => {
      signal?.throwIfAborted();
      if (!conditional) {
        await writeViaClient({
          contentType,
          data,
          key,
          ...(signal === undefined ? {} : { signal }),
          ...(s3Policy === undefined ? {} : { s3Policy }),
        });
        return;
      }
      const written = await Result.tryPromise({
        try: async () =>
          await documentsCredentials.run(
            async () =>
              await getAbortableS3().send(
                new PutObjectCommand({
                  Body: data,
                  Bucket: envBase.S3_BUCKET,
                  ContentType: contentType,
                  IfNoneMatch: "*",
                  Key: key,
                }),
                {
                  abortSignal:
                    signal ?? AbortSignal.timeout(S3_WRITE_TIMEOUT_MS),
                },
              ),
            s3Policy,
          ),
        catch: (cause) => cause,
      });
      if (!Result.isError(written)) {
        return;
      }
      const failure = written.error;
      const code =
        failure instanceof Error ? safeErrorCode(failure) : undefined;
      if (code === "PreconditionFailed") {
        status = S3_OBJECT_CREATE_STATUS.EXISTING;
        return;
      }
      if (code === "NotImplemented") {
        conditional = false;
        await writeViaClient({
          contentType,
          data,
          key,
          ...(signal === undefined ? {} : { signal }),
          ...(s3Policy === undefined ? {} : { s3Policy }),
        });
        return;
      }
      // `ConditionalRequestConflict` (a concurrent conditional write to the
      // key) is retried like any transient failure; the next attempt then
      // sees the winner's object and answers 412.
      throw failure;
    },
  );
  return status;
};

export class S3ObjectBudgetError extends TaggedError("S3ObjectBudgetError")<{
  message: string;
  key: string;
  declaredBytes: number;
  maxBytes: number;
}> {}

const validateDeclaredObjectSize = ({
  key,
  declaredBytes,
  maxBytes,
}: {
  key: string;
  declaredBytes: number;
  maxBytes: number;
}): void => {
  if (declaredBytes > maxBytes) {
    throw new S3ObjectBudgetError({
      message: `Object read for ${key} declares ${declaredBytes} bytes, past the ${maxBytes}-byte ceiling`,
      key,
      declaredBytes,
      maxBytes,
    });
  }
};

export class MissingCorpusObjectError extends TaggedError(
  "MissingCorpusObjectError",
)<{
  message: string;
  key: string;
}> {}

export const isMissingCorpusObjectError = (
  error: unknown,
): error is MissingCorpusObjectError =>
  error instanceof MissingCorpusObjectError;

/**
 * What the store says about one object without reading it, or `null` when
 * it confirms the key holds nothing.
 */
export const headS3ObjectWithSignal = async (
  key: string,
  signal: AbortSignal,
  s3Policy?: S3CredentialRefreshOptions,
): Promise<{
  contentLength: number | null;
  contentType: string | null;
} | null> => {
  const head = await presentOrNull(
    async () =>
      await documentsCredentials.run(
        async () =>
          await getAbortableS3().send(
            new HeadObjectCommand({ Bucket: envBase.S3_BUCKET, Key: key }),
            { abortSignal: signal },
          ),
        s3Policy,
      ),
  );
  return head === null
    ? null
    : {
        contentLength: head.ContentLength ?? null,
        contentType: head.ContentType ?? null,
      };
};

/** Read one object while allowing the caller to cancel the HTTP request. */
export const getS3ObjectWithSignal = async (
  key: string,
  signal: AbortSignal,
): Promise<ArrayBuffer> =>
  await documentsCredentials.run(async () => {
    const response = await getAbortableS3().send(
      new GetObjectCommand({ Bucket: envBase.S3_BUCKET, Key: key }),
      { abortSignal: signal },
    );
    if (!response.Body) {
      throw new S3ObjectReadError({
        message: "S3 returned an object without a response body",
      });
    }
    const bytes = meterStorageRead(await response.Body.transformToByteArray());
    if (bytes.buffer instanceof ArrayBuffer) {
      return bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      );
    }
    const buffer = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(buffer).set(bytes);
    return buffer;
  });

/** Hash an object one stream chunk at a time; recovery must not buffer a large file. */
export const hashS3ObjectSha256WithSignal = async (
  key: string,
  signal: AbortSignal,
) =>
  Result.flatten(
    await Result.tryPromise({
      try: async () =>
        await documentsCredentials.run(async () => {
          const response = await getAbortableS3().send(
            new GetObjectCommand({ Bucket: envBase.S3_BUCKET, Key: key }),
            { abortSignal: signal },
          );
          if (!response.Body) {
            return Result.err(
              new S3ObjectReadError({
                message: "S3 returned an object without a response body",
              }),
            );
          }
          const reader = response.Body.transformToWebStream().getReader();
          const hasher = createSha256();
          try {
            while (true) {
              const chunk = await reader.read();
              if (chunk.done) {
                return Result.ok(hasher.digest("hex"));
              }
              signal.throwIfAborted();
              const value: unknown = chunk.value;
              if (!(value instanceof Uint8Array)) {
                return Result.err(
                  new S3ObjectReadError({
                    message: "S3 returned an invalid response chunk",
                  }),
                );
              }
              recordReadWork("storageReadBytes", value.byteLength);
              hasher.update(value);
            }
          } finally {
            reader.releaseLock();
          }
        }),
      catch: (cause) =>
        new S3ObjectReadError({
          message: "S3 object could not be hashed",
          cause,
        }),
    }),
  );
/**
 * Whether the store confirmed the object is not there, as opposed to
 * failing to answer.
 *
 * The distinction decides what a caller may record: an absent object is a
 * fact about the key, while a timeout, a refused credential or a dropped
 * connection says nothing about it. Treating the second as the first turns
 * a transient failure into a durable conclusion. The SDK reports absence as
 * a `NoSuchKey`/`NotFound` error name. A status-only 404 is not enough:
 * `NoSuchBucket` has the same status and says nothing about the key.
 */
export const isMissingS3ObjectError = (error: unknown): boolean => {
  if (!isRecord(error)) {
    return false;
  }
  const name = error["name"];
  // A read of a version the object no longer has answers NoSuchVersion.
  if (name === "NoSuchKey" || name === "NotFound" || name === "NoSuchVersion") {
    return true;
  }
  return false;
};

/**
 * A request's answer, or `null` when the store confirms the key holds
 * nothing. Every other failure is raised: see {@link isMissingS3ObjectError}.
 */
const presentOrNull = async <T>(
  request: () => Promise<T>,
): Promise<T | null> => {
  const attempted = Promise.resolve().then(request);
  const response = await Result.tryPromise({
    try: async () => await attempted,
    catch: (cause) => cause,
  });
  if (Result.isOk(response)) {
    return response.value;
  }
  if (isMissingS3ObjectError(response.error)) {
    return null;
  }
  return await attempted;
};

/**
 * Read one object, or `null` when the store confirms it holds no such key.
 * Every other failure is raised: see {@link isMissingS3ObjectError}.
 */
export const readS3ObjectIfPresent = async (
  key: string,
  signal: AbortSignal,
): Promise<ArrayBuffer | null> =>
  await presentOrNull(async () => await getS3ObjectWithSignal(key, signal));

type CopyReplayS3ObjectOptions = {
  signal?: AbortSignal;
  sourceKey: string;
  destinationKey: string;
  s3Policy: S3CredentialRefreshOptions;
};

/** Deadline-owned copy uses the explicitly refreshed documents client. */
export const copyReplayS3Object = async ({
  sourceKey,
  destinationKey,
  s3Policy,
  signal,
}: CopyReplayS3ObjectOptions): Promise<void> => {
  await documentsCredentials.run(async () => {
    await getAbortableS3().send(
      new CopyObjectCommand({
        Bucket: envBase.S3_BUCKET,
        CopySource: `${envBase.S3_BUCKET}/${encodeURIComponent(sourceKey)}`,
        Key: destinationKey,
        TaggingDirective: "REPLACE",
        Tagging: "",
      }),
      { abortSignal: signal ?? s3Policy.signal },
    );
  }, s3Policy);
};

/** Delete one object while allowing the caller to cancel the HTTP request. */
export const deleteS3ObjectWithSignal = async (
  key: string,
  signal: AbortSignal,
): Promise<void> => {
  await documentsCredentials.run(
    async () =>
      await getAbortableS3().send(
        new DeleteObjectCommand({ Bucket: envBase.S3_BUCKET, Key: key }),
        { abortSignal: signal },
      ),
  );
};

/** Publish one object while allowing the caller to cancel the HTTP request. */
export const putS3ObjectWithSignal = async (
  key: string,
  bytes: Uint8Array,
  mimeType: string,
  signal: AbortSignal,
): Promise<void> => {
  await documentsCredentials.run(
    async () =>
      await getAbortableS3().send(
        new PutObjectCommand({
          Body: bytes,
          Bucket: envBase.S3_BUCKET,
          ContentType: mimeType,
          Key: key,
        }),
        { abortSignal: signal },
      ),
  );
};

/**
 * The full-object SHA-256 of bytes the API hashed while producing them. The
 * store verifies it against the body and keeps it, so a download reads the
 * digest from the object's head.
 */
export type StoredObjectDigest = { sha256Base64: string };

type TemporaryObjectWrite = {
  key: string;
  bytes: Uint8Array | Blob;
  mimeType: string;
  signal: AbortSignal;
  digest?: StoredObjectDigest | undefined;
};

/**
 * The same publish, tagged so the bucket's lifecycle expires the object even
 * if the row that names it is never swept. Presigned client uploads carry the
 * tag through `tagAsTemporaryUpload`; a server-written object that is equally
 * short-lived has to carry it too, or the backstop covers only half the pair.
 */
export const putTemporaryS3Object = async ({
  key,
  bytes,
  mimeType,
  signal,
  digest,
}: TemporaryObjectWrite): Promise<void> => {
  await documentsCredentials.run(
    async () =>
      await getAbortableS3().send(
        new PutObjectCommand({
          // Reopen a spooled file on each credential attempt; buffering the
          // archive here would defeat the publisher's bounded-memory contract.
          Body: bytes instanceof Blob ? Readable.from(bytes.stream()) : bytes,
          ContentLength: bytes instanceof Blob ? bytes.size : bytes.byteLength,
          Bucket: envBase.S3_BUCKET,
          ContentType: mimeType,
          Key: key,
          Tagging: TEMP_UPLOAD_TAGGING,
          ...(digest === undefined
            ? {}
            : {
                ChecksumAlgorithm: "SHA256",
                ChecksumSHA256: digest.sha256Base64,
              }),
        }),
        { abortSignal: signal },
      ),
  );
};

/** Stream a server-authorized object without buffering its contents. */
export const openS3ObjectStreamWithSignal = async (
  key: string,
  signal: AbortSignal,
) =>
  await documentsCredentials.run(async () => {
    const response = await getAbortableS3().send(
      new GetObjectCommand({ Bucket: envBase.S3_BUCKET, Key: key }),
      { abortSignal: signal },
    );
    // A successful GetObject always carries a body; the SDK types it optional.
    const body =
      response.Body ?? panic("S3 returned an object without a response body");
    return {
      body: meterStorageReadStream(body.transformToWebStream()),
      contentLength: response.ContentLength,
    };
  });

/**
 * Stream one object, or `null` when the store confirms it holds no such key.
 * Every other failure is raised: see {@link isMissingS3ObjectError}.
 */
export const openS3ObjectStreamIfPresent = async (
  key: string,
  signal: AbortSignal,
) =>
  await presentOrNull(
    async () => await openS3ObjectStreamWithSignal(key, signal),
  );

export type S3ObjectStream = {
  sizeBytes: number;
  chunks: AsyncIterable<Uint8Array>;
};

const readableChunks = async function* (
  stream: ReadableStream<unknown>,
): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        return;
      }
      if (!(value instanceof Uint8Array)) {
        throw new S3ObjectReadError({
          message: "S3 returned an invalid response chunk",
        });
      }
      yield value;
    }
  } finally {
    // A consumer that stops early (abort, error) must not leave the
    // response body flowing; after EOF the cancel is a no-op.
    try {
      await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
};

/**
 * Open one object as a stream of chunks, or `null` when the store confirms
 * it holds no such key. Memory holds one network chunk at a time, so a
 * caller can pass files of any size through; `signal` cancels the body.
 */
export const openS3ObjectStream = async ({
  key,
  signal,
}: {
  key: string;
  signal: AbortSignal;
}): Promise<S3ObjectStream | null> => {
  const opened = await openS3ObjectStreamIfPresent(key, signal);
  if (opened === null) {
    return null;
  }
  if (opened.contentLength === undefined) {
    await opened.body.cancel();
    throw new S3ObjectReadError({
      message: `Object read for ${key} returned no length`,
    });
  }
  return {
    sizeBytes: opened.contentLength,
    chunks: readableChunks(opened.body),
  };
};

class S3MultipartResponseError extends TaggedError("S3MultipartResponseError")<{
  message: string;
}> {}

export type S3StreamingUpload = {
  /** Resolves once the chunk is accepted; waits while a part is in flight. */
  write: (chunk: Uint8Array) => Promise<void>;
  /** Completes the multipart upload; the object exists only after this. */
  end: () => Promise<void>;
};

type OpenS3StreamingUploadOptions = {
  key: string;
  contentType: string;
  /** From `multipartPartBytes`. */
  partBytes: number;
  /** The key must live under a prefix whose owner deletes it. */
  ownership: { type: "lifecycle-prefix"; prefix: string };
};

/**
 * Upload one part at a time with bounded buffering. Every SDK request reads
 * the current client through the credential guard, including completion after
 * a long upload. Incomplete uploads belong to the bucket lifecycle.
 */
export const openS3StreamingUpload = ({
  key,
  contentType,
  partBytes,
  ownership,
}: OpenS3StreamingUploadOptions): S3StreamingUpload => {
  if (!key.startsWith(ownership.prefix)) {
    return panic("Object key is outside its cleanup lifecycle prefix");
  }
  return createMultipartSink({
    partBytes,
    start: async () =>
      await documentsCredentials.run(async () => {
        const response = await getAbortableS3().send(
          new CreateMultipartUploadCommand({
            Bucket: envBase.S3_BUCKET,
            Key: key,
            ContentType: contentType,
          }),
        );
        if (!response.UploadId) {
          throw new S3MultipartResponseError({
            message: "S3 returned no multipart upload ID",
          });
        }
        return response.UploadId;
      }),
    sendPart: async ({ uploadId, partNumber, data }) =>
      await documentsCredentials.run(async () => {
        if (partNumber > MULTIPART_MAX_PARTS) {
          throw new S3MultipartResponseError({
            message: "Object exceeds the multipart part limit",
          });
        }
        const response = await getAbortableS3().send(
          new UploadPartCommand({
            Bucket: envBase.S3_BUCKET,
            Key: key,
            UploadId: uploadId,
            PartNumber: partNumber,
            Body: data,
          }),
        );
        if (!response.ETag) {
          throw new S3MultipartResponseError({
            message: "S3 returned no multipart part ETag",
          });
        }
        return response.ETag;
      }),
    complete: async ({ uploadId, parts }) => {
      await documentsCredentials.run(async () => {
        await getAbortableS3().send(
          new CompleteMultipartUploadCommand({
            Bucket: envBase.S3_BUCKET,
            Key: key,
            UploadId: uploadId,
            MultipartUpload: { Parts: parts },
          }),
        );
      });
    },
    putEmpty: async () => {
      await documentsCredentials.run(async () => {
        await getAbortableS3().send(
          new PutObjectCommand({
            Bucket: envBase.S3_BUCKET,
            Key: key,
            ContentType: contentType,
            Body: new Uint8Array(),
          }),
        );
      });
    },
  });
};

type ListS3ObjectKeysOptions = {
  bucket: string;
  prefix: string;
  /** Ceiling on the keys returned; one more than it signals overflow. */
  maxKeys: number;
  signal: AbortSignal;
};

/**
 * Keys under `prefix`, at most `maxKeys + 1` of them so a caller can tell a
 * full page from an overflow without listing the whole prefix. Pages through
 * continuation tokens only as far as that ceiling requires.
 */
export const listS3ObjectKeys = async ({
  bucket,
  prefix,
  maxKeys,
  signal,
}: ListS3ObjectKeysOptions): Promise<string[]> =>
  // The accumulator lives inside the operation: a credential retry replays the
  // whole walk, and a list carried in from the failed attempt would report
  // every key it had already collected twice.
  await documentsCredentials.run(async () => {
    const client = getAbortableS3();
    const keys: string[] = [];
    // Each page names the next one, so the walk recurses instead of looping;
    // depth is bounded by the ceiling.
    const collectFrom = async (
      continuationToken: string | undefined,
    ): Promise<string[]> => {
      const page = await client.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: prefix,
          MaxKeys: maxKeys + 1 - keys.length,
          ContinuationToken: continuationToken,
        }),
        { abortSignal: signal },
      );
      // The SDK omits `Contents` on an empty page.
      if (page.Contents) {
        for (const object of page.Contents) {
          if (object.Key !== undefined) {
            keys.push(object.Key);
          }
        }
      }
      const next = page.IsTruncated ? page.NextContinuationToken : undefined;
      if (next === undefined || keys.length > maxKeys) {
        return keys;
      }
      return await collectFrom(next);
    };
    return await collectFrom(undefined);
  });

type ListS3ObjectPageOptions = {
  prefix: string;
  /** Resume after this key; the page holds only keys sorting after it. */
  startAfter: string | null;
  /** Only the keys directly under the prefix, none past this separator. */
  delimiter?: "/";
  maxKeys: number;
  signal: AbortSignal;
};

export type S3ListedObject = { key: string; lastModified: Date };

export type S3ObjectPage = {
  objects: S3ListedObject[];
  /** Whether keys past the last one returned remain under the prefix. */
  truncated: boolean;
};

/**
 * One page of the documents bucket under `prefix`, in key order, with each
 * object's modification time. A walk resumes from the last key it saw rather
 * than from a continuation token, so its cursor is a key a job can persist.
 */
export const listS3ObjectPage = async ({
  prefix,
  startAfter,
  delimiter,
  maxKeys,
  signal,
}: ListS3ObjectPageOptions): Promise<S3ObjectPage> =>
  await documentsCredentials.run(async () => {
    const page = await getAbortableS3().send(
      new ListObjectsV2Command({
        Bucket: envBase.S3_BUCKET,
        Prefix: prefix,
        MaxKeys: maxKeys,
        ...(startAfter === null ? {} : { StartAfter: startAfter }),
        ...(delimiter === undefined ? {} : { Delimiter: delimiter }),
      }),
      { abortSignal: signal },
    );
    // The SDK omits `Contents` on an empty page.
    const objects =
      page.Contents === undefined
        ? []
        : page.Contents.flatMap(({ Key, LastModified }) =>
            Key === undefined || LastModified === undefined
              ? []
              : [{ key: Key, lastModified: LastModified }],
          );
    return { objects, truncated: page.IsTruncated === true };
  });

type BoundedS3ReadOptions = {
  s3Policy?: S3CredentialRefreshOptions;
  bucket: string;
  key: string;
  /** One version of a versioned object, rather than its current one. */
  versionId?: string;
  maxBytes: number;
  signal: AbortSignal;
};

/**
 * Read one object of at most `maxBytes`, refusing before the body is read
 * when the store declares a larger (or no) length. See
 * {@link readCorpusS3BytesBounded} for why the declared length is the bound.
 */
export const readS3ObjectBounded = async ({
  bucket,
  key,
  versionId,
  maxBytes,
  signal,
  s3Policy,
}: BoundedS3ReadOptions): Promise<Uint8Array> =>
  await documentsCredentials.run(async () => {
    const operation = new AbortController();
    try {
      const response = await getAbortableS3().send(
        new GetObjectCommand({
          Bucket: bucket,
          Key: key,
          ...(versionId === undefined ? {} : { VersionId: versionId }),
        }),
        { abortSignal: AbortSignal.any([signal, operation.signal]) },
      );
      const declared = response.ContentLength;
      if (declared === undefined) {
        throw new S3ObjectReadError({
          message: `Object read for ${key} declared no usable length; refusing an unbounded read`,
        });
      }
      validateDeclaredObjectSize({ key, declaredBytes: declared, maxBytes });
      if (!response.Body) {
        throw new S3ObjectReadError({
          message: "S3 returned an object without a response body",
        });
      }
      return meterStorageRead(await response.Body.transformToByteArray());
    } finally {
      // Header refusal must close the unread SDK body without aborting its caller.
      operation.abort();
    }
  }, s3Policy);

/**
 * {@link readS3ObjectBounded}, or `null` when the store confirms it holds no
 * such key (or no such version of it).
 */
export const readBucketObjectBoundedIfPresent = async (
  options: BoundedS3ReadOptions,
): Promise<Uint8Array | null> =>
  await presentOrNull(async () => await readS3ObjectBounded(options));

/**
 * {@link readS3ObjectBounded} from the documents bucket, or `null` when the
 * store confirms it holds no such key.
 */
export const readS3ObjectBoundedIfPresent = async ({
  key,
  maxBytes,
  signal,
  s3Policy,
}: Omit<BoundedS3ReadOptions, "bucket">): Promise<Uint8Array | null> =>
  await readBucketObjectBoundedIfPresent({
    bucket: envBase.S3_BUCKET,
    key,
    maxBytes,
    signal,
    ...(s3Policy === undefined ? {} : { s3Policy }),
  });

/**
 * Give an object one tag, keeping the tags it has: tagging replaces an
 * object's whole tag set, so the set is read first and the tag merged in.
 */
export const addS3ObjectTag = async ({
  bucket,
  key,
  tag,
  signal,
}: {
  bucket: string;
  key: string;
  tag: { Key: string; Value: string };
  signal: AbortSignal;
}): Promise<void> =>
  await documentsCredentials.run(async () => {
    const client = getAbortableS3();
    const held = await client.send(
      new GetObjectTaggingCommand({ Bucket: bucket, Key: key }),
      { abortSignal: signal },
    );
    // The SDK omits an empty tag set.
    const kept =
      held.TagSet === undefined
        ? []
        : held.TagSet.filter(({ Key }) => Key !== tag.Key);
    await client.send(
      new PutObjectTaggingCommand({
        Bucket: bucket,
        Key: key,
        Tagging: { TagSet: [...kept, tag] },
      }),
      { abortSignal: signal },
    );
  });

// The signed URL is consumed by the very next statement, so it only has to
// outlive one read.
const OBJECT_READ_PRESIGN_TTL_SECONDS = 300;
export const OBJECT_READ_TIMEOUT_MS = 5 * 60 * 1000;
const S3_ERROR_BODY_PREFIX_MAX_BYTES = 8 * 1024;
const S3_ERROR_CODE_OPEN_TAG = "<Code>";
const S3_ERROR_CODE_CLOSE_TAG = "</Code>";
const MISSING_CORPUS_OBJECT_CODES: ReadonlySet<string> = new Set([
  "NoSuchKey",
  "NotFound",
]);

const extractS3ErrorCode = (body: string): string | null => {
  const openingTag = body.indexOf(S3_ERROR_CODE_OPEN_TAG);
  if (openingTag === -1) {
    return null;
  }
  const codeStart = openingTag + S3_ERROR_CODE_OPEN_TAG.length;
  const closingTag = body.indexOf(S3_ERROR_CODE_CLOSE_TAG, codeStart);
  if (closingTag === -1) {
    return null;
  }
  const code = body.slice(codeStart, closingTag).trim();
  return code.length === 0 ? null : code;
};

const readS3ErrorBodyPrefix = async (response: Response): Promise<string> => {
  const body = response.body;
  if (body === null) {
    return "";
  }
  const reader = body.getReader();
  try {
    const chunks: Uint8Array[] = [];
    let byteCount = 0;
    const readNextChunk = async (): Promise<void> => {
      if (byteCount >= S3_ERROR_BODY_PREFIX_MAX_BYTES) {
        return;
      }
      const chunk = await reader.read();
      if (chunk.done) {
        return;
      }
      if (!(chunk.value instanceof Uint8Array)) {
        return panic("S3 error response stream returned a non-byte chunk");
      }
      const remaining = S3_ERROR_BODY_PREFIX_MAX_BYTES - byteCount;
      const value = chunk.value.subarray(0, remaining);
      chunks.push(value);
      byteCount += value.byteLength;
      if (value.byteLength < chunk.value.byteLength) {
        return;
      }
      await readNextChunk();
    };
    await readNextChunk();
    const bytes = new Uint8Array(byteCount);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(bytes);
  } finally {
    try {
      await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
};

type S3ResponseErrorCodeRead =
  | { readonly kind: "code"; readonly value: string }
  | { readonly kind: "absent" }
  | { readonly kind: "unreadable" };

const readS3ResponseErrorCode = async (
  response: Response,
): Promise<S3ResponseErrorCodeRead> => {
  const headerCode = response.headers.get("x-amz-error-code");
  if (headerCode !== null) {
    return { kind: "code", value: headerCode.trim() };
  }
  const body = await Result.tryPromise(
    async () => await readS3ErrorBodyPrefix(response),
  );
  if (body.isErr()) {
    return { kind: "unreadable" };
  }
  const extracted = extractS3ErrorCode(body.value);
  return extracted === null
    ? { kind: "absent" }
    : { kind: "code", value: extracted };
};

const throwCorpusObjectResponseError = async ({
  response,
  key,
  message,
}: {
  response: Response;
  key: string;
  message: string;
}): Promise<never> => {
  // Read on every rejection, not only on a 404. A presigned read signed with
  // credentials the store has retired comes back as a 400 or 403 whose
  // `<Code>ExpiredToken</Code>` is the only thing identifying it as an expiry,
  // and the credential guard replays the read on that code alone. Dropping it
  // for non-404 statuses left every fetch-based read outside the retry.
  const codeRead = await readS3ResponseErrorCode(response);
  const code = codeRead.kind === "code" ? codeRead.value : null;
  // Absence stays a 404-only conclusion: `NotFound` on any other status says
  // something about the request, not about the key.
  if (
    response.status === 404 &&
    code !== null &&
    MISSING_CORPUS_OBJECT_CODES.has(code)
  ) {
    throw new MissingCorpusObjectError({
      message: `Corpus object is absent: ${key}`,
      key,
    });
  }
  throw new S3ObjectReadError({
    message,
    status: response.status,
    ...(code === null ? {} : { code }),
  });
};

/**
 * Fetch an object body over a presigned URL when the caller needs response
 * metadata or real cancellation. Bun 1.4's native S3 body reads do not accept
 * an AbortSignal, so bounded and signal-bearing reads retain this path.
 *
 * The signed URL carries the caller's credentials in its query string. Pass
 * it straight to `fetch`; never log or store it.
 */
type FetchObjectOptions<T> = {
  store: ObjectStore;
  key: string;
  consume: (response: Response) => Promise<T>;
  signal?: AbortSignal | undefined;
  s3Policy?: S3CredentialRefreshOptions | undefined;
  /** Request headers, such as the `Range` a range read asks for. */
  headers?: Record<string, string> | undefined;
};

const fetchObject = async <T>({
  store,
  key,
  consume,
  signal,
  s3Policy,
  headers,
}: FetchObjectOptions<T>): Promise<T> =>
  await withPublicReadIo(
    "object-storage",
    async (io) =>
      await store.run(
        async () =>
          await io.fetch(
            // oxlint-disable-next-line require-safe-outbound-target/require-safe-outbound-target -- store is one of this module's ObjectStore records, whose client() is getS3 or getCorpusS3
            store.client().presign(key, {
              expiresIn: OBJECT_READ_PRESIGN_TTL_SECONDS,
            }),
            {
              ...(headers === undefined ? {} : { headers }),
              signal,
              timeoutMs: OBJECT_READ_TIMEOUT_MS,
            },
            async (response) => {
              if (!response.ok) {
                return await throwCorpusObjectResponseError({
                  response,
                  key,
                  message: `Object read for ${key} failed with ${response.status}`,
                });
              }
              return await consume(response);
            },
          ),
        s3Policy,
      ),
  );

/** Read a legal-corpus object's bytes. See `fetchObject`. */
export const readCorpusS3Bytes = async (
  key: string,
  signal: AbortSignal,
): Promise<Uint8Array> =>
  await fetchObject({
    store: corpusStore,
    key,
    signal,
    consume: async (response) => meterStorageRead(await response.bytes()),
  });

type BoundedCorpusReadOptions = {
  s3Policy?: S3CredentialRefreshOptions;
  key: string;
  /** Ceiling on the transferred (still-compressed) body. */
  maxBytes: number;
  signal: AbortSignal;
};

/**
 * Read an object, refusing a body past `maxBytes`.
 *
 * `readCorpusS3Bytes` buffers whatever the store returns, so a decompression
 * ceiling applied afterwards bounds the decoded size but not the transfer: an
 * object overwritten with a very large body is already resident by the time
 * anything inspects it. This variant rejects before reading the body at all.
 *
 * The bound is the declared `Content-Length`. Every S3-compatible store sends
 * it for a GET of a stored object, because the length is known before the
 * response starts; a response that omits it is refused rather than read, so
 * the ceiling cannot be bypassed by withholding the header.
 */
const boundedObjectResponse = async <T>({
  key,
  maxBytes,
  consume,
  ...options
}: FetchObjectOptions<T> & { maxBytes: number }): Promise<T> =>
  await fetchObject({
    ...options,
    key,
    consume: async (response) => {
      // A missing Content-Length cannot establish a bounded object read.
      const header = response.headers.get("content-length");
      const declared =
        header !== null && /^\d+$/u.test(header.trim()) ? Number(header) : null;
      if (declared === null) {
        throw new S3ObjectReadError({
          message: `Object read for ${key} declared no usable length; refusing an unbounded read`,
        });
      }
      validateDeclaredObjectSize({ key, declaredBytes: declared, maxBytes });
      return await consume(response);
    },
  });

type BoundedDocumentReadOptions = {
  key: string;
  maxBytes: number;
  signal?: AbortSignal;
};

/** Bounded document bytes with the presigned transport's deadline and scope. */
export const readS3BytesBounded = async ({
  key,
  maxBytes,
  signal,
}: BoundedDocumentReadOptions): Promise<Uint8Array> =>
  await boundedObjectResponse({
    store: documentsStore,
    key,
    maxBytes,
    signal,
    consume: async (response) => {
      const bytes =
        response.body === null
          ? new Uint8Array()
          : await readCappedBytes(response.body, maxBytes);
      if (bytes === null) {
        throw new BodyByteLimitError({
          message: `Object read for ${key} exceeds the ${maxBytes}-byte limit`,
          limit: maxBytes,
        });
      }
      return meterStorageRead(bytes);
    },
  });

/** A bounded corpus read, as bytes. See {@link boundedObjectResponse}. */
export const readCorpusS3BytesBounded = async (
  options: BoundedCorpusReadOptions,
): Promise<Uint8Array> =>
  await boundedObjectResponse({
    ...options,
    store: corpusStore,
    consume: async (response) => meterStorageRead(await response.bytes()),
  });

/** A bounded corpus read together with the store's own validator. */
export type BoundedCorpusObject = {
  /**
   * Backed by an `ArrayBuffer` rather than any `ArrayBufferLike`, so the
   * bytes can be handed straight to a `Response` as a `BodyInit`.
   */
  bytes: Uint8Array<ArrayBuffer>;
  /** The store's `ETag`, passed through so a client can revalidate. */
  etag: string | null;
};

export const readCorpusS3ObjectBounded = async (
  options: BoundedCorpusReadOptions,
): Promise<BoundedCorpusObject> =>
  await boundedObjectResponse({
    ...options,
    store: corpusStore,
    consume: async (response) => ({
      bytes: meterStorageRead(new Uint8Array(await response.arrayBuffer())),
      etag: response.headers.get("etag"),
    }),
  });

type ObjectRangeReadOptions = {
  s3Policy?: S3CredentialRefreshOptions;
  key: string;
  /** First byte of the range, inclusive. */
  offset: number;
  /** Byte count; must be positive, a range GET cannot express zero bytes. */
  length: number;
  signal: AbortSignal;
};

/** How long a range read's body may stall before it is given up. */
const OBJECT_RANGE_READ_IDLE_MS = 30_000;

// `Content-Range: bytes <first>-<last>/<complete-length>`; the complete
// length may be `*` when the store does not know it (RFC 9110 §14.4).
const CONTENT_RANGE_PATTERN = /^bytes (?<first>\d+)-(?<last>\d+)\/(?:\d+|\*)$/u;

/**
 * Read `length` bytes of an object starting at `offset` with a range GET, so
 * a member of a pack, or a message of a mailbox, transfers without the
 * object around it.
 *
 * The response is accepted only as a 206 whose `Content-Range` names exactly
 * the requested range and whose `Content-Length` equals `length`. A store
 * that ignores the header answers 200 with the whole object; taking that
 * body would silently hand the caller the wrong bytes (and an unbounded
 * transfer), so anything but the exact partial response is refused. The
 * transfer is bounded by `length`, which the caller checks against its
 * ceiling before asking.
 */
const readObjectRange = async ({
  store,
  key,
  offset,
  length,
  signal,
  s3Policy,
}: ObjectRangeReadOptions & { store: ObjectStore }): Promise<Uint8Array> => {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    return panic(
      `Range read offset must be a non-negative integer, got ${offset}`,
    );
  }
  if (!Number.isSafeInteger(length) || length < 1) {
    return panic(`Range read length must be a positive integer, got ${length}`);
  }
  const last = offset + length - 1;
  return await fetchObject({
    store,
    key,
    signal,
    s3Policy,
    headers: { Range: `bytes=${offset}-${last}` },
    consume: async (served) => {
      if (served.status !== 206) {
        return await throwCorpusObjectResponseError({
          response: served,
          key,
          message: `Range read for ${key} answered ${served.status}, not 206`,
        });
      }
      const contentRange = CONTENT_RANGE_PATTERN.exec(
        served.headers.get("content-range") ?? "",
      );
      const first = contentRange?.groups?.["first"];
      const servedLast = contentRange?.groups?.["last"];
      if (
        first === undefined ||
        servedLast === undefined ||
        Number(first) !== offset ||
        Number(servedLast) !== last
      ) {
        throw new S3ObjectReadError({
          message: `Range read for ${key} served a different range than bytes=${offset}-${last}`,
        });
      }
      const contentLength = served.headers.get("content-length");
      if (contentLength === null || Number(contentLength.trim()) !== length) {
        throw new S3ObjectReadError({
          message: `Range read for ${key} declared ${contentLength ?? "no"} bytes, expected ${length}`,
        });
      }
      const bytes = meterStorageRead(
        await readBodyWithIdleDeadline(served, {
          idleMs: OBJECT_RANGE_READ_IDLE_MS,
          maxBytes: length,
          signal,
        }),
      );
      if (bytes.byteLength !== length) {
        throw new S3ObjectReadError({
          message: `Range read for ${key} returned ${bytes.byteLength} bytes, expected ${length}`,
        });
      }
      return bytes;
    },
  });
};

/** A range of a legal-corpus object. See {@link readObjectRange}. */
export const readCorpusS3Range = async (
  options: ObjectRangeReadOptions,
): Promise<Uint8Array> =>
  await readObjectRange({ ...options, store: corpusStore });

/**
 * A range of a documents-bucket object, such as one message of a stored
 * mailbox. See {@link readObjectRange}.
 */
export const readDocumentS3Range = async (
  options: ObjectRangeReadOptions,
): Promise<Uint8Array> =>
  await readObjectRange({ ...options, store: documentsStore });

/**
 * Read a documents-bucket object with a hard deadline.
 *
 * Bun 1.4 fixes the native reader's retained-buffer bug, but its body reads do
 * not yet accept an AbortSignal. Keep production reads on the cancellable
 * transport until the native API can preserve this boundary's deadline.
 */
export const readS3ArrayBuffer = async (
  key: string,
  signal?: AbortSignal,
): Promise<ArrayBuffer> =>
  await fetchObject({
    store: documentsStore,
    key,
    signal,
    consume: async (response) => meterStorageRead(await response.arrayBuffer()),
  });

/**
 * Whether the legal-corpus bucket holds `key`.
 *
 * Owned here rather than left as a `getCorpusS3().file(key).exists()` at the
 * caller: a probe run once per row by a backfill has to survive a credential
 * rotation the same way every other object-store call in this module does.
 */
export const corpusS3ObjectExists = async (
  key: string,
  signal?: AbortSignal,
  s3Policy?: S3CredentialRefreshOptions,
): Promise<boolean> => {
  if (s3Policy === undefined) {
    return await corpusCredentials.run(
      async () => await getCorpusS3().file(key).exists(),
    );
  }
  return (
    (await presentOrNull(
      async () =>
        await corpusCredentials.run(
          async () =>
            await getAbortableCorpusS3().send(
              new HeadObjectCommand({ Bucket: corpusBucket(), Key: key }),
              { abortSignal: signal ?? s3Policy.signal },
            ),
          s3Policy,
        ),
    )) !== null
  );
};

type PutCorpusS3ObjectOptions = {
  key: string;
  bytes: Uint8Array;
  mimeType: string;
  signal: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
};

/** Publish into the legal-corpus bucket with an abortable AWS SDK request. */
export const putCorpusS3ObjectWithSignal = async ({
  key,
  bytes,
  mimeType,
  signal,
  s3Policy,
}: PutCorpusS3ObjectOptions): Promise<void> => {
  await corpusCredentials.run(
    async () =>
      await getAbortableCorpusS3().send(
        new PutObjectCommand({
          Body: bytes,
          Bucket: corpusBucket(),
          ContentType: mimeType,
          Key: key,
        }),
        { abortSignal: signal },
      ),
    s3Policy,
  );
};

/**
 * Stream one object into the legal-corpus bucket. The client buffers writes
 * into multipart parts of its own size; `close` uploads the remainder.
 */
export const openCorpusS3Writer = async ({
  key,
  mimeType,
}: {
  key: string;
  mimeType: string;
}): Promise<{
  write: (bytes: Uint8Array) => Promise<void>;
  close: () => Promise<void>;
}> => {
  await refreshStaleCorpusS3();
  const writer = getCorpusS3().file(key).writer({ type: mimeType });
  return {
    write: async (bytes) => {
      await writer.write(bytes);
    },
    close: async () => {
      await writer.end();
    },
  };
};

/** Delete from the legal-corpus bucket with an abortable AWS SDK request. */
export const deleteCorpusS3ObjectWithSignal = async (
  key: string,
  signal: AbortSignal,
): Promise<void> => {
  await corpusCredentials.run(
    async () =>
      await getAbortableCorpusS3().send(
        new DeleteObjectCommand({ Bucket: corpusBucket(), Key: key }),
        { abortSignal: signal },
      ),
  );
};

/**
 * Test seam: point every client this module hands out at `endpoint`, an
 * in-process store speaking the S3 wire protocol (see
 * `tests/helpers/fake-s3.ts`). The helpers above then run unchanged, so a
 * test exercises the real request shapes, error-code parsing, retries, and
 * bounds instead of a fabricated module.
 */
export const configureS3ForTesting = ({
  endpoint,
  writeTimeoutMs,
}: {
  endpoint: string;
  writeTimeoutMs?: number;
}): void => {
  _endpointOverride = endpoint;
  _writeTimeoutOverride = writeTimeoutMs ?? null;
  const credentials = staticCredentialsFromEnv();
  _client = buildS3Client(envBase.S3_BUCKET, credentials);
  _abortableClient = buildAbortableS3Client(credentials);
  _corpusClient = buildS3Client(corpusBucket(), credentials);
  _abortableCorpusClient = buildAbortableS3Client(credentials);
  _clientCreatedAt = Temporal.Now.instant().epochMilliseconds;
  _clientCredentialMode = "default";
  _corpusClientCreatedAt = Temporal.Now.instant().epochMilliseconds;
  _corpusCredentialMode = "default";
};

export const resetS3ForTesting = (): void => {
  _endpointOverride = null;
  _writeTimeoutOverride = null;
  _client = null;
  _abortableClient = null;
  _corpusClient = null;
  _abortableCorpusClient = null;
  _clientCreatedAt = 0;
  _corpusClientCreatedAt = 0;
};
