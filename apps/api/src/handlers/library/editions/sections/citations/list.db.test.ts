import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";
import { eq } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { createStatutePath } from "@stll/api-contract/statute-route";
import type { DocumentAst } from "@stll/legal-ast/document-ast";

import {
  legislationDocuments,
  legislationSources,
  libraryEditions,
  libraryRevisions,
  librarySections,
  libraryWorks,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { createListLibrarySectionCitations } from "@/api/handlers/library/editions/sections/citations/list";
import { createSafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type {
  LegislationReadDb,
  LegislationReadTransaction,
} from "@/api/lib/legislation-public-read-db";
import { actProvisionsReaderFor } from "@/api/lib/library/act-provisions";
import { heldLawReaderFor } from "@/api/lib/library/held-laws";
import type { StatedLink } from "@/api/lib/library/markdown-book";
import { extractAndPersistCitations } from "@/api/lib/library/process-revision";
import { findLibraryBacklinksForProvision } from "@/api/lib/library/reverse-lookup";
import { nothingStated } from "@/api/lib/library/section-statements";
import { getAppBaseUrl } from "@/api/lib/mcp-connectors/app-urls";
import {
  createTestHandlerContext,
  NO_AUDIT,
} from "@/api/tests/helpers/handler-context";
import {
  executeRowsSafeDb,
  executeRowsScopedDb,
} from "@/api/tests/helpers/pglite-rows-scoped-db";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { withPublicLawReaderRole } from "@/api/tests/pglite-test-db";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// Acts are stored under the address their publisher gives them.
const CZECH_ACT = "https://www.e-sbirka.cz/eli/cz/sb/2090/12";
const SLOVAK_ACT = "https://www.slov-lex.sk/eli/sk/zz/2090/34";
const CLOSED_ACT = "https://www.e-sbirka.cz/eli/cz/sb/2090/56";
const CZECH_SLUG = "vymysleny-zakon-seznam-citaci";
const EU_ACT = "http://data.europa.eu/eli/reg/2016/679/oj";

let testDb: TestDatabase;
let ids: TestIds;
let legislationDb: LegislationReadDb;
const openSourceId = createSafeId<"legislationSource">();
const closedSourceId = createSafeId<"legislationSource">();
const workIds: ReturnType<typeof createSafeId<"libraryWork">>[] = [];

const paragraphs = (entries: readonly { anchorId: string; text: string }[]) =>
  entries.map(({ anchorId, text }) => ({
    id: anchorId,
    anchorId,
    type: "paragraph" as const,
    inlines: [{ type: "text" as const, text }],
    plainText: text,
  }));

const wording = (anchors: readonly string[]): DocumentAst => ({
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
  blocks: paragraphs(
    anchors.map((anchorId) => ({ anchorId, text: "Invented provision." })),
  ),
});

beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
  legislationDb = async (read) =>
    await withPublicLawReaderRole(
      testDb,
      async (tx) => await read(asTestRaw<LegislationReadTransaction>(tx)),
    );
  await testDb.insert(legislationSources).values([
    { id: openSourceId, adapterKey: "library-links-open", name: "Open" },
    {
      id: closedSourceId,
      adapterKey: "library-links-closed",
      name: "Closed",
      descriptor: {
        license: "restricted",
        attribution: null,
        allowsRedistribution: false,
        allowsDerivedAi: false,
      },
    },
  ]);
  const version = ({
    eli,
    country,
    from,
    to,
    sourceId = openSourceId,
  }: {
    eli: string;
    country: string;
    from: string;
    to: string | null;
    sourceId?: typeof openSourceId;
  }) => ({
    sourceId,
    eli,
    title: "Invented act",
    fulltext: "Invented provision.",
    slug: eli === CZECH_ACT ? CZECH_SLUG : null,
    country,
    language: "cs",
    documentType: "act",
    status: "current" as const,
    versionValidFrom: from,
    versionValidTo: to,
    expressionKind: "consolidation" as const,
    windowDisposition: "effective" as const,
    documentAst: wording(["par_1", "paragraf-1"]),
  });
  await testDb.insert(legislationDocuments).values([
    version({
      eli: CZECH_ACT,
      country: "CZE",
      from: "2090-01-01",
      to: "2092-01-01",
    }),
    version({ eli: CZECH_ACT, country: "CZE", from: "2092-01-01", to: null }),
    version({ eli: SLOVAK_ACT, country: "SVK", from: "2090-01-01", to: null }),
    version({
      eli: CLOSED_ACT,
      country: "CZE",
      from: "2090-01-01",
      to: null,
      sourceId: closedSourceId,
    }),
    version({ eli: EU_ACT, country: "EU", from: "2016-05-04", to: null }),
  ]);
});

afterAll(async () => {
  for (const id of workIds) {
    await testDb.delete(libraryWorks).where(eq(libraryWorks.id, id));
  }
  for (const id of [openSourceId, closedSourceId]) {
    await testDb
      .delete(legislationDocuments)
      .where(eq(legislationDocuments.sourceId, id));
    await testDb
      .delete(legislationSources)
      .where(eq(legislationSources.id, id));
  }
  await releaseRlsFixture();
});

