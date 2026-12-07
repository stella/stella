import {
  memberChannel,
  type ValkeyChannel,
  valkeyChannel,
} from "@stll/redis-config/channels";
import {
  type CoordinationKey,
  coordinationKey,
  publisherGateKeys,
} from "@stll/redis-config/keys";

import { keyedBell } from "@/api/lib/queue/keyed-bell";
import type { createRedisClient } from "@/api/lib/redis-client";

type Client = ReturnType<typeof createRedisClient>;

// Pub/sub reaches only channels the registry declares, which are the channels
// the Valkey ACL manifest grants.
export const channelsComeFromTheRegistry = async (
  client: Client,
  listener: (message: string, channel: string) => void,
) => {
  // @ts-expect-error A channel literal bypasses the registry and its grant.
  await client.publish("sse:broadcast", "message");
  // @ts-expect-error A hand-built channel bypasses the registry.
  await client.subscribe(`desktop-runner:${listener.name}`, listener);
  // @ts-expect-error Every channel in a list must come from the registry.
  await client.subscribe(["document-description-runs"], listener);
  // @ts-expect-error Unsubscribing names a registry channel too.
  await client.unsubscribe("desktop-runner-run-events");
  // @ts-expect-error A keyed bell rings on a registry channel.
  keyedBell("document-description-runs");
  // @ts-expect-error Only declared channels have a builder.
  valkeyChannel("workflow-run");
  // @ts-expect-error A per-member channel is not a fixed one.
  valkeyChannel("desktop-runner-doorbell");
  // @ts-expect-error A fixed channel takes no member.
  memberChannel("sse-broadcast", "member");

  const channel: ValkeyChannel = valkeyChannel("sse-broadcast");
  await client.publish(channel, "message");
  await client.subscribe([channel], listener);
  await client.unsubscribe(memberChannel("desktop-runner-doorbell", "a"));
  await client.unsubscribe();
  keyedBell(valkeyChannel("document-description-runs"));
};

// Keys come from the key owner: a scope outside the registry has no builder,
// and a plain string is not a key.
export const keysComeFromTheRegistry = () => {
  // @ts-expect-error A scope the registry does not declare cannot build a key.
  coordinationKey({ scope: "worker-heartbeat", slot: "worker" });
  // @ts-expect-error A plain string is not a built key.
  const raw: CoordinationKey = "case-law:publisher-gate:ris-bka";
  const built: CoordinationKey = publisherGateKeys("ris-bka").cooldownKey;
  return [raw, built];
};

// The client's typed key commands take only a built key; Bun's other key
// commands are not on the client, so a key goes through `send`, where the
// `require-coordination-key` lint polices it.
export const clientKeyCommandsTakeBuiltKeys = async (client: Client) => {
  const key = coordinationKey({ scope: "security-canary", slot: "alert" });
  // @ts-expect-error A raw string is not a key.
  await client.get("security-canary:{alert}");
  // @ts-expect-error A template-built key bypasses the builder.
  await client.set(`security-canary:{${key}}`, "1");
  // @ts-expect-error Every key in a DEL list is built.
  await client.del(key, "security-canary:{other}");

  await client.set(key, "1", "EX", "60");
  await client.get(key);
  await client.del(key);
  await client.send("PING", []);
};

// Bun's other key commands, scripts among them, are not on the client: none
// of these names survives an Extract against the client's members.
const REMOVED_KEY_COMMANDS = [
  "incr",
  "hset",
  "eval",
  "evalsha",
  "mget",
] as const;
type OnTheClient<Names extends string> = Extract<Names, keyof Client>;

export const removedKeyCommands: [
  OnTheClient<(typeof REMOVED_KEY_COMMANDS)[number]>,
] extends [never]
  ? typeof REMOVED_KEY_COMMANDS
  : never = REMOVED_KEY_COMMANDS;

// @ts-expect-error get stays on the client, taking a built key.
export const getIsRemoved: [OnTheClient<"get">] extends [never] ? true : never =
  true;
// @ts-expect-error send stays on the client for every other command.
export const sendIsRemoved: [OnTheClient<"send">] extends [never]
  ? true
  : never = true;
