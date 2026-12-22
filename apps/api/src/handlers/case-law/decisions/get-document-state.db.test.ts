import { panic } from "better-result";
/**
 * The read reports whether a decision's document is still to come or is
 * not coming, and only the first may be fetched for the reader. The
 * difference is a NULL text column versus an empty one, which is SQL, so
 * it is tested against Postgres: getting it wrong either strands a
 * fetchable decision or has every view of an unfetchable one take a
 * claim that can never succeed.
 *
 * Runs in the nightly Postgres job; skipped elsewhere.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import {
  PUBLISHER_METADATA_CONFLICTS_KEY,
  type PublisherMetadataConflict,
} from "@stll/api-contract/case-law-publisher-metadata-conflicts";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";

import { caseLawDecisions, caseLawSources } from "@/api/db/schema";
import {
  decisionRecordQuery,
  readDecisionHandler,
} from "@/api/handlers/case-law/decisions/get";
import type { SafeId } from "@/api/lib/branded-types";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { DECISION_DATE_OBSERVATION_METADATA_KEY } from "@/api/lib/case-law/decision-date-observation-metadata";
import {
  listPublicDecisionLanguageAlternates,
  readPublicDecisionLanguageAlternatesQuery,
} from "@/api/lib/case-law/language-alternates";
import { withRedistributableSubject } from "@/api/lib/case-law/public-subject";
import { rowHoldsDocumentFor } from "@/api/lib/case-law/stored-payload";
import {
  corpusKeys,
  EMPTY_CORPUS_CONTENT_HASHES,
} from "@/api/lib/legal-search/corpus-storage";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!databaseUrl || !runPostgresTests) {
  describe.skip("decision read — document state", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("decision read — document state", () => {
    const { db, cleanUp } = openGatedTestDatabase(databaseUrl);

    let sourceId: SafeId<"caseLawSource">;
    const created: SafeId<"caseLawDecision">[] = [];
    const suffix = Bun.randomUUIDv7().slice(0, 8);

    const insertDecision = async (fulltext: string | null) => {
      const [row] = await db
        .insert(caseLawDecisions)
        .values({
          sourceId,
          caseNumber: `state-${created.length}-${suffix}`,
          court: "Synthetic court",
          country: "CZE",
          language: "cs",
          fulltext,
          documentUrl: "https://example.test/state.pdf",
        })
        .returning({ id: caseLawDecisions.id });
      if (!row) {
        throw new Error("expected decision row");
      }
      created.push(row.id);
      return row.id;
    };

    const readState = async (id: SafeId<"caseLawDecision">) => {
      // The subject is bound to the read transaction, so it is read inside it.
      const decision =
        (await withRedistributableSubject(
          caseLawPublicReadDb,
          "pages",
          {
            kind: "id",
            id,
          },
          async (subject) => await readDecisionHandler({ subject }),
        )) ?? panic("expected a redistributable subject");
      if (!("documentPending" in decision)) {
        throw new Error("expected a readable decision");
      }
      return {
        hasDocument: decision.hasDocument,
        pending: decision.documentPending,
        unavailable: decision.documentUnavailable,
      };
    };

    beforeAll(async () => {
      const existing = await db.query.caseLawSources.findFirst({
        where: { adapterKey: { eq: ADAPTER_KEYS.CZ_REGIONAL } },
        columns: { id: true },
      });
      if (existing) {
        sourceId = existing.id;
        return;
      }
      const [source] = await db
        .insert(caseLawSources)
        .values({
          adapterKey: ADAPTER_KEYS.CZ_REGIONAL,
          name: "Public decision read-state test",
          enabled: false,
        })
        .returning({ id: caseLawSources.id });
      if (!source) {
        throw new Error("expected source row");
      }
      sourceId = source.id;
    });

    cleanUp(async () => {
      if (created.length > 0) {
        await db
          .delete(caseLawDecisions)
          .where(inArray(caseLawDecisions.id, created));
      }
    });

    test("the real public detail read excludes only the reserved date observation key", async () => {
      const id = await insertDecision("Synthetic decision text.");
      const metadata = {
        publisher: "Source",
        _stellaPartialObservation: { isListingOnly: false },
        [DECISION_DATE_OBSERVATION_METADATA_KEY]: {
          type: "stored-date-disagrees",
          candidateDate: "2020-06-12",
        },
      };
      await db
        .update(caseLawDecisions)
        .set({ metadata })
        .where(eq(caseLawDecisions.id, id));
      const decision = await withRedistributableSubject(
        caseLawPublicReadDb,
        "pages",
        { kind: "id", id },
        async (subject) => await readDecisionHandler({ subject }),
      );
      if (decision === null || !("metadata" in decision)) {
        throw new Error("Expected detail metadata");
      }
      expect(decision.metadata).toEqual({
        publisher: "Source",
        _stellaPartialObservation: { isListingOnly: false },
      });
      expect(JSON.stringify(decision)).not.toContain(
        DECISION_DATE_OBSERVATION_METADATA_KEY,
      );
      const stored = await db
        .select({ metadata: caseLawDecisions.metadata })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, id));
      expect(stored.at(0)?.metadata).toEqual(metadata);
    });

    test("the public detail read gives stored publisher conflicts a typed field", async () => {
      const id = await insertDecision("Odůvodnění rozsudku.");
      const conflicts = [
        {
          kind: "listing-detail-disagreement",
          field: "ecli",
          evidence: [
            { surface: "listing", value: "ECLI:CZ:KSPL:2024:17.C.12.2023.1" },
            { surface: "detail", value: "ECLI:CZ:KSPL:2024:17.C.12.2023.2" },
          ],
        },
      ] satisfies PublisherMetadataConflict[];
      await db
        .update(caseLawDecisions)
        .set({
          metadata: { [PUBLISHER_METADATA_CONFLICTS_KEY]: conflicts },
        })
        .where(eq(caseLawDecisions.id, id));

      const decision = await withRedistributableSubject(
        caseLawPublicReadDb,
        "pages",
        { kind: "id", id },
        async (subject) => await readDecisionHandler({ subject }),
      );
      if (decision === null || !("metadata" in decision)) {
        throw new Error("Expected detail metadata");
      }
      expect(decision.publisherMetadataConflicts).toEqual(conflicts);
      expect(decision.metadata).not.toHaveProperty(
        PUBLISHER_METADATA_CONFLICTS_KEY,
      );
    });

    test("a decision nobody has fetched is pending", async () => {
      expect(await readState(await insertDecision(null))).toEqual({
        hasDocument: false,
        pending: true,
        unavailable: false,
      });
    });

    test("a decision the source had nothing for is terminal", async () => {
      // The empty string is the pipeline's "tried and got nothing"
      // marker. Reporting it as pending would send every later view back
      // through the fetch path for a document that does not exist.
      expect(await readState(await insertDecision(""))).toEqual({
        hasDocument: false,
        pending: false,
        unavailable: true,
      });
    });

    test("a decision with its document is neither", async () => {
      expect(
        await readState(await insertDecision("Decision\n\nReasons.")),
      ).toEqual({ hasDocument: true, pending: false, unavailable: false });
    });
    test("public and full document predicates agree across stored payload states", async () => {
      const contentHash = "a".repeat(64);
      const emptyHash =
        EMPTY_CORPUS_CONTENT_HASHES.at(0) ??
        panic("Expected an empty corpus hash");
      const empty = {
        fulltext: null,
        contentHash: null,
        textS3Key: null,
        normalizedS3Key: null,
        astS3Key: null,
      };
      const fixtureSpecs = {
        "unconfirmed corpus": {
          expected: false,
          values: (keys: ReturnType<typeof corpusKeys>) => ({
            ...empty,
            textS3Key: keys.textKey,
            normalizedS3Key: keys.sectionsKey,
            astS3Key: keys.astKey,
          }),
        },
        textless: {
          expected: false,
          values: (_keys: ReturnType<typeof corpusKeys>) => empty,
        },
        "empty text": {
          expected: false,
          values: (_keys: ReturnType<typeof corpusKeys>) => ({
            ...empty,
            fulltext: "",
          }),
        },
        "inline text": {
          expected: true,
          values: (_keys: ReturnType<typeof corpusKeys>) => ({
            ...empty,
            fulltext: "Document",
          }),
        },
        "trimmed complete corpus": {
          expected: true,
          values: (keys: ReturnType<typeof corpusKeys>) => ({
            ...empty,
            contentHash,
            textS3Key: keys.textKey,
            normalizedS3Key: keys.sectionsKey,
            astS3Key: keys.astKey,
          }),
        },
        "canonical empty": {
          expected: false,
          values: (keys: ReturnType<typeof corpusKeys>) => ({
            ...empty,
            contentHash: emptyHash,
            textS3Key: keys.textKey,
            normalizedS3Key: keys.sectionsKey,
            astS3Key: keys.astKey,
          }),
        },
        "normalized key alone": {
          expected: false,
          values: (keys: ReturnType<typeof corpusKeys>) => ({
            ...empty,
            contentHash,
            normalizedS3Key: keys.sectionsKey,
          }),
        },
        "text key alone": {
          expected: false,
          values: (keys: ReturnType<typeof corpusKeys>) => ({
            ...empty,
            contentHash,
            textS3Key: keys.textKey,
          }),
        },
      };
      for (const [name, { expected, values: valuesFor }] of Object.entries(
        fixtureSpecs,
      )) {
        const id = await insertDecision(null);
        const keys = corpusKeys({
          documentId: id,
          jurisdiction: "CZE",
          contentHash,
        });
        await db
          .update(caseLawDecisions)
          .set(valuesFor(keys))
          .where(eq(caseLawDecisions.id, id));
        const [full] = await db
          .select({ hasDocument: rowHoldsDocumentFor(caseLawDecisions) })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.id, id));
        const [publicRow] = await caseLawPublicReadDb(
          async (tx) => await decisionRecordQuery(tx, id),
        );
        expect(full?.hasDocument, name).toBe(expected);
        expect(publicRow?.hasDocument, name).toBe(full?.hasDocument);
      }
    });

    test("detail and page alternates offer one work's versions with their documents, never same-language decisions or withdrawn versions", async () => {
      const ids = [
        await insertDecision(null),
        await insertDecision("Document"),
      ].toSorted();
      const lowId = ids.at(0) ?? panic("Expected the first Czech decision");
      const highId = ids.at(1) ?? panic("Expected the second Czech decision");
      const englishId = await insertDecision("English document");
      const germanId = await insertDecision(null);
      const withdrawnId = await insertDecision(null);
      const languageGroupKey = `detail-alternates-${suffix}`;
      await db
        .update(caseLawDecisions)
        .set({ languageGroupKey, fulltext: "" })
        .where(eq(caseLawDecisions.id, lowId));
      await db
        .update(caseLawDecisions)
        .set({ languageGroupKey, fulltext: "Document" })
        .where(eq(caseLawDecisions.id, highId));
      await db
        .update(caseLawDecisions)
        .set({ languageGroupKey, language: "en" })
        .where(eq(caseLawDecisions.id, englishId));
      await db
        .update(caseLawDecisions)
        .set({ languageGroupKey, language: "de", fulltext: "" })
        .where(eq(caseLawDecisions.id, germanId));
      await db
        .update(caseLawDecisions)
        .set({
          languageGroupKey,
          language: "fr",
          redactedAt: new Date("2026-10-11T12:00:00.000Z"),
        })
        .where(eq(caseLawDecisions.id, withdrawnId));
      const collection = await caseLawPublicReadDb(
        async (tx) =>
          await readPublicDecisionLanguageAlternatesQuery(tx, [
            languageGroupKey,
          ]),
      );
      // The two Czech rows are two decisions of one docket, so neither is a
      // version of the English and German work.
      expect(collection.map(({ id, language }) => ({ id, language }))).toEqual([
        { id: germanId, language: "de" },
        { id: englishId, language: "en" },
      ]);
      const detailOf = async (decisionId: string) =>
        await caseLawPublicReadDb(
          async (tx) =>
            await listPublicDecisionLanguageAlternates({
              tx,
              decisionId,
              languageGroupKey,
              countries: ["CZE"],
            }),
        );
      expect(
        (await detailOf(englishId)).map(({ id, language, hasDocument }) => ({
          id,
          language,
          hasDocument,
        })),
      ).toEqual([
        { id: germanId, language: "de", hasDocument: false },
        { id: englishId, language: "en", hasDocument: true },
      ]);
      expect(await detailOf(lowId)).toEqual([]);
      expect(await detailOf(highId)).toEqual([]);
    });
  });
}
