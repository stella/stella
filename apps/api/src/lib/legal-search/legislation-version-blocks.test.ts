import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { type SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { createTestState } from "@stll/test-state";

import { envBase } from "@/api/env-base";
import { toSafeId } from "@/api/lib/branded-types";
import { CORPUS_STORAGE_MODES } from "@/api/lib/corpus-storage-mode";
import {
  readLegislationOriginal,
  readVersionAst,
  readVersionBlocks,
  versionAstColumns,
  versionTextColumns,
} from "@/api/lib/legal-search/legislation-version-blocks";
import {
  RAW_SOURCE_FAMILY,
  rawSourcePayloadKey,
} from "@/api/lib/legal-search/raw-source-storage";
import type { LegislationReadDb } from "@/api/lib/legislation-public-read-db";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

/**
 * A version whose AST lives in its own row is read without the database
 * handle, so the handle here refuses every use.
 */
const unusedDb = asTestRaw<LegislationReadDb>(async () =>
  panic("a row-held AST needs no database read"),
);

const versionRead = (documentAst: unknown) => ({
  row: {
    id: toSafeId<"legislationDocument">("0198e331-e578-7000-8000-0000000003a1"),
    astS3Key: null,
    documentAst,
  },
  legislationDb: unusedDb,
  step: "test.versionAst",
  surface: "pages" as const,
});

const paragraph = (id: string, anchorId: string, text: string) => ({
  id,
  anchorId,
  type: "paragraph",
  inlines: [{ type: "text", text }],
});

const state = createTestState({ file: import.meta.path, config: envBase });
const selected = (column: SQL) =>
  new PgDialect().sqlToQuery(sql`select ${column}`).sql;

// The projection and the reader decide the payload's source from the same
// mode; a projection fixed at import would withhold the column a reader of
// the current mode needs.
test.each(CORPUS_STORAGE_MODES)(
  "the version projections follow the configured corpus mode: %s",
  (mode) => {
    state.setConfig("CORPUS_STORAGE_MODE", mode);
    const objectServed = mode !== "off";
    expect(selected(versionAstColumns().documentAst).includes("CASE")).toBe(
      objectServed,
    );
    expect(selected(versionTextColumns().fulltext).includes("CASE")).toBe(
      objectServed,
    );
  },
);

describe("stored legislation version ASTs", () => {
  test("a stored AST no reader can read is answered as unreadable, never as empty", async () => {
    const unreadable = {
      version: 1,
      blocks: [{ id: "p", anchorId: "p", type: "paragraph" }],
    };

    expect((await readVersionAst(versionRead(unreadable))).isErr()).toBe(true);
    expect(await readVersionBlocks(versionRead(unreadable))).toEqual({
      type: "unreadable",
    });
  });

  test.each([null, { version: 1, blocks: [] }])(
    "a version held without blocks says so (%p)",
    async (documentAst) => {
      expect(await readVersionBlocks(versionRead(documentAst))).toEqual({
        type: "no-blocks",
      });
    },
  );

  test("a stored AST repeating an anchor is served with the repeat re-keyed", async () => {
    const structure = await readVersionBlocks(
      versionRead({
        version: 1,
        blocks: [
          paragraph("p1", "par_1", "§ 1"),
          paragraph("p2", "par_1", "§ 1 continued"),
        ],
      }),
    );

    expect(
      structure.type === "blocks" &&
        structure.blocks.map(({ anchorId, plainText }) => [
          anchorId,
          plainText,
        ]),
    ).toEqual([
      ["par_1", "§ 1"],
      ["par_1-2", "§ 1 continued"],
    ]);
  });
});

test("an original with invalid UTF-8 cannot establish publisher wording", async () => {
  const sourceId = toSafeId<"legislationSource">(
    "0198e331-e578-7000-8000-0000000003a1",
  );
  const data = new Uint8Array([0xc3, 0x28]);
  const key = rawSourcePayloadKey({
    owner: { family: RAW_SOURCE_FAMILY.LEGISLATION, sourceId },
    data,
  });
  expect(
    await readLegislationOriginal({
      sourceId,
      key,
      read: async () => await Promise.resolve(Result.ok(data)),
    }),
  ).toEqual({ type: "unproven" });
});
