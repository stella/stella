import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import {
  PUBLIC_LEGISLATION_COUNTRIES,
  PUBLIC_LEGISLATION_PAGE_COUNTRIES,
} from "@stll/api-contract/legislation-publication";
import type { DocumentAst } from "@stll/legal-ast/document-ast";

import { legislationDocuments, legislationSources } from "@/api/db/schema";
import { readLegislationProvisionVersions } from "@/api/handlers/legislation/provision-versions";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { CORPUS_STORAGE_MODES } from "@/api/lib/corpus-storage-mode";
import {
  canonicalLegislationAstSource,
  canonicalLegislationTextSource,
} from "@/api/lib/legal-search/legislation-canonical-source";
import { resolveMatterLinkProvisions } from "@/api/lib/legal-search/legislation-matter-link-provisions";
import {
  readStoredVersionAst,
  versionAstColumnsFor,
  versionTextColumnsFor,
} from "@/api/lib/legal-search/legislation-version-blocks";
import type {
  LegislationReadDb,
  LegislationReadTransaction,
} from "@/api/lib/legislation-public-read-db";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/**
 * The page read must carry a version's AST exactly when the reader will parse
 * it out of Postgres. Proving the two halves agree against a real PostgreSQL,
 * over every storage mode and both key states, is what stops the projection
 * from shipping a whole consolidated statute that object storage will serve
 * anyway, and stops it from withholding one the reader has no other copy of.
 */

const SOURCE_ID = toSafeId<"legislationSource">(
  "0198e331-e578-7000-8000-0000000002a1",
);
const STORED_ID = toSafeId<"legislationDocument">(
  "0198e331-e578-7000-8000-0000000002a2",
);
const MIRRORED_ID = toSafeId<"legislationDocument">(
  "0198e331-e578-7000-8000-0000000002a3",
);

const DOCUMENT_AST = {
  version: 1,
  source: { system: "test", documentId: "test", webUrl: "", printUrl: "" },
  metadata: {
    caseNumber: null,
    ecli: null,
    court: null,
    decisionDate: null,
    decisionType: null,
    keywords: [],
    statutes: [],
  },
  blocks: [
    {
      id: "p1",
      anchorId: "par_1",
      type: "paragraph",
      inlines: [{ type: "text", text: "§ 1 Předmět úpravy" }],
      plainText: "§ 1 Předmět úpravy",
    },
  ],
} as const satisfies DocumentAst;

const FULLTEXT = "§ 1 Předmět úpravy";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });

  await db.delete(legislationDocuments).where(sql`true`);
  await db.delete(legislationSources).where(sql`true`);
  await db.insert(legislationSources).values({
    id: SOURCE_ID,
    adapterKey: "version-ast-projection",
    name: "Version AST projection",
  });
  await db.insert(legislationDocuments).values([
    {
      id: STORED_ID,
      sourceId: SOURCE_ID,
      eli: "eli/cz/sb/2012/89",
      title: "Občanský zákoník",
      country: "CZE",
      language: "cs",
      contentHash: "a".repeat(64),
      astS3Key: null,
      documentAst: DOCUMENT_AST,
      textS3Key: null,
      fulltext: FULLTEXT,
    },
    {
      id: MIRRORED_ID,
      sourceId: SOURCE_ID,
      eli: "eli/cz/sb/2013/90",
      title: "Zákon o státní službě",
      country: "CZE",
      language: "cs",
      contentHash: "b".repeat(64),
      metadata: { inlineScriptVersion: 1, other: "private" },
      astS3Key: "legislation/cze/2013/90/ast.zst",
      documentAst: DOCUMENT_AST,
      textS3Key: "legislation/cze/2013/90/text.zst",
      fulltext: FULLTEXT,
    },
  ]);
});

test("provision reads carry the script version of each wording without its open metadata", async () => {
  const versions = await readLegislationProvisionVersions({
    documentIds: [STORED_ID, MIRRORED_ID],
    legislationDb: async (fn) =>
      await db.transaction(
        async (tx) => await fn(asTestRaw<LegislationReadTransaction>(tx)),
      ),
    surface: "search",
  });
  expect(versions).toHaveLength(2);
  expect(versions.find(({ id }) => id === STORED_ID)).toHaveProperty(
    "inlineScriptVersion",
    null,
  );
  expect(versions.find(({ id }) => id === MIRRORED_ID)).toHaveProperty(
    "inlineScriptVersion",
    1,
  );
  for (const version of versions) {
    expect(version).not.toHaveProperty("metadata");
  }
});

