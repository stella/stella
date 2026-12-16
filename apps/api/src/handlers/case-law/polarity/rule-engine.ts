/**
 * Regex-based polarity classification engine.
 *
 * Loads polarity rules from the database, compiles them into
 * RegExp objects, and matches citation contexts against them.
 * Rules are partitioned by language for isolation.
 *
 * An optional cache can be passed to `loadRules` and `matchRule`
 * for batch scripts; the API server should omit it to stay
 * stateless (rules reload from DB on every call).
 */

// parser-output-unchanged: [case-law-citations] precompile global regex without changing matching behavior
// parser-output-unchanged: [case-law-citations] the standing-verdict condition is read by the classifier's write only; loading and matching rules are unchanged

import { and, eq, inArray, lte, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawPolarityRules } from "@/api/db/schema";
import { aggregateMentionPolarities } from "@/api/handlers/case-law/polarity/aggregate";
import {
  invalidRuleKindPolarityMessage,
  isValidRuleKindPolarity,
  typedRuleKindPolarity,
} from "@/api/handlers/case-law/polarity/rule-kind";
import type { ValidRuleKindPolarity } from "@/api/handlers/case-law/polarity/rule-kind";
import type { SafeId } from "@/api/lib/branded-types";
import {
  CLASSIFIABLE_POLARITIES,
  POLARITY,
  POLARITY_PRECEDENCE,
  REPORTED_PARTY_SUBMISSION_GROUP,
  RULE_SOURCE,
} from "@/api/lib/case-law/polarity/consts";
import type { Polarity } from "@/api/lib/case-law/polarity/consts";
import { TelemetryError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

const invalidPolarityRule = failureSink({
  event: "case_law.polarity.invalid_rule",
  expected: [],
});

type CompiledRuleBase = {
  id: SafeId<"caseLawPolarityRule">;
  regex: RegExp;
  globalRegex: RegExp;
  /** Kept for the specificity tiebreak; the compiled regex hides its length. */
  pattern: string;
  confidence: number;
};

/** A compiled rule; its kind decides which polarity it may carry. */
export type CompiledRule = CompiledRuleBase & ValidRuleKindPolarity;

/** The rule tier's label for one citation, over all of its mentions. */
export type CitationPolarityVerdict = {
  polarity: Polarity;
  ruleId: SafeId<"caseLawPolarityRule">;
  confidence: number;
};

/**
 * Order two rules that both match one context.
 *
 * Severity, then specificity, then id. Specificity is measured by pattern
 * length, which is coarse but monotone in the usual case: `na\s+rozdíl\s+od`
 * says more about a sentence than `viz`. The id tiebreak is what makes the
 * order total, so two rules of equal severity and length resolve the same way
 * on every run rather than following whatever order the rows arrived in.
 */
const compareRulePrecedence = (a: CompiledRule, b: CompiledRule): number => {
  const severity =
    POLARITY_PRECEDENCE[a.polarity] - POLARITY_PRECEDENCE[b.polarity];
  if (severity !== 0) {
    return severity;
  }

  const specificity = b.pattern.length - a.pattern.length;
  if (specificity !== 0) {
    return specificity;
  }

  if (a.id === b.id) {
    return 0;
  }

  return a.id < b.id ? -1 : 1;
};

/**
 * How many rules one polarity may contribute to the working set.
 *
 * The cap exists to bound the read, but which rules it drops is a
 * classification decision. Ordering it by `match_count` let a busy generic
 * rule push a rare negative one out of the working set entirely — the
 * shadowing bug one layer down from the match order. Ordering it by severity
 * instead would be no better: a language that accumulated a cap's worth of
 * negative rules would load nothing else, and every context those rules
 * missed would fall through to the LLM.
 *
 * So the budget is divided among the tiers rather than competed for. No tier
 * can starve another, and severity stays a matching concern, expressed once,
 * in `compareRulePrecedence`.
 *
 * The read stays bounded: at most this many rows per polarity present, so
 * the language-wide total is within rounding of the limit it divides.
 */
export const RULES_PER_POLARITY = Math.ceil(
  LIMITS.caseLawPolarityRulesPerLanguage / CLASSIFIABLE_POLARITIES.length,
);

/** Optional caller-owned cache for batch scripts. */
export type RuleCache = Map<string, CompiledRule[]>;

/** Compile a pattern string into a case-insensitive RegExp. */
const compilePattern = (pattern: string): RegExp | null => {
  try {
    return new RegExp(pattern, "idu");
  } catch {
    return null;
  }
};

/**
 * Active rule sources: proposed and retired rules are excluded.
 *
 * Exported because a verdict may only be published while the rule that
 * produced it still carries one of these, and the writer that checks it has
 * to be asking the question the loader asked. Two hand-kept lists would agree
 * until a source was added to one of them.
 */
export const ACTIVE_RULE_SOURCES = [
  RULE_SOURCE.MANUAL,
  RULE_SOURCE.LLM_PROMOTED,
];

/**
 * True while the rule a verdict names is one the loader would compile and
 * still reads as the verdict says. A `mixed` verdict names the rule of its
 * departure (`selectCitationPolarity`), so that rule must still be negative.
 *
 * A writer takes `lockCaseLawPolarityWrite` first, or a retirement could
 * commit between this check and the write.
 */
export const standingRuleVerdictSql = ({
  ruleId,
  polarity,
}: {
  ruleId: SafeId<"caseLawPolarityRule">;
  polarity: Polarity;
}): SQL => sql`EXISTS (
  SELECT 1 FROM case_law_polarity_rules r
   WHERE r.id = ${ruleId}::uuid
     AND r.source IN (${sql.join(
       ACTIVE_RULE_SOURCES.map((source) => sql`${source}`),
       sql.raw(","),
     )})
     AND r.polarity = ${polarity === POLARITY.MIXED ? POLARITY.NEGATIVE : polarity}
)`;

/**
 * Active rules for one language, numbered within their own polarity.
 *
 * Ranking by pattern length keeps the most specific rules of each tier when
 * the per-tier budget bites, which is the same axis `compareRulePrecedence`
 * breaks ties on; the id makes the rank total, so a cap that bites lands on
 * the same rules on every run.
 *
 * Only the classifiable polarities are read. The CHECK constraint still lets
 * a row carry a polarity the pipeline derives, and one that did would
 * otherwise open a partition of its own — taking a share of a budget divided
 * among four, and, worse, matching: one mention would be labelled
 * "classification did not happen", or "the mentions disagreed", on its own.
 */
export const rankPolarityRulesByTier = (language: string) =>
  new QueryBuilder()
    .select({
      id: caseLawPolarityRules.id,
      pattern: caseLawPolarityRules.pattern,
      kind: caseLawPolarityRules.kind,
      polarity: caseLawPolarityRules.polarity,
      confidence: caseLawPolarityRules.confidence,
      source: caseLawPolarityRules.source,
      tierRank: sql<number>`row_number() over (
        partition by ${caseLawPolarityRules.polarity}
        order by length(${caseLawPolarityRules.pattern}) desc, ${caseLawPolarityRules.id}
      )`.as("tier_rank"),
    })
    .from(caseLawPolarityRules)
    .where(
      and(
        eq(caseLawPolarityRules.language, language),
        inArray(caseLawPolarityRules.source, ACTIVE_RULE_SOURCES),
        inArray(caseLawPolarityRules.polarity, CLASSIFIABLE_POLARITIES),
      ),
    )
    .as("ranked_polarity_rules");

/** The columns `compileRules` reads; the DB read that produces them is the caller's. */
type PolarityRuleRow = Pick<
  typeof caseLawPolarityRules.$inferSelect,
  "id" | "pattern" | "polarity" | "confidence" | "kind"
>;

/**
 * Compile stored rules into the order they are matched in.
 *
 * A row is dropped, and reported, when it cannot take part in matching:
 * either its pattern does not compile, or it carries a polarity no match may
 * assign (outside `POLARITIES`, which the CHECK constraint forbids, or one
 * the pipeline derives, which the constraint permits but which is a word
 * about the citation rather than a reading of a mention). Both are reported
 * rather than dropped quietly, because such a row is a rule that can never
 * fire and still occupies its tier's budget: left invisible, it is
 * subtracted from the working set forever.
 *
 * The ranked query filters the polarity case out too. This is the guard that
 * does not depend on the caller having done so.
 */
export const compileRules = (
  rows: readonly PolarityRuleRow[],
): CompiledRule[] => {
  const compiled: CompiledRule[] = [];

  for (const row of rows) {
    const regex = compilePattern(row.pattern);
    if (!regex) {
      observeFailure(
        new TelemetryError({
          message: "Polarity rule pattern does not compile",
        }),
        { sink: invalidPolarityRule, ctx: { entityId: row.id } },
      );
      continue;
    }

    if (!isValidRuleKindPolarity(row)) {
      observeFailure(
        new TelemetryError({
          message: invalidRuleKindPolarityMessage(row.polarity),
        }),
        { sink: invalidPolarityRule, ctx: { entityId: row.id } },
      );
      continue;
    }

    compiled.push({
      id: row.id,
      regex,
      globalRegex: new RegExp(regex.source, `${regex.flags}g`),
      pattern: row.pattern,
      confidence: row.confidence,
      ...typedRuleKindPolarity(row),
    });
  }

  return compiled.toSorted(compareRulePrecedence);
};

/**
 * Scope is declared by the rule's named capture, not by a jurisdiction or by
 * every neutral cue in the window. Ordinary procedural neutral rules retain
 * their precedence. All occurrences are read: a reported departure cannot
 * hide a court's later departure matched by the same pattern.
 */
const selectMentionRule = (
  rules: readonly CompiledRule[],
  window: string,
): CompiledRule | undefined => {
  const submissions = rules
    .filter(
      (rule) =>
        rule.polarity === "neutral" &&
        rule.pattern.includes(`(?<${REPORTED_PARTY_SUBMISSION_GROUP}>`),
    )
    .flatMap((rule) =>
      [...window.matchAll(rule.globalRegex)].flatMap((match) => {
        const span = match.indices?.groups?.[REPORTED_PARTY_SUBMISSION_GROUP];
        return span ? [{ span, rule }] : [];
      }),
    );

  if (submissions.length === 0) {
    return rules.find((rule) => rule.regex.test(window));
  }

  let reportedReading: CompiledRule | undefined;
  for (const rule of rules) {
    if (rule.polarity !== "negative") {
      if (reportedReading) {
        return reportedReading;
      }
      if (rule.regex.test(window)) {
        return rule;
      }
      continue;
    }
    for (const match of window.matchAll(rule.globalRegex)) {
      const end = match.index + match[0].length;
      const submission = submissions.find(
        ({ span }) => match.index >= span[0] && end <= span[1],
      );
      if (!submission) {
        return rule;
      }
      reportedReading ??= submission.rule;
    }
  }
  return reportedReading;
};

/**
 * The rule tier's verdict for one citation, or null when no rule reads it.
 *
 * `rules` must be in `compileRules` order. Reported-submission scope is
 * applied before choosing the window's label. The windows are the citation's
 * mentions in the citing decision (`extractContexts`): each is read on its
 * own, and `aggregateMentionPolarities` collapses the readings. So a
 * supportive recital followed by a rejection is stored `mixed` rather than
 * reduced to whichever mention outranked the other, and a citation whose
 * mentions agree keeps the label it always had.
 *
 * `ruleId` and `confidence` are the most severe contributing match's. A
 * `mixed` verdict has no single rule behind it; it is attributed to the
 * departure, because that is the reading whose rule, once retired, changes
 * the answer, and retiring a rule is what hands its citations back to the
 * classifier.
 */
export const selectCitationPolarity = (
  rules: readonly CompiledRule[],
  contexts: string | readonly string[],
): CitationPolarityVerdict | null => {
  const windows = typeof contexts === "string" ? [contexts] : contexts;
  const mentions: CompiledRule[] = [];
  for (const window of windows) {
    const rule = selectMentionRule(rules, window);
    if (rule) {
      mentions.push(rule);
    }
  }

  // Ranked, so the winner is the same rule the whole-citation walk used to
  // return and the aggregate's tiebreak is this tier's own.
  const [winner, ...rest] = mentions.toSorted(compareRulePrecedence);
  if (!winner) {
    return null;
  }

  return {
    polarity: aggregateMentionPolarities([
      winner.polarity,
      ...rest.map((rule) => rule.polarity),
    ]),
    ruleId: winner.id,
    confidence: winner.confidence,
  };
};

/**
 * Load and compile active rules for a language from the database.
 *
 * Only `manual` and `llm-promoted` rules are loaded; proposed
 * rules must accumulate surface forms before they become active.
 *
 * Pass a `cache` map to reuse compiled rules within a batch run.
 * Without a cache, rules are fetched from the database on every
 * call (stateless for the API server).
 *
 * Exported so a caller classifying a batch of citations against one
 * language pays the read once and then matches in memory with
 * {@link selectCitationPolarity}, instead of going through
 * {@link matchRule} per citation and relying on a cache to hide the
 * difference.
 */
export const loadRules = async (
  language: string,
  scopedDb: ScopedDb,
  cache?: RuleCache,
): Promise<CompiledRule[]> => {
  if (cache) {
    const cached = cache.get(language);
    if (cached) {
      return cached;
    }
  }

  const ranked = rankPolarityRulesByTier(language);

  const rows = await scopedDb((tx) =>
    tx
      .select({
        id: ranked.id,
        pattern: ranked.pattern,
        polarity: ranked.polarity,
        confidence: ranked.confidence,
        kind: ranked.kind,
      })
      .from(ranked)
      .where(lte(ranked.tierRank, RULES_PER_POLARITY)),
  );

  const compiled = compileRules(rows);

  cache?.set(language, compiled);
  return compiled;
};

/**
 * Match a citation's mentions against all active rules for a language.
 *
 * The read, then {@link selectCitationPolarity}. Returns null when no rule
 * reads any mention.
 */
export const matchRule = async (
  contexts: string | readonly string[],
  language: string,
  scopedDb: ScopedDb,
  cache?: RuleCache,
): Promise<CitationPolarityVerdict | null> =>
  selectCitationPolarity(await loadRules(language, scopedDb, cache), contexts);

/**
 * Record that a rule fired.
 *
 * Telemetry only: `match_count` reports how much work a rule is doing and
 * feeds rule curation. It carries no authority over classification, and in
 * particular must stay out of every ordering that decides which rule wins.
 */
type IncrementMatchCountArgs = {
  observedAt: Date;
  ruleId: SafeId<"caseLawPolarityRule">;
  scopedDb: ScopedDb;
};

export const incrementMatchCount = async ({
  observedAt,
  ruleId,
  scopedDb,
}: IncrementMatchCountArgs) => {
  await scopedDb((tx) =>
    // audit: skip — background polarity classification pipeline; no user-facing state change
    tx
      .update(caseLawPolarityRules)
      .set({
        matchCount: sql`${caseLawPolarityRules.matchCount} + 1`,
        updatedAt: sql`GREATEST(
          ${caseLawPolarityRules.updatedAt},
          ${observedAt}
        )`,
      })
      .where(eq(caseLawPolarityRules.id, ruleId)),
  );
};
