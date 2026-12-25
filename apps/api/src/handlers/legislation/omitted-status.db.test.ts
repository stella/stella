import type { PGlite } from "@electric-sql/pglite";
import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import type { Block, DocumentAst } from "@stll/legal-ast/document-ast";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  legislationDocuments,
  legislationSearchDocuments,
  legislationSources,
} from "@/api/db/schema";
import {
  readStatuteByEliHandler,
  resolveStatuteExpression,
} from "@/api/handlers/legislation/by-eli";
import { readStatuteBySlugHandler } from "@/api/handlers/legislation/by-slug";
import { readPublicLegislationHandler } from "@/api/handlers/legislation/get";
import type { LegislationCorpusDependencies } from "@/api/handlers/legislation/ingestion";
import { listStatutesHandler } from "@/api/handlers/legislation/list";
import { readLegislationProvisionVersions } from "@/api/handlers/legislation/provision-versions";
import { searchLegislationHandler } from "@/api/handlers/legislation/search";
import { listStatuteVersionsHandler } from "@/api/handlers/legislation/versions";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { planCorpusDocumentWrite } from "@/api/lib/legal-search/corpus-storage";
import type { LegislationDocumentInput } from "@/api/lib/legal-search/legislation-ingestion-types";
import { readVersionBlocks } from "@/api/lib/legal-search/legislation-version-blocks";
import type {
  LegislationReadDb,
  LegislationReadTransaction,
} from "@/api/lib/legislation-public-read-db";
import { LEGISLATION_TOOL_SET } from "@/api/mcp/legislation-tools";
import { isMcpEgressPlan } from "@/api/mcp/tool-types";
import type { McpToolResponse } from "@/api/mcp/tool-types";
import { serializeToolResult, wordToolResponse } from "@/api/mcp/tool-utils";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { processSingleLegislationDocument } from "@/api/tests/helpers/legislation-observation";
import { mcpToolHandler } from "@/api/tests/helpers/mcp-tool-args";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

/**
 * A source that states no status, stored through the real writer and read
 * back through every reader: a Work held only as promulgated reads as "status
 * not stated" everywhere, and a consolidation or a text kept without versions
 * still reads as the text in force.
 */

const TERM = "nedelitelnost";
const ANCHOR = "par-1";
const PUBLISHED_ON = "2015-01-01";
const LATER_DATE = "2020-06-01";
const NAMESPACE = "omitted";

const sourceId = createSafeId<"legislationSource">();
let client: PGlite;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;
let legislationDb: LegislationReadDb;

const corpus = {
  mode: "off",
  write: async (input) => {
    const plan = planCorpusDocumentWrite(input);
    return Result.ok(
      plan.type === "put"
        ? { type: "written" as const, written: plan.written }
        : plan,
    );
  },
} satisfies LegislationCorpusDependencies;

const BLOCKS = [
  {
    id: "b-1",
    anchorId: ANCHOR,
    type: "heading",
    level: 2,
    inlines: [{ type: "text", text: "§ 1" }],
    plainText: "§ 1",
  },
  {
    id: "b-2",
    anchorId: "par-1-odst-1",
    type: "paragraph",
    inlines: [{ type: "text", text: TERM }],
    plainText: TERM,
  },
] as const satisfies readonly Block[];

const AST = {
  version: 1,
  source: { system: "test", documentId: "", webUrl: "", printUrl: "" },
  metadata: {
    caseNumber: null,
    ecli: null,
    court: null,
    decisionDate: null,
    decisionType: null,
    keywords: [],
    statutes: [],
  },
  blocks: [...BLOCKS],
} satisfies DocumentAst;

/** A document whose source states no status. */
const observed = (
  number: number,
  version: Pick<LegislationDocumentInput, "expression" | "version">,
): LegislationDocumentInput => ({
  sourceId,
  eli: `eli/cz/sb/2015/${String(number)}`,
  title: `Zákon č. ${String(number)}/2015 Sb.`,
  country: "CZE",
  language: "cs",
  documentType: "act",
  fulltext: `§ 1 ${TERM}`,
  ast: AST,
  rawHash: `raw-${String(number)}`,
  ...version,
});