afterAll(async () => {
  await client.close();
});

test.each(CORPUS_STORAGE_MODES)(
  "projects a version's AST exactly when the reader parses it (%s)",
  async (mode) => {
    const rows = await db
      .select(versionAstColumnsFor(mode))
      .from(legislationDocuments)
      .where(inArray(legislationDocuments.id, [STORED_ID, MIRRORED_ID]));

    expect(rows).toHaveLength(2);
    for (const row of rows) {
      const servedFromObjectStorage =
        canonicalLegislationAstSource(row, mode).type === "object_storage";
      // Both halves in one assertion: the AST is present for exactly the rows
      // the reader parses it from, and it arrives as the parsed document
      // rather than as text the reader would reject.
      expect({ id: row.id, documentAst: row.documentAst }).toEqual({
        id: row.id,
        documentAst: servedFromObjectStorage ? null : DOCUMENT_AST,
      });
    }
  },
);

test.each(CORPUS_STORAGE_MODES)(
  "projects a version's text exactly when the reader takes it from Postgres (%s)",
  async (mode) => {
    const rows = await db
      .select({ id: legislationDocuments.id, ...versionTextColumnsFor(mode) })
      .from(legislationDocuments)
      .where(inArray(legislationDocuments.id, [STORED_ID, MIRRORED_ID]));

    expect(rows).toHaveLength(2);
    for (const row of rows) {
      const servedFromObjectStorage =
        canonicalLegislationTextSource(row, mode).type === "object_storage";
      expect({ id: row.id, fulltext: row.fulltext }).toEqual({
        id: row.id,
        fulltext: servedFromObjectStorage ? null : FULLTEXT,
      });
    }
  },
);

/**
 * The fallback runs in a transaction of its own, after the read that gated the
 * version has committed. A publisher who withdraws redistribution in between
 * must not have the withdrawn text served by the degraded path.
 */
test("the fallback read stops serving a version whose source was revoked", async () => {
  const legislationDb: LegislationReadDb = async (fn) =>
    await db.transaction(
      async (tx) => await fn(asTestRaw<LegislationReadTransaction>(tx)),
    );
  const sourceId = toSafeId<"legislationSource">(
    "0198e331-e578-7000-8000-0000000002b1",
  );
  const documentId = toSafeId<"legislationDocument">(
    "0198e331-e578-7000-8000-0000000002b2",
  );

  await db.insert(legislationSources).values({
    id: sourceId,
    adapterKey: "version-ast-revocation",
    name: "Version AST revocation",
    descriptor: {
      license: "permitted-redistribution",
      attribution: "Publisher",
      allowsRedistribution: true,
      allowsDerivedAi: false,
    },
  });
  await db.insert(legislationDocuments).values({
    id: documentId,
    sourceId,
    eli: "eli/cz/sb/2014/91",
    title: "Zákon o kybernetické bezpečnosti",
    country: "CZE",
    language: "cs",
    contentHash: "c".repeat(64),
    astS3Key: "legislation/cze/2014/91/ast.zst",
    documentAst: DOCUMENT_AST,
  });

  expect(
    await readStoredVersionAst({
      surface: "search",
      legislationDb,
      id: documentId,
    }),
  ).toEqual(DOCUMENT_AST);

  expect(
    await readStoredVersionAst({
      surface: "search",
      legislationDb,
      id: documentId,
      purpose: "derived-ai",
    }),
  ).toBeNull();

  await db
    .update(legislationSources)
    .set({
      descriptor: {
        license: "restricted",
        attribution: "Publisher",
        allowsRedistribution: false,
        allowsDerivedAi: false,
      },
    })
    .where(eq(legislationSources.id, sourceId));

  expect(
    await readStoredVersionAst({
      surface: "search",
      legislationDb,
      id: documentId,
    }),
  ).toBeNull();
});

