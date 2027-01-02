/**
 * What a write derives from each fixture document beyond its parsed fields:
 * the citation rows it stores and the appeal reviews it records, each as the
 * stream {@link DERIVED_OUTPUT_STREAM} names. The writer's own planning
 * (`planDecisionProjection`, then `planDecisionDerivations`) derives them, so
 * the fixtures see every field a row would carry: the reference, the rule
 * tier's polarity verdict and its evidence, after the procedural keys and
 * the self-citation filter the writer applies.
 *
 * Polarity rules are stored data, not code; the fixtures read them through
 * the hand-written seed rules, compiled as the loader compiles a language's
 * active rules. No database is consulted.
 */
import { panic } from "better-result";

import {
  ADAPTER_KEYS,
  IMPORT_SOURCE_KEYS,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";

import type { ScopedDb } from "../apps/api/src/db/safe-db-types";
import { metadataUrlSchemaForAdapter } from "../apps/api/src/handlers/case-law/ingestion/metadata-url-schemas";
import { citationRowsOf } from "../apps/api/src/handlers/case-law/ingestion/pipeline/citations";
import type { CitationPlan } from "../apps/api/src/handlers/case-law/ingestion/pipeline/citations";
import { planDecisionDerivations } from "../apps/api/src/handlers/case-law/ingestion/pipeline/decision-derivations";
import { planDecisionProjection } from "../apps/api/src/handlers/case-law/ingestion/pipeline/decision-projection";
import { languageIdentityForAdapter } from "../apps/api/src/handlers/case-law/ingestion/pipeline/source-contract";
import { compileRules } from "../apps/api/src/handlers/case-law/polarity/rule-engine";
import type { RuleCache } from "../apps/api/src/handlers/case-law/polarity/rule-engine";
import { SEED_RULES } from "../apps/api/src/handlers/case-law/polarity/seed-rules";
import { brandDerivedSampleId } from "../apps/api/src/lib/safe-id-boundaries";
import { isRecord } from "../apps/api/src/lib/type-guards";
// Through the tree's `scripts/`: the harness runs from a copy beside it.
import { DERIVED_OUTPUT_STREAM } from "../scripts/derived-output-streams";
import type { DerivedOutputStream } from "../scripts/derived-output-streams";

/** One document a write would store, as the writer is handed it. */
export type DerivationInput = {
  adapter: string;
  fixture: string;
  result: IngestionResult;
};

type DerivedFixtureOutput = {
  stream: DerivedOutputStream;
  fixture: string;
  output: unknown;
};

type DeriveFixtureOutputsOptions = {
  derivations: readonly DerivationInput[];
  /** The harness's stable form of an error or log record. */
  diagnostic: (value: unknown) => unknown;
  /** The log records written since the last drain. */
  drainWarnings: () => unknown[];
};

// Fixed ids: a row's stored ids are allocated, so the fixtures pin them.
const FIXTURE_SOURCE_ID = brandDerivedSampleId<"caseLawSource">(
  "parser-output-fixtures:source",
);
const FIXTURE_DECISION_ID = brandDerivedSampleId<"caseLawDecision">(
  "parser-output-fixtures:decision",
);

const noDatabase: ScopedDb = () =>
  panic("Derived fixture output reads no database");

/** Each language's seed rules, compiled as `loadRules` compiles stored ones. */
const seedRuleCache = (languages: Iterable<string>): RuleCache =>
  new Map(
    [...new Set(languages)].map((language) => [
      language,
      compileRules(
        SEED_RULES.filter((rule) => rule.language === language).map((rule) => ({
          id: brandDerivedSampleId<"caseLawPolarityRule">(
            `parser-output-fixtures:rule:${language}:${rule.pattern}`,
          ),
          pattern: rule.pattern,
          polarity: rule.polarity,
          confidence: 1,
          kind: rule.kind,
        })),
      ),
    ]),
  );

/** What one stream derives from a document, and the log records it wrote. */
type StreamOutput = { derived: unknown; warnings: unknown[] };

type DeriveOneOptions = Omit<DeriveFixtureOutputsOptions, "derivations"> & {
  input: DerivationInput;
  polarityRules: RuleCache;
};

/**
 * A document's two streams. The projection feeds both, so its log records
 * belong to both. Only the citation plan reads polarity rules and logs; the
 * review plan writes no record, so the derivation's records belong to the
 * citation stream.
 */
const KNOWN_DERIVED_SOURCES = [
  ...Object.values(ADAPTER_KEYS),
  ...Object.values(IMPORT_SOURCE_KEYS),
] as const;

const derivedSourceKey = (adapter: string) =>
  KNOWN_DERIVED_SOURCES.find((key) => key === adapter) ??
  panic(`Unknown derived fixture source key: ${adapter}`);

const deriveOne = async ({
  input: { adapter, result },
  polarityRules,
  diagnostic,
  drainWarnings,
}: DeriveOneOptions): Promise<Record<DerivedOutputStream, StreamOutput>> => {
  const projected = planDecisionProjection({
    languageIdentity: languageIdentityForAdapter(adapter),
    metadataUrlSchema: metadataUrlSchemaForAdapter(adapter),
    result,
    sourceId: FIXTURE_SOURCE_ID,
    sourceKey: derivedSourceKey(adapter),
  });
  const projection = drainWarnings().map(diagnostic);
  if (projected.isErr()) {
    const rejected = {
      derived: { rejected: diagnostic(projected.error) },
      warnings: projection,
    };
    return {
      [DERIVED_OUTPUT_STREAM.CITATIONS]: rejected,
      [DERIVED_OUTPUT_STREAM.REVIEWS]: rejected,
    };
  }
  const derived = await planDecisionDerivations({
    citations: projected.value.citations,
    citingDecisionId: FIXTURE_DECISION_ID,
    polarityRules,
    result,
    scopedDb: noDatabase,
    sections: projected.value.sections,
  });
  const citationWarnings = [...projection, ...drainWarnings().map(diagnostic)];
  if (derived.isErr()) {
    // Only the citation plan fails here. The write then stores no reviews;
    // the citation stream carries why, so the review stream does not
    // change with the citation error's wording.
    return {
      [DERIVED_OUTPUT_STREAM.CITATIONS]: {
        derived: { rejected: diagnostic(derived.error) },
        warnings: citationWarnings,
      },
      [DERIVED_OUTPUT_STREAM.REVIEWS]: {
        derived: { writeRejected: true },
        warnings: projection,
      },
    };
  }
  const { citations, reviews } = derived.value;
  return {
    [DERIVED_OUTPUT_STREAM.CITATIONS]: {
      derived: citationStream(citations, diagnostic),
      warnings: citationWarnings,
    },
    [DERIVED_OUTPUT_STREAM.REVIEWS]: { derived: reviews, warnings: projection },
  };
};

/** The rows a citation plan is stored as, every column of each. */
const citationStream = (
  plan: CitationPlan,
  diagnostic: (value: unknown) => unknown,
) => {
  if (plan.disposition === "annotation-only") {
    return { disposition: plan.disposition };
  }
  const rows = citationRowsOf(plan);
  return rows.isErr()
    ? { disposition: plan.disposition, rejected: diagnostic(rows.error) }
    : { disposition: plan.disposition, rows: rows.value };
};

/**
 * Whether a stream derived nothing a write would store: no citation rows, or
 * no review plan (`null`, which keeps the stored reviews; an empty plan
 * clears them, so it counts). Such a document leaves no entry, so a stream
 * no fixture exercises is uncovered rather than proven by empty entries.
 */
const derivesNothing = ({ derived, warnings }: StreamOutput) =>
  warnings.length === 0 &&
  (derived === null ||
    (isRecord(derived) &&
      derived["disposition"] === "legacy-graph" &&
      Array.isArray(derived["rows"]) &&
      derived["rows"].length === 0));

/**
 * The derived streams of every fixture document, keyed `adapter / fixture`.
 * Records the seed rules' compilation writes form an entry of their own in
 * the citation stream, the stream the rules shape.
 */
export const deriveFixtureOutputs = async ({
  derivations,
  diagnostic,
  drainWarnings,
}: DeriveFixtureOutputsOptions): Promise<DerivedFixtureOutput[]> => {
  // Records a collector wrote after its last document belong to no derived
  // stream; the parser output never attributed them either.
  drainWarnings();
  const polarityRules = seedRuleCache(
    derivations.map(({ result }) => result.language),
  );
  const ruleWarnings = drainWarnings().map(diagnostic);
  const outputs: DerivedFixtureOutput[] =
    ruleWarnings.length === 0
      ? []
      : [
          {
            stream: DERIVED_OUTPUT_STREAM.CITATIONS,
            fixture: "seed polarity rules",
            output: { derived: null, warnings: ruleWarnings },
          },
        ];
  for (const input of derivations) {
    const derived = await deriveOne({
      input,
      polarityRules,
      diagnostic,
      drainWarnings,
    });
    for (const stream of Object.values(DERIVED_OUTPUT_STREAM)) {
      if (!derivesNothing(derived[stream])) {
        outputs.push({
          stream,
          fixture: `${input.adapter} / ${input.fixture}`,
          output: derived[stream],
        });
      }
    }
  }
  return outputs;
};
