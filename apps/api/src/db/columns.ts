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
 * How a sealed column parses its plaintext into the branded `T` it holds.
 * `read` parses what a reader gets back: a value it refuses fails the read,
 * and it must still admit every row stored under older rules. `write` parses
 * a new or rewritten value: everything `read` requires, and any invariant
 * added since that older rows may break and readers handle.
 */
export type SealedTextAdmission<T extends string> = {
  read: (plaintext: string) => Result<T, Error>;
  write: (plaintext: string) => Result<T, Error>;
};

/**
 * A text column holding a secret sealed under `scope`: every write through
 * Drizzle seals the value and every read opens it, so the database never
 * receives the plaintext and no reader can skip the envelope. A value that
 * cannot be sealed or opened fails the statement; select this column only
 * where the secret is needed. `admission` parses the plaintext on both sides,
 * so the column holds only the `T` its parser produces, and a value written
 * around the types (an untyped adapter write) is refused at run time too.
 */
export const sealedText = <T extends string>(
  scope: SealedTextScope,
  admission: SealedTextAdmission<T>,
) =>
  customType<{ data: T; driverData: string }>({
    dataType: () => "text",
    toDriver: (value) => {
      const sealed = admission
        .write(value)
        .andThen((admitted) => sealText(scope, admitted));
      if (Result.isError(sealed)) {
        throw sealed.error;
      }
      return sealed.value;
    },
    fromDriver: (value) => {
      const opened = openText(scope, value).andThen(admission.read);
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

const mapTranscriptContents = (
  transcript: unknown,
  map: (content: unknown) => unknown,
): unknown =>
  Array.isArray(transcript)
    ? transcript.map((message: unknown) =>
        typeof message === "object" && message !== null && "content" in message
          ? { ...message, content: map(message.content) }
          : message,
      )
    : transcript;

/**
 * `jsonb` for a stored transcript: an array of `{ id, role, content }`
 * messages whose `content` crosses `stored-chat-part-codec` exactly as a chat
 * message's own content does (`chatContentJsonb`).
 */
export const chatTranscriptJsonb = customType<{
  data: unknown;
  driverData: unknown;
}>({
  dataType: () => "jsonb",
  toDriver: (value) =>
    sql`${JSON.stringify(mapTranscriptContents(value, encodeStoredChatContent))}::text::jsonb`,
  fromDriver: (value): unknown =>
    mapTranscriptContents(parseJsonbFromDriver(value), decodeStoredChatContent),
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

declare const ROW_VERSION: unique symbol;
type RowVersion = Date & { readonly [ROW_VERSION]: true };

/**
 * `updated_at` of a row whose edits name the version they read. Every update
 * through Drizzle moves it, while the row is locked, to now or to one
 * millisecond past the stored value: clients compare whole milliseconds, so
 * two writes never share a version. The brand refuses a value set by hand.
 */
export const rowVersion = (table: string, name: string) => {
  // Named with its table: an upsert also has the proposed row in scope.
  const stored = sql`${sql.identifier(table)}.${sql.identifier(name)}`;
  return timestamptz(name)
    .$type<RowVersion>()
    .defaultNow()
    .$onUpdate(
      () =>
        sql`greatest(date_trunc('milliseconds', clock_timestamp()), date_trunc('milliseconds', ${stored}) + interval '1 millisecond')`,
    );
};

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
