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

import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";

import type { ScopedDb } from "../apps/api/src/db/safe-db-types";
import { metadataUrlSchemaForAdapter } from "../apps/api/src/handlers/case-law/ingestion/metadata-url-schemas";
import { citationRowsOf } from "../apps/api/src/handlers/case-law/ingestion/pipeline/citations";
import type { CitationPlan } from "../apps/api/src/handlers/case-law/ingestion/pipeline/citations";
import {
  planDecisionDerivations,
  planDecisionProjection,
} from "../apps/api/src/handlers/case-law/ingestion/pipeline/decision-plan";
import { languageIdentityForAdapter } from "../apps/api/src/handlers/case-law/ingestion/pipeline/source-contract";
import { compileRules } from "../apps/api/src/handlers/case-law/polarity/rule-engine";
import type { RuleCache } from "../apps/api/src/handlers/case-law/polarity/rule-engine";
import { SEED_RULES } from "../apps/api/src/handlers/case-law/polarity/seed-rules";
import { brandDerivedSampleId } from "../apps/api/src/lib/safe-id-boundaries";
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

type DeriveOneOptions = {
  input: DerivationInput;
  polarityRules: RuleCache;
  diagnostic: (value: unknown) => unknown;
};

const deriveOne = async ({
  input: { adapter, result },
  polarityRules,
  diagnostic,
}: DeriveOneOptions): Promise<Record<DerivedOutputStream, unknown>> => {
  const projected = planDecisionProjection({
    languageIdentity: languageIdentityForAdapter(adapter),
    metadataUrlSchema: metadataUrlSchemaForAdapter(adapter),
    result,
    sourceId: FIXTURE_SOURCE_ID,
  });
  if (projected.isErr()) {
    const rejected = { rejected: diagnostic(projected.error) };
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
  if (derived.isErr()) {
    const rejected = { rejected: diagnostic(derived.error) };
    return {
      [DERIVED_OUTPUT_STREAM.CITATIONS]: rejected,
      [DERIVED_OUTPUT_STREAM.REVIEWS]: rejected,
    };
  }
  const { citations, reviews } = derived.value;
  return {
    [DERIVED_OUTPUT_STREAM.CITATIONS]: citationStream(citations, diagnostic),
    [DERIVED_OUTPUT_STREAM.REVIEWS]: reviews,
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
 * Both derived streams of every fixture document, keyed `adapter / fixture`.
 * The log records a derivation writes belong to both of its streams.
 */
export const deriveFixtureOutputs = async ({
  derivations,
  diagnostic,
  drainWarnings,
}: DeriveFixtureOutputsOptions): Promise<DerivedFixtureOutput[]> => {
  const polarityRules = seedRuleCache(
    derivations.map(({ result }) => result.language),
  );
  const outputs: DerivedFixtureOutput[] = [];
  for (const input of derivations) {
    const derived = await deriveOne({ input, polarityRules, diagnostic });
    const warnings = drainWarnings().map(diagnostic);
    for (const stream of Object.values(DERIVED_OUTPUT_STREAM)) {
      outputs.push({
        stream,
        fixture: `${input.adapter} / ${input.fixture}`,
        output: { derived: derived[stream], warnings },
      });
    }
  }
  return outputs;
};
