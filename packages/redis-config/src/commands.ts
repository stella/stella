/**
 * The raw commands coordination code sends, and what each takes. A channel
 * position takes only a `ValkeyChannel` and a key position only a
 * `CoordinationKey`, so a variable reaches either only with the brand its
 * registry builder gave it. A command missing here cannot be sent: add it
 * with its argument shape.
 */

import type { ValkeyChannel } from "./channels";
import type { CoordinationKey } from "./keys";

type Keyed = [key: CoordinationKey, ...rest: string[]];

export type ValkeyCommandArgs = {
  PUBLISH: [channel: ValkeyChannel, message: string];
  SPUBLISH: [channel: ValkeyChannel, message: string];
  SUBSCRIBE: ValkeyChannel[];
  SSUBSCRIBE: ValkeyChannel[];
  UNSUBSCRIBE: ValkeyChannel[];
  PSUBSCRIBE: ValkeyChannel[];
  DEL: CoordinationKey[];
  EXISTS: CoordinationKey[];
  MGET: CoordinationKey[];
  EXPIRE: Keyed;
  GET: Keyed;
  SET: Keyed;
  HDEL: Keyed;
  HEXISTS: Keyed;
  HGET: Keyed;
  HLEN: Keyed;
  HSET: Keyed;
  PEXPIRE: Keyed;
  PTTL: Keyed;
  ZADD: Keyed;
  ZCARD: Keyed;
  ZRANGE: Keyed;
  ZREM: Keyed;
  ZSCORE: Keyed;
  // A script takes its keys after `numkeys`, where the
  // `require-coordination-key` lint keeps them on the key builder.
  EVAL: string[];
  EVALSHA: string[];
  INFO: string[];
  PING: string[];
  SCAN: string[];
  TIME: string[];
};

export type ValkeyCommand = keyof ValkeyCommandArgs;

/** A `send` over the listed commands; a wrapper names its own reply. */
export type ValkeySendOf<Reply> = <Command extends ValkeyCommand>(
  command: Command,
  args: ValkeyCommandArgs[Command],
) => Promise<Reply>;

export type ValkeySend = ValkeySendOf<unknown>;
