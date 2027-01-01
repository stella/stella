import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { and, asc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { LEGISLATION_IDENTITY_MODES } from "@stll/api-contract/legislation-expression";
import { PUBLIC_COUNTRIES } from "@stll/api-contract/public-country-capability";
import {
  createStatutePath,
  createStatuteRouteParams,
  extractStatuteDocumentIdFromRouteParam,
  parseStatutePath,
} from "@stll/api-contract/statute-route";
import { PUBLISHER_REQUEST } from "@stll/case-law-ingestion-core/ingestion-types";
import { rejectionOf } from "@stll/property-testing/rejection";
import { sha256Hex } from "@stll/sha256/bun";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  legislationDocuments,
  legislationSources,
  systemAuditRuns,
} from "@/api/db/schema";
import { resolveLegislationAddressesTx } from "@/api/handlers/legislation/address-owner";
import { readAmendmentAddresses } from "@/api/handlers/legislation/amendment-addresses";
import { readStatuteBySlugHandler } from "@/api/handlers/legislation/by-slug";
import { readPublicLegislationHandler } from "@/api/handlers/legislation/get";
import {
  LEGISLATION_WRITER_CONTRACT,
  runLegislationIngestion,
} from "@/api/handlers/legislation/ingestion";
import type {
  LegislationCorpusDependencies,
  ProcessLegislationResult,
} from "@/api/handlers/legislation/ingestion";
import { backfillStatuteSlugsPage } from "@/api/handlers/legislation/slug-backfill";
import { listStatuteVersionsHandler } from "@/api/handlers/legislation/versions";
import { toSafeId } from "@/api/lib/branded-types";
import { planCorpusDocumentWrite } from "@/api/lib/legal-search/corpus-storage";
import type {
  LegislationDocumentInput,
  VersionWindow,
  VersionWindowEnd,
} from "@/api/lib/legal-search/legislation-ingestion-types";
import { logger } from "@/api/lib/observability/logger";
import { PG_ERROR } from "@/api/lib/pg-error";
import { isRecord } from "@/api/lib/type-guards";
import { processSingleLegislationDocument } from "@/api/tests/helpers/legislation-observation";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

/**
 * The writer finds a version by the publisher's id, adopts a row written
 * before ids existed in place (same UUID), and never lets two writers, or a
 * writer and a stale row, end up overwriting the wrong version.
 */

const SOURCE_ID = toSafeId<"legislationSource">(
  "0198e331-e578-7000-8000-000000000f01",
);
const NAMESPACE = "esel";
/** A source whose versions are told apart by the publisher's id alone. */
const PUBLISHER_SOURCE_ID = toSafeId<"legislationSource">(
  "0198e331-e578-7000-8000-000000000f02",
);
const PUBLISHER_NAMESPACE = "eselpub";
const IRI_BASE = "https://example.test/esel-esb/eli/cz/sb";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;

const corpus = {
  mode: "off",
  write: async (input) => {
    const plan = planCorpusDocumentWrite(input);
    return Result.ok(
      plan.type === "put"
        ? { type: "written" as const, written: plan.written }
        : plan,
    );
  },
} satisfies LegislationCorpusDependencies;

type VersionOptions = {
  act: string;
  validFrom: string;
  /** The IRI the version carries in its metadata. */
  iri?: string;
  /** Whether the connector supplies the publisher id (the new contract). */
  withId?: boolean;
  title?: string;
  end?: VersionWindowEnd;
};

const iriOf = (act: string, validFrom: string) =>
  `${IRI_BASE}/${act}/${validFrom}`;

const version = ({
  act,
  validFrom,
  iri = iriOf(act, validFrom),
  withId = true,
  title = `Act ${act}`,
  end = { type: "open" },
}: VersionOptions): LegislationDocumentInput => ({
  sourceId: SOURCE_ID,
  eli: `eli/cz/sb/${act}`,
  title,
  country: "CZE",
  language: "cs",
  version: { type: "consolidation", validFrom, end },
  ...(withId ? { expression: { publisherId: `${NAMESPACE}:${iri}` } } : {}),
  fulltext: `§ 1 ${title}`,
  metadata: { versionIri: iri },
  rawHash: `raw-${act}-${validFrom}`,
});

/** The same version from the source that can hold two texts of one day. */
const fromPublisherSource = (
  input: LegislationDocumentInput,
): LegislationDocumentInput => ({
  ...input,
  sourceId: PUBLISHER_SOURCE_ID,
  expression: {
    ...input.expression,
    publisherId: `${PUBLISHER_NAMESPACE}:${String(input.metadata?.["versionIri"])}`,
  },
});

const store = async (
  input: LegislationDocumentInput,
  writer: ScopedDb = scopedDb,
): Promise<Extract<ProcessLegislationResult, { type: "stored" }>> => {
  const result = await processSingleLegislationDocument(input, writer, {
    corpus,
  });
  if (result.type !== "stored") {
    return panic(`expected a stored version, got ${result.type}`);
  }
  return result;
};

const countryNoteContaining = (
  publisherIdentity: string | null,
  requestedCountry: string,
): unknown =>
  expect.objectContaining({
    type: "country-disagreement",
    entries: expect.objectContaining({
      [JSON.stringify(publisherIdentity)]: expect.objectContaining({
        requestedCountry,
        publisherIdentity,
        firstRefusedAt: expect.any(String),
        lastRefusedAt: expect.any(String),
      }),
    }),
    overflow: false,
    overflowObservationCount: 0,
  });

const countryEntryOf = (value: unknown, publisherIdentity: string | null) => {
  if (!isRecord(value) || !isRecord(value["entries"])) {
    panic("country observation fixture map missing");
  }
  const entry = value["entries"][JSON.stringify(publisherIdentity)];
  if (!isRecord(entry)) {
    panic("country observation fixture identity missing");
  }
  return entry;
};

const rowsOf = async (act: string, sourceId = SOURCE_ID) =>
  await db
    .select({
      id: legislationDocuments.id,
      publisherId: legislationDocuments.publisherExpressionId,
      title: legislationDocuments.title,
      validFrom: legislationDocuments.versionValidFrom,
      validTo: legislationDocuments.versionValidTo,
      kind: legislationDocuments.expressionKind,
      disposition: legislationDocuments.windowDisposition,
      basis: legislationDocuments.windowDispositionBasis,
    })
    .from(legislationDocuments)
    .where(
      and(
        eq(legislationDocuments.sourceId, sourceId),
        eq(legislationDocuments.eli, `eli/cz/sb/${act}`),
      ),
    )
    .orderBy(asc(legislationDocuments.versionValidFrom));

const claimsOf = async (documentId: string): Promise<number> => {
  const { rows } = await db.execute<{ claims: number }>(sql`
    SELECT count(*)::int AS claims FROM expression_claim_log
    WHERE document_id = ${documentId}::uuid
  `);
  return rows.at(0)?.claims ?? 0;
};

/** Both writers finish their initial lookup before either can publish. */
const lockstepWriters = () => {
  const ready = Promise.withResolvers<undefined>();
  let observations = 0;
  const writer = (): ScopedDb => {
    let calls = 0;
    return async (fn) => {
      const result = await scopedDb(fn);
      calls += 1;
      if (calls !== 2) {
        return result;
      }
      observations += 1;
      if (observations === 2) {
        ready.resolve(undefined);
      }
      await ready.promise;
      return result;
    };
  };
  return [writer(), writer()] as const;
};

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  scopedDb = async (callback) =>
    await db.transaction(async (tx) => await callback(testTransaction(tx)));
  await db.insert(legislationSources).values({
    id: SOURCE_ID,
    adapterKey: "expression-writer-test",
    name: "Expression writer test",
    expressionNamespace: NAMESPACE,
  });
  await db.insert(legislationSources).values({
    id: PUBLISHER_SOURCE_ID,
    adapterKey: "expression-writer-publisher-test",
    name: "Expression writer test, publisher identities",
    expressionNamespace: PUBLISHER_NAMESPACE,
    identityMode: LEGISLATION_IDENTITY_MODES.publisher,
  });
  // Every successful claim (an id going from null to set) leaves one row, so
  // a test can count claims rather than infer them.
  await db.execute(sql`
    CREATE TABLE expression_claim_log (document_id uuid NOT NULL)
  `);
  // The writer fires the trigger as the ingestion role.
  await db.execute(sql`
    GRANT INSERT ON TABLE expression_claim_log TO stella_ingestion
  `);
  await db.execute(sql`
    CREATE FUNCTION log_expression_claim() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO expression_claim_log VALUES (NEW.id);
      RETURN NULL;
    END;
    $$
  `);
  await db.execute(sql`
    CREATE TRIGGER expression_claim_log
    AFTER UPDATE OF publisher_expression_id ON legislation_documents
    FOR EACH ROW
    WHEN (OLD.publisher_expression_id IS NULL AND NEW.publisher_expression_id IS NOT NULL)
    EXECUTE FUNCTION log_expression_claim()
  `);
});

afterAll(async () => {
  await client.close();
});

const readAddress = async ({
  slug,
  asOf,
  country = "CZE",
}: {
  slug: string;
  asOf?: string;
  country?: "CZE" | "SVK";
}) =>
  await readStatuteBySlugHandler({
    legislationDb: async (read) =>
      await withPublicLawReaderRole(
        db,
        async (tx) => await read(asTestRaw(tx)),
      ),
    params: { slug },
    query: {
      country,
      window: "whole",
      ...(asOf === undefined ? {} : { asOf }),
    },
  });

