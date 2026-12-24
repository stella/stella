import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import * as v from "valibot";

import { PUBLIC_CASE_LAW_COUNTRIES } from "@stll/api-contract/case-law-launch-readiness";
import { PUBLIC_LEGISLATION_COUNTRIES } from "@stll/api-contract/legislation-publication";
import { GLOBAL_SEARCH_RESULT_LIMIT } from "@stll/api-contract/search";
import { sha256Base64Url } from "@stll/sha256/bun";

import { encodeCitationCursor } from "@/api/handlers/entities/citations/list";
import { encodeVersionCursor } from "@/api/handlers/entities/version-cursor";
import { COURT_PROCEEDING_TOOL } from "@/api/lib/business-registries/court-proceedings";
import { createTimestampIdCursorCodec } from "@/api/lib/db-pagination";
import { pageFileDeliveryText } from "@/api/lib/file-delivery/text";
import { CORPUS_INDEX_RANKING_MODES } from "@/api/lib/legal-search/corpus-ranking-policy";
import {
  CORPUS_CURSOR_GROUP_TOKEN_CHARS,
  CORPUS_READ_TARGET_IDENTITY_LENGTH,
  type CorpusSearchCursor,
  decodeCorpusSearchCursor,
  encodeCorpusSearchCursor,
} from "@/api/lib/legal-search/corpus-search-cursor";
import { SEARCH_SORTS } from "@/api/lib/legal-search/corpus-search-order";
import { CORPUS_INDEX_GENERATION_MAX_LENGTH } from "@/api/lib/legal-search/index-naming";
import { encodeLibraryWorkPlace } from "@/api/lib/library/library-work-page";
import { LIMITS } from "@/api/lib/limits";
import { encodePaginationCursor } from "@/api/lib/pagination";
import {
  brandPersistedAiMemoryId,
  brandPersistedEntityVersionId,
  brandPersistedLibrarySectionId,
  brandValidatedLibraryWorkCursorId,
} from "@/api/lib/safe-id-boundaries";
import { encodeCursor } from "@/api/lib/search/cursor";
import { encodeGlobalSearchCursor } from "@/api/lib/search/pagination";
import { isRecord } from "@/api/lib/type-guards";
import {
  isBoundTextCursor,
  windowBoundText,
} from "@/api/mcp/bound-text-window";
import { encodeCourtCursor } from "@/api/mcp/case-law-court-catalog-tool";
import { LAW_COMPAT_TOOL_SET } from "@/api/mcp/compat-law-tools";
import { encodeCompatSearchCursor } from "@/api/mcp/compat-shared";
import {
  encodeReaderCursor,
  readerVersion,
} from "@/api/mcp/decision-reader.logic";
import { READ_FILE_DELIVERY_TEXT_TOOL_DEFINITION } from "@/api/mcp/file-delivery-text-tool";
import capabilityCatalog from "@/api/mcp/generated/capability-catalog";
import { cursorInput } from "@/api/mcp/input-schemas";
import { librarySectionCursor } from "@/api/mcp/library-tools";
import { encodeSearchMemoryCursor } from "@/api/mcp/memory-tools";
import {
  ALL_MCP_TOOL_DEFINITIONS,
  getStaticMcpToolOutputContract,
} from "@/api/mcp/static-tool-definitions";

const UUID = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const TIMESTAMP = "9999-12-31T23:59:59.999999Z";
const DATE = "9999-12-31";
// The longest finite Number spelling used by the corpus codec's score bound.
const SCORE = -0.0000012345678901234567;
const longestString = <T extends string>(values: readonly T[]): T => {
  const longest = values
    .toSorted((left, right) => right.length - left.length)
    .at(0);
  if (longest === undefined) {
    return panic("A cursor vocabulary must not be empty");
  }
  return longest;
};
const groups = Array.from(
  { length: LIMITS.corpusIndexSearchMaxExcludedGroups },
  (_, index) => String(index).padStart(CORPUS_CURSOR_GROUP_TOKEN_CHARS, "0"),
);

const corpusPosition = {
  dictionary: { type: "dictionary", contentHash: "a".repeat(64) },
  excludedGroups: groups,
  id: UUID,
  score: SCORE,
  sort: longestString(SEARCH_SORTS),
  target: "b".repeat(CORPUS_READ_TARGET_IDENTITY_LENGTH),
  windowStart: 9_999_999_999,
  rankingMode: longestString(CORPUS_INDEX_RANKING_MODES),
} as const satisfies CorpusSearchCursor;

