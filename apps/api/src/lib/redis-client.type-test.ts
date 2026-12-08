import type { RedisClient } from "bun";

import {
  memberChannel,
  type ValkeyChannel,
  valkeyChannel,
} from "@stll/redis-config/channels";
import type { ValkeyClientMethod } from "@stll/redis-config/commands";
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
  await client.unsubscribe(channel, listener);
  // @ts-expect-error A listener goes with one channel; a list unsubscribes whole.
  await client.unsubscribe([channel], listener);
  await client.unsubscribe([channel]);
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

// Bun's key commands are not on the client, so a key goes through `send`,
// which takes the commands the registry lists with built keys.
export const clientKeyCommandsTakeBuiltKeys = async (
  client: Client,
  rawKey: string,
) => {
  const key = coordinationKey({ scope: "security-canary", slot: "alert" });
  const templated = `security-canary:{${key}}`;
  // @ts-expect-error A raw string is not a key.
  await client.send("GET", [rawKey]);
  // @ts-expect-error A template-built key bypasses the builder.
  await client.send("SET", [templated, "1"]);
  // @ts-expect-error Every key in a DEL list is built.
  await client.send("DEL", [key, rawKey]);

  await client.send("SET", [key, "1", "EX", "60"]);
  await client.send("GET", [key]);
  await client.send("DEL", [key]);
  await client.send("PING", []);
};

// The command methods left on the client are the direct ones
// `@stll/redis-config/commands` lists, which the Valkey ACL manifest reads.
type CommandMethodOnTheClient = Exclude<
  Extract<keyof Client, keyof RedisClient>,
  | "bufferedAmount"
  | "close"
  | "connect"
  | "connected"
  | "duplicate"
  | "onclose"
  | "onconnect"
  | "send"
>;
type DirectMethod = Exclude<ValkeyClientMethod, "eval">;
export const onlyDirectMethodsRemain: [CommandMethodOnTheClient] extends [
  DirectMethod,
]
  ? [DirectMethod] extends [CommandMethodOnTheClient]
    ? true
    : never
  : never = true;

// A variable reaches a channel or key position of `send` only with the brand
// its registry builder gives it, and the command itself is a listed literal.
export const sendTakesRegistryEntries = async (
  client: Client,
  name: string,
  command: string,
) => {
  const channel = valkeyChannel("sse-broadcast");
  const key = coordinationKey({ scope: "security-canary", slot: "alert" });
  // @ts-expect-error A plain string variable is not a registry channel.
  await client.send("PUBLISH", [name, "message"]);
  // @ts-expect-error Sharded publishing takes a registry channel too.
  await client.send("SPUBLISH", [name, "message"]);
  // @ts-expect-error Every subscribed channel comes from the registry.
  await client.send("SUBSCRIBE", [channel, name]);
  // @ts-expect-error A pattern subscription names a registry channel.
  await client.send("PSUBSCRIBE", [name]);
  // @ts-expect-error A plain string variable is not a built key.
  await client.send("HGET", [name, "count"]);
  // @ts-expect-error Every key in a DEL list is built.
  await client.send("DEL", [key, name]);
  // @ts-expect-error A command name chosen at run time could be any command.
  await client.send(command, [channel, "message"]);
  // @ts-expect-error A command the registry does not list cannot be sent.
  await client.send("FLUSHALL", []);

  await client.send("PUBLISH", [channel, "message"]);
  await client.send("SUBSCRIBE", [channel]);
  await client.send("HGET", [key, "count"]);
  await client.send("DEL", [key]);
};

// A duplicate is the same restricted client, not Bun's full one.
export const duplicatesStayRestricted = async (
  client: Client,
  rawKey: string,
) => {
  const clone = await client.duplicate();
  // @ts-expect-error A clone takes only built keys.
  await clone.send("GET", [rawKey]);
  // @ts-expect-error A clone publishes only on registry channels.
  await clone.publish("sse:broadcast", "message");
  await clone.publish(valkeyChannel("sse-broadcast"), "message");
};

type Clone = Awaited<ReturnType<Client["duplicate"]>>;
export const cloneIsTheClient: [Clone, Client] extends [Client, Clone]
  ? true
  : never = true;

// Bun's other key commands, scripts among them, are not on the client: none
// of these names survives an Extract against the client's members.
// Server commands go through `send` too, so each one a holder sends is a
// literal the Valkey ACL manifest reads.
const REMOVED_KEY_COMMANDS = [
  "get",
  "set",
  "del",
  "incr",
  "hset",
  "eval",
  "evalsha",
  "mget",
  "info",
  "ping",
  "scan",
  "script",
  "time",
] as const;
type OnTheClient<Names extends string> = Extract<Names, keyof Client>;

export const removedKeyCommands: [
  OnTheClient<(typeof REMOVED_KEY_COMMANDS)[number]>,
] extends [never]
  ? typeof REMOVED_KEY_COMMANDS
  : never = REMOVED_KEY_COMMANDS;

// @ts-expect-error send stays on the client for every other command.
export const sendIsRemoved: [OnTheClient<"send">] extends [never]
  ? true
  : never = true;