describe("legislation writer identity", () => {
  test.each([...PUBLIC_COUNTRIES, "ZZZ"])(
    "only declared countries can store a cutoff (%s)",
    async (country) => {
      const input = {
        ...version({ act: `2040/claim-${country}`, validFrom: "2024-01-01" }),
        country,
        claimCutoff: "2025-01-01",
      };
      const result = await processSingleLegislationDocument(input, scopedDb, {
        corpus,
      });
      if (country === "AUT" || country === "ITA") {
        expect(result.type).toBe("stored");
      } else {
        expect(result).toMatchObject({
          type: "cutoff-refused",
          error: { _tag: "LegislationCutoffRefused", country },
        });
        expect(
          await db
            .select({ id: legislationDocuments.id })
            .from(legislationDocuments)
            .where(eq(legislationDocuments.eli, input.eli)),
        ).toEqual([]);
      }
    },
  );

  test.each([true, false])(
    "a new reading replaces or clears the claim cutoff (publisher identity %s)",
    async (withId) => {
      const input = {
        ...version({
          act: withId ? "2040/801" : "2040/802",
          validFrom: "2024-01-01",
          withId,
        }),
        country: "ITA",
      };
      const { id } = await store(input);
      for (const claimCutoff of ["2024-03-01", "2024-04-01", null]) {
        const next = claimCutoff === null ? input : { ...input, claimCutoff };
        expect(await store(next)).toMatchObject({ id, skipped: false });
        expect(await store(next)).toMatchObject({ id, skipped: true });
        expect(
          await db
            .select({
              claimCutoff: legislationDocuments.claimCutoff,
              validTo: legislationDocuments.versionValidTo,
              text: legislationDocuments.fulltext,
            })
            .from(legislationDocuments)
            .where(eq(legislationDocuments.id, id)),
        ).toEqual([
          { claimCutoff, validTo: null, text: input.fulltext ?? null },
        ]);
      }
    },
  );

  test.each(["publisher", "predecessor", "successor"])(
    "a stored end clears the cutoff when writing the %s",
    async (order) => {
      const act = `2040/claim-${order}`;
      const first = {
        ...version({
          act,
          validFrom: "2024-01-01",
          ...(order === "publisher"
            ? ({ end: { type: "exclusive", on: "2025-01-01" } } as const)
            : {}),
        }),
        country: "ITA",
        claimCutoff: "2024-06-01",
      };
      const next = {
        ...version({ act, validFrom: "2025-01-01" }),
        country: "ITA",
      };
      if (order === "predecessor") {
        await store(next);
      }
      const { id } = await store(first);
      if (order === "successor") {
        await store(next);
      }
      expect(
        await db
          .select({
            validTo: legislationDocuments.versionValidTo,
            claimCutoff: legislationDocuments.claimCutoff,
          })
          .from(legislationDocuments)
          .where(eq(legislationDocuments.id, id)),
      ).toEqual([{ validTo: "2025-01-01", claimCutoff: null }]);
    },
  );

  test("title fills keep a Work's existing address across later expressions", async () => {
    const act = "2040/501";
    const firstInput: LegislationDocumentInput = {
      ...version({
        act,
        validFrom: "2024-01-01",
        end: { type: "exclusive", on: "2025-01-01" },
        title: "",
      }),
      fulltext: "§ 1 A published rule.",
      metadata: {
        versionIri: iriOf(act, "2024-01-01"),
        titleEvidence: {
          source: "none",
          text: "",
          reason: "source-title-unavailable",
        },
      },
    };
    const first = await store(firstInput);
    const oldAddress = { slug: "501-2040-sb", asOf: "2024-06-01" };
    expect(await readAddress(oldAddress)).toMatchObject({ id: first.id });
    const filled = await store({
      ...firstInput,
      title: "A published title",
      metadata: { versionIri: iriOf(act, "2024-01-01") },
    });
    expect(await readAddress(oldAddress)).toMatchObject({
      id: first.id,
      title: "A published title",
    });
    const next = await store(
      version({
        act,
        validFrom: "2025-01-01",
        title: "A later published title",
      }),
    );
    expect(await readAddress(oldAddress)).toMatchObject({ id: first.id });
    expect(
      await readAddress({ slug: oldAddress.slug, asOf: "2025-06-01" }),
    ).toMatchObject({
      id: next.id,
    });
    expect(await readAddress({ slug: oldAddress.slug })).toMatchObject({
      id: next.id,
    });
    expect(filled.id).toBe(first.id);
    expect(filled.skipped).toBe(false);
    const rows = await db
      .select({ id: legislationDocuments.id, slug: legislationDocuments.slug })
      .from(legislationDocuments)
      .where(eq(legislationDocuments.eli, `eli/cz/sb/${act}`))
      .orderBy(asc(legislationDocuments.versionValidFrom));
    expect(rows).toEqual([
      { id: first.id, slug: "501-2040-sb" },
      { id: next.id, slug: "501-2040-sb" },
    ]);
  });

  test("a Slovak citation address survives a title fill and a new expression", async () => {
    const act = "2040/503";
    const eli = "https://example.test/eli/sk/zz/2040/503";
    const firstInput: LegislationDocumentInput = {
      ...version({
        act,
        validFrom: "2024-01-01",
        end: { type: "exclusive", on: "2025-01-01" },
        title: "",
      }),
      eli,
      country: "SVK",
      language: "sk",
      metadata: {
        versionIri: iriOf(act, "2024-01-01"),
        titleEvidence: {
          source: "none",
          text: "",
          reason: "source-title-unavailable",
        },
      },
    };
    const first = await store(firstInput);
    const address = {
      slug: "503-2040-zz",
      asOf: "2024-06-01",
      country: "SVK",
    } as const;
    expect(await readAddress(address)).toMatchObject({ id: first.id });
    await store({
      ...firstInput,
      title: "Oznámenie o zverejnení údajov",
      metadata: { versionIri: iriOf(act, "2024-01-01") },
    });
    expect(await readAddress(address)).toMatchObject({
      id: first.id,
      title: "Oznámenie o zverejnení údajov",
    });
    const next = await store({
      ...version({ act, validFrom: "2025-01-01", title: "Nové oznámenie" }),
      eli,
      country: "SVK",
      language: "sk",
    });
    expect(await readAddress(address)).toMatchObject({ id: first.id });
    expect(await readAddress({ ...address, asOf: "2025-06-01" })).toMatchObject(
      {
        id: next.id,
        slug: address.slug,
      },
    );
  });

  test("refreshing every expression preserves all previously published slugs", async () => {
    const act = "2040/502";
    const firstInput = version({
      act,
      validFrom: "2024-01-01",
      end: { type: "exclusive", on: "2025-01-01" },
      title: "First name",
    });
    const nextInput = version({
      act,
      validFrom: "2025-01-01",
      title: "Second name",
    });
    const first = await store(firstInput);
    const next = await store(nextInput);
    // Existing corpora may already expose different names for one Work.
    await db
      .update(legislationDocuments)
      .set({ slug: "502-2040-sb-second-name" })
      .where(eq(legislationDocuments.id, next.id));
    const firstAddress = {
      slug: "502-2040-sb-first-name",
      asOf: "2024-06-01",
    };
    const nextAddress = {
      slug: "502-2040-sb-second-name",
      asOf: "2025-06-01",
    };
    expect(await readAddress(firstAddress)).toMatchObject({ id: first.id });
    expect(await readAddress(nextAddress)).toMatchObject({ id: next.id });
    await store({ ...firstInput, title: "Corrected first name" });
    await store({ ...nextInput, title: "Corrected second name" });
    expect(await readAddress(firstAddress)).toMatchObject({
      id: first.id,
      title: "Corrected first name",
    });
    expect(await readAddress(nextAddress)).toMatchObject({
      id: next.id,
      title: "Corrected second name",
    });
    const rows = await db
      .select({ id: legislationDocuments.id, slug: legislationDocuments.slug })
      .from(legislationDocuments)
      .where(eq(legislationDocuments.eli, `eli/cz/sb/${act}`))
      .orderBy(asc(legislationDocuments.versionValidFrom));
    expect(rows).toEqual([
      { id: first.id, slug: "502-2040-sb-first-name" },
      { id: next.id, slug: "502-2040-sb-second-name" },
    ]);
  });

  test("a new Work publishes at a stable distinct address while the incumbent keeps its segment", async () => {
    const input = version({
      act: "2040/504",
      validFrom: "2024-01-01",
      title: "Shared title",
    });
    const first = await store(input);
    const other = {
      ...input,
      eli: "https://example.test/other/eli/cz/sb/2040/504",
    };
    const reported = spyOn(logger, "info");
    let second: Extract<ProcessLegislationResult, { type: "stored" }>;
    try {
      second = await store(other);
      expect(reported).toHaveBeenCalledWith("legislation.addresses.chosen", {
        discriminated: 1,
        legacyShared: 0,
        choices: [
          {
            type: "discriminated",
            work: {
              sourceId: other.sourceId,
              eli: other.eli,
              language: other.language,
            },
            candidateAddress: {
              country: "CZE",
              slug: "504-2040-sb-shared-title",
            },
            address: {
              country: "CZE",
              slug: expect.stringMatching(
                /^504-2040-sb-shared-title-work-[a-f0-9]{64}$/u,
              ),
            },
          },
        ],
      });
    } finally {
      reported.mockRestore();
    }
    const [stored] = await db
      .select({ slug: legislationDocuments.slug })
      .from(legislationDocuments)
      .where(eq(legislationDocuments.id, second.id));
    if (stored?.slug === undefined || stored.slug === null) {
      panic("The new Work needs a readable stored address");
    }
    expect(stored.slug).toMatch(
      /^504-2040-sb-shared-title-work-[a-f0-9]{64}$/u,
    );
    expect(await readAddress({ slug: stored.slug })).toMatchObject({
      id: second.id,
    });
    expect((await store({ ...other, title: "A later stated title" })).id).toBe(
      second.id,
    );
    expect(await readAddress({ slug: stored.slug })).toMatchObject({
      id: second.id,
    });
    expect(
      await readAddress({ slug: "504-2040-sb-shared-title" }),
    ).toMatchObject({ id: first.id });
  });

  test("a legacy shared address retains the established ORDER BY eli,id LIMIT1 incumbent", async () => {
    const first = await store(
      version({
        act: "2040/505",
        validFrom: "2024-01-01",
        title: "First owner",
      }),
    );
    const second = await store(
      version({
        act: "2040/506",
        validFrom: "2024-01-01",
        title: "Second owner",
      }),
    );
    await db
      .update(legislationDocuments)
      .set({ slug: "505-2040-sb-first-owner" })
      .where(eq(legislationDocuments.id, second.id));
    expect(
      await readAddress({ slug: "505-2040-sb-first-owner" }),
    ).toMatchObject({ id: first.id });
    expect(first.id).not.toBe(second.id);
  });

  test("equal-ELI legacy owners retain the established ascending id tie-break", async () => {
    const input = version({
      act: "2040/524",
      validFrom: "2024-01-01",
      title: "Established language",
    });
    const first = await store(input);
    const other = await store({
      ...input,
      language: "en",
      title: "Another language",
    });
    const slug = "524-2040-sb-established-language";
    await db
      .update(legislationDocuments)
      .set({ slug })
      .where(eq(legislationDocuments.id, other.id));
    const incumbent = first.id < other.id ? first.id : other.id;
    expect(await readAddress({ slug })).toMatchObject({ id: incumbent });
    expect(await readAddress({ slug, asOf: "2024-06-01" })).toMatchObject({
      id: incumbent,
    });
  });

  test("a new expression in another country allocates without claiming a retained pair", async () => {
    const act = "2040/7000";
    const input = version({
      act,
      validFrom: "2024-01-01",
      title: "Established",
    });
    const original = await store(input);
    const foreign = await store({
      ...input,
      country: "SVK",
      eli: `https://example.test/other/${input.eli}`,
      expression: { publisherId: `${NAMESPACE}:country-owner-new-expression` },
    });
    const base = "7000-2040-sb-established";
    const target = version({
      act,
      validFrom: "2025-01-01",
      title: "Established",
    });
    const changed = await store({
      ...target,
      country: "SVK",
      rawHash: "country-new-expression",
    });
    const slug = `${base}-work-${sha256Hex(JSON.stringify([SOURCE_ID, input.eli, input.language]))}`;
    expect(await readAddress({ country: "SVK", slug: base })).toMatchObject({
      id: foreign.id,
    });
    expect(await readAddress({ country: "SVK", slug })).toMatchObject({
      id: changed.id,
    });
    expect(
      await readAddress({ country: "CZE", slug: base, asOf: "2024-06-01" }),
    ).toMatchObject({
      id: original.id,
    });
    const [inherited] = await scopedDb(
      async (tx) =>
        await resolveLegislationAddressesTx(tx, [
          {
            ...input,
            country: "SVK",
            title: "Later title",
            existingAddress: null,
          },
        ]),
    );
    expect(inherited).toEqual({ slug, outcome: "inherited" });
  });

  test.each(["publisher", "legacy"] as const)(
    "a country-changing %s refresh keeps its established fields and records a typed note",
    async (identity) => {
      const act = identity === "publisher" ? "2040/7001" : "2040/7002";
      const input = version({
        act,
        validFrom: "2024-01-01",
        title: "Established",
        withId: identity === "publisher",
      });
      const original = await store(input);
      const before = await db
        .select()
        .from(legislationDocuments)
        .where(eq(legislationDocuments.id, original.id));
      let rawWrites = 0;
      expect(
        await processSingleLegislationDocument(
          {
            ...version({
              act,
              validFrom: "2024-01-01",
              title: "Changed title",
            }),
            country: "SVK",
            rawHash: "country-correction",
            sourceRaw: "rejected country payload",
          },
          scopedDb,
          {
            corpus,
            writeSourceRaw: async () => {
              rawWrites += 1;
              return "legislation/raw/refused-country-fixture";
            },
          },
        ).then((result) =>
          result.type === "country-refresh-refused" ? result.error : undefined,
        ),
      ).toMatchObject({
        _tag: "LegislationCountryChangeRefused",
        documentId: original.id,
        storedCountry: "CZE",
        requestedCountry: "SVK",
      });
      expect(rawWrites).toBe(0);
      expect(
        await db
          .select()
          .from(legislationDocuments)
          .where(eq(legislationDocuments.id, original.id)),
      ).toEqual(
        before.map((row) => ({
          ...row,
          metadata: {
            ...row.metadata,
            countryDisagreement: countryNoteContaining(
              `${NAMESPACE}:${iriOf(act, "2024-01-01")}`,
              "SVK",
            ),
          },
        })),
      );
      expect(
        await readAddress({
          country: "CZE",
          slug: `${identity === "publisher" ? "7001" : "7002"}-2040-sb-established`,
        }),
      ).toMatchObject({ id: original.id });
    },
  );

  test.each(["publisher", "legacy"] as const)(
    "a country change between %s observation and the locked write is refused",
    async (identity) => {
      const input = version({
        act: identity === "publisher" ? "2040/7003" : "2040/7006",
        validFrom: "2024-01-01",
        withId: identity === "publisher",
        title: "Established",
      });
      const original = await store(input);
      let repaired: (typeof legislationDocuments.$inferSelect)[] = [];
      expect(
        await processSingleLegislationDocument(
          {
            ...input,
            expression: {
              publisherId: `${NAMESPACE}:${iriOf(identity === "publisher" ? "2040/7003" : "2040/7006", "2024-01-01")}`,
            },
            title: "Changed title",
            rawHash: "country-race",
            sourceRaw: "retained test payload",
          },
          scopedDb,
          {
            corpus,
            writeSourceRaw: async () => {
              // A separate deliberate correction commits after the initial read.
              await db
                .update(legislationDocuments)
                .set({ country: "SVK" })
                .where(eq(legislationDocuments.id, original.id));
              repaired = await db
                .select()
                .from(legislationDocuments)
                .where(eq(legislationDocuments.id, original.id));
              expect(repaired.at(0)?.publisherExpressionId).toBe(
                identity === "publisher" ? input.expression?.publisherId : null,
              );
              return "legislation/raw/country-race-fixture";
            },
          },
        ).then((result) =>
          result.type === "country-refresh-refused" ? result.error : undefined,
        ),
      ).toMatchObject({
        _tag: "LegislationCountryChangeRefused",
        documentId: original.id,
        storedCountry: "SVK",
        requestedCountry: "CZE",
      });
      expect(
        await db
          .select()
          .from(legislationDocuments)
          .where(eq(legislationDocuments.id, original.id)),
      ).toEqual(
        repaired.map((row) => ({
          ...row,
          metadata: {
            ...row.metadata,
            countryDisagreement: countryNoteContaining(
              `${NAMESPACE}:${iriOf(identity === "publisher" ? "2040/7003" : "2040/7006", "2024-01-01")}`,
              "CZE",
            ),
          },
        })),
      );
      expect(
        await readAddress({
          country: "SVK",
          slug: `${identity === "publisher" ? "7003" : "7006"}-2040-sb-established`,
        }),
      ).toMatchObject({ id: original.id });
    },
  );

  test.each([
    {
      act: "2040/7007",
      storedCountry: "CZE",
      requestedCountry: "cze",
      expectedCountry: "CZE",
    },
    {
      act: "2040/7008",
      storedCountry: "cze",
      requestedCountry: "CZE",
      expectedCountry: "cze",
    },
    {
      act: "2040/7009",
      storedCountry: "",
      requestedCountry: "cze",
      expectedCountry: "CZE",
    },
  ])(
    "country normalization retains an established pair or fills an empty country: $act",
    async ({ act, storedCountry, requestedCountry, expectedCountry }) => {
      const input = version({
        act,
        validFrom: "2024-01-01",
        title: "Established",
      });
      const original = await store(input);
      await db
        .update(legislationDocuments)
        .set({ country: storedCountry })
        .where(eq(legislationDocuments.id, original.id));
      const before = (
        await db
          .select()
          .from(legislationDocuments)
          .where(eq(legislationDocuments.id, original.id))
      ).at(0);
      const refreshed = await store({
        ...input,
        country: requestedCountry,
        title: storedCountry === "" ? input.title : "Refreshed",
        rawHash: storedCountry === "" ? input.rawHash : `normalized-${act}`,
      });
      const after = (
        await db
          .select()
          .from(legislationDocuments)
          .where(eq(legislationDocuments.id, original.id))
      ).at(0);
      expect(refreshed.id).toBe(original.id);
      expect(after?.country).toBe(expectedCountry);
      if (storedCountry !== "") {
        expect(after?.slug).toBe(before?.slug);
      }
      expect(after?.title).toBe(
        storedCountry === "" ? input.title : "Refreshed",
      );
    },
  );

  test("publisher-keyed historical country observations survive matching refreshes", async () => {
    const first = version({ act: "2040/7010", validFrom: "2024-01-01" });
    const second = version({ act: "2040/7011", validFrom: "2024-01-01" });
    const firstRow = await store(first);
    const secondRow = await store(second);
    const result = await runLegislationIngestion({
      source: { id: SOURCE_ID, syncCursor: null },
      scopedDb,
      signal: new AbortController().signal,
      maxPages: 1,
      adapter: {
        key: NAMESPACE,
        name: "Durable refusal fixture",
        minRequestIntervalMs: 0,
        outboundHostPolicy: {
          type: "exact-origin",
          origins: ["https://example.test"],
        },
        fetchPage: async () =>
          Result.ok({
            documents: [
              { ...first, country: "SVK" },
              { ...second, country: "SVK" },
            ],
            nextCursor: "durable-next",
            coverage: { slice: "durable", reported: 2, collected: 2 },
            publisherRequest: PUBLISHER_REQUEST.ANSWERED,
          }),
        getTotalCount: async () => ({
          type: "count",
          total: 2,
          basis: "publisher-stated",
        }),
        reconciliation: { type: "unsupported", reason: "synthetic fixture" },
      },
    });
    expect(result).toMatchObject({
      countryRefreshRefused: 2,
      nextCursor: "durable-next",
      coverage: [{ slice: "durable", reported: 2, collected: 2 }],
    });
    const read = async (id: typeof firstRow.id) =>
      (
        await db
          .select()
          .from(legislationDocuments)
          .where(eq(legislationDocuments.id, id))
      ).at(0);
    const firstNoted = await read(firstRow.id);
    const secondNoted = await read(secondRow.id);
    expect(firstNoted?.metadata?.["countryDisagreement"]).toEqual(
      countryNoteContaining(first.expression?.publisherId ?? null, "SVK"),
    );
    expect(secondNoted?.metadata?.["countryDisagreement"]).toEqual(
      countryNoteContaining(second.expression?.publisherId ?? null, "SVK"),
    );
    const repeated = await processSingleLegislationDocument(
      { ...first, country: "SVK" },
      scopedDb,
      { corpus },
    );
    expect(repeated.type).toBe("country-refresh-refused");
    const again = await read(firstRow.id);
    const originalEntry = countryEntryOf(
      firstNoted?.metadata?.["countryDisagreement"],
      first.expression?.publisherId ?? null,
    );
    const repeatedEntry = countryEntryOf(
      again?.metadata?.["countryDisagreement"],
      first.expression?.publisherId ?? null,
    );
    expect(repeatedEntry["firstRefusedAt"]).toBe(
      originalEntry["firstRefusedAt"],
    );
    expect(repeatedEntry).toEqual({
      ...originalEntry,
      lastRefusedAt: expect.any(String),
    });
    await store({
      ...first,
      title: "Refreshed history",
      rawHash: "refresh-with-history",
    });
    const refreshed = await read(firstRow.id);
    expect(refreshed?.metadata?.["countryDisagreement"]).toEqual(
      again?.metadata?.["countryDisagreement"],
    );
    expect(refreshed?.country).toBe(firstNoted?.country);
    expect(refreshed?.slug).toBe(firstNoted?.slug);
    expect(
      (await read(secondRow.id))?.metadata?.["countryDisagreement"],
    ).toEqual(secondNoted?.metadata?.["countryDisagreement"]);
  });

  test("one unclaimed legacy row keeps B and D history and bounds overflow observations", async () => {
    const input = {
      ...version({ act: "2040/7012", validFrom: "2024-01-01", withId: false }),
      metadata: {},
    };
    const original = await store(input);
    const observe = async (index: number) =>
      await processSingleLegislationDocument(
        {
          ...input,
          country: "SVK",
          expression: { publisherId: `${NAMESPACE}:country-cap-${index}` },
        },
        scopedDb,
        { corpus },
      );
    const read = async () =>
      (
        await db
          .select()
          .from(legislationDocuments)
          .where(eq(legislationDocuments.id, original.id))
      ).at(0);
    expect((await observe(0)).type).toBe("country-refresh-refused");
    const first = countryEntryOf(
      (await read())?.metadata?.["countryDisagreement"],
      `${NAMESPACE}:country-cap-0`,
    );
    expect((await observe(1)).type).toBe("country-refresh-refused");
    expect((await observe(2)).type).toBe("country-refresh-refused");
    expect((await observe(3)).type).toBe("country-refresh-refused");
    expect((await observe(4)).type).toBe("country-refresh-refused");
    expect((await observe(5)).type).toBe("country-refresh-refused");
    expect((await observe(6)).type).toBe("country-refresh-refused");
    expect((await observe(7)).type).toBe("country-refresh-refused");
    const full = (await read())?.metadata?.["countryDisagreement"];
    if (!isRecord(full) || !isRecord(full["entries"])) {
      panic("bounded fixture map missing");
    }
    expect(Object.keys(full["entries"])).toHaveLength(8);
    expect(full).toMatchObject({
      overflow: false,
      overflowObservationCount: 0,
    });
    expect(
      countryEntryOf(full, `${NAMESPACE}:country-cap-0`)["firstRefusedAt"],
    ).toBe(first["firstRefusedAt"]);
    expect(
      countryEntryOf(full, `${NAMESPACE}:country-cap-1`)["publisherIdentity"],
    ).toBe(`${NAMESPACE}:country-cap-1`);
    await observe(8);
    const overflow = (await read())?.metadata?.["countryDisagreement"];
    if (!isRecord(overflow) || !isRecord(overflow["entries"])) {
      panic("overflow fixture map missing");
    }
    expect(Object.keys(overflow["entries"])).toEqual(
      Object.keys(full["entries"]),
    );
    expect(overflow).toMatchObject({
      overflow: true,
      overflowObservationCount: 1,
    });
    await observe(0);
    const repeated = (await read())?.metadata?.["countryDisagreement"];
    expect(repeated).toMatchObject({
      overflow: true,
      overflowObservationCount: 1,
    });
    expect(
      countryEntryOf(repeated, `${NAMESPACE}:country-cap-0`)["firstRefusedAt"],
    ).toBe(first["firstRefusedAt"]);
    await observe(8);
    expect((await read())?.metadata?.["countryDisagreement"]).toMatchObject({
      overflow: true,
      overflowObservationCount: 2,
    });
    const beforeAgreement = (await read())?.metadata?.["countryDisagreement"];
    await store({
      ...input,
      expression: { publisherId: `${NAMESPACE}:country-cap-1` },
      rawHash: "agreeing-legacy",
    });
    expect((await read())?.metadata?.["countryDisagreement"]).toEqual(
      beforeAgreement,
    );
    expect((await read())?.publisherExpressionId).toBe(
      `${NAMESPACE}:country-cap-1`,
    );
  });

  test("inheritance selects the requested country's address even when another country has a newer expression", async () => {
    const input = version({
      act: "2040/7004",
      validFrom: "2024-01-01",
      title: "Earlier title",
    });
    const first = await store(input);
    const otherCountry = await store({
      ...version({
        act: "2040/7004",
        validFrom: "2025-01-01",
        title: "Other country",
      }),
      country: "SVK",
    });
    // Seed distinct stored addresses independently of the allocator under test.
    await db
      .update(legislationDocuments)
      .set({ slug: "7004-2040-sb-other-country" })
      .where(eq(legislationDocuments.id, otherCountry.id));
    const [address] = await scopedDb(
      async (tx) =>
        await resolveLegislationAddressesTx(tx, [
          { ...input, title: "Later title", existingAddress: null },
        ]),
    );
    expect(address).toEqual({
      slug: "7004-2040-sb-earlier-title",
      outcome: "inherited",
    });
    expect(
      await readAddress({
        slug: "7004-2040-sb-earlier-title",
        asOf: "2024-06-01",
      }),
    ).toMatchObject({ id: first.id });
  });

  test("one backfill page allocates and inherits separate country pairs of the same Work", async () => {
    const input = version({
      act: "2040/7005",
      validFrom: "2024-01-01",
      title: "Czech title",
    });
    await store(input);
    const slovak = {
      ...version({
        act: "2040/7005",
        validFrom: "2025-01-01",
        title: "Slovak title",
      }),
      country: "SVK",
    };
    await store(slovak);
    await db
      .update(legislationDocuments)
      .set({ slug: null })
      .where(eq(legislationDocuments.eli, input.eli));
    await backfillStatuteSlugsPage({ db: scopedDb, after: null, size: 500 });
    const rows = await db
      .select({
        country: legislationDocuments.country,
        slug: legislationDocuments.slug,
      })
      .from(legislationDocuments)
      .where(eq(legislationDocuments.eli, input.eli))
      .orderBy(asc(legislationDocuments.country));
    expect(rows).toEqual([
      { country: "CZE", slug: "7005-2040-sb-czech-title" },
      { country: "SVK", slug: "7005-2040-sb-slovak-title" },
    ]);
    const requests = [input, slovak].map((item) => ({
      ...item,
      title: "Changed title",
      existingAddress: null,
    }));
    for (const ordered of [requests, requests.toReversed()]) {
      const addresses = await scopedDb(
        async (tx) => await resolveLegislationAddressesTx(tx, ordered),
      );
      expect(addresses).toEqual(
        ordered.map((item) => ({
          slug:
            item.country === "CZE"
              ? "7005-2040-sb-czech-title"
              : "7005-2040-sb-slovak-title",
          outcome: "inherited",
        })),
      );
    }
  });

  test("a new expression inherits an established legacy-shared Work address without changing its reader incumbent", async () => {
    const first = await store(
      version({
        act: "2040/514",
        validFrom: "2024-01-01",
        title: "Established owner",
      }),
    );
    const otherInput = version({
      act: "2040/515",
      validFrom: "2024-01-01",
      title: "Another owner",
    });
    const other = await store(otherInput);
    const slug = "514-2040-sb-established-owner";
    await db
      .update(legislationDocuments)
      .set({ slug })
      .where(eq(legislationDocuments.id, other.id));
    const [assignment] = await scopedDb(
      async (tx) =>
        await resolveLegislationAddressesTx(tx, [
          { ...otherInput, existingAddress: null },
        ]),
    );
    expect(assignment).toEqual({ slug, outcome: "inherited-legacy-shared" });
    const next = await store(
      version({
        act: "2040/515",
        validFrom: "2025-01-01",
        title: "Later stated title",
      }),
    );
    const rows = await db
      .select({ id: legislationDocuments.id, slug: legislationDocuments.slug })
      .from(legislationDocuments)
      .where(eq(legislationDocuments.eli, otherInput.eli))
      .orderBy(asc(legislationDocuments.versionValidFrom));
    expect(rows).toEqual([
      { id: other.id, slug },
      { id: next.id, slug },
    ]);
    expect(await readAddress({ slug })).toMatchObject({ id: first.id });
    expect(await readAddress({ slug, asOf: "2025-06-01" })).toMatchObject({
      id: first.id,
    });
  });

  for (const reverse of [false, true]) {
    test(`a literal reserved title cannot claim another Work's derived address (${reverse ? "literal first" : "collision first"})`, async () => {
      const act = reverse ? "2040/521" : "2040/520";
      const input = version({
        act,
        validFrom: "2024-01-01",
        title: "Shared title",
      });
      const first = await store(input);
      const other = {
        ...input,
        eli: `https://example.test/other/eli/cz/sb/${act}`,
      };
      const number = reverse ? "521" : "520";
      const base = `${number}-2040-sb-shared-title`;
      const digest = sha256Hex(
        JSON.stringify([SOURCE_ID, other.eli, other.language]),
      );
      const derived = `${base}-work-${digest}`;
      const literal = {
        ...input,
        eli: `https://example.test/third/eli/cz/sb/${act}`,
        title: `Shared title work ${digest}`,
      };
      const literalAddress = `${derived}-work-${sha256Hex(JSON.stringify([SOURCE_ID, literal.eli, literal.language]))}`;
      const ordered = reverse ? [literal, other] : [other, literal];
      for (const observation of ordered) {
        await store(observation);
      }
      const second = await store({ ...other, title: "Later stated title" });
      const third = await store({ ...literal, title: "Later literal title" });
      expect(await readAddress({ slug: base })).toMatchObject({ id: first.id });
      expect(await readAddress({ slug: derived })).toMatchObject({
        id: second.id,
        slug: derived,
      });
      expect(await readAddress({ slug: literalAddress })).toMatchObject({
        id: third.id,
        slug: literalAddress,
      });
    });
  }

  test("new Works sharing a batch base have the same canonical winner in either input order", async () => {
    const input = version({
      act: "2040/534",
      validFrom: "2024-01-01",
      title: "Shared batch title",
    });
    const other = {
      ...input,
      eli: "https://example.test/other/eli/cz/sb/2040/534",
    };
    const expectedOther = `534-2040-sb-shared-batch-title-work-${sha256Hex(JSON.stringify([SOURCE_ID, other.eli, other.language]))}`;
    for (const inputs of [
      [input, other],
      [other, input],
    ]) {
      const result = await scopedDb(
        async (tx) =>
          await resolveLegislationAddressesTx(
            tx,
            inputs.map((item) => ({ ...item, existingAddress: null })),
          ),
      );
      const byEli = new Map(
        inputs.map((item, index) => [item.eli, result[index]?.slug]),
      );
      expect(byEli.get(input.eli)).toBe("534-2040-sb-shared-batch-title");
      expect(byEli.get(other.eli)).toBe(expectedOther);
    }
  });

  test("an unaddressed Work with multiple historical titles chooses consistently in either page order", async () => {
    const input = version({
      act: "2040/536",
      validFrom: "2024-01-01",
      title: "Alpha stated title",
    });
    const later = { ...input, title: "Zulu stated title" };
    for (const inputs of [
      [input, later],
      [later, input],
    ]) {
      const addresses = await scopedDb(
        async (tx) =>
          await resolveLegislationAddressesTx(
            tx,
            inputs.map((item) => ({ ...item, existingAddress: null })),
          ),
      );
      expect(addresses.map((item) => item.slug)).toEqual([
        "536-2040-sb-alpha-stated-title",
        "536-2040-sb-alpha-stated-title",
      ]);
    }
  });

  test("a maximum-length base is shortened before the complete identity suffix", async () => {
    const input = version({
      act: "2040/535",
      validFrom: "2024-01-01",
      title: "a".repeat(400),
    });
    await store(input);
    const other = {
      ...input,
      eli: "https://example.test/other/eli/cz/sb/2040/535",
    };
    const stored = await store(other);
    const [row] = await db
      .select({ slug: legislationDocuments.slug })
      .from(legislationDocuments)
      .where(eq(legislationDocuments.id, stored.id));
    if (row?.slug === undefined || row.slug === null) {
      panic("A derived address must be stored");
    }
    expect(row.slug).toHaveLength(256);
    expect(
      row.slug.endsWith(
        `-work-${sha256Hex(JSON.stringify([SOURCE_ID, other.eli, other.language]))}`,
      ),
    ).toBe(true);
    expect(await readAddress({ slug: row.slug })).toMatchObject({
      id: stored.id,
    });
  });

  test("one backfill page assigns a colliding Work and an unrelated Work", async () => {
    const input = version({
      act: "2040/522",
      validFrom: "2024-01-01",
      title: "Shared title",
    });
    const first = await store(input);
    const other = await store({
      ...input,
      eli: "https://example.test/other/eli/cz/sb/2040/522",
    });
    const unrelated = await store(
      version({
        act: "2040/523",
        validFrom: "2024-01-01",
        title: "Separate title",
      }),
    );
    await db
      .update(legislationDocuments)
      .set({ slug: null })
      .where(sql`${legislationDocuments.id} IN (${other.id}, ${unrelated.id})`);
    const page = await backfillStatuteSlugsPage({
      db: scopedDb,
      after: null,
      size: 100,
    });
    expect(page.unwrap()).toMatchObject({ written: 2, failed: 0 });
    expect(
      await readAddress({ slug: "522-2040-sb-shared-title" }),
    ).toMatchObject({ id: first.id });
    expect(
      await readAddress({ slug: "523-2040-sb-separate-title" }),
    ).toMatchObject({
      id: unrelated.id,
    });
    const [stored] = await db
      .select({ slug: legislationDocuments.slug })
      .from(legislationDocuments)
      .where(eq(legislationDocuments.id, other.id));
    if (stored?.slug === undefined || stored.slug === null) {
      panic("Backfill address missing");
    }
    expect(await readAddress({ slug: stored.slug })).toMatchObject({
      id: other.id,
    });
  });

  test("null-slug backfill inherits an existing Work address", async () => {
    const first = await store(
      version({
        act: "2040/507",
        validFrom: "2024-01-01",
        title: "Original owner",
      }),
    );
    const second = await store(
      version({
        act: "2040/507",
        validFrom: "2025-01-01",
        title: "Later title",
      }),
    );
    await db
      .update(legislationDocuments)
      .set({ slug: null })
      .where(eq(legislationDocuments.id, second.id));
    const page = await backfillStatuteSlugsPage({
      db: scopedDb,
      after: null,
      size: 100,
    });
    expect(page.unwrap()).toMatchObject({ written: 1, failed: 0 });
    expect(
      await readAddress({ slug: "507-2040-sb-original-owner" }),
    ).toMatchObject({
      id: second.id,
    });
    expect(
      await readAddress({
        slug: "507-2040-sb-original-owner",
        asOf: "2024-06-01",
      }),
    ).toMatchObject({ id: first.id });
  });

  test("new expressions inherit the current sitemap owner while legacy aliases stay open", async () => {
    const first = await store(
      version({
        act: "2040/508",
        validFrom: "2024-01-01",
        title: "First name",
      }),
    );
    const second = await store(
      version({
        act: "2040/508",
        validFrom: "2025-01-01",
        title: "Second name",
      }),
    );
    await db
      .update(legislationDocuments)
      .set({ slug: "508-2040-sb-second-name" })
      .where(eq(legislationDocuments.id, second.id));
    const third = await store(
      version({
        act: "2040/508",
        validFrom: "2026-01-01",
        title: "Third name",
      }),
    );
    for (const slug of ["508-2040-sb-first-name", "508-2040-sb-second-name"]) {
      expect(await readAddress({ slug })).toMatchObject({
        id: third.id,
        slug: "508-2040-sb-second-name",
      });
      expect(await readAddress({ slug, asOf: "2024-06-01" })).toMatchObject({
        id: first.id,
      });
    }
  });

  test.each(["CZE", "SVK"] as const)(
    "a %s amendment ID address remains self-canonical for the non-incumbent Work",
    async (country) => {
      const countrySegment = country === "CZE" ? "cz/sb" : "sk/zz";
      const act = country === "CZE" ? "2040/530" : "2040/531";
      const nextAct = country === "CZE" ? "2040/532" : "2040/533";
      const input = {
        ...version({ act, validFrom: "2024-01-01", title: "Established Work" }),
        country,
        language: country === "CZE" ? "cs" : "sk",
        eli: `eli/${countrySegment}/${act}`,
      };
      const incumbent = await store(input);
      const otherInput = {
        ...version({
          act: nextAct,
          validFrom: "2024-01-01",
          title: "Referenced Work",
        }),
        country,
        language: input.language,
        eli: `eli/${countrySegment}/${nextAct}`,
      };
      const other = await store(otherInput);
      const [stored] = await db
        .select({ slug: legislationDocuments.slug })
        .from(legislationDocuments)
        .where(eq(legislationDocuments.id, incumbent.id));
      if (stored?.slug === undefined || stored.slug === null) {
        panic("Incumbent fixture needs a stored address");
      }
      await db
        .update(legislationDocuments)
        .set({ slug: stored.slug })
        .where(eq(legislationDocuments.id, other.id));
      const readDb: Parameters<typeof readPublicLegislationHandler>[1] = async (
        read,
      ) =>
        await withPublicLawReaderRole(
          db,
          async (tx) => await read(asTestRaw(tx)),
        );
      const addresses = await withPublicLawReaderRole(
        db,
        async (tx) =>
          await readAmendmentAddresses(
            asTestRaw(tx),
            [otherInput.eli],
            input.language,
          ),
      );
      const href = addresses.get(otherInput.eli);
      if (href === undefined) {
        panic("Amendment fixture needs an address");
      }
      const route = parseStatutePath(href);
      if (route === null) {
        panic("Amendment address must parse as a real route");
      }
      const documentId = extractStatuteDocumentIdFromRouteParam(route.slug);
      if (documentId === null) {
        panic("A non-incumbent Work requires its id route");
      }
      const addressed = await readPublicLegislationHandler(
        toSafeId<"legislationDocument">(documentId),
        readDb,
        "pages",
      );
      if (!("id" in addressed)) {
        panic("Amendment id address must read its document");
      }
      expect(addressed).toMatchObject({ id: other.id, slug: null });
      const canonical = createStatutePath(
        createStatuteRouteParams({
          country: addressed.country,
          documentId: addressed.id,
          eli: addressed.eli,
          slug: addressed.slug,
          version: null,
        }),
      );
      expect(href).toBe(canonical); // The shared web canonical planner has no redirect to the incumbent's slug.
      const canonicalRoute = parseStatutePath(canonical);
      if (canonicalRoute === null) {
        panic("Canonical id address must parse");
      }
      const canonicalId = extractStatuteDocumentIdFromRouteParam(
        canonicalRoute.slug,
      );
      if (canonicalId === null) {
        panic("Canonical address must retain its document identity");
      }
      expect(
        await readPublicLegislationHandler(
          toSafeId<"legislationDocument">(canonicalId),
          readDb,
          "pages",
        ),
      ).toMatchObject({ id: other.id, slug: null });
      expect(await readAddress({ slug: stored.slug, country })).toMatchObject({
        id: incumbent.id,
        slug: stored.slug,
      });
      const versions = await listStatuteVersionsHandler({
        documentId: other.id,
        query: {},
        legislationDb: readDb,
        surface: "pages",
      });
      if (!("items" in versions)) {
        panic("The referenced Work needs a version listing");
      }
      expect(versions.items).toMatchObject([
        { id: other.id, slug: null, isDefault: true },
      ]);
      const rawRows = await db
        .select({
          id: legislationDocuments.id,
          slug: legislationDocuments.slug,
        })
        .from(legislationDocuments)
        .where(eq(legislationDocuments.id, other.id));
      expect(rawRows).toEqual([{ id: other.id, slug: stored.slug }]);
    },
  );
  test("an amendment ELI resolves to the stored named address", async () => {
    const stored = await store(
      version({
        act: "2040/510",
        validFrom: "2024-01-01",
        title: "Amending title",
      }),
    );
    const addresses = await withPublicLawReaderRole(
      db,
      async (tx) =>
        await readAmendmentAddresses(
          asTestRaw(tx),
          ["eli/cz/sb/2040/510", "/eli/cz/sb/2040/510"],
          "cs",
        ),
    );
    for (const identifier of ["eli/cz/sb/2040/510", "/eli/cz/sb/2040/510"]) {
      expect(addresses.get(identifier)).toBe(
        "/law/cze/statutes/510-2040-sb-amending-title",
      );
    }
    expect(
      await readAddress({ slug: "510-2040-sb-amending-title" }),
    ).toMatchObject({
      id: stored.id,
    });
    expect(addresses.has("eli/cz/sb/2040/999")).toBe(false);
  });

  test("concurrent expressions reuse the address already owned by their Work", async () => {
    await store(
      version({
        act: "2040/509",
        validFrom: "2024-01-01",
        title: "Original owner",
      }),
    );
    const inputs = ["2025-01-01", "2026-01-01"].map((validFrom) =>
      version({ act: "2040/509", validFrom, title: `Title ${validFrom}` }),
    );
    const stored = await Promise.all(
      inputs.map(async (input) => await store(input)),
    );
    expect(
      await readAddress({
        slug: "509-2040-sb-original-owner",
        asOf: "2026-06-01",
      }),
    ).toMatchObject({ id: stored[1]?.id });
    expect(
      await db
        .selectDistinct({ slug: legislationDocuments.slug })
        .from(legislationDocuments)
        .where(eq(legislationDocuments.eli, "eli/cz/sb/2040/509")),
    ).toEqual([{ slug: "509-2040-sb-original-owner" }]);
  });

  test("a row stored without an id is adopted in place and keeps its UUID", async () => {
    const legacy = await store(
      version({ act: "2012/89", validFrom: "2025-07-01", withId: false }),
    );
    expect(await rowsOf("2012/89")).toMatchObject([{ publisherId: null }]);

    const adopted = await store(
      version({
        act: "2012/89",
        validFrom: "2025-07-01",
        title: "Act 2012/89, corrected",
      }),
    );

    expect(adopted).toMatchObject({
      id: legacy.id,
      inserted: false,
      skipped: false,
    });
    expect(await rowsOf("2012/89")).toEqual([
      expect.objectContaining({
        id: legacy.id,
        publisherId: `${NAMESPACE}:${iriOf("2012/89", "2025-07-01")}`,
        title: "Act 2012/89, corrected",
      }),
    ]);
    expect(await claimsOf(legacy.id)).toBe(1);
  });

  test("a legacy row whose start the publisher moved is adopted by its IRI, in place", async () => {
    const act = "2011/88";
    const iri = iriOf(act, "version-a");
    const legacy = await store(
      version({ act, validFrom: "2019-01-01", iri, withId: false }),
    );

    const moved = await store(version({ act, validFrom: "2019-02-01", iri }));

    expect(moved).toMatchObject({ id: legacy.id, inserted: false });
    expect(await rowsOf(act)).toEqual([
      expect.objectContaining({
        id: legacy.id,
        publisherId: `${NAMESPACE}:${iri}`,
        validFrom: "2019-02-01",
      }),
    ]);
  });

  test("a legacy row with no stored IRI is adopted by its window", async () => {
    const act = "2010/87";
    const legacyInput = version({
      act,
      validFrom: "2018-01-01",
      withId: false,
    });
    const legacy = await store({ ...legacyInput, metadata: {} });

    const adopted = await store(version({ act, validFrom: "2018-01-01" }));

    expect(adopted).toMatchObject({ id: legacy.id, inserted: false });
    expect(await rowsOf(act)).toHaveLength(1);
  });

  test("an unchanged version still persists the id it was claimed with", async () => {
    const legacy = await store(
      version({ act: "2013/90", validFrom: "2020-01-01", withId: false }),
    );

    const replay = await store(
      version({ act: "2013/90", validFrom: "2020-01-01" }),
    );

    expect(replay).toMatchObject({ id: legacy.id, skipped: true });
    expect(await rowsOf("2013/90")).toEqual([
      expect.objectContaining({
        id: legacy.id,
        publisherId: `${NAMESPACE}:${iriOf("2013/90", "2020-01-01")}`,
      }),
    ]);
  });

  test("two writers adopting one legacy row: one claim, one row, one UUID", async () => {
    const legacy = await store(
      version({ act: "2014/91", validFrom: "2021-01-01", withId: false }),
    );
    // Both look the id up, and miss, before either claims.
    const [first, second] = lockstepWriters();
    const input = version({ act: "2014/91", validFrom: "2021-01-01" });

    const results = await Promise.all([
      store(input, first),
      store(input, second),
    ]);

    expect(results.map(({ id }) => id)).toEqual([legacy.id, legacy.id]);
    expect(await rowsOf("2014/91")).toHaveLength(1);
    expect(await claimsOf(legacy.id)).toBe(1);
  });

  test("two writers storing one new version converge on one row", async () => {
    const [first, second] = lockstepWriters();
    const input = version({ act: "2015/92", validFrom: "2022-01-01" });

    const results = await Promise.all([
      store(input, first),
      store(input, second),
    ]);

    const rows = await rowsOf("2015/92");
    expect(rows).toHaveLength(1);
    const row = rows.at(0) ?? panic("expected the version's row");
    expect(results.map(({ id }) => id)).toEqual([row.id, row.id]);
    expect(results.filter(({ inserted }) => inserted)).toHaveLength(1);
  });

  test("two writers storing one version under different starts converge on one row", async () => {
    const [first, second] = lockstepWriters();
    const iri = iriOf("2015/93", "version-a");

    const results = await Promise.all([
      store(version({ act: "2015/93", validFrom: "2022-01-01", iri }), first),
      store(version({ act: "2015/93", validFrom: "2022-02-01", iri }), second),
    ]);

    const rows = await rowsOf("2015/93");
    expect(rows).toHaveLength(1);
    const row = rows.at(0) ?? panic("expected the version's row");
    expect(results.map(({ id }) => id)).toEqual([row.id, row.id]);
  });

  test("a work kept as one text is stored as unversioned, and a legacy row is reclassified", async () => {
    const act = "2009/86";
    const unversioned = {
      ...version({ act, validFrom: "2009-01-01" }),
      version: { type: "unversioned" as const },
      expression: { publisherId: `${NAMESPACE}:work:eli/cz/sb/${act}` },
    };
    const legacy = await store({ ...unversioned, expression: undefined });
    // A row written before kinds were stored reads as a consolidation.
    await db
      .update(legislationDocuments)
      .set({ expressionKind: "consolidation" })
      .where(eq(legislationDocuments.id, legacy.id));

    const replay = await store(unversioned);

    expect(replay).toMatchObject({ id: legacy.id, skipped: false });
    const [row] = await db
      .select({
        kind: legislationDocuments.expressionKind,
        publisherId: legislationDocuments.publisherExpressionId,
      })
      .from(legislationDocuments)
      .where(eq(legislationDocuments.id, legacy.id));
    expect(row).toEqual({
      kind: "unversioned",
      publisherId: `${NAMESPACE}:work:eli/cz/sb/${act}`,
    });
  });

  test("a stored IRI naming another version is not adopted or overwritten", async () => {
    await store(
      version({
        act: "2016/93",
        validFrom: "2023-01-01",
        iri: iriOf("2016/93", "stored-version"),
        withId: false,
      }),
    );

    const conflict = await rejectionOf(
      store(
        version({ act: "2016/93", validFrom: "2023-01-01", title: "Intruder" }),
      ),
    );

    expect(conflict).toMatchObject({
      cause: {
        code: PG_ERROR.UNIQUE_VIOLATION,
        constraint: "legislation_documents_legacy_version_lang_idx",
      },
    });
    expect(await rowsOf("2016/93")).toEqual([
      expect.objectContaining({ publisherId: null, title: "Act 2016/93" }),
    ]);
  });

  test("a corrected window and disposition update the version's row in place", async () => {
    const act = "2006/110";
    const first = await store(version({ act, validFrom: "2017-01-01" }));
    // A classification the publisher later corrects, recorded out of band.
    await db
      .update(legislationDocuments)
      .set({
        windowDisposition: "invalid-window",
        windowDispositionBasis: "reversed",
      })
      .where(eq(legislationDocuments.id, first.id));

    const corrected = await store(
      version({
        act,
        validFrom: "2017-01-01",
        end: { type: "exclusive", on: "2020-04-01" },
      }),
    );

    expect(corrected).toMatchObject({ id: first.id, inserted: false });
    expect(await rowsOf(act)).toEqual([
      expect.objectContaining({
        id: first.id,
        validTo: "2020-04-01",
        disposition: "effective",
        basis: null,
      }),
    ]);
  });

  test("a withdrawn version listed again is restored under the same UUID", async () => {
    const act = "2017/94";
    const input = version({ act, validFrom: "2018-01-01" });
    const stored = await store(input);
    await db
      .update(legislationDocuments)
      .set({
        windowDisposition: "withdrawn",
        windowDispositionBasis: "publisher-unlisted",
      })
      .where(eq(legislationDocuments.id, stored.id));

    // The same content: only the disposition differs from what is stored.
    const relisted = await store({ ...input, origin: "live" });

    expect(relisted).toMatchObject({ id: stored.id, skipped: false });
    expect(await rowsOf(act)).toEqual([
      expect.objectContaining({
        id: stored.id,
        disposition: "effective",
        basis: null,
      }),
    ]);
  });

  test("an id outside the source's namespace is refused", async () => {
    const input = version({ act: "2018/95", validFrom: "2019-01-01" });
    const refused = await rejectionOf(
      store({
        ...input,
        expression: {
          publisherId: `slovlex:${iriOf("2018/95", "2019-01-01")}`,
        },
      }),
    );

    expect(refused).toMatchObject({
      cause: {
        message:
          "legislation publisher expression id does not carry its source namespace",
      },
    });
    expect(await rowsOf("2018/95")).toEqual([]);
  });

  test("every write this writer makes declares its contract", async () => {
    // The shape of the fence a later migration arms.
    await db.execute(sql`
      CREATE FUNCTION test_writer_fence() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF current_setting('stella.legislation_writer_contract', true)
           IS DISTINCT FROM ${sql.raw(`'${LEGISLATION_WRITER_CONTRACT}'`)} THEN
          RAISE EXCEPTION 'undeclared legislation writer';
        END IF;
        RETURN NEW;
      END;
      $$
    `);
    await db.execute(sql`
      CREATE TRIGGER test_writer_fence
      BEFORE INSERT OR UPDATE OF source_hash ON legislation_documents
      FOR EACH ROW EXECUTE FUNCTION test_writer_fence()
    `);
    try {
      const act = "2019/96";
      await store(version({ act, validFrom: "2019-06-01", withId: false }));
      await store(version({ act, validFrom: "2019-06-01", title: "Revised" }));
      await store(version({ act, validFrom: "2020-06-01" }));
      expect(await rowsOf(act)).toHaveLength(2);

      const undeclared = await rejectionOf(
        db
          .update(legislationDocuments)
          .set({ sourceHash: "0".repeat(64) })
          .where(eq(legislationDocuments.eli, `eli/cz/sb/${act}`)),
      );
      expect(undeclared).toMatchObject({
        cause: { message: "undeclared legislation writer" },
      });
    } finally {
      await db.execute(
        sql`DROP TRIGGER test_writer_fence ON legislation_documents`,
      );
    }
  });

  test("a version that cannot apply is stored as stated, and each correction lands on its row", async () => {
    const act = "2005/78";
    const iri = iriOf(act, "v1");
    const typed = (window: VersionWindow) => ({
      ...version({ act, validFrom: "2006-01-01", iri }),
      version: window,
    });
    // Closed the day before it opened: replaced before it took effect.
    const neverInForce = typed({
      type: "never-in-force",
      validFrom: "2006-01-01",
      end: { type: "last-day-in-force", on: "2005-12-31" },
      basis: "replaced-same-day",
    });

    const first = await store(neverInForce);
    const asStated = await rowsOf(act);
    const corrected = await store(
      typed({
        type: "consolidation",
        validFrom: "2006-01-01",
        end: { type: "open" },
      }),
    );
    const effective = await rowsOf(act);
    const reverted = await store(neverInForce);
    const replayed = await store(neverInForce);

    expect(asStated).toEqual([
      expect.objectContaining({
        id: first.id,
        publisherId: `${NAMESPACE}:${iri}`,
        validFrom: "2006-01-01",
        validTo: "2006-01-01",
        kind: "consolidation",
        disposition: "never-in-force",
        basis: "replaced-same-day",
      }),
    ]);
    expect([corrected.id, reverted.id]).toEqual([first.id, first.id]);
    expect(effective).toEqual([
      expect.objectContaining({
        validTo: null,
        disposition: "effective",
        basis: null,
      }),
    ]);
    expect(await rowsOf(act)).toEqual(asStated);
    expect(replayed).toMatchObject({ id: first.id, skipped: true });
  });

  test("a promulgated text carries its own kind", async () => {
    const act = "2012/89-promulgated";
    const input = version({ act, validFrom: "2012-03-22" });
    const promulgated = {
      ...input,
      expression: {
        publisherId: `${NAMESPACE}:${iriOf(act, "0000-00-00")}`,
        kind: "promulgated",
      },
    } as const satisfies LegislationDocumentInput;

    const first = await store(promulgated);
    const replayed = await store(promulgated);

    expect(await rowsOf(act)).toEqual([
      expect.objectContaining({
        id: first.id,
        kind: "promulgated",
        disposition: "effective",
        basis: null,
      }),
    ]);
    expect(replayed).toMatchObject({ id: first.id, skipped: true });
  });

  test("a text as published keeps its kind and its publication evidence", async () => {
    const act = "2011/83-as-published";
    const input = version({ act, validFrom: "2011-12-12" });
    const asPublished = {
      ...input,
      version: {
        type: "as-published",
        validFrom: "2011-12-12",
        end: { type: "exclusive", on: "2018-07-01" },
      },
      wordingPublication: {
        type: "published",
        on: "2011-11-22",
        act: "32011L0083",
      },
    } as const satisfies LegislationDocumentInput;
    const evidence = async () =>
      (
        await db
          .select({ publication: legislationDocuments.wordingPublication })
          .from(legislationDocuments)
          .where(eq(legislationDocuments.eli, input.eli))
      ).map(({ publication }) => publication);

    const first = await store(asPublished);
    expect(await store(asPublished)).toMatchObject({
      id: first.id,
      skipped: true,
    });
    expect(await rowsOf(act)).toEqual([
      expect.objectContaining({
        id: first.id,
        kind: "as-published",
        disposition: "effective",
        basis: null,
        validFrom: "2011-12-12",
        validTo: "2018-07-01",
      }),
    ]);
    expect(await evidence()).toEqual([asPublished.wordingPublication]);

    // A character no stored text may hold is stripped from the act's name, as
    // from every other text, so the row is the one already stored.
    expect(
      await store({
        ...asPublished,
        wordingPublication: {
          ...asPublished.wordingPublication,
          act: "32011\u0000L0083​",
        },
      }),
    ).toMatchObject({ id: first.id, skipped: true });
    // A name of nothing else names no act, so the contract refuses it.
    const refusal = await rejectionOf(
      store({
        ...asPublished,
        wordingPublication: {
          ...asPublished.wordingPublication,
          act: "\u0000",
        },
      }),
    );
    expect(String(refusal)).toContain("is not valid evidence");
    expect(await evidence()).toEqual([asPublished.wordingPublication]);

    // Evidence that changed is stored on the same row.
    const incomplete = await store({
      ...asPublished,
      wordingPublication: { type: "incomplete-evidence" },
    });
    expect(incomplete.id).toBe(first.id);
    expect(await evidence()).toEqual([{ type: "incomplete-evidence" }]);
  });

  test("a version keeps the binding status its source states, and none is a value", async () => {
    const act = "2012/90-binding";
    const input = version({ act, validFrom: "2014-01-01" });
    const stored = async () =>
      (
        await db
          .select({ bindingStatus: legislationDocuments.bindingStatus })
          .from(legislationDocuments)
          .where(eq(legislationDocuments.eli, input.eli))
      ).map(({ bindingStatus }) => bindingStatus);

    const first = await store(input);
    expect(await stored()).toEqual(["not-stated"]);
    // Saying that nothing is stated changes nothing about the row.
    expect(
      await store({ ...input, bindingStatus: "not-stated" }),
    ).toMatchObject({ id: first.id, skipped: true });

    // The same text with a statement is an edit of the same row, each way.
    for (const bindingStatus of ["non-binding", "binding"] as const) {
      expect(await store({ ...input, bindingStatus })).toMatchObject({
        id: first.id,
        skipped: false,
      });
      expect(await stored()).toEqual([bindingStatus]);
      expect(await store({ ...input, bindingStatus })).toMatchObject({
        id: first.id,
        skipped: true,
      });
    }
  });

  test("a text as published is never stored as a consolidation, nor the reverse", async () => {
    const act = "2011/83-kind";
    const input = version({ act, validFrom: "2011-12-12" });
    const publisherId = input.expression?.publisherId ?? "";
    const window = {
      validFrom: "2011-12-12",
      end: { type: "open" },
    } as const;
    for (const contradicted of [
      {
        ...input,
        version: { type: "consolidation", ...window },
        expression: { publisherId, kind: "as-published" },
      },
      {
        ...input,
        version: { type: "as-published", ...window },
        expression: { publisherId, kind: "consolidation" },
      },
    ] as const satisfies readonly LegislationDocumentInput[]) {
      const refusal = await rejectionOf(store(contradicted));
      expect(String(refusal)).toContain("contradicts its window");
    }
    expect(await rowsOf(act)).toEqual([]);

    // One that never applied keeps its kind beside a window that names none.
    await store({
      ...input,
      version: {
        type: "never-in-force",
        validFrom: "2011-12-12",
        end: { type: "exclusive", on: "2011-12-12" },
        basis: "replaced-same-day",
      },
      expression: { publisherId, kind: "as-published" },
    });
    expect(await rowsOf(act)).toEqual([
      expect.objectContaining({
        kind: "as-published",
        disposition: "never-in-force",
        basis: "replaced-same-day",
      }),
    ]);
  });

  test("a typed version without the publisher's id, or a kind its window contradicts, is refused", async () => {
    const act = "2013/90-refused";
    const input = version({ act, validFrom: "2014-01-01" });
    const refusal = async (refused: LegislationDocumentInput) =>
      await Promise.allSettled([store(refused)]).then(
        ([settlement]): unknown =>
          settlement.status === "fulfilled" ? null : settlement.reason,
      );

    const withoutId = await refusal({
      ...version({ act, validFrom: "2014-01-01", withId: false }),
      version: {
        type: "invalid-window",
        validFrom: "2014-01-01",
        end: { type: "exclusive", on: "2013-01-01" },
        basis: "reversed",
      },
    });
    // A dated version declared a work kept as one text.
    const contradicted = await refusal({
      ...input,
      expression: {
        publisherId: input.expression?.publisherId ?? "",
        kind: "unversioned",
      },
    });

    expect(String(withoutId)).toContain("needs the publisher's id");
    expect(String(contradicted)).toContain("contradicts its window");
    expect(await rowsOf(act)).toEqual([]);
  });

  test("a day with two texts, or a text before its act takes effect, is reported at ingest", async () => {
    const reported = spyOn(logger, "error");
    const reports = () =>
      reported.mock.calls.map(([event, details]) => [
        event,
        isRecord(details) ? (details["junction"] ?? null) : null,
      ]);
    const JUNCTION = "legislation.ingestion.version_window_discontiguous";
    const asPublished = (act: string, effectiveDate: string | null) => ({
      ...version({ act, validFrom: "2020-01-01", iri: iriOf(act, "original") }),
      version: {
        type: "as-published" as const,
        validFrom: "2020-01-01",
        end: { type: "exclusive" as const, on: "2021-01-01" },
      },
      effectiveDate,
    });
    try {
      // The text as published and a consolidation share the first day.
      await store(fromPublisherSource(asPublished("2020/94", "2020-01-01")));
      expect(reports()).toEqual([]);
      await store(
        fromPublisherSource(
          version({ act: "2020/94", validFrom: "2020-01-01" }),
        ),
      );
      expect(reports()).toEqual([[JUNCTION, "same-day"]]);
      expect(await rowsOf("2020/94", PUBLISHER_SOURCE_ID)).toHaveLength(2);
      reported.mockClear();

      // An end the publisher states past the next version's start stays as
      // stated, so the days between have two texts.
      await store(
        version({
          act: "2020/95",
          validFrom: "2020-01-01",
          end: { type: "exclusive", on: "2021-02-01" },
        }),
      );
      await store(version({ act: "2020/95", validFrom: "2021-01-01" }));
      expect(reports()).toEqual([[JUNCTION, "overlap"]]);
      reported.mockClear();

      await store(asPublished("2020/98", "2020-07-01"));
      expect(reports()).toEqual([
        ["legislation.ingestion.version_before_entry_into_force", null],
      ]);
    } finally {
      reported.mockRestore();
    }
  });

  describe("the windows of a Work across writes", () => {
    const STARTS = ["2020-01-01", "2020-07-01", "2021-01-01", "2022-01-01"];
    /** The second version states its end; the others are stated open. */
    const history = (act: string) =>
      STARTS.map((validFrom, index) =>
        version({
          act,
          validFrom,
          end:
            index === 1
              ? { type: "last-day-in-force", on: "2020-12-31" }
              : { type: "open" },
        }),
      );
    /** The history's oldest and newest version, both stated open. */
    const endsOf = (act: string) => {
      const versions = history(act);
      return {
        first: versions.at(0) ?? panic("expected a first version"),
        last: versions.at(-1) ?? panic("expected a last version"),
      };
    };
    /** A database whose transaction number `failing` is lost before it commits. */
    const tearingAt = (failing: number) => {
      let transactions = 0;
      const tearing: ScopedDb = async (run) =>
        await scopedDb(async (tx) => {
          const result = await run(tx);
          transactions += 1;
          if (transactions === failing) {
            throw new TypeError("the connection went before the commit");
          }
          return result;
        });
      return { tearing, tore: () => transactions >= failing };
    };
    const chainOf = async (act: string) =>
      (await rowsOf(act)).map(({ validFrom, validTo }) => [validFrom, validTo]);
    /** Each window-close run on the act's versions: what it names, by start. */
    const closeRunsOf = async (act: string) => {
      const versions = await rowsOf(act);
      const runs = await db
        .select({
          counts: systemAuditRuns.counts,
          changedIds: systemAuditRuns.changedIds,
        })
        .from(systemAuditRuns)
        .where(
          sql`${systemAuditRuns.actor} = 'system:legislation-window-close'`,
        )
        .orderBy(asc(systemAuditRuns.id));
      return runs.flatMap(({ counts, changedIds }) => {
        const named = versions.filter(({ id }) => changedIds?.includes(id));
        if (named.length === 0) {
          return [];
        }
        expect(counts).toEqual({ closedVersions: named.length });
        expect(changedIds).toHaveLength(named.length);
        return [named.map(({ validFrom }) => validFrom)];
      });
    };
    /** The act's rows as a writer that closed no window left them. */
    const reopen = async (act: string) => {
      await db
        .update(legislationDocuments)
        .set({
          versionValidTo: null,
          metadata: sql`${legislationDocuments.metadata} - 'supersededOn'`,
        })
        .where(eq(legislationDocuments.eli, `eli/cz/sb/${act}`));
    };
    const CHAIN = [
      ["2020-01-01", "2020-07-01"],
      ["2020-07-01", "2021-01-01"],
      ["2021-01-01", "2022-01-01"],
      ["2022-01-01", null],
    ];
    const permutations = <T>(items: readonly T[]): T[][] =>
      items.length === 0
        ? [[]]
        : items.flatMap((item, index) =>
            permutations(items.toSpliced(index, 1)).map((rest) => [
              item,
              ...rest,
            ]),
          );

    test("every arrival order ends in the same chain, and none is reported", async () => {
      const reported = spyOn(logger, "error");
      try {
        for (const [index, order] of permutations([0, 1, 2, 3]).entries()) {
          const act = `2032/${index + 1}`;
          const versions = history(act);
          for (const position of order) {
            await store(
              versions[position] ?? panic("expected a version to store"),
            );
            const open = (await rowsOf(act)).filter(
              ({ validTo }) => validTo === null,
            );
            expect(open.length).toBeLessThanOrEqual(1);
          }
          expect(await chainOf(act)).toEqual(CHAIN);
          // Whatever the order, the runs name the versions their successors
          // closed, and not the one whose end its publisher states.
          const runs = await closeRunsOf(act);
          expect(new Set(runs.flat())).toEqual(
            new Set(["2020-01-01", "2021-01-01"]),
          );

          // Seen again, every version is unchanged and stays closed.
          for (const input of versions) {
            expect((await store(input)).skipped).toBe(true);
          }
          expect(await chainOf(act)).toEqual(CHAIN);
          expect(await closeRunsOf(act)).toEqual(runs);
        }
        expect(reported).not.toHaveBeenCalled();
      } finally {
        reported.mockRestore();
      }
    });

    test("one write closes every version stored open before its successor", async () => {
      const act = "2032/91";
      const versions = history(act);
      const last = versions.at(-1) ?? panic("expected a last version");
      for (const input of versions) {
        await store(input);
      }
      await reopen(act);
      expect((await chainOf(act)).map(([, validTo]) => validTo)).toEqual([
        null,
        null,
        null,
        null,
      ]);
      const before = await closeRunsOf(act);

      await store(last);

      expect(await chainOf(act)).toEqual(CHAIN);
      // One audit row for the write, which names every version it closed.
      const after = [...before, STARTS.slice(0, -1)];
      expect(await closeRunsOf(act)).toEqual(after);

      // A write that closes nothing records nothing.
      await store(last);
      expect(await closeRunsOf(act)).toEqual(after);
      const recorded = await db
        .select({
          supersededOn: sql<
            string | null
          >`${legislationDocuments.metadata}->>'supersededOn'`,
        })
        .from(legislationDocuments)
        .where(eq(legislationDocuments.eli, `eli/cz/sb/${act}`))
        .orderBy(asc(legislationDocuments.versionValidFrom));
      expect(recorded.map(({ supersededOn }) => supersededOn)).toEqual([
        "2020-07-01",
        "2021-01-01",
        "2022-01-01",
        null,
      ]);
    });

    test("a write that closes its own version's window names it", async () => {
      const act = "2032/92";
      const { first, last } = endsOf(act);
      const closed = [
        ["2020-01-01", "2022-01-01"],
        ["2022-01-01", null],
      ];

      // Stored late, the older text is closed as it is inserted.
      await store(last);
      await store(first);
      expect(await chainOf(act)).toEqual(closed);
      expect(await closeRunsOf(act)).toEqual([["2020-01-01"]]);

      // Stored open beside its successor, it closes when it is seen again.
      await reopen(act);
      await store(first);
      expect(await chainOf(act)).toEqual(closed);
      expect(await closeRunsOf(act)).toEqual([["2020-01-01"], ["2020-01-01"]]);

      // One between the two takes days from the earlier and is itself closed.
      const between =
        history(act).at(2) ?? panic("expected a version between them");
      await store(between);
      expect(await chainOf(act)).toEqual([
        ["2020-01-01", "2021-01-01"],
        ["2021-01-01", "2022-01-01"],
        ["2022-01-01", null],
      ]);
      expect((await closeRunsOf(act)).at(-1)).toEqual([
        "2020-01-01",
        "2021-01-01",
      ]);
      expect(await closeRunsOf(act)).toHaveLength(3);
    });

    test("an end the publisher states gets no audit row", async () => {
      const windowCloseRuns = async () =>
        await db
          .select({ id: systemAuditRuns.id })
          .from(systemAuditRuns)
          .where(
            sql`${systemAuditRuns.actor} = 'system:legislation-window-close'`,
          )
          .orderBy(asc(systemAuditRuns.id));
      const before = await windowCloseRuns();
      const arrivals = {
        "2032/93": ["ended", "last"],
        "2032/94": ["last", "ended"],
        // Stated open at first; the publisher then states where it ends.
        "2032/95": ["first", "ended", "last"],
      } as const;

      for (const [act, order] of Object.entries(arrivals)) {
        const { first, last } = endsOf(act);
        const ended = version({
          act,
          validFrom: "2020-01-01",
          end: { type: "exclusive", on: "2022-01-01" },
        });
        const inputs = { first, ended, last };
        for (const name of order) {
          await store(inputs[name]);
        }
        expect(await chainOf(act)).toEqual([
          ["2020-01-01", "2022-01-01"],
          ["2022-01-01", null],
        ]);
      }

      expect(await windowCloseRuns()).toEqual(before);
    });

    test("an end that arrives marked as a successor's start gets an audit row only once a write moves it", async () => {
      const act = "2032/96";
      const marked = {
        ...version({
          act,
          validFrom: "2020-01-01",
          end: { type: "exclusive", on: "2022-01-01" },
        }),
        metadata: { supersededOn: "2022-01-01" },
      };
      const { last } = endsOf(act);

      // No successor is stored, then the one it names, then the same again.
      for (const document of [marked, last, marked]) {
        await store(document);
        expect(await closeRunsOf(act)).toEqual([]);
      }
      expect(await chainOf(act)).toEqual([
        ["2020-01-01", "2022-01-01"],
        ["2022-01-01", null],
      ]);

      const between =
        history(act).at(2) ?? panic("expected a version between them");
      await store(between);
      expect(await closeRunsOf(act)).toEqual([["2020-01-01", "2021-01-01"]]);
    });

    test("a new text for an already replaced version leaves it closed", async () => {
      const act = "2032/90";
      const { first, last } = endsOf(act);
      await store(first);
      await store(last);
      const corrected = await store({ ...first, title: "Corrected title" });

      expect(corrected.skipped).toBe(false);
      expect(await chainOf(act)).toEqual([
        ["2020-01-01", "2022-01-01"],
        ["2022-01-01", null],
      ]);
    });

    test("a write torn at any transaction leaves the old text open or the new one in its place", async () => {
      let torn = 0;
      for (let failing = 1; ; failing++) {
        const act = `2033/${failing}`;
        const { first, last } = endsOf(act);
        await store(first);
        const { tearing, tore } = tearingAt(failing);
        await Result.tryPromise({
          try: async () => await store(last, tearing),
          catch: (cause) => cause,
        });

        expect([
          [["2020-01-01", null]],
          [
            ["2020-01-01", "2022-01-01"],
            ["2022-01-01", null],
          ],
        ]).toContainEqual(await chainOf(act));

        await store(last);
        expect(await chainOf(act)).toEqual([
          ["2020-01-01", "2022-01-01"],
          ["2022-01-01", null],
        ]);
        if (!tore()) {
          break;
        }
        torn += 1;
      }
      // The observation, the lookup and the write at least.
      expect(torn).toBeGreaterThanOrEqual(3);
    });
  });

  test("a version that cannot apply is no neighbour at ingest", async () => {
    const act = "2020/97";
    const reported = spyOn(logger, "error");
    try {
      await store(
        version({
          act,
          validFrom: "2020-01-01",
          end: { type: "exclusive", on: "2021-01-01" },
        }),
      );
      // Opens the day after its predecessor closes, which between two
      // versions that apply is an inclusive end passed through unshifted.
      await store({
        ...version({ act, validFrom: "2021-01-02" }),
        version: {
          type: "invalid-window",
          validFrom: "2021-01-02",
          end: { type: "last-day-in-force", on: "2020-12-31" },
          basis: "reversed",
        },
      });

      expect(reported).not.toHaveBeenCalled();
      expect(await rowsOf(act)).toHaveLength(2);
    } finally {
      reported.mockRestore();
    }
  });

  test("a live listing lifts only a withdrawal for being unlisted; a snapshot, a replay or an unstated origin lifts none", async () => {
    const origins = [
      "live",
      "bulk-snapshot",
      "stored-raw-replay",
      undefined,
    ] as const;
    const bases = [
      "publisher-unlisted",
      "listed-not-stored",
      "deferred-promulgated",
    ] as const;
    const outcomes: Record<string, string> = {};
    let act = 0;
    for (const basis of bases) {
      for (const origin of origins) {
        act += 1;
        const input = version({ act: `2031/${act}`, validFrom: "2031-01-01" });
        const stored = await store(input);
        await db
          .update(legislationDocuments)
          .set({
            windowDisposition: "withdrawn",
            windowDispositionBasis: basis,
          })
          .where(eq(legislationDocuments.id, stored.id));

        // The same content: only the observation's origin varies.
        await store({ ...input, origin });
        const [after] = await rowsOf(`2031/${act}`);
        outcomes[`${basis} ${origin ?? "unstated"}`] =
          `${after?.disposition ?? "missing"} ${after?.basis ?? ""}`.trim();
      }
    }

    expect(outcomes).toEqual({
      "publisher-unlisted live": "effective",
      "publisher-unlisted bulk-snapshot": "withdrawn publisher-unlisted",
      "publisher-unlisted stored-raw-replay": "withdrawn publisher-unlisted",
      "publisher-unlisted unstated": "withdrawn publisher-unlisted",
      "listed-not-stored live": "effective",
      "listed-not-stored bulk-snapshot": "withdrawn listed-not-stored",
      "listed-not-stored stored-raw-replay": "withdrawn listed-not-stored",
      "listed-not-stored unstated": "withdrawn listed-not-stored",
      "deferred-promulgated live": "withdrawn deferred-promulgated",
      "deferred-promulgated bulk-snapshot": "withdrawn deferred-promulgated",
      "deferred-promulgated stored-raw-replay":
        "withdrawn deferred-promulgated",
      "deferred-promulgated unstated": "withdrawn deferred-promulgated",
    });
  });

  test("a withdrawal committed between the writer's read and its write is kept", async () => {
    const act = "2021/98";
    const input = version({ act, validFrom: "2021-06-01" });
    const stored = await store(input);
    const revised = { ...input, title: "Revised", origin: "live" } as const;
    // The census commits right after the writer's lookup, before its write.
    let calls = 0;
    const interleaved: ScopedDb = async (fn) => {
      const result = await scopedDb(fn);
      calls += 1;
      if (calls === 2) {
        await db
          .update(legislationDocuments)
          .set({
            windowDisposition: "withdrawn",
            windowDispositionBasis: "deferred-promulgated",
          })
          .where(eq(legislationDocuments.id, stored.id));
      }
      return result;
    };

    const written = await store(revised, interleaved);
    const replayed = await store(revised);

    expect(written).toMatchObject({ id: stored.id, skipped: false });
    // The payload is refreshed, the withdrawal kept, and the hash is the one
    // the kept classification gives, so the next pass is a fixed point.
    expect(await rowsOf(act)).toEqual([
      expect.objectContaining({
        title: "Revised",
        disposition: "withdrawn",
        basis: "deferred-promulgated",
      }),
    ]);
    expect(replayed).toMatchObject({ id: stored.id, skipped: true });
  });

  test("a typed version on a key another version holds fails loudly and changes nothing", async () => {
    // Until the version-window keys are retired, a start is still a key: the
    // version replaced the day it opened shares its start with its successor,
    // and a work holds one version without a start.
    const uniqueViolation = async (input: LegislationDocumentInput) => {
      const outcome = await rejectionOf(store(input));
      let cause: unknown = outcome;
      while (isRecord(cause) && typeof cause["code"] !== "string") {
        cause = cause["cause"];
      }
      return isRecord(cause) ? cause["code"] : outcome;
    };
    const act = "2022/99";
    await store(version({ act, validFrom: "2023-01-01" }));
    await store({
      ...version({ act, validFrom: "2000-01-01", iri: iriOf(act, "a") }),
      version: {
        type: "never-in-force",
        validFrom: null,
        end: { type: "open" },
        basis: "publisher-flag",
      },
    });
    const before = await rowsOf(act);

    const replacedSameDay = await uniqueViolation({
      ...version({ act, validFrom: "2023-01-01", iri: iriOf(act, "b") }),
      version: {
        type: "never-in-force",
        validFrom: "2023-01-01",
        end: { type: "last-day-in-force", on: "2022-12-31" },
        basis: "replaced-same-day",
      },
    });
    const secondWithoutStart = await uniqueViolation({
      ...version({ act, validFrom: "2000-01-01", iri: iriOf(act, "c") }),
      version: {
        type: "invalid-window",
        validFrom: null,
        end: { type: "open" },
        basis: "missing-start",
      },
    });

    expect(before).toHaveLength(2);
    expect([replacedSameDay, secondWithoutStart]).toEqual(["23505", "23505"]);
    expect(await rowsOf(act)).toEqual(before);
  });
});
