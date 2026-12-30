import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as v from "valibot";

import { directoryCourtIdentities } from "@stll/api-contract/court-identity";
import { docketFamilyKeyOf } from "@stll/api-contract/decision-docket-reference";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@stll/case-law-ingestion-core/decision-text";
import type { RawIngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import {
  DECISION_IDENTIFIER_TYPES,
  normalizeStructuredDecisionIdentifier,
} from "@stll/legal-ast/decision-identifier";
import { EMPTY_AST } from "@stll/legal-ast/document-types";
import { propertyTestTimeout } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";

import { authRelationsPart } from "@/api/db/auth-schema";
import {
  CASE_LAW_DECISION_ALIAS_PAIR_KIND,
  caseLawDecisionAliases,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import { observeDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import {
  matchHostDecisionsTx,
  readHostMatch,
} from "@/api/handlers/case-law/ingestion/pipeline/held-decision-attachment";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { runExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { legacyTrustedUsaCourts } from "@/api/lib/case-law/decision-court-identity";
import {
  heldDecisionEcliIdentity,
  readHeldDecisionCandidates,
} from "@/api/lib/case-law/held-decision-candidate-query";
import type { HeldDecisionAttachment } from "@/api/lib/legal-search/held-decision-attachment";
import { HELD_DECISION_AMBIGUOUS_CANDIDATES_MAX } from "@/api/lib/legal-search/held-decision-attachment-values";
import { getPgErrorCode, PG_ERROR } from "@/api/lib/pg-error";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client, relations: { ...relations, ...authRelationsPart } });
}, propertyTestTimeout(120_000));
afterAll(async () => await client.close());
const usaCourt =
  legacyTrustedUsaCourts().at(0) ?? panic("USA fixture court is absent");
const czechCourt =
  directoryCourtIdentities("CZE").find(
    ({ name }) => name === "Nejvyšší soud",
  ) ?? panic("Czech fixture court is absent");

const source = async () => {
  const id = createSafeId<"caseLawSource">();
  const adapterKey = `candidate-${id}`;
  await db
    .insert(caseLawSources)
    .values({ id, adapterKey, name: "Collection identity fixture" });
  return { id, adapterKey };
};
const fixture = async (index: number) => {
  const publisher = await source();
  const collection = await source();
  const declaration = {
    hostAdapterKeys: [publisher.adapterKey],
    metadataKey: "collectionEntry",
    metadataSchema: v.object({}),
    declaredIdentifierTypes: [DECISION_IDENTIFIER_TYPES.REPORTER_CITATION],
    docketHeldUnderOtherDate: "park-for-review",
  } as const satisfies HeldDecisionAttachment<string>;
  const input = {
    country: "USA",
    language: "en",
    court: usaCourt.name,
    courtId: usaCourt.courtId,
    caseNumber: `24-${index}`,
    decisionDate: "2024-01-01",
    sourceDocumentId: "incoming-post",
    rawHash: "fixture",
    fulltext: "Fixture report body.",
    documentAst: EMPTY_AST,
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    metadata: { collectionEntry: {} },
  } satisfies RawIngestionResult;
  const host = async (
    fields: Partial<typeof caseLawDecisions.$inferInsert> = {},
  ) => {
    const id = createSafeId<"caseLawDecision">();
    await db.insert(caseLawDecisions).values({
      id,
      sourceId: publisher.id,
      sourceDocumentId: id,
      country: input.country,
      language: input.language,
      court: input.court,
      courtId: input.courtId,
      caseNumber: input.caseNumber,
      decisionDate: input.decisionDate,
      docketFamilyKey: docketFamilyKeyOf(input.caseNumber, input.country),
      ...fields,
    });
    return id;
  };
  const match = async (
    observedInput: RawIngestionResult = input,
    policy: HeldDecisionAttachment<string> = declaration,
  ) => {
    const observation = observeDecision({
      sourceId: collection.id,
      input: plainTextIngestionResult(observedInput),
      heldDecisionAttachment: policy,
    }).unwrap();
    const options = {
      sourceId: collection.id,
      declaration: policy,
      observation,
    };
    const matched = await runExclusiveCitationGraphTransaction(
      createIngestionRoleScopedDb(db),
      async (tx) => await matchHostDecisionsTx(tx, options),
    );
    // A read-only caller's match answers what the writer's does.
    expect(
      await readHostMatch(createIngestionRoleScopedDb(db), options),
    ).toEqual(matched);
    return matched;
  };
  return {
    publisher,
    collection,
    declaration,
    input,
    host,
    match,
    ecli: `ECLI:US:SCOTUS:2024:${index}`,
  };
};

