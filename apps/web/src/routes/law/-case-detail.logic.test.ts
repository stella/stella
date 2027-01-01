import { QueryClient } from "@tanstack/react-query";
import { panic } from "better-result";
import { describe, expect, spyOn, test } from "bun:test";

import { DECISION_READ_RESOLUTION } from "@stll/api-contract/case-law-decision-resolution";
import { createCaseLawDecisionRouteParams } from "@stll/api-contract/case-law-decision-route";
import {
  CASE_LAW_BROWSER_COUNTRIES,
  publicCaseLawCountry,
} from "@stll/api-contract/case-law-launch-readiness";
import type { PublicCaseLawCountry } from "@stll/api-contract/case-law-launch-readiness";
import { noDecisionReviewFound } from "@stll/api-contract/case-law-reviews";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import {
  DOCUMENT_WINDOW_KIND,
  WHOLE_DOCUMENT_WINDOW,
} from "@stll/legal-ast/document-window";
import { rejectionOf } from "@stll/property-testing/rejection";

import {
  decisionBySlugOptions,
  decisionOptions,
  decisionPageOptions,
} from "@/features/case-law/queries/decisions";
import { createPublicLawHead } from "@/lib/public-law-seo";
import { toSafeId } from "@/lib/safe-id";
import {
  createPublicCaseLawDecisionHead,
  loadPublicCaseLawDecisionRoute,
} from "@/routes/law/-case-detail.logic";

const ABSENT_TEXT_FIELD = {
  reason: "not_published",
  type: "absent",
} as const;

const PUBLIC_COUNTRY =
  publicCaseLawCountry("CZE") ?? panic("Expected a public test country.");

type DecisionBySlug = Awaited<
  ReturnType<NonNullable<ReturnType<typeof decisionPageOptions>["queryFn"]>>
>;

/** The cache entry a decision page's read by slug fills. */
const slugPageKey = (country: PublicCaseLawCountry, slug: string) =>
  decisionPageOptions({ kind: "slug", key: { country, slug } }).queryKey;

const UNPUBLISHED_DECISION = {
  appealReviews: noDecisionReviewFound(),
  extractionWarnings: [],
  citationCount: 0,
  caseNumber: "SYN 1/2026",
  caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
  citationsFrom: [],
  citationsNextCursor: null,
  citationsTo: [],
  country: "XAA",
  court: "Synthetic court",
  courtId: null,
  courtAbbreviation: null,
  courtTier: "other",
  createdAt: "2026-01-01T00:00:00.000Z",
  decisionDate: null,
  decisionType: null,
  documentAst: null,
  documentAstSource: null,
  documentWindow: WHOLE_DOCUMENT_WINDOW,
  projectionDigest: null,
  hasDocument: false,
  documentPending: false,
  documentReadFailed: false,
  documentUnavailable: false,
  textIncompleteReason: null,
  textWithheldReason: null,
  documentUrl: null,
  ecli: null,
  fulltext: null,
  headnote: ABSENT_TEXT_FIELD,
  id: toSafeId<"caseLawDecision">("00000000-0000-4000-8000-000000000001"),
  identifiersOmitted: 0,
  identifiers: [
    {
      type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      value: "SYN 1/2026",
    },
  ],
  judges: [],
  language: "en",
  caseFile: { items: [], nextCursor: null, limit: 50 },
  languageAlternates: [],
  languageGroupKey: null,
  metadata: {},
  resolution: { type: DECISION_READ_RESOLUTION.DIRECT },
  sections: null,
  slug: "synthetic-decision",
  source: {
    adapterKey: "synthetic",
    id: toSafeId<"caseLawSource">("00000000-0000-4000-8000-000000000002"),
    name: "Synthetic source",
    allowsDerivedAi: false,
  },
  aiUse: { text: false, publisherFields: false },
  sourceAttributionUrl: null,
  bodySource: { textSource: "host" },
  sourceLanguages: null,
  sourceUrl: null,
  textFields: {
    abstract: ABSENT_TEXT_FIELD,
    headnote: ABSENT_TEXT_FIELD,
    legalSentence: ABSENT_TEXT_FIELD,
    summary: ABSENT_TEXT_FIELD,
  },
  updatedAt: "2026-01-01T00:00:00.000Z",
} satisfies DecisionBySlug;

