import { Result, TaggedError } from "better-result";
import { readFile } from "node:fs/promises";

import type { Fetcher } from "@stll/fetch";
import { readBodyWithIdleDeadline } from "@stll/fetch/body-reader";

import type { AwsRuntimeEnv } from "@/api/env-aws";
import { fetchRuntimeCredentialEndpoint } from "@/api/lib/safe-outbound-fetch";

// Standalone entrypoints load this module through request signing, so it
// imports neither the validated server environment nor the logger. What went
// wrong is part of the outcome, and callers with a logger report it.

export type AwsRuntimeCredentials = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
};

const ECS_CREDENTIALS_BASE_URL = "http://169.254.170.2";
const IMDS_BASE_URL = "http://169.254.169.254";
const CREDENTIAL_TIMEOUT_MS = 2000;
// A credential document is about 1 KB, so a longer answer is not one.
const CREDENTIAL_RESPONSE_MAX_BYTES = 64 * 1024;

class AwsCredentialEndpointError extends TaggedError(
  "AwsCredentialEndpointError",
)<{
  message: string;
  status?: number;
  cause?: unknown;
}> {}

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

/** The parse error is dropped: its message can quote the document. */
const parseCredentials = (
  document: string,
): Result<AwsRuntimeCredentials, AwsCredentialEndpointError> => {
  const parsed = Result.try((): unknown => JSON.parse(document));
  if (parsed.isErr() || !isCredentialsShape(parsed.value)) {
    return Result.err(
      new AwsCredentialEndpointError({
        message: "Credential endpoint did not return a credential document",
      }),
    );
  }
  return Result.ok({
    accessKeyId: parsed.value.AccessKeyId,
    secretAccessKey: parsed.value.SecretAccessKey,
    sessionToken: parsed.value.Token,
  });
};

type ReadCredentialEndpointOptions = {
  url: string;
  fetcher: Fetcher | undefined;
  signal: AbortSignal | undefined;
  headers?: Record<string, string>;
  method?: string;
};

const readCredentialEndpoint = async ({
  url,
  fetcher,
  signal,
  headers,
  method,
}: ReadCredentialEndpointOptions): Promise<
  Result<string, AwsCredentialEndpointError>
> => {
  const read = await Result.tryPromise({
    try: async () => {
      const answer = await fetchRuntimeCredentialEndpoint(
        url,
        {
          ...(headers === undefined ? {} : { headers }),
          ...(method === undefined ? {} : { method }),
          signal,
          timeout: { type: "headers", ms: CREDENTIAL_TIMEOUT_MS },
        },
        fetcher,
      );
      if (answer.isErr()) {
        return Result.err(
          new AwsCredentialEndpointError({
            message: "Credential endpoint could not be asked",
            cause: answer.error,
          }),
        );
      }
      const response = answer.value;
      if (!response.ok) {
        await response.body?.cancel();
        return Result.err(
          new AwsCredentialEndpointError({
            message: "Credential endpoint did not answer successfully",
            status: response.status,
          }),
        );
      }
      const bytes = await readBodyWithIdleDeadline(response, {
        idleMs: CREDENTIAL_TIMEOUT_MS,
        maxBytes: CREDENTIAL_RESPONSE_MAX_BYTES,
        signal,
      });
      return Result.ok(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    },
    catch: (cause) =>
      new AwsCredentialEndpointError({
        message: "Credential endpoint could not be read",
        cause,
      }),
  });
  return read.isErr() ? read : read.value;
};

/**
 * The container credential endpoint this runtime is configured to use, or null
 * when it is not configured or the configuration is unusable.
 *
 * A URL here means a task role is intended and reachable, which is what makes
 * an IMDS fallback a widening rather than a retry. That holds for an address
 * the request then refuses, so its protocol and host are not judged here. A
 * malformed URI returns null and keeps its long-standing "ignore and carry on"
 * behaviour.
 */
const containerCredentialsUrl = (runtimeEnv: AwsRuntimeEnv): string | null => {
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

  return URL.parse(fullUri)?.href ?? null;
};

type ContainerCredentialsUnavailable = {
  type: "container-unavailable";
  reason: "token-unreadable" | "endpoint-failed";
  cause: Error;
};

type ReadContainerCredentialsOptions = {
  url: string;
  fetcher: Fetcher | undefined;
  runtimeEnv: AwsRuntimeEnv;
  signal: AbortSignal | undefined;
};

const readContainerCredentials = async ({
  url,
  fetcher,
  runtimeEnv,
  signal,
}: ReadContainerCredentialsOptions): Promise<
  Result<AwsRuntimeCredentials, ContainerCredentialsUnavailable>
> => {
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
    // from the cause; report it here instead.
    const token = await Result.tryPromise(
      async () =>
        await readFile(authorizationTokenFile, { encoding: "utf-8", signal }),
    );
    signal?.throwIfAborted();
    if (token.isErr()) {
      return Result.err({
        type: "container-unavailable",
        reason: "token-unreadable",
        cause: token.error,
      });
    }
    const authorization = token.value.trim();
    if (authorization === "") {
      return Result.err({
        type: "container-unavailable",
        reason: "token-unreadable",
        cause: new AwsCredentialEndpointError({
          message: "Credential authorization token file is empty",
        }),
      });
    }
    headers["Authorization"] = authorization;
  }

  const document = await readCredentialEndpoint({
    url,
    fetcher,
    headers,
    signal,
  });
  signal?.throwIfAborted();
  return document.andThen(parseCredentials).mapError((cause) => ({
    type: "container-unavailable",
    reason: "endpoint-failed",
    cause,
  }));
};

