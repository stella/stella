import { panic } from "better-result";
import { expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import {
  DECISION_BODY_UNAVAILABLE_REASON,
  DECISION_TEXT_WITHHELD_REASON,
} from "@stll/api-contract/case-law-text-field";
import { ADAPTER_MANIFESTS } from "@stll/case-law-ingestion-core/adapter-manifest";
import { TEXT_ABSENCE_REASON } from "@stll/case-law-ingestion-core/decision-text";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import type { DecisionSection } from "@stll/legal-ast/document-types";

import { databaseRelations } from "@/api/db/database-relations";
import {
  CASE_LAW_DECISION_ALIAS_PAIR_KIND,
  caseLawCitations,
  caseLawDecisionAliases,
  caseLawDecisions,
  caseLawSources,
} from "@/api/db/schema";
import {
  completeDecisionDocumentRead,
  decisionDocumentState,
  prepareDecisionDocumentRead,
} from "@/api/handlers/case-law/decisions/get-deferred-document";
import { projectDecisionReader } from "@/api/handlers/case-law/decisions/read-response";
import { createSafeId } from "@/api/lib/branded-types";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import type { DecisionTextState } from "@/api/lib/case-law/decision-text-availability";
import { withRedistributableSubject } from "@/api/lib/case-law/public-subject";
import type { GateSurface } from "@/api/lib/case-law/public-subject";
import { recordDocumentFetchRequest } from "@/api/lib/legal-search/deferred-document-state";
import { metadataMarkedListingOnly } from "@/api/lib/legal-search/partial-observation-sql";
import { COMPAT_TOOL_SET } from "@/api/mcp/compat-tools";
import { isReadCaseLawDecisionSuccess } from "@/api/mcp/public-law-handlers";
import { STELLA_TOOL_SET } from "@/api/mcp/stella-tools";
import { VERIFY_QUOTE_TOOL_SET } from "@/api/mcp/verify-quote-tools";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { mcpToolHandler } from "@/api/tests/helpers/mcp-tool-args";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

const INITIAL_DESCRIPTOR = {
  allowsDerivedAi: true,
  allowsRedistribution: true,
  attribution: null,
  license: "permitted-redistribution",
} as const;

const STORED_ANALYSIS_TEXT = "Stored analysis of the decision.";
const REVISED_CONTENT_HASH = "f".repeat(64);

const WITHHELD_EXPECTATIONS = {
  "text no longer shown": {
    absenceReason: TEXT_ABSENCE_REASON.MISSING_TEXT,
    textIncompleteReason: "not_served",
    textWithheldReason: null,
    allowsDerivedAi: false,
    bodyUnavailableReason: DECISION_BODY_UNAVAILABLE_REASON.leftCorpus,
  },
  "publication changed": {
    absenceReason: TEXT_ABSENCE_REASON.MISSING_TEXT,
    textIncompleteReason: "not_served",
    textWithheldReason: null,
    allowsDerivedAi: false,
    bodyUnavailableReason: DECISION_BODY_UNAVAILABLE_REASON.leftCorpus,
  },
  deleted: {
    absenceReason: TEXT_ABSENCE_REASON.MISSING_TEXT,
    textIncompleteReason: "not_served",
    textWithheldReason: null,
    allowsDerivedAi: false,
    bodyUnavailableReason: DECISION_BODY_UNAVAILABLE_REASON.leftCorpus,
  },
  // The completion read admits only the surface's countries, so for this
  // surface the decision is no longer served.
  "country changed": {
    absenceReason: TEXT_ABSENCE_REASON.MISSING_TEXT,
    textIncompleteReason: "not_served",
    textWithheldReason: null,
    allowsDerivedAi: false,
    bodyUnavailableReason: DECISION_BODY_UNAVAILABLE_REASON.leftCorpus,
  },
  "redistribution revoked": {
    absenceReason: TEXT_ABSENCE_REASON.REDISTRIBUTION_WITHHELD,
    textIncompleteReason: "redistribution_withheld",
    textWithheldReason: null,
    allowsDerivedAi: false,
    bodyUnavailableReason: DECISION_BODY_UNAVAILABLE_REASON.withheld,
  },
  "permission withdrawn": {
    absenceReason: TEXT_ABSENCE_REASON.REDISTRIBUTION_WITHHELD,
    textIncompleteReason: null,
    textWithheldReason: DECISION_TEXT_WITHHELD_REASON.SOURCE_LICENCE,
    allowsDerivedAi: false,
    bodyUnavailableReason: DECISION_BODY_UNAVAILABLE_REASON.withheld,
  },
  "revision changed": {
    absenceReason: TEXT_ABSENCE_REASON.TEXT_CHANGED,
    textIncompleteReason: "text_changed",
    textWithheldReason: null,
    allowsDerivedAi: true,
    bodyUnavailableReason: DECISION_BODY_UNAVAILABLE_REASON.readFailed,
  },
  "completion read failed": {
    absenceReason: TEXT_ABSENCE_REASON.MISSING_TEXT,
    textIncompleteReason: "gate_failed",
    textWithheldReason: null,
    allowsDerivedAi: false,
    bodyUnavailableReason: DECISION_BODY_UNAVAILABLE_REASON.readFailed,
  },
} as const;

type DeferredReadChange = keyof typeof WITHHELD_EXPECTATIONS | "unchanged";

const LICENCE_ANSWER =
  "The source licence does not permit AI use of the full text.";
const LEFT_CORPUS_ANSWER = {
  read: {
    textUnavailableReason: expect.stringContaining(
      "not available from this corpus",
    ),
  },
  fetch: { subject: { kind: "decision", textState: "unavailable" }, text: "" },
  quote: "unavailable",
};

const LICENCE_ANSWERS = {
  read: { textWithheldReason: LICENCE_ANSWER },
  fetch: { status: "error", error: { code: "permission_denied" } },
  quote: "withheld",
};

// What each caller is told when the read cannot hand out the text it
// prepared: the MCP read, fetch and verify_quote. The HTTP read is the web and
// mobile readers' input; their panes follow its body reason.
const MID_READ_ANSWERS = {
  "text no longer shown": LEFT_CORPUS_ANSWER,
  "redistribution revoked": LICENCE_ANSWERS,
  "permission withdrawn": LICENCE_ANSWERS,
  "publication changed": LEFT_CORPUS_ANSWER,
  deleted: LEFT_CORPUS_ANSWER,
  "country changed": LEFT_CORPUS_ANSWER,
  "revision changed": {
    read: {
      textUnavailableReason: expect.stringContaining(
        "changed while it was read",
      ),
    },
    fetch: { subject: { kind: "decision", textState: "retry" }, text: "" },
    quote: "failed",
  },
  "completion read failed": {
    read: {
      textUnavailableReason: expect.stringContaining("could not be checked"),
    },
    fetch: { subject: { kind: "decision", textState: "retry" }, text: "" },
    quote: "failed",
  },
} satisfies Record<
  Exclude<DeferredReadChange, "unchanged">,
  {
    read: Record<string, unknown>;
    fetch: Record<string, unknown>;
    quote: string;
  }
>;

/** The completed read as the HTTP read, MCP read, fetch and verify_quote answer it. */
const midReadAnswers = async (
  read: Parameters<typeof projectDecisionReader>[0],
  id: string,
) => ({
  http: projectDecisionReader(read),
  ...(await toolAnswers(
    id,
    asTestRaw<AuthorizedMcpRequestContext>({
      testDependencies: {
        readGatedDecisionWithDocument: async () => await Promise.resolve(read),
        readGatedDecisionCitationDigest: async () =>
          await Promise.resolve(null),
        readsSharedPublicLawCorpus: () => false,
      },
    }),
  )),
});

const toolsFor = (id: string, context: AuthorizedMcpRequestContext) => ({
  read: async () =>
    await mcpToolHandler(
      STELLA_TOOL_SET,
      "read_case_law_decision",
    )({
      args: {
        decision_ids: [id],
        include: ["details", "citations", "textFields", "metadata", "source"],
        full: true,
      },
      context,
    }),
  fetch: async () =>
    await mcpToolHandler(
      COMPAT_TOOL_SET,
      "fetch",
    )({ args: { id: `decision:${id}` }, context }),
  quote: async () =>
    await mcpToolHandler(
      VERIFY_QUOTE_TOOL_SET,
      "verify_quote",
    )({
      args: { decision_id: id, text: "Transient fetched decision text." },
      context,
    }),
});

const toolAnswers = async (
  id: string,
  context: AuthorizedMcpRequestContext,
) => {
  const handlers = toolsFor(id, context);
  return {
    read: await handlers.read(),
    fetch: await handlers.fetch(),
    quote: await handlers.quote(),
  };
};

const TEST_SURFACE = {
  surface: "pages",
  surfaceCountries: { identity: ["CZE"], pages: ["CZE"], search: ["CZE"] },
} as const satisfies GateSurface;

const initialSections = [
  {
    index: 0,
    type: "argumentation",
    title: null,
    text: "Stored version of the decision.",
  },
] satisfies DecisionSection[];

const fetchedAst = {
  version: 1,
  source: {
    system: "test",
    documentId: "deferred-document",
    webUrl: "",
    printUrl: "",
  },
  metadata: {
    caseNumber: "deferred-document",
    court: "Court",
    ecli: "",
    decisionDate: "2025-01-01",
    decisionType: "judgment",
    keywords: [],
    statutes: [],
  },
  blocks: [
    {
      id: "fetched-paragraph",
      anchorId: "fetched-p1",
      type: "paragraph",
      inlines: [{ type: "text", text: "Transient fetched decision text." }],
      plainText: "Transient fetched decision text.",
    },
  ],
} satisfies DocumentAst;

type Availability = DecisionTextState["availability"]["type"] | "listing-only";
const NOT_FOUND = { status: "error", error: { code: "not_found" } };
const MISSING = {
  http: null,
  read: { status: "success", data: { items: [{ status: "not_found" }] } },
  fetch: NOT_FOUND,
  quote: NOT_FOUND,
};
const identityAnswers = ({
  decisionId,
  sourceId,
}: {
  decisionId: string;
  sourceId: string;
}) => {
  const absent = { type: "absent", reason: TEXT_ABSENCE_REASON.MISSING_TEXT };
  const appealReviews = {
    basis: "available_corpus",
    reason: "no_link_in_corpus",
    reviewedBy: [],
    reviewedByTruncated: false,
    reviews: [],
    reviewsTruncated: false,
    status: "none_found",
  };
  const identity = {
    caseNumber: "deferred-document",
    country: "CZE",
    court: "Court",
    language: "cs",
    appealReviews,
  };
  const url = expect.stringMatching(
    /\/law\/cze\/cases\/court\/deferred-document$/u,
  );
  const home = ADAPTER_MANIFESTS[ADAPTER_KEYS.SK_COURTS].publicHomeUrl;
  return {
    http: {
      ...identity,
      id: decisionId,
      resolution: { type: "direct" },
      caseNumberType: "case-number",
      slug: "deferred-document",
      identifiers: [{ type: "case-number", value: "deferred-document" }],
      courtTier: "other",
      courtId: null,
      courtAbbreviation: null,
      ecli: null,
      languageGroupKey: null,
      decisionDate: null,
      decisionType: null,
      judges: [],
      languageAlternates: [],
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
      source: {
        id: sourceId,
        adapterKey: ADAPTER_KEYS.SK_COURTS,
        name: "Deferred test source",
        allowsDerivedAi: false,
      },
      sourceAttributionUrl: home,
      sourceLanguages: null,
      sourceUrl: null,
      documentUrl: null,
      caseFile: { items: [], limit: 50, nextCursor: null },
      citationCount: null,
      citationsFrom: [],
      citationsTo: [],
      citationsNextCursor: null,
      aiUse: { text: false, publisherFields: false },
      extractionWarnings: [],
      metadata: {},
      headnote: absent,
      textFields: {
        abstract: absent,
        headnote: absent,
        legalSentence: absent,
        summary: absent,
      },
      textIncompleteReason: "not_served",
      textWithheldReason: null,
      bodyUnavailableReason: DECISION_BODY_UNAVAILABLE_REASON.leftCorpus,
      bodySource: { textSource: "host" },
      hasDocument: false,
      documentPending: false,
      documentReadFailed: false,
      documentUnavailable: true,
      documentWindow: { kind: "whole" },
      documentAst: null,
      documentAstSource: null,
      fulltext: null,
      sections: null,
      projectionDigest: null,
    },
    read: {
      status: "success",
      data: {
        items: [
          {
            decisionId,
            status: "found",
            decision: {
              ...identity,
              decisionId,
              url,
              source: "Deferred test source",
              source_url: new URL(home).href,
              extractionWarnings: [],
              textUnavailableReason:
                LEFT_CORPUS_ANSWER.read.textUnavailableReason,
            },
          },
        ],
      },
    },
    fetch: {
      ...LEFT_CORPUS_ANSWER.fetch,
      egress: "compatFetch",
      id: `decision:${decisionId}`,
      maxChars: 8000,
      reference: {
        caseNumber: "deferred-document",
        caseNumberType: "case-number",
      },
      title: "Court deferred-document",
      url,
      cursor: undefined,
    },
    quote: {
      status: "success",
      data: {
        decisionId,
        verified: false,
        status: "cannot_verify",
        textState: "unavailable",
        hint: "This decision is not available from this corpus any more, so no stored text can verify this quote.",
      },
    },
  };
};
const STORED = {
  http: { hasDocument: true },
  read: { status: "success", data: { items: [{ status: "found" }] } },
  fetch: { subject: { kind: "decision" } },
  quote: { status: "success" },
};
type PublicAnswers = Record<
  keyof Awaited<ReturnType<typeof midReadAnswers>>,
  unknown
>;
const PUBLIC_ANSWERS = {
  shown: { state: "shown", expected: STORED },
  withdrawn: { state: "withdrawn", expected: identityAnswers },
  redacted: { state: "redacted", expected: MISSING },
  retired: { state: "retired", expected: STORED },
  "listing-only": { state: "listing-only", expected: MISSING },
} as const satisfies {
  [State in Availability]: {
    state: State;
    expected: PublicAnswers | typeof identityAnswers;
  };
};

// An identity response is closed over all fields, including nested tool
// payloads. Other states only pin the outcome of the publication gate.
const assertPublicAnswer = (
  actual: unknown,
  expected: object | null,
  state: Availability,
) => {
  if (state === "withdrawn" || expected === null) {
    expect(actual).toEqual(expected);
  } else {
    expect(actual).toMatchObject(expected);
  }
};

const checkDeferredRead = async (
  change:
    | DeferredReadChange
    | {
        state: Availability;
        restore?: boolean;
        path?: "id" | "slug" | keyof ReturnType<typeof toolsFor>;
      },
  caller: Parameters<
    typeof completeDecisionDocumentRead
  >[0]["caller"] = "attributed",
) => {
  const client = await createTestPglite();
  try {
    const db = drizzle({ client, relations: databaseRelations });
    const readDb = async <T>(
      fn: (tx: CaseLawPublicReadTransaction) => Promise<T>,
    ) =>
      await withPublicLawReaderRole(
        db,
        async (tx) => await fn(asTestRaw<CaseLawPublicReadTransaction>(tx)),
      );
    const caseLawDb = Object.assign(readDb, caseLawPublicReadDb);
    const sourceId = createSafeId<"caseLawSource">();
    const decisionId = createSafeId<"caseLawDecision">();
    const citedDecisionId = createSafeId<"caseLawDecision">();
    const citationId = createSafeId<"caseLawCitation">();
    const storedMetadata = {
      keywords: ["Stored keyword"],
      headnote: "Stored publisher headnote.",
      abstract: "Stored publisher abstract.",
    };
    await db.insert(caseLawSources).values(
      caseLawSourceRow({
        adapterKey: ADAPTER_KEYS.SK_COURTS,
        descriptor: INITIAL_DESCRIPTOR,
        id: sourceId,
        name: "Deferred test source",
      }),
    );
    await db.insert(caseLawDecisions).values({
      id: decisionId,
      sourceId,
      caseNumber: "deferred-document",
      slug: "deferred-document",
      court: "Court",
      country: "CZE",
      language: "cs",
      documentUrl: "https://example.test/deferred-document",
      sourceUrl: "https://example.test/decision.pdf",
      metadata: storedMetadata,
      sections: initialSections,
      documentAst: null,
      fulltext: null,
      contentHash: null,
      extractionWarnings: [{ rule: "html-tag", count: 1, firstOffsets: [0] }],
      // Stored text outside the read's own fields: no response may carry it.
      analysis: sql`${JSON.stringify({ summary: STORED_ANALYSIS_TEXT })}::text::jsonb`,
    });
    await db.insert(caseLawDecisions).values({
      id: citedDecisionId,
      sourceId,
      caseNumber: "deferred-document-cited",
      court: "Court",
      country: "CZE",
      language: "cs",
    });
    await db.insert(caseLawCitations).values({
      id: citationId,
      citingDecisionId: decisionId,
      citedDecisionId,
      citationText: "deferred-document-cited",
    });

    const requested: string[] = [];
    const requestDocument = ({ decisionId: id }: { decisionId: string }) => {
      requested.push(id);
    };
    const since = new Date("2026-01-01");
    if (typeof change === "object") {
      const { state, restore, path } = change;
      const scenario = PUBLIC_ANSWERS[state];
      const expected =
        scenario.state === "withdrawn"
          ? scenario.expected({ decisionId, sourceId })
          : scenario.expected;
      const target = state === "retired" ? citedDecisionId : decisionId;
      if (state === "retired") {
        await db.insert(caseLawDecisionAliases).values({
          retiredDecisionId: decisionId,
          canonicalDecisionId: target,
          pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
        });
      }
      await db
        .update(caseLawDecisions)
        .set({
          documentUrl: "https://example.test/deferred-document",
          ...(state === "redacted"
            ? {}
            : {
                documentAst: fetchedAst,
                fulltext: "Transient fetched decision text.",
                contentHash: REVISED_CONTENT_HASH,
              }),
          citationCount: 3,
          textWithdrawnAt: state === "withdrawn" ? since : null,
          redactedAt: state === "redacted" ? since : null,
          ...(state === "redacted" ? { sections: null, analysis: null } : {}),
          metadata:
            state === "listing-only"
              ? metadataMarkedListingOnly(caseLawDecisions.metadata)
              : storedMetadata,
        })
        .where(eq(caseLawDecisions.id, target));
      const prepare = async (kind: "id" | "slug") =>
        await withRedistributableSubject(
          caseLawDb,
          TEST_SURFACE,
          kind === "id"
            ? { kind, id: decisionId }
            : {
                kind,
                country: "CZE",
                slug: "deferred-document",
                language: "cs",
              },
          async (subject) => await prepareDecisionDocumentRead({ subject }),
        );
      if (!restore && path !== "id" && path !== "slug") {
        const context = asTestRaw<AuthorizedMcpRequestContext>({
          testDependencies: {
            caseLawPublicReadDb: caseLawDb,
            readsSharedPublicLawCorpus: () => false,
          },
        });
        if (path) {
          const actual = await toolsFor(decisionId, context)[path]();
          assertPublicAnswer(actual, expected[path], state);
          return;
        }
        const answers = await toolAnswers(decisionId, context);
        expect(answers).toMatchObject({
          read: expected.read,
          fetch: expected.fetch,
          quote: expected.quote,
        });
      }
      const byId = path === "slug" ? null : await prepare("id");
      const bySlug = path === "id" ? null : await prepare("slug");
      if (restore) {
        await db
          .update(caseLawDecisions)
          .set({ textWithdrawnAt: null })
          .where(eq(caseLawDecisions.id, target));
      }
      const answer = async (prepared: Awaited<ReturnType<typeof prepare>>) => {
        if (prepared === null) {
          expect(expected.http).toBeNull();
          return;
        }
        if (prepared.type !== "decision") {
          panic("Expected a readable decision");
        }
        const read = await completeDecisionDocumentRead({
          prepared,
          caseLawDb,
          caller,
          requestDocument,
          replaceDocument: async (original) =>
            state === "withdrawn"
              ? panic("A hidden read cannot replace the document")
              : await Promise.resolve(original),
        });
        if (!isReadCaseLawDecisionSuccess(read)) {
          panic("Expected a completed decision");
        }
        expect(read.id).toBe(target);
        assertPublicAnswer(projectDecisionReader(read), expected.http, state);
      };
      if (path !== "slug") {
        await answer(byId);
      }
      if (path !== "id") {
        await answer(bySlug);
      }
      expect(requested).toEqual([]);
      if (restore) {
        const fresh = await prepare("id");
        if (fresh?.type !== "decision") {
          panic("Expected a fresh decision");
        }
        expect(
          await completeDecisionDocumentRead({
            prepared: fresh,
            caseLawDb,
            caller,
            requestDocument,
          }),
        ).toMatchObject({
          hasDocument: true,
          documentAst: { blocks: [{ id: "fetched-paragraph" }] },
        });
      }
      if (state === "shown" && byId?.type === "decision") {
        // Demand can reach the writer after the copy has been retired.
        await db.insert(caseLawDecisionAliases).values({
          retiredDecisionId: decisionId,
          canonicalDecisionId: citedDecisionId,
          pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
        });
        await recordDocumentFetchRequest({
          decisionId,
          textRevisionFingerprint: byId.completion.textRevisionFingerprint,
          documentUrl: byId.read.documentUrl,
          scopedDb: createIngestionRoleScopedDb(db),
        });
        const [row] = await db
          .select({
            requestedAt: caseLawDecisions.documentFetchRequestedAt,
          })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.id, decisionId));
        expect(row?.requestedAt).toBeNull();
      }
      return;
    }

    const prepared = await withRedistributableSubject(
      caseLawDb,
      TEST_SURFACE,
      { kind: "id", id: decisionId },
      async (subject) => await prepareDecisionDocumentRead({ subject }),
    );
    if (prepared?.type !== "decision") {
      panic("Expected a prepared deferred decision");
    }
    expect(prepared.read.documentPending).toBe(true);

    const hydrated = await completeDecisionDocumentRead({
      prepared,
      caseLawDb:
        change === "completion read failed"
          ? Object.assign(
              async <T>(
                _fn: (tx: CaseLawPublicReadTransaction) => Promise<T>,
              ) =>
                await Promise.reject(
                  new TypeError("Synthetic completion query failure"),
                ),
              caseLawPublicReadDb,
            )
          : caseLawDb,
      caller,
      requestDocument,
      replaceDocument: async (decision) => {
        if (change === "text no longer shown") {
          await db
            .update(caseLawDecisions)
            .set({ textWithdrawnAt: since })
            .where(eq(caseLawDecisions.id, decisionId));
        }
        if (change === "publication changed") {
          await db
            .update(caseLawDecisions)
            .set({
              metadata: metadataMarkedListingOnly(caseLawDecisions.metadata),
            })
            .where(eq(caseLawDecisions.id, decisionId));
        }
        if (change === "permission withdrawn") {
          await db
            .update(caseLawSources)
            .set({
              descriptor: { ...INITIAL_DESCRIPTOR, allowsDerivedAi: false },
            })
            .where(eq(caseLawSources.id, sourceId));
        }
        if (change === "revision changed") {
          await db
            .update(caseLawDecisions)
            .set({ contentHash: REVISED_CONTENT_HASH })
            .where(eq(caseLawDecisions.id, decisionId));
        }
        if (change === "redistribution revoked") {
          await db
            .update(caseLawSources)
            .set({
              descriptor: {
                ...INITIAL_DESCRIPTOR,
                license: "restricted",
                allowsRedistribution: false,
                allowsDerivedAi: false,
              },
            })
            .where(eq(caseLawSources.id, sourceId));
        }
        if (change === "deleted") {
          await db
            .delete(caseLawCitations)
            .where(eq(caseLawCitations.citingDecisionId, decisionId));
          await db
            .delete(caseLawDecisions)
            .where(eq(caseLawDecisions.id, decisionId));
        }
        if (change === "country changed") {
          await db
            .update(caseLawDecisions)
            .set({ country: "SVK" })
            .where(eq(caseLawDecisions.id, decisionId));
        }
        return {
          ...decision,
          documentAst: fetchedAst,
          documentAstSource: null,
          fulltext: null,
          documentPending: false,
          hasDocument: true,
        };
      },
    });

    // Only a decision whose text may still travel is worth a place in the queue.
    expect(requested).toEqual(
      change === "unchanged" && caller === "attributed" ? [decisionId] : [],
    );
    if (change === "unchanged") {
      expect(hydrated).toMatchObject({
        documentAst: { blocks: [{ id: "fetched-paragraph" }] },
        hasDocument: true,
        documentPending: false,
        metadata: {},
        textFields: {
          abstract: { type: "present", text: storedMetadata.abstract },
          headnote: { type: "present", text: storedMetadata.headnote },
        },
        // A pending read serves no sections without a usable stored AST.
        sections: null,
        citationsFrom: [{ id: citationId }],
        aiUse: { text: true, publisherFields: true },
      });
    } else {
      const expected = WITHHELD_EXPECTATIONS[change];
      const absenceReason = expected.absenceReason;
      expect(decisionDocumentState(hydrated, false)).toBe("unavailable");
      expect(Object.keys(hydrated).toSorted()).toEqual(
        Object.keys(prepared.read).toSorted(),
      );
      const serialized = JSON.stringify(hydrated);
      for (const text of [
        STORED_ANALYSIS_TEXT,
        storedMetadata.abstract,
        storedMetadata.headnote,
        ...initialSections.map((section) => section.text),
        "Transient fetched decision text.",
        "deferred-document-cited",
      ]) {
        expect(serialized).not.toContain(text);
      }
      expect(hydrated).toMatchObject({
        id: decisionId,
        caseNumber: "deferred-document",
        documentUrl:
          expected.textIncompleteReason === "not_served"
            ? null
            : prepared.read.documentUrl,
        textIncompleteReason: expected.textIncompleteReason,
        textWithheldReason: expected.textWithheldReason,
        extractionWarnings: [],
        citationsNextCursor: null,
        documentAst: null,
        projectionDigest: null,
        documentAstSource: null,
        fulltext: null,
        sections: null,
        metadata: {},
        headnote: {
          type: "absent",
          reason: absenceReason,
        },
        textFields: {
          abstract: {
            type: "absent",
            reason: absenceReason,
          },
          headnote: {
            type: "absent",
            reason: absenceReason,
          },
          legalSentence: {
            type: "absent",
            reason: absenceReason,
          },
          summary: {
            type: "absent",
            reason: absenceReason,
          },
        },
        citationsFrom: [],
        citationsTo: [],
        documentPending: false,
        documentReadFailed: false,
        documentUnavailable: true,
        hasDocument: false,
        bodyUnavailableReason: expected.bodyUnavailableReason,
        aiUse: {
          text: expected.allowsDerivedAi,
          publisherFields: expected.allowsDerivedAi,
        },
      });
      const answer = MID_READ_ANSWERS[change];
      if (!isReadCaseLawDecisionSuccess(hydrated)) {
        panic("Expected a completed decision read");
      }
      const answers = await midReadAnswers(hydrated, decisionId);
      expect(answers.http).toMatchObject({
        textIncompleteReason: expected.textIncompleteReason,
        bodyUnavailableReason: expected.bodyUnavailableReason,
        textFields: { summary: { type: "absent", reason: absenceReason } },
      });
      expect(answers.read).toMatchObject({
        status: "success",
        data: { items: [{ decision: answer.read }] },
      });
      expect(answers.fetch).toMatchObject(answer.fetch);
      expect(answers.quote).toMatchObject({
        status: "success",
        data: { status: "cannot_verify", textState: answer.quote },
      });
    }

    const [stored] = await db
      .select({
        contentHash: caseLawDecisions.contentHash,
        documentAst: caseLawDecisions.documentAst,
        sections: caseLawDecisions.sections,
      })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, decisionId));
    if (change === "deleted") {
      expect(stored).toBeUndefined();
    } else {
      expect(stored?.documentAst).toBeNull();
      // Only the test's own revision change writes; the read never does.
      expect(stored?.contentHash).toBe(
        change === "revision changed" ? REVISED_CONTENT_HASH : null,
      );
      expect(stored?.sections).toEqual(initialSections);
    }
  } finally {
    await client.close();
  }
};