const decisionCursor = encodeCorpusSearchCursor(corpusPosition);
const statutePosition = {
  ...corpusPosition,
  phase: {
    type: "relaxed",
    fingerprint: "c".repeat(64),
    generation: "a".repeat(CORPUS_INDEX_GENERATION_MAX_LENGTH),
    strictWorkTokens: groups,
  },
} as const satisfies CorpusSearchCursor;
const statuteCursor = encodeCorpusSearchCursor(statutePosition);
const corpus = {
  decisions: Object.fromEntries(
    PUBLIC_CASE_LAW_COUNTRIES.map((country) => [country, decisionCursor]),
  ),
  statutes: Object.fromEntries(
    PUBLIC_LEGISLATION_COUNTRIES.map((country) => [country, statuteCursor]),
  ),
};
const timestampCursor = createTimestampIdCursorCodec({
  column: sql`created_at`,
  brandId: (id) => id,
}).encode(TIMESTAMP, UUID);
const idCursor = encodePaginationCursor([UUID]);
const offsetCursor = encodePaginationCursor([Number.MAX_SAFE_INTEGER]);

const readerCursor = encodeReaderCursor({
  decisionId: UUID,
  version: readerVersion({ primary: [], editions: [] }),
  phase: "provisions",
  offset: Number.MAX_SAFE_INTEGER,
  blockOffset: Number.MAX_SAFE_INTEGER,
  referenceCursor: encodePaginationCursor([
    "9223372036854775807",
    2_147_483_647,
    "a".repeat(LIMITS.decisionReaderProvisionAnchorMaxChars),
  ]),
  batchDigest: readerVersion({ primary: [], editions: [] }),
});

// These use the same encoders as the handlers: tuple shapes come from the
// owning cursorForItem call, while nested envelopes pass through their codec.
// A registry addition has no fixture by default and fails the census below.
const provisionCursorWindow = windowBoundText({
  limit: 1,
  subject: JSON.stringify([
    "https://www.e-sbirka.cz/eli/cz/sb/2012/89",
    "par_1729",
    UUID,
  ]),
  text: "ab",
});
const provisionTextCursor =
  provisionCursorWindow.type === "window"
    ? (provisionCursorWindow.nextTextCursor ??
      panic("Missing provision cursor"))
    : panic("Invalid provision fixture");

const deliveryTextPage = pageFileDeliveryText("x".repeat(20_001), 0);
const deliveryTextCursor =
  deliveryTextPage.status === "available" &&
  deliveryTextPage.nextCursor !== null
    ? deliveryTextPage.nextCursor
    : panic("Fixture must issue a file delivery text cursor");

