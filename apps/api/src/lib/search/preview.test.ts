import { panic } from "better-result";
import { beforeEach, describe, expect, test } from "bun:test";
import { PgDialect } from "drizzle-orm/pg-core";

import { toSafeId } from "@/api/lib/branded-types";
import { caseLawPayloadOwnerFromRow } from "@/api/lib/case-law/payload-read-admission";
import { CorpusMemberTombstonedError } from "@/api/lib/errors/tagged-errors";
import { PG_ERROR } from "@/api/lib/pg-error";
import { CHAT_SEARCH_DISPLAY_METADATA_GENERATION } from "@/api/lib/search/chat-search-generation";
import {
  buildSearchPreviewQuery,
  readCaseLawDecisionText,
  readSearchPreview as readPreview,
} from "@/api/lib/search/preview";
import type { CaseLawPreviewDecision } from "@/api/lib/search/preview";
import type { GlobalSearchResultType } from "@/api/lib/search/types";
import {
  clearRootDbMocks,
  rootDbExecuteMock,
  rootDbTestDouble,
} from "@/api/tests/helpers/mock-root-db";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

const organizationId = toSafeId<"organization">(
  "00000000-0000-4000-8000-000000000001",
);
const userId = toSafeId<"user">("user_1");
const accessibleWorkspaceIds = [
  toSafeId<"workspace">("00000000-0000-4000-8000-000000000002"),
  toSafeId<"workspace">("00000000-0000-4000-8000-000000000003"),
];
const resultId = "00000000-0000-4000-8000-000000000004";
const SEARCH_PREVIEW_SOURCE_CHARACTER_LIMIT = 50_000;
const SEARCH_PREVIEW_TITLE_CHARACTER_LIMIT = 1000;
const SEARCH_PREVIEW_BODY_CHARACTER_LIMIT = 48_999;
const SEARCH_PREVIEW_RESPONSE_CHARACTER_LIMIT = 16_000;
const SEARCH_PREVIEW_NORMALIZED_SOURCE_CHARACTER_LIMIT = 100_000;

const compilePreview = (
  type: GlobalSearchResultType,
  query = "closing memo",
) => {
  const dialect = new PgDialect();
  return dialect.sqlToQuery(
    buildSearchPreviewQuery({
      query,
      resultId,
      type,
      organizationId,
      userId,
      accessibleWorkspaceIds,
    }),
  );
};

