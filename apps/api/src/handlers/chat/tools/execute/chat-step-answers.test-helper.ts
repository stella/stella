import type * as v from "valibot";

import type { ChatStepCallOutcome } from "@stll/api-contract/chat-step-ledger";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import type {
  ChatProjectableToolName,
  READ_TOOL_REF_FIELD_MAP,
} from "@/api/handlers/chat/tools/registry-adapter/ref-field-map";
import type { SafeId } from "@/api/lib/branded-types";
import {
  brandPersistedEntityId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";

import type { STEP_RECORD_READERS } from "./chat-step-ledger";

/**
 * Every answer shape each step-recorded read can give, as its own output
 * contract types it, with what the answer itself names counted by hand: the
 * oracle a step's record is checked against.
 */

export const DECISION_ID = "f46d5994-ab9f-5a53-8172-80d000959426";
const OTHER_DECISION_ID = "5c3e9a17-2b4d-5f6e-9a8b-7c6d5e4f3a2b";
export const MATTER_ID = brandPersistedWorkspaceId(
  "0dc54d0c-10d7-501d-897e-e801dbd0998c",
);
export const DOCUMENT_ID = brandPersistedEntityId(
  "11111111-1111-5111-8111-111111111111",
);
const READER_URL =
  "https://app.example.test/law/cze/cases/ustavni-soud/iii-us-2429-24";
const PUBLISHER_URL = "https://publisher.example.test/decision/2429-24";
const ELI = "https://www.e-sbirka.cz/eli/cz/sb/1963/99";
const UNKNOWN_ELI = "https://www.e-sbirka.cz/eli/cz/sb/1900/1";
const STATUTE_URL = "https://app.example.test/law/cze/statutes/99-1963";

type ProjectedReadName = ChatProjectableToolName<
  typeof READ_TOOL_REF_FIELD_MAP
>;

/** The reads whose step records what they found. */
export type RecordedReadName = {
  [
    TName in keyof typeof STEP_RECORD_READERS
  ]: (typeof STEP_RECORD_READERS)[TName] extends null ? never : TName;
}[keyof typeof STEP_RECORD_READERS] &
  ProjectedReadName;

type ReadAnswerData<TName extends ProjectedReadName> = v.InferInput<
  (typeof READ_TOOL_REF_FIELD_MAP)[TName]["projection"]
>;

export type StepAnswerShape<TName extends RecordedReadName> = {
  shape: string;
  args: Record<string, unknown>;
  data: ReadAnswerData<TName>;
  inputMatterIds: Readonly<Record<string, string>>;
  /** The items the answer itself names, counted by hand. */
  names: number;
  outcome: ChatStepCallOutcome;
};

type StepAnswerShapes = {
  [TName in RecordedReadName]: readonly StepAnswerShape<TName>[];
};

const NO_INPUT_MATTERS = {};

const searchHitIdentity = (decisionId: string, caseNumber: string) => ({
  url: READER_URL,
  source_url: PUBLISHER_URL,
  caseNumber,
  caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
  citationCount: 3,
  citationAuthority: 1.38,
  country: "CZE",
  court: "Ústavní soud",
  courtAbbreviation: "ÚS",
  decisionDate: "2024-11-12T00:00:00.000Z",
  decisionId,
  resourceName: `decisions/${decisionId}`,
  decisionType: "Nález",
  decisionTypeKind: "finding" as const,
  ecli: "ECLI:CZ:US:2024:3.US.2429.24.1",
  language: "cs",
  matchedQueries: [0],
  matchingPassages: 2,
  textAvailability: "available" as const,
  match: "all_terms" as const,
  terms: { query: 0, matched: ["dovolání", "senát"], missing: [] },
});

/** A search_case_law hit whose text the source licence lets the page show. */
export const caseLawHit = (decisionId: string, caseNumber: string) => ({
  ...searchHitIdentity(decisionId, caseNumber),
  snippet: "Rozhodnutí o dovolání přísluší senátu, nikoli samosoudci.",
  keywords: null,
  headnote: {
    type: "present" as const,
    text: "O dovolání proti rozhodnutí odvolacího soudu rozhoduje senát.",
    truncated: false,
  },
});

/** A hit whose source licence withholds its text, headnote included. */
const withheldCaseLawHit = (decisionId: string, caseNumber: string) => ({
  ...searchHitIdentity(decisionId, caseNumber),
  excerpt: { type: "withheld" as const, reason: "source_licence" as const },
  keywords: null,
  headnote: null,
});

export const caseLawSearchPage = (
  results: ReturnType<typeof caseLawHit>[],
) => ({
  headnotes: "included" as const,
  facets: null,
  nextCursor: null,
  searches: [
    {
      query: "dovolání podané neoprávněnou osobou",
      queryUsed: "dovolání neoprávněnou osobou",
      warnings: [],
    },
  ],
  results,
  total: { type: "exact" as const, count: results.length },
});

const RUNNING_FIELDS = {
  status: "running",
  continuationToken: "ct_8f2a91",
  retryAfterMs: 1500,
  phase: "running",
  message: "The search is still running; call again with continuation_token.",
} as const;

export const runningCaseLawSearch = {
  ...RUNNING_FIELDS,
  partial: {
    finishedQueries: ["dovolání podané neoprávněnou osobou"],
    pendingQueries: ["zmatečnostní žaloba"],
    decisions: [
      {
        decisionId: DECISION_ID,
        caseNumber: "III.ÚS 2429/24",
        caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        decisionDate: "2024-11-12T00:00:00.000Z",
      },
    ],
  },
};

const countryUnavailable = (domain: "caseLaw" | "legislation") =>
  ({
    code: "public_country_unavailable",
    status: "unavailable",
    domain,
    country: "AUT",
    reason: "pending_public",
    message: "Austrian law is not yet served here.",
    hint: "Search a country whose law is served, such as CZE.",
  }) as const;

/** A decision as a read answers it without its details. */
const decisionWithoutDetails = {
  decisionId: DECISION_ID,
  caseNumber: "III.ÚS 2429/24",
  extractionWarnings: [],
  text: "I. Skutkové okolnosti …",
  page: 1,
  pageCount: 4,
  charCount: 48_210,
  textVersion: "tv_3c9e",
};

const statuteVersionLabel = {
  expressionKind: "consolidation",
  windowDisposition: "effective",
  windowDispositionBasis: null,
} as const;

const foundProvision = {
  wordingCheck: "dated_wording" as const,
  status: "found" as const,
  eli: ELI,
  anchor: "par_243f",
  citation: "§ 243f o. s. ř.",
  url: `${STATUTE_URL}#par_243f`,
  documentId: "statutes/cz-99-1963",
  resourceName: "statutes/cz-99-1963@2026-01-01",
  text: "Dovolání není přípustné …",
  governingText: [],
  nextTextCursor: null,
  truncated: false,
  versionValidFrom: "2026-01-01",
  versionValidTo: null,
  ...statuteVersionLabel,
};

const statute = {
  wordingCheck: "dated_wording" as const,
  url: STATUTE_URL,
  charCount: 412_000,
  country: "CZE",
  documentId: "statutes/cz-99-1963",
  documentType: "zákon",
  effectiveDate: "1964-04-01",
  eli: ELI,
  language: "cs",
  resourceName: "statutes/cz-99-1963@2026-01-01",
  status: "valid",
  text: "Občanský soudní řád …",
  title: "Občanský soudní řád",
  truncated: true,
  versionValidFrom: "2026-01-01",
  versionValidTo: null,
  ...statuteVersionLabel,
  pendingChanges: null,
};

const documentHit = (
  documentId: SafeId<"entity">,
  matterId: SafeId<"workspace">,
  name: string,
) => ({
  documentId,
  matterId,
  workspaceName: "Harbrook acquisition",
  name,
  kind: "document" as const,
  headline: null,
});

export const STEP_ANSWER_SHAPES = {
  search_case_law: [
    {
      shape: "a complete page, with a withheld hit",
      args: { queries: ["dovolání podané neoprávněnou osobou"] },
      data: {
        ...caseLawSearchPage([caseLawHit(DECISION_ID, "III.ÚS 2429/24")]),
        results: [
          caseLawHit(DECISION_ID, "III.ÚS 2429/24"),
          withheldCaseLawHit(OTHER_DECISION_ID, "21 Cdo 1830/2024"),
        ],
        total: { type: "exact", count: 2 },
      },
      inputMatterIds: NO_INPUT_MATTERS,
      names: 2,
      outcome: "ok",
    },
    {
      shape: "a complete page with no results",
      args: { queries: ["dovolání podané neoprávněnou osobou"] },
      data: caseLawSearchPage([]),
      inputMatterIds: NO_INPUT_MATTERS,
      names: 0,
      outcome: "nothingFound",
    },
    {
      shape: "an empty page its time budget cut short",
      args: { queries: ["dovolání podané neoprávněnou osobou"] },
      data: {
        ...caseLawSearchPage([]),
        nextCursor: "c2NvcmU6MC40Mg",
        paginationOutcome: { type: "truncated", reason: "time_budget" },
      },
      inputMatterIds: NO_INPUT_MATTERS,
      names: 0,
      outcome: "ok",
    },
    {
      shape: "an empty later page",
      args: {
        queries: ["dovolání podané neoprávněnou osobou"],
        cursor: "c2NvcmU6MC40Mg",
      },
      data: caseLawSearchPage([]),
      inputMatterIds: NO_INPUT_MATTERS,
      names: 0,
      outcome: "ok",
    },
    {
      shape: "a search still running, one phrasing finished",
      args: {
        queries: ["dovolání podané neoprávněnou osobou", "zmatečnostní žaloba"],
      },
      data: runningCaseLawSearch,
      inputMatterIds: NO_INPUT_MATTERS,
      names: 1,
      outcome: "running",
    },
    {
      shape: "a search still running, nothing finished yet",
      args: { queries: ["zmatečnostní žaloba"] },
      data: { ...RUNNING_FIELDS, partial: null },
      inputMatterIds: NO_INPUT_MATTERS,
      names: 0,
      outcome: "running",
    },
    {
      // The token's work may be a later page whatever this call states.
      shape: "an empty page collected by a continuation token alone",
      args: { continuation_token: RUNNING_FIELDS.continuationToken },
      data: caseLawSearchPage([]),
      inputMatterIds: NO_INPUT_MATTERS,
      names: 0,
      outcome: "ok",
    },
    {
      shape: "a country whose case law is not served",
      args: { queries: ["Revision"], country: "AUT" },
      data: countryUnavailable("caseLaw"),
      inputMatterIds: NO_INPUT_MATTERS,
      names: 0,
      outcome: "error",
    },
  ],
  read_case_law_decision: [
    {
      shape: "a read with the decision's details",
      args: { decision_ids: [DECISION_ID] },
      data: {
        items: [
          {
            status: "found",
            decisionId: DECISION_ID,
            decision: {
              ...decisionWithoutDetails,
              url: READER_URL,
              source_url: PUBLISHER_URL,
              court: "Ústavní soud",
              courtAbbreviation: "ÚS",
              country: "CZE",
              language: "cs",
              decisionDate: "2024-11-12",
              ecli: "ECLI:CZ:US:2024:3.US.2429.24.1",
              textFields: {
                headnote:
                  "O dovolání proti rozhodnutí odvolacího soudu rozhoduje senát.",
              },
            },
          },
        ],
      },
      inputMatterIds: NO_INPUT_MATTERS,
      names: 1,
      outcome: "ok",
    },
    {
      shape: "a read without the decision's details",
      args: { decision_ids: [DECISION_ID], include: [] },
      data: {
        items: [
          {
            status: "found",
            decisionId: DECISION_ID,
            decision: decisionWithoutDetails,
          },
        ],
      },
      inputMatterIds: NO_INPUT_MATTERS,
      names: 1,
      outcome: "ok",
    },
    {
      shape: "a search inside a decision that matched passages",
      args: { decision_ids: [DECISION_ID], query: "zákonný soudce" },
      data: {
        items: [
          {
            status: "found",
            decisionId: DECISION_ID,
            decision: {
              decisionId: DECISION_ID,
              caseNumber: "III.ÚS 2429/24",
              extractionWarnings: [],
              matches: {
                hitCount: 3,
                numbering: "court",
                paragraphs: [
                  {
                    position: 14,
                    label: "14",
                    headingPath: ["IV. Vlastní posouzení"],
                    text: "Právo na zákonného soudce zaručuje čl. 38 odst. 1 Listiny …",
                    hit: true,
                  },
                ],
              },
            },
          },
        ],
      },
      inputMatterIds: NO_INPUT_MATTERS,
      names: 1,
      outcome: "ok",
    },
    {
      shape: "a search inside a decision that matched no passage",
      args: { decision_ids: [DECISION_ID], query: "rozhodčí doložka" },
      data: {
        items: [
          {
            status: "found",
            decisionId: DECISION_ID,
            decision: {
              decisionId: DECISION_ID,
              caseNumber: "III.ÚS 2429/24",
              extractionWarnings: [],
              matches: { hitCount: 0, numbering: "court", paragraphs: [] },
            },
          },
        ],
      },
      inputMatterIds: NO_INPUT_MATTERS,
      names: 0,
      outcome: "nothingFound",
    },
    {
      shape: "a batch with one decision missing",
      args: { decision_ids: [DECISION_ID, OTHER_DECISION_ID], include: [] },
      data: {
        items: [
          {
            status: "found",
            decisionId: DECISION_ID,
            decision: decisionWithoutDetails,
          },
          {
            status: "not_found",
            decisionId: OTHER_DECISION_ID,
            message: "No decision the public may read has this id.",
          },
        ],
      },
      inputMatterIds: NO_INPUT_MATTERS,
      names: 1,
      outcome: "ok",
    },
    {
      shape: "a read of a decision that is not there",
      args: { decision_ids: [OTHER_DECISION_ID] },
      data: {
        items: [
          {
            status: "not_found",
            decisionId: OTHER_DECISION_ID,
            message: "No decision the public may read has this id.",
          },
        ],
      },
      inputMatterIds: NO_INPUT_MATTERS,
      names: 0,
      outcome: "nothingFound",
    },
    {
      shape: "a decision not fetched yet beside one whose read failed",
      args: { decision_ids: [DECISION_ID, OTHER_DECISION_ID] },
      data: {
        items: [
          {
            status: "pending",
            decisionId: DECISION_ID,
            message: "Read this decision again later.",
            decision: decisionWithoutDetails,
          },
          {
            status: "read_failed",
            decisionId: OTHER_DECISION_ID,
            message: "This decision could not be read.",
          },
        ],
      },
      inputMatterIds: NO_INPUT_MATTERS,
      names: 0,
      outcome: "error",
    },
    {
      shape: "a read of one decision that failed",
      args: { decision_ids: [OTHER_DECISION_ID] },
      data: {
        items: [
          {
            status: "read_failed",
            decisionId: OTHER_DECISION_ID,
            message: "This decision could not be read.",
          },
        ],
      },
      inputMatterIds: NO_INPUT_MATTERS,
      names: 0,
      outcome: "error",
    },
    {
      shape: "a found decision beside one whose read failed",
      args: { decision_ids: [DECISION_ID, OTHER_DECISION_ID], include: [] },
      data: {
        items: [
          {
            status: "found",
            decisionId: DECISION_ID,
            decision: decisionWithoutDetails,
          },
          {
            status: "read_failed",
            decisionId: OTHER_DECISION_ID,
            message: "This decision could not be read.",
          },
        ],
      },
      inputMatterIds: NO_INPUT_MATTERS,
      names: 1,
      outcome: "ok",
    },
  ],
  search_legislation: [
    {
      shape: "a complete page",
      args: { query: "dovolání" },
      data: {
        nextCursor: null,
        results: [
          {
            url: STATUTE_URL,
            country: "CZE",
            documentId: "statutes/cz-99-1963",
            documentType: "zákon",
            effectiveDate: "1964-04-01",
            wordingCheck: "dated_wording",
            versionValidFrom: "2026-01-01",
            versionValidTo: null,
            eli: ELI,
            language: "cs",
            match: { type: "strict" },
            resourceName: "statutes/cz-99-1963@2026-01-01",
            score: 12.4,
            snippet: null,
            status: "valid",
            title: "Občanský soudní řád",
          },
        ],
        total: { type: "exact", count: 1 },
      },
      inputMatterIds: NO_INPUT_MATTERS,
      names: 1,
      outcome: "ok",
    },
    {
      shape: "a complete page with no results",
      args: { query: "dovolání" },
      data: {
        nextCursor: null,
        results: [],
        total: { type: "exact", count: 0 },
      },
      inputMatterIds: NO_INPUT_MATTERS,
      names: 0,
      outcome: "nothingFound",
    },
    {
      shape: "a search still running",
      args: { query: "dovolání" },
      data: { ...RUNNING_FIELDS, partial: null },
      inputMatterIds: NO_INPUT_MATTERS,
      names: 0,
      outcome: "running",
    },
    {
      shape: "a country whose legislation is not served",
      args: { query: "Revision", country: "AUT" },
      data: countryUnavailable("legislation"),
      inputMatterIds: NO_INPUT_MATTERS,
      names: 0,
      outcome: "error",
    },
  ],
  read_statute: [
    {
      shape: "an act named without anything of it read",
      args: { eli: ELI },
      data: { nextCursor: null, statute: { ...statute, text: null } },
      inputMatterIds: NO_INPUT_MATTERS,
      names: 0,
      outcome: "error",
    },
    {
      shape: "a read of the act",
      args: { eli: ELI },
      data: { nextCursor: null, statute },
      inputMatterIds: NO_INPUT_MATTERS,
      names: 1,
      outcome: "ok",
    },
    {
      shape: "a search inside the act that no provision holds",
      args: { eli: ELI, query: "rozhodčí doložka" },
      data: {
        nextCursor: null,
        statute: {
          ...statute,
          text: null,
          matches: { hitCount: 0, provisions: [] },
        },
      },
      inputMatterIds: NO_INPUT_MATTERS,
      names: 0,
      outcome: "nothingFound",
    },
  ],
  read_statute_provisions: [
    {
      shape: "a found provision beside a missing and a refused one",
      args: {
        items: [
          { eli: ELI, anchor: "par_243f" },
          { eli: ELI, anchor: "par_9999" },
          // An empty ELI: the entry parser refuses it.
          { eli: "", anchor: "par_1" },
        ],
      },
      data: {
        items: [
          foundProvision,
          {
            status: "provision_not_found",
            basis: {
              read: "provision",
              scope: ELI,
              asOf: null,
              completeness: "complete",
            },
            eli: ELI,
            anchor: "par_9999",
            message: "The act has no provision with this anchor.",
          },
          {
            status: "invalid",
            basis: {
              read: "request",
              scope: "items",
              asOf: null,
              completeness: "unchecked",
            },
            index: 2,
            issues: [
              {
                message: "Expected an ELI",
                path: "eli",
                reason: "unrecognized",
              },
            ],
            message: "The entry could not be read.",
          },
        ],
      },
      inputMatterIds: NO_INPUT_MATTERS,
      names: 1,
      outcome: "ok",
    },
    {
      shape: "no provision there",
      args: { items: [{ eli: ELI, anchor: "par_9999" }] },
      data: {
        items: [
          {
            status: "provision_not_found",
            basis: {
              read: "provision",
              scope: ELI,
              asOf: null,
              completeness: "complete",
            },
            eli: ELI,
            anchor: "par_9999",
            message: "The act has no provision with this anchor.",
          },
        ],
      },
      inputMatterIds: NO_INPUT_MATTERS,
      names: 0,
      outcome: "nothingFound",
    },
    {
      shape:
        "a provision whose wording does not travel, beside a date no version covers",
      args: {
        items: [
          { eli: ELI, anchor: "par_243f" },
          { eli: ELI, anchor: "par_243f", as_of: "1960-01-01" },
          { eli: UNKNOWN_ELI, anchor: "par_1" },
          { eli: ELI, anchor: "par_1" },
        ],
      },
      data: {
        items: [
          {
            status: "text_withheld",
            basis: {
              read: "licence",
              scope: ELI,
              asOf: null,
              completeness: "complete",
            },
            eli: ELI,
            anchor: "par_243f",
            citation: "§ 243f o. s. ř.",
            url: `${STATUTE_URL}#par_243f`,
            message: "The source does not permit this wording here.",
          },
          {
            status: "uncovered_date",
            basis: {
              read: "wordings",
              scope: ELI,
              asOf: "1960-01-01",
              completeness: "complete",
            },
            eli: ELI,
            anchor: "par_243f",
            message: "No stored wording covers 1960-01-01.",
            reason: "before_first_wording",
          },
          {
            status: "not_found",
            basis: {
              read: "wordings",
              scope: ELI,
              asOf: null,
              completeness: "complete",
            },
            eli: UNKNOWN_ELI,
            anchor: "par_1",
            message: "No legislation with this ELI is in the corpus.",
          },
          {
            status: "unavailable",
            basis: {
              read: "document",
              scope: ELI,
              asOf: null,
              completeness: "partial",
            },
            eli: ELI,
            anchor: "par_1",
            message: "The provision was not checked in this wording.",
          },
        ],
      },
      inputMatterIds: NO_INPUT_MATTERS,
      names: 1,
      outcome: "ok",
    },
    {
      shape: "a wording whose structure could not be read",
      args: { items: [{ eli: ELI, anchor: "par_1" }] },
      data: {
        items: [
          {
            status: "unavailable",
            basis: {
              read: "document",
              scope: ELI,
              asOf: null,
              completeness: "partial",
            },
            eli: ELI,
            anchor: "par_1",
            message: "The provision was not checked in this wording.",
          },
        ],
      },
      inputMatterIds: NO_INPUT_MATTERS,
      names: 0,
      outcome: "error",
    },
    ...(
      [
        "before_first_wording",
        "wording_gap",
        "after_last_wording",
        "no_stored_wording",
      ] as const
    ).map((reason) => ({
      shape: `a date with no stored wording (${reason})`,
      args: { items: [{ eli: ELI, anchor: "par_243f", as_of: "1960-01-01" }] },
      data: {
        items: [
          {
            status: "uncovered_date" as const,
            reason,
            eli: ELI,
            anchor: "par_243f",
            basis: {
              read: "wordings",
              scope: ELI,
              asOf: "1960-01-01",
              completeness: "complete",
            } as const,
            message: "No stored wording covers 1960-01-01.",
          },
        ],
      },
      inputMatterIds: NO_INPUT_MATTERS,
      names: 0,
      outcome: "error" as const,
    })),
    {
      shape: "a date whose publisher dates leave the version undecided, alone",
      args: { items: [{ eli: ELI, anchor: "par_243f", as_of: "2018-06-01" }] },
      data: {
        items: [
          {
            status: "uncovered_date",
            basis: {
              read: "wordings",
              scope: ELI,
              asOf: "2018-06-01",
              completeness: "complete",
            },
            eli: ELI,
            anchor: "par_243f",
            message:
              "No in-force reading for this date: publisher data inconsistent.",
            reason: "publisher_window_inconsistent",
          },
        ],
      },
      inputMatterIds: NO_INPUT_MATTERS,
      names: 0,
      outcome: "error",
    },
    {
      shape:
        "a found provision beside a date whose publisher dates leave the version undecided",
      args: {
        items: [
          { eli: ELI, anchor: "par_243f" },
          { eli: ELI, anchor: "par_243f", as_of: "2018-06-01" },
        ],
      },
      data: {
        items: [
          foundProvision,
          {
            status: "uncovered_date",
            basis: {
              read: "wordings",
              scope: ELI,
              asOf: "2018-06-01",
              completeness: "complete",
            },
            eli: ELI,
            anchor: "par_243f",
            message:
              "No in-force reading for this date: publisher data inconsistent.",
            reason: "publisher_window_inconsistent",
          },
        ],
      },
      inputMatterIds: NO_INPUT_MATTERS,
      names: 1,
      outcome: "ok",
    },
    {
      shape: "an entry its input refused, alone",
      args: { items: [{ eli: "", anchor: "par_1" }] },
      data: {
        items: [
          {
            status: "invalid",
            basis: {
              read: "request",
              scope: "items",
              asOf: null,
              completeness: "unchecked",
            },
            index: 0,
            issues: [
              {
                message: "Expected an ELI",
                path: "eli",
                reason: "unrecognized",
              },
            ],
            message: "The entry could not be read.",
          },
        ],
      },
      inputMatterIds: NO_INPUT_MATTERS,
      names: 0,
      outcome: "error",
    },
  ],
  search_across_matters: [
    {
      shape: "a page of hits",
      args: { query: "indemnity cap" },
      data: {
        totalCount: 1,
        nextCursor: null,
        hits: [
          documentHit(DOCUMENT_ID, MATTER_ID, "Share purchase agreement.docx"),
        ],
      },
      inputMatterIds: NO_INPUT_MATTERS,
      names: 1,
      outcome: "ok",
    },
    {
      shape: "no hits",
      args: { query: "indemnity cap" },
      data: { totalCount: 0, nextCursor: null, hits: [] },
      inputMatterIds: NO_INPUT_MATTERS,
      names: 0,
      outcome: "nothingFound",
    },
    {
      shape: "an empty page with more after it",
      args: { query: "indemnity cap" },
      data: { totalCount: 3, nextCursor: "40", hits: [] },
      inputMatterIds: NO_INPUT_MATTERS,
      names: 0,
      outcome: "ok",
    },
  ],
  read_content_across_matters: [
    {
      shape: "a document's text",
      args: { document_id: DOCUMENT_ID },
      data: {
        charCount: 18_400,
        documentId: DOCUMENT_ID,
        kind: "document",
        name: "Share purchase agreement.docx",
        text: "8.4 The Seller's aggregate liability …",
        truncated: true,
        nextCursor: "4000",
        matterId: MATTER_ID,
      },
      inputMatterIds: { document_id: MATTER_ID },
      names: 1,
      outcome: "ok",
    },
  ],
  list_documents: [
    {
      shape: "a page of documents",
      args: { matter_id: MATTER_ID },
      data: {
        documents: [
          {
            id: DOCUMENT_ID,
            name: "Share purchase agreement.docx",
            kind: "document",
            parentId: null,
          },
        ],
        nextCursor: null,
      },
      inputMatterIds: { matter_id: MATTER_ID },
      names: 1,
      outcome: "ok",
    },
    {
      shape: "an empty matter",
      args: { matter_id: MATTER_ID },
      data: { documents: [], nextCursor: null },
      inputMatterIds: { matter_id: MATTER_ID },
      names: 0,
      outcome: "nothingFound",
    },
  ],
  read_document: [
    {
      shape: "the current version",
      args: { document_id: DOCUMENT_ID },
      data: {
        documentId: DOCUMENT_ID,
        kind: "document",
        name: "Share purchase agreement.docx",
        fields: [],
        contentState: { status: "not_applicable" },
        searchIndexState: { status: "not_applicable" },
      },
      inputMatterIds: { document_id: MATTER_ID },
      names: 1,
      outcome: "ok",
    },
    {
      shape: "one earlier version",
      args: { document_id: DOCUMENT_ID, version_id: "v2" },
      data: {
        documentId: DOCUMENT_ID,
        name: "Share purchase agreement.docx",
        version: {
          id: "version-2",
          versionNumber: 2,
          stamp: null,
          label: "Signing draft",
          description: null,
          createdAt: "2026-11-30T09:12:00.000Z",
          fields: [],
        },
      },
      inputMatterIds: { document_id: MATTER_ID },
      names: 1,
      outcome: "ok",
    },
    {
      shape: "a comparison of two versions",
      args: { document_id: DOCUMENT_ID, compare_with_version_id: "v1" },
      data: {
        documentId: DOCUMENT_ID,
        name: "Share purchase agreement.docx",
        diff: {
          baseVersionId: "version-1",
          targetVersionId: "version-2",
          segments: [{ kind: "added", text: "8.5 Escrow." }],
        },
      },
      inputMatterIds: { document_id: MATTER_ID },
      names: 1,
      outcome: "ok",
    },
  ],
  list_matters: [
    {
      shape: "a page of matters",
      args: {},
      data: {
        matters: [
          {
            id: MATTER_ID,
            name: "Harbrook acquisition",
            reference: "2026/114",
            status: "open",
            lastActivityAt: "2026-12-01T08:00:00.000Z",
            createdAt: "2026-09-14T10:30:00.000Z",
          },
        ],
        nextCursor: null,
      },
      inputMatterIds: NO_INPUT_MATTERS,
      names: 1,
      outcome: "ok",
    },
    {
      shape: "no matters",
      args: {},
      data: { matters: [], nextCursor: null },
      inputMatterIds: NO_INPUT_MATTERS,
      names: 0,
      outcome: "nothingFound",
    },
  ],
} satisfies StepAnswerShapes;
