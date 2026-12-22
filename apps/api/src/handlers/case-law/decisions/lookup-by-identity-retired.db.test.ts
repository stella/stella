import type { PGlite } from "@electric-sql/pglite";
import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import {
  CASE_LAW_DECISION_ALIAS_PAIR_KIND,
  caseLawDecisionAliases,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawSources,
  corpusIndexGenerations,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import { listCaseFileDocuments } from "@/api/handlers/case-law/decisions/case-file";
import { lookupDecisionsByIdentity } from "@/api/handlers/case-law/decisions/lookup-by-identity";
import { readDecisionReaderSource } from "@/api/handlers/case-law/decisions/reader";
import { findDecisionIdsByIdentity } from "@/api/handlers/case-law/decisions/search";
import { redactCaseLawDecision } from "@/api/handlers/case-law/erasure";
import {
  citationKeyOf,
  normalizeDecisionIdentifierValueIn,
} from "@/api/handlers/case-law/ingestion/citation-extractor";
import { admitLawRead } from "@/api/handlers/legal-resolve/admission";
import { resolveDecision } from "@/api/handlers/legal-resolve/decision";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { resolvePublishedDecisionIdsByKeys } from "@/api/lib/case-law/resolve-decision-ids-by-keys";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { ensureCorpusProjectionDesiredStateTx } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  testTransaction,
  transactionScopedDb,
} from "@/api/tests/helpers/test-transaction";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

/**
 * A decision retired into its canonical copy (an alias names it) is that
 * decision: every read that maps a reference to decision ids (the identity
 * lookup, search's identity branch, the case file and the keyed resolver)
 * takes the retired copy's evidence to the canonical decision. The copy is
 * never a candidate of its own, its evidence never disappears, and a
 * canonical decision that is not published answers nothing in its place.
 * The alias row alone decides it, whatever `retired_at` says.
 *
 * No chain fixture: aliases are one hop by construction (see
 * `canonicalDecisionIdSql`).
 */

const PGLITE_BOOT_TIMEOUT_MS = 120_000;

const sourceId = createSafeId<"caseLawSource">();
const COURT = "Nejvyšší soud";

const LISTING_ONLY_METADATA = {
  _stellaPartialObservation: {
    caseNumberIsPlaceholder: false,
    isListingOnly: true,
  },
};

const SERVING_GENERATION = "case_law_v6";

let client: PGlite;
let db: ReturnType<typeof drizzle>;
let caseLawDb: CaseLawPublicReadDb;
let fakeS3: FakeS3;

// timeout: booting the full PGlite schema can exceed the default hook budget.
beforeAll(async () => {
  fakeS3 = startFakeS3();
  client = await createTestPglite();
  db = drizzle({ client });
  const readDb = async <T>(
    read: (tx: CaseLawPublicReadTransaction) => Promise<T>,
  ) =>
    await withPublicLawReaderRole(db, async (roleTx) => {
      // SAFETY: the role transaction supplies the select surface the reads use.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test handle stands in for a transaction
      const tx = roleTx as unknown as CaseLawPublicReadTransaction;
      return await read(tx);
    });
  // SAFETY: brand-only wrapper around the read-role transaction helper.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the branded handle carries no behaviour
  caseLawDb = readDb as unknown as CaseLawPublicReadDb;

  await db
    .insert(caseLawSources)
    .values(caseLawSourceRow({ adapterKey: "cz-ns", id: sourceId }));
  // A redaction fences each decision's projection in the serving generation.
  await db.insert(corpusIndexGenerations).values({
    family: "case_law",
    generation: SERVING_GENERATION,
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(
      CORPUS_INDEX_MANIFESTS[SERVING_GENERATION],
    ),
    status: "serving",
  });
}, PGLITE_BOOT_TIMEOUT_MS);

afterAll(async () => {
  fakeS3.stop();
  await client.close();
});

const keyOf = (caseNumber: string) =>
  normalizeDecisionIdentifierValueIn(
    "CZE",
    DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    caseNumber,
  );

let stored = 0;

/** One stored decision holding `caseNumber`, under its own language group. */
const storeDecision = async (
  caseNumber: string,
): Promise<SafeId<"caseLawDecision">> => {
  stored += 1;
  const id = createSafeId<"caseLawDecision">();
  await db.transaction(async (tx) => {
    await tx.insert(caseLawDecisions).values({
      id,
      sourceId,
      caseNumber,
      citationKey: citationKeyOf(caseNumber),
      court: COURT,
      country: "CZE",
      decisionDate: "2004-09-29",
      language: "cs",
      caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      languageGroupKey: `retired-${String(stored)}`,
      slug: `retired-${String(stored)}`,
      metadata: {},
    });
    await tx.insert(caseLawDecisionIdentifiers).values({
      decisionId: id,
      type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      value: caseNumber,
      normalizedValue: keyOf(caseNumber),
    });
    await ensureCorpusProjectionDesiredStateTx(
      testTransaction(tx),
      { family: "case_law", entityId: id },
      SERVING_GENERATION,
    );
  });
  return id;
};

