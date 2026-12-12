import { Result } from "better-result";
import { and, asc, desc, eq, gt, lt, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  LIBRARY_ANCHOR_MAX_LENGTH,
  LIBRARY_ELI_MAX_LENGTH,
  LIBRARY_JURISDICTION_MAX_LENGTH,
  LIBRARY_JURISDICTION_MIN_LENGTH,
  LIBRARY_MIN_NON_EMPTY_LENGTH,
  LIBRARY_SEARCH_MIN_LIMIT,
  LIBRARY_SEARCH_QUERY_MAX_LENGTH,
} from "@stll/api-contract/library";
import { readerAnchorPiecesOf } from "@stll/legal-ast/case-law-reader";

import {
  libraryEditions,
  librarySections,
  libraryWorks,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import {
  READ_LIBRARY_PASSAGE_PROJECTION,
  SEARCH_LIBRARY_PROJECTION,
} from "@/api/lib/chat/projections";
import {
  findLibraryBacklinksForDecision,
  findLibraryBacklinksForProvision,
  type LibraryBacklinkItem,
} from "@/api/lib/library/reverse-lookup";
import { projectionPayload } from "@/api/lib/projection-totality";
import {
  brandPersistedLibraryEditionId,
  brandPersistedLibrarySectionId,
  brandPersistedLibraryWorkId,
} from "@/api/lib/safe-id-boundaries";
import { hasEffectiveAuthority } from "@/api/mcp/effective-authority";
import { nullAsAbsent, uuidInputSchema } from "@/api/mcp/input-schemas";
import {
  defineTextFieldSpec,
  deriveTextFieldPaths,
  runTextFieldSpecs,
} from "@/api/mcp/text-field-spec";
import type {
  McpTextFieldSpec,
  McpToolDefinition,
  McpToolHandler,
  TypedMcpToolHandler,
} from "@/api/mcp/tool-types";
import { defineMcpToolSet } from "@/api/mcp/tool-types";
import {
  errorResult,
  internalFailureResult,
  notFoundResult,
  structuredEgressPlan,
  validationErrorResult,
} from "@/api/mcp/tool-utils";
import {
  defineChatProjectionMcpToolOutput,
  defineValibotMcpTool,
} from "@/api/mcp/valibot-tool-definition";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";

const SEARCH_LIBRARY_DEFAULT_LIMIT = 10;
const SEARCH_LIBRARY_MAX_LIMIT = 25;
const READ_PASSAGE_DEFAULT_MAX_CHARS = 12_000;
const READ_PASSAGE_MIN_CHARS = 500;
const READ_PASSAGE_MAX_CHARS = 24_000;

const searchLibraryArgsSchema = nullAsAbsent(
  v.strictObject({
    query: v.optional(
      v.pipe(
        v.string(),
        v.minLength(LIBRARY_MIN_NON_EMPTY_LENGTH),
        v.maxLength(LIBRARY_SEARCH_QUERY_MAX_LENGTH),
        v.description(
          "Free-text search query across active sections of the organization's internal library.",
        ),
      ),
    ),
    provision: v.optional(
      v.strictObject({
        jurisdiction: v.pipe(
          v.string(),
          v.minLength(LIBRARY_JURISDICTION_MIN_LENGTH),
          v.maxLength(LIBRARY_JURISDICTION_MAX_LENGTH),
          v.description(
            "ISO 3166-1 alpha-3 jurisdiction code (e.g. CZE, SVK, EU).",
          ),
        ),
        eli: v.pipe(
          v.string(),
          v.minLength(LIBRARY_MIN_NON_EMPTY_LENGTH),
          v.maxLength(LIBRARY_ELI_MAX_LENGTH),
          v.description(
            "Statute ELI path or URL (e.g. eli/cz/sb/2012/89 or https://www.e-sbirka.cz/eli/cz/sb/2012/89).",
          ),
        ),
        anchor: v.pipe(
          v.string(),
          v.minLength(LIBRARY_MIN_NON_EMPTY_LENGTH),
          v.maxLength(LIBRARY_ANCHOR_MAX_LENGTH),
          v.description(
            "Canonical provision anchor (e.g. par_1729 or par_1729-odst_1). Matches exact, descendant, and ancestor commentary sections.",
          ),
        ),
      }),
    ),
    decision_id: v.optional(
      uuidInputSchema(
        "Public case-law decision UUID (from search_case_law or read_case_law_decision) to find internal library sections citing that decision.",
      ),
    ),
    work_id: v.optional(
      uuidInputSchema(
        "Optional library work UUID to restrict full-text search to one work.",
      ),
    ),
    max_hits: v.optional(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(LIBRARY_SEARCH_MIN_LIMIT),
        v.maxValue(SEARCH_LIBRARY_MAX_LIMIT),
        v.description(
          `Maximum hits to return (1-${SEARCH_LIBRARY_MAX_LIMIT}, default ${SEARCH_LIBRARY_DEFAULT_LIMIT}).`,
        ),
      ),
    ),
  }),
);

