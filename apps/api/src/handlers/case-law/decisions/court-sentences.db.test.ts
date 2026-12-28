import { panic, Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as v from "valibot";

import {
  ADAPTER_KEYS,
  IMPORT_SOURCE_KEYS,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import { rejectionOf } from "@stll/property-testing/rejection";

import { databaseRelations } from "@/api/db/database-relations";
import {
  CASE_LAW_DECISION_ALIAS_PAIR_KIND,
  caseLawCourtSentences,
  caseLawDecisionAliases,
  caseLawDecisions,
  caseLawHeldDecisionAttachments,
  caseLawSources,
  corpusIndexGenerations,
  corpusIndexProjectionStates,
} from "@/api/db/schema";
import { readDecisionCourtSentences } from "@/api/handlers/case-law/decisions/court-sentences";
import { readDecisionHandler } from "@/api/handlers/case-law/decisions/get";
import {
  projectDecisionReader,
  readDecisionSuccessResponseSchema,
} from "@/api/handlers/case-law/decisions/read-response";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import { removeHeldAttachmentAtPublisher } from "@/api/handlers/case-law/ingestion/pipeline/held-decision-attachment";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import {
  caseLawPublicReadDb,
  type CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { COURT_SENTENCE_SOURCE_KEYS } from "@/api/lib/case-law/court-sentences-sql";
import { withRedistributableSubject } from "@/api/lib/case-law/public-subject";
import { SK_COURT_INDEX_DESCRIPTORS } from "@/api/lib/case-law/sk-court-index-sources";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { readCaseLawCourtSentences } from "@/api/lib/legal-search/corpus-index-projection-court-sentences";
import { advanceCorpusProjectionDesiredStateTx } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { HELD_DECISION_ATTACHMENTS } from "@/api/lib/legal-search/held-decision-attachment";
import { mirrorSourceRedistributionStep } from "@/api/lib/scheduler/tasks/case-law-source-redistribution-mirror";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";
import {
  buildSkNssSentences,
  skNssIndexEntry,
} from "@/api/tests/helpers/sk-nss-index-fixture";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

const GENERATION = "case_law_v10";
const ENTRY = skNssIndexEntry();
const { record: RECORD } = ENTRY;
const SENTENCES = RECORD.legalSentences.map(({ text }) => text);
const SENTENCE_TERMS =
  SK_COURT_INDEX_DESCRIPTORS[IMPORT_SOURCE_KEYS.SK_NSS_SENTENCES];

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof createDb>;
let portalSource: SafeId<"caseLawSource">;
let sentenceSource: SafeId<"caseLawSource">;
let decisionId: SafeId<"caseLawDecision">;
let order = 0;

const createDb = (pglite: typeof client) =>
  drizzle({ client: pglite, relations: databaseRelations });

// timeout: booting the full PGlite schema can exceed the default hook budget.
beforeAll(
  async () => {
    client = await createTestPglite();
    db = createDb(client);
  },
  { timeout: 120_000 },
);
afterAll(async () => await client.close());

const storeDecision = async (ecli: string) => {
  const id = createSafeId<"caseLawDecision">();
  await db.transaction(async (tx) => {
    await tx.insert(caseLawDecisions).values({
      id,
      sourceId: portalSource,
      sourceDocumentId: id,
      country: "SVK",
      language: "sk",
      court: "Najvyšší správny súd SR",
      caseNumber: RECORD.docket,
      decisionDate: RECORD.decisionDate,
      decisionType: RECORD.form,
      ecli,
      fulltext: "Rozhodnutie súdu.",
      contentHash: "a".repeat(64),
    });
    await advanceCorpusProjectionDesiredStateTx(testTransaction(tx), {
      family: "case_law",
      entityId: id,
    });
  });
  return id;
};

beforeEach(async () => {
  await db.execute(
    sql`TRUNCATE TABLE case_law_sources, case_law_decisions, corpus_index_generations CASCADE`,
  );
  portalSource = createSafeId<"caseLawSource">();
  sentenceSource = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values([
    {
      id: portalSource,
      adapterKey: ADAPTER_KEYS.SK_COURTS,
      name: "Portal",
      descriptor: SENTENCE_TERMS,
    },
    {
      id: sentenceSource,
      adapterKey: IMPORT_SOURCE_KEYS.SK_NSS_SENTENCES,
      name: "Sentences",
      descriptor: SENTENCE_TERMS,
    },
  ]);
  await db.insert(corpusIndexGenerations).values({
    family: "case_law",
    generation: GENERATION,
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(
      CORPUS_INDEX_MANIFESTS[GENERATION],
    ),
    status: "building",
  });
  decisionId = await storeDecision(RECORD.ecli);
});

const corpus = {
  mode: "off",
  transfer: {
    layout: "packs",
    writeObjects: refuseObjectWrites,
    putPacks: () => panic("The fixture must not transfer corpus packs"),
  },
} satisfies CaseLawCorpusDependencies;

const attachSentences = async () => {
  order += 1;
  (
    await processDecision({
      input: buildSkNssSentences(ENTRY),
      sourceId: sentenceSource,
      scopedDb: createIngestionRoleScopedDb(db),
      observedAt: new Date(Date.UTC(2026, 11, 22, 10, 0, order)),
      observationOrder: BigInt(order),
      corpus,
      heldDecisionPayloadWriter: async () =>
        await Promise.resolve(Result.ok("raw/sentences")),
    })
  ).unwrap();
};

const attachment = async () =>
  (await db.select().from(caseLawHeldDecisionAttachments)).at(0) ??
  panic("The sentences must be attached");

const setTerms = async (
  sourceId: SafeId<"caseLawSource">,
  terms: { allowsRedistribution: boolean },
) => {
  await db
    .update(caseLawSources)
    .set({ descriptor: { ...SENTENCE_TERMS, ...terms } })
    .where(eq(caseLawSources.id, sourceId));
};

const viewHosts = async () =>
  (
    await withPublicLawReaderRole(
      db,
      async (tx) =>
        await tx
          .select({ host: caseLawCourtSentences.hostDecisionId })
          .from(caseLawCourtSentences),
    )
  ).map(({ host }) => host);

const publicDb = Object.assign(
  async <T>(read: (tx: CaseLawPublicReadTransaction) => Promise<T>) =>
    await withPublicLawReaderRole(
      db,
      async (tx) => await read(asTestRaw<CaseLawPublicReadTransaction>(tx)),
    ),
  caseLawPublicReadDb,
);

const read = async (id = decisionId) => {
  const decision = await withRedistributableSubject(
    publicDb,
    "pages",
    { kind: "id", id },
    async (subject) => await readDecisionHandler({ subject }),
  );
  if (decision === null || !("bodySource" in decision)) {
    return panic("Expected a visible decision");
  }
  return v.parse(
    readDecisionSuccessResponseSchema,
    projectDecisionReader(decision),
  );
};

const searched = async (id = decisionId) => {
  const texts = await db.transaction(
    async (tx) =>
      await readCaseLawCourtSentences(testTransaction(tx), [
        { id, jurisdiction: "SVK" },
      ]),
  );
  return texts.get(id);
};

const fingerprint = async (id = decisionId) =>
  (
    await db
      .select({ value: corpusIndexProjectionStates.desiredFingerprint })
      .from(corpusIndexProjectionStates)
      .where(eq(corpusIndexProjectionStates.entityId, id))
  ).at(0)?.value;

const mirrorUntilIdle = async () => {
  let cursor: string | null = null;
  let hosts = 0;
  const step = async (
    at: string | null,
  ): ReturnType<typeof mirrorSourceRedistributionStep> =>
    await db.transaction(
      async (tx) =>
        await mirrorSourceRedistributionStep(testTransaction(tx), at, 250),
    );
  for (let steps = 0; steps < 30; steps += 1) {
    const next = await step(cursor);
    hosts += next.derivedSentenceHosts;
    if (next.phase === "idle") {
      return hosts;
    }
    cursor = next.walk === null ? null : JSON.stringify(next.walk);
  }
  return panic("The redistribution mirror did not settle");
};

test("the sources of court sentences are the companion sources", () => {
  expect(
    Object.entries(HELD_DECISION_ATTACHMENTS).flatMap(([key, declaration]) =>
      declaration.recordKind === "companion" ? [key] : [],
    ),
  ).toEqual([...COURT_SENTENCE_SOURCE_KEYS]);
});

test("the reader names the court's sentences apart from the decision's own fields", async () => {
  const before = await read();
  expect(before).not.toHaveProperty("courtLegalSentences");

  await attachSentences();
  const { courtLegalSentences, ...decision } = await read();
  expect(courtLegalSentences).toEqual([
    {
      source: {
        name: SENTENCE_TERMS.attribution,
        url: (await attachment()).sourceUrl,
      },
      retrievedAt: (await attachment()).observedAt.toISOString(),
      allowsDerivedAi: true,
      sentences: RECORD.legalSentences.map(({ source, text }) => ({
        kind: source === "court-index-decision" ? "decision" : "collection",
        text,
      })),
      keywords: RECORD.keywords.values,
    },
  ]);
  expect(decision.textFields).toEqual(before.textFields);
  expect(decision.headnote).toEqual(before.headnote);
  for (const text of SENTENCES) {
    expect(JSON.stringify(decision)).not.toContain(text);
  }
});

test("either source withholding redistribution hides the sentences everywhere", async () => {
  await attachSentences();
  for (const sourceId of [sentenceSource, portalSource]) {
    await setTerms(sourceId, { allowsRedistribution: false });
    expect(await viewHosts()).toEqual([]);
    expect(await searched()).toEqual([]);
    await setTerms(sourceId, { allowsRedistribution: true });
    expect(await viewHosts()).toEqual([decisionId]);
    expect(await searched()).toEqual(SENTENCES);
  }
});

test("a search document follows its sentences: attached, withheld, allowed again, removed", async () => {
  await attachSentences();
  const withSentences = await fingerprint();
  expect(withSentences).toBeDefined();
  // The changes below are the sentence source's alone.
  await mirrorUntilIdle();

  await setTerms(sentenceSource, { allowsRedistribution: false });
  expect(await mirrorUntilIdle()).toBe(1);
  const without = await fingerprint();
  expect(without).not.toBe(withSentences);
  expect(await read()).not.toHaveProperty("courtLegalSentences");

  await setTerms(sentenceSource, { allowsRedistribution: true });
  expect(await mirrorUntilIdle()).toBe(1);
  expect(await fingerprint()).toBe(withSentences);

  await removeHeldAttachmentAtPublisher({
    scopedDb: createIngestionRoleScopedDb(db),
    sourceId: sentenceSource,
    sourceDocumentId: (await attachment()).sourceDocumentId,
  });
  expect(await fingerprint()).toBe(without);
  expect(await searched()).toEqual([]);
  expect(await read()).not.toHaveProperty("courtLegalSentences");
});

test("a record attached to a retired copy answers for the decision it was retired into", async () => {
  await attachSentences();
  const canonical = await storeDecision(`${RECORD.ecli.slice(0, -1)}2`);
  await db.insert(caseLawDecisionAliases).values({
    retiredDecisionId: decisionId,
    canonicalDecisionId: canonical,
    pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
  });
  expect(await searched(canonical)).toEqual(SENTENCES);
  expect((await read(canonical)).courtLegalSentences).toHaveLength(1);
  // Removing the record reaches that decision's search document too.
  await setTerms(sentenceSource, { allowsRedistribution: false });
  await mirrorUntilIdle();
  const without = await fingerprint(canonical);
  await setTerms(sentenceSource, { allowsRedistribution: true });
  await mirrorUntilIdle();
  expect(await fingerprint(canonical)).not.toBe(without);
  await removeHeldAttachmentAtPublisher({
    scopedDb: createIngestionRoleScopedDb(db),
    sourceId: sentenceSource,
    sourceDocumentId: (await attachment()).sourceDocumentId,
  });
  expect(await fingerprint(canonical)).toBe(without);
});

test("removing a record reaches the decision its host was retired into, once the retired row is gone", async () => {
  const canonical = await storeDecision(`${RECORD.ecli.slice(0, -1)}2`);
  const without = await fingerprint(canonical);
  await attachSentences();
  await db.insert(caseLawDecisionAliases).values({
    retiredDecisionId: decisionId,
    canonicalDecisionId: canonical,
    pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
  });
  await db.delete(caseLawDecisions).where(eq(caseLawDecisions.id, decisionId));
  await mirrorUntilIdle();
  await db.transaction(
    async (tx) =>
      await advanceCorpusProjectionDesiredStateTx(testTransaction(tx), {
        family: "case_law",
        entityId: canonical,
      }),
  );
  expect(await searched(canonical)).toEqual(SENTENCES);
  expect(await fingerprint(canonical)).not.toBe(without);

  await removeHeldAttachmentAtPublisher({
    scopedDb: createIngestionRoleScopedDb(db),
    sourceId: sentenceSource,
    sourceDocumentId: (await attachment()).sourceDocumentId,
  });
  expect(await fingerprint(canonical)).toBe(without);
  expect(await searched(canonical)).toEqual([]);
});

test("a decision of a jurisdiction without such a source pays no query", async () => {
  const tx = asTestRaw<CaseLawPublicReadTransaction>({
    select: () => panic("No query is due"),
  });
  expect(
    await readDecisionCourtSentences({ tx, decisionId, jurisdiction: "CZE" }),
  ).toEqual([]);
  // A jurisdiction that has one does reach the query.
  expect(
    await rejectionOf(
      readDecisionCourtSentences({ tx, decisionId, jurisdiction: "SVK" }),
    ),
  ).toMatchObject({ message: "No query is due" });
});

test("the view is the reader's alone, and the records behind it stay closed to it", async () => {
  await attachSentences();
  const denied = async (role: string, relation: string) =>
    Bun.inspect(
      await rejectionOf(
        db.transaction(async (tx) => {
          await tx.execute(sql.raw(`SET LOCAL ROLE ${role}`));
          await tx.execute(
            sql.raw(`SELECT source_document_id FROM ${relation}`),
          );
        }),
      ),
      { depth: 4 },
    );
  expect(
    await denied(
      "stella_public_law_reader",
      "case_law_held_decision_attachments",
    ),
  ).toContain("permission denied");
  for (const role of ["stella", "stella_ingestion"]) {
    expect(await denied(role, "case_law_court_sentences")).toContain(
      "permission denied",
    );
  }
});
