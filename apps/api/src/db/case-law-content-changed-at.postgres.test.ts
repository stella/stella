import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { eq, sql, TransactionRollbackError } from "drizzle-orm";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  CASE_LAW_CONTENT_CHANGE_FUNCTION,
  CASE_LAW_CONTENT_CHANGE_TRIGGER,
  CASE_LAW_CONTENT_COLUMNS,
  CASE_LAW_FULLTEXT_BYTES_TRIGGER,
  CASE_LAW_STRUCTURE_CHANGE_FUNCTION,
  CASE_LAW_STRUCTURE_CHANGE_TRIGGER,
  type CaseLawContentColumn,
  caseLawContentColumnSql,
  CONTENT_COMPARISON,
  type ContentComparison,
} from "@/api/db/case-law-content-changed-at";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawDecisions,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { fulltextBytesOf } from "@/api/lib/legal-search/corpus-payload-frames";
import {
  corpusMirrorColumns,
  TRIMMED_CORPUS_PAYLOAD_COLUMNS,
} from "@/api/lib/legal-search/corpus-storage";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

type Transaction = Parameters<Parameters<GatedTestDb["transaction"]>[0]>[0];

/** Runs `work` and rolls it back, so no fixture outlives its test. */
const rolledBack = async (
  db: GatedTestDb,
  work: (tx: Transaction) => Promise<void>,
): Promise<void> => {
  const outcome = await Result.tryPromise({
    try: async () =>
      await db.transaction(async (tx) => {
        await work(tx);
        tx.rollback();
      }),
    catch: (error) => error,
  });
  expect(
    outcome.isErr() && outcome.error instanceof TransactionRollbackError,
  ).toBe(true);
};

const insertSource = async (tx: Transaction) => {
  const sourceId = createSafeId<"caseLawSource">();
  await tx.execute(sql`INSERT INTO case_law_sources (id, adapter_key, name)
    VALUES (${sourceId}, ${`content-change-${sourceId}`}, 'content change fixture')`);
  return sourceId;
};

const insertDecision = async (
  tx: Transaction,
  sourceId: SafeId<"caseLawSource">,
  createdAt: SQL = sql`DEFAULT`,
) => {
  const id = createSafeId<"caseLawDecision">();
  await tx.execute(sql`INSERT INTO case_law_decisions
    (id, source_id, case_number, court, country, language, fulltext, metadata,
      created_at)
    VALUES (${id}, ${sourceId}, ${`content-${id}`}, 'fixture court', 'POL',
      'pl', 'abc', '{"title": "first", "keywords": ["a"]}'::jsonb,
      ${createdAt})`);
  return id;
};

/**
 * Every content column as the trigger compares it, read back so the test
 * compares the row in JavaScript rather than by the trigger's own SQL.
 */
const isContentColumn = (column: string): column is CaseLawContentColumn =>
  Object.hasOwn(CASE_LAW_CONTENT_COLUMNS, column);

const contentColumns: CaseLawContentColumn[] = Object.keys(
  CASE_LAW_CONTENT_COLUMNS,
).filter((column) => isContentColumn(column));

// Sections and AST are read by value: the stamp compares them so, and a
// consumer's stored size would hide an edit of the same size.
const contentProjection = sql.raw(
  contentColumns
    .map((column) =>
      CASE_LAW_CONTENT_COLUMNS[column] === CONTENT_COMPARISON.storedSize
        ? `${column}::text AS ${column}`
        : `(${caseLawContentColumnSql(column, "case_law_decisions")})::text AS ${column}`,
    )
    .join(", "),
);

type Snapshot = {
  stamp: string | null;
  createdAt: string;
  transactionStart: string;
  /** Whether the full text is in the row, which a first hash's rule reads. */
  inlineText: boolean;
  content: Record<string, string | null>;
};

const snapshotOf = async (tx: Transaction, id: string): Promise<Snapshot> => {
  const rows = await tx.execute<Record<string, string | null>>(sql`
    SELECT content_changed_at::text AS stamp,
      created_at::text AS created,
      now()::text AS transaction_start,
      (fulltext IS NOT NULL)::text AS inline_text,
      ${contentProjection}
    FROM case_law_decisions WHERE id = ${id}`);
  const row = rows.at(0);
  if (row === undefined) {
    throw new Error("decision fixture disappeared");
  }
  const {
    stamp,
    created,
    transaction_start: start,
    inline_text: inlineText,
    ...content
  } = row;
  if (
    created === undefined ||
    created === null ||
    start === undefined ||
    start === null
  ) {
    throw new Error("decision fixture lacks its creation time");
  }
  return {
    stamp: stamp ?? null,
    createdAt: created,
    transactionStart: start,
    inlineText: inlineText === "true",
    content,
  };
};

const update = async (tx: Transaction, id: string, assignment: SQL) => {
  await tx.execute(
    sql`UPDATE case_law_decisions SET ${assignment} WHERE id = ${id}`,
  );
};

type ColumnWrites = {
  /**
   * Leaves the fixture where the change is allowed without touching this
   * column: a redacted row holds no payload, and a content hash changes only
   * once it has one. A write of its own, checked like any other.
   */
  prepare?: SQL;
  /** Writes a value that differs from the fixture's. */
  changed: (otherSourceId: SafeId<"caseLawSource">) => SQL;
};