describe("search preview authorization scope", () => {
  test("bounds selected source and normalization independently of body length", () => {
    const compiled = compilePreview("document");
    expect(compiled.params).toContain(SEARCH_PREVIEW_TITLE_CHARACTER_LIMIT);
    expect(compiled.params).toContain(SEARCH_PREVIEW_BODY_CHARACTER_LIMIT);
    expect(compiled.params).toContain(SEARCH_PREVIEW_RESPONSE_CHARACTER_LIMIT);
    expect(compiled.params).toContain(
      SEARCH_PREVIEW_NORMALIZED_SOURCE_CHARACTER_LIMIT,
    );
    expect(compiled.sql).not.toContain("generate_series");
    expect(compiled.sql).not.toContain("char_length(sd.searchable_text)");
    expect(compiled.sql).not.toContain("to_tsvector");
    expect(compiled.sql).toContain("LEFT JOIN LATERAL");
    expect(compiled.sql).toContain("search_document_preview_passages passage");
    expect(compiled.sql).toContain("passage.tsv @@");
    expect(compiled.sql).toContain(
      "passage.generation = sd.preview_generation",
    );
    expect(compiled.sql).toContain("VALUES");
    expect(compiled.sql).toContain("|| ' ' ||");
    expect(
      SEARCH_PREVIEW_TITLE_CHARACTER_LIMIT +
        1 +
        SEARCH_PREVIEW_BODY_CHARACTER_LIMIT,
    ).toBe(SEARCH_PREVIEW_SOURCE_CHARACTER_LIMIT);
  });

  test("uses persisted bounded passages for every searchable projection", () => {
    const resultTypes = [
      "matter",
      "contact",
      "case-law",
      "document",
      "folder",
      "task",
      "message",
      "link",
    ] as const satisfies readonly GlobalSearchResultType[];

    for (const type of resultTypes) {
      const compiled = compilePreview(type);
      expect(compiled.sql).not.toContain("generate_series");
      expect(compiled.sql).not.toContain("char_length(");
      expect(compiled.sql).not.toContain("to_tsvector");
      expect(compiled.sql).toContain("_preview_passages passage");
      expect(compiled.sql).toContain("passage.tsv @@");
      expect(compiled.sql).toContain("passage.generation =");
      expect(compiled.sql).toContain("passage.ordinal = 0");
    }
  });

  test("matches document passages with the indexed normalization and config", () => {
    const compiled = compilePreview("document");

    expect(compiled.sql).toContain(
      "coalesce(sd.language, 'simple')::regconfig",
    );
    expect(compiled.sql).toContain("unaccent(arabic_normalize(");
    expect(compiled.sql).toContain(
      "unaccent(arabic_normalize(preview_source.content))",
    );
    expect(compiled.sql.replaceAll(/\s+/gu, " ")).toContain(
      "ts_headline( coalesce(sd.language, 'simple')::regconfig, normalized_preview_source.content",
    );
    expect(compiled.sql).toContain("'sourceContent'");
    expect(compiled.sql).toContain(
      "'normalizedSourceContent',\n        normalized_preview_source.content",
    );
    expect(
      compiled.sql.match(
        /unaccent\(arabic_normalize\(preview_source\.content\)\)/gu,
      )?.length,
    ).toBe(1);
    expect(compiled.sql).toMatch(/'useUnaccent',\s+true/u);
    expect(compiled.params).not.toContain(undefined);
    expect(compiled.sql).not.toContain("public.stella_unaccent");
  });

  test("matches simple-config projections with their indexed normalization", () => {
    const projectionTypes = [
      "matter",
      "contact",
    ] as const satisfies readonly GlobalSearchResultType[];

    for (const type of projectionTypes) {
      const compiled = compilePreview(type);
      expect(compiled.sql).toContain("'simple'::regconfig");
      expect(compiled.sql).toContain("unaccent(arabic_normalize(");
    }
  });

  test("returns a bounded unhighlighted excerpt for filter-only searches", () => {
    const compiled = compilePreview("document", "");

    expect(compiled.sql).not.toContain("ts_headline");
    expect(compiled.sql).not.toContain("@@");
    expect(compiled.sql).not.toContain("generate_series");
    expect(compiled.sql).not.toContain("_preview_passages");
    expect(compiled.sql).toContain("'normalizedSourceContent',");
    expect(compiled.sql).toMatch(/'normalizedSourceContent',\s+NULL/u);
    expect(compiled.params).toContain(SEARCH_PREVIEW_TITLE_CHARACTER_LIMIT);
    expect(compiled.params).toContain(SEARCH_PREVIEW_BODY_CHARACTER_LIMIT);
    expect(compiled.params).toContain(SEARCH_PREVIEW_RESPONSE_CHARACTER_LIMIT);
    expect(compiled.sql).toContain("sd.organization_id =");
    expect(compiled.sql).toContain("sd.workspace_id = ANY");
  });

  test("every workspace entity kind is constrained by org and workspace", () => {
    const entityTypes = [
      "document",
      "folder",
      "task",
      "message",
      "link",
    ] as const satisfies readonly GlobalSearchResultType[];

    for (const type of entityTypes) {
      const compiled = compilePreview(type);
      expect(compiled.sql).toContain("FROM search_documents sd");
      expect(compiled.sql).toContain("sd.organization_id =");
      expect(compiled.sql).toContain("sd.workspace_id = ANY");
      expect(compiled.sql).toContain("sd.kind =");
      expect(compiled.params).toContain(organizationId);
      expect(compiled.params).toContain(accessibleWorkspaceIds.at(0));
      expect(compiled.params).toContain(accessibleWorkspaceIds.at(1));
    }
  });

  test("matter preview is constrained by org and workspace", () => {
    const compiled = compilePreview("matter");
    expect(compiled.sql).toContain("FROM workspace_search_documents wsd");
    expect(compiled.sql).toContain("wsd.organization_id =");
    expect(compiled.sql).toContain("wsd.workspace_id = ANY");
    expect(compiled.params).toContain(organizationId);
    expect(compiled.params).toContain(accessibleWorkspaceIds.at(0));
  });

  test("contact preview repeats relationship-based workspace access", () => {
    const compiled = compilePreview("contact");
    expect(compiled.sql).toContain("FROM contact_search_documents csd");
    expect(compiled.sql).toContain("AND EXISTS");
    expect(compiled.sql).toContain("w.id = ANY");
    expect(compiled.sql).toContain("w.organization_id =");
    expect(compiled.params).toContain(organizationId);
    expect(compiled.params).toContain(accessibleWorkspaceIds.at(0));
  });

  test("chat preview is private to its user, org, and workspace set", () => {
    const compiled = compilePreview("chat");
    expect(compiled.sql).toContain("FROM chat_thread_search_documents cst");
    expect(compiled.sql).toContain("FROM chat_message_search_documents");
    expect(compiled.sql).toContain("cst.preview_generation =");
    expect(compiled.params).toContain(CHAT_SEARCH_DISPLAY_METADATA_GENERATION);
    expect(compiled.sql).toContain("JOIN chat_messages message");
    expect(compiled.sql).toContain("ts_rank_cd(matching.tsv");
    expect(compiled.sql).toContain('AS "isTitleOnlyMatch"');
    // The title-only check reads the thread row's title, the same version as
    // its provenance, not the index copy that can lag behind a rename.
    expect(compiled.sql).toContain("arabic_normalize(coalesce(t.title, ''))");
    expect(compiled.sql).not.toContain(
      "arabic_normalize(coalesce(cst.title, ''))",
    );
    expect(compiled.sql).toContain("ORDER BY nearby.created_at");
    expect(compiled.sql).toContain("LIMIT");
    expect(compiled.sql).toContain("t.user_id =");
    expect(compiled.sql).toContain("t.organization_id =");
    expect(compiled.sql).toContain("t.workspace_id IS NULL");
    expect(compiled.sql).toContain("data_workspace_ids <@");
    expect(compiled.params).toContain(userId);
    expect(compiled.params).toContain(organizationId);
  });

  test("anchors advanced chat previews with positive locator terms", () => {
    const compiled = compilePreview(
      "chat",
      "indemnity AND liability NOT superseded",
    );

    expect(compiled.params).toContain("(indemnity:*) | (liability:*)");
    expect(compiled.params).not.toContain("(superseded:*)");
  });

  test("chat filter-only preview returns a bounded recent message window", () => {
    const compiled = compilePreview("chat", "");

    expect(compiled.sql).not.toContain("ts_rank_cd");
    expect(compiled.sql).not.toContain("matching.tsv @@");
    expect(compiled.sql).toContain("latest.created_at DESC");
    expect(compiled.sql).toContain("JOIN chat_messages message");
    expect(compiled.params).toContain(6);
    expect(compiled.params).toContain(0);
  });

  test("case-law preview stays on the intentionally public corpus", () => {
    const compiled = compilePreview("case-law");
    expect(compiled.sql).toContain("FROM case_law_search_documents clsd");
    expect(compiled.sql).toContain(
      "JOIN case_law_published_decisions d ON d.id = clsd.decision_id",
    );
    expect(compiled.sql).toContain(
      "JOIN case_law_sources\n    ON case_law_sources.id = d.source_id",
    );
    expect(compiled.sql).toContain(
      "LEFT JOIN case_law_fts_configs clfc ON clfc.language = clsd.language",
    );
    expect(compiled.sql).toContain("clsd.regconfig::regconfig");
    expect(compiled.sql).toContain("coalesce(clfc.use_unaccent, true)");
    expect(compiled.sql).toContain("unaccent(arabic_normalize(");
    expect(compiled.sql).toContain(
      "unaccent(arabic_normalize(preview_source.content))",
    );
    expect(compiled.sql).toContain("ELSE arabic_normalize(");
    expect(compiled.sql).toContain("allowsRedistribution");
    expect(compiled.sql).not.toContain("organization_id");
    expect(compiled.sql).not.toContain("workspace_id");
    // The hit came from the corpus search engine: the decision is read by id
    // and not asked to match the global tsquery again.
    expect(compiled.sql).not.toContain("clsd.tsv @@");
  });
});

