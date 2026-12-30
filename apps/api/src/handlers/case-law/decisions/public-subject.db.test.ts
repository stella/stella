import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as v from "valibot";

import { DECISION_READ_RESOLUTION } from "@stll/api-contract/case-law-decision-resolution";
import { DECISION_SUPPLEMENT_KIND } from "@stll/case-law-ingestion-core/decision-supplement-kind";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { projectionDigest } from "@stll/legal-ast/projection-digest";
import { rejectionOf } from "@stll/property-testing/rejection";

import { authRelationsPart } from "@/api/db/auth-schema";
import {
  CASE_LAW_DECISION_ALIAS_PAIR_KIND,
  caseLawDecisionAliases,
  caseLawDecisionRetiredSlugs,
  caseLawDecisions,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import { readDecisionHandler } from "@/api/handlers/case-law/decisions/get";
import { createSafePublicSubjectHandler } from "@/api/handlers/case-law/decisions/public-subject";
import { createHttpApp } from "@/api/http/app";
import { routes } from "@/api/http/route";
import { ACCOUNT_ACCESS } from "@/api/lib/api-handlers";
import type { PublicHandlerConfig } from "@/api/lib/api-handlers";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import {
  metadataWithDecisionAbsorption,
  supplementAnchorPrefix,
} from "@/api/lib/case-law/decision-absorption";
import {
  withRedistributableDecisions,
  withRedistributableSubject,
} from "@/api/lib/case-law/public-subject";
import type { RedistributableDecisionSubject } from "@/api/lib/case-law/public-subject";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { metadataMarkedListingOnly } from "@/api/lib/legal-search/partial-observation-sql";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { serveForTest } from "@/api/tests/helpers/test-server";
import type { TestServer } from "@/api/tests/helpers/test-server";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

const openSourceId = createSafeId<"caseLawSource">();
const closedSourceId = createSafeId<"caseLawSource">();
const openId = createSafeId<"caseLawDecision">();
const closedId = createSafeId<"caseLawDecision">();
const missingId = createSafeId<"caseLawDecision">();
const variantId = createSafeId<"caseLawDecision">();
const unavailableCountryId = createSafeId<"caseLawDecision">();

/** Same budget as the schema push below: an embedded Postgres is not fast. */
const DB_TEST_TIMEOUT_MS = 120_000;

let client: PGlite;
let caseLawDb: CaseLawPublicReadDb;
/** The isolation each transaction was opened with, in order, per request. */
let opened: (string | undefined)[] = [];
/** The handle handed out by each of those opens. */
let handles: CaseLawPublicReadTransaction[] = [];

/**
 * What a gated read may answer with: its own subject, and proof of which
 * transaction its rows came from.
 */
const echoSubject = async (subject: RedistributableDecisionSubject) => ({
  reached: subject.id,
  readOnHandle: handles.indexOf(subject.tx),
  resolution: subject.resolution,
});

beforeAll(
  async () => {
    client = await createTestPglite();
    // Relations for the decision read's relational query.
    const db = drizzle({
      client,
      relations: { ...relations, ...authRelationsPart },
    });
    const readDb = async <T>(
      fn: (tx: CaseLawPublicReadTransaction) => Promise<T>,
      options?: { isolation?: string },
    ) => {
      opened.push(options?.isolation);
      return await withPublicLawReaderRole(db, async (roleTx) => {
        // A fresh delegating handle per open, so a read that reached for its
        // own transaction is visible as a different object, not just a count.
        // SAFETY: a delegating view of the role transaction; the reads only
        // use its select surface.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test handle stands in for a transaction
        const tx = Object.create(roleTx) as CaseLawPublicReadTransaction;
        handles.push(tx);
        return await fn(tx);
      });
    };
    // SAFETY: brand-only wrapper; the reads never inspect the marker.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the branded handle carries no behaviour
    caseLawDb = readDb as unknown as CaseLawPublicReadDb;

    await db.insert(caseLawSources).values([
      caseLawSourceRow({
        adapterKey: ADAPTER_KEYS.CZ_NS,
        id: openSourceId,
        name: "open",
      }),
      caseLawSourceRow({
        adapterKey: ADAPTER_KEYS.CZ_NSS,
        descriptor: {
          allowsDerivedAi: false,
          allowsRedistribution: false,
          attribution: null,
          license: "restricted",
        },
        id: closedSourceId,
        name: "closed",
      }),
    ]);
    await db.insert(caseLawDecisions).values([
      {
        caseNumber: "open",
        country: "CZE",
        court: "Court",
        id: openId,
        language: "cs",
        slug: "open-case",
        sourceId: openSourceId,
      },
      {
        caseNumber: "closed",
        country: "CZE",
        court: "Court",
        id: closedId,
        language: "cs",
        slug: "closed-case",
        sourceId: closedSourceId,
      },
      // Stored with the separator and case a publisher happened to use; the
      // lookup normalises both sides before comparing.
      {
        caseNumber: "variant",
        country: "CZE",
        court: "Court",
        id: variantId,
        language: "pt_BR",
        slug: "variant-case",
        sourceId: openSourceId,
      },
      {
        caseNumber: "unavailable-country",
        country: "XAA",
        court: "Court",
        id: unavailableCountryId,
        language: "xx",
        slug: "unavailable-country-case",
        sourceId: openSourceId,
      },
    ]);
  },
  { timeout: 120_000 },
);

/** One server for the file, started on the first request once the database is up. */
let server: TestServer | undefined;

afterAll(async () => {
  await server?.stop();
  await client.close();
});

/** A throwaway route per locator kind; the handler echoes the subject it got. */
const app = () => {
  const byId = createSafePublicSubjectHandler({
    config: {
      effect: "read",
      contract: "patch",
      cache: { kind: "none" },
      accountAccess: ACCOUNT_ACCESS.sandbox,
      mcp: { type: "internal", reason: "public_indexing" },
      params: v.object({ decisionId: resourceIdSchema("caseLawDecision") }),
    } satisfies PublicHandlerConfig,
    caseLawDb,
    locate: ({ params: { decisionId } }) => ({ kind: "id", id: decisionId }),
    read: async (subject) => await echoSubject(subject),
  });
  const bySlug = createSafePublicSubjectHandler({
    config: {
      effect: "read",
      contract: "patch",
      cache: { kind: "none" },
      accountAccess: ACCOUNT_ACCESS.sandbox,
      mcp: { type: "internal", reason: "public_indexing" },
      params: v.object({ slug: v.string() }),
      query: v.object({
        country: v.string(),
        language: v.optional(v.string()),
      }),
    } satisfies PublicHandlerConfig,
    caseLawDb,
    locate: ({ params: { slug }, query: { country, language } }) => ({
      kind: "slug",
      country,
      slug,
      language,
    }),
    read: async (subject) => await echoSubject(subject),
  });
  return createHttpApp({
    routes: routes({
      "/d/:decisionId": { GET: byId },
      "/s/:slug": { GET: bySlug },
    }),
    middleware: [errorBoundary],
  });
};

const get = async (path: string) => {
  opened = [];
  handles = [];
  server ??= serveForTest(app());
  return await server.fetch(new Request(`http://localhost${path}`));
};

test(
  "a restricted or missing subject is not found, by id and by slug",
  async () => {
    for (const path of [
      `/d/${closedId}`,
      `/d/${missingId}`,
      `/d/${unavailableCountryId}`,
      "/s/closed-case?country=CZE",
      "/s/no-such-slug?country=CZE",
      "/s/unavailable-country-case?country=CZE",
      "/s/open-case?country=XAA",
      "/s/open-case?country=CZE&language=xx_notalanguage!",
      "/s/open-case?country=POL",
    ]) {
      const response = await get(path);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ message: "Decision not found" });
    }
  },
  DB_TEST_TIMEOUT_MS,
);