const cursorFixtures: Readonly<Record<string, string | number>> = {
  "advanced.fill_template.download.text.nextCursor": deliveryTextCursor,
  "advanced.reformat_into_template_download.download.text.nextCursor":
    deliveryTextCursor,
  "advanced.read_file_delivery_text.text.nextCursor": deliveryTextCursor,
  "advanced.read_statute_provisions.items[].nextTextCursor":
    provisionTextCursor,
  "advanced.read_provision_history.items[].nextTextCursor": provisionTextCursor,
  "advanced.search.nextCursor": encodeCompatSearchCursor({
    corpus,
    matter: encodeCursor(SCORE, UUID),
  }),
  "law.search.nextCursor": encodeCompatSearchCursor({ corpus, matter: null }),
  "advanced.fetch.nextCursor": offsetCursor,
  "law.fetch.nextCursor": offsetCursor,
  "advanced.list_matters.nextCursor": idCursor,
  "advanced.search_across_matters.nextCursor": encodeGlobalSearchCursor({
    tier: 2,
    score: SCORE,
    id: `case-law:${UUID}`,
    seen: GLOBAL_SEARCH_RESULT_LIMIT - 1,
  }),
  "advanced.search_case_law.nextCursor": encodePaginationCursor(
    Array.from(
      { length: LIMITS.caseLawSearchQueriesMax },
      () => decisionCursor,
    ),
  ),
  "advanced.read_content_across_matters.nextCursor": offsetCursor,
  "advanced.read_case_law_citations.nextCursor": idCursor,
  // The longest stored court name, every character escaped by JSON.
  "advanced.list_case_law_courts.nextCursor": encodeCourtCursor(
    "\u0001".repeat(512),
  ),
  "advanced.read_case_law_decision_blocks.content.nextCursor": readerCursor,
  "advanced.search_legislation.nextCursor": statuteCursor,
  "advanced.read_statute.nextCursor": offsetCursor,
  "advanced.search_guidance.nextCursor": offsetCursor,
  "advanced.read_guidance.nextCursor": offsetCursor,
  "advanced.read_provision_history.nextCursor": encodePaginationCursor([
    DATE,
    UUID,
  ]),
  "advanced.list_templates.nextCursor": idCursor,
  "advanced.list_documents.nextCursor": timestampCursor,
  "advanced.read_document.nextVersionsCursor": encodeVersionCursor({
    versionNumber: 2_147_483_647,
    id: brandPersistedEntityVersionId(UUID),
  }),
  "advanced.read_document.nextCitationsCursor": encodeCitationCursor({
    entityVersionId: UUID,
    // The longest text PostgreSQL gives a timestamp of the column.
    extractedAtToken: "9999-12-31 23:59:59.999999+15:59:59",
    ordinal: 2_147_483_647,
  }),
  "advanced.list_properties.nextCursor": timestampCursor,
  "advanced.list_contacts.nextCursor": encodePaginationCursor([UUID]),
  "advanced.list_tasks.nextCursor": encodePaginationCursor([DATE, UUID]),
  "advanced.list_clauses.nextCursor": timestampCursor,
  "advanced.list_playbooks.nextCursor": idCursor,
  "advanced.list_reader_annotations.nextCursor": timestampCursor,
  "advanced.list_time_entries.nextCursor": encodePaginationCursor([DATE, UUID]),
  "advanced.list_invoices.nextCursor": timestampCursor,
  "advanced.list_audit_log.nextCursor": timestampCursor,
  "advanced.list_capabilities.nextCursor": encodePaginationCursor([
    longestString(capabilityCatalog.map((entry) => entry.id)),
  ]),
  "advanced.search_memory.nextCursor": encodeSearchMemoryCursor({
    createdAtCursor: TIMESTAMP,
    id: brandPersistedAiMemoryId(UUID),
    pinned: false,
  }),
  "advanced.search_library.nextCursor": encodeLibraryWorkPlace({
    sort: "updated",
    after: {
      timestamp: {
        type: "pgTimestampCursor",
        value: TIMESTAMP,
        precision: "microseconds",
      },
      id: brandValidatedLibraryWorkCursorId(UUID),
    },
  }),
  "advanced.read_library_section.nextCursor": librarySectionCursor.of(
    offsetCursor,
    brandPersistedLibrarySectionId(UUID),
  ),
  "advanced.lookup_court_proceeding.proceeding.docket.nextCursor":
    encodePaginationCursor([sha256Base64Url(""), Number.MAX_SAFE_INTEGER]),
};

const outputCursorPaths = (schema: unknown, prefix = ""): string[] => {
  if (!isRecord(schema)) {
    return [];
  }
  const paths: string[] = [];
  if (isRecord(schema["properties"])) {
    for (const [name, child] of Object.entries(schema["properties"])) {
      const path = prefix === "" ? name : `${prefix}.${name}`;
      if (/cursor$/iu.test(name)) {
        paths.push(path);
      }
      paths.push(...outputCursorPaths(child, path));
    }
  }
  if (schema["items"] !== undefined) {
    paths.push(...outputCursorPaths(schema["items"], `${prefix}[]`));
  }
  for (const composition of [
    schema["anyOf"],
    schema["oneOf"],
    schema["allOf"],
  ]) {
    if (Array.isArray(composition)) {
      for (const branch of composition) {
        paths.push(...outputCursorPaths(branch, prefix));
      }
    }
  }
  return [...new Set(paths)];
};

type CursorAcceptanceOptions = {
  schema: v.GenericSchema;
  /** Where the next call takes the cursor, as a dot path into its input. */
  property: string;
  cursor: string | number;
};

/** Complete inputs around the cursors a tool takes below its top level. */
const NESTED_CURSOR_INPUTS: Readonly<
  Record<string, (cursor: string | number) => unknown>
> = {
  "items.0.text_cursor": (cursor) => ({
    items: [
      {
        eli: "https://www.e-sbirka.cz/eli/cz/sb/2012/89",
        anchor: "par_1729",
        text_cursor: cursor,
      },
    ],
  }),
  "source.cursor": (cursor) => ({
    source: { type: "cz-isir", file_number: "KSPH 38 INS 1234/2024", cursor },
  }),
};

const valueAt = (value: unknown, path: string): unknown => {
  let found = value;
  for (const key of path.split(".")) {
    if (Array.isArray(found)) {
      found = found.at(Number(key));
    } else {
      found = isRecord(found) ? found[key] : undefined;
    }
  }
  return found;
};