const readLibraryPassageArgsSchema = nullAsAbsent(
  v.strictObject({
    edition_id: uuidInputSchema(
      "Library edition UUID returned by search_library.",
    ),
    section_id: uuidInputSchema(
      "Library section UUID returned by search_library.",
    ),
    include_notes: v.optional(
      v.pipe(
        v.boolean(),
        v.description(
          "Include footnotes and endnotes attached to this section (default true).",
        ),
      ),
    ),
    max_chars: v.optional(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(READ_PASSAGE_MIN_CHARS),
        v.maxValue(READ_PASSAGE_MAX_CHARS),
        v.description(
          `Maximum characters of section text to return (${READ_PASSAGE_MIN_CHARS}-${READ_PASSAGE_MAX_CHARS}, default ${READ_PASSAGE_DEFAULT_MAX_CHARS}).`,
        ),
      ),
    ),
  }),
);

type SearchLibraryPayload = v.InferInput<typeof SEARCH_LIBRARY_PROJECTION>;
type ReadLibraryPassagePayload = v.InferInput<
  typeof READ_LIBRARY_PASSAGE_PROJECTION
>;

const searchLibraryTextFieldSpecs = (
  organizationId: string,
): readonly McpTextFieldSpec<SearchLibraryPayload>[] => [
  defineTextFieldSpec({
    path: "hits[].workTitle",
    items: (payload: SearchLibraryPayload) => payload.hits,
    scope: () => organizationId,
    read: (hit) => hit.workTitle,
    apply: (hit, value) => {
      hit.workTitle = value;
    },
  }),
  defineTextFieldSpec({
    path: "hits[].editionLabel",
    items: (payload: SearchLibraryPayload) => payload.hits,
    scope: () => organizationId,
    read: (hit) => hit.editionLabel,
    apply: (hit, value) => {
      hit.editionLabel = value;
    },
  }),
  defineTextFieldSpec({
    path: "hits[].sectionSlug",
    items: (payload: SearchLibraryPayload) => payload.hits,
    scope: () => organizationId,
    read: (hit) => hit.sectionSlug,
    apply: (hit, value) => {
      hit.sectionSlug = value;
    },
  }),
  defineTextFieldSpec({
    path: "hits[].sectionTitle",
    items: (payload: SearchLibraryPayload) => payload.hits,
    scope: () => organizationId,
    read: (hit) => hit.sectionTitle,
    apply: (hit, value) => {
      hit.sectionTitle = value;
    },
  }),
  defineTextFieldSpec({
    path: "hits[].snippet",
    items: (payload: SearchLibraryPayload) => payload.hits,
    scope: () => organizationId,
    read: (hit) => hit.snippet,
    apply: (hit, value) => {
      hit.snippet = value;
    },
  }),
  defineTextFieldSpec({
    path: "hits[].authors[]",
    items: (payload: SearchLibraryPayload) =>
      payload.hits.flatMap((hit) =>
        hit.authors.map((_, index) => ({ hit, index })),
      ),
    scope: () => organizationId,
    read: ({ hit, index }) => hit.authors[index] ?? null,
    apply: ({ hit, index }, value) => {
      hit.authors[index] = value;
    },
  }),
];