test("the read-only host match leaves even a writer's transaction it is handed unable to write", async () => {
  const f = await fixture(23);
  await f.host();
  const observation = observeDecision({
    sourceId: f.collection.id,
    input: plainTextIngestionResult(f.input),
    heldDecisionAttachment: f.declaration,
  }).unwrap();
  const refused = await rejectionOf(
    createIngestionRoleScopedDb(db)(async (tx) => {
      await readHostMatch(async (read) => await read(tx), {
        sourceId: f.collection.id,
        declaration: f.declaration,
        observation,
      });
      await tx
        .update(caseLawDecisions)
        .set({ updatedAt: sql`${caseLawDecisions.updatedAt}` })
        .where(sql`false`);
    }),
  );
  expect(getPgErrorCode(refused)).toBe(PG_ERROR.READ_ONLY_SQL_TRANSACTION);
});

test("an independently registered non-Czech publisher outside attachment policy prevents own creation", async () => {
  const f = await fixture(1);
  const hostId = await f.host();
  const result = await f.match(f.input, {
    ...f.declaration,
    hostAdapterKeys: ["another-publisher"],
  });
  expect(result).toMatchObject({
    type: "review",
    basis: "source-policy",
    candidateDecisionIds: [hostId],
    evidence: { status: "outside-policy", adapterKey: f.publisher.adapterKey },
  });
});

test("a historical primary ECLI still matches when its identifier projection is absent", async () => {
  const f = await fixture(2);
  const ecli = f.ecli;
  const hostId = await f.host({
    caseNumber: "24-99",
    docketFamilyKey: "24-99",
    ecli,
  });
  expect(await f.match({ ...f.input, ecli })).toMatchObject({
    type: "one",
    basis: "ecli",
    host: { id: hostId },
  });
  expect(
    await f.match(
      { ...f.input, ecli },
      { ...f.declaration, hostAdapterKeys: ["another-publisher"] },
    ),
  ).toMatchObject({
    type: "review",
    basis: "source-policy",
    candidateDecisionIds: [hostId],
  });
});

test("same-source posts find an existing sibling", async () => {
  const f = await fixture(3);
  const hostId = await f.host({ sourceId: f.collection.id });
  expect(await f.match()).toMatchObject({
    type: "one",
    basis: "court-docket-date",
    host: { id: hostId },
  });
});

test("a record stating its order matches only the decision of that order on the day", async () => {
  const f = await fixture(21);
  const marked = {
    ...f.declaration,
    docketHeldUnderOtherDate: "own-row",
    orderMarkOf: ({
      sheetNumber,
    }: {
      readonly sheetNumber?: string | undefined;
    }) =>
      sheetNumber === undefined ? null : { sheetNumber, filePosition: null },
  } satisfies HeldDecisionAttachment<string>;
  await f.host({ sheetNumber: "24" });
  const second = await f.host({ sheetNumber: "25" });
  expect(
    await f.match({ ...f.input, sheetNumber: "25" }, marked),
  ).toMatchObject({
    type: "one",
    basis: "court-docket-date",
    host: { id: second },
  });
  // A third order of that day is no decision held yet.
  expect(await f.match({ ...f.input, sheetNumber: "26" }, marked)).toEqual({
    type: "none",
  });
});