const PUBLISHED_DECISION = {
  ...UNPUBLISHED_DECISION,
  country: PUBLIC_COUNTRY,
} satisfies DecisionBySlug;

test("quoted wording survives the decision head and structured data", async () => {
  const title = "<<i diritti>> <</script>> <<img src=x onerror=1>>";
  const head = await createPublicCaseLawDecisionHead({
    decision: { ...PUBLISHED_DECISION, caseNumber: title, hasDocument: true },
    params: {
      country: PUBLIC_COUNTRY.toLowerCase(),
      court: "synthetic-court",
      slug: "synthetic-decision",
    },
  });
  expect(head.meta.at(0)).toMatchObject({
    title: expect.stringContaining(title),
  });
  const json =
    head.scripts?.at(0)?.children ?? panic("Missing structured data");
  expect(json).not.toContain("<");
  expect(JSON.parse(json)).toMatchObject({
    name: expect.stringContaining(title),
  });
});

test("textless decision heads stay noindex until the text arrives", async () => {
  for (const country of CASE_LAW_BROWSER_COUNTRIES) {
    const params = {
      country: country.toLowerCase(),
      court: "synthetic-court",
      slug: "synthetic-decision",
    };
    const decision = { ...PUBLISHED_DECISION, country };
    const emptyHead = await createPublicCaseLawDecisionHead({
      decision,
      params,
    });
    expect(emptyHead.meta.at(1)).toEqual(
      createPublicLawHead({
        indexing: "noindex",
        path: "/law/cases",
        title: "Test",
        type: "article",
      }).meta.at(1),
    );
    expect(emptyHead.links).toEqual([]);
    const textHead = await createPublicCaseLawDecisionHead({
      decision: { ...decision, hasDocument: true },
      params,
    });
    const blockedHead = await createPublicCaseLawDecisionHead({
      decision: {
        ...decision,
        hasDocument: true,
        metadata: {
          publisherBlocked: { blocked: true, dateBlocked: "2020-01-01" },
        },
      },
      params,
    });
    expect(blockedHead.meta.at(1)).toEqual(emptyHead.meta.at(1));
    expect(blockedHead.links).toEqual([]);
    const unblockedHead = await createPublicCaseLawDecisionHead({
      decision: {
        ...decision,
        hasDocument: true,
        metadata: {
          publisherBlocked: { blocked: false, dateBlocked: null },
        },
      },
      params,
    });
    expect(unblockedHead.meta.at(1)).toEqual(textHead.meta.at(1));
    expect(unblockedHead.links).toEqual(textHead.links);
    const existingHead = createPublicLawHead({
      path: "/law/cases",
      title: "Test",
      type: "article",
    });
    expect(textHead.meta.at(1)).toEqual(existingHead.meta.at(1));
    for (const flags of [
      { hasDocument: true, documentPending: false, documentReadFailed: true },
      { hasDocument: false, documentPending: true, documentReadFailed: false },
      { hasDocument: false, documentPending: false, documentReadFailed: true },
    ]) {
      const transientHead = await createPublicCaseLawDecisionHead({
        decision: { ...decision, ...flags },
        params,
      });
      expect(transientHead.meta.at(1)).toEqual(existingHead.meta.at(1));
      expect(transientHead.links).toEqual(textHead.links);
    }
  }
});

