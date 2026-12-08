// The Valkey ACL manifest: for each identity, the key and channel globs its
// processes use and the commands they send. The key and channel registries in
// @stll/redis-config and the API's queue table are the only sources of the
// globs, so a key scope, queue or channel cannot ship without appearing here;
// the commands are read from the code the identity's processes load (see
// valkey-commands.ts), Lua scripts included.
//
// usage:
//   bun scripts/valkey-acl-manifest.ts --write
//   bun --preload ./scripts/offline-network-preload.ts scripts/valkey-acl-manifest.ts --check

import { panic } from "better-result";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { compareCodeUnit } from "@stll/collation";
import { channelAclGrants } from "@stll/redis-config/channels";
import { keyAclGrants } from "@stll/redis-config/keys";
import type {
  ValkeyAclGrant,
  ValkeyIdentity,
} from "@stll/redis-config/valkey-identity";

import { bullMqQueueAclGrants } from "../apps/api/src/bullmq-queue-identities.ts";
import { assertOfflineCheckPreload } from "./offline-check-startup.ts";
import { identityCommands } from "./valkey-commands.ts";

export const VALKEY_ACL_MANIFEST_PATH =
  "packages/redis-config/valkey-acl.gen.json";

type ValkeyAclEntry = {
  keys: string[];
  channels: string[];
  commands: string[];
};

// Valkey reads `?`, `[...]` and `\` as glob syntax too; the registries only
// mean `*`, so anything else would grant more than they declare.
const UNSUPPORTED_GLOB = /[?[\]\\\s]/u;

// The commands Valkey checks against an identity's channel grants: publish
// and subscribe. Unsubscribing and the PUBSUB introspection subcommands, such
// as PUBSUB|NUMSUB, need no channel grant.
const CHANNEL_COMMAND = /^(?:S?PUBLISH|[PS]?SUBSCRIBE)$/u;

/**
 * Fails unless an identity that sends a command needing a channel grant is
 * granted a channel, and one granted a channel sends such a command. Both
 * come from the identity's code, so a mismatch means one of them is misread.
 */
export const assertChannelUse = (
  identity: ValkeyIdentity,
  commands: readonly string[],
  channelPatterns: readonly string[],
): void => {
  const channelCommands = commands.filter((command) =>
    CHANNEL_COMMAND.test(command),
  );
  if (channelCommands.length > 0 !== channelPatterns.length > 0) {
    panic(
      `Valkey identity "${identity}" sends ${channelCommands.join(", ") || "no command that needs a channel grant"} but is granted ${channelPatterns.length} channels`,
    );
  }
};

const patternsFor = (
  grants: readonly ValkeyAclGrant[],
  identity: ValkeyIdentity,
): string[] => {
  const patterns = new Set<string>();
  for (const { pattern, identities } of grants) {
    if (pattern.length === 0 || UNSUPPORTED_GLOB.test(pattern)) {
      panic(`Valkey ACL pattern "${pattern}" is empty or not a plain glob`);
    }
    if (identities.includes(identity)) {
      patterns.add(pattern);
    }
  }
  return [...patterns].toSorted(compareCodeUnit);
};

export const valkeyAclManifest = (): Record<ValkeyIdentity, ValkeyAclEntry> => {
  const keys = [...bullMqQueueAclGrants(), ...keyAclGrants()];
  const channels = channelAclGrants();
  const commands = identityCommands();
  const entry = (identity: ValkeyIdentity): ValkeyAclEntry => {
    const keyPatterns = patternsFor(keys, identity);
    if (keyPatterns.length === 0) {
      panic(`Valkey identity "${identity}" is granted no key`);
    }
    const channelPatterns = patternsFor(channels, identity);
    assertChannelUse(identity, commands[identity], channelPatterns);
    return {
      keys: keyPatterns,
      channels: channelPatterns,
      commands: commands[identity],
    };
  };
  return {
    api: entry("api"),
    collaboration: entry("collaboration"),
    "document-processing": entry("document-processing"),
    "plane-worker": entry("plane-worker"),
  };
};

export const renderValkeyAclManifest = (): string =>
  `${JSON.stringify(valkeyAclManifest(), null, 2)}\n`;

if (import.meta.main) {
  assertOfflineCheckPreload();
  const mode = Bun.argv.at(2);
  if (Bun.argv.length !== 3 || (mode !== "--write" && mode !== "--check")) {
    panic("Usage: bun scripts/valkey-acl-manifest.ts --write | --check");
  }
  const file = path.join(import.meta.dirname, "..", VALKEY_ACL_MANIFEST_PATH);
  const rendered = renderValkeyAclManifest();
  if (mode === "--write") {
    writeFileSync(file, rendered);
  } else if (readFileSync(file, "utf-8") !== rendered) {
    console.error(
      `${VALKEY_ACL_MANIFEST_PATH} is stale; run bun scripts/valkey-acl-manifest.ts --write`,
    );
    process.exitCode = 1;
  }
}