const safeDb = () =>
  executeRowsSafeDb(createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1));
const scopedDb = () => createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1);

/** Stores a one-section book and reads its citations as an import does. */
const importBook = async (
  texts: readonly string[],
  editorialCutoffDate: string | null,
  readActProvisions = actProvisionsReaderFor(legislationDb),
  statedLinks: readonly StatedLink[] = [],
) => {
  const workId = createSafeId<"libraryWork">();
  const editionId = createSafeId<"libraryEdition">();
  const revisionId = createSafeId<"libraryRevision">();
  const sectionId = createSafeId<"librarySection">();
  workIds.push(workId);
  const blocks = paragraphs(
    texts.map((text, index) => ({ anchorId: `b-${String(index)}`, text })),
  );
  await scopedDb()(async (tx) => {
    await tx.insert(libraryWorks).values({
      id: workId,
      organizationId: ids.orgA,
      title: "Invented commentary",
      authors: ["Hájková, A."],
      workKind: "commentary",
      language: "cs",
      jurisdiction: "CZE",
      primaryActEli: "eli/cz/sb/2090/12",
      createdBy: ids.userA1,
      updatedBy: ids.userA1,
    });
    await tx.insert(libraryEditions).values({
      id: editionId,
      organizationId: ids.orgA,
      workId,
      editorialCutoffDate,
      sourceObjectKey: `${ids.orgA}/library/${editionId}/book.docx`,
      scanState: "scanned",
      sourceSha256Hex: "a".repeat(64),
      sourceMime: DOCX_MIME_TYPE,
      sourceFilename: "book.docx",
      sourceByteSize: 1024,
      createdBy: ids.userA1,
      updatedBy: ids.userA1,
    });
    await tx.insert(libraryRevisions).values({
      id: revisionId,
      organizationId: ids.orgA,
      editionId,
      revisionNumber: 1,
      processorVersion: 1,
      extractorVersion: 1,
      parseStatus: "ready",
      citationStatus: "pending",
      toc: [],
    });
    await tx
      .update(libraryEditions)
      .set({ activeRevisionId: revisionId })
      .where(eq(libraryEditions.id, editionId));
    await tx.insert(librarySections).values({
      id: sectionId,
      organizationId: ids.orgA,
      editionId,
      revisionId,
      sectionIndex: 0,
      slug: "section",
      title: "Section",
      headingLevel: 1,
      blocks,
      plainText: texts.join("\n\n"),
    });
  });
  await extractAndPersistCitations({
    safeDb: safeDb(),
    organizationId: ids.orgA,
    editionId,
    revisionId,
    sections: [
      {
        id: sectionId,
        sectionIndex: 0,
        slug: "section",
        title: "Section",
        blocks,
        notes: [],
        stated: { ...nothingStated(), links: [...statedLinks] },
      },
    ],
    readActProvisions,
    readHeldLaws: heldLawReaderFor(
      legislationDb,
      asTestRaw<CaseLawPublicReadDb>(() => panic("No decision is linked")),
    ),
    recordAuditEvent: async () => undefined,
  });
  return { editionId, sectionId };
};

const listCitations = async (
  params: Awaited<ReturnType<typeof importBook>>,
) => {
  const endpoint = createListLibrarySectionCitations(legislationDb);
  const listed = await endpoint.handler(
    createTestHandlerContext<Parameters<typeof endpoint.handler>[0]>({
      audit: NO_AUDIT,
      safeDb: safeDb(),
      scopedDb: executeRowsScopedDb(scopedDb()),
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
      params,
    }),
  );
  if (!("occurrences" in listed)) {
    return panic("The citations were not listed");
  }
  return Object.fromEntries(
    listed.occurrences.map(
      ({ rawText, resolutionStatus, sourceUrl, statuteTarget }) => [
        rawText,
        {
          resolutionStatus,
          sourceUrl,
          opens:
            statuteTarget === null
              ? null
              : [statuteTarget.eli, statuteTarget.versionValidFrom],
        },
      ],
    ),
  );
};