/** A redacted row carries no payload and no hash (the table's CHECK). */
const unlessRedacted = (assignment: SQL, column: string): SQL =>
  sql`CASE WHEN redacted_at IS NULL THEN ${assignment} ELSE ${sql.identifier(column)} END`;

/**
 * One change per content column. Typed by the owner list, so a column added
 * to it does not compile here until it has a change the trigger must see.
 */
const CONTENT_WRITES = {
  source_id: { changed: (otherSourceId) => sql`source_id = ${otherSourceId}` },
  redacted_at: {
    prepare: sql`fulltext = NULL, sections = NULL, document_ast = NULL,
      content_hash = NULL, corpus_mirror_status = 'pending'`,
    changed: () => sql`redacted_at = clock_timestamp()`,
  },
  country: { changed: () => sql`country = 'CZE'` },
  case_number: { changed: () => sql`case_number = case_number || '-2'` },
  court: { changed: () => sql`court = court || ' II'` },
  decision_type: { changed: () => sql`decision_type = 'judgment'` },
  ecli: { changed: () => sql`ecli = 'ECLI:PL:FX:2026:1'` },
  metadata: {
    changed: () => sql`metadata = metadata || '{"title": "second"}'::jsonb`,
  },
  decision_date: {
    changed: () =>
      sql`decision_date = coalesce(decision_date, DATE '2020-01-01') + 1`,
  },
  source_document_id: {
    changed: () =>
      sql`source_document_id = coalesce(source_document_id, 'doc') || '-2'`,
  },
  language: {
    changed: () =>
      sql`language = CASE language WHEN 'pl' THEN 'cs' ELSE 'pl' END`,
  },
  // The size follows the text: a longer text is a larger size.
  fulltext_bytes: { changed: () => sql`fulltext = fulltext || 'd'` },
  // After the first write, each one flips a letter: a new value of the same
  // size, which the stamp must see whatever the content hash says.
  sections: {
    changed: () =>
      sql`sections = ${unlessRedacted(
        sql`jsonb_build_array(jsonb_build_object('title',
          CASE sections -> 0 ->> 'title' WHEN 'a' THEN 'b' ELSE 'a' END))`,
        "sections",
      )}`,
  },
  document_ast: {
    changed: () =>
      sql`document_ast = ${unlessRedacted(
        sql`jsonb_build_object('type', 'doc', 'content', '[]'::jsonb, 'mark',
          CASE document_ast ->> 'mark' WHEN 'a' THEN 'b' ELSE 'a' END)`,
        "document_ast",
      )}`,
  },
  // A hash changes only once the row has one: the first hash over inline
  // text records that text's new place, not a change.
  content_hash: {
    prepare: sql`corpus_mirror_status = ${unlessRedacted(sql`'settled'`, "corpus_mirror_status")},
      content_hash = ${unlessRedacted(sql`coalesce(content_hash, repeat('a', 64))`, "content_hash")}`,
    changed: () =>
      sql`corpus_mirror_status = ${unlessRedacted(sql`'settled'`, "corpus_mirror_status")},
        content_hash = ${unlessRedacted(
          sql`md5(clock_timestamp()::text) || md5(random()::text)`,
          "content_hash",
        )}`,
  },
} as const satisfies Record<CaseLawContentColumn, ColumnWrites>;

/** Writes that leave every content column's value as it was. */
const UNCHANGED_WRITES = [
  sql`document_url = 'https://example.org/unchanged'`,
  sql`source_url = 'https://example.org/source'`,
  sql`citation_count = citation_count + 1`,
  sql`updated_at = clock_timestamp()`,
  sql`extraction_warnings = '[{"code": "fixture"}]'::jsonb`,
  // A rewrite of the same text, and a new text of the same stored size.
  sql`fulltext = fulltext`,
  sql`fulltext = repeat('x', octet_length(fulltext))`,
  // Equal JSON written as a new value, with its keys in another order.
  sql`metadata = '{"keywords": ["a"], "title": "first"}'::jsonb`,
  // Equal sections and AST, as stored and sent again as new values.
  sql`sections = sections, document_ast = document_ast`,
  sql`sections = sections::text::jsonb, document_ast = document_ast::text::jsonb`,
  // The stamp is the trigger's: a writer's value is discarded.
  sql`content_changed_at = TIMESTAMPTZ '2001-01-01 00:00:00+00'`,
] as const;

type WriteStep =
  | { type: "content"; column: CaseLawContentColumn }
  | { type: "other"; index: number };

/**
 * A step's writes, in order: a content column's change (after its prepare,
 * itself a write the property checks), or a write that keeps every column.
 */
const assignmentsOf = (
  step: WriteStep,
  otherSourceId: SafeId<"caseLawSource">,
): SQL[] => {
  if (step.type === "other") {
    return [
      UNCHANGED_WRITES[step.index] ?? sql`citation_count = citation_count`,
    ];
  }
  const write: ColumnWrites = CONTENT_WRITES[step.column];
  return write.prepare === undefined
    ? [write.changed(otherSourceId)]
    : [write.prepare, write.changed(otherSourceId)];
};

/**
 * Whether any content column's value differs, compared in JavaScript. A
 * first content hash on a row whose full text was inline is not a change:
 * it records that same text's new place in object storage.
 */
const contentDiffers = (left: Snapshot, right: Snapshot): boolean =>
  contentColumns.some(
    (column) =>
      left.content[column] !== right.content[column] &&
      !(
        CASE_LAW_CONTENT_COLUMNS[column] === CONTENT_COMPARISON.contentHash &&
        left.content[column] === null &&
        left.inlineText
      ),
  );