test(
  "a redistributable subject reaches the handler as the gated subject",
  async () => {
    for (const path of [
      `/d/${openId}`,
      "/s/open-case?country=CZE",
      "/s/open-case?country=cze&language=CS",
    ]) {
      const response = await get(path);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ reached: openId });
    }
  },
  DB_TEST_TIMEOUT_MS,
);

test(
  "public decision reads describe available document content",
  async () => {
    const storedAst = {
      version: 1,
      source: {
        system: "test",
        documentId: "served-ast",
        webUrl: "https://example.test/decision",
        printUrl: "",
      },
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
          id: "paragraph-1",
          anchorId: "p-1",
          type: "paragraph",
          inlines: [{ type: "text", text: "Served text" }],
          plainText: "Served text",
        },
      ],
    } satisfies DocumentAst;
    const astId = createSafeId<"caseLawDecision">();
    const bodylessId = createSafeId<"caseLawDecision">();
    const redactedId = createSafeId<"caseLawDecision">();
    const db = drizzle({ client });
    await db.insert(caseLawDecisions).values([
      {
        caseNumber: "served-ast",
        country: "CZE",
        court: "Court",
        documentAst: storedAst,
        id: astId,
        language: "cs",
        sourceUrl: "https://example.test/served-ast",
        sourceId: openSourceId,
      },
      {
        caseNumber: "bodyless-ast",
        country: "CZE",
        court: "Court",
        id: bodylessId,
        language: "cs",
        sourceUrl: "https://example.test/bodyless-ast",
        sourceId: openSourceId,
      },
      {
        caseNumber: "redacted-ast",
        country: "CZE",
        court: "Court",
        id: redactedId,
        language: "cs",
        redactedAt: new Date("2026-01-01T00:00:00Z"),
        sourceUrl: "https://example.test/redacted-ast",
        sourceId: openSourceId,
      },
    ]);
    const read = async (id: SafeId<"caseLawDecision">) => {
      const result = await withRedistributableSubject(
        caseLawDb,
        "pages",
        { kind: "id", id },
        async (subject) =>
          await readDecisionHandler({
            subject,
            readCourtWeights: async () => await Promise.resolve(new Map()),
          }),
      );
      if (result === null || !("documentPending" in result)) {
        throw new Error("Expected a public decision read");
      }
      return result;
    };

    const served = await read(astId);
    expect(served.documentAstSource).toBe("row");
    expect(served.projectionDigest).toBe(await projectionDigest(storedAst));
    expect(served.documentAst).not.toEqual(storedAst);

    const withoutAst = await read(bodylessId);
    expect(withoutAst.documentAstSource).toBeNull();
    expect(withoutAst.projectionDigest).toBeNull();
    expect((await get(`/d/${redactedId}`)).status).toBe(404);
  },
  DB_TEST_TIMEOUT_MS,
);