test("a same-source sibling of another file position on the day is another decision", async () => {
  const f = await fixture(22);
  const positioned = {
    ...f.declaration,
    docketHeldUnderOtherDate: "own-row",
    orderMarkOf: ({
      metadata,
    }: {
      readonly metadata: Readonly<Record<string, unknown>>;
    }) => {
      const entry = metadata["collectionEntry"];
      return typeof entry === "object" &&
        entry !== null &&
        "filePosition" in entry &&
        typeof entry.filePosition === "string"
        ? { sheetNumber: null, filePosition: entry.filePosition }
        : null;
    },
  } satisfies HeldDecisionAttachment<string>;
  const sibling = await f.host({
    sourceId: f.collection.id,
    metadata: { collectionEntry: { filePosition: "B-24" } },
  });
  const atB25 = {
    ...f.input,
    metadata: { collectionEntry: { filePosition: "B-25" } },
  };
  expect(await f.match(atB25, positioned)).toEqual({ type: "none" });
  expect(
    await f.match(
      { ...f.input, metadata: { collectionEntry: { filePosition: "B-24" } } },
      positioned,
    ),
  ).toMatchObject({ type: "one", host: { id: sibling } });
});

test("approved retired aliases collapse before the bounded candidate cap", async () => {
  const f = await fixture(4);
  const hostId = await f.host();
  for (let n = 0; n < 12; n += 1) {
    const retiredId = await f.host();
    await db.insert(caseLawDecisionAliases).values({
      retiredDecisionId: retiredId,
      canonicalDecisionId: hostId,
      pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
    });
  }
  expect(await f.match()).toMatchObject({ type: "one", host: { id: hostId } });
});

test("primary ECLI and canonical tuple disagreement parks instead of selecting either host", async () => {
  const f = await fixture(5);
  const ecli = f.ecli;
  const ecliId = await f.host({
    caseNumber: "24-99",
    docketFamilyKey: "24-99",
    ecli,
  });
  const tupleId = await f.host();
  expect(await f.match({ ...f.input, ecli })).toMatchObject({
    type: "review",
    evidence: {
      status: "conflict",
      ecliCandidateIds: [ecliId],
      courtDocketDateCandidateIds: [tupleId],
    },
  });
});

test("ambiguous candidates distinguish a full page from an overflow", async () => {
  const f = await fixture(11);
  const hosts = [];
  for (let index = 0; index < HELD_DECISION_AMBIGUOUS_CANDIDATES_MAX; index++) {
    hosts.push(await f.host());
  }
  expect(await f.match()).toMatchObject({
    type: "review",
    candidateDecisionIds: hosts.toSorted(),
    evidence: { status: "ambiguous", completeness: "complete" },
  });
  await f.host();
  expect(await f.match()).toMatchObject({
    type: "review",
    candidateDecisionIds: [],
    evidence: { status: "ambiguous", completeness: "overflow" },
  });
});

test("Czech absent and explicit zero senate share a stored legacy tuple without rewriting ECLI", async () => {
  const f = await fixture(6);
  const hostEcli = "ECLI:CZ:NS:2003:0.TS.42.2017.1";
  const hostId = await f.host({
    country: "CZE",
    language: "cs",
    court: czechCourt.name,
    courtId: czechCourt.id,
    caseNumber: "0 Ts 42/2003",
    docketFamilyKey: "0ts42/2003",
    ecli: hostEcli,
  });
  const input = {
    ...f.input,
    country: "CZE",
    language: "cs",
    court: czechCourt.name,
    courtId: undefined,
    caseNumber: "Ts 42/2003",
    ecli: "ECLI:CZ:NS:2003:0.TS.42.2003.1",
  };
  expect(await f.match(input)).toMatchObject({
    type: "one",
    basis: "court-docket-date",
    host: { id: hostId, ecli: hostEcli },
  });
});