/** Multi-byte, so a size counted in characters would differ. */
const PROVEN_TEXT = "první text";

/**
 * A decision whose stored parse is of its current input: the proof the
 * parsed-source invalidation clears when a parse input changes. Its full text
 * is {@link PROVEN_TEXT}.
 */
const insertProvenDecision = async (
  tx: Transaction,
  sourceId: SafeId<"caseLawSource">,
) => {
  const id = createSafeId<"caseLawDecision">();
  await tx.execute(sql`INSERT INTO case_law_decisions
    (id, source_id, case_number, court, country, language, fulltext, sections,
      document_ast, metadata, source_hash, source_hash_version,
      source_raw_s3_key, parsed_source_hash, parsed_source_hash_version,
      parsed_source_raw_s3_key)
    VALUES (${id}, ${sourceId}, ${`move-${id}`}, 'fixture court', 'POL', 'pl',
      ${PROVEN_TEXT}, '[{"title": "first"}]'::jsonb,
      '{"type": "doc", "content": []}'::jsonb, '{"title": "first"}'::jsonb,
      ${"a".repeat(64)}, 1, ${`raw/${id}`}, ${"a".repeat(64)}, 1,
      ${`raw/${id}`})`);
  return id;
};

/** The stamp, whether the parse proof still stands, the hash and the size. */
const moveSnapshotOf = async (tx: Transaction, id: string) => {
  const rows = await tx.execute<{
    stamp: string | null;
    proven: boolean;
    content_hash: string | null;
    fulltext_bytes: number | null;
  }>(sql`
    SELECT content_changed_at::text AS stamp,
      parsed_source_hash IS NOT NULL AS proven,
      content_hash,
      fulltext_bytes
    FROM case_law_decisions WHERE id = ${id}`);
  const row = rows.at(0);
  if (row === undefined) {
    throw new Error("decision fixture disappeared");
  }
  return row;
};

/** Restore the parse proof, as the pipeline does after a content change. */
const reprove = async (tx: Transaction, id: string) => {
  await update(
    tx,
    id,
    sql`parsed_source_hash = source_hash,
      parsed_source_hash_version = source_hash_version,
      parsed_source_raw_s3_key = source_raw_s3_key`,
  );
};

/** A content hash and the object keys a write under it records. */
const writtenUnder = (contentHash: string, pass: number) => ({
  textKey: `corpus/${contentHash}/${String(pass)}/text`,
  sectionsKey: `corpus/${contentHash}/${String(pass)}/sections`,
  astKey: `corpus/${contentHash}/${String(pass)}/ast`,
  contentHash,
});

/**
 * Writes the storage owners themselves issue: the trimmed payload columns and
 * the mirror columns, from their own constants, so a payload or pointer column
 * added there reaches this test without editing it. Each settle declares the
 * size of the full text it stores, as the owners do.
 */
const STORAGE_MOVES = {
  /** The settle that trims: object storage holds the payload. */
  settleAndTrim: (
    contentHash: string,
    pass: number,
    fulltextBytes: number | null,
  ) => ({
    ...TRIMMED_CORPUS_PAYLOAD_COLUMNS,
    ...corpusMirrorColumns({
      status: CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
      written: writtenUnder(contentHash, pass),
      fulltextBytes,
    }),
  }),
  /** The settle that keeps the columns as a read fallback. */
  settleAndRetain: (
    contentHash: string,
    pass: number,
    fulltextBytes: number | null,
  ) =>
    corpusMirrorColumns({
      status: CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
      written: writtenUnder(contentHash, pass),
      fulltextBytes,
    }),
} as const;

type StorageMove = keyof typeof STORAGE_MOVES;

const isStorageMove = (move: string): move is StorageMove =>
  Object.hasOwn(STORAGE_MOVES, move);

const storageMoves: StorageMove[] = Object.keys(STORAGE_MOVES).filter((move) =>
  isStorageMove(move),
);

/**
 * One write to a decision's payload or its storage: a move the storage owners
 * make, the trim alone, a settle under another content hash, the mirror reset
 * to pending, a new payload, or new sections alone.
 */
type PayloadStep =
  | { type: "move"; move: StorageMove }
  | { type: "trim" }
  | { type: "new-hash" }
  | { type: "pending" }
  | { type: "new-payload" }
  | { type: "new-sections" }
  | { type: "rewrite-structure" };

/**
 * What the test knows of the row: its content hash, whether its full text
 * column holds a value, whether its sections or AST columns do, and the full
 * text's size wherever it is stored (null: no full text anywhere).
 */
type PayloadModel = {
  contentHash: string | null;
  text: boolean;
  structure: boolean;
  bytes: number | null;
};

const INITIAL_PAYLOAD_MODEL: PayloadModel = {
  contentHash: null,
  text: true,
  structure: true,
  bytes: fulltextBytesOf(PROVEN_TEXT),
};

/**
 * A step's write, whether it moves the stamp and whether it clears the parse
 * proof: the model the triggers must agree with.
 *
 * - A settle, trim or repack moves the full text without changing it: its
 *   size stays, so the stamp stays. Under an equal content hash the proof
 *   stays too.
 * - A first hash may record a new document, so it always clears the proof.
 *   It moves the stamp when the row held no full text: the document arrived
 *   straight into object storage.
 * - A changed or cleared hash, or a new payload, is new content: both move.
 * - A trim without a content hash loses the payload: both move.
 * - New sections move both, whatever their size and whatever the content
 *   hash (here they keep it). Sections or AST cleared by a move under the
 *   same hash, or by the settle recording a first hash, do not move the
 *   stamp, and an equal value written again moves neither.
 *
 * `pass` is unique per step, so each new hash, key and payload differs from
 * every earlier one.
 */