const retire = async (
  retiredDecisionId: SafeId<"caseLawDecision">,
  canonicalDecisionId: SafeId<"caseLawDecision">,
) => {
  await db.insert(caseLawDecisionAliases).values({
    retiredDecisionId,
    canonicalDecisionId,
    pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
  });
};

/** Every reader's answer for one docket, as sorted ids. */
const namedIds = async (caseNumber: string) => {
  const docket = {
    kind: "docket",
    value: caseNumber,
    family: caseNumber,
    selector: { kind: "none" },
  } as const;
  const lookup = await lookupDecisionsByIdentity({
    readingLanguages: ["cs"],
    caseLawDb,
    country: "CZE",
    locator: docket,
  });
  const search = await findDecisionIdsByIdentity({
    caseLawDb,
    country: "CZE",
    identity: { type: "identifier", jurisdiction: "CZE", ...docket },
  });
  const caseFile = await caseLawDb(
    async (tx) =>
      await listCaseFileDocuments({
        tx,
        decision: {
          id: createSafeId<"caseLawDecision">(),
          caseNumber,
          caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
          country: "CZE",
          court: COURT,
          courtId: null,
          sourceId,
          language: "cs",
          languageGroupKey: "case-file-reader",
        },
      }),
  );
  if (caseFile === false) {
    return panic("The case file refused its first page");
  }
  const keyed = await resolvePublishedDecisionIdsByKeys(
    [keyOf(caseNumber)],
    caseLawDb,
  );
  if (keyed.isErr()) {
    return panic("The keyed resolver failed its read");
  }
  return {
    lookup: sorted(lookup.map(({ id }) => id)),
    search: sorted(search),
    caseFile: sorted(caseFile.items.map(({ id }) => id)),
    keyed: sorted([...keyed.value.values()]),
  };
};

const sorted = (ids: readonly string[]) => ids.map(String).toSorted();

/** The listing readers agree; the keyed resolver names a key's sole holder. */
const answers = (listed: readonly string[], keyed: readonly string[]) => ({
  lookup: sorted(listed),
  search: sorted(listed),
  caseFile: sorted(listed),
  keyed: sorted(keyed),
});

test("a copy holding the canonical decision's docket leaves every read, and returns with its alias gone", async () => {
  const caseNumber = "29 Cdo 42/2003";
  const canonical = await storeDecision(caseNumber);
  const copy = await storeDecision(caseNumber);
  // Two holders leave the key ambiguous, so the keyed resolver names none.
  const unaliased = answers([canonical, copy], []);
  expect(await namedIds(caseNumber)).toEqual(unaliased);

  await retire(copy, canonical);
  expect(await namedIds(caseNumber)).toEqual(answers([canonical], [canonical]));

  await db
    .delete(caseLawDecisionAliases)
    .where(eq(caseLawDecisionAliases.retiredDecisionId, copy));
  expect(await namedIds(caseNumber)).toEqual(unaliased);
});

test("a copy's docket names its canonical decision even where that decision does not hold it", async () => {
  const caseNumber = "29 Cdo 43/2003";
  const canonical = await storeDecision("29 Cdo 7/2004");
  const copy = await storeDecision(caseNumber);
  await retire(copy, canonical);
  expect(await namedIds(caseNumber)).toEqual(answers([canonical], [canonical]));
});

test("an unrelated holder stays one of two candidates when the other is retired into a decision without the docket", async () => {
  const caseNumber = "29 Cdo 44/2003";
  const canonical = await storeDecision("29 Cdo 8/2004");
  const copy = await storeDecision(caseNumber);
  const unrelated = await storeDecision(caseNumber);
  expect(await namedIds(caseNumber)).toEqual(answers([copy, unrelated], []));

  await retire(copy, canonical);
  // The copy's evidence moves to its canonical decision; it never vanishes
  // and leaves the unrelated holder as the key's only answer.
  expect(await namedIds(caseNumber)).toEqual(
    answers([canonical, unrelated], []),
  );
});