test("a readable decision omits textless language variants from alternate links", async () => {
  const variant = {
    caseNumber: "1",
    caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    country: "CZE",
    court: "Synthetic court",
    decisionDate: null,
    id: PUBLISHED_DECISION.id,
    slug: "synthetic-decision",
  };
  const decision = {
    ...PUBLISHED_DECISION,
    hasDocument: true,
    languageAlternates: [
      { ...variant, language: "cs", hasDocument: true },
      { ...variant, language: "en", hasDocument: true },
      { ...variant, language: "de", hasDocument: false },
    ],
  };
  const head = await createPublicCaseLawDecisionHead({
    decision,
    params: {
      country: "cze",
      court: "synthetic-court",
      slug: "synthetic-decision",
    },
  });
  expect(
    head.links.flatMap((link) => ("hrefLang" in link ? [link.hrefLang] : [])),
  ).toEqual(["cs", "en", "x-default"]);
});

describe("public case-law decision route readiness", () => {
  test("rejects a route outside the generated country list", async () => {
    expect(
      await rejectionOf(
        loadPublicCaseLawDecisionRoute({
          hash: "",
          params: {
            country: "xaa",
            court: "synthetic-court",
            slug: "synthetic-decision",
          },
          queryClient: new QueryClient(),
          search: {},
        }),
      ),
    ).toMatchObject({ isNotFound: true });
  });

  test("sends a segment no slug could take to the entry screen without a read", async () => {
    const queryClient = new QueryClient();

    expect(
      await rejectionOf(
        loadPublicCaseLawDecisionRoute({
          hash: "",
          params: {
            country: "cze",
            court: "synthetic-court",
            slug: "III. ÚS 223/21",
          },
          queryClient,
          search: {},
        }),
      ),
    ).toMatchObject({
      options: { to: "/law", search: { notFound: true }, replace: true },
    });
    expect(queryClient.getQueryCache().getAll()).toEqual([]);
  });

  test("rejects a fetched decision outside the generated country list", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(
      slugPageKey(PUBLIC_COUNTRY, "synthetic-decision"),
      UNPUBLISHED_DECISION,
    );

    expect(
      await rejectionOf(
        loadPublicCaseLawDecisionRoute({
          hash: "",
          params: {
            country: "cze",
            court: "synthetic-court",
            slug: "synthetic-decision",
          },
          queryClient,
          search: {},
        }),
      ),
    ).toMatchObject({ isNotFound: true });
  });
});

/** How a decision's page reads it: by its slug, or by its id without one. */
const decisionPageSourceOf = ({ id, slug }: DecisionBySlug) =>
  slug === null
    ? { kind: "id", decisionId: id }
    : { kind: "slug", key: { slug } };