const openSince = {
  type: "consolidation",
  validFrom: PUBLISHED_ON,
  end: { type: "open" },
} as const;

const promulgatedInput = observed(1, {
  version: openSince,
  expression: {
    publisherId: `${NAMESPACE}:2015/1/promulgated`,
    kind: "promulgated",
  },
});
const consolidationInput = observed(2, {
  version: openSince,
  expression: { publisherId: `${NAMESPACE}:2015/2/first` },
});
const unversionedInput = observed(3, { version: { type: "unversioned" } });

type StoredAct = { id: SafeId<"legislationDocument">; eli: string };
let promulgated: StoredAct;
let consolidation: StoredAct;
let unversioned: StoredAct;

const store = async (input: LegislationDocumentInput): Promise<StoredAct> => {
  const result = await processSingleLegislationDocument(input, scopedDb, {
    corpus,
  });
  if (result.type !== "stored") {
    return panic(`expected a stored version, got ${result.type}`);
  }
  await db.insert(legislationSearchDocuments).values({
    documentId: result.id,
    searchableText: TERM,
    language: "cs",
    regconfig: "simple",
    tsv: sql`to_tsvector('simple', ${TERM})`,
  });
  return { id: result.id, eli: input.eli };
};

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  scopedDb = transactionScopedDb(db);
  await db.execute(
    sql`CREATE TEXT SEARCH CONFIGURATION public.stella_unaccent (COPY = pg_catalog.simple)`,
  );
  await db.insert(legislationSources).values({
    id: sourceId,
    adapterKey: "omitted-status",
    name: "Omitted status fixture",
    expressionNamespace: NAMESPACE,
  });
  legislationDb = async (read) =>
    await withPublicLawReaderRole(
      db,
      async (tx) => await read(asTestRaw<LegislationReadTransaction>(tx)),
    );
  promulgated = await store(promulgatedInput);
  consolidation = await store(consolidationInput);
  unversioned = await store(unversionedInput);
});

afterAll(async () => {
  await client.close();
});

const storedStatus = async ({ id }: StoredAct) =>
  (
    await db
      .select({ status: legislationDocuments.status })
      .from(legislationDocuments)
      .where(eq(legislationDocuments.id, id))
  ).at(0)?.status;

const searchHits = async (body: { asOf?: string; status?: string } = {}) => {
  const response = await searchLegislationHandler(
    { query: TERM, limit: 20, ...body },
    legislationDb,
    "unobserved",
    {
      loadSearchConfigs: async () => [
        {
          regconfig: "simple",
          useUnaccent: false,
          includeDefault: true,
          languages: [],
        },
      ],
    },
  );
  if (!("items" in response)) {
    return panic("search was refused");
  }
  return response.items;
};

const listed = async (validity?: "in-force" | "unknown") => {
  const page = await listStatutesHandler(
    {
      country: "CZE",
      limit: 100,
      ...(validity === undefined ? {} : { validity }),
    },
    legislationDb,
  );
  if (!("items" in page)) {
    return panic("statute list was refused");
  }
  return page.items;
};

const toolAnswer = async (
  call: (
    context: AuthorizedMcpRequestContext,
  ) => McpToolResponse | Promise<McpToolResponse>,
): Promise<unknown> => {
  const testDependencies = {
    resolveStatuteExpression: async (query, _db, surface) =>
      await resolveStatuteExpression(query, legislationDb, surface),
    readPublicLegislationHandler: async (id, _db, surface, options) =>
      await readPublicLegislationHandler(id, legislationDb, surface, options),
    listStatuteVersionsHandler: async (options) =>
      await listStatuteVersionsHandler({ ...options, legislationDb }),
    readLegislationProvisionVersions: async (options) =>
      await readLegislationProvisionVersions({ ...options, legislationDb }),
    readVersionBlocks: async (options) =>
      await readVersionBlocks({ ...options, legislationDb }),
  } satisfies NonNullable<AuthorizedMcpRequestContext["testDependencies"]>;
  const result = await call(
    asTestRaw<AuthorizedMcpRequestContext>({ testDependencies }),
  );
  const worded = wordToolResponse(result, {});
  if (isMcpEgressPlan(worded)) {
    return panic("Expected a finished statute read");
  }
  const content = serializeToolResult(worded).content.at(0);
  return content?.type === "text"
    ? JSON.parse(content.text)
    : panic("Missing statute answer");
};

