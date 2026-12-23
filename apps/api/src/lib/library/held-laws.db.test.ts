/** Every act and decision here is invented. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";

import {
  type CaseLawDecisionRouteParams,
  createCaseLawDecisionRouteParams,
} from "@stll/api-contract/case-law-decision-route";
import { createStatuteRouteParams } from "@stll/api-contract/statute-route";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import {
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawSources,
  legislationDocuments,
  legislationSources,
} from "@/api/db/schema";
import { normalizeDecisionIdentifierValueIn } from "@/api/handlers/case-law/ingestion/citation-extractor";
import { createSafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import type { LegislationReadTransaction } from "@/api/lib/legislation-public-read-db";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

import { heldLawReaderFor } from "./held-laws";
import { type CorpusNamedLaw, corpusNamedLawKey } from "./stated-citations";

const ELI = "https://www.e-sbirka.cz/eli/cz/sb/2090/12";
const SLUG = "vymysleny-zakon";
const ECLI = "ECLI:CZ:NS:2090:1.TDO.1.2090.1";
const oldWording = createSafeId<"legislationDocument">();
const decisionId = createSafeId<"caseLawDecision">();

let client: Awaited<ReturnType<typeof createTestPglite>>;
let read: ReturnType<typeof heldLawReaderFor>;

beforeAll(async () => {
  client = await createTestPglite();
  const db = drizzle({ client });
  const legislationSourceId = createSafeId<"legislationSource">();
  await db.insert(legislationSources).values({
    id: legislationSourceId,
    adapterKey: "held-laws-test",
    name: "Held laws test",
  });
  const wording = (from: string, to: string | null) => ({
    sourceId: legislationSourceId,
    eli: ELI,
    slug: SLUG,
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
  });
  await db
    .insert(legislationDocuments)
    .values([
      { ...wording("2090-01-01", "2091-01-01"), id: oldWording },
      wording("2091-01-01", null),
    ]);
  const caseLawSourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values(
    caseLawSourceRow({
      adapterKey: ADAPTER_KEYS.CZ_NS,
      id: caseLawSourceId,
      name: "Held laws test",
    }),
  );
  await db.insert(caseLawDecisions).values({
    id: decisionId,
    sourceId: caseLawSourceId,
    caseNumber: "1 Tdo 1/2090",
    country: "CZE",
    court: "Court",
    language: "cs",
    slug: "vymysleny-rozsudek",
  });
  await db.insert(caseLawDecisionIdentifiers).values({
    decisionId,
    type: DECISION_IDENTIFIER_TYPES.ECLI,
    value: ECLI,
    normalizedValue: normalizeDecisionIdentifierValueIn(
      undefined,
      DECISION_IDENTIFIER_TYPES.ECLI,
      ECLI,
    ),
  });
  read = heldLawReaderFor(
    async (run) =>
      await withPublicLawReaderRole(
        db,
        async (tx) => await run(asTestRaw<LegislationReadTransaction>(tx)),
      ),
    asTestRaw<CaseLawPublicReadDb>(
      async (run: (tx: CaseLawPublicReadTransaction) => Promise<unknown>) =>
        await withPublicLawReaderRole(
          db,
          async (tx) => await run(asTestRaw<CaseLawPublicReadTransaction>(tx)),
        ),
    ),
  );
});

afterAll(async () => {
  await client.close();
});

const decisionRoute = (slug: string | null): CaseLawDecisionRouteParams =>
  createCaseLawDecisionRouteParams({
    caseNumber: "1 Tdo 1/2090",
    country: "CZE",
    court: "Court",
    decisionId,
    language: null,
    languageAlternates: null,
    slug,
  });

test("a stated address finds the act or decision the reader shows under it", async () => {
  const act = (slug: string | null): CorpusNamedLaw => ({
    type: "reader_act",
    route: createStatuteRouteParams({
      country: "CZE",
      documentId: oldWording,
      eli: ELI,
      slug,
      version: null,
    }),
  });
  const bySlug = act(SLUG);
  const byId = act(null);
  const unknownAct = act("nikde");
  const decision: CorpusNamedLaw = { type: "decision", ecli: ECLI };
  const decisionBySlug: CorpusNamedLaw = {
    type: "reader_decision",
    route: decisionRoute("vymysleny-rozsudek"),
  };
  const decisionById: CorpusNamedLaw = {
    type: "reader_decision",
    route: decisionRoute(null),
  };
  const unknownDecision: CorpusNamedLaw = {
    type: "decision",
    ecli: "ECLI:CZ:NS:2090:9.TDO.9.2090.1",
  };
  const held = (
    await read([
      bySlug,
      byId,
      unknownAct,
      decision,
      decisionBySlug,
      decisionById,
      unknownDecision,
    ])
  ).unwrap();
  expect(held).toEqual(
    new Map([
      [corpusNamedLawKey(bySlug), { type: "act", eli: ELI, date: null }],
      // An address by id names that one wording.
      [corpusNamedLawKey(byId), { type: "act", eli: ELI, date: "2090-01-01" }],
      [corpusNamedLawKey(decision), { type: "decision", decisionId }],
      [corpusNamedLawKey(decisionBySlug), { type: "decision", decisionId }],
      [corpusNamedLawKey(decisionById), { type: "decision", decisionId }],
    ]),
  );
});