test("a canonical decision that is not published answers nothing, and the copy does not stand in", async () => {
  const caseNumber = "29 Cdo 45/2003";
  const canonical = await storeDecision("29 Cdo 9/2004");
  const copy = await storeDecision(caseNumber);
  await retire(copy, canonical);
  expect(await namedIds(caseNumber)).toEqual(answers([canonical], [canonical]));

  await db
    .update(caseLawDecisions)
    .set({ metadata: LISTING_ONLY_METADATA })
    .where(eq(caseLawDecisions.id, canonical));
  expect(await namedIds(caseNumber)).toEqual(answers([], []));

  await db
    .update(caseLawDecisions)
    .set({ metadata: {}, redactedAt: new Date("2026-01-01T00:00:00Z") })
    .where(eq(caseLawDecisions.id, canonical));
  expect(await namedIds(caseNumber)).toEqual(answers([], []));
});

test("an alias registered before retirement was marked still retires its copy", async () => {
  const caseNumber = "29 Cdo 46/2003";
  const canonical = await storeDecision(caseNumber);
  const copy = await storeDecision(caseNumber);
  await retire(copy, canonical);
  // Aliases older than the mark carry no retired_at until the backfill
  // reaches them; only the alias triggers may write it, so the test steps
  // past them to restore that state.
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    await tx
      .update(caseLawDecisions)
      .set({ retiredAt: null })
      .where(eq(caseLawDecisions.id, copy));
  });
  const [mark] = await db
    .select({ retiredAt: caseLawDecisions.retiredAt })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.id, copy));
  expect(mark).toEqual({ retiredAt: null });
  const [published] = await db
    .select({ id: publishedCaseLawDecisions.id })
    .from(publishedCaseLawDecisions)
    .where(eq(publishedCaseLawDecisions.id, copy));
  expect(published?.id).toBe(copy);

  expect(await namedIds(caseNumber)).toEqual(answers([canonical], [canonical]));
});

test("a hidden canonical decision leaves an unrelated holder as the only answer, as any hidden holder does", async () => {
  const caseNumber = "29 Cdo 47/2003";
  const canonical = await storeDecision("29 Cdo 10/2004");
  const copy = await storeDecision(caseNumber);
  const unrelated = await storeDecision(caseNumber);
  await retire(copy, canonical);
  await db
    .update(caseLawDecisions)
    .set({ metadata: LISTING_ONLY_METADATA })
    .where(eq(caseLawDecisions.id, canonical));
  expect(await namedIds(caseNumber)).toEqual(answers([unrelated], [unrelated]));
});

test("a copy held from a listing alone still names its published canonical decision", async () => {
  const caseNumber = "29 Cdo 48/2003";
  const canonical = await storeDecision("29 Cdo 11/2004");
  const copy = await storeDecision(caseNumber);
  const unrelated = await storeDecision(caseNumber);
  await db
    .update(caseLawDecisions)
    .set({ metadata: LISTING_ONLY_METADATA })
    .where(eq(caseLawDecisions.id, copy));
  await retire(copy, canonical);
  // The copy's visibility decides nothing: the published canonical decision
  // and the unrelated holder are two answers.
  expect(await namedIds(caseNumber)).toEqual(
    answers([canonical, unrelated], []),
  );
});

/** A decision that carries `ecli` in its column alone, with no ECLI row. */
const storeEcliColumnHolder = async (
  caseNumber: string,
  ecli: string | null,
): Promise<SafeId<"caseLawDecision">> => {
  const id = await storeDecision(caseNumber);
  await db
    .update(caseLawDecisions)
    .set({ ecli, fulltext: "text" })
    .where(eq(caseLawDecisions.id, id));
  return id;
};

/** Search's and the legal resolver's answers to an ECLI, as sorted ids. */
const ecliAnswers = async (ecli: string) => {
  const search = await findDecisionIdsByIdentity({
    caseLawDb,
    country: "CZE",
    identity: { type: "identifier", kind: "ecli", value: ecli },
  });
  const admitted = admitLawRead({
    organizationId: mintAuthProviderId<"organization">(),
    publicLawEnabled: () => true,
  });
  if (Result.isError(admitted)) {
    return panic("Fixture law read was not admitted");
  }
  const resolved = await resolveDecision({
    readingLanguages: ["cs"],
    admission: admitted.value,
    country: "CZE",
    identifier: ecli,
    dependencies: {
      lookup: async (options) =>
        await lookupDecisionsByIdentity({ ...options, caseLawDb }),
      read: async (options) =>
        await readDecisionReaderSource({ ...options, caseLawDb }),
      readCoverage: async () => null,
    },
  });
  const legal = (() => {
    switch (resolved.status) {
      case "resolved":
        return resolved.document.kind === "decision"
          ? [resolved.document.decisionId]
          : panic("An ECLI resolved to something other than a decision");
      case "ambiguous":
        return resolved.candidates.map(({ decisionId }) => decisionId);
      case "country_unavailable":
      case "incomplete_identifier":
      case "not_found":
        return [];
      default: {
        resolved satisfies never;
        return panic("Unhandled resolution status");
      }
    }
  })();
  return {
    search: sorted(search),
    legal: { status: resolved.status, ids: sorted(legal) },
  };
};

