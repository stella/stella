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
  SCARD: Keyed;
  SISMEMBER: Keyed;
  SMEMBERS: Keyed;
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

/**
 * Every listed command, at run time. A command value can only be one of
 * these literals, so the Valkey ACL manifest reads each command a process
 * sends from the literals its code holds.
 */
export const VALKEY_COMMANDS: readonly string[] = Object.keys({
  PUBLISH: true,
  SPUBLISH: true,
  SUBSCRIBE: true,
  SSUBSCRIBE: true,
  UNSUBSCRIBE: true,
  PSUBSCRIBE: true,
  DEL: true,
  EXISTS: true,
  MGET: true,
  EXPIRE: true,
  GET: true,
  SET: true,
  HDEL: true,
  HEXISTS: true,
  HGET: true,
  HLEN: true,
  HSET: true,
  PEXPIRE: true,
  PTTL: true,
  SCARD: true,
  SISMEMBER: true,
  SMEMBERS: true,
  ZADD: true,
  ZCARD: true,
  ZRANGE: true,
  ZREM: true,
  ZSCORE: true,
  EVAL: true,
  EVALSHA: true,
  INFO: true,
  PING: true,
  SCAN: true,
  TIME: true,
} satisfies Record<ValkeyCommand, true>);

/**
 * The client methods coordination code may call directly, with the command
 * each sends: pub/sub over registry channels, and a script with built keys.
 * Client types leave out every other command method, so any other command
 * is a `send` of a listed literal.
 */
export const VALKEY_CLIENT_METHODS = {
  eval: "EVAL",
  publish: "PUBLISH",
  subscribe: "SUBSCRIBE",
  unsubscribe: "UNSUBSCRIBE",
} as const satisfies Record<string, ValkeyCommand>;

export type ValkeyClientMethod = keyof typeof VALKEY_CLIENT_METHODS;

/**
 * One `send` call: a listed command with its own arguments. A union of
 * tuples rather than a generic, so a call checks each command against its
 * shape while an implementation still sees plain `ValkeyCommand` values (and
 * narrows `args` by comparing `command`).
 */
export type ValkeySendCall = {
  [Command in ValkeyCommand]: [
    command: Command,
    args: ValkeyCommandArgs[Command],
  ];
}[ValkeyCommand];

/** A `send` over the listed commands; a wrapper names its own reply. */
export type ValkeySendOf<Reply> = (...call: ValkeySendCall) => Promise<Reply>;

export type ValkeySend = ValkeySendOf<unknown>;
