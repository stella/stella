import { panic, Result } from "better-result";
import { sql } from "drizzle-orm";
import { customType, timestamp } from "drizzle-orm/pg-core";

import {
  decodeStoredChatContent,
  encodeStoredChatContent,
} from "@/api/db/stored-chat-part-codec";
import type { SealedTextScope } from "@/api/lib/db/sealed-text";
import { openText, sealText } from "@/api/lib/db/sealed-text";

/**
 * A text column holding a secret sealed under `scope`: every write through
 * Drizzle seals the value and every read opens it, so the database never
 * receives the plaintext and no reader can skip the envelope. A value that
 * cannot be sealed or opened fails the statement; select this column only
 * where the secret is needed. `admit` checks the plaintext on both sides:
 * a value it refuses is neither stored nor handed to a reader. `admitWrite`
 * adds checks for new writes only, for an invariant rows stored before it
 * may break and readers handle.
 */
export const sealedText = (
  scope: SealedTextScope,
  {
    admit = Result.ok,
    admitWrite = Result.ok,
  }: {
    admit?: (plaintext: string) => Result<string, Error>;
    admitWrite?: (plaintext: string) => Result<string, Error>;
  } = {},
) =>
  customType<{ data: string; driverData: string }>({
    dataType: () => "text",
    toDriver: (value) => {
      const sealed = admit(value)
        .andThen(admitWrite)
        .andThen((admitted) => sealText(scope, admitted));
      if (Result.isError(sealed)) {
        throw sealed.error;
      }
      return sealed.value;
    },
    fromDriver: (value) => {
      const opened = openText(scope, value).andThen(admit);
      if (Result.isError(opened)) {
        throw opened.error;
      }
      return opened.value;
    },
  });

/**
 * Safe replacement for `p.jsonb()`.
 *
 * Drizzle's stock `jsonb` column hands bun-sql a raw structured value.
 * The driver then serializes that value in a way Postgres receives as a
 * JSON-string primitive (`jsonb_typeof = 'string'`) rather than the
 * parsed object/array.
 *
 * Routing every write through `${JSON.stringify(value)}::text::jsonb`
 * forces the parameter into text first, then re-parses as JSON, so
 * the value lands as the intended object/array regardless of the
 * driver's wire-type choice. Drizzle's encoder inlines `SQL` chunks
 * returned from `toDriver`, so this hook applies transparently to
 * every insert and update of every column declared with this type.
 *
 * Always use this in place of `p.jsonb()` from `drizzle-orm/pg-core`.
 */
export const jsonb = customType<{
  data: unknown;
  driverData: unknown;
}>({
  dataType: () => "jsonb",
  toDriver: (value) =>
    value === null || value === undefined
      ? null
      : sql`${JSON.stringify(value)}::text::jsonb`,
  fromDriver: (value): unknown => {
    if (typeof value === "string" && /^[{[]/u.test(value.trimStart())) {
      try {
        const parsed: unknown = JSON.parse(value);
        return parsed;
      } catch {
        return value;
      }
    }
    return value;
  },
});

const parseJsonbFromDriver = (value: unknown): unknown => {
  if (typeof value === "string" && /^[{[]/u.test(value.trimStart())) {
    try {
      const parsed: unknown = JSON.parse(value);
      return parsed;
    } catch {
      return value;
    }
  }
  return value;
};

/**
 * `jsonb` for stored chat message content. Every read and write of a message
 * crosses `stored-chat-part-codec`, so a part this release cannot read is
 * carried whole and written back unchanged, whichever path saves the message.
 */
export const chatContentJsonb = customType<{
  data: unknown;
  driverData: unknown;
}>({
  dataType: () => "jsonb",
  toDriver: (value) =>
    value === null || value === undefined
      ? null
      : sql`${JSON.stringify(encodeStoredChatContent(value))}::text::jsonb`,
  fromDriver: (value): unknown =>
    decodeStoredChatContent(parseJsonbFromDriver(value)),
});

/**
 * Safe replacement for `p.timestamp()`.
 *
 * A naive `timestamp` column stores no UTC anchoring, so its meaning
 * silently depends on every writer's session time zone. This helper
 * always produces `timestamptz`, keeping stored instants unambiguous
 * regardless of server or tooling configuration.
 *
 * Always use this in place of `timestamp()` from drizzle-orm/pg-core;
 * the `require-timestamptz-column` lint rule enforces it.
 */
export const timestamptz = (name: string) =>
  timestamp(name, { withTimezone: true });

export const bytea = customType<{ data: Buffer }>({
  dataType: () => "bytea",
  fromDriver: (value) => {
    if (Buffer.isBuffer(value)) {
      return value;
    }
    if (value instanceof Uint8Array) {
      return Buffer.from(value);
    }
    if (typeof value === "string") {
      const hex = value.startsWith("\\x") ? value.slice(2) : value;
      return Buffer.from(hex, "hex");
    }
    return panic(`Unexpected bytea driver value: ${typeof value}`);
  },
});