test("a decision whose text could not be read right now is stated as degraded and asked again", async () => {
  const key = { country: PUBLIC_COUNTRY, slug: "synthetic-decision" };
  const options = decisionPageOptions({ kind: "slug", key });
  const loadAt = async (
    decision: DecisionBySlug,
    document: ReturnType<typeof decisionPageSourceOf>,
  ) => {
    const queryClient = new QueryClient();
    // The loader takes the read it is given whatever its freshness.
    const ensured = spyOn(queryClient, "query").mockResolvedValue(decision);
    const loaded = await loadPublicCaseLawDecisionRoute({
      hash: "",
      params: createCaseLawDecisionRouteParams({
        ...decision,
        decisionId: decision.id,
      }),
      queryClient,
      search: {},
      warmSecondaryReads: false,
    });
    expect(ensured).toHaveBeenCalled();
    expect(loaded.document).toMatchObject(document);
    return loaded.documentAnswer;
  };
  /** The answer of the decision's page, the same at both of its addresses. */
  const load = async (decision: DecisionBySlug) => {
    const answer = await loadAt(decision, decisionPageSourceOf(decision));
    const withoutSlug = { ...decision, slug: null };
    expect(await loadAt(withoutSlug, decisionPageSourceOf(withoutSlug))).toBe(
      answer,
    );
    return answer;
  };
  /** How many of the three decision reads ask again when `decision` is held. */
  const readsAskedAgain = async (decision: DecisionBySlug) => {
    const queryClient = new QueryClient();
    let asked = 0;
    const queryFn = async () => {
      asked += 1;
      return await Promise.resolve(decision);
    };
    const bySlug = decisionBySlugOptions(key);
    const byId = decisionOptions(decision.id);
    queryClient.setQueryData(options.queryKey, decision);
    queryClient.setQueryData(bySlug.queryKey, decision);
    queryClient.setQueryData(byId.queryKey, decision);
    await queryClient.query({ ...options, queryFn });
    await queryClient.query({ ...bySlug, queryFn });
    await queryClient.query({ ...byId, queryFn });
    return asked;
  };

  const readable = { ...PUBLISHED_DECISION, hasDocument: true };
  for (const settled of [
    readable,
    PUBLISHED_DECISION,
    { ...PUBLISHED_DECISION, documentPending: true },
    { ...PUBLISHED_DECISION, textIncompleteReason: "not_served" },
    { ...PUBLISHED_DECISION, textIncompleteReason: "redistribution_withheld" },
  ] satisfies DecisionBySlug[]) {
    expect(await load(settled)).toBe("complete");
    expect(await readsAskedAgain(settled)).toBe(0);
  }
  for (const degraded of [
    { ...readable, documentReadFailed: true },
    { ...readable, bodyUnavailableReason: "readFailed" },
    { ...PUBLISHED_DECISION, textIncompleteReason: "gate_failed" },
    { ...PUBLISHED_DECISION, textIncompleteReason: "text_changed" },
  ] satisfies DecisionBySlug[]) {
    expect(await load(degraded)).toBe("degraded");
    expect(await readsAskedAgain(degraded)).toBe(3);
  }

  // A newer API may state a reason this build does not know.
  const unknownReason = { ...PUBLISHED_DECISION };
  Object.assign(unknownReason, { textIncompleteReason: "a_later_reason" });
  expect(await load(unknownReason)).toBe("degraded");
});

describe("canonical decision redirect", () => {
  const seedStaleSlug = () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(
      slugPageKey(PUBLIC_COUNTRY, "stale-slug"),
      PUBLISHED_DECISION,
    );
    return queryClient;
  };

  test.each(["p-12", "par=48", "par=48-53", "par=garbage"])(
    "carries fragment %s to the canonical path",
    async (hash) => {
      // A citation chip opens the decision at a block. Canonicalising the path
      // must not drop the fragment, or the reader lands at the top of the
      // decision instead of on the passage the answer cited.
      const redirected = await rejectionOf(
        loadPublicCaseLawDecisionRoute({
          hash,
          params: {
            country: "cze",
            court: "synthetic-court",
            slug: "stale-slug",
          },
          queryClient: seedStaleSlug(),
          search: {},
        }),
      );

      expect(redirected).toMatchObject({
        options: { params: { slug: "synthetic-decision" } },
      });
      // The same path the no-fragment case asserts the absence of, so that
      // assertion cannot pass by naming a property neither case carries.
      expect(redirected).toHaveProperty("options.hash", hash);
    },
  );

  test("a decision opened at no passage keeps a bare canonical URL", async () => {
    const redirected = await rejectionOf(
      loadPublicCaseLawDecisionRoute({
        hash: "",
        params: {
          country: "cze",
          court: "synthetic-court",
          slug: "stale-slug",
        },
        queryClient: seedStaleSlug(),
        search: {},
      }),
    );

    expect(redirected).toMatchObject({
      options: { params: { slug: "synthetic-decision" } },
    });
    expect(redirected).not.toHaveProperty("options.hash");
  });
});