test("an EU number attaches to its case under either spelling and never to another court's case", async () => {
  const f = await fixture(7);
  const eu = (caseNumber: string, court: string, decisionDate: string) => ({
    ...f.input,
    country: "EU",
    language: "en",
    court,
    courtId: undefined,
    caseNumber,
    decisionDate,
  });
  // Numbered before 1989: held under the bare number, observed with `C-`.
  const bareHost = await f.host({
    country: "EU",
    language: "en",
    court: "Court of Justice",
    courtId: null,
    caseNumber: "905/86",
    docketFamilyKey: docketFamilyKeyOf("905/86", "EU"),
    decisionDate: "1988-02-09",
  });
  expect(
    await f.match(eu("C-905/86", "Court of Justice", "1988-02-09")),
  ).toMatchObject({
    type: "one",
    basis: "court-docket-date",
    host: { id: bareHost },
  });
  // From 1989 a bare number names no court: the General Court's case of the
  // number is another case, so it is never the one held.
  await f.host({
    country: "EU",
    language: "en",
    court: "General Court",
    courtId: null,
    caseNumber: "T-812/95",
    docketFamilyKey: docketFamilyKeyOf("T-812/95", "EU"),
    decisionDate: "1996-05-02",
  });
  expect(
    await f.match(eu("812/95", "General Court", "1996-05-02")),
  ).not.toMatchObject({
    type: "one",
  });
});

test("placeholder and prose ECLIs cannot bypass missing ruling identity", () => {
  expect(heldDecisionEcliIdentity("CZE", "N/A")).toBeNull();
  expect(
    heldDecisionEcliIdentity("CZE", "See ECLI:CZ:NS:2024:1 for context"),
  ).toBeNull();
});

test.each([
  { index: 9, incoming: "ECLI:EU:C:2024:9", stored: "EU:C:2024:9" },
  { index: 10, incoming: "EU:C:2024:10", stored: "ECLI:EU:C:2024:10" },
])(
  "legacy European primary ECLI is found without a projection: $incoming",
  async ({ index, incoming, stored }) => {
    const f = await fixture(index);
    const id = await f.host({
      country: "EU",
      court: "Court of Justice",
      courtId: null,
      ecli: stored,
    });
    const identity =
      heldDecisionEcliIdentity("EU", incoming) ??
      panic("European fixture ECLI invalid");
    const result = await createIngestionRoleScopedDb(db)(
      async (tx) =>
        await readHeldDecisionCandidates(tx, {
          country: "EU",
          court: "Court of Justice",
          courtId: undefined,
          sourceId: f.collection.id,
          collectionAdapterKeys: [f.collection.adapterKey],
          role: "host",
          path: {
            basis: "ecli",
            keys: identity.keys,
            primaryValues: identity.primaryValues,
          },
        }),
    );
    expect(result).toMatchObject({ type: "complete", rows: [{ id }] });
  },
);

const highCourt =
  directoryCourtIdentities("CZE").find(
    ({ name }) => name === "Vrchní soud v Praze",
  ) ?? panic("Czech high court fixture is absent");
const czech = {
  country: "CZE",
  language: "cs",
  court: highCourt.name,
  courtId: highCourt.id,
  decisionDate: "2003-05-21",
};

test.each([
  { incoming: "8 To 90/03", stored: "8 To 90/2003", key: "8to90/2003" },
  { incoming: "8 To 91/2003", stored: "8 To 91/03", key: "8to91/03" },
  { incoming: "Ts 92/03", stored: "0 Ts 92/2003", key: "0ts92/2003" },
  { incoming: "0 Ts 93/2003", stored: "Ts 93/03", key: null },
  { incoming: "8 To 94/03", stored: "8 To 94/2003", key: null },
])(
  "dated Czech attachment from $incoming to $stored",
  async ({ incoming, stored, key }) => {
    const f = await fixture(30);
    const id = await f.host({
      ...czech,
      caseNumber: stored,
      docketFamilyKey: key,
    });
    expect(
      await f.match({
        ...f.input,
        ...czech,
        courtId: undefined,
        caseNumber: incoming,
      }),
    ).toMatchObject({
      type: "one",
      basis: "court-docket-date",
      host: { id },
    });
  },
);