test("an ECLI a copy holds in its column alone names its canonical decision through search and resolution", async () => {
  const ecli = "ECLI:CZ:NS:2003:29.CDO.49.2003.1";
  const canonical = await storeEcliColumnHolder("29 Cdo 12/2004", null);
  const copy = await storeEcliColumnHolder("29 Cdo 49/2003", ecli);
  await retire(copy, canonical);
  expect(await ecliAnswers(ecli)).toEqual({
    search: [String(canonical)],
    legal: { status: "resolved", ids: [String(canonical)] },
  });

  // An unrelated holder of the same ECLI keeps it two answers.
  const unrelated = await storeEcliColumnHolder("29 Cdo 50/2003", ecli);
  expect(await ecliAnswers(ecli)).toEqual({
    search: sorted([canonical, unrelated]),
    legal: { status: "ambiguous", ids: sorted([canonical, unrelated]) },
  });
});

test("an ECLI row of a listing-only copy names its published canonical decision through search and resolution", async () => {
  // The reader holds no column of an unpublished copy, only its identifier
  // rows: those answer for the canonical decision whatever the copy's state.
  const ecli = "ECLI:CZ:NS:2003:29.CDO.51.2003.1";
  const canonical = await storeEcliColumnHolder("29 Cdo 13/2004", null);
  const copy = await storeEcliColumnHolder("29 Cdo 51/2003", null);
  await db.insert(caseLawDecisionIdentifiers).values({
    decisionId: copy,
    type: DECISION_IDENTIFIER_TYPES.ECLI,
    value: ecli,
    normalizedValue: normalizeDecisionIdentifierValueIn(
      "CZE",
      DECISION_IDENTIFIER_TYPES.ECLI,
      ecli,
    ),
  });
  await db
    .update(caseLawDecisions)
    .set({ metadata: LISTING_ONLY_METADATA })
    .where(eq(caseLawDecisions.id, copy));
  await retire(copy, canonical);
  expect(await ecliAnswers(ecli)).toEqual({
    search: [String(canonical)],
    legal: { status: "resolved", ids: [String(canonical)] },
  });
});

/** Which of the decisions are redacted, as sorted ids. */
const redactedAmong = async (
  decisionIds: readonly SafeId<"caseLawDecision">[],
) =>
  sorted(
    (
      await db
        .select({ id: caseLawDecisions.id })
        .from(caseLawDecisions)
        .where(
          and(
            sql`${caseLawDecisions.redactedAt} IS NOT NULL`,
            inArray(caseLawDecisions.id, [...decisionIds]),
          ),
        )
    ).map(({ id }) => id),
  );

test("a copy redacted through erasure takes its canonical decision with it, and an unrelated holder answers alone", async () => {
  // Redaction keeps a decision's identifier rows (only removing the row
  // deletes them, and removal refuses a decision in an alias), so a redacted
  // copy's rows still name its canonical decision. Erasure redacts the whole
  // alias group, so that decision is hidden too and the rows name nothing.
  const caseNumber = "29 Cdo 52/2003";
  const canonical = await storeDecision("29 Cdo 14/2004");
  const copy = await storeDecision(caseNumber);
  const unrelated = await storeDecision(caseNumber);
  await retire(copy, canonical);
  expect(await namedIds(caseNumber)).toEqual(
    answers([canonical, unrelated], []),
  );

  const outcome = await redactCaseLawDecision({
    reason: "takedown",
    decisionId: copy,
    scopedDb: transactionScopedDb(db),
  });

  expect(Result.isOk(outcome) && outcome.value.type).toBe("redacted");
  expect(await redactedAmong([canonical, copy, unrelated])).toEqual(
    sorted([canonical, copy]),
  );
  expect(
    await db
      .select({ value: caseLawDecisionIdentifiers.value })
      .from(caseLawDecisionIdentifiers)
      .where(eq(caseLawDecisionIdentifiers.decisionId, copy)),
  ).toEqual([{ value: caseNumber }]);
  expect(await namedIds(caseNumber)).toEqual(answers([unrelated], [unrelated]));
});