test(
  "slug language matching normalises separator and case on both sides",
  async () => {
    for (const path of [
      "/s/variant-case?country=CZE&language=pt-br",
      "/s/variant-case?country=CZE&language=PT_BR",
      "/s/variant-case?country=CZE&language=pt_br",
    ]) {
      const response = await get(path);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ reached: variantId });
    }
    // A different tag must still miss, so the normalisation is not a wildcard.
    expect((await get("/s/variant-case?country=CZE&language=pt")).status).toBe(
      404,
    );
  },
  DB_TEST_TIMEOUT_MS,
);

test(
  "the resolver answers the same way outside a route",
  async () => {
    expect(
      await withRedistributableSubject(
        caseLawDb,
        "pages",
        { kind: "id", id: closedId },
        async (subject) => subject.id,
      ),
    ).toBeNull();
    expect(
      await withRedistributableSubject(
        caseLawDb,
        "pages",
        { kind: "id", id: openId },
        async (subject) => subject.id,
      ),
    ).toBe(openId);
  },
  DB_TEST_TIMEOUT_MS,
);

test(
  "the gate and the read share one repeatable-read transaction",
  async () => {
    // The window this closes: gate in one transaction, read in another, and
    // a source turned restricted in between still answers with content under
    // a brand that says "gated". One transaction leaves no in-between, and
    // repeatable read makes every statement under it see the state the gate
    // judged.
    const response = await get(`/d/${openId}`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      reached: openId,
      // The first (and only) transaction of the request: the read's rows
      // come from the one that approved the subject.
      readOnHandle: 0,
      resolution: { type: DECISION_READ_RESOLUTION.DIRECT },
    });
    expect(opened).toEqual(["repeatable-read"]);
  },
  DB_TEST_TIMEOUT_MS,
);

test(
  "revoking a source stops the endpoint answering for its decisions",
  async () => {
    const db = drizzle({ client });
    const revoked = createSafeId<"caseLawSource">();
    const decision = createSafeId<"caseLawDecision">();
    await db.insert(caseLawSources).values([
      caseLawSourceRow({
        adapterKey: ADAPTER_KEYS.CZ_US,
        id: revoked,
        name: "revoked",
      }),
    ]);
    await db.insert(caseLawDecisions).values([
      {
        caseNumber: "revoked",
        country: "CZE",
        court: "Court",
        id: decision,
        language: "cs",
        slug: "revoked-case",
        sourceId: revoked,
      },
    ]);
    expect((await get(`/d/${decision}`)).status).toBe(200);

    await db
      .update(caseLawSources)
      .set({
        descriptor: {
          allowsDerivedAi: false,
          allowsRedistribution: false,
          attribution: null,
          license: "restricted",
        },
      })
      .where(eq(caseLawSources.id, revoked));

    // The gate reads the policy on every request, so the next one is closed.
    const after = await get(`/d/${decision}`);
    expect(after.status).toBe(404);
    expect(await after.json()).toEqual({ message: "Decision not found" });
  },
  DB_TEST_TIMEOUT_MS,
);

