/**
 * Every Valkey pub/sub channel and the identities that publish or subscribe on
 * it. A channel is not a key: `PUBLISH` reaches every subscriber cluster-wide
 * regardless of slot, so channel names carry no hashtag.
 *
 * The API's Redis client takes only a `ValkeyChannel` for `publish`,
 * `subscribe` and `unsubscribe`, and only this module builds one, so a channel
 * cannot be used without an entry here, and the entry is what the ACL
 * manifest grants.
 */

import { panic } from "better-result";
import * as v from "valibot";

import { FOLIO_COLLAB_REDIS_SCOPE } from "./keys";
import type { ValkeyAclGrant, ValkeyIdentity } from "./valkey-identity";

/**
 * - `fixed`: one channel, built by `valkeyChannel`.
 * - `per-member`: one channel per member, `<prefix>:<member>`, built by
 *   `memberChannel`.
 * - `library`: built inside a dependency, which no call site here can route
 *   through this module; the entry records the dependency's layout.
 */
type ChannelEntry = { readonly identities: readonly ValkeyIdentity[] } & (
  | { readonly layout: "fixed"; readonly name: string }
  | { readonly layout: "per-member"; readonly prefix: string }
  | { readonly layout: "library"; readonly pattern: string }
);

export const VALKEY_CHANNELS = {
  // Cross-instance SSE fan-out; the document-processing worker publishes
  // resource updates on it.
  "sse-broadcast": {
    layout: "fixed",
    name: "sse:broadcast",
    identities: ["api", "document-processing"],
  },
  // One doorbell per API task, named by the task's instance id.
  "desktop-runner-doorbell": {
    layout: "per-member",
    prefix: "desktop-runner",
    identities: ["api"],
  },
  "desktop-runner-run-events": {
    layout: "fixed",
    name: "desktop-runner-run-events",
    identities: ["api"],
  },
  "document-description-runs": {
    layout: "fixed",
    name: "document-description-runs",
    identities: ["api"],
  },
  // Hocuspocus's room channels, named like the room's key:
  // `collab:{<room id>}`.
  "collab-room": {
    layout: "library",
    pattern: `${FOLIO_COLLAB_REDIS_SCOPE}:*`,
    identities: ["collaboration"],
  },
  // Hocuspocus's per-instance reply channel, `collab#reply:<instance id>`.
  // `RedisExtension` derives it from the `prefix` option the collaboration
  // server passes and subscribes to it internally, so no call site here can
  // build it.
  "collab-reply": {
    layout: "library",
    pattern: `${FOLIO_COLLAB_REDIS_SCOPE}#reply:*`,
    identities: ["collaboration"],
  },
} as const satisfies Record<string, ChannelEntry>;

type ChannelId = keyof typeof VALKEY_CHANNELS;

type ChannelIdOfLayout<Layout extends ChannelEntry["layout"]> = {
  [Id in ChannelId]: (typeof VALKEY_CHANNELS)[Id]["layout"] extends Layout
    ? Id
    : never;
}[ChannelId];

const valkeyChannelSchema = v.pipe(v.string(), v.brand("ValkeyChannel"));

/** A channel name built by this module, the only one the client accepts. */
export type ValkeyChannel = v.InferOutput<typeof valkeyChannelSchema>;

export const valkeyChannel = (id: ChannelIdOfLayout<"fixed">): ValkeyChannel =>
  v.parse(valkeyChannelSchema, VALKEY_CHANNELS[id].name);

export const memberChannel = (
  id: ChannelIdOfLayout<"per-member">,
  member: string,
): ValkeyChannel => {
  if (member.length === 0) {
    panic(`Channel "${id}" was built for an empty member`);
  }
  return v.parse(
    valkeyChannelSchema,
    `${VALKEY_CHANNELS[id].prefix}:${member}`,
  );
};

const channelPattern = (entry: ChannelEntry): string => {
  switch (entry.layout) {
    case "fixed":
      return entry.name;
    case "per-member":
      return `${entry.prefix}:*`;
    case "library":
      return entry.pattern;
    default: {
      entry satisfies never;
      return panic("Unhandled channel layout");
    }
  }
};

/** The ACL channel globs every channel above needs, from its layout. */
export const channelAclGrants = (): ValkeyAclGrant[] =>
  Object.entries(VALKEY_CHANNELS).map(([id, entry]) => ({
    entry: `channel:${id}`,
    pattern: channelPattern(entry),
    identities: entry.identities,
  }));
