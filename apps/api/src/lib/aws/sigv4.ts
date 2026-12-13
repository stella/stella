import { Result, TaggedError } from "better-result";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { sha256Hex } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";

import { type AwsRuntimeEnv, readAwsRuntimeEnv } from "@/api/env-aws";
import { safeAwsServiceFetchBytes } from "@/api/lib/safe-outbound-fetch";
import type { SafeOutboundFetchResponse } from "@/api/lib/safe-outbound-fetch";

type AwsCredentials = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
};

type AwsRuntimeCredentialResolver = (options: {
  runtimeEnv: AwsRuntimeEnv;
  signal?: AbortSignal;
}) => Promise<AwsCredentials | null>;

let runtimeCredentialResolver: AwsRuntimeCredentialResolver | undefined;

/** Registers the runtime (ECS/IMDS) credential provider without coupling SigV4 to S3 env-base. */
export const registerAwsRuntimeCredentialResolver = (
  resolver: AwsRuntimeCredentialResolver,
): void => {
  runtimeCredentialResolver = resolver;
};

export class AwsRequestError extends TaggedError("AwsRequestError")<{
  code: "missing-credentials" | "missing-region" | "transport" | "http-error";
  status?: number;
  message: string;
  cause?: unknown;
}> {}

const AWS4_ALGORITHM = "AWS4-HMAC-SHA256";
const EMPTY_PAYLOAD_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

const encodeRfc3986 = (value: string): string =>
  encodeURIComponent(value).replaceAll(
    /[!'()*]/gu,
    (ch) => `%${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase()}`,
  );

const canonicalizePath = (
  pathname: string,
  doubleEncodePath: boolean,
): string => {
  if (pathname === "" || pathname === "/") {
    return "/";
  }
  const segments = pathname.split("/");
  const encoded = segments.map((segment) => {
    if (segment === "") {
      return "";
    }
    const decoded = Result.try(() => decodeURIComponent(segment));
    const once = encodeRfc3986(decoded.isOk() ? decoded.value : segment);
    return doubleEncodePath ? encodeRfc3986(once) : once;
  });
  return encoded.join("/");
};

const compareQueryPairs = (
  [aKey, aVal]: readonly [string, string],
  [bKey, bVal]: readonly [string, string],
): number => {
  if (aKey < bKey) {
    return -1;
  }
  if (aKey > bKey) {
    return 1;
  }
  if (aVal < bVal) {
    return -1;
  }
  if (aVal > bVal) {
    return 1;
  }
  return 0;
};

const canonicalizeQuery = (url: URL): string => {
  if (url.search === "" || url.search === "?") {
    return "";
  }
  const pairs: [string, string][] = [];
  for (const [key, value] of url.searchParams.entries()) {
    pairs.push([encodeRfc3986(key), encodeRfc3986(value)]);
  }
  return pairs
    .toSorted(compareQueryPairs)
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
};

const formatAmzDate = (
  epochMs: number,
): { amzDate: string; dateStamp: string } => {
  const iso = new Date(epochMs).toISOString();
  const dateStamp = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
  const timeStamp = `${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
  return {
    amzDate: `${dateStamp}T${timeStamp}Z`,
    dateStamp,
  };
};

const hmacSha256 = (key: string | Uint8Array, data: string): Uint8Array =>
  new Bun.CryptoHasher("sha256", key).update(data).digest();

const hmacSha256Hex = (key: Uint8Array, data: string): string =>
  new Bun.CryptoHasher("sha256", key).update(data).digest("hex");

const normalizeHeaderValue = (value: string): string =>
  value.trim().replaceAll(/\s+/gu, " ");

type SignAwsV4RequestOptions = {
  method: string;
  url: string | URL;
  region: string;
  service: string;
  credentials: AwsCredentials;
  headers?: Record<string, string> | undefined;
  body?: string | Uint8Array | undefined;
  nowMs?: number | undefined;
  doubleEncodePath?: boolean | undefined;
};

export const signAwsV4Request = ({
  method,
  url,
  region,
  service,
  credentials,
  headers = {},
  body,
  nowMs = Temporal.Now.instant().epochMilliseconds,
  doubleEncodePath = true,
}: SignAwsV4RequestOptions): Record<string, string> => {
  const parsed = typeof url === "string" ? new URL(url) : url;
  const upperMethod = method.toUpperCase();
  const { amzDate, dateStamp } = formatAmzDate(nowMs);
  const payloadHash =
    body === undefined || body.length === 0
      ? EMPTY_PAYLOAD_SHA256
      : sha256Hex(body);

  const normalizedHeaders = new Map<string, string>();
  for (const [key, value] of Object.entries(headers)) {
    normalizedHeaders.set(key.toLowerCase(), normalizeHeaderValue(value));
  }
  normalizedHeaders.set("host", parsed.host);
  normalizedHeaders.set("x-amz-date", amzDate);
  if (
    credentials.sessionToken !== undefined &&
    credentials.sessionToken !== ""
  ) {
    normalizedHeaders.set("x-amz-security-token", credentials.sessionToken);
  }

  const sortedNames = [...normalizedHeaders.keys()].toSorted();
  const canonicalHeaders = sortedNames
    .map((name) => `${name}:${normalizedHeaders.get(name) ?? ""}\n`)
    .join("");
  const signedHeaders = sortedNames.join(";");

  const canonicalRequest = [
    upperMethod,
    canonicalizePath(parsed.pathname, doubleEncodePath),
    canonicalizeQuery(parsed),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    AWS4_ALGORITHM,
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${credentials.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = hmacSha256Hex(kSigning, stringToSign);

  const entries: [string, string][] = [];
  for (const [key, value] of normalizedHeaders.entries()) {
    if (key !== "host") {
      entries.push([key, value]);
    }
  }
  entries.push([
    "authorization",
    `${AWS4_ALGORITHM} Credential=${credentials.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  ]);
  return Object.fromEntries(entries);
};