type AbsorbedRowOptions = {
  slug: string;
  sourceDocumentId: string;
  judgmentId: SafeId<"caseLawDecision">;
};

/**
 * A supplement row absorbed into `judgmentId`, marked through the writers
 * the absorption itself uses.
 */
const insertAbsorbedRow = async ({
  slug,
  sourceDocumentId,
  judgmentId,
}: AbsorbedRowOptions): Promise<SafeId<"caseLawDecision">> => {
  const db = drizzle({ client });
  const id = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    caseNumber: "absorbed",
    country: "CZE",
    court: "Court",
    id,
    language: "cs",
    slug,
    sourceDocumentId,
    sourceId: openSourceId,
  });
  await db
    .update(caseLawDecisions)
    .set({
      metadata: metadataWithDecisionAbsorption(
        metadataMarkedListingOnly(caseLawDecisions.metadata),
        {
          decisionId: judgmentId,
          kind: DECISION_SUPPLEMENT_KIND.REASONS,
          sourceDocumentId,
        },
      ),
    })
    .where(eq(caseLawDecisions.id, id));
  return id;
};

test(
  "an absorbed supplement's id and slug reach the judgment it went into",
  async () => {
    const absorbedId = await insertAbsorbedRow({
      slug: "absorbed-reasons",
      sourceDocumentId: "syn-reasons-1",
      judgmentId: openId,
    });
    const resolution = {
      type: DECISION_READ_RESOLUTION.ABSORBED_SUPPLEMENT,
      absorbedDecisionId: absorbedId,
      anchorPrefix: supplementAnchorPrefix({
        kind: DECISION_SUPPLEMENT_KIND.REASONS,
        sourceDocumentId: "syn-reasons-1",
      }),
    };

    for (const path of [
      `/d/${absorbedId}`,
      "/s/absorbed-reasons?country=CZE",
    ]) {
      const response = await get(path);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        reached: openId,
        readOnHandle: 0,
        resolution,
      });
    }

    // The decision read answers with the judgment itself, and says why.
    const read = await withRedistributableSubject(
      caseLawDb,
      "pages",
      { kind: "id", id: absorbedId },
      async (subject) =>
        await readDecisionHandler({
          subject,
          readCourtWeights: async () => await Promise.resolve(new Map()),
        }),
    );
    expect(read).toMatchObject({ id: openId, caseNumber: "open", resolution });
  },
  DB_TEST_TIMEOUT_MS,
);

test(
  "an absorbed supplement is not found unless its judgment passes the gate",
  async () => {
    const db = drizzle({ client });
    const unpublishedJudgment = createSafeId<"caseLawDecision">();
    await db.insert(caseLawDecisions).values({
      caseNumber: "unpublished",
      country: "CZE",
      court: "Court",
      id: unpublishedJudgment,
      language: "cs",
      sourceId: openSourceId,
    });
    await db
      .update(caseLawDecisions)
      .set({ metadata: metadataMarkedListingOnly(caseLawDecisions.metadata) })
      .where(eq(caseLawDecisions.id, unpublishedJudgment));

    for (const [index, judgmentId] of [
      closedId,
      missingId,
      unavailableCountryId,
      unpublishedJudgment,
    ].entries()) {
      const absorbedId = await insertAbsorbedRow({
        slug: `absorbed-into-hidden-${String(index)}`,
        sourceDocumentId: `syn-hidden-${String(index)}`,
        judgmentId,
      });
      for (const path of [
        `/d/${absorbedId}`,
        `/s/absorbed-into-hidden-${String(index)}?country=CZE`,
      ]) {
        const response = await get(path);
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({
          message: "Decision not found",
        });
      }
    }
  },
  DB_TEST_TIMEOUT_MS,
);

test(
  "an erased absorbed supplement is not found",
  async () => {
    const db = drizzle({ client });
    const absorbedId = await insertAbsorbedRow({
      slug: "absorbed-erased-reasons",
      sourceDocumentId: "syn-erased-reasons",
      judgmentId: openId,
    });
    const resolve = async (id: SafeId<"caseLawDecision">) =>
      await withRedistributableSubject(
        caseLawDb,
        "pages",
        { kind: "id", id },
        async (subject) => subject.id,
      );

    expect(await resolve(absorbedId)).toBe(openId);

    await db
      .update(caseLawDecisions)
      .set({ redactedAt: new Date("2026-10-11T12:00:00.000Z") })
      .where(eq(caseLawDecisions.id, absorbedId));

    expect(await resolve(absorbedId)).toBe(await resolve(missingId));
    expect(await resolve(absorbedId)).toBeNull();
  },
  DB_TEST_TIMEOUT_MS,
);