describe("pre-transliteration path redirect", () => {
  const POLISH_COUNTRY =
    publicCaseLawCountry("POL") ?? panic("Expected Poland to be public.");
  const DECISION_ID = toSafeId<"caseLawDecision">(
    "019dd47d-f507-7c84-b827-980af11b8980",
  );
  const COMPACT_DECISION_ID = "AZ3UffUHfIS4J5gK8RuJgA";
  const LODZ_DECISION = {
    ...PUBLISHED_DECISION,
    caseNumber: "III SA/Łd 223/21",
    country: POLISH_COUNTRY,
    court: "Wojewódzki Sąd Administracyjny w Łodzi",
    id: DECISION_ID,
    // Minted under the old fold and stored, so it stays the canonical slug.
    slug: "iii-sa-d-223-21",
  } satisfies DecisionBySlug;
  const NEW_COURT = "wojewodzki-sad-administracyjny-w-lodzi";
  const OLD_COURT = "wojewodzki-sad-administracyjny-w-odzi";

  const bySlugClient = () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(
      slugPageKey(POLISH_COUNTRY, LODZ_DECISION.slug),
      LODZ_DECISION,
    );
    return queryClient;
  };

  const byIdClient = () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(
      decisionPageOptions({ kind: "id", decisionId: DECISION_ID }).queryKey,
      { ...LODZ_DECISION, slug: null },
    );
    return queryClient;
  };

  const redirectOf = async (
    params: { country: string; court: string; slug: string },
    queryClient: QueryClient,
  ): Promise<unknown> =>
    await rejectionOf(
      loadPublicCaseLawDecisionRoute({
        hash: "",
        params,
        queryClient,
        search: {},
      }),
    );

  test("moves the old court segment permanently to the new one", async () => {
    const redirected = await redirectOf(
      { country: "pol", court: OLD_COURT, slug: LODZ_DECISION.slug },
      bySlugClient(),
    );
    expect(redirected).toMatchObject({
      options: {
        to: "/law/$country/cases/$court/$slug",
        params: { country: "pol", court: NEW_COURT, slug: LODZ_DECISION.slug },
        statusCode: 308,
      },
    });
    // Built from route params alone, so the target stays on this origin.
    expect(redirected).not.toHaveProperty("options.href");
  });

  test("moves the old id-form prefix permanently to the new one", async () => {
    const redirected = await redirectOf(
      {
        country: "pol",
        court: OLD_COURT,
        slug: `iii-sa-d-223-21--${COMPACT_DECISION_ID}`,
      },
      byIdClient(),
    );
    expect(redirected).toMatchObject({
      options: {
        params: {
          court: NEW_COURT,
          slug: `iii-sa-ld-223-21--${COMPACT_DECISION_ID}`,
        },
        statusCode: 308,
      },
    });
  });

  test("keeps a temporary redirect for a path the old fold never published", async () => {
    const redirected = await redirectOf(
      { country: "pol", court: "some-other-court", slug: LODZ_DECISION.slug },
      bySlugClient(),
    );
    expect(redirected).toMatchObject({
      options: { params: { court: NEW_COURT }, statusCode: 307 },
    });
  });

  test("serves the new path without a redirect", async () => {
    const queryClient = bySlugClient();
    const decision = await loadPublicCaseLawDecisionRoute({
      hash: "",
      params: { country: "pol", court: NEW_COURT, slug: LODZ_DECISION.slug },
      queryClient,
      search: {},
    });
    expect(decision.decision.id).toBe(DECISION_ID);
    await queryClient.cancelQueries();
    queryClient.clear();
  });
});

