import { afterAll, beforeAll, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";

import type { DocumentAst } from "@stll/legal-ast/document-ast";

import { legislationDocuments, legislationSources } from "@/api/db/schema";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type {
  LegislationReadDb,
  LegislationReadTransaction,
} from "@/api/lib/legislation-public-read-db";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

import { actProvisionsReaderFor } from "./act-provisions";
import { extractLibraryRevisionCitations } from "./extract-citations";

const ELI = "https://www.e-sbirka.cz/eli/cz/sb/2090/12";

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
  blocks: anchors.map((anchorId, index) => ({
    id: `b-${String(index)}`,
    anchorId,
    type: "paragraph",
    inlines: [{ type: "text", text: "Invented provision." }],
    plainText: "Invented provision.",
  })),
});

let client: Awaited<ReturnType<typeof createTestPglite>>;
let legislationDb: LegislationReadDb;

beforeAll(async () => {
  client = await createTestPglite();
  const db = drizzle({ client });
  const sourceId = createSafeId<"legislationSource">();
  await db.insert(legislationSources).values({
    id: sourceId,
    adapterKey: "act-provisions-test",
    name: "Act provisions test",
  });
  const version = (
    from: string,
    to: string | null,
    documentAst: DocumentAst | null,
  ) => ({
    sourceId,
    eli: ELI,
    title: "Invented act",
    fulltext: "Invented provision.",
    country: "CZE",
    language: "cs",
    documentType: "act",
    status: "current" as const,
    versionValidFrom: from,
    versionValidTo: to,
    expressionKind: "consolidation" as const,
    windowDisposition: "effective" as const,
    documentAst,
  });
  await db
    .insert(legislationDocuments)
    .values([
      version("2090-01-01", "2091-01-01", null),
      version("2091-01-01", "2092-01-01", wording(["par_1"])),
      version(
        "2092-01-01",
        "2094-01-01",
        wording(["par_1", "par_2-odst_3-pism_a"]),
      ),
      version("2094-01-01", null, asTestRaw<DocumentAst>({ blocks: "torn" })),
    ]);
  legislationDb = async (read) =>
    await withPublicLawReaderRole(
      db,
      async (tx) => await read(asTestRaw<LegislationReadTransaction>(tx)),
    );
});

afterAll(async () => {
  await client.close();
});

test("an act's provisions are those of its wording on the day, with what they sit under", async () => {
  const read = async (citedOn: string, eli = ELI) =>
    (
      await actProvisionsReaderFor(legislationDb)({
        eli,
        jurisdiction: "CZE",
        citedOn,
      })
    ).unwrap();
  expect(await read("2091-06-01")).toEqual({
    type: "provisions",
    anchors: new Set(["par_1"]),
  });
  expect(await read("2093-01-01")).toEqual({
    type: "provisions",
    anchors: new Set(["par_1", "par_2", "par_2-odst_3", "par_2-odst_3-pism_a"]),
  });
  expect(await read("2090-06-01")).toEqual({ type: "not_held" });
  expect(
    await read("2093-01-01", "https://www.e-sbirka.cz/eli/cz/sb/2090/13"),
  ).toEqual({
    type: "not_held",
  });
});

test("a book's reference is linked only to a provision the act has that day", async () => {
  const text = "Srov. § 1 a § 2 odst. 3.";
  const linked = async (editorialCutoffDate: string) =>
    (
      await extractLibraryRevisionCitations({
        sections: [
          {
            id: toSafeId<"librarySection">(
              "0198e331-e578-7000-8000-0000000003a1",
            ),
            sectionIndex: 0,
            slug: "section",
            title: "Section",
            blocks: wording(["b-1"]).blocks.map((block) => ({
              ...block,
              inlines: [{ type: "text" as const, text }],
              plainText: text,
            })),
            notes: [],
            scopeActEli: null,
          },
        ],
        workKind: "commentary",
        // The library stores the address without its host.
        workPrimaryActEli: "eli/cz/sb/2090/12",
        editionPrimaryActEliOverride: null,
        jurisdiction: "CZE",
        language: "cs",
        editorialCutoffDate,
        readActProvisions: actProvisionsReaderFor(legislationDb),
      })
    )
      .unwrap()
      .map(({ targetProvisionAnchor }) => targetProvisionAnchor);
  expect(await linked("2091-06-01")).toEqual(["par_1", null]);
  expect(await linked("2093-01-01")).toEqual(["par_1", "par_2-odst_3"]);
});

test("a text that is held but cannot be read is a failure, not an absent act", async () => {
  const torn = await actProvisionsReaderFor(legislationDb)({
    eli: ELI,
    jurisdiction: "CZE",
    citedOn: "2094-06-01",
  });
  expect(torn.isErr()).toBe(true);
});

test("a failed read is no answer about the act", async () => {
  const failed = await actProvisionsReaderFor(async () => {
    throw new TypeError("connection lost");
  })({ eli: ELI, jurisdiction: "CZE", citedOn: "2093-01-01" });
  expect(failed.isErr()).toBe(true);
});