/**
 * Each surface reads its own country list in SQL: a pages-public country's
 * stored version is served to its pages and refused to search, an admitted one
 * is served to both, and a closed one to neither.
 */
test("the stored version read gates each surface by its own country list", async () => {
  const legislationDb: LegislationReadDb = async (fn) =>
    await db.transaction(
      async (tx) => await fn(asTestRaw<LegislationReadTransaction>(tx)),
    );
  const sourceId = toSafeId<"legislationSource">(
    "0198e331-e578-7000-8000-0000000002c0",
  );
  await db.insert(legislationSources).values({
    id: sourceId,
    adapterKey: "version-ast-surfaces",
    name: "Version AST surfaces",
  });
  const closed = "AUT";
  expect(PUBLIC_LEGISLATION_PAGE_COUNTRIES).not.toContain(closed);
  const countries = [
    ...new Set<string>([
      ...PUBLIC_LEGISLATION_COUNTRIES,
      ...PUBLIC_LEGISLATION_PAGE_COUNTRIES,
      closed,
    ]),
  ];

  for (const [index, country] of countries.entries()) {
    const id = toSafeId<"legislationDocument">(
      `0198e331-e578-7000-8000-0000000002${(0xd0 + index).toString(16)}`,
    );
    await db.insert(legislationDocuments).values({
      id,
      sourceId,
      eli: `eli/${country.toLowerCase()}/test/${index}`,
      title: `Surface statute ${country}`,
      country,
      language: "cs",
      contentHash: index.toString(16).padStart(64, "0"),
      astS3Key: null,
      documentAst: DOCUMENT_AST,
    });

    const served = (list: readonly string[]) =>
      list.some((candidate) => candidate === country) ? DOCUMENT_AST : null;
    expect({
      country,
      pages: await readStoredVersionAst({
        surface: "pages",
        legislationDb,
        id,
      }),
      search: await readStoredVersionAst({
        surface: "search",
        legislationDb,
        id,
      }),
    }).toEqual({
      country,
      pages: served(PUBLIC_LEGISLATION_PAGE_COUNTRIES),
      search: served(PUBLIC_LEGISLATION_COUNTRIES),
    });
  }
});

/**
 * The provision read takes its versions from this lookup and then reads each
 * AST inline or from object storage, neither of which gates by country. So the
 * lookup itself must answer per surface: an agent read on the search surface
 * never receives a pages-public version, however its AST is stored.
 */
test("the provision version lookup answers each surface by its own country list", async () => {
  const legislationDb: LegislationReadDb = async (fn) =>
    await db.transaction(
      async (tx) => await fn(asTestRaw<LegislationReadTransaction>(tx)),
    );
  const sourceId = toSafeId<"legislationSource">(
    "0198e331-e578-7000-8000-0000000002e0",
  );
  await db.insert(legislationSources).values({
    id: sourceId,
    adapterKey: "provision-version-surfaces",
    name: "Provision version surfaces",
  });
  const closed = "AUT";
  expect(PUBLIC_LEGISLATION_PAGE_COUNTRIES).not.toContain(closed);
  const countries = [
    ...new Set<string>([
      ...PUBLIC_LEGISLATION_COUNTRIES,
      ...PUBLIC_LEGISLATION_PAGE_COUNTRIES,
      closed,
    ]),
  ];

  const rows = countries.flatMap((country, index) =>
    (["inline", "object-storage"] as const).map((storage, offset) => ({
      country,
      storage,
      id: toSafeId<"legislationDocument">(
        `0198e331-e578-7000-8000-000000000${(0x3_00 + index * 2 + offset).toString(16)}`,
      ),
    })),
  );
  for (const [index, row] of rows.entries()) {
    await db.insert(legislationDocuments).values({
      id: row.id,
      sourceId,
      eli: `eli/${row.country.toLowerCase()}/provision/${index}`,
      title: `Provision statute ${row.country} ${row.storage}`,
      country: row.country,
      language: "cs",
      contentHash: (0x1_00 + index).toString(16).padStart(64, "0"),
      astS3Key:
        row.storage === "inline"
          ? null
          : `legislation/${row.country.toLowerCase()}/${index}/ast.zst`,
      documentAst: DOCUMENT_AST,
    });
  }

  const answered = async (surface: "pages" | "search") =>
    (
      await readLegislationProvisionVersions({
        documentIds: rows.map(({ id }) => id),
        legislationDb,
        surface,
      })
    )
      .map(({ id }) => String(id))
      .toSorted();
  const expected = (list: readonly string[]) =>
    rows
      .filter(({ country }) => list.some((candidate) => candidate === country))
      .map(({ id }) => String(id))
      .toSorted();

  expect(await answered("pages")).toEqual(
    expected(PUBLIC_LEGISLATION_PAGE_COUNTRIES),
  );
  expect(await answered("search")).toEqual(
    expected(PUBLIC_LEGISLATION_COUNTRIES),
  );
});