const readStatute = mcpToolHandler(LEGISLATION_TOOL_SET, "read_statute");
const readProvisions = mcpToolHandler(
  LEGISLATION_TOOL_SET,
  "read_statute_provisions",
);

const DATES = [undefined, PUBLISHED_ON, LATER_DATE] as const;

describe("a Work held only as promulgated whose source states no status", () => {
  test("is stored without a claim that it is current", async () => {
    expect(await storedStatus(promulgated)).toBe("unknown");
  });

  test.each(DATES)("reads by ELI and by address as of %s", async (asOf) => {
    const dated = asOf === undefined ? {} : { asOf };
    const slug = (
      await db
        .select({ slug: legislationDocuments.slug })
        .from(legislationDocuments)
        .where(eq(legislationDocuments.id, promulgated.id))
    ).at(0)?.slug;
    const reads = [
      await readStatuteByEliHandler(
        { eli: promulgated.eli, ...dated },
        legislationDb,
      ),
      await readStatuteBySlugHandler({
        legislationDb,
        params: { slug: slug ?? panic("The act has no address") },
        query: { country: "CZE", window: "whole", ...dated },
      }),
    ];
    for (const read of reads) {
      expect(read).toMatchObject({
        id: promulgated.id,
        status: "unknown",
        wordingCheck: "original_wording",
      });
    }
  });

  test.each(DATES)("read_statute as_of %s", async (asOf) => {
    expect(
      await toolAnswer(
        async (context) =>
          await readStatute({
            context,
            args: {
              eli: promulgated.eli,
              ...(asOf === undefined ? {} : { as_of: asOf }),
            },
          }),
      ),
    ).toMatchObject({
      statute: {
        documentId: promulgated.id,
        status: "unknown",
        wordingCheck: "original_wording",
      },
    });
  });

  test.each(DATES)("read_statute_provisions as_of %s", async (asOf) => {
    expect(
      await toolAnswer(
        async (context) =>
          await readProvisions({
            context,
            args: {
              items: [
                {
                  eli: promulgated.eli,
                  anchor: ANCHOR,
                  ...(asOf === undefined ? {} : { as_of: asOf }),
                },
              ],
            },
          }),
      ),
    ).toMatchObject({
      items: [
        {
          status: "found",
          documentId: promulgated.id,
          documentStatus: "unknown",
          wordingCheck: "original_wording",
        },
      ],
    });
  });

  test("search finds it as unknown and never as the text of a date", async () => {
    const hit = (await searchHits()).find(
      ({ documentId }) => documentId === promulgated.id,
    );
    expect(hit).toMatchObject({
      status: "unknown",
      wordingCheck: "date_unchecked",
    });
    const idsOf = async (body: Parameters<typeof searchHits>[0]) =>
      (await searchHits(body)).map(({ documentId }) => documentId);
    expect(await idsOf({ status: "unknown" })).toEqual([promulgated.id]);
    for (const body of [
      { status: "current" },
      { status: "historical" },
      { asOf: LATER_DATE },
    ]) {
      expect(await idsOf(body)).not.toContain(promulgated.id);
    }
  });

  test("the statute list says neither in force nor ended", async () => {
    expect(
      (await listed()).find(({ id }) => id === promulgated.id),
    ).toMatchObject({ status: "unknown", validity: "unknown" });
    expect((await listed("unknown")).map(({ id }) => id)).toEqual([
      promulgated.id,
    ]);
    expect((await listed("in-force")).map(({ id }) => id)).not.toContain(
      promulgated.id,
    );
  });
});

test("a consolidation and an unversioned text whose source states no status stay in force", async () => {
  const validities = new Map(
    (await listed()).map(({ id, status, validity }) => [
      id,
      { status, validity },
    ]),
  );
  for (const act of [consolidation, unversioned]) {
    expect(await storedStatus(act)).toBe("current");
    expect(
      await readStatuteByEliHandler({ eli: act.eli }, legislationDb),
    ).toMatchObject({ id: act.id, status: "current" });
    expect(validities.get(act.id)).toEqual({
      status: "current",
      validity: "in-force",
    });
  }
});
