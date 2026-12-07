import type { RedisOptions } from "ioredis";

import {
  redisConnectionConfig,
  type RedisConnectionSettings,
  type RedisEnforcedTls,
} from "@stll/redis-config";

type CollabRedisConnectionOptions = {
  redisUrl: string;
  settings?: RedisConnectionSettings;
};

/** ioredis takes Node's TLS options, which spell the server name `servername`. */
const ioredisEnforcedTls = ({ serverName, ...tls }: RedisEnforcedTls) => ({
  ...tls,
  servername: serverName,
});

export const collabRedisConnectionOptions = ({
  redisUrl,
  settings = {},
}: CollabRedisConnectionOptions): Omit<RedisOptions, "replyMapping"> => {
  const config = redisConnectionConfig({ url: redisUrl, settings }).unwrap(
    "Redis connection configuration must be valid.",
  );
  const tls =
    config.mode === "enforced" ? ioredisEnforcedTls(config.tls) : config.tls;
  const url = new URL(config.url);
  const options: Omit<RedisOptions, "replyMapping"> = {
    host: url.hostname.replace(/^\[|\]$/gu, ""),
    ...(url.port === "" ? {} : { port: Number(url.port) }),
    ...(url.username === ""
      ? {}
      : { username: decodeURIComponent(url.username) }),
    ...(url.password === ""
      ? {}
      : { password: decodeURIComponent(url.password) }),
    ...(url.pathname === "" || url.pathname === "/"
      ? {}
      : { db: Number(url.pathname.slice(1)) }),
    ...(url.searchParams.get("db") === null
      ? {}
      : { db: Number(url.searchParams.get("db")) }),
    ...(tls === undefined ? {} : { tls }),
  };

  return options;
};