const readLibraryPassageTextFieldSpecs = (
  organizationId: string,
): readonly McpTextFieldSpec<ReadLibraryPassagePayload>[] => [
  defineTextFieldSpec({
    path: "workTitle",
    items: (payload: ReadLibraryPassagePayload) => [payload],
    scope: () => organizationId,
    read: (p) => p.workTitle,
    apply: (p, value) => {
      p.workTitle = value;
    },
  }),
  defineTextFieldSpec({
    path: "editionLabel",
    items: (payload: ReadLibraryPassagePayload) => [payload],
    scope: () => organizationId,
    read: (p) => p.editionLabel,
    apply: (p, value) => {
      p.editionLabel = value;
    },
  }),
  defineTextFieldSpec({
    path: "sectionSlug",
    items: (payload: ReadLibraryPassagePayload) => [payload],
    scope: () => organizationId,
    read: (p) => p.sectionSlug,
    apply: (p, value) => {
      p.sectionSlug = value;
    },
  }),
  defineTextFieldSpec({
    path: "sectionTitle",
    items: (payload: ReadLibraryPassagePayload) => [payload],
    scope: () => organizationId,
    read: (p) => p.sectionTitle,
    apply: (p, value) => {
      p.sectionTitle = value;
    },
  }),
  defineTextFieldSpec({
    path: "text",
    items: (payload: ReadLibraryPassagePayload) => [payload],
    scope: () => organizationId,
    read: (p) => p.text,
    apply: (p, value) => {
      p.text = value;
    },
  }),
  defineTextFieldSpec({
    path: "authors[]",
    items: (payload: ReadLibraryPassagePayload) =>
      payload.authors.map((_, index) => ({ payload, index })),
    scope: () => organizationId,
    read: ({ payload, index }) => payload.authors[index] ?? null,
    apply: ({ payload, index }, value) => {
      payload.authors[index] = value;
    },
  }),
  defineTextFieldSpec({
    path: "notes[].text",
    items: (payload: ReadLibraryPassagePayload) => payload.notes,
    scope: () => organizationId,
    read: (note) => note.text,
    apply: (note, value) => {
      note.text = value;
    },
  }),
];

const backlinkToHit = (
  item: LibraryBacklinkItem,
): SearchLibraryPayload["hits"][number] => ({
  workId: item.workId,
  workTitle: item.workTitle,
  workKind: item.workKind,
  authors: item.authors,
  editionId: item.editionId,
  editionLabel: item.editionLabel,
  publicationYear: item.publicationYear,
  editorialCutoffDate: item.editorialCutoffDate,
  sectionId: item.sectionId,
  sectionSlug: item.sectionSlug,
  sectionTitle: item.sectionTitle,
  matchKind: item.matchKind,
  snippet: item.rawText,
  matchedAnchor: item.matchedAnchor,
  occurrenceCount: item.occurrenceCount,
});

const searchLibraryFullText = async ({
  context,
  limit,
  query,
  workIdFilter,
}: {
  context: AuthorizedMcpRequestContext;
  limit: number;
  query: string;
  workIdFilter: SafeId<"libraryWork"> | null;
}) => {
  const organizationId = context.organizationId;
  const tsQuery = sql`websearch_to_tsquery('simple', ${query})`;
  const rank = sql<number>`ts_rank_cd(${librarySections.searchVector}, ${tsQuery})`;
  const snippet = sql<string>`ts_headline('simple', ${librarySections.plainText}, ${tsQuery}, 'MaxWords=40, MinWords=15, MaxFragments=1')`;
  const conditions = [
    eq(librarySections.organizationId, organizationId),
    sql`${librarySections.searchVector} @@ ${tsQuery}`,
  ];
  if (workIdFilter !== null) {
    conditions.push(eq(libraryWorks.id, workIdFilter));
  }

  return await context.safeDb(async (tx) =>
    tx
      .select({
        workId: libraryWorks.id,
        workTitle: libraryWorks.title,
        workKind: libraryWorks.workKind,
        authors: libraryWorks.authors,
        editionId: libraryEditions.id,
        editionLabel: libraryEditions.editionLabel,
        publicationYear: libraryEditions.publicationYear,
        editorialCutoffDate: libraryEditions.editorialCutoffDate,
        sectionId: librarySections.id,
        sectionSlug: librarySections.slug,
        sectionTitle: librarySections.title,
        snippet,
        rank,
      })
      .from(librarySections)
      .innerJoin(
        libraryEditions,
        and(
          eq(libraryEditions.id, librarySections.editionId),
          eq(libraryEditions.activeRevisionId, librarySections.revisionId),
          eq(libraryEditions.organizationId, organizationId),
        ),
      )
      .innerJoin(
        libraryWorks,
        and(
          eq(libraryWorks.id, libraryEditions.workId),
          eq(libraryWorks.organizationId, organizationId),
        ),
      )
      .where(and(...conditions))
      .orderBy(desc(rank), asc(librarySections.sectionIndex))
      .limit(limit),
  );
};