test("year alternatives require the same court, day and century and leave competing orders for review", async () => {
  const f = await fixture(31);
  const input = {
    ...f.input,
    ...czech,
    courtId: undefined,
    caseNumber: "8 To 95/03",
  };
  const full = {
    ...czech,
    caseNumber: "8 To 95/2003",
    docketFamilyKey: "8to95/2003",
  };
  await f.host({ ...full, decisionDate: "2003-05-22" });
  await f.host({ ...full, courtId: czechCourt.id, court: czechCourt.name });
  await f.host({
    ...full,
    caseNumber: "8 To 95/1903",
    docketFamilyKey: "8to95/1903",
  });
  expect(await f.match(input)).toEqual({ type: "none" });
  const first = await f.host({ ...full, sheetNumber: "24" });
  // This collection compares no sheets, so a stated one stays in its own year
  // spelling; only the record that names no sheet reaches the other.
  for (const stated of [
    { ...input, sheetNumber: "25" },
    { ...input, caseNumber: "8 To 95/03 - II." },
    { ...input, caseNumber: "8 To 95 / 03 - II., III." },
  ]) {
    expect(await f.match(stated)).toEqual({ type: "none" });
  }
  const second = await f.host({
    ...czech,
    caseNumber: input.caseNumber,
    docketFamilyKey: "8to95/03",
    sheetNumber: "25",
  });
  expect(await f.match(input)).toMatchObject({
    type: "review",
    candidateDecisionIds: [first, second].toSorted(),
    evidence: { status: "ambiguous" },
  });
  expect(
    await f.match(
      { ...input, sheetNumber: "24" },
      {
        ...f.declaration,
        orderMarkOf: ({ sheetNumber }) => ({
          sheetNumber: sheetNumber ?? null,
          filePosition: null,
        }),
      },
    ),
  ).toMatchObject({ type: "one", host: { id: first } });
});

test("dated attachment lookup can use both docket indexes", async () => {
  const f = await fixture(32);
  // With only a handful of decisions the country index covers the whole
  // fixture cheaply. Give the planner a choice among many same-day files.
  await db.execute(sql`
    INSERT INTO ${caseLawDecisions}
      (id, source_id, country, language, court, court_id, decision_date,
       case_number, docket_family_key, created_at, updated_at)
    SELECT gen_random_uuid(), ${f.publisher.id}, 'CZE', 'cs', ${czech.court},
      ${czech.courtId}, ${czech.decisionDate}, '9 To ' || i || '/2003',
      CASE WHEN i % 2 = 0 THEN '9to' || i || '/2003' END, now(), now()
    FROM generate_series(1, 2500) g(i)
  `);
  await db.execute(sql`ANALYZE ${caseLawDecisions}`);
  const queries: { text: string; params: unknown[] }[] = [];
  const ecliIdentity = heldDecisionEcliIdentity(
    "CZE",
    "ECLI:CZ:VSPH:2003:8.TO.90.2003.1",
  );
  expect(ecliIdentity).not.toBeNull();
  const captured = drizzle({
    client,
    logger: {
      logQuery(text, params) {
        if (text.includes("held_candidate_canonical")) {
          queries.push({ text, params });
        }
      },
    },
  });
  await createIngestionRoleScopedDb(captured)(
    async (tx) =>
      await readHeldDecisionCandidates(tx, {
        ...czech,
        sourceId: f.collection.id,
        collectionAdapterKeys: [f.collection.adapterKey],
        role: "host",
        path: {
          basis: "court-docket-date",
          decisionDate: czech.decisionDate,
          caseNumber: "8 To 90/03",
          statedOrder: undefined,
          ecliIdentity,
          docketKeys: ["8to90/03"],
        },
      }),
  );
  const { text, params } = queries.at(0) ?? panic("Missing candidate query");
  expect(JSON.stringify(params)).toContain("8to90/2003");
  const plan = await client.query(`EXPLAIN (COSTS OFF) ${text}`, params);
  const lines = JSON.stringify(plan.rows);
  expect(lines).toContain("case_law_decisions_docket_family_key_idx");
  expect(lines).toContain("case_law_decisions_case_number_idx");
});