describe("case-law preview without a search projection row", () => {
  // Canonical corpus storage writes no projection row, yet the corpus search
  // engine still returns the decision as a hit.
  const { scopedDb } = createScopedDbMock(rootDbTestDouble);
  const query = {
    query: "náhrada škody",
    resultId,
    type: "case-law",
    organizationId,
    userId,
    accessibleWorkspaceIds,
  } as const;
  const shown = (text: CaseLawPreviewDecision["text"]) => async () =>
    await Promise.resolve({
      caseNumber: "25 Cdo 1234/2024",
      court: "Nejvyšší soud",
      ecli: null,
      identifiers: [],
      text,
    });
  const TITLE = "25 Cdo 1234/2024 — Nejvyšší soud";
  const TEXT = { type: "shown", text: "Žalobce se domáhal náhrady." } as const;

  beforeEach(() => {
    clearRootDbMocks();
    rootDbExecuteMock.mockImplementation(async () => await Promise.resolve([]));
  });

  const cancelledWith = (message: string) => async () =>
    await Promise.reject(
      Object.assign(new Error(message), { code: PG_ERROR.QUERY_CANCELED }),
    );

  test("a search its deadline ends answers with the text's beginning", async () => {
    const preview = await readPreview(query, scopedDb, {
      readDecisionText: shown(TEXT),
      runStoredTextStatement: cancelledWith(
        "canceling statement due to statement timeout",
      ),
    });

    expect(preview.unwrap()?.type).toBe("beginning-only");
  });

  test("a search cancelled by request is an error, not a short answer", async () => {
    const preview = await readPreview(query, scopedDb, {
      readDecisionText: shown(TEXT),
      runStoredTextStatement: cancelledWith(
        "canceling statement due to user request",
      ),
    });

    expect(preview.isErr()).toBe(true);
  });

  test("any other failed search is an error", async () => {
    const preview = await readPreview(query, scopedDb, {
      readDecisionText: shown(TEXT),
      runStoredTextStatement: async () =>
        await Promise.reject(new Error("connection closed")),
    });

    expect(preview.isErr()).toBe(true);
  });

  test.each([
    { name: "a text kept back", text: { type: "withheld" } as const },
    { name: "a blank text", text: { type: "shown", text: " \u0000" } as const },
    { name: "a late text", text: { type: "too-slow" } as const },
  ])("$name leaves the title alone", async ({ text }) => {
    const preview = await readPreview(query, scopedDb, {
      readDecisionText: shown(text),
    });

    expect(preview.unwrap()).toEqual({ type: "plain-text", content: TITLE });
  });

  test("a decision its page would not show has no preview", async () => {
    const preview = await readPreview(query, scopedDb, {
      readDecisionText: async () => await Promise.resolve(null),
    });

    expect(preview.unwrap()).toBeNull();
  });
});

