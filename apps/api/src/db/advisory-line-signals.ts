/**
 * Release signals for the lines of polled advisory locks.
 *
 * A waiter in line sleeps between two tries (advisory-lock-poll.ts). A holder
 * that lets the lock go while somebody stands in its line sends a NOTIFY on
 * the line's channel, and every waiter listening there tries again at once,
 * so a handoff costs one round trip instead of the rest of a pause. The
 * pause stays the fallback: a holder whose session ended without releasing
 * costs at most one pause, as before, and so does a signal sent while the
 * listener reconnects, since every waiter also tries again once it is back.
 *
 * One listener connection per process: Bun opens it with the first LISTEN
 * and closes it when the last registration is removed, so a process with
 * nobody waiting holds none. The client runs no queries of its own.
 */

import type { SQL } from "bun";

import { createSqlClient } from "@/api/db/sql-client";

// Built on the first subscription, never at import: the env module connects
// on load, and most importers never wait in a line.
const listener: { client: SQL | undefined } = { client: undefined };

/**
 * The channel a line's release is announced on. Postgres truncates a channel
 * name past 63 bytes, which would let two long lines share one; so the name
 * is a fixed-length hash of the line and key (at most 27 ASCII bytes),
 * whatever their length or script.
 */
export const advisoryLineChannel = (line: string, key: string): string =>
  `advisory_line_${Bun.hash(`${line}\u0000${key}`).toString(36)}`;

/**
 * Calls `onRelease` whenever a holder announces a release on `channel`, and
 * after every reconnect of the listener. Resolves once Postgres has
 * acknowledged the LISTEN, with the call that stops it.
 */
export const listenForLineRelease = async (
  channel: string,
  onRelease: () => void,
): Promise<() => Promise<void>> => {
  if (listener.client === undefined) {
    const { envBase } = await import("@/api/env-base");
    listener.client ??= createSqlClient({ url: envBase.DATABASE_URL, max: 1 });
  }
  const subscription = await listener.client.listen(
    channel,
    () => {
      onRelease();
    },
    () => {
      onRelease();
    },
  );
  return async () => {
    await subscription.unlisten();
  };
};
