import { expect, test } from "bun:test";
import * as v from "valibot";

import * as decisionReadResponses from "@/api/handlers/case-law/decisions/read-response";
import * as decisionSearchResponses from "@/api/handlers/case-law/decisions/search-schema";
import * as decisionSummaryResponses from "@/api/handlers/case-law/decisions/summary-response";
import * as provisionResponses from "@/api/handlers/case-law/provisions/response-schema";
import * as caseLawResponses from "@/api/handlers/case-law/public-response-schemas";
import * as statuteCatalogResponses from "@/api/handlers/legislation/catalog-response";
import * as statuteReaderResponses from "@/api/handlers/legislation/reader-response";
import * as statuteSearchResponses from "@/api/handlers/legislation/search-schema";
import * as citationProjections from "@/api/lib/chat/case-law-citation-projection";
import * as caseLawProjections from "@/api/lib/chat/case-law-result-projections";
import * as verificationProjections from "@/api/lib/chat/legal-verification-projections";
import * as legislationProjections from "@/api/lib/chat/legislation-result-projections";
import * as toolProjections from "@/api/lib/chat/projections";

/**
 * Words by which an answer says that something is absent, whole or current. An
 * answer that only admits it was not read ("not_read", "unknown",
 * "not-checked") claims nothing and is not among them.
 */
const CLAIM =
  /^(?:none|none[_-].+|no[_-].+|not[_-](?:found|published|stated)|empty|complete|current|unchanged|up[_-]to[_-]date)$/u;

/** Why a reader may rely on the claim. */
type ClaimBasis =
  /** The field beside it that says what was read. */
  | { beside: string }
  /** The same field says this instead where nothing was read. */
  | { otherwise: string }
  /** Neither fits; the reason was reviewed. */
  | { reviewed: string };

/** Every claim the public legal answers can make, by the field that makes it. */
const CLAIM_BASES: Readonly<Record<string, ClaimBasis>> = {
  "LEGAL_RESOLVE_PROJECTION.reason": { beside: "basis" },
  "LEGAL_RESOLVE_PROJECTION.status": { beside: "basis" },
  "READ_CASE_LAW_DECISION_PROJECTION items[].status": { beside: "message" },
  "READ_STATUTE_PROVISIONS_PROJECTION items[].reason": { beside: "basis" },
  "READ_STATUTE_PROVISIONS_PROJECTION items[].status": { beside: "basis" },
  "VERIFY_QUOTE_PROJECTION.status": { beside: "textSource" },
  "VERIFY_QUOTE_PROJECTION.textState": { beside: "hint" },
  "abstract.reason": { otherwise: "parse_failed" },
  "appealReviews.reason": { beside: "basis" },
  "appealReviews.status": { beside: "basis" },
  "basis.completeness": { beside: "read" },
  "bodySource.extent": { beside: "provenance" },
  "capability.reason": {
    reviewed: "It names the rules stella lacks and says nothing about the law.",
  },
  "citations[].citedPart": { otherwise: "not-checked" },
  "citations[].doctrine": { otherwise: "unread" },
  "completeness.state": { beside: "storedAsOf" },
  "corpusStatusResponseSchema.health": { beside: "latestSourceSyncAt" },
  "countries[].censusVerdict": { otherwise: "unmeasured" },
  "countries[].health": { beside: "latestSourceSyncAt" },
  "countsFreshness.status": { beside: "foldedAt" },
  "coverage.type": {
    reviewed:
      "The publisher's own report for the act; an act without one answers not-tracked.",
  },
  "document.documentStatus": { otherwise: "unknown" },
  "document.versionStatus": { beside: "wordingCheck" },
  "effective.type": { beside: "text" },
  "enteringIntoForce[].status": { otherwise: "unknown" },
  "freshness.status": { beside: "ageSeconds" },
  "headnote.reason": { otherwise: "parse_failed" },
  "health.state": { beside: "lastSyncAt" },
  "items[].citedPart": { otherwise: "not-checked" },
  "items[].doctrine": { otherwise: "unread" },
  "items[].documentStatus": { otherwise: "unknown" },
  "items[].status": { otherwise: "unknown" },
  "items[].targetStatus": { otherwise: "incomplete_versions" },
  "items[].wordingChange": { otherwise: "unknown" },
  "legalAnswerBasisProjection.completeness": { beside: "read" },
  "legalSentence.reason": { otherwise: "parse_failed" },
  "matches.numbering": { beside: "hitCount" },
  "measurement.outcome": { beside: "evidenceRef" },
  "measurement.verdict": { beside: "expectedSlices" },
  "paginationOutcome.type": {
    reviewed: "Its other values name what cut the page short.",
  },
  "publisherCensus.type": { beside: "measurement" },
  "recentlyInForce[].status": { otherwise: "unknown" },
  "records[].extent": { beside: "source" },
  "section.reason": { beside: "heading" },
  "section.status": { beside: "reason" },
  "snapshot.type": { beside: "limit" },
  "state.reason": {
    reviewed: "It says why nothing was measured; it claims no result.",
  },
  "statute.status": { otherwise: "unknown" },
  "statuteReaderSuccessResponseSchema.status": { otherwise: "unknown" },
  "status.type": { otherwise: "pending" },
  "summary.reason": { otherwise: "parse_failed" },
  "versionBasis.type": {
    reviewed: "It reports the citation's own words, not the act's versions.",
  },
  "versions[].status": { otherwise: "unknown" },
  "warnings[].code": {
    reviewed: "Raised only for a first page that ends its result set.",
  },
  "worstSlices[].outcome": { beside: "evidenceRef" },
  "years[].type": { beside: "proofObservedAt" },
};

