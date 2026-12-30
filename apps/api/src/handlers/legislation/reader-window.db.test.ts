import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as v from "valibot";

import type { Block, DocumentAst } from "@stll/legal-ast/document-ast";
import type { EmptyAst } from "@stll/legal-ast/document-types";
import {
  DOCUMENT_WINDOW_KIND,
  documentHeadParts,
  serializedBytes,
} from "@stll/legal-ast/document-window";
import type {
  DocumentHeadWindow,
  DocumentWindow,
} from "@stll/legal-ast/document-window";
import { SERVER_RENDER_DOCUMENT_WINDOW } from "@stll/legal-ast/document-window-budget";

import { legislationDocuments, legislationSources } from "@/api/db/schema";
import { readStatuteBySlugQuerySchema } from "@/api/handlers/legislation/by-slug";
import { readPublicLegislationHandler } from "@/api/handlers/legislation/get";
import { statuteReaderSuccessResponseSchema } from "@/api/handlers/legislation/reader-response";
import { createSafeId } from "@/api/lib/branded-types";
import type {
  LegislationReadDb,
  LegislationReadTransaction,
} from "@/api/lib/legislation-public-read-db";
import { ecfrAuthority } from "@/api/tests/helpers/ecfr-authority";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

// A statute read for a page rendered on a server carries the act's head:
// whatever the act's length, the read stays within the window's budget, and
// an act within the budget reads exactly as a whole read does.

let client: Awaited<ReturnType<typeof createTestPglite>> | undefined;
let legislationDb: LegislationReadDb;

const sourceId = createSafeId<"legislationSource">();
const regulation = createSafeId<"legislationDocument">();
const longAct = createSafeId<"legislationDocument">();
const shortAct = createSafeId<"legislationDocument">();
const plainAct = createSafeId<"legislationDocument">();

const WINDOW_BYTES =
  SERVER_RENDER_DOCUMENT_WINDOW.headBytes +
  SERVER_RENDER_DOCUMENT_WINDOW.outlineBytes;
// Everything a read carries beside the document: the act's metadata.
const ENVELOPE_BYTES = 16 * 1024;

/**
 * An act generated to `bytes` of wording: a heading every tenth block, a
 * table now and then, multi-byte text throughout.
 */
const generatedBlock = (index: number): Block => {
  const text =
    `Ustanovení ${index}: příslušný orgán rozhodne ve lhůtě. `.repeat(
      1 + (index % 7),
    );
  if (index % 10 === 0) {
    return {
      id: `h${index}`,
      anchorId: `par_${index}`,
      type: "heading",
      level: 2,
      inlines: [{ type: "text", text: `§ ${index}` }],
      plainText: `§ ${index}`,
    };
  }
  if (index % 37 === 0) {
    return {
      id: `t${index}`,
      anchorId: `tab_${index}`,
      type: "table",
      rows: [[{ inlines: [{ type: "text", text }], plainText: text }]],
      plainText: text,
    };
  }
  return {
    id: `p${index}`,
    anchorId: `par_${index}-odst_1`,
    type: "paragraph",
    inlines: [{ type: "text", text }],
    plainText: text,
  };
};

const generatedAct = (bytes: number): DocumentAst => {
  const blocks: Block[] = [];
  for (let index = 0, size = 0; size < bytes; index += 1) {
    const block = generatedBlock(index);
    blocks.push(block);
    size += serializedBytes(block);
  }
  return {
    version: 1,
    source: {
      system: "synthetic",
      documentId: "act",
      webUrl: "",
      printUrl: "",
    },
    metadata: {
      caseNumber: null,
      ecli: null,
      court: null,
      decisionDate: null,
      decisionType: null,
      keywords: [],
      statutes: [],
    },
    blocks,
  };
};

const LONG_AST = generatedAct(8 * WINDOW_BYTES);
const SHORT_AST = generatedAct(SERVER_RENDER_DOCUMENT_WINDOW.headBytes / 4);
const LONG_TEXT = Array.from(
  { length: 40_000 },
  (_, index) => `Odstavec ${index}: text platí přiměřeně.`,
).join("\n");

const seed = (
  id: typeof longAct,
  eli: string,
  content: { documentAst?: DocumentAst; fulltext?: string },
) => ({
  id,
  sourceId,
  eli,
  title: `Synthetic act ${eli}`,
  country: "CZE",
  language: "cs",
  documentType: "act",
  status: "current",
  versionValidFrom: "2020-01-01",
  versionValidTo: null,
  ...content,
});

// timeout: an embedded Postgres pushes the whole schema, then a multi-megabyte act.
beforeAll(async () => {
  client = await createTestPglite();
  const db = drizzle({ client });
  await db.execute(sql.raw("SET TIME ZONE 'UTC'"));
  await db
    .insert(legislationSources)
    .values([{ id: sourceId, adapterKey: "window-open", name: "Open" }]);
  await db.insert(legislationDocuments).values([
    // Exercise the stored excerpt on the suite's published synthetic source.
    seed(regulation, "CZ/2020/4", {
      documentAst: ecfrAuthority,
      fulltext: "fallback",
    }),
    seed(longAct, "CZ/2020/1", { documentAst: LONG_AST }),
    seed(shortAct, "CZ/2020/2", { documentAst: SHORT_AST }),
    seed(plainAct, "CZ/2020/3", { fulltext: LONG_TEXT }),
  ]);
  legislationDb = async (read) =>
    await withPublicLawReaderRole(
      db,
      async (tx) =>
        // SAFETY: this PGlite transaction executes under the production
        // public-law role and exposes the same read surface to the callback.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- embedded role transaction stands in for LegislationReadTransaction
        await read(tx as unknown as LegislationReadTransaction),
    );
}, 60_000);