const planPayloadStep = (
  step: PayloadStep,
  model: PayloadModel,
  pass: number,
): {
  write: (tx: Transaction, id: SafeId<"caseLawDecision">) => Promise<void>;
  stamps: boolean;
  clearsProof: boolean;
  next: PayloadModel;
} => {
  const set =
    (columns: Partial<typeof caseLawDecisions.$inferInsert>) =>
    async (tx: Transaction, id: SafeId<"caseLawDecision">) => {
      await tx
        .update(caseLawDecisions)
        .set(columns)
        .where(eq(caseLawDecisions.id, id));
    };
  const freshHash = String(pass).padStart(64, "c");
  switch (step.type) {
    case "move": {
      // The owners settle under the hash the row has, or its first one.
      const contentHash = model.contentHash ?? freshHash;
      const trims = step.move === "settleAndTrim";
      const first = model.contentHash === null;
      return {
        write: set(STORAGE_MOVES[step.move](contentHash, pass, model.bytes)),
        stamps: first && !model.text,
        clearsProof: first,
        next: trims
          ? { ...model, contentHash, text: false, structure: false }
          : { ...model, contentHash },
      };
    }
    case "trim": {
      // Without a content hash, nothing else holds the payload: it is lost.
      const pending = model.contentHash === null;
      return {
        write: set(TRIMMED_CORPUS_PAYLOAD_COLUMNS),
        stamps: pending && (model.text || model.structure),
        clearsProof: pending && (model.text || model.structure),
        next: {
          ...model,
          text: false,
          structure: false,
          bytes: pending ? null : model.bytes,
        },
      };
    }
    case "new-hash":
      // New content of the same size: only the hash tells it apart.
      return {
        write: set(STORAGE_MOVES.settleAndRetain(freshHash, pass, model.bytes)),
        stamps: model.contentHash !== null || !model.text,
        clearsProof: true,
        next: { ...model, contentHash: freshHash },
      };
    case "pending": {
      const settled = model.contentHash !== null;
      return {
        write: set(
          corpusMirrorColumns({
            status: CASE_LAW_CORPUS_MIRROR_STATUS.PENDING,
          }),
        ),
        stamps: settled,
        clearsProof: settled,
        // Without a hash, only the column can hold the text.
        next: {
          ...model,
          contentHash: null,
          bytes: model.text ? model.bytes : null,
        },
      };
    }
    case "new-sections":
      return {
        write: async (tx, id) => {
          await update(
            tx,
            id,
            // Every pass writes the same size and a value the pass before
            // did not, so a size check alone would miss it.
            sql`sections = ${JSON.stringify([{ title: String.fromCodePoint(97 + (pass % 26)).repeat(20) }])}::text::jsonb`,
          );
        },
        stamps: true,
        clearsProof: true,
        next: { ...model, structure: true },
      };
    case "rewrite-structure":
      return {
        write: async (tx, id) => {
          // Equal values sent as new ones, as a refresh sends them.
          await update(
            tx,
            id,
            sql`sections = sections::text::jsonb,
              document_ast = document_ast::text::jsonb`,
          );
        },
        stamps: false,
        clearsProof: false,
        next: model,
      };
    case "new-payload": {
      // Two bytes per character, and a length no earlier text had.
      const text = "ř".repeat(10 + pass);
      return {
        write: async (tx, id) => {
          await update(
            tx,
            id,
            sql`fulltext = ${text},
              sections = ${JSON.stringify([{ title: "p".repeat(60 + pass) }])}::text::jsonb,
              document_ast = ${JSON.stringify({ type: "doc", content: [], pass })}::text::jsonb`,
          );
        },
        stamps: true,
        clearsProof: true,
        next: {
          ...model,
          text: true,
          structure: true,
          bytes: fulltextBytesOf(text),
        },
      };
    }
    default: {
      step satisfies never;
      throw new Error("unhandled payload step");
    }
  }
};

const payloadStep: fc.Arbitrary<PayloadStep> = fc.oneof(
  fc
    .constantFrom(...storageMoves)
    .map((move) => ({ type: "move" as const, move })),
  fc.constant({ type: "trim" as const }),
  fc.constant({ type: "new-hash" as const }),
  fc.constant({ type: "pending" as const }),
  fc.constant({ type: "new-payload" as const }),
  fc.constant({ type: "new-sections" as const }),
  fc.constant({ type: "rewrite-structure" as const }),
);

