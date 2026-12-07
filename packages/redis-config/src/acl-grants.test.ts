import { describe, expect, test } from "bun:test";

import {
  channelAclGrants,
  memberChannel,
  VALKEY_CHANNELS,
  valkeyChannel,
} from "./channels";
import {
  collabRoomAuthorityLeaseKey,
  COORDINATION_SCOPES,
  coordinationKey,
  type CoordinationScope,
  FIXED_LAYOUT_KEY_FAMILIES,
  FOLIO_COLLAB_REDIS_SCOPE,
  keyAclGrants,
  publisherGateKeys,
  unboundedCoordinationKey,
} from "./keys";
import { matchesValkeyGlob } from "./valkey-glob.test-support";
import type { ValkeyAclGrant, ValkeyIdentity } from "./valkey-identity";

/** The identities some grant lets touch `name`. */
const grantedTo = (
  grants: readonly ValkeyAclGrant[],
  name: string,
): ValkeyIdentity[] =>
  [
    ...new Set(
      grants
        .filter(({ pattern }) => matchesValkeyGlob(pattern, name))
        .flatMap(({ identities }) => identities),
    ),
  ].toSorted();

const sorted = (identities: readonly ValkeyIdentity[]) =>
  [...identities].toSorted();

// Slots and members carry externally derived values; glob and hashtag
// characters must not change who the name is granted to.
const SAMPLE_SLOTS = ["ws-1", "*", "a:b", "{x}", "%7B", "01993f60-b9d0"];
const ROOM_NAME = "{01993f60-b9d0-7000-8000-000000000001}";

const isScope = (value: string): value is CoordinationScope =>
  Object.hasOwn(COORDINATION_SCOPES, value);
const isFamily = (
  value: string,
): value is keyof typeof FIXED_LAYOUT_KEY_FAMILIES =>
  Object.hasOwn(FIXED_LAYOUT_KEY_FAMILIES, value);
const isChannel = (value: string): value is keyof typeof VALKEY_CHANNELS =>
  Object.hasOwn(VALKEY_CHANNELS, value);

const scopeKeys = (scope: CoordinationScope): string[] =>
  SAMPLE_SLOTS.flatMap((slot) =>
    [undefined, "lock", "a:b"].map((suffix) =>
      COORDINATION_SCOPES[scope].expiry === "unbounded"
        ? unboundedCoordinationKey({ scope, slot, suffix })
        : coordinationKey({ scope, slot, suffix }),
    ),
  );

// Total over the families: a new family cannot land without samples here.
const FIXED_LAYOUT_SAMPLES = {
  "case-law-publisher-pacing": () =>
    ["ris-bka", "nalus-usoud", "a:b"].flatMap((slot) =>
      Object.values(publisherGateKeys(slot)),
    ),
  "collab-room-authority": () => [
    collabRoomAuthorityLeaseKey(ROOM_NAME),
    collabRoomAuthorityLeaseKey("folio:room-1"),
  ],
} as const satisfies Record<
  keyof typeof FIXED_LAYOUT_KEY_FAMILIES,
  () => string[]
>;

// Total over the channels. Library channels are spelled the way their
// library builds them, since no call site here can.
const CHANNEL_SAMPLES = {
  "sse-broadcast": () => [valkeyChannel("sse-broadcast")],
  "desktop-runner-doorbell": () =>
    ["api:1:0199", "*", "a:b"].map((member) =>
      memberChannel("desktop-runner-doorbell", member),
    ),
  "desktop-runner-run-events": () => [
    valkeyChannel("desktop-runner-run-events"),
  ],
  "document-description-runs": () => [
    valkeyChannel("document-description-runs"),
  ],
  "collab-room": () => [`${FOLIO_COLLAB_REDIS_SCOPE}:${ROOM_NAME}`],
  "collab-reply": () => [
    `${FOLIO_COLLAB_REDIS_SCOPE}#reply:host-01993f60-b9d0-7000-8000-000000000001`,
  ],
} as const satisfies Record<keyof typeof VALKEY_CHANNELS, () => string[]>;

describe("key grants", () => {
  test("every coordination key is granted to exactly its scope's identities", () => {
    const grants = keyAclGrants();
    const scopes = Object.keys(COORDINATION_SCOPES).filter(isScope);
    expect(scopes).toHaveLength(Object.keys(COORDINATION_SCOPES).length);
    for (const scope of scopes) {
      for (const key of scopeKeys(scope)) {
        expect({ key, identities: grantedTo(grants, key) }).toEqual({
          key,
          identities: sorted(COORDINATION_SCOPES[scope].identities),
        });
      }
    }
  });

  test("every fixed-layout key is granted to exactly its family's identities", () => {
    const grants = keyAclGrants();
    const families = Object.keys(FIXED_LAYOUT_KEY_FAMILIES).filter(isFamily);
    expect(families).toHaveLength(
      Object.keys(FIXED_LAYOUT_KEY_FAMILIES).length,
    );
    for (const family of families) {
      for (const key of FIXED_LAYOUT_SAMPLES[family]()) {
        expect({ key, identities: grantedTo(grants, key) }).toEqual({
          key,
          identities: sorted(FIXED_LAYOUT_KEY_FAMILIES[family].identities),
        });
      }
    }
  });
});

describe("channel grants", () => {
  test("every channel is granted to exactly its entry's identities", () => {
    const grants = channelAclGrants();
    const channels = Object.keys(VALKEY_CHANNELS).filter(isChannel);
    expect(channels).toHaveLength(Object.keys(VALKEY_CHANNELS).length);
    for (const id of channels) {
      for (const channel of CHANNEL_SAMPLES[id]()) {
        expect({ channel, identities: grantedTo(grants, channel) }).toEqual({
          channel,
          identities: sorted(VALKEY_CHANNELS[id].identities),
        });
      }
    }
  });

  test("a fixed channel name is matched only by itself", () => {
    for (const entry of Object.values(VALKEY_CHANNELS)) {
      if (entry.layout === "fixed") {
        expect(entry.name).not.toMatch(/[*?[\]\\]/u);
      }
    }
  });

  test("a member channel needs a member", () => {
    expect(() => memberChannel("desktop-runner-doorbell", "")).toThrow(
      /empty member/u,
    );
  });
});