const acceptsCursor = ({
  schema,
  property,
  cursor,
}: CursorAcceptanceOptions): boolean => {
  const nestedInput = NESTED_CURSOR_INPUTS[property];
  const result = v.safeParse(
    schema,
    nestedInput?.(cursor) ?? { [property]: cursor },
  );
  // A nested input is complete, so whatever is wrong with it counts. A lone
  // cursor leaves out what else its tool requires.
  const isRejected =
    nestedInput === undefined
      ? result.issues?.some(
          (issue) => v.getDotPath(issue)?.split(".").at(0) === property,
        )
      : !result.success;
  return !isRejected && valueAt(result.output, property) === cursor;
};

describe("every registered pagination envelope fits its own next-call input", () => {
  test("all emitted cursor fields have a real encoder fixture", () => {
    const exercised = new Set<string>();
    const failures: string[] = [];
    for (const definition of ALL_MCP_TOOL_DEFINITIONS) {
      const mode = LAW_COMPAT_TOOL_SET.definitions.some(
        (lawDefinition) => lawDefinition === definition,
      )
        ? "law"
        : "advanced";
      const output = getStaticMcpToolOutputContract(definition.name, mode);
      if (output === undefined) {
        failures.push(`${mode}.${definition.name}: missing output contract`);
        continue;
      }
      for (const path of outputCursorPaths(output.outputSchema)) {
        const site = `${mode}.${definition.name}.${path}`;
        exercised.add(site);
        const cursor = cursorFixtures[site];
        if (cursor === undefined) {
          failures.push(`${site}: missing real producer fixture`);
          continue;
        }
        const isDeliveryText = path.endsWith("text.nextCursor");
        const nextDefinition = isDeliveryText
          ? READ_FILE_DELIVERY_TEXT_TOOL_DEFINITION
          : definition;
        let property = "cursor";
        if (isDeliveryText) {
          property = "text_cursor";
        } else if (path.endsWith("nextTextCursor")) {
          property =
            definition.name === "read_statute_provisions"
              ? "items.0.text_cursor"
              : "text_cursor";
        } else if (path === "nextVersionsCursor") {
          property = "versions_cursor";
        } else if (path === "nextCitationsCursor") {
          property = "citations_cursor";
        } else if (definition.name === COURT_PROCEEDING_TOOL) {
          property = "source.cursor";
        }
        if (
          !("inputSchemaSource" in nextDefinition) ||
          !acceptsCursor({
            schema: nextDefinition.inputSchemaSource,
            property,
            cursor,
          })
        ) {
          failures.push(
            `${site}: its ${typeof cursor} cursor is rejected by ${property}`,
          );
        }
      }
    }
    expect(failures).toEqual([]);
    expect([...exercised].toSorted()).toEqual(
      Object.keys(cursorFixtures).toSorted(),
    );
  });

  test("the longest optional corpus segments survive the real encoder", () => {
    expect(decodeCorpusSearchCursor(decisionCursor)).toEqual(corpusPosition);
    expect(decodeCorpusSearchCursor(statuteCursor)).toEqual(statutePosition);
  });

  test("an undersized nested text cursor fails the same acceptance guard", () => {
    for (const maxLength of [1, provisionTextCursor.length]) {
      expect(
        acceptsCursor({
          schema: v.object({
            items: v.array(
              v.object({
                text_cursor: cursorInput({
                  description: "Provision fixture cursor",
                  issuedBy: isBoundTextCursor,
                  maxLength,
                }),
              }),
            ),
          }),
          property: "items.0.text_cursor",
          cursor: provisionTextCursor,
        }),
      ).toBe(maxLength === provisionTextCursor.length);
    }
  });

  test("a nested input no source recognises is rejected", () => {
    const sourceOf = (type: string) =>
      v.object({
        source: v.variant("type", [
          v.object({
            type: v.literal(type),
            cursor: cursorInput({ description: "Fixture cursor" }),
          }),
        ]),
      });
    for (const type of ["cz-isir", "renamed"]) {
      expect(
        acceptsCursor({
          schema: sourceOf(type),
          property: "source.cursor",
          cursor: idCursor,
        }),
      ).toBe(type === "cz-isir");
    }
  });

  test("an undersized fixture input fails the same acceptance guard", () => {
    const cursor = encodeCompatSearchCursor({
      corpus,
      matter: encodeCursor(SCORE, UUID),
    });
    expect(cursor.length).toBeGreaterThan(512);
    expect(
      acceptsCursor({
        schema: v.object({
          cursor: cursorInput({
            description: "Fixture cursor",
            maxLength: 512,
          }),
        }),
        property: "cursor",
        cursor,
      }),
    ).toBe(false);
    expect(
      acceptsCursor({
        schema: v.object({
          cursor: cursorInput({
            description: "Fixture cursor",
            maxLength: cursor.length,
          }),
        }),
        property: "cursor",
        cursor,
      }),
    ).toBe(true);
  });
});