/** A published decision retired into `canonicalId` by an alias. */
const insertRetiredCopy = async (
  slug: string,
  canonicalId: SafeId<"caseLawDecision">,
  sourceId = openSourceId,
): Promise<SafeId<"caseLawDecision">> => {
  const db = drizzle({ client });
  const id = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    caseNumber: slug,
    country: "CZE",
    court: "Court",
    id,
    language: "cs",
    slug,
    sourceId,
  });
  await db.insert(caseLawDecisionAliases).values({
    retiredDecisionId: id,
    canonicalDecisionId: canonicalId,
    pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
  });
  return id;
};

const insertDecision = async (
  slug: string,
  values: Partial<typeof caseLawDecisions.$inferInsert> = {},
): Promise<SafeId<"caseLawDecision">> => {
  const id = createSafeId<"caseLawDecision">();
  await drizzle({ client })
    .insert(caseLawDecisions)
    .values({
      caseNumber: slug,
      country: "CZE",
      court: "Court",
      id,
      language: "cs",
      slug,
      sourceId: openSourceId,
      ...values,
    });
  return id;
};

test("a retired copy's id and slug reach its canonical copy", async () => {
  const retiredId = await insertRetiredCopy("retired-copy", openId);
  const resolution = {
    type: DECISION_READ_RESOLUTION.RETIRED_COPY,
    retiredDecisionId: retiredId,
  };

  for (const path of [`/d/${retiredId}`, "/s/retired-copy?country=CZE"]) {
    const response = await get(path);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      reached: openId,
      readOnHandle: 0,
      resolution,
    });
  }

  const read = await withRedistributableSubject(
    caseLawDb,
    "pages",
    { kind: "id", id: retiredId },
    async (subject) =>
      await readDecisionHandler({
        subject,
        readCourtWeights: async () => await Promise.resolve(new Map()),
      }),
  );
  expect(read).toMatchObject({ id: openId, caseNumber: "open", resolution });
});

test("a retired copy answers for itself again once its alias is gone", async () => {
  const retiredId = await insertRetiredCopy("retired-then-back", openId);
  const response = await get(`/d/${retiredId}`);
  expect(await response.json()).toMatchObject({ reached: openId });

  await drizzle({ client })
    .delete(caseLawDecisionAliases)
    .where(eq(caseLawDecisionAliases.retiredDecisionId, retiredId));

  expect(await (await get(`/d/${retiredId}`)).json()).toMatchObject({
    reached: retiredId,
    resolution: { type: DECISION_READ_RESOLUTION.DIRECT },
  });
});

/** Every state that takes a stored decision off the public surface. */
const UNAVAILABLE_STATES = [
  { state: "restricted", change: () => ({ sourceId: closedSourceId }) },
  { state: "unlisted", change: () => ({ country: "XAA" }) },
  {
    state: "listing-only",
    change: () => ({
      metadata: metadataMarkedListingOnly(caseLawDecisions.metadata),
    }),
  },
  {
    state: "erased",
    change: () => ({ redactedAt: new Date("2026-10-11T12:00:00.000Z") }),
  },
];

test.each(UNAVAILABLE_STATES)(
  "a retired copy of a decision that is $state answers as that decision does",
  async ({ state, change }) => {
    const canonicalSlug = `canonical-${state}`;
    const retiredSlug = `retired-into-${state}`;
    const canonicalId = await insertDecision(canonicalSlug);
    const retiredId = await insertRetiredCopy(retiredSlug, canonicalId);
    const answerTo = async (path: string) => {
      const response = await get(path);
      return { status: response.status, body: await response.json() };
    };
    const addresses = [
      { retired: `/d/${retiredId}`, canonical: `/d/${canonicalId}` },
      {
        retired: `/s/${retiredSlug}?country=CZE`,
        canonical: `/s/${canonicalSlug}?country=CZE`,
      },
    ];
    for (const { retired } of addresses) {
      expect(await answerTo(retired)).toMatchObject({
        status: 200,
        body: { reached: canonicalId },
      });
    }

    await drizzle({ client })
      .update(caseLawDecisions)
      .set(change())
      .where(eq(caseLawDecisions.id, canonicalId));

    for (const { retired, canonical } of addresses) {
      const answer = await answerTo(retired);
      expect(answer).toEqual(await answerTo(canonical));
      expect(answer).toEqual({
        status: 404,
        body: { message: "Decision not found" },
      });
    }
  },
);