const parseIniSection = (
  content: string,
  sectionNames: readonly string[],
): Map<string, string> | null => {
  const targets = new Set(sectionNames);
  let active = false;
  const values = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) {
      continue;
    }
    if (line.startsWith("[") && line.endsWith("]")) {
      active = targets.has(line.slice(1, -1).trim());
      continue;
    }
    if (!active) {
      continue;
    }
    const separator = line.indexOf("=");
    if (separator <= 0) {
      continue;
    }
    const key = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    if (key !== "" && value !== "") {
      values.set(key, value);
    }
  }
  return values.size > 0 ? values : null;
};

const readSharedAwsProfile = ({
  runtimeEnv,
  kind,
}: {
  runtimeEnv: AwsRuntimeEnv;
  kind: "credentials" | "config";
}): Map<string, string> | null => {
  const explicitPath =
    kind === "credentials"
      ? runtimeEnv["AWS_SHARED_CREDENTIALS_FILE"]?.trim()
      : runtimeEnv["AWS_CONFIG_FILE"]?.trim();
  let filePath: string | undefined;
  if (explicitPath && explicitPath !== "") {
    filePath = explicitPath;
  } else {
    const home =
      runtimeEnv["HOME"]?.trim() ||
      (runtimeEnv === readAwsRuntimeEnv() ? homedir() : undefined);
    if (home) {
      filePath = path.join(home, ".aws", kind);
    }
  }
  if (filePath === undefined) {
    return null;
  }
  const fileText = Result.try(() => readFileSync(filePath, "utf-8"));
  if (fileText.isErr()) {
    return null;
  }
  const profile =
    runtimeEnv["AWS_PROFILE"]?.trim() ||
    runtimeEnv["AWS_DEFAULT_PROFILE"]?.trim() ||
    "default";
  const sections =
    kind === "config" && profile !== "default"
      ? [`profile ${profile}`, profile]
      : [profile];
  return parseIniSection(fileText.value, sections);
};

type ResolveAwsDefaultCredentialsOptions = {
  runtimeEnv?: AwsRuntimeEnv | undefined;
  signal?: AbortSignal | undefined;
};

export const resolveAwsDefaultCredentials = async ({
  runtimeEnv = readAwsRuntimeEnv(),
  signal,
}: ResolveAwsDefaultCredentialsOptions = {}): Promise<
  Result<AwsCredentials, AwsRequestError>
