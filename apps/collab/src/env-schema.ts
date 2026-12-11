import * as v from "valibot";

import { redisSettingsSchema } from "@stll/redis-config";
import { RUNTIME_MODE, type RuntimeMode } from "@stll/runtime-mode";

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

const COLLAB_MODES = ["redis", "single-process"] as const;

export const isSecureStellaApiUrl = (value: string) => {
  if (!URL.canParse(value)) {
    return false;
  }

  const url = new URL(value);
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" &&
      LOOPBACK_HOSTNAMES.has(url.hostname.toLowerCase()))
  );
};

export const isSecureCollabRedisUrl = (value: string) => {
  if (!URL.canParse(value)) {
    return false;
  }

  const url = new URL(value);
  const usesDatabaseZero =
    (url.pathname === "" || url.pathname === "/" || url.pathname === "/0") &&
    (url.searchParams.get("db") === null || url.searchParams.get("db") === "0");
  return (
    usesDatabaseZero &&
    (url.protocol === "rediss:" ||
      (url.protocol === "redis:" &&
        LOOPBACK_HOSTNAMES.has(url.hostname.toLowerCase())))
  );
};

type CollabEnvInvariantInput = {
  mode: (typeof COLLAB_MODES)[number];
  redisUrl: string | undefined;
  runtimeMode: RuntimeMode;
};

export const collabEnvInvariantViolation = ({
  mode,
  redisUrl,
  runtimeMode,
}: CollabEnvInvariantInput): string | null => {
  // One process holds every document, so it cannot serve more than one task.
  if (mode === "single-process" && runtimeMode.mode !== RUNTIME_MODE.open) {
    return "STELLA_COLLAB_MODE=single-process is only supported in local development (NODE_ENV=development with STELLA_LOCAL_DEV=1).";
  }
  if (mode === "redis" && redisUrl === undefined) {
    return "STELLA_COLLAB_REDIS_URL is required in redis mode.";
  }
  if (redisUrl !== undefined && !isSecureCollabRedisUrl(redisUrl)) {
    return "STELLA_COLLAB_REDIS_URL must use database 0 and rediss:// unless it targets a loopback address.";
  }
  return null;
};

export const envCollabServerSchema = {
  STELLA_API_URL: v.pipe(
    v.string(),
    v.url(),
    v.check(
      isSecureStellaApiUrl,
      "STELLA_API_URL must use HTTPS unless it targets a loopback address.",
    ),
  ),
  STELLA_COLLAB_MODE: v.optional(v.picklist(COLLAB_MODES), "single-process"),
  STELLA_COLLAB_PORT: v.optional(
    v.pipe(
      v.string(),
      v.digits(),
      v.toNumber(),
      v.integer(),
      v.minValue(1),
      v.maxValue(65_535),
    ),
    "3002",
  ),
  STELLA_COLLAB_REDIS_URL: v.optional(v.pipe(v.string(), v.url())),
  REDIS_CONNECTION_ENFORCED:
    redisSettingsSchema.entries.REDIS_CONNECTION_ENFORCED,
  REDIS_USERNAME: redisSettingsSchema.entries.REDIS_USERNAME,
  REDIS_PASSWORD: redisSettingsSchema.entries.REDIS_PASSWORD,
  REDIS_TLS_CA_PEM: redisSettingsSchema.entries.REDIS_TLS_CA_PEM,
  REDIS_TLS_SERVER_NAME: redisSettingsSchema.entries.REDIS_TLS_SERVER_NAME,
  REDIS_TLS_REJECT_UNAUTHORIZED:
    redisSettingsSchema.entries.REDIS_TLS_REJECT_UNAUTHORIZED,
  STELLA_COLLAB_SERVICE_TOKEN: v.pipe(v.string(), v.minLength(32)),
} satisfies {
  [
    Key in keyof typeof redisSettingsSchema.entries
  ]: (typeof redisSettingsSchema.entries)[Key];
} & Record<string, unknown>;