describe("absorbed supplement redirect", () => {
  const ANCHOR_PREFIX = "reasons-syn-2-";
  const JUDGMENT = {
    ...PUBLISHED_DECISION,
    documentAst: {
      version: 1,
      source: { system: "", documentId: "", webUrl: "", printUrl: "" },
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
          id: "b1",
          anchorId: "p-1",
          type: "paragraph",
          inlines: [{ type: "text", text: "Ruling." }],
        },
        {
          id: `${ANCHOR_PREFIX}b1`,
          anchorId: `${ANCHOR_PREFIX}h-1`,
          type: "heading",
          level: 2,
          inlines: [{ type: "text", text: "Reasons" }],
        },
        {
          id: `${ANCHOR_PREFIX}b4`,
          anchorId: `${ANCHOR_PREFIX}p-4`,
          type: "paragraph",
          inlines: [{ type: "text", text: "Uzasadnienie." }],
        },
      ],
    },
    resolution: {
      type: DECISION_READ_RESOLUTION.ABSORBED_SUPPLEMENT,
      absorbedDecisionId: toSafeId<"caseLawDecision">(
        "00000000-0000-4000-8000-000000000003",
      ),
      anchorPrefix: ANCHOR_PREFIX,
    },
  } satisfies DecisionBySlug;

  // The reasons' own slug answers with the judgment they went into.
  const redirectFromReasons = async (hash: string): Promise<unknown> => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(
      slugPageKey(PUBLIC_COUNTRY, "synthetic-reasons"),
      JUDGMENT,
    );
    return await rejectionOf(
      loadPublicCaseLawDecisionRoute({
        hash,
        params: {
          country: "cze",
          court: "synthetic-court",
          slug: "synthetic-reasons",
        },
        queryClient,
        search: {},
      }),
    );
  };

  test("moves to the judgment, at the reasons' first block", async () => {
    const redirected = await redirectFromReasons("");

    expect(redirected).toMatchObject({
      options: { params: { slug: "synthetic-decision" }, replace: true },
    });
    expect(redirected).toHaveProperty("options.hash", `${ANCHOR_PREFIX}h-1`);
  });

  test.each(["par=48", "par=48-53", "par=garbage"])(
    "preserves court range %s when reasons resolve to a judgment",
    async (hash) => {
      expect(await redirectFromReasons(hash)).toHaveProperty(
        "options.hash",
        hash,
      );
    },
  );

  test("maps a passage of the reasons onto the same block in the judgment", async () => {
    const redirected = await redirectFromReasons("p-4");

    expect(redirected).toHaveProperty("options.hash", `${ANCHOR_PREFIX}p-4`);
  });

  test("finds the reasons past the head of a long judgment", async () => {
    // The page read carries the judgment's opening and the headings after
    // it; the reasons' paragraph sits past the cut, so the redirect reads the
    // whole judgment to land on it rather than on the reasons' heading.
    const queryClient = new QueryClient();
    const [opening, heading] = JUDGMENT.documentAst.blocks;
    queryClient.setQueryData(slugPageKey(PUBLIC_COUNTRY, "synthetic-reasons"), {
      ...JUDGMENT,
      documentAst: { ...JUDGMENT.documentAst, blocks: [opening, heading] },
      documentWindow: {
        kind: DOCUMENT_WINDOW_KIND.head,
        headBlockCount: 1,
        blockCount: JUDGMENT.documentAst.blocks.length,
        fulltextLength: null,
        outlineComplete: true,
      },
    });
    queryClient.setQueryData(decisionOptions(JUDGMENT.id).queryKey, {
      ...JUDGMENT,
      documentWindow: WHOLE_DOCUMENT_WINDOW,
    });
    const redirected = await rejectionOf(
      loadPublicCaseLawDecisionRoute({
        hash: "p-4",
        params: {
          country: "cze",
          court: "synthetic-court",
          slug: "synthetic-reasons",
        },
        queryClient,
        search: {},
      }),
    );

    expect(redirected).toHaveProperty("options.hash", `${ANCHOR_PREFIX}p-4`);
  });
});

describe("retired copy redirect", () => {
  // The copy's own slug answers with the canonical copy.
  const redirectFromCopy = async (hash: string): Promise<unknown> => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(slugPageKey(PUBLIC_COUNTRY, "synthetic-copy"), {
      ...PUBLISHED_DECISION,
      resolution: {
        type: DECISION_READ_RESOLUTION.RETIRED_COPY,
        retiredDecisionId: toSafeId<"caseLawDecision">(
          "00000000-0000-4000-8000-000000000004",
        ),
      },
    });
    return await rejectionOf(
      loadPublicCaseLawDecisionRoute({
        hash,
        params: {
          country: "cze",
          court: "synthetic-court",
          slug: "synthetic-copy",
        },
        queryClient,
        search: {},
      }),
    );
  };

  test("moves to the canonical copy's address, at its start", async () => {
    const redirected = await redirectFromCopy("p-1");

    expect(redirected).toMatchObject({
      options: { params: { slug: PUBLISHED_DECISION.slug }, replace: true },
    });
    expect(redirected).not.toHaveProperty("options.hash");
  });

  test("keeps a court paragraph range, which the ruling itself numbers", async () => {
    expect(await redirectFromCopy("par=48")).toHaveProperty(
      "options.hash",
      "par=48",
    );
  });
});