if (!databaseUrl || !runPostgresTests) {
  describe.skip("case-law content change stamp (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(true).toBe(true);
    });
  });
} else {
  describe("case-law content change stamp (postgres)", () => {
    test("an insert stamps its creation time", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        await rolledBack(db, async (tx) => {
          const id = await insertDecision(tx, await insertSource(tx));
          const row = await snapshotOf(tx, id);
          expect(row.stamp).toBe(row.createdAt);
        });
      });
    });

    // A reader that waits out the transactions older than an instant must
    // still see a row whose writer backdated it.
    test("an insert with a chosen creation time stamps the clock", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        await rolledBack(db, async (tx) => {
          const id = await insertDecision(
            tx,
            await insertSource(tx),
            sql`TIMESTAMPTZ '2001-01-01 00:00:00+00'`,
          );
          const row = await snapshotOf(tx, id);
          expect(row.createdAt).not.toBe(row.stamp);
          expect(row.stamp).not.toBeNull();
          expect(Date.parse(row.stamp ?? "")).toBeGreaterThanOrEqual(
            Date.parse(row.transactionStart),
          );
        });
      });
    });

    for (const column of contentColumns) {
      test(`a raw write that changes ${column} moves the stamp`, async () => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const { db } = openClient();
          await rolledBack(db, async (tx) => {
            const sourceId = await insertSource(tx);
            const otherSourceId = await insertSource(tx);
            const id = await insertDecision(tx, sourceId);
            const write: ColumnWrites = CONTENT_WRITES[column];
            if (write.prepare !== undefined) {
              await update(tx, id, write.prepare);
            }
            const before = await snapshotOf(tx, id);
            await update(tx, id, write.changed(otherSourceId));
            const after = await snapshotOf(tx, id);
            // The fixture reaches the column: its value did change.
            expect(after.content[column]).not.toBe(before.content[column]);
            expect(after.stamp).not.toBeNull();
            expect(after.stamp).not.toBe(before.stamp);
          });
        });
      });

      test(`a raw write of ${column}'s own value keeps the stamp`, async () => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const { db } = openClient();
          await rolledBack(db, async (tx) => {
            const id = await insertDecision(tx, await insertSource(tx));
            const before = await snapshotOf(tx, id);
            await update(
              tx,
              id,
              sql`${sql.identifier(column)} = ${sql.identifier(column)}`,
            );
            expect((await snapshotOf(tx, id)).stamp).toBe(before.stamp);
          });
        });
      });
    }

    test("a write that changes no content column keeps the stamp", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        await rolledBack(db, async (tx) => {
          const id = await insertDecision(tx, await insertSource(tx));
          const before = await snapshotOf(tx, id);
          for (const write of UNCHANGED_WRITES) {
            // db-await-in-loop: each write is the step whose result is checked.
            await update(tx, id, write);
            const after = await snapshotOf(tx, id);
            expect(after.content).toEqual(before.content);
            expect(after.stamp).toBe(before.stamp);
          }
        });
      });
    });

    // A compressed value is stored smaller than it is sent, so its stored
    // size tells neither an equal rewrite nor an edit of the same length.
    test("large sections under a settled hash stamp on an edit of the same length, not on an equal rewrite", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        await rolledBack(db, async (tx) => {
          const id = await insertDecision(tx, await insertSource(tx));
          await update(
            tx,
            id,
            sql`sections = jsonb_build_array(jsonb_build_object('title', repeat('a', 100000))),
              corpus_mirror_status = 'settled', content_hash = ${"c".repeat(64)}`,
          );
          const stored = await tx.execute<{ compressed: boolean }>(sql`
            SELECT pg_column_size(sections) < octet_length(sections::text) AS compressed
            FROM case_law_decisions WHERE id = ${id}`);
          expect(stored.at(0)?.compressed).toBe(true);
          const before = await snapshotOf(tx, id);
          await update(
            tx,
            id,
            sql`sections = sections::text::jsonb, document_ast = document_ast::text::jsonb`,
          );
          expect((await snapshotOf(tx, id)).stamp).toBe(before.stamp);
          await update(
            tx,
            id,
            sql`sections = jsonb_build_array(jsonb_build_object('title', repeat('b', 100000)))`,
          );
          const after = await snapshotOf(tx, id);
          expect(after.content["content_hash"]).toBe(
            before.content["content_hash"],
          );
          expect(after.stamp).not.toBe(before.stamp);
        });
      });
    });

    // The structure stamp fires only for a write that sets sections or AST.
    // That is sound only while no earlier before-row trigger rewrites either
    // column, which a statement would then not name.
    test("the structure stamp fires on updates naming sections or AST, which no other trigger writes", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const declared = await db.execute<{
          columns: string;
          type: number;
        }>(sql`
          SELECT (
              SELECT string_agg(attname, ',' ORDER BY attname)
              FROM pg_attribute
              WHERE attrelid = t.tgrelid AND attnum = ANY (t.tgattr)
            ) AS columns,
            tgtype::int AS type
          FROM pg_trigger t
          WHERE tgrelid = 'public.case_law_decisions'::regclass
            AND tgname = ${CASE_LAW_STRUCTURE_CHANGE_TRIGGER}`);
        // tgtype 19: row-level (1), before (2), on update (16).
        expect(declared).toEqual([
          {
            columns: contentColumns
              .filter(
                (column) =>
                  CASE_LAW_CONTENT_COLUMNS[column] ===
                  CONTENT_COMPARISON.storedSize,
              )
              .toSorted()
              .join(","),
            type: 19,
          },
        ]);
        // Fail closed: every before-row trigger function that so much as
        // names either column is one reviewed to read them and never write
        // them. A new one fails here until it is reviewed and listed.
        const readers = await db.execute<{ name: string }>(sql`
          SELECT DISTINCT p.proname::text AS name
          FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
          WHERE t.tgrelid = 'public.case_law_decisions'::regclass
            AND NOT t.tgisinternal
            AND (t.tgtype & 1) = 1
            AND (t.tgtype & 2) = 2
            AND p.prosrc ~ '(sections|document_ast)'
          ORDER BY 1`);
        expect(readers.map(({ name }) => name)).toEqual([
          // Refuses to restore a redacted payload; returns NEW as it came.
          "fence_legacy_case_law_redaction",
          // Refuses payload or address writes on erased rows; returns NEW as it came.
          "guard_erased_case_law_decision",
          // Clears the parse proof only.
          "invalidate_case_law_parsed_source",
          CASE_LAW_STRUCTURE_CHANGE_FUNCTION,
        ]);
        const writers = await db.execute<{ name: string }>(sql`
          SELECT t.tgname AS name
          FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
          WHERE t.tgrelid = 'public.case_law_decisions'::regclass
            AND NOT t.tgisinternal
            AND (p.prosrc ~* 'NEW\\."?(sections|document_ast)"?\\s*:?=[^=]'
              OR p.prosrc ~* 'NEW\\s*:=')`);
        expect(writers).toEqual([]);
      });
    });

    // A column list fires only for the columns a statement names, so it
    // would miss a content column an earlier trigger rewrites. The stamp
    // fires on every write and compares the row the earlier triggers leave.
    test("the stamp fires on every insert and update, not on a column list", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const rows = await db.execute<{ columns: string; type: number }>(sql`
          SELECT tgattr::text AS columns, tgtype::int AS type FROM pg_trigger
          WHERE tgrelid = 'public.case_law_decisions'::regclass
            AND tgname = ${CASE_LAW_CONTENT_CHANGE_TRIGGER}`);
        // tgtype 23: row-level (1), before (2), on insert (4) and update (16).
        expect(rows).toEqual([{ columns: "", type: 23 }]);
      });
    });

    test("the stamp moves exactly when a content column's value changed", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const writeStep = fc.oneof(
          fc.constantFrom(...contentColumns).map((column) => ({
            type: "content" as const,
            column,
          })),
          fc
            .integer({ min: 0, max: UNCHANGED_WRITES.length - 1 })
            .map((index) => ({ type: "other" as const, index })),
        );
        await assertProperty(
          "the stamp moves exactly when a content column's value changed",
          fc.asyncProperty(
            fc.array(writeStep, { minLength: 1, maxLength: 8 }),
            async (writes) => {
              await rolledBack(db, async (tx) => {
                const otherSourceId = await insertSource(tx);
                const id = await insertDecision(tx, await insertSource(tx));
                let previous = await snapshotOf(tx, id);
                for (const assignment of writes.flatMap((step) =>
                  assignmentsOf(step, otherSourceId),
                )) {
                  // db-await-in-loop: each write is the step whose result the property checks.
                  await update(tx, id, assignment);
                  const next = await snapshotOf(tx, id);
                  expect(next.stamp !== previous.stamp).toBe(
                    contentDiffers(previous, next),
                  );
                  previous = next;
                }
              });
            },
          ),
          { numRuns: 30 },
        );
      });
    });

    // Each named case drives the row through the given steps; only the last
    // step is checked against its expectation.
    const NAMED_PAYLOAD_CASES = [
      ...storageMoves.map((move) => ({
        name: `the ${move} storage move (a repack) of a settled row keeps the stamp, the size and the parse proof`,
        steps: [
          { type: "move", move: "settleAndRetain" },
          { type: "move", move },
        ] satisfies PayloadStep[],
      })),
      {
        name: "a trim of a settled row keeps the stamp and the parse proof",
        steps: [
          { type: "move", move: "settleAndRetain" },
          { type: "trim" },
        ] satisfies PayloadStep[],
      },
      {
        name: "the settle that trims a new decision keeps the stamp and the size, and clears the parse proof",
        steps: [
          { type: "move", move: "settleAndTrim" },
        ] satisfies PayloadStep[],
      },
      {
        name: "a different content hash moves the stamp and clears the parse proof",
        steps: [
          { type: "move", move: "settleAndTrim" },
          { type: "new-hash" },
        ] satisfies PayloadStep[],
      },
      {
        name: "a new payload without a content hash moves the stamp and clears the parse proof",
        steps: [{ type: "new-payload" }] satisfies PayloadStep[],
      },
      {
        name: "a new payload under a settled hash moves the stamp and clears the parse proof",
        steps: [
          { type: "move", move: "settleAndRetain" },
          { type: "new-payload" },
        ] satisfies PayloadStep[],
      },
      {
        name: "a trim without a content hash moves the stamp and clears the parse proof",
        steps: [{ type: "trim" }] satisfies PayloadStep[],
      },
      {
        name: "a first content hash on a row without full text moves the stamp and clears the parse proof",
        steps: [
          { type: "trim" },
          { type: "move", move: "settleAndTrim" },
        ] satisfies PayloadStep[],
      },
      {
        name: "a cleared content hash moves the stamp and clears the parse proof",
        steps: [
          { type: "move", move: "settleAndTrim" },
          { type: "pending" },
        ] satisfies PayloadStep[],
      },
      {
        name: "new sections under a settled hash move the stamp and clear the parse proof",
        steps: [
          { type: "move", move: "settleAndRetain" },
          { type: "new-sections" },
        ] satisfies PayloadStep[],
      },
    ];

    for (const { name, steps } of NAMED_PAYLOAD_CASES) {
      test(name, async () => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const { db } = openClient();
          await rolledBack(db, async (tx) => {
            const id = await insertProvenDecision(tx, await insertSource(tx));
            const checked = steps.at(-1);
            if (checked === undefined) {
              throw new Error("a named case needs a step");
            }
            let model = INITIAL_PAYLOAD_MODEL;
            for (const [pass, step] of steps.slice(0, -1).entries()) {
              const setup = planPayloadStep(step, model, pass + 1);
              // db-await-in-loop: each step builds on the row the last one left.
              await setup.write(tx, id);
              // A first settle clears the proof; the checked step starts proven.
              await reprove(tx, id);
              model = setup.next;
            }
            const plan = planPayloadStep(checked, model, steps.length);
            const before = await moveSnapshotOf(tx, id);
            await plan.write(tx, id);
            const after = await moveSnapshotOf(tx, id);
            expect(before.proven).toBe(true);
            expect(after.content_hash).toBe(plan.next.contentHash);
            expect(after.fulltext_bytes).toBe(plan.next.bytes);
            expect(after.stamp !== before.stamp).toBe(plan.stamps);
            expect(after.proven).toBe(!plan.clearsProof);
          });
        });
      });
    }

    test("a redaction moves the stamp and clears the parse proof", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        await rolledBack(db, async (tx) => {
          const id = await insertProvenDecision(tx, await insertSource(tx));
          await planPayloadStep(
            { type: "move", move: "settleAndTrim" },
            INITIAL_PAYLOAD_MODEL,
            1,
          ).write(tx, id);
          await reprove(tx, id);
          const before = await moveSnapshotOf(tx, id);
          await update(
            tx,
            id,
            sql`redacted_at = clock_timestamp(), content_hash = NULL`,
          );
          const after = await moveSnapshotOf(tx, id);
          expect(before.proven).toBe(true);
          expect(after.stamp).not.toBe(before.stamp);
          expect(after.proven).toBe(false);
        });
      });
    });

    // A move in the same write as another change is judged by that change.
    test("a trim that also changes the court moves the stamp and clears the parse proof", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        await rolledBack(db, async (tx) => {
          const id = await insertProvenDecision(tx, await insertSource(tx));
          await planPayloadStep(
            { type: "move", move: "settleAndRetain" },
            INITIAL_PAYLOAD_MODEL,
            1,
          ).write(tx, id);
          await reprove(tx, id);
          const before = await moveSnapshotOf(tx, id);
          await tx
            .update(caseLawDecisions)
            .set({ ...TRIMMED_CORPUS_PAYLOAD_COLUMNS, court: "another court" })
            .where(eq(caseLawDecisions.id, id));
          const after = await moveSnapshotOf(tx, id);
          expect(before.proven).toBe(true);
          expect(after.content_hash).toBe(before.content_hash);
          expect(after.stamp).not.toBe(before.stamp);
          expect(after.proven).toBe(false);
        });
      });
    });

    // Clearing the text is a move only while the rest of the payload is kept
    // or cleared: new sections in the same write are new content.
    test("a trim that also writes new sections moves the stamp and clears the parse proof", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        await rolledBack(db, async (tx) => {
          const id = await insertProvenDecision(tx, await insertSource(tx));
          await planPayloadStep(
            { type: "move", move: "settleAndRetain" },
            INITIAL_PAYLOAD_MODEL,
            1,
          ).write(tx, id);
          await reprove(tx, id);
          const before = await moveSnapshotOf(tx, id);
          await tx
            .update(caseLawDecisions)
            .set({
              fulltext: null,
              sections: [
                { index: 0, type: "ruling", title: null, text: "replaced" },
              ],
            })
            .where(eq(caseLawDecisions.id, id));
          const after = await moveSnapshotOf(tx, id);
          expect(before.proven).toBe(true);
          expect(after.content_hash).toBe(before.content_hash);
          expect(after.stamp).not.toBe(before.stamp);
          expect(after.proven).toBe(false);
        });
      });
    });

    // A row written before `fulltext_bytes` existed holds NULL there while its
    // text is still inline. Its next writes must not be taken for a change,
    // and a trim must keep the size the inline text had.
    const PRE_COLUMN_WRITES = [
      {
        name: "an unrelated write",
        settle: null,
        write: { documentUrl: "https://example.org/unchanged" },
      },
      {
        name: "a trim of a settled row",
        settle: "settleAndRetain",
        write: TRIMMED_CORPUS_PAYLOAD_COLUMNS,
      },
    ] as const;

    for (const { name, settle, write } of PRE_COLUMN_WRITES) {
      test(`${name} on a row from before the size column keeps the stamp and learns the size`, async () => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const { db } = openClient();
          await rolledBack(db, async (tx) => {
            const id = await insertProvenDecision(tx, await insertSource(tx));
            if (settle !== null) {
              await planPayloadStep(
                { type: "move", move: settle },
                INITIAL_PAYLOAD_MODEL,
                1,
              ).write(tx, id);
            }
            // The row as the migration leaves it: no size recorded.
            await tx.execute(sql`ALTER TABLE case_law_decisions
              DISABLE TRIGGER ${sql.identifier(CASE_LAW_FULLTEXT_BYTES_TRIGGER)}`);
            await update(tx, id, sql`fulltext_bytes = NULL`);
            await tx.execute(sql`ALTER TABLE case_law_decisions
              ENABLE TRIGGER ${sql.identifier(CASE_LAW_FULLTEXT_BYTES_TRIGGER)}`);
            const before = await moveSnapshotOf(tx, id);
            expect(before.fulltext_bytes).toBeNull();
            await tx
              .update(caseLawDecisions)
              .set(write)
              .where(eq(caseLawDecisions.id, id));
            const after = await moveSnapshotOf(tx, id);
            expect(after.stamp).toBe(before.stamp);
            expect(after.fulltext_bytes).toBe(INITIAL_PAYLOAD_MODEL.bytes);
          });
        });
      });
    }

    // The storage owners' own writes, generated from their constants, in any
    // order with real changes: the stamp and the parse proof follow content,
    // never where it is stored.
    test("the stamp and the parse proof follow content, not its storage", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        await assertProperty(
          "the stamp and the parse proof follow content, not its storage",
          fc.asyncProperty(
            fc.array(payloadStep, { minLength: 1, maxLength: 8 }),
            async (steps) => {
              await rolledBack(db, async (tx) => {
                const id = await insertProvenDecision(
                  tx,
                  await insertSource(tx),
                );
                let model = INITIAL_PAYLOAD_MODEL;
                for (const [pass, step] of steps.entries()) {
                  const plan = planPayloadStep(step, model, pass + 1);
                  // db-await-in-loop: each step is the write whose result the property checks.
                  const before = await moveSnapshotOf(tx, id);
                  await plan.write(tx, id);
                  const after = await moveSnapshotOf(tx, id);
                  expect(after.content_hash).toBe(plan.next.contentHash);
                  expect(after.fulltext_bytes).toBe(plan.next.bytes);
                  expect(after.stamp !== before.stamp).toBe(plan.stamps);
                  expect(after.proven).toBe(!plan.clearsProof);
                  if (!after.proven) {
                    await reprove(tx, id);
                  }
                  model = plan.next;
                }
              });
            },
          ),
          { numRuns: 30 },
        );
      });
    });

    // The owner list and the trigger function name the same columns, each
    // compared the way the list says, in both directions.
    test("the trigger compares exactly the owner list's columns", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const sourceOf = async (name: string) => {
          const rows = await db.execute<{ source: string }>(sql`
            SELECT prosrc AS source FROM pg_proc WHERE proname = ${name}`);
          return rows.at(0)?.source ?? "";
        };
        const stamp = await sourceOf(CASE_LAW_CONTENT_CHANGE_FUNCTION);
        const structure = await sourceOf(CASE_LAW_STRUCTURE_CHANGE_FUNCTION);
        const compared = (
          source: string,
          row: "OLD" | "NEW",
          besides: readonly string[],
        ) =>
          new Set(
            [...source.matchAll(new RegExp(String.raw`\b${row}\.(\w+)`, "gu"))]
              .map((match) => match[1] ?? "")
              .filter(
                (column) =>
                  column !== "content_changed_at" && !besides.includes(column),
              ),
          );
        const structureColumns = contentColumns.filter(
          (column) =>
            CASE_LAW_CONTENT_COLUMNS[column] === CONTENT_COMPARISON.storedSize,
        );
        const stampColumns = new Set(
          contentColumns.filter((column) => !structureColumns.includes(column)),
        );
        // `NEW.created_at` is read only to stamp an insert.
        expect(compared(stamp, "NEW", ["created_at"])).toEqual(stampColumns);
        // `OLD.fulltext` is read for the size of a row written before the
        // size column, and to tell a document that arrived with no text.
        expect(compared(stamp, "OLD", ["fulltext"])).toEqual(stampColumns);
        // The structure stamp reads its columns and, for a storage move,
        // the content hash.
        const structureRead = new Set([...structureColumns, "content_hash"]);
        expect(compared(structure, "NEW", [])).toEqual(structureRead);
        expect(compared(structure, "OLD", [])).toEqual(structureRead);
        // Each column is compared the way the owner list says.
        for (const column of contentColumns) {
          const comparison: ContentComparison =
            CASE_LAW_CONTENT_COLUMNS[column];
          switch (comparison) {
            case CONTENT_COMPARISON.value:
            case CONTENT_COMPARISON.contentHash:
              break;
            case CONTENT_COMPARISON.textSize:
              // The old size is read the way a consumer reads it.
              expect(stamp).toContain(caseLawContentColumnSql(column, "OLD"));
              break;
            case CONTENT_COMPARISON.storedSize:
              // By value, never by its stored size.
              expect(structure).not.toContain("pg_column_size");
              break;
            default:
              comparison satisfies never;
          }
        }
      });
    });

    // Row triggers of one timing fire in name order. Every before-row
    // trigger that can write a content column must fire first; after the
    // stamps, the listing-only and parsed-input state triggers write no
    // content column.
    test("the stamp fires after every before-row trigger that writes content", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const rows = await db.execute<{ name: string }>(sql`
          SELECT tgname AS name FROM pg_trigger
          WHERE tgrelid = 'public.case_law_decisions'::regclass
            AND NOT tgisinternal
            AND (tgtype & 1) = 1
            AND (tgtype & 2) = 2
          ORDER BY tgname COLLATE "C"`);
        const names = rows.map(({ name }) => name);
        expect(
          names.slice(names.indexOf(CASE_LAW_CONTENT_CHANGE_TRIGGER)),
        ).toEqual([
          CASE_LAW_CONTENT_CHANGE_TRIGGER,
          // It only ever moves the stamp the one before has settled.
          CASE_LAW_STRUCTURE_CHANGE_TRIGGER,
          "case_law_decisions_zz_listing_only",
          // Reads the listing-only value derived just before it.
          "case_law_decisions_zz_listing_only_published",
          "case_law_decisions_zz_parsed_input_state",
        ]);
      });
    });
  });
}
