import type { ValkeySend } from "@stll/redis-config/commands";
import {
  type CoordinationKey,
  coordinationKey,
  coordinationSetArguments,
} from "@stll/redis-config/keys";

import type { FileDeliveryGrantStore } from "@/api/lib/file-delivery/grant-store";
import { withCommandTimeout } from "@/api/lib/rate-limit/redis-command-timeout";
import {
  createLazyRedisClient,
  createRedisClient,
} from "@/api/lib/redis-client";

/**
 * Sealed file delivery grants in Valkey, each under the hash of its link's
 * token and expiring with the link. The coordination store never evicts, so
 * a grant lives exactly as long as its link says.
 */
const COMMAND_TIMEOUT_MS = 1000;

type RedisSender = { send: ValkeySend };

const grantKey = (slot: string): CoordinationKey =>
  coordinationKey({ scope: "file-delivery-grant", slot });

export const createValkeyFileDeliveryGrantStore = ({
  ready,
  commandTimeoutMs = COMMAND_TIMEOUT_MS,
}: {
  ready?: () => Promise<RedisSender>;
  commandTimeoutMs?: number;
} = {}): FileDeliveryGrantStore => {
  const connection: () => Promise<RedisSender> =
    ready ??
    (() => {
      const lazy = createLazyRedisClient(() =>
        createRedisClient({
          storeClass: "durable-coordination",
          overrides: {
            connectionTimeout: commandTimeoutMs,
            enableOfflineQueue: false,
          },
        }),
      );
      return async () => await lazy.ready();
    })();

  const send = async (...call: Parameters<ValkeySend>) =>
    await withCommandTimeout({
      command: connection().then(async (client) => await client.send(...call)),
      commandTimeoutMs,
      label: "file-delivery-grant-store",
    });

  return {
    write: async (slot, sealed, ttlMs) => {
      await send(
        "SET",
        coordinationSetArguments({
          key: grantKey(slot),
          value: sealed,
          ttl: { unit: "milliseconds", value: Math.max(1, Math.ceil(ttlMs)) },
        }),
      );
    },
    read: async (slot) => {
      const reply = await send("GET", [grantKey(slot)]);
      return typeof reply === "string" ? reply : null;
    },
  };
};
