import type { RedisOptions } from "bun";

import {
  redisConnectionConfig,
  type RedisConnectionSettings,
} from "@stll/redis-config";

import { envBase } from "@/api/env-base";

type RedisConnectionOptions = {
  url: string;
  settings?: RedisConnectionSettings;
};

export const redisConnectionOptions = ({
  url,
  settings = envBase,
}: RedisConnectionOptions): RedisOptions => {
  const { tls } = redisConnectionConfig({ url, settings }).unwrap(
    "Redis connection configuration must be valid.",
  );
  return tls === undefined ? {} : { tls };
};