const searchLibraryCatalog = async ({
  context,
  limit,
  workIdFilter,
}: {
  context: AuthorizedMcpRequestContext;
  limit: number;
  workIdFilter: SafeId<"libraryWork"> | null;
}) => {
  const organizationId = context.organizationId;
  return await context.safeDb(async (tx) =>
    tx
      .select({
        workId: libraryWorks.id,
        workTitle: libraryWorks.title,
        workKind: libraryWorks.workKind,
        authors: libraryWorks.authors,
        editionId: libraryEditions.id,
        editionLabel: libraryEditions.editionLabel,
        publicationYear: libraryEditions.publicationYear,
        editorialCutoffDate: libraryEditions.editorialCutoffDate,
        sectionId: librarySections.id,
        sectionSlug: librarySections.slug,
        sectionTitle: librarySections.title,
      })
      .from(librarySections)
      .innerJoin(
        libraryEditions,
        and(
          eq(libraryEditions.id, librarySections.editionId),
          eq(libraryEditions.activeRevisionId, librarySections.revisionId),
          eq(libraryEditions.organizationId, organizationId),
        ),
      )
      .innerJoin(
        libraryWorks,
        and(
          eq(libraryWorks.id, libraryEditions.workId),
          eq(libraryWorks.organizationId, organizationId),
        ),
      )
      .where(
        and(
          eq(librarySections.organizationId, organizationId),
          eq(librarySections.sectionIndex, 0),
          ...(workIdFilter === null ? [] : [eq(libraryWorks.id, workIdFilter)]),
        ),
      )
      .orderBy(desc(libraryEditions.publicationYear), asc(libraryWorks.title))
      .limit(limit),
  );
};