const MODULES = [
  caseLawProjections,
  caseLawResponses,
  citationProjections,
  decisionReadResponses,
  decisionSearchResponses,
  decisionSummaryResponses,
  legislationProjections,
  provisionResponses,
  statuteCatalogResponses,
  statuteReaderResponses,
  statuteSearchResponses,
  toolProjections,
  verificationProjections,
];

// The shared tool projections also answer for matters, registries and billing,
// which claim nothing about the law.
const LEGAL_PROJECTION = /CASE_LAW|LEGISLATION|STATUTE|PROVISION|LEGAL|QUOTE/u;

type Claim = {
  /** The export and the last two names on the way to the field. */
  keys: readonly string[];
  literals: readonly string[];
  beside: readonly string[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const stringLiterals = (schema: Record<string, unknown>): string[] => {
  const values =
    schema["type"] === "picklist" && Array.isArray(schema["options"])
      ? schema["options"]
      : [schema["type"] === "literal" ? schema["literal"] : undefined];
  return values.filter((value) => typeof value === "string");
};

/** Every string vocabulary under a schema, with the fields served beside it. */
const vocabulariesOf = (name: string, root: unknown): Claim[] => {
  const found: Claim[] = [];
  const open = new Set<unknown>();
  const visit = (
    schema: unknown,
    path: readonly string[],
    beside: readonly string[],
  ) => {
    if (!isRecord(schema) || open.has(schema)) {
      return;
    }
    const literals = stringLiterals(schema);
    if (literals.length > 0) {
      const key = path.slice(-2).join(".");
      found.push({ keys: [`${name} ${key}`, key], literals, beside });
      return;
    }
    open.add(schema);
    if (isRecord(schema["entries"])) {
      const names = Object.keys(schema["entries"]);
      for (const [field, entry] of Object.entries(schema["entries"])) {
        visit(entry, [...path, field], names);
      }
    }
    const last = path.at(-1) ?? "";
    visit(schema["item"], [...path.slice(0, -1), `${last}[]`], beside);
    visit(schema["wrapped"], path, beside);
    for (const branches of [schema["options"], schema["pipe"]]) {
      if (Array.isArray(branches)) {
        for (const branch of branches) {
          visit(branch, path, beside);
        }
      }
    }
    open.delete(schema);
  };
  visit(root, [name], []);
  return found;
};

/** What is wrong with the claims of some schemas, empty when nothing is. */
const unbasedClaims = (schemas: Readonly<Record<string, unknown>>) => {
  const vocabularies = Object.entries(schemas).flatMap(([name, schema]) =>
    vocabulariesOf(name, schema),
  );
  const problems = new Set<string>();
  const used = new Set<string>();
  for (const { keys, literals, beside } of vocabularies) {
    const claims = literals.filter((literal) => CLAIM.test(literal));
    if (claims.length === 0) {
      continue;
    }
    const key = keys.find((candidate) => CLAIM_BASES[candidate] !== undefined);
    const basis = key === undefined ? undefined : CLAIM_BASES[key];
    if (key === undefined || basis === undefined) {
      problems.add(`${keys.join(" / ")}: ${claims.join(", ")} has no basis`);
      continue;
    }
    used.add(key);
    if ("beside" in basis && !beside.includes(basis.beside)) {
      problems.add(`${keys.join(" / ")}: no ${basis.beside} beside it`);
    }
    if ("otherwise" in basis && !literals.includes(basis.otherwise)) {
      problems.add(`${keys.join(" / ")}: never says ${basis.otherwise}`);
    }
  }
  return { problems: [...problems].toSorted(), used };
};

const legalSchemas = (): Record<string, unknown> =>
  Object.fromEntries(
    MODULES.flatMap((module) =>
      Object.entries(module).filter(
        ([name, value]) =>
          isRecord(value) &&
          value["kind"] === "schema" &&
          (module !== toolProjections || LEGAL_PROJECTION.test(name)),
      ),
    ),
  );

/**
 * Claims still served without a basis, each with the fix that removes it. The
 * list only shrinks: an entry the schemas no longer produce fails the test.
 */
const KNOWN_UNBASED_CLAIMS: Readonly<Record<string, string>> = {
  "READ_CASE_LAW_CITATIONS_PROJECTION citations[].citedPart / citations[].citedPart: never says not-checked":
    "cited part not checked",
  "READ_CASE_LAW_CITATIONS_PROJECTION citations[].textIncompleteReason / citations[].textIncompleteReason: not_published has no basis":
    "a missing stored row named as unpublished",
  "citationsResponseSchema items[].citedPart / items[].citedPart: never says not-checked":
    "cited part not checked",
  "citationsResponseSchema items[].textIncompleteReason / items[].textIncompleteReason: not_published has no basis":
    "a missing stored row named as unpublished",
  "readDecisionSuccessResponseSchema readDecisionSuccessResponseSchema.textIncompleteReason / readDecisionSuccessResponseSchema.textIncompleteReason: not_published has no basis":
    "a missing stored row named as unpublished",
};

test("every public claim of absence or completeness names its basis", () => {
  const { problems, used } = unbasedClaims(legalSchemas());
  expect(
    problems.filter((problem) => !(problem in KNOWN_UNBASED_CLAIMS)),
  ).toEqual([]);
  expect(
    Object.keys(KNOWN_UNBASED_CLAIMS).filter(
      (problem) => !problems.includes(problem),
    ),
  ).toEqual([]);
  expect([...used].toSorted()).toEqual(Object.keys(CLAIM_BASES).toSorted());
});

test("a new claim without a basis is reported", () => {
  const fresh = { status: v.picklist(["found", "none_found"]) };
  expect(unbasedClaims({ FRESH: v.strictObject(fresh) }).problems).toHaveLength(
    1,
  );
  expect(
    unbasedClaims({
      FRESH: v.strictObject({
        appealReviews: v.variant("status", [
          v.strictObject({ status: v.literal("none_found") }),
        ]),
      }),
    }).problems,
  ).toEqual([
    "FRESH appealReviews.status / appealReviews.status: no basis beside it",
  ]);
  expect(
    unbasedClaims({
      FRESH: v.strictObject({
        items: v.array(
          v.strictObject({ citedPart: v.picklist(["dissent", "not-stated"]) }),
        ),
      }),
    }).problems,
  ).toEqual([
    "FRESH items[].citedPart / items[].citedPart: never says not-checked",
  ]);
});

/** Counts of citing decisions, which are zero only where those were read. */
const CITATION_COUNTS = new Set(["citationCount", "citationCaseCount"]);

/** Counts still served as a bare number, each with the fix that removes it. */
const KNOWN_BARE_COUNTS: Readonly<Record<string, string>> = Object.fromEntries(
  [
    "SEARCH_CASE_LAW_PROJECTION.results.citationCount",
    "decisionSummaryResponseSchema.citationCount",
    "latestDecisionsResponseSchema.courts.decisions.citationCount",
    "listDecisionsResponseSchema.items.citationCount",
    "readDecisionSuccessResponseSchema.citationCount",
    "searchDecisionsSuccessResponseSchema.hits.citationCount",
  ].map((path) => [path, "citation count where citing decisions are not read"]),
);

test("a citation count can always say that it is not known", () => {
  const bare: string[] = [];
  const visit = (schema: unknown, path: string, open: ReadonlySet<unknown>) => {
    if (!isRecord(schema) || open.has(schema)) {
      return;
    }
    const inside = new Set([...open, schema]);
    if (isRecord(schema["entries"])) {
      for (const [field, entry] of Object.entries(schema["entries"])) {
        if (
          CITATION_COUNTS.has(field) &&
          isRecord(entry) &&
          entry["type"] === "number"
        ) {
          bare.push(`${path}.${field}`);
        }
        visit(entry, `${path}.${field}`, inside);
      }
    }
    for (const child of [
      schema["item"],
      schema["wrapped"],
      ...[schema["options"], schema["pipe"]].flatMap((branches): unknown[] =>
        Array.isArray(branches) ? branches : [],
      ),
    ]) {
      visit(child, path, inside);
    }
  };
  for (const [name, schema] of Object.entries(legalSchemas())) {
    visit(schema, name, new Set());
  }
  const counted = [...new Set(bare)].toSorted();
  expect(counted.filter((path) => !(path in KNOWN_BARE_COUNTS))).toEqual([]);
  expect(
    Object.keys(KNOWN_BARE_COUNTS).filter((path) => !counted.includes(path)),
  ).toEqual([]);
});