for (const { state } of Object.values(PUBLIC_ANSWERS)) {
  if (state === "withdrawn") {
    for (const path of ["id", "slug", "read", "fetch", "quote"] as const) {
      test(`identity only via ${path}`, async () =>
        await checkDeferredRead({ state, path }));
    }
    continue;
  }
  test(`public decision answers by id and slug for ${state}`, async () => {
    await checkDeferredRead({ state });
  });
}

test("a newly available text needs a fresh read", async () => {
  await checkDeferredRead({ state: "withdrawn", restore: true });
});

test("a text no longer shown at completion leaves the corpus", async () => {
  await checkDeferredRead("text no longer shown");
});

test("a deferred document remains transient when completion is unchanged", async () => {
  await checkDeferredRead("unchanged");
});

test("an anonymous reader leaves no request with the ingestion queue", async () => {
  await checkDeferredRead("unchanged", "anonymous");
});

test("a deferred document is withheld when publication changes during the read", async () => {
  await checkDeferredRead("publication changed");
});

test("a deferred document is withheld when it is deleted during the read", async () => {
  await checkDeferredRead("deleted");
});

test("a deferred document is withheld when its source revokes redistribution during the read", async () => {
  await checkDeferredRead("redistribution revoked");
});

test("a deferred document is withheld when its country leaves the admitted surface during the read", async () => {
  await checkDeferredRead("country changed");
});

test("a deferred document is withheld when its source withdraws text permission during the read", async () => {
  await checkDeferredRead("permission withdrawn");
});

test("a deferred document is withheld when its text revision changes during the read", async () => {
  await checkDeferredRead("revision changed");
});

test("a completion read failure returns decision metadata with gate_failed", async () => {
  await checkDeferredRead("completion read failed");
});
