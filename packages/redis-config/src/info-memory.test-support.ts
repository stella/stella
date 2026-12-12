import captured from "./__fixtures__/valkey-info-memory.json";

/**
 * `INFO memory` exactly as Bun's `RedisClient.send` returns it from Valkey
 * (CRLF line ends, `maxmemory_policy:noeviction`), captured from a real server.
 */
export const VALKEY_INFO_MEMORY_REPLY: string = captured.reply;

/** The captured reply with another eviction policy in its place. */
export const valkeyInfoMemoryReplyWithPolicy = (policy: string): string =>
  VALKEY_INFO_MEMORY_REPLY.replace(
    "maxmemory_policy:noeviction",
    () => `maxmemory_policy:${policy}`,
  );
