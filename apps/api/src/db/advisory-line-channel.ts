/**
 * The channel a polled lock's line announces its releases on.
 *
 * Kept apart from the listener (advisory-line-signals.ts): the lock owner
 * needs only the name, and it is imported by tasks that run without a
 * database or server settings.
 *
 * Postgres truncates a channel name past 63 bytes, which would let two long
 * lines share one; so the name is a fixed-length hash of the line and key (at
 * most 27 ASCII bytes), whatever their length or script.
 */
export const advisoryLineChannel = (line: string, key: string): string =>
  `advisory_line_${Bun.hash(`${line}\u0000${key}`).toString(36)}`;