test("another year spelling never outweighs an ECLI that names a different decision", async () => {
  const f = await fixture(33);
  const ecli = (order: number) => `ECLI:CZ:VSPH:2003:8.TO.96.2003.${order}`;
  const incoming = {
    ...f.input,
    ...czech,
    courtId: undefined,
    caseNumber: "8 To 96/03",
    ecli: ecli(1),
  };
  const full = {
    ...czech,
    caseNumber: "8 To 96/2003",
    docketFamilyKey: "8to96/2003",
  };
  await f.host({ ...full, ecli: ecli(2) });
  expect(await f.match(incoming)).toEqual({ type: "none" });
  const named = await f.host({
    ...czech,
    sourceId: f.collection.id,
    caseNumber: incoming.caseNumber,
    docketFamilyKey: "8to96/03",
    ecli: ecli(1),
  });
  expect(await f.match(incoming)).toMatchObject({
    type: "one",
    host: { id: named },
  });
  const silent = await f.host({ ...full, ecli: null });
  expect(await f.match(incoming)).toMatchObject({
    type: "one",
    host: { id: silent },
  });
});

test("a retired copy without an ECLI never attaches a record to a decision whose ECLI differs", async () => {
  const f = await fixture(34);
  const ecli = (order: number) => `ECLI:CZ:VSPH:2003:8.TO.97.2003.${order}`;
  const incoming = {
    ...f.input,
    ...czech,
    courtId: undefined,
    caseNumber: "8 To 97/03",
    ecli: ecli(1),
  };
  const retiredCopyOf = async (
    canonicalDecisionId: SafeId<"caseLawDecision">,
  ) => {
    const retiredDecisionId = await f.host({
      ...czech,
      caseNumber: "8 To 97/2003",
      docketFamilyKey: "8to97/2003",
      ecli: null,
    });
    await db.insert(caseLawDecisionAliases).values({
      retiredDecisionId,
      canonicalDecisionId,
      pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
    });
  };
  // The live decision is reached through its retired copy only.
  const live = { ...czech, caseNumber: "live copy", docketFamilyKey: null };
  await retiredCopyOf(await f.host({ ...live, ecli: ecli(2) }));
  expect(await f.match(incoming)).toEqual({ type: "none" });
  const silent = await f.host({ ...live, ecli: null });
  await retiredCopyOf(silent);
  expect(await f.match(incoming)).toMatchObject({
    type: "one",
    host: { id: silent },
  });
});

test("an ECLI kept only among a decision's identifiers still rules out another year spelling", async () => {
  const f = await fixture(35);
  const ecli = (order: number) => `ECLI:CZ:VSPH:2003:8.TO.98.2003.${order}`;
  const incoming = {
    ...f.input,
    ...czech,
    courtId: undefined,
    caseNumber: "8 To 98/03",
    ecli: ecli(1),
  };
  const heldUnder = async (value: string) => {
    const decisionId = await f.host({
      ...czech,
      caseNumber: "8 To 98/2003",
      docketFamilyKey: "8to98/2003",
      ecli: null,
    });
    await db.insert(caseLawDecisionIdentifiers).values({
      decisionId,
      type: DECISION_IDENTIFIER_TYPES.ECLI,
      value,
      normalizedValue: normalizeStructuredDecisionIdentifier({
        type: DECISION_IDENTIFIER_TYPES.ECLI,
        value,
      }),
    });
    return decisionId;
  };
  await heldUnder(ecli(2));
  expect(await f.match(incoming)).toEqual({ type: "none" });
  const named = await heldUnder(ecli(1));
  expect(await f.match(incoming)).toMatchObject({
    type: "one",
    host: { id: named },
  });
});