> => {
  const accessKeyId = runtimeEnv["AWS_ACCESS_KEY_ID"]?.trim();
  const secretAccessKey = runtimeEnv["AWS_SECRET_ACCESS_KEY"]?.trim();
  const sessionToken = runtimeEnv["AWS_SESSION_TOKEN"]?.trim();
  if (
    accessKeyId !== undefined &&
    accessKeyId !== "" &&
    secretAccessKey !== undefined &&
    secretAccessKey !== ""
  ) {
    return Result.ok({
      accessKeyId,
      secretAccessKey,
      ...(sessionToken === undefined || sessionToken === ""
        ? {}
        : { sessionToken }),
    });
  }

  const shared = readSharedAwsProfile({ runtimeEnv, kind: "credentials" });
  const sharedAccessKeyId = shared?.get("aws_access_key_id");
  const sharedSecretAccessKey = shared?.get("aws_secret_access_key");
  const sharedSessionToken = shared?.get("aws_session_token");
  if (
    sharedAccessKeyId !== undefined &&
    sharedAccessKeyId !== "" &&
    sharedSecretAccessKey !== undefined &&
    sharedSecretAccessKey !== ""
  ) {
    return Result.ok({
      accessKeyId: sharedAccessKeyId,
      secretAccessKey: sharedSecretAccessKey,
      ...(sharedSessionToken === undefined || sharedSessionToken === ""
        ? {}
        : { sessionToken: sharedSessionToken }),
    });
  }

  const resolver = runtimeCredentialResolver;
  if (resolver === undefined) {
    return Result.err(
      new AwsRequestError({
        code: "missing-credentials",
        message: "AWS credentials are not configured",
      }),
    );
  }

  const runtime = await Result.tryPromise({
    try: async (): Promise<AwsCredentials | null> =>
      await resolver({
        runtimeEnv,
        ...(signal === undefined ? {} : { signal }),
      }),
    catch: (cause) =>
      new AwsRequestError({
        code: "missing-credentials",
        message: "Failed to resolve AWS runtime credentials",
        cause,
      }),
  });
  if (runtime.isErr()) {
    return runtime;
  }
  if (runtime.value === null) {
    return Result.err(
      new AwsRequestError({
        code: "missing-credentials",
        message: "AWS credentials are not configured",
      }),
    );
  }
  return Result.ok({
    accessKeyId: runtime.value.accessKeyId,
    secretAccessKey: runtime.value.secretAccessKey,
    ...(runtime.value.sessionToken === undefined ||
    runtime.value.sessionToken === ""
      ? {}
      : { sessionToken: runtime.value.sessionToken }),
  });
};

export const resolveAwsRegion = (
  runtimeEnv: AwsRuntimeEnv = readAwsRuntimeEnv(),
): Result<string, AwsRequestError> => {
  const region =
    runtimeEnv["AWS_REGION"]?.trim() ||
    runtimeEnv["AWS_DEFAULT_REGION"]?.trim() ||
    readSharedAwsProfile({ runtimeEnv, kind: "config" })?.get("region");
  if (region === undefined || region === "") {
    return Result.err(
      new AwsRequestError({
        code: "missing-region",
        message: "AWS region is not configured",
      }),
    );
  }
  return Result.ok(region);
};

type SendSignedAwsRequestOptions = {
  method: string;
  url: string | URL;
  region?: string | undefined;
  service: string;
  headers?: Record<string, string> | undefined;
  body?: string | Uint8Array | undefined;
  maxBytes: number;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  credentials?: AwsCredentials | undefined;
  runtimeEnv?: AwsRuntimeEnv | undefined;
  doubleEncodePath?: boolean | undefined;
};

export const sendSignedAwsRequest = async ({
  method,
  url,
  region: explicitRegion,
  service,
  headers,
  body,
  maxBytes,
  timeoutMs,
  signal,
  credentials: explicitCredentials,
  runtimeEnv = readAwsRuntimeEnv(),
  doubleEncodePath = true,
}: SendSignedAwsRequestOptions): Promise<
  Result<SafeOutboundFetchResponse, AwsRequestError>
> => {
  const region =
    explicitRegion === undefined
      ? resolveAwsRegion(runtimeEnv)
      : Result.ok(explicitRegion);
  if (region.isErr()) {
    return region;
  }

  const credentials =
    explicitCredentials === undefined
      ? await resolveAwsDefaultCredentials({ runtimeEnv, signal })
      : Result.ok(explicitCredentials);
  if (credentials.isErr()) {
    return credentials;
  }

  const signedHeaders = Result.try({
    try: () =>
      signAwsV4Request({
        method,
        url,
        region: region.value,
        service,
        credentials: credentials.value,
        headers,
        body,
        doubleEncodePath,
      }),
    catch: (cause) =>
      new AwsRequestError({
        code: "transport",
        message: "Invalid AWS request URL",
        cause,
      }),
  });
  if (signedHeaders.isErr()) {
    return signedHeaders;
  }

  const response = await safeAwsServiceFetchBytes({
    url,
    method,
    headers: signedHeaders.value,
    body,
    maxBytes,
    timeout: { type: "headers", ms: timeoutMs },
    signal,
    redirect: "error",
  });
  if (response.isErr()) {
    return Result.err(
      new AwsRequestError({
        code: "transport",
        message: response.error.message,
        cause: response.error,
      }),
    );
  }
  if (!response.value.ok) {
    return Result.err(
      new AwsRequestError({
        code: "http-error",
        status: response.value.status,
        message: `AWS ${service} request failed with HTTP ${response.value.status}`,
      }),
    );
  }
  return Result.ok(response.value);
};
