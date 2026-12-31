import { panic } from "better-result";
import { afterEach, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";

import {
  EMPTY_AST,
  type IngestionResult,
  type RawIngestionResult,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { DECISION_JUDGE_ROLE } from "@stll/case-law-ingestion-core/judges-consts";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawDecisionFallbackIdentities,
  caseLawDecisions,
  caseLawJudges,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import { redactCaseLawDecision } from "@/api/handlers/case-law/erasure";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import {
  PROCESS_DECISION_KEPT,
  PROCESS_DECISION_STATUS,
} from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import { matchCzechDeclinedName } from "@/api/handlers/case-law/judges/czech-declined-name";
import { judgeNameKey } from "@/api/handlers/case-law/judges/judge-name";
import type { SafeId } from "@/api/lib/branded-types";
import { createSafeId } from "@/api/lib/branded-types";
import { runExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { preserveRemovalFingerprintTx } from "@/api/lib/case-law/decision-storage-identity";
import {
  absentDecisionTextFields,
  presentTextField,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import type { DecisionStorageIdentity } from "@/api/lib/case-law/fallback-decision-identity";
import { corpusContentHash } from "@/api/lib/legal-search/corpus-content-hash";
import { caseLawCanonicalPayload } from "@/api/lib/legal-search/decision-payload";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  testTransaction,
  transactionScopedDb,
} from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

// Each case closes its own PGlite instance. Release its Wasm heap before
// the next case opens another full database in the same process.
afterEach(() => {
  Bun.gc(true);
});

const OBSERVATIONS = ["textless", "weak-full", "ecli", "sheet"] as const;
const INITIAL_STATES = [
  "empty",
  "legacy-textless",
  "legacy-full",
  "legacy-unhashed-full",
] as const;
type Observation = (typeof OBSERVATIONS)[number];
const observation = (type: Observation) =>
  plainTextIngestionResult({
    caseNumber: "104 C 16/2024",
    court: "Okresní soud v Chrudimi",
    country: "CZE",
    language: "cs",
    ecli: type === "ecli" ? "ECLI:CZ:OSCR:2025:104.C.16.2024.1" : undefined,
    sheetNumber: type === "sheet" ? "28" : undefined,
    fulltext: type === "textless" ? "" : "Výrok rozhodnutí.",
    rawHash: type,
    metadata: {},
    documentAst: EMPTY_AST,
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
  });
const sequence = fc.array(fc.constantFrom(...OBSERVATIONS), {
  minLength: 2,
  maxLength: 3,
});
const exhaustiveSequences = OBSERVATIONS.flatMap((first) =>
  OBSERVATIONS.flatMap((second) => [
    [first, second],
    ...OBSERVATIONS.map((third) => [first, second, third]),
  ]),
);
const examples: [(typeof INITIAL_STATES)[number], Observation[]][] = [
  ["legacy-full", ["ecli", "weak-full"]],
  ...INITIAL_STATES.flatMap((initial) =>
    exhaustiveSequences.map(
      (steps) =>
        [initial, steps] satisfies [
          (typeof INITIAL_STATES)[number],
          Observation[],
        ],
    ),
  ),
];

test(
  "all compatible fallback observation orders preserve the original publication UUID",
  async () => {
    const client = await createTestPglite();
    const db = drizzle({
      client,
      relations: { ...relations, ...authRelationsPart },
    });
    const scopedDb: ScopedDb = async (callback) =>
      await db.transaction(async (tx) => await callback(testTransaction(tx)));
    try {
      await assertProperty(
        "all compatible fallback observation orders preserve the original publication UUID",
        fc.property(
          fc.constantFrom(...INITIAL_STATES),
          sequence,
          async (initial, steps) => {
            const sourceId = createSafeId<"caseLawSource">();
            await db.insert(caseLawSources).values({
              id: sourceId,
              adapterKey: `sequence-${sourceId}`,
              name: "Publication sequence fixture",
            });
            let originalId: SafeId<"caseLawDecision"> | undefined;
            let documentSeen =
              initial === "legacy-full" || initial === "legacy-unhashed-full";
            const strongKinds = new Set<Observation>();
            if (initial !== "empty") {
              const input = observation(
                documentSeen ? "weak-full" : "textless",
              );
              originalId = createSafeId<"caseLawDecision">();
              await db.insert(caseLawDecisions).values({
                ...input,
                id: originalId,
                sourceId,
                fulltext: input.fulltext || null,
                contentHash:
                  initial === "legacy-full"
                    ? corpusContentHash(caseLawCanonicalPayload(input).unwrap())
                    : null,
              });
            }
            let order = 0n;
            for (const step of steps) {
              // db-await-in-loop: each observation must see the preceding committed transition.
              const outcome = (
                await processDecision({
                  input: observation(step),
                  scopedDb,
                  sourceId,
                  corpus: {
                    mode: "off",
                    transfer: {
                      layout: "packs",
                      writeObjects: refuseObjectWrites,
                      putPacks: () =>
                        panic("Off-mode sequences must not transfer documents"),
                    },
                  },
                  observationOrder: ++order,
                  observedAt: new Date("2026-10-29T08:00:00Z"),
                })
              ).unwrap();
              expect(outcome.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
              // db-await-in-loop: assert durability after every transition, not just the final state.
              const rows = await db
                .select({
                  id: caseLawDecisions.id,
                  text: caseLawDecisions.fulltext,
                  identityKey: caseLawDecisions.fallbackIdentityKey,
                  documentHash: caseLawDecisions.fallbackDocumentHash,
                  publicationHash: caseLawDecisions.fallbackPublicationHash,
                })
                .from(caseLawDecisions)
                .where(eq(caseLawDecisions.sourceId, sourceId));
              expect(rows).toHaveLength(1);
              const row = rows.at(0) ?? panic("The publication disappeared");
              originalId ??= row.id;
              expect(row.id).toBe(originalId);
              documentSeen ||= step !== "textless";
              if (documentSeen) {
                expect(row.text).toBe("Výrok rozhodnutí.");
                expect(row.documentHash).not.toBeNull();
              }
              expect(row.publicationHash).not.toBeNull();
              if (step === "ecli" || step === "sheet") {
                strongKinds.add(step);
              }
              // db-await-in-loop: aliases must be durable on the original UUID after every transition.
              const aliases = await db
                .select({
                  key: caseLawDecisionFallbackIdentities.identityKey,
                  id: caseLawDecisionFallbackIdentities.decisionId,
                })
                .from(caseLawDecisionFallbackIdentities)
                .where(
                  eq(caseLawDecisionFallbackIdentities.sourceId, sourceId),
                );
              expect(aliases).toHaveLength(strongKinds.size);
              const expectedOwnerId = originalId;
              expect(
                aliases.every((alias) => alias.id === expectedOwnerId),
              ).toBe(true);
              if (row.identityKey !== null) {
                expect(
                  aliases.some((alias) => alias.key === row.identityKey),
                ).toBe(true);
              }
            }
          },
        ),
        { examples, numRuns: examples.length + 32 },
      );
    } finally {
      await client.close();
    }
  },
  propertyTestTimeout(120_000),
);

test("legacy inline fulltext without persisted proof is adopted before sibling insertion", async () => {
  const client = await createTestPglite();
  const db = drizzle({
    client,
    relations: { ...relations, ...authRelationsPart },
  });
  const scopedDb: ScopedDb = async (callback) =>
    await db.transaction(async (tx) => await callback(testTransaction(tx)));
  const sourceId = createSafeId<"caseLawSource">();
  const originalId = createSafeId<"caseLawDecision">();
  const input = observation("weak-full");
  const ingest = async (fulltext: string, observationOrder: bigint) =>
    (
      await processDecision({
        input: plainTextIngestionResult({
          ...input,
          fulltext,
          rawHash: fulltext,
        }),
        scopedDb,
        sourceId,
        corpus: {
          mode: "off",
          transfer: {
            layout: "packs",
            writeObjects: refuseObjectWrites,
            putPacks: () => panic("Inline fixture must not transfer documents"),
          },
        },
        observationOrder,
        observedAt: new Date("2026-10-29T08:00:00Z"),
      })
    ).unwrap();
  const stored = async () =>
    await db
      .select()
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceId, sourceId));
  try {
    await db.insert(caseLawSources).values({
      id: sourceId,
      adapterKey: `legacy-${sourceId}`,
      name: "Legacy inline fixture",
    });
    // Recreate the expansion constraint only inside this isolated contract fixture.
    await db.execute(sql`CREATE UNIQUE INDEX case_law_decisions_source_case_lang_null_idx
      ON case_law_decisions (source_id, case_number, language) WHERE source_document_id IS NULL`);
    await db
      .insert(caseLawDecisions)
      .values({ ...input, id: originalId, sourceId, contentHash: null });
    const before = (await stored()).at(0) ?? panic("Legacy row missing");
    expect(before.fulltext).toBe("Výrok rozhodnutí.");
    expect(before.contentHash).toBeNull();
    expect(before.fallbackIdentityKey).toBeNull();
    expect(before.fallbackCohortKey).toBeNull();
    expect(before.fallbackPublicationHash).toBeNull();
    expect(before.fallbackContentHash).toBeNull();
    expect(before.fallbackDocumentHash).toBeNull();
    // Keep the old unique index: an accidental insert must fail here.
    expect((await ingest(input.fulltext ?? "", 1n)).status).toBe(
      PROCESS_DECISION_STATUS.COMPLETE,
    );
    const adopted = await stored();
    expect(adopted).toHaveLength(1);
    const row = adopted.at(0) ?? panic("Adopted row missing");
    expect(row.id).toBe(originalId);
    expect(row.fallbackIdentityKey).toBeNull();
    expect(row.fallbackCohortKey).not.toBeNull();
    expect(row.fallbackPublicationHash).not.toBeNull();
    expect(row.fallbackContentHash).not.toBeNull();
    expect(row.fallbackDocumentHash).toBe(
      corpusContentHash(caseLawCanonicalPayload(input).unwrap()),
    );
    // Different weak documents are siblings once the contract release removes the docket index.
    await db.execute(
      sql`DROP INDEX case_law_decisions_source_case_lang_null_idx`,
    );
    expect((await ingest("Výrok druhého rozhodnutí.", 2n)).status).toBe(
      PROCESS_DECISION_STATUS.COMPLETE,
    );
    const siblings = await stored();
    expect(siblings).toHaveLength(2);
    expect(siblings.find(({ id }) => id === originalId)?.fulltext).toBe(
      input.fulltext,
    );
    expect(
      siblings.find(({ fulltext }) => fulltext === "Výrok druhého rozhodnutí.")
        ?.id,
    ).not.toBe(originalId);
  } finally {
    await client.close();
  }
});

const SIBLING_KINDS = ["same-text-conflicting-ecli", "different-text"] as const;
const siblingSequences = [0, 1].flatMap((first) =>
  [0, 1].flatMap((second) => [
    [first, second],
    ...[0, 1].map((third) => [first, second, third]),
  ]),
);
const SIBLING_STARTS = [
  "empty",
  "legacy-full",
  "legacy-unhashed-full",
] as const;
const siblingExamples: [
  (typeof SIBLING_KINDS)[number],
  (typeof SIBLING_STARTS)[number],
  number[],
][] = SIBLING_KINDS.flatMap((kind) =>
  SIBLING_STARTS.flatMap((legacy) =>
    siblingSequences.map(
      (steps) =>
        [kind, legacy, steps] satisfies [
          (typeof SIBLING_KINDS)[number],
          (typeof SIBLING_STARTS)[number],
          number[],
        ],
    ),
  ),
);

test(
  "generated fallback sequences preserve contradictory and different-document siblings",
  async () => {
    const client = await createTestPglite();
    const db = drizzle({
      client,
      relations: { ...relations, ...authRelationsPart },
    });
    const scopedDb: ScopedDb = async (callback) =>
      await db.transaction(async (tx) => await callback(testTransaction(tx)));
    try {
      await assertProperty(
        "generated fallback sequences preserve contradictory and different-document siblings",
        fc.property(
          fc.constantFrom(...SIBLING_KINDS),
          fc.constantFrom(...SIBLING_STARTS),
          fc.array(fc.integer({ min: 0, max: 1 }), {
            minLength: 2,
            maxLength: 3,
          }),
          async (kind, legacy, steps) => {
            const sourceId = createSafeId<"caseLawSource">();
            await db.insert(caseLawSources).values({
              id: sourceId,
              adapterKey: `siblings-${sourceId}`,
              name: "Sibling sequence fixture",
            });
            const first = observation(
              kind === "different-text" ? "weak-full" : "ecli",
            );
            const second = plainTextIngestionResult({
              ...first,
              fulltext:
                kind === "different-text"
                  ? "Výrok druhého rozhodnutí."
                  : first.fulltext,
              ecli:
                kind === "different-text"
                  ? undefined
                  : "ECLI:CZ:OSCR:2025:104.C.16.2024.2",
              rawHash: "second-publication",
            });
            const publications = [first, second];
            const ids = new Map<number, SafeId<"caseLawDecision">>();
            if (legacy !== "empty") {
              const id = createSafeId<"caseLawDecision">();
              await db.insert(caseLawDecisions).values({
                ...first,
                id,
                sourceId,
                contentHash:
                  legacy === "legacy-full"
                    ? corpusContentHash(caseLawCanonicalPayload(first).unwrap())
                    : null,
              });
              ids.set(0, id);
            }
            let order = 0n;
            for (const step of steps) {
              const input =
                publications.at(step) ??
                panic("Generated publication index is invalid");
              // db-await-in-loop: observations and their invariants require committed sequence order.
              const outcome = (
                await processDecision({
                  input,
                  scopedDb,
                  sourceId,
                  corpus: {
                    mode: "off",
                    transfer: {
                      layout: "packs",
                      writeObjects: refuseObjectWrites,
                      putPacks: () =>
                        panic("Off-mode sequences must not transfer documents"),
                    },
                  },
                  observationOrder: ++order,
                  observedAt: new Date("2026-10-29T08:00:00Z"),
                })
              ).unwrap();
              expect(outcome.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
              // db-await-in-loop: inspect every persisted intermediate state.
              const rows = await db
                .select({
                  id: caseLawDecisions.id,
                  text: caseLawDecisions.fulltext,
                  ecli: caseLawDecisions.ecli,
                })
                .from(caseLawDecisions)
                .where(eq(caseLawDecisions.sourceId, sourceId));
              const row =
                rows.find((candidate) =>
                  kind === "different-text"
                    ? candidate.text === input.fulltext
                    : candidate.ecli === input.ecli,
                ) ?? panic("A stated sibling was lost");
              const previous = ids.get(step);
              if (previous === undefined) {
                ids.set(step, row.id);
              } else {
                expect(row.id).toBe(previous);
              }
              expect(rows).toHaveLength(ids.size);
              expect(new Set(rows.map((candidate) => candidate.id)).size).toBe(
                ids.size,
              );
              for (const [member, id] of ids) {
                const published =
                  publications.at(member) ?? panic("Missing published member");
                expect(
                  rows.find((candidate) => candidate.id === id)?.text,
                ).toBe(published.fulltext);
              }
            }
          },
        ),
        { examples: siblingExamples, numRuns: siblingExamples.length + 32 },
      );
    } finally {
      await client.close();
    }
  },
  propertyTestTimeout(120_000),
);

const removalDatabase = async () => {
  const client = await createTestPglite();
  const db = drizzle({
    client,
    relations: { ...relations, ...authRelationsPart },
  });
  const scopedDb = transactionScopedDb(db);
  const source = async () => {
    const sourceId = createSafeId<"caseLawSource">();
    await db.insert(caseLawSources).values({
      id: sourceId,
      adapterKey: `publication-${sourceId}`,
      name: "Rozhodnutí okresního soudu",
    });
    let order = 0n;
    const crawl = async (input: IngestionResult) =>
      (
        await processDecision({
          input,
          sourceId,
          scopedDb,
          corpus: {
            mode: "off",
            transfer: {
              layout: "packs",
              writeObjects: refuseObjectWrites,
              putPacks: () =>
                panic("Inline publications require no object transfer"),
            },
          },
          observationOrder: ++order,
          observedAt: new Date("2026-10-29T08:00:00Z"),
        })
      ).unwrap();
    const rows = async () =>
      await db
        .select()
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, sourceId));
    return { sourceId, crawl, rows };
  };
  return { client, db, source, scopedDb };
};

type PublicationFields = Extract<
  DecisionStorageIdentity,
  { type: "content" }
>["publicationFields"];
type EvidenceKey =
  | Exclude<keyof PublicationFields, "evidence">
  | keyof PublicationFields["evidence"]
  | "textFields";
const optionalEvidence = {
  identifiers: [
    { type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER, value: "104 C 16/2024" },
  ],
  decisionDate: "2025-03-19",
  decisionType: "Usnesení",
  sheetNumber: "28",
  ecli: "ECLI:CZ:OSCR:2025:104.C.16.2024.1",
  judges: [
    {
      role: DECISION_JUDGE_ROLE.PANEL_MEMBER,
      nameAsPrinted: "Senát B",
    },
  ],
  documentUrl: "https://rozhodnuti.justice.cz/104/16.pdf",
  sourceUrl: "https://rozhodnuti.justice.cz/104/16",
  metadata: { heading: "O nákladech řízení" },
  textFields: {
    ...observation("textless").textFields,
    summary: presentTextField("Návrh se zamítá."),
  },
} satisfies Required<Pick<RawIngestionResult, EvidenceKey>>;
const evidenceKeys = Object.keys(optionalEvidence);
const evidenceCases = [
  [],
  evidenceKeys,
  ...evidenceKeys.flatMap((field) => [
    [field],
    evidenceKeys.filter((other) => other !== field),
  ]),
];

const declined = (czechDeclinedName: string) => [
  { role: DECISION_JUDGE_ROLE.PANEL_MEMBER, czechDeclinedName },
];
const roster = ["Jan Modřín", "Jan Lipan", "Jana Lipanová"].map((fullName) => ({
  fullName,
  nameKey: judgeNameKey(fullName),
}));
const rosters = [
  [],
  undefined,
  optionalEvidence.judges,
  declined("Jana Modřína"),
  declined("Jana Skalníka"),
  declined("Jana Lipana"),
  [{ role: DECISION_JUDGE_ROLE.PANEL_MEMBER, nameAsPrinted: "A".repeat(1024) }],
];

// timeout: each field combination runs the crawl and reconstruction in separate transactions.
test("removed publications settle on recrawl and admit distinct proof across stored rosters", async () => {
  const { client, db, source, scopedDb } = await removalDatabase();
  const objects = startFakeS3();
  try {
    expect(
      ["Jana Modřína", "Jana Skalníka", "Jana Lipana"].map(
        (name) => matchCzechDeclinedName(name, roster).type,
      ),
    ).toEqual(["matched", "unmatched", "ambiguous"]);
    await db.insert(caseLawJudges).values(
      roster.map((judge) => ({
        ...judge,
        id: createSafeId<"caseLawJudge">(),
        country: "CZE",
        court: observation("textless").court,
      })),
    );
    const cases = [
      ...rosters.flatMap((judges) =>
        [[], ...evidenceKeys.map((key) => [key]), evidenceKeys].map(
          (fields) => ({ kind: "textless" as const, fields, judges }),
        ),
      ),
      ...evidenceCases.flatMap((fields) =>
        (["weak-full", "textless"] as const).map((kind) => ({
          kind,
          fields,
          judges: fields.includes("judges")
            ? optionalEvidence.judges
            : undefined,
        })),
      ),
    ];
    const check = async ({ kind, fields, judges }: (typeof cases)[number]) => {
      const input = plainTextIngestionResult({
        ...observation(kind),
        ...Object.fromEntries(
          Object.entries(optionalEvidence).filter(([key]) =>
            fields.includes(key),
          ),
        ),
        judges,
      });
      const { crawl, rows } = await source();
      expect((await crawl(input)).status).toBe(
        PROCESS_DECISION_STATUS.COMPLETE,
      );
      const [stored] = await rows();
      if (!stored) {
        panic("Missing crawled publication");
      }
      const {
        fallbackContentHash,
        fallbackDocumentHash,
        fallbackPublicationHash,
      } = stored;
      expect(fallbackPublicationHash).not.toBeNull();
      await runExclusiveCitationGraphTransaction(scopedDb, async (tx) => {
        const [legacy] = await tx
          .update(caseLawDecisions)
          .set({
            fallbackContentHash: null,
            fallbackDocumentHash: null,
            fallbackPublicationHash: null,
          })
          .where(eq(caseLawDecisions.id, stored.id))
          .returning();
        if (!legacy) {
          panic("Missing legacy publication");
        }
        await preserveRemovalFingerprintTx(tx, legacy);
      });
      (
        await redactCaseLawDecision({
          decisionId: stored.id,
          scopedDb,
          reason: "import_rollback",
        })
      ).unwrap();
      expect(await crawl(input), fields.join(",")).toMatchObject({
        kept: PROCESS_DECISION_KEPT.TAKEN_DOWN,
        inserted: false,
      });
      const removed = await rows();
      expect(removed).toHaveLength(1);
      expect(removed.at(0)).toMatchObject({
        fallbackContentHash: kind === "textless" ? null : fallbackContentHash,
        fallbackDocumentHash,
        fallbackPublicationHash,
      });
      if (stored.fallbackIdentityKey === null) {
        const different = plainTextIngestionResult({
          ...input,
          fulltext: "Další výrok.",
          rawHash: "other",
        });
        expect((await crawl(different)).inserted).toBe(true);
        expect(await rows()).toHaveLength(2);
      }
    };
    for (const entry of cases) {
      // db-await-in-loop: each case owns a separate source on one client.
      await check(entry);
    }
  } finally {
    objects.stop();
    await client.close();
  }
}, 120_000);

test.each(["saved", "legacy"] as const)(
  "a %s textless observation admits a different publication proof",
  async (claim) => {
    const { client, source, db, scopedDb } = await removalDatabase();
    const objects = startFakeS3();
    try {
      const { crawl, rows } = await source();
      const input = plainTextIngestionResult({
        ...observation("textless"),
        decisionDate: "2025-03-19",
        judges: [],
      });
      expect((await crawl(input)).inserted).toBe(true);
      const original =
        (await rows()).at(0) ?? panic("Missing original publication");
      if (claim === "legacy") {
        await db
          .update(caseLawDecisions)
          .set({
            fallbackContentHash: null,
            fallbackCohortKey: null,
            fallbackPublicationHash: null,
          })
          .where(eq(caseLawDecisions.id, original.id));
      }
      (
        await redactCaseLawDecision({
          decisionId: original.id,
          scopedDb,
          reason: "import_rollback",
        })
      ).unwrap();
      const different = plainTextIngestionResult({
        ...input,
        ...(claim === "saved"
          ? { judges: optionalEvidence.judges }
          : { decisionDate: "2025-03-20" }),
      });
      expect((await crawl(different)).inserted).toBe(true);
      expect(await crawl(input)).toMatchObject({
        kept: PROCESS_DECISION_KEPT.TAKEN_DOWN,
        inserted: false,
      });
      expect(await rows()).toHaveLength(2);
    } finally {
      objects.stop();
      await client.close();
    }
  },
);

test.each(["distinct", "claimed", "claimed before indexing"] as const)(
  "removal of a weak publication keeps its %s sibling independent on recrawl",
  async (sibling) => {
    const { client, db, source, scopedDb } = await removalDatabase();
    const objects = startFakeS3();
    try {
      const { crawl, rows, sourceId } = await source();
      const input = observation("weak-full");
      expect((await crawl(input)).inserted).toBe(true);
      const [original] = await rows();
      if (!original) {
        panic("Missing original publication");
      }
      const decisionId =
        sibling === "distinct"
          ? original.id
          : createSafeId<"caseLawDecision">();
      if (sibling === "claimed before indexing") {
        await db.execute(
          sql`DROP INDEX case_law_decisions_source_fallback_content_idx`,
        );
      }
      if (sibling !== "distinct") {
        await db.insert(caseLawDecisions).values({
          ...input,
          court: original.court,
          courtId: original.courtId,
          sourceId,
          id: decisionId,
        });
      }
      (
        await redactCaseLawDecision({
          decisionId,
          scopedDb,
          reason: "import_rollback",
        })
      ).unwrap();
      const removed = (await rows()).find(({ id }) => id === decisionId);
      expect(removed).toMatchObject({
        fulltext: null,
        fallbackContentHash:
          sibling === "distinct" ? original.fallbackContentHash : null,
        fallbackDocumentHash: original.fallbackDocumentHash,
      });
      expect(removed?.redactedAt).toBeInstanceOf(Date);
      if (sibling === "distinct") {
        const other = plainTextIngestionResult({
          ...input,
          fulltext: "Usnesení o nákladech řízení.",
          rawHash: "náklady",
        });
        expect(await crawl(other)).toMatchObject({
          status: PROCESS_DECISION_STATUS.COMPLETE,
          inserted: true,
        });
        expect(await crawl(input)).toMatchObject({
          status: PROCESS_DECISION_STATUS.COMPLETE,
          kept: PROCESS_DECISION_KEPT.TAKEN_DOWN,
        });
        expect(
          (await rows()).find(({ id }) => id !== decisionId)?.fulltext,
        ).toBe(other.fulltext);
      } else {
        expect(await crawl(input)).toMatchObject({
          status: PROCESS_DECISION_STATUS.COMPLETE,
          inserted: false,
          kept: PROCESS_DECISION_KEPT.OBSERVATION,
        });
        expect(
          (await rows()).find(({ id }) => id === original.id)
            ?.fallbackContentHash,
        ).toBe(original.fallbackContentHash);
      }
      const after = await rows();
      expect(after).toHaveLength(2);
      expect(after.find(({ id }) => id === decisionId)).toEqual(removed);
    } finally {
      objects.stop();
      await client.close();
    }
  },
);