test("a stored citation opens the act the corpus holds, in the wording it was read against", async () => {
  const book = await importBook(
    [
      "Srov. § 1 a § 9.",
      "Viz § 1 zákona č. 34/2090 Z. z.",
      "Viz zákon č. 34/2090 Z. z.",
      "Dále čl. 6 GDPR.",
    ],
    "2091-06-01",
  );
  expect(await listCitations(book)).toEqual({
    "§ 1": {
      resolutionStatus: "resolved",
      sourceUrl: null,
      opens: [CZECH_ACT, "2090-01-01"],
    },
    // The act has no such section, and nothing says which act has.
    "§ 9": {
      resolutionStatus: "unresolved",
      sourceUrl: null,
      opens: null,
    },
    "§ 1 zákona č. 34/2090 Z. z.": {
      resolutionStatus: "resolved",
      sourceUrl: null,
      opens: [SLOVAK_ACT, "2090-01-01"],
    },
    "č. 34/2090 Z. z.": {
      resolutionStatus: "unresolved",
      sourceUrl: null,
      opens: [SLOVAK_ACT, "2090-01-01"],
    },
    // The corpus holds the act and does not publish it: it opens at its
    // publisher.
    "čl. 6 GDPR": {
      resolutionStatus: "resolved",
      sourceUrl:
        "https://eur-lex.europa.eu/legal-content/AUTO/?uri=CELEX:32016R0679#art_6",
      opens: null,
    },
  });
  for (const eli of [CZECH_ACT, "eli/cz/sb/2090/12"]) {
    const backlinks = Result.unwrap(
      await findLibraryBacklinksForProvision({
        safeDb: safeDb(),
        organizationId: ids.orgA,
        jurisdiction: "CZE",
        eli,
        anchor: "par_1",
      }),
    );
    expect(backlinks.map(({ editionId }) => editionId)).toContain(
      book.editionId,
    );
  }
});

test("a provision the act does not have keeps its meaning and opens nothing", async () => {
  const book = await importBook(
    ["Viz § 9 zákona č. 12/2090 Sb."],
    "2091-06-01",
  );
  expect(await listCitations(book)).toEqual({
    "§ 9 zákona č. 12/2090 Sb.": {
      resolutionStatus: "unresolved",
      sourceUrl: null,
      opens: null,
    },
  });
});

test("a reading that runs past midnight opens the wording it was read against", async () => {
  const read = actProvisionsReaderFor(legislationDb);
  // The first wording of the act ends as the day turns in Prague.
  setSystemTime(new Date("2091-12-31T22:59:59Z"));
  try {
    const book = await importBook(
      ["Viz § 1 zákona č. 12/2090 Sb."],
      null,
      async (act) => {
        setSystemTime(new Date("2091-12-31T23:00:01Z"));
        return await read(act);
      },
    );
    expect(await listCitations(book)).toEqual({
      "§ 1 zákona č. 12/2090 Sb.": {
        resolutionStatus: "resolved",
        sourceUrl: null,
        opens: [CZECH_ACT, "2090-01-01"],
      },
    });
  } finally {
    setSystemTime();
  }
});

test("a day no wording covers opens the newest one", async () => {
  const book = await importBook(["Viz zákon č. 12/2090 Sb."], "2080-01-01");
  expect(
    Object.values(await listCitations(book)).map(({ opens }) => opens),
  ).toEqual([[CZECH_ACT, "2092-01-01"]]);
});

test("a stated link opens the wording it names, else the page its author wrote", async () => {
  const addresses = {
    den: `${CZECH_ACT}/2092-06-01#par_1`,
    kniha: `${CZECH_ACT}#par_1`,
    chybí: `${CZECH_ACT}#par_7`,
    dříve: `${CZECH_ACT}/2080-01-01#par_1`,
    čtečka: `${getAppBaseUrl()}${createStatutePath({ country: "cze", slug: CZECH_SLUG })}#par_1`,
    jinde: "https://laws.example/eli/xx/2090/1",
    unie: `${EU_ACT}/art_6/par_1/pnt_f`,
    příloha: `${EU_ACT}#anx_IV`,
    odůvodnění: `${EU_ACT}#rct_47`,
  };
  const entries = Object.entries(addresses);
  const book = await importBook(
    entries.map(([text]) => text),
    "2091-06-01",
    actProvisionsReaderFor(legislationDb),
    entries.map(([text, address], index) => ({
      blockId: `b-${String(index)}`,
      blockAnchorId: `b-${String(index)}`,
      startOffset: 0,
      endOffset: text.length,
      line: index + 1,
      text,
      target: { type: "address", address },
    })),
  );
  const listed = await listCitations(book);
  expect(
    Object.fromEntries(
      Object.entries(listed).map(([text, { opens }]) => [text, opens]),
    ),
  ).toEqual({
    den: [CZECH_ACT, "2092-01-01"],
    kniha: [CZECH_ACT, "2090-01-01"],
    chybí: null,
    dříve: null,
    čtečka: [CZECH_ACT, "2090-01-01"],
    jinde: null,
    unie: null,
    příloha: null,
    odůvodnění: null,
  });
  expect(listed["dříve"]?.sourceUrl).toBe(addresses["dříve"]);
  expect(listed.jinde?.sourceUrl).toBe(addresses["jinde"]);
  // The page built for the act leads to an article alone, or to the act.
  expect(listed.unie?.sourceUrl).toBe(addresses["unie"]);
  expect(listed["příloha"]?.sourceUrl).toBe(addresses["příloha"]);
  expect(listed["odůvodnění"]?.sourceUrl).toBe(addresses["odůvodnění"]);
});

test("an act its source does not let be published opens nothing", async () => {
  const book = await importBook(
    ["Viz § 1 zákona č. 56/2090 Sb.", "Viz zákon č. 56/2090 Sb."],
    "2091-06-01",
  );
  expect(
    Object.values(await listCitations(book)).map(({ opens }) => opens),
  ).toEqual([null, null]);
});