describe("decision page loader data", () => {
  test("carries the decision without its document, and where the document is", async () => {
    const queryClient = new QueryClient();
    const document = {
      kind: "slug",
      key: { country: PUBLIC_COUNTRY, slug: PUBLISHED_DECISION.slug },
    } as const;
    const read = {
      ...PUBLISHED_DECISION,
      hasDocument: true,
      fulltext: "Published judgment",
    };
    queryClient.setQueryData(decisionPageOptions(document).queryKey, read);

    const loaded = await loadPublicCaseLawDecisionRoute({
      hash: "",
      params: {
        country: "cze",
        court: "synthetic-court",
        slug: PUBLISHED_DECISION.slug,
      },
      queryClient,
      search: {},
      warmSecondaryReads: false,
    });

    // Loader data is serialized beside the query cache: the document reaches
    // the page once, from the entry the loader filled.
    expect(Object.keys(loaded.decision)).not.toContain("documentAst");
    expect(Object.keys(loaded.decision)).not.toContain("fulltext");
    expect(Object.keys(loaded.decision)).not.toContain("documentWindow");
    expect(
      queryClient.getQueryData(decisionPageOptions(loaded.document).queryKey),
    ).toBe(read);
    queryClient.clear();
  });
});

describe("secondary decision reads", () => {
  const PARAMS = {
    country: "cze",
    court: "synthetic-court",
    slug: PUBLISHED_DECISION.slug,
  };

  const seededClient = () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(
      slugPageKey(PUBLIC_COUNTRY, PUBLISHED_DECISION.slug),
      PUBLISHED_DECISION,
    );
    return queryClient;
  };

  // A read that never answers until it is cancelled: the slowest a secondary
  // read can be.
  const hangingFetch = () =>
    spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (_input: RequestInfo | URL, init?: RequestInit) =>
          await new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            signal?.addEventListener("abort", () => {
              reject(new Error("Read cancelled", { cause: signal.reason }));
            });
          }),
        { preconnect: () => undefined },
      ),
    );

  test("a server render reads the decision alone", async () => {
    const fetchSpy = hangingFetch();
    const queryClient = seededClient();
    try {
      const decision = await loadPublicCaseLawDecisionRoute({
        hash: "",
        params: PARAMS,
        queryClient,
        search: {},
        warmSecondaryReads: false,
      });

      expect(decision.decision.id).toBe(PUBLISHED_DECISION.id);
      // Every read a server render starts leaves from the same server, so a
      // crawled page costs one API read, not the decision plus its panels.
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(queryClient.getQueryCache().getAll()).toHaveLength(1);
    } finally {
      fetchSpy.mockRestore();
      queryClient.clear();
    }
  });

  test("a browser load warms the panels without waiting for them", async () => {
    const fetchSpy = hangingFetch();
    const queryClient = seededClient();
    try {
      const decision = await loadPublicCaseLawDecisionRoute({
        hash: "",
        params: PARAMS,
        queryClient,
        search: {},
        warmSecondaryReads: true,
      });

      expect(decision.decision.id).toBe(PUBLISHED_DECISION.id);
      const secondary = queryClient
        .getQueryCache()
        .getAll()
        .filter((query) => query.state.data === undefined);
      expect(secondary.length).toBeGreaterThan(0);
      expect(
        secondary.every((query) => query.state.fetchStatus === "fetching"),
      ).toBe(true);
    } finally {
      await queryClient.cancelQueries();
      fetchSpy.mockRestore();
      queryClient.clear();
    }
  });
});