describe("a decision's flat text", () => {
  const ROW_COPY = "Synthetic row text.";
  const source = (fulltext: string | null, textWithdrawnAt: string | null) => ({
    owner: caseLawPayloadOwnerFromRow({
      decisionId: resultId,
      generation: "2026-03-01 12:00:00+00",
      redactedAt: null,
      textWithdrawnAt,
    }),
    fulltext,
    textS3Key: "case-law/text/abc",
    contentHash: "a".repeat(64),
  });
  const unavailable = async () =>
    await Promise.reject(new Error("Fixture object store unavailable"));

  test.each(["off", "dual-write"] as const)(
    "withdrawn is withheld in %s mode even if an old pointer or copy remains",
    async (storageMode) => {
      const text = await readCaseLawDecisionText(
        source(ROW_COPY, "2026-03-02 12:00:00+00"),
        {
          storageMode,
          readStoredText: async () => panic("A denied pointer reached storage"),
        },
      );

      expect(text.unwrap()).toEqual({ type: "withheld" });
    },
  );

  test("a stored member the store does not serve is withheld", async () => {
    const text = await readCaseLawDecisionText(source(ROW_COPY, null), {
      storageMode: "dual-write",
      readStoredText: async () =>
        await Promise.reject(
          new CorpusMemberTombstonedError({
            message: "Fixture member is not served",
            location: "pack:fixture:0:1",
            refusal: "erased",
          }),
        ),
    });

    expect(text.unwrap()).toEqual({ type: "withheld" });
  });

  test.each([
    { reason: "storage_off", storageMode: "off" },
    { reason: "object_unavailable", storageMode: "dual-write" },
  ] as const)(
    "is the row's copy when $reason",
    async ({ reason, storageMode }) => {
      const text = await readCaseLawDecisionText(source(ROW_COPY, null), {
        storageMode,
        readStoredText: unavailable,
      });

      expect(text.unwrap()).toEqual({
        type: "unread",
        reason,
        rowCopy: ROW_COPY,
      });
    },
  );

  test("a storage failure with no fallback is an error", async () => {
    const text = await readCaseLawDecisionText(source(null, null), {
      storageMode: "dual-write",
      readStoredText: unavailable,
    });

    expect(text.isErr()).toBe(true);
  });
});
