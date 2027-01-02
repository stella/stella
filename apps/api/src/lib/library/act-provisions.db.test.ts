import { afterAll, beforeAll, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";

import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { OBJECT_SIGN } from "@stll/legal-ast/inline";
import { textGapInline } from "@stll/legal-ast/text-gap";
import { Temporal } from "@stll/time";

import { legislationDocuments, legislationSources } from "@/api/db/schema";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import type {
  LegislationReadDb,
  LegislationReadTransaction,
} from "@/api/lib/legislation-public-read-db";
import { PG_DRIVER_ERROR } from "@/api/lib/observability/failure";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

import { actProvisionsReaderFor } from "./act-provisions";
import type { ActProvisions } from "./cited-acts";
import { extractLibraryRevisionCitations } from "./extract-citations";
import { nothingStated } from "./section-statements";

const ELI = "https://www.e-sbirka.cz/eli/cz/sb/2090/12";
const OTHER_ELI = "https://www.e-sbirka.cz/eli/cz/sb/2090/34";
const PART_ELI = "https://www.e-sbirka.cz/eli/cz/sb/2090/56";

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
    eli = ELI,
  ) => ({
    sourceId,
    eli,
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
  await db.insert(legislationDocuments).values([
    version("2090-01-01", "2091-01-01", null),
    version("2091-01-01", "2092-01-01", wording(["par_1"])),
    version(
      "2092-01-01",
      "2094-01-01",
      wording(["par_1", "par_2-odst_3-pism_a"]),
    ),
    version("2094-01-01", null, asTestRaw<DocumentAst>({ blocks: "torn" })),
    version("2090-01-01", null, wording(["par_1"]), OTHER_ELI),
    version(
      "2090-01-01",
      null,
      {
        ...wording([]),
        blocks: [
          {
            id: "part",
            anchorId: "cast_1",
            type: "heading",
            level: 2,
            inlines: [
              { type: "text", text: "Part one" },
              textGapInline({ kind: "missing-in-source-part" }),
            ],
            plainText: `Part one${OBJECT_SIGN}`,
          },
        ],
      },
      PART_ELI,
    ),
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

/** The provisions a read found, or the answer it gave instead. */
const anchorsIn = (answer: ActProvisions) =>
  answer.type === "provisions" ? answer.anchors : answer;

test("an act's provisions are those of its wording on the day, with what they sit under", async () => {
  const read = async (citedOn: string, eli = ELI) =>
    (
      await actProvisionsReaderFor(legislationDb)({
        eli,
        jurisdiction: "CZE",
        citedOn,
      })
    ).unwrap();
  expect(anchorsIn(await read("2091-06-01"))).toEqual(new Set(["par_1"]));
  expect(anchorsIn(await read("2093-01-01"))).toEqual(
    new Set(["par_1", "par_2", "par_2-odst_3", "par_2-odst_3-pism_a"]),
  );
  // Held as plain text, which does not mark its provisions.
  expect(await read("2090-06-01")).toEqual({ type: "unreadable" });
  expect(await read("2089-06-01")).toEqual({ type: "no_text_on_date" });
  expect(
    await read("2093-01-01", "https://www.e-sbirka.cz/eli/cz/sb/2090/13"),
  ).toEqual({
    type: "not_held",
  });
});

const bookOf = (texts: readonly string[]) => ({
  sections: [
    {
      id: toSafeId<"librarySection">("0198e331-e578-7000-8000-0000000003a1"),
      sectionIndex: 0,
      slug: "section",
      title: "Section",
      blocks: texts.map((text, index) => ({
        id: `b-${String(index)}`,
        anchorId: `b-${String(index)}`,
        type: "paragraph" as const,
        inlines: [{ type: "text" as const, text }],
        plainText: text,
      })),
      notes: [],
      stated: nothingStated(),
    },
  ],
  workKind: "commentary" as const,
  // The library stores the address without its host.
  workPrimaryActEli: "eli/cz/sb/2090/12",
  editionPrimaryActEliOverride: null,
  jurisdiction: "CZE",
  language: "cs",
});

test("a book's reference is linked only to a provision the act has that day", async () => {
  const text = "Srov. § 1 a § 2 odst. 3.";
  const linked = async (editorialCutoffDate: string) =>
    (
      await extractLibraryRevisionCitations({
        ...bookOf([text]),
        editorialCutoffDate,
        extractedAt: Temporal.Now.instant(),
        readActProvisions: actProvisionsReaderFor(legislationDb),
      })
    )
      .unwrap()
      .map(({ targetProvisionAnchor }) => targetProvisionAnchor);
  expect(await linked("2091-06-01")).toEqual(["par_1", null]);
  expect(await linked("2093-01-01")).toEqual(["par_1", "par_2-odst_3"]);
});

test("a text that is held but cannot be read says so, and is not an absent act", async () => {
  expect(
    (
      await actProvisionsReaderFor(legislationDb)({
        eli: ELI,
        jurisdiction: "CZE",
        citedOn: "2094-06-01",
      })
    ).unwrap(),
  ).toEqual({ type: "unreadable" });
});

test("an act whose text cannot be read leaves the other acts' links in place", async () => {
  const occurrences = (
    await extractLibraryRevisionCitations({
      ...bookOf([
        "Viz § 1 zákona č. 12/2090 Sb.",
        "Viz § 1 zákona č. 34/2090 Sb.",
      ]),
      editorialCutoffDate: "2094-06-01",
      extractedAt: Temporal.Now.instant(),
      readActProvisions: actProvisionsReaderFor(legislationDb),
    })
  ).unwrap();
  expect(
    occurrences.map(
      ({ targetEli, targetProvisionAnchor, resolutionStatus }) => [
        targetEli,
        targetProvisionAnchor,
        resolutionStatus,
      ],
    ),
  ).toEqual([
    ["eli/cz/sb/2090/12", "par_1", "unresolved"],
    ["eli/cz/sb/2090/34", "par_1", "resolved"],
  ]);
});

const connectionLost = () =>
  new DatabaseError({
    message: "Database query failed",
    cause: Object.assign(new Error("connection closed"), {
      code: PG_DRIVER_ERROR.CONNECTION_CLOSED,
    }),
  });

test("an act with a part missing leaves open whether it has a provision", async () => {
  const absenceIn = async (eli: string) => {
    const act = (
      await actProvisionsReaderFor(legislationDb)({
        eli,
        jurisdiction: "CZE",
        citedOn: "2091-06-01",
      })
    ).unwrap();
    return act.type === "provisions" ? act.absenceOf("par_9") : act.type;
  };
  expect(await absenceIn(PART_ELI)).toBe("unknown");
  expect(await absenceIn(OTHER_ELI)).toBe("absent");
});

test("a read that fails for the moment is made again", async () => {
  let failures = 2;
  const recovering: LegislationReadDb = async (read) => {
    if (failures > 0) {
      failures -= 1;
      throw connectionLost();
    }
    return await legislationDb(read);
  };
  const read = await actProvisionsReaderFor(recovering)({
    eli: ELI,
    jurisdiction: "CZE",
    citedOn: "2091-06-01",
  });
  expect(anchorsIn(read.unwrap())).toEqual(new Set(["par_1"]));
});

test("a read that keeps failing is no answer about the act", async () => {
  let attempts = 0;
  const failed = await actProvisionsReaderFor(async () => {
    attempts += 1;
    throw connectionLost();
  })({ eli: ELI, jurisdiction: "CZE", citedOn: "2093-01-01" });
  expect(failed.isErr()).toBe(true);
  expect(attempts).toBe(3);
});