test("matter-link resolution reads a set in two statements regardless of its size", async () => {
  const sourceId = toSafeId<"legislationSource">(
    "0198e331-e578-7000-8000-0000000004a0",
  );
  await db.insert(legislationSources).values({
    id: sourceId,
    adapterKey: "matter-link-batch-scaling",
    name: "Matter-link batch scaling",
    descriptor: {
      license: "permitted-redistribution",
      attribution: "Publisher",
      allowsRedistribution: true,
      allowsDerivedAi: false,
    },
  });
  const documents = Array.from({ length: 10 }, (_, index) => ({
    id: toSafeId<"legislationDocument">(
      `0198e331-e578-7000-8000-0000000004${(0xb0 + index).toString(16)}`,
    ),
    sourceId,
    eli: `eli/cz/batch/${index}`,
    title: `Batch statute ${index}`,
    country: "CZE",
    language: "cs",
    versionValidFrom: "2024-01-01",
    documentAst: {
      ...DOCUMENT_AST,
      blocks: [...DOCUMENT_AST.blocks, { ...DOCUMENT_AST.blocks[0], id: "p2" }],
    },
  }));
  await db.insert(legislationDocuments).values(documents);
  let statements = 0;
  const countedDb = drizzle({
    client,
    logger: {
      logQuery: () => {
        statements += 1;
      },
    },
  });
  const legislationDb: LegislationReadDb = async (fn) =>
    await fn(asTestRaw<LegislationReadTransaction>(countedDb));
  for (const size of [1, 10]) {
    statements = 0;
    const resolved = await resolveMatterLinkProvisions({
      legislationDb,
      items: documents.slice(0, size).map(({ eli }) => ({
        statuteId: eli,
        jurisdiction: "Czech Republic",
        version: "2024-01-01",
        provisionId: "par_1-2",
      })),
    });
    expect(resolved).toHaveLength(size);
    expect(
      resolved.every(
        (result) =>
          result.status === "available" && result.item.jurisdiction === "CZE",
      ),
    ).toBe(true);
    expect(statements).toBe(2);
  }
});

test("a matter link tells an unchecked provision from one the version lacks", async () => {
  const unreadableAst = {
    version: 1,
    blocks: [{ id: "p", anchorId: "par_1", type: "paragraph" }],
  };
  const structures = [
    { documentAst: DOCUMENT_AST, reason: "not_found" },
    {
      documentAst: asTestRaw<DocumentAst>(unreadableAst),
      reason: "structure_unavailable",
    },
    { documentAst: null, reason: "structure_unavailable" },
  ];
  const documents = structures.map(({ documentAst }, index) => ({
    id: createSafeId<"legislationDocument">(),
    sourceId: SOURCE_ID,
    eli: `https://example.test/unchecked/${index}`,
    title: `Act ${index}`,
    country: "CZE",
    language: "cs",
    versionValidFrom: "2024-01-01",
    documentAst,
  }));
  await db.insert(legislationDocuments).values(documents);
  const legislationDb: LegislationReadDb = async (fn) =>
    await fn(asTestRaw<LegislationReadTransaction>(db));

  const resolved = await resolveMatterLinkProvisions({
    legislationDb,
    items: documents.map(({ eli }) => ({
      statuteId: eli,
      jurisdiction: "CZE",
      version: "2024-01-01",
      provisionId: "par_999",
    })),
  });

  expect(resolved).toMatchObject(
    structures.map(({ reason }) => ({ status: "rejected", reason })),
  );
});