const handleSearchLibrary: TypedMcpToolHandler<SearchLibraryPayload> = async ({
  args,
  context,
}) => {
  if (!hasEffectiveAuthority(context, { workspace: ["read"] })) {
    return errorResult("Forbidden");
  }
  const parsed = v.safeParse(searchLibraryArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const { decision_id, max_hits, provision, query, work_id } = parsed.output;
  const effectiveLimit = max_hits ?? SEARCH_LIBRARY_DEFAULT_LIMIT;
  const organizationId = context.organizationId;
  let hits: SearchLibraryPayload["hits"];

  if (provision !== undefined) {
    const backlinks = await findLibraryBacklinksForProvision({
      safeDb: context.safeDb,
      organizationId,
      jurisdiction: provision.jurisdiction,
      eli: provision.eli,
      anchor: provision.anchor,
      limit: effectiveLimit,
    });
    if (Result.isError(backlinks)) {
      return internalFailureResult(
        backlinks.error,
        "mcp.search_library.provision_backlinks_error",
      );
    }
    hits = backlinks.value.map(backlinkToHit);
  } else if (decision_id !== undefined) {
    const backlinks = await findLibraryBacklinksForDecision({
      safeDb: context.safeDb,
      organizationId,
      decisionId: decision_id,
      limit: effectiveLimit,
    });
    if (Result.isError(backlinks)) {
      return internalFailureResult(
        backlinks.error,
        "mcp.search_library.decision_backlinks_error",
      );
    }
    hits = backlinks.value.map(backlinkToHit);
  } else {
    const workIdFilter =
      work_id === undefined ? null : brandPersistedLibraryWorkId(work_id);

    if (query !== undefined) {
      const rows = await searchLibraryFullText({
        context,
        limit: effectiveLimit,
        query,
        workIdFilter,
      });
      if (Result.isError(rows)) {
        return internalFailureResult(
          rows.error,
          "mcp.search_library.full_text_error",
        );
      }
      hits = rows.value.map((row) => ({
        workId: row.workId,
        workTitle: row.workTitle,
        workKind: row.workKind,
        authors: row.authors,
        editionId: row.editionId,
        editionLabel: row.editionLabel,
        publicationYear: row.publicationYear,
        editorialCutoffDate: row.editorialCutoffDate,
        sectionId: row.sectionId,
        sectionSlug: row.sectionSlug,
        sectionTitle: row.sectionTitle,
        matchKind: "full_text",
        snippet: row.snippet,
        matchedAnchor: null,
        occurrenceCount: 1,
      }));
    } else {
      const catalogRows = await searchLibraryCatalog({
        context,
        limit: effectiveLimit,
        workIdFilter,
      });
      if (Result.isError(catalogRows)) {
        return internalFailureResult(
          catalogRows.error,
          "mcp.search_library.catalog_error",
        );
      }
      hits = catalogRows.value.map((row) => ({
        ...row,
        matchKind: "catalog",
        snippet: null,
        matchedAnchor: null,
        occurrenceCount: 1,
      }));
    }
  }

  const payload = projectionPayload(SEARCH_LIBRARY_PROJECTION, {
    hits,
    totalReturned: hits.length,
  });

  return structuredEgressPlan({
    payload,
    textFields: runTextFieldSpecs(
      searchLibraryTextFieldSpecs(organizationId),
      payload,
    ),
  });
};

const handleReadLibraryPassage: TypedMcpToolHandler<
  ReadLibraryPassagePayload
> = async ({ args, context }) => {
  if (!hasEffectiveAuthority(context, { workspace: ["read"] })) {
    return errorResult("Forbidden");
  }
  const parsed = v.safeParse(readLibraryPassageArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const { edition_id, include_notes, max_chars, section_id } = parsed.output;
  const organizationId = context.organizationId;
  const editionId = brandPersistedLibraryEditionId(edition_id);
  const sectionId = brandPersistedLibrarySectionId(section_id);
  const maxChars = max_chars ?? READ_PASSAGE_DEFAULT_MAX_CHARS;
  const shouldIncludeNotes = include_notes ?? true;

  const loaded = await context.safeDb(async (tx) => {
    const [row] = await tx
      .select({
        workId: libraryWorks.id,
        workTitle: libraryWorks.title,
        workKind: libraryWorks.workKind,
        authors: libraryWorks.authors,
        editionId: libraryEditions.id,
        editionLabel: libraryEditions.editionLabel,
        publicationYear: libraryEditions.publicationYear,
        editorialCutoffDate: libraryEditions.editorialCutoffDate,
        sectionId: librarySections.id,
        revisionId: librarySections.revisionId,
        sectionIndex: librarySections.sectionIndex,
        sectionSlug: librarySections.slug,
        sectionTitle: librarySections.title,
        plainText: librarySections.plainText,
        notes: librarySections.notes,
      })
      .from(librarySections)
      .innerJoin(
        libraryEditions,
        and(
          eq(libraryEditions.id, librarySections.editionId),
          eq(libraryEditions.organizationId, organizationId),
        ),
      )
      .innerJoin(
        libraryWorks,
        and(
          eq(libraryWorks.id, libraryEditions.workId),
          eq(libraryWorks.organizationId, organizationId),
        ),
      )
      .where(
        and(
          eq(librarySections.organizationId, organizationId),
          eq(librarySections.editionId, editionId),
          eq(librarySections.id, sectionId),
        ),
      )
      .limit(1);

    if (row === undefined) {
      return null;
    }

    const [prev] = await tx
      .select({ id: librarySections.id })
      .from(librarySections)
      .where(
        and(
          eq(librarySections.organizationId, organizationId),
          eq(librarySections.revisionId, row.revisionId),
          lt(librarySections.sectionIndex, row.sectionIndex),
        ),
      )
      .orderBy(desc(librarySections.sectionIndex))
      .limit(1);

    const [next] = await tx
      .select({ id: librarySections.id })
      .from(librarySections)
      .where(
        and(
          eq(librarySections.organizationId, organizationId),
          eq(librarySections.revisionId, row.revisionId),
          gt(librarySections.sectionIndex, row.sectionIndex),
        ),
      )
      .orderBy(asc(librarySections.sectionIndex))
      .limit(1);

    return {
      row,
      prevSectionId: prev?.id ?? null,
      nextSectionId: next?.id ?? null,
    };
  });

  if (Result.isError(loaded)) {
    return internalFailureResult(
      loaded.error,
      "mcp.read_library_passage.read_error",
    );
  }
  if (loaded.value === null) {
    return notFoundResult("Library section not found");
  }

  const { nextSectionId, prevSectionId, row } = loaded.value;
  const truncated = row.plainText.length > maxChars;
  const text = truncated ? row.plainText.slice(0, maxChars) : row.plainText;

  const notes = shouldIncludeNotes
    ? row.notes.map((note) => ({
        noteId: note.noteId,
        kind: note.kind,
        label: note.label,
        text: note.blocks
          .flatMap((block) => readerAnchorPiecesOf(block).map((p) => p.text))
          .join("\n"),
      }))
    : [];

  const payload = projectionPayload(READ_LIBRARY_PASSAGE_PROJECTION, {
    workId: row.workId,
    workTitle: row.workTitle,
    workKind: row.workKind,
    authors: row.authors,
    editionId: row.editionId,
    editionLabel: row.editionLabel,
    publicationYear: row.publicationYear,
    editorialCutoffDate: row.editorialCutoffDate,
    sectionId: row.sectionId,
    sectionSlug: row.sectionSlug,
    sectionTitle: row.sectionTitle,
    prevSectionId,
    nextSectionId,
    text,
    truncated,
    notes,
  });

  return structuredEgressPlan({
    payload,
    textFields: runTextFieldSpecs(
      readLibraryPassageTextFieldSpecs(organizationId),
      payload,
    ),
  });
};

export const LIBRARY_TOOL_DEFINITIONS = [
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "Search internal library",
      destructiveHint: false,
      openWorldHint: false,
      readOnlyHint: true,
    },
    description:
      "Search the organization's internal library of commentaries, monographs, " +
      "and reference books by free-text query, or find library sections that " +
      "cover or cite a statutory provision (exact, descendant, or ancestor " +
      "anchor) or a public court decision. Call alongside read_statute or " +
      "read_case_law_decision to surface internal commentary on the same " +
      "provision or judgment. Call with no filters to browse available works. " +
      "Pair with read_library_passage to read full section text.",
    inputSchema: searchLibraryArgsSchema,
    access: "read",
    permissions: { type: "all", permissions: { workspace: ["read"] } },
    readClass: "tenant",
    anonymized: {
      exposure: "anonymize",
      textFields: deriveTextFieldPaths(searchLibraryTextFieldSpecs("")),
    },
    name: "search_library",
    scope: "stella:read",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "Read library passage",
      destructiveHint: false,
      openWorldHint: false,
      readOnlyHint: true,
    },
    description:
      "Read the bounded text and attached footnotes/endnotes of one section " +
      "shard from the organization's internal library, using edition_id and " +
      "section_id returned by search_library. Returns prevSectionId and " +
      "nextSectionId for reading adjacent chapters.",
    inputSchema: readLibraryPassageArgsSchema,
    access: "read",
    permissions: { type: "all", permissions: { workspace: ["read"] } },
    readClass: "tenant",
    anonymized: {
      exposure: "anonymize",
      textFields: deriveTextFieldPaths(readLibraryPassageTextFieldSpecs("")),
    },
    name: "read_library_passage",
    scope: "stella:read",
  }),
] as const satisfies readonly McpToolDefinition[];

type LibraryToolName = (typeof LIBRARY_TOOL_DEFINITIONS)[number]["name"];

export const LIBRARY_TOOL_HANDLERS = {
  search_library: handleSearchLibrary,
  read_library_passage: handleReadLibraryPassage,
} satisfies Record<LibraryToolName, McpToolHandler>;

export const LIBRARY_TOOL_SET = defineMcpToolSet(
  LIBRARY_TOOL_DEFINITIONS,
  LIBRARY_TOOL_HANDLERS,
  {
    search_library: defineChatProjectionMcpToolOutput(
      SEARCH_LIBRARY_PROJECTION,
    ),
    read_library_passage: defineChatProjectionMcpToolOutput(
      READ_LIBRARY_PASSAGE_PROJECTION,
    ),
  },
);