test("an erased retired copy is not found, though its alias still names it", async () => {
  const retiredId = await insertRetiredCopy("retired-erased", openId);
  await drizzle({ client })
    .update(caseLawDecisions)
    .set({ redactedAt: new Date("2026-10-11T12:00:00.000Z") })
    .where(eq(caseLawDecisions.id, retiredId));

  for (const path of [`/d/${retiredId}`, "/s/retired-erased?country=CZE"]) {
    expect((await get(path)).status).toBe(404);
  }
});

test("reasons absorbed into a retired judgment reach its canonical copy", async () => {
  const retiredJudgment = await insertRetiredCopy("retired-judgment", openId);
  const absorbedId = await insertAbsorbedRow({
    slug: "reasons-of-retired",
    sourceDocumentId: "syn-reasons-of-retired",
    judgmentId: retiredJudgment,
  });

  expect(await (await get(`/d/${absorbedId}`)).json()).toMatchObject({
    reached: openId,
    resolution: {
      type: DECISION_READ_RESOLUTION.ABSORBED_SUPPLEMENT,
      absorbedDecisionId: absorbedId,
    },
  });
});

test("a batch read gives a retired copy no subject", async () => {
  const retiredId = await insertRetiredCopy("retired-in-batch", openId);
  expect(
    await withRedistributableDecisions(
      caseLawDb,
      "pages",
      [retiredId, openId],
      async (subjects) => await Promise.resolve(subjects.map(({ id }) => id)),
    ),
  ).toEqual([openId]);
});

test(
  "alias writes preserve retries and refuse cycles, chains, identity changes and stale targets",
  async () => {
    const db = drizzle({ client });
    const first = createSafeId<"caseLawDecision">();
    const later = createSafeId<"caseLawDecision">();
    const middle = createSafeId<"caseLawDecision">();
    const final = createSafeId<"caseLawDecision">();
    await db.insert(caseLawDecisions).values(
      [first, later, middle, final].map((id) => ({
        id,
        sourceId: openSourceId,
        country: "CZE",
        court: "Nejvyšší soud",
        language: "cs",
        caseNumber: id,
      })),
    );
    const alias = {
      retiredDecisionId: first,
      canonicalDecisionId: middle,
      pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
    };
    await db.insert(caseLawDecisionAliases).values(alias);
    const initial = await db
      .select()
      .from(caseLawDecisionAliases)
      .where(eq(caseLawDecisionAliases.retiredDecisionId, first));
    expect(initial).toMatchObject([alias]);
    await db
      .insert(caseLawDecisionAliases)
      .values(alias)
      .onConflictDoUpdate({
        target: caseLawDecisionAliases.retiredDecisionId,
        set: { canonicalDecisionId: middle },
      });
    expect(
      await db
        .select()
        .from(caseLawDecisionAliases)
        .where(eq(caseLawDecisionAliases.retiredDecisionId, first)),
    ).toEqual(initial);
    for (const patch of [
      { canonicalDecisionId: final },
      { retiredDecisionId: later },
      { createdAt: new Date("2000-01-01T00:00:00Z") },
      { pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.collectionPart },
    ]) {
      expect(
        await rejectionOf(
          db
            .update(caseLawDecisionAliases)
            .set(patch)
            .where(eq(caseLawDecisionAliases.retiredDecisionId, first))
            .execute(),
        ),
      ).toMatchObject({
        cause: {
          message: expect.stringContaining(
            "Decision alias identity is immutable",
          ),
        },
      });
    }
    expect(
      await rejectionOf(
        db
          .insert(caseLawDecisionAliases)
          .values({
            retiredDecisionId: later,
            canonicalDecisionId: later,
            pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
          })
          .execute(),
      ),
    ).toMatchObject({
      cause: { message: expect.stringContaining("Decision alias cycle") },
    });
    expect(
      await rejectionOf(
        db
          .insert(caseLawDecisionAliases)
          .values({
            retiredDecisionId: later,
            canonicalDecisionId: first,
            pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
          })
          .execute(),
      ),
    ).toMatchObject({
      cause: {
        message: expect.stringContaining("Decision alias target is retired"),
      },
    });
    expect(
      await rejectionOf(
        db
          .insert(caseLawDecisionAliases)
          .values({
            retiredDecisionId: middle,
            canonicalDecisionId: missingId,
            pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
          })
          .execute(),
      ),
    ).toMatchObject({
      cause: {
        message: expect.stringContaining("Decision alias target is not live"),
      },
    });
    expect(
      await rejectionOf(
        db
          .delete(caseLawDecisions)
          .where(eq(caseLawDecisions.id, middle))
          .execute(),
      ),
    ).toMatchObject({
      cause: {
        code: "23001",
        message: expect.stringContaining(
          "case_law_decision_aliases_canonical_fk",
        ),
      },
    });
    // Retiring a survivor would move the aliases that point at it, so it is
    // refused rather than chained.
    expect(
      await rejectionOf(
        db
          .insert(caseLawDecisionAliases)
          .values({
            retiredDecisionId: middle,
            canonicalDecisionId: final,
            pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
          })
          .execute(),
      ),
    ).toMatchObject({
      cause: {
        message: expect.stringContaining(
          "Decision alias identity is immutable",
        ),
      },
    });
    await db.delete(caseLawDecisions).where(eq(caseLawDecisions.id, first));
    // A retry after retirement keeps the alias as it was.
    await db
      .insert(caseLawDecisionAliases)
      .values(alias)
      .onConflictDoUpdate({
        target: caseLawDecisionAliases.retiredDecisionId,
        set: { canonicalDecisionId: middle },
      });
    expect(
      await db
        .select()
        .from(caseLawDecisionAliases)
        .where(eq(caseLawDecisionAliases.retiredDecisionId, first)),
    ).toEqual(initial);
  },
  DB_TEST_TIMEOUT_MS,
);