afterAll(async () => {
  await client?.close();
});

type Read = Awaited<ReturnType<typeof readPublicLegislationHandler>>;

const statuteOf = (read: Read) =>
  "documentWindow" in read ? read : panic("Expected a statute read");

const isParsed = (ast: DocumentAst | EmptyAst): ast is DocumentAst =>
  "blocks" in ast;

const astOf = (read: ReturnType<typeof statuteOf>): DocumentAst =>
  read.documentAst !== null && isParsed(read.documentAst)
    ? read.documentAst
    : panic("Expected a parsed document");

const headWindowOf = (window: DocumentWindow): DocumentHeadWindow =>
  window.kind === DOCUMENT_WINDOW_KIND.head
    ? window
    : panic("Expected a head window");

test("the eCFR authority stays after the rule in the statute answer", async () => {
  const read = statuteOf(
    await readPublicLegislationHandler(regulation, legislationDb, "pages", {
      window: "head",
    }),
  );
  expect(read.fulltext).toBeNull();
  expect(
    v.parse(
      statuteReaderSuccessResponseSchema.entries.documentAst,
      read.documentAst,
    ),
  ).toEqual(ecfrAuthority);
});

describe("a head read", () => {
  test("of a long act stays within the window, cut at a block, with its later headings", async () => {
    const read = statuteOf(
      await readPublicLegislationHandler(longAct, legislationDb, "pages", {
        window: "head",
      }),
    );
    // The fixture is far over the window, or the bound proves nothing.
    expect(serializedBytes(LONG_AST)).toBeGreaterThan(4 * WINDOW_BYTES);
    expect(serializedBytes(read)).toBeLessThanOrEqual(
      WINDOW_BYTES + ENVELOPE_BYTES,
    );
    expect(read.sections).toBeNull();

    const window = headWindowOf(read.documentWindow);
    expect(window.blockCount).toBe(LONG_AST.blocks.length);
    const { head, laterHeadings } = documentHeadParts(
      astOf(read).blocks,
      window,
    );
    expect(head).toEqual(LONG_AST.blocks.slice(0, head.length));
    expect(head.length).toBeLessThan(LONG_AST.blocks.length);
    const later = LONG_AST.blocks
      .slice(head.length)
      .filter((block) => block.type === "heading");
    expect(later.slice(0, laterHeadings.length)).toEqual(laterHeadings);
    expect(window.outlineComplete).toBe(laterHeadings.length === later.length);
  });

  test("of a plain-text act carries an opening of its text, cut at a line", async () => {
    const read = statuteOf(
      await readPublicLegislationHandler(plainAct, legislationDb, "pages", {
        window: "head",
      }),
    );
    expect(read.fulltext).not.toBeNull();
    const text = read.fulltext ?? "";
    expect(LONG_TEXT.startsWith(`${text}\n`)).toBe(true);
    expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(
      SERVER_RENDER_DOCUMENT_WINDOW.headBytes,
    );
    expect(read.documentWindow).toMatchObject({
      kind: DOCUMENT_WINDOW_KIND.head,
      fulltextLength: LONG_TEXT.length,
    });
  });

  test("of an act within the window reads exactly as a whole read", async () => {
    const [head, whole] = await Promise.all([
      readPublicLegislationHandler(shortAct, legislationDb, "pages", {
        window: "head",
      }),
      readPublicLegislationHandler(shortAct, legislationDb, "pages", {
        window: "whole",
      }),
    ]);
    expect(statuteOf(head).documentWindow).toEqual({
      kind: DOCUMENT_WINDOW_KIND.whole,
    });
    expect(head).toEqual(whole);
  });
});

test("a whole read carries the whole act", async () => {
  const read = statuteOf(
    await readPublicLegislationHandler(longAct, legislationDb, "pages"),
  );
  expect(read.documentWindow).toEqual({ kind: DOCUMENT_WINDOW_KIND.whole });
  expect(astOf(read).blocks).toEqual(LONG_AST.blocks);
});

test("a read takes the whole act unless it asks for the head", () => {
  const parse = (query: Record<string, string>) =>
    v.parse(readStatuteBySlugQuerySchema, { country: "cze", ...query }).window;
  expect(parse({})).toBe(DOCUMENT_WINDOW_KIND.whole);
  expect(parse({ window: "head" })).toBe(DOCUMENT_WINDOW_KIND.head);
  expect(
    v.safeParse(readStatuteBySlugQuerySchema, {
      country: "cze",
      window: "all",
    }).success,
  ).toBe(false);
});
