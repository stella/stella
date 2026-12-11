import { panic } from "better-result";
import { sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";

/**
 * Where a corpus payload's bytes live.
 *
 * A row's key column (`text_s3_key`, `normalized_s3_key`, `ast_s3_key`)
 * stores either a plain object key or a packed address: a byte range inside
 * a larger immutable pack object (see corpus-pack.ts). Every reader goes
 * through {@link parseCorpusLocation}, so a stored value of either form
 * reads the same way.
 *
 * Textual form of a packed address:
 * `pack:<packKey>@<offset>+<length>#<sha256>`, with offset and length as
 * non-negative decimal safe integers and the digest as 64 lowercase hex
 * characters. The digest is what a range read checks the transferred bytes
 * against: a member's address is the only thing a reader holds, so carrying
 * the digest in it is what makes every packed read verified without a second
 * request for the pack's footer. Anything that does not start with `pack:`
 * is a plain object key.
 */
type ObjectCorpusLocation = { type: "object"; key: string };

export type PackedCorpusLocation = {
  type: "packed";
  packKey: string;
  offset: number;
  length: number;
  /** sha256 of exactly the member's bytes, verified on every read. */
  sha256: string;
};

export type CorpusLocation = ObjectCorpusLocation | PackedCorpusLocation;

export const PACKED_LOCATION_PREFIX = "pack:";

// The pack key may itself contain `@` or `+`; the anchored groups at the end
// make the last `@<digits>+<digits>#<hex>` the address suffix regardless.
const PACKED_LOCATION_PATTERN =
  /^pack:(?<packKey>.+)@(?<offset>\d+)\+(?<length>\d+)#(?<sha256>[0-9a-f]{64})$/u;

const parseSafeInteger = (digits: string, address: string): number => {
  const value = Number(digits);
  if (!Number.isSafeInteger(value)) {
    return panic(
      `Packed corpus address carries an unrepresentable integer: ${address}`,
    );
  }
  return value;
};

/**
 * Decode a stored key column. A value that announces itself as packed but
 * does not match the grammar is corruption of a stored pointer, not an
 * expected runtime failure, so it panics rather than degrading to an
 * object read of a nonsensical key.
 */
export const parseCorpusLocation = (value: string): CorpusLocation => {
  if (!value.startsWith(PACKED_LOCATION_PREFIX)) {
    return { type: "object", key: value };
  }
  const match = PACKED_LOCATION_PATTERN.exec(value);
  const packKey = match?.groups?.["packKey"];
  const offset = match?.groups?.["offset"];
  const length = match?.groups?.["length"];
  const sha256 = match?.groups?.["sha256"];
  if (
    packKey === undefined ||
    offset === undefined ||
    length === undefined ||
    sha256 === undefined
  ) {
    return panic(`Malformed packed corpus address: ${value}`);
  }
  return {
    type: "packed",
    packKey,
    offset: parseSafeInteger(offset, value),
    length: parseSafeInteger(length, value),
    sha256,
  };
};

// The grammar of `PACKED_LOCATION_PATTERN` for a statement that derives pack
// keys from stored addresses; `corpus-pack-refs.db.test.ts` holds the two to
// the same answers. The address suffix never contains `@`, so the key ends at
// the last one; only that short suffix goes through a pattern, and the digest
// length is a string length, since a whole-address pattern with a 64-fold
// repetition is what a recording statement would spend its time on.
const PACKED_LOCATION_SUFFIX_SQL_PATTERN = "^[0-9]+\\+[0-9]+#[0-9a-f]+$";
const PACKED_LOCATION_DIGEST_LENGTH = 64;
// What `.` in the key group does not match: the line terminators.
const PACKED_LOCATION_LINE_TERMINATOR_SQL_PATTERN = `[\n\r  ]`;

/** The pack key of a stored address in SQL: NULL unless the address is packed. */
export const packedLocationPackKeySql = (
  location: SQLWrapper,
): SQL<string | null> => {
  const prefix = PACKED_LOCATION_PREFIX.length;
  // 1-based distance of the last `@` and `#` from the end; 0 when absent.
  const lastAt = sql`strpos(reverse(${location}), '@')`;
  const lastHash = sql`strpos(reverse(${location}), '#')`;
  const suffix = sql`right(${location}, ${lastAt} - 1)`;
  // `parseSafeInteger`'s bound; the outer CASE has proven both are digits,
  // so the casts cannot fail.
  const safe = (digits: SQL) =>
    sql`${digits}::numeric <= ${Number.MAX_SAFE_INTEGER}::numeric`;
  return sql<string | null>`CASE
    WHEN starts_with(${location}, ${PACKED_LOCATION_PREFIX}::text)
      AND ${lastAt} > 0
      AND length(${location}) - ${lastAt} > ${prefix}::int
      AND ${suffix} ~ ${PACKED_LOCATION_SUFFIX_SQL_PATTERN}::text
      AND ${lastHash} - 1 = ${PACKED_LOCATION_DIGEST_LENGTH}::int
      AND ${location} !~ ${PACKED_LOCATION_LINE_TERMINATOR_SQL_PATTERN}::text
    THEN CASE
      WHEN ${safe(sql`split_part(${suffix}, '+', 1)`)}
        AND ${safe(sql`split_part(split_part(${suffix}, '#', 1), '+', 2)`)}
      THEN substr(${location}, ${prefix + 1}::int, length(${location}) - ${lastAt} - ${prefix}::int)
    END
  END`;
};

export const formatCorpusLocation = (location: CorpusLocation): string => {
  switch (location.type) {
    case "object":
      return location.key;
    case "packed":
      return `${PACKED_LOCATION_PREFIX}${location.packKey}@${location.offset}+${location.length}#${location.sha256}`;
    default: {
      location satisfies never;
      return panic(`Unhandled corpus location: ${String(location)}`);
    }
  }
};