test(
  "only ingestion can register aliases; the public reader reads where they point, the request role nothing",
  async () => {
    const db = drizzle({ client });
    const retiredId = createSafeId<"caseLawDecision">();
    await db.insert(caseLawDecisions).values({
      id: retiredId,
      sourceId: openSourceId,
      country: "CZE",
      court: "Court",
      language: "cs",
      caseNumber: retiredId,
    });
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL ROLE stella_ingestion`);
      await tx.insert(caseLawDecisionAliases).values({
        retiredDecisionId: retiredId,
        canonicalDecisionId: openId,
        pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
      });
    });
    const readAliasAs = async (
      role: "stella" | "stella_public_law_reader",
      column: "canonicalDecisionId" | "createdAt",
    ) =>
      await db.transaction(async (tx) => {
        await tx.execute(sql.raw(`SET LOCAL ROLE ${role}`));
        return await tx
          .select({ value: caseLawDecisionAliases[column] })
          .from(caseLawDecisionAliases)
          .where(eq(caseLawDecisionAliases.retiredDecisionId, retiredId));
      });
    expect(
      await readAliasAs("stella_public_law_reader", "canonicalDecisionId"),
    ).toEqual([{ value: openId }]);
    for (const refused of [
      readAliasAs("stella", "canonicalDecisionId"),
      readAliasAs("stella_public_law_reader", "createdAt"),
    ]) {
      expect(await rejectionOf(refused)).toMatchObject({
        cause: { message: expect.stringContaining("permission denied") },
      });
    }
    expect(
      await rejectionOf(
        db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL ROLE stella_public_law_reader`);
          await tx
            .update(caseLawDecisionAliases)
            .set({ canonicalDecisionId: variantId })
            .where(eq(caseLawDecisionAliases.retiredDecisionId, retiredId));
        }),
      ),
    ).toMatchObject({
      cause: { message: expect.stringContaining("permission denied") },
    });
    expect(
      await rejectionOf(
        db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL ROLE stella_ingestion`);
          await tx
            .delete(caseLawDecisionAliases)
            .where(eq(caseLawDecisionAliases.retiredDecisionId, retiredId));
        }),
      ),
    ).toMatchObject({
      cause: { message: expect.stringContaining("permission denied") },
    });
  },
  DB_TEST_TIMEOUT_MS,
);

test(
  "alias registration requires a live retired row from the survivor's publisher",
  async () => {
    const db = drizzle({ client });
    for (const { retiredDecisionId, message } of [
      {
        retiredDecisionId: createSafeId<"caseLawDecision">(),
        message: "Register decision alias before retirement",
      },
      {
        retiredDecisionId: closedId,
        message: "Decision alias crosses publisher sources",
      },
    ]) {
      expect(
        await rejectionOf(
          db
            .insert(caseLawDecisionAliases)
            .values({
              retiredDecisionId,
              canonicalDecisionId: openId,
              pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
            })
            .execute(),
        ),
      ).toMatchObject({
        cause: { message: expect.stringContaining(message) },
      });
      expect(
        await db
          .select()
          .from(caseLawDecisionAliases)
          .where(
            eq(caseLawDecisionAliases.retiredDecisionId, retiredDecisionId),
          ),
      ).toEqual([]);
    }
  },
  DB_TEST_TIMEOUT_MS,
);

/** Insert a decision under `slug`, then move it through `moves` in order. */
const insertMovedDecision = async ({
  slug,
  sourceId,
  moves,
}: {
  slug: string;
  sourceId: SafeId<"caseLawSource">;
  moves: readonly string[];
}): Promise<SafeId<"caseLawDecision">> => {
  const db = drizzle({ client });
  const id = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    caseNumber: slug,
    country: "CZE",
    court: "Court",
    id,
    language: "cs",
    slug,
    sourceId,
  });
  for (const next of moves) {
    // Each move retires the slug the one before it set.
    await db
      .update(caseLawDecisions)
      .set({ slug: next })
      .where(eq(caseLawDecisions.id, id));
  }
  return id;
};

const retiredSlugRows = async (decisionId: SafeId<"caseLawDecision">) =>
  (
    await drizzle({ client })
      .select({
        slug: caseLawDecisionRetiredSlugs.slug,
        decisionId: caseLawDecisionRetiredSlugs.decisionId,
      })
      .from(caseLawDecisionRetiredSlugs)
      .where(eq(caseLawDecisionRetiredSlugs.decisionId, decisionId))
  ).toSorted((left, right) => (left.slug < right.slug ? -1 : 1));

test(
  "every slug a decision gave up leads straight to it, and taking one back makes it current",
  async () => {
    const id = await insertMovedDecision({
      slug: "moving-a",
      sourceId: openSourceId,
      moves: ["moving-b", "moving-c"],
    });
    // Each old slug names the decision, never the slug that replaced it.
    expect(await retiredSlugRows(id)).toEqual([
      { slug: "moving-a", decisionId: id },
      { slug: "moving-b", decisionId: id },
    ]);
    for (const slug of ["moving-a", "moving-b", "moving-c"]) {
      const response = await get(`/s/${slug}?country=CZE`);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ reached: id });
    }
    // The country and language rules are the current slug's.
    for (const path of [
      "/s/moving-a?country=POL",
      "/s/moving-a?country=XAA",
      "/s/moving-b?country=CZE&language=en",
    ]) {
      const response = await get(path);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ message: "Decision not found" });
    }

    await drizzle({ client })
      .update(caseLawDecisions)
      .set({ slug: "moving-a" })
      .where(eq(caseLawDecisions.id, id));
    expect(await retiredSlugRows(id)).toEqual([
      { slug: "moving-b", decisionId: id },
      { slug: "moving-c", decisionId: id },
    ]);
    for (const slug of ["moving-a", "moving-b", "moving-c"]) {
      const response = await get(`/s/${slug}?country=CZE`);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ reached: id });
    }
  },
  DB_TEST_TIMEOUT_MS, // timeout: nine requests, each its own engine transaction under the reader role
);

test(
  "a slug a hidden decision gave up answers exactly like an unknown one",
  async () => {
    await insertMovedDecision({
      slug: "hidden-a",
      sourceId: closedSourceId,
      moves: ["hidden-b"],
    });
    const unknown = await get("/s/never-a-slug?country=CZE");
    for (const slug of ["hidden-a", "hidden-b"]) {
      const response = await get(`/s/${slug}?country=CZE`);
      expect(response.status).toBe(unknown.status);
      expect(await response.json()).toEqual({ message: "Decision not found" });
    }
    expect(await unknown.json()).toEqual({ message: "Decision not found" });
  },
  DB_TEST_TIMEOUT_MS, // timeout: three requests, each its own engine transaction under the reader role
);

test(
  "no other decision takes a slug a decision gave up",
  async () => {
    const owner = await insertMovedDecision({
      slug: "given-up",
      sourceId: openSourceId,
      moves: ["kept"],
    });
    const db = drizzle({ client });
    const other = createSafeId<"caseLawDecision">();
    const refusal = {
      cause: {
        code: "23505",
        constraint: "case_law_decision_retired_slugs_pkey",
      },
    };
    expect(
      await rejectionOf(
        db
          .insert(caseLawDecisions)
          .values({
            caseNumber: "given-up",
            country: "CZE",
            court: "Court",
            id: other,
            language: "cs",
            slug: "given-up",
            sourceId: openSourceId,
          })
          .execute(),
      ),
    ).toMatchObject(refusal);
    expect(
      await rejectionOf(
        db
          .update(caseLawDecisions)
          .set({ slug: "given-up" })
          .where(eq(caseLawDecisions.id, openId))
          .execute(),
      ),
    ).toMatchObject(refusal);
    expect(await retiredSlugRows(owner)).toEqual([
      { slug: "given-up", decisionId: owner },
    ]);
    const response = await get("/s/given-up?country=CZE");
    expect(await response.json()).toMatchObject({ reached: owner });
  },
  DB_TEST_TIMEOUT_MS, // timeout: two refused engine writes and one request under the reader role
);