type ReadInstanceCredentialsOptions = {
  fetcher: Fetcher | undefined;
  signal: AbortSignal | undefined;
};

/**
 * Fetch temporary credentials from EC2 Instance Metadata
 * Service (IMDSv2). Bun's S3Client resolves credentials
 * from constructor options or AWS_* env vars but does NOT
 * query IMDS directly.
 *
 * An error means the process does not run on EC2 (local dev), where the
 * metadata endpoint does not answer.
 */
const readInstanceCredentials = async ({
  fetcher,
  signal,
}: ReadInstanceCredentialsOptions): Promise<
  Result<AwsRuntimeCredentials, AwsCredentialEndpointError>
> => {
  const token = await readCredentialEndpoint({
    url: `${IMDS_BASE_URL}/latest/api/token`,
    fetcher,
    method: "PUT",
    headers: { "X-aws-ec2-metadata-token-ttl-seconds": "300" },
    signal,
  });
  const credentials = await token.andThenAsync(async (imdsToken) => {
    const headers = { "X-aws-ec2-metadata-token": imdsToken };
    const rolesUrl = `${IMDS_BASE_URL}/latest/meta-data/iam/security-credentials/`;
    const role = await readCredentialEndpoint({
      url: rolesUrl,
      fetcher,
      headers,
      signal,
    });
    const document = await role.andThenAsync(
      async (roleName) =>
        await readCredentialEndpoint({
          url: `${rolesUrl}${roleName.trim()}`,
          fetcher,
          headers,
          signal,
        }),
    );
    return document.andThen(parseCredentials);
  });
  signal?.throwIfAborted();
  return credentials;
};

export type AwsRuntimeCredentialsOutcome =
  | { type: "loaded"; credentials: AwsRuntimeCredentials }
  | ContainerCredentialsUnavailable
  | { type: "not-found" };

type ResolveAwsRuntimeCredentialsOptions = {
  runtimeEnv: AwsRuntimeEnv;
  fetcher?: Fetcher | undefined;
  signal?: AbortSignal | undefined;
};

/**
 * The credentials of the role this process runs under: the container's when
 * one is configured, otherwise the instance's. An aborted signal rejects with
 * the abort reason.
 */
export const resolveAwsRuntimeCredentials = async ({
  runtimeEnv,
  fetcher,
  signal,
}: ResolveAwsRuntimeCredentialsOptions): Promise<AwsRuntimeCredentialsOutcome> => {
  signal?.throwIfAborted();
  const containerUrl = containerCredentialsUrl(runtimeEnv);
  if (containerUrl !== null) {
    // A task configured for container credentials does not fall through to the
    // instance role. IMDS answers with the EC2 instance's role, which on ECS is
    // the host's and is routinely broader than the task's, so treating an
    // unreadable token file or a failed container request as "try the next
    // source" would quietly widen the credentials the process runs under. No
    // container configuration means no such boundary to cross, and IMDS is then
    // the ordinary next source.
    const container = await readContainerCredentials({
      url: containerUrl,
      fetcher,
      runtimeEnv,
      signal,
    });
    return container.isErr()
      ? container.error
      : { type: "loaded", credentials: container.value };
  }

  const instance = await readInstanceCredentials({ fetcher, signal });
  return instance.isErr()
    ? { type: "not-found" }
    : { type: "loaded", credentials: instance.value };
};
