import { getColumns, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { caseLawCitations, caseLawDecisions } from "@/api/db/schema";
import { resolvableHolderSql } from "@/api/lib/case-law/citation-resolution";
import { canonicalDecisionIdSql } from "@/api/lib/case-law/decision-alias";

declare const builder: { from: (table: unknown) => unknown };

export const statingAnswersItself = (holder: SQL, key: string): SQL =>
  // oxlint-disable-next-line citation-holder-read-owner/citation-holder-read-owner -- fixture: the row stating a key joined to itself, not to the decision that answers for it
  sql`SELECT ${holder}.id FROM ${caseLawDecisions} stating JOIN ${caseLawDecisions} ${holder} ON ${holder}.id = stating.id WHERE stating.citation_key = ${key} AND stating.redacted_at IS NULL AND ${resolvableHolderSql(holder)}`;

export const statingBoundElsewhere = (holder: SQL): SQL =>
  // oxlint-disable-next-line citation-holder-read-owner/citation-holder-read-owner -- fixture: the canonical decision of another row
  sql`SELECT ${holder}.id FROM ${caseLawDecisions} stating JOIN ${caseLawDecisions} ${holder} ON ${holder}.id = ${canonicalDecisionIdSql(sql.raw("other.id"))} WHERE stating.redacted_at IS NULL AND ${resolvableHolderSql(holder)}`;

export const statingRemoved = (holder: SQL): SQL =>
  // oxlint-disable-next-line citation-holder-read-owner/citation-holder-read-owner -- fixture: a removed row still states its key
  sql`SELECT ${holder}.id FROM ${caseLawDecisions} stating JOIN ${caseLawDecisions} ${holder} ON ${holder}.id = ${canonicalDecisionIdSql(sql.raw("stating.id"))} WHERE ${resolvableHolderSql(holder)}`;

export const statingJoinsCiting = (): SQL =>
  // oxlint-disable-next-line citation-holder-read-owner/citation-holder-read-owner -- fixture: a citing role alone does not establish a resolvable holder
  sql`SELECT stating.id FROM ${caseLawDecisions} stating JOIN ${caseLawCitations} c ON c.cited_decision_id = stating.id JOIN ${caseLawDecisions} citing ON citing.id = c.citing_decision_id AND citing.id = ${canonicalDecisionIdSql(sql.raw("stating.id"))} WHERE stating.redacted_at IS NULL`;

export const statingOwned = (holder: SQL): SQL =>
  // expect-clean: citation-holder-read-owner/citation-holder-read-owner
  sql`SELECT ${holder}.id FROM ${caseLawDecisions} stating JOIN ${caseLawDecisions} ${holder} ON ${holder}.id = ${canonicalDecisionIdSql(sql.raw("stating.id"))} WHERE stating.redacted_at IS NULL AND ${resolvableHolderSql(holder)}`;

export const unowned = (holder: SQL): SQL =>
  // oxlint-disable-next-line citation-holder-read-owner/citation-holder-read-owner -- fixture: a candidate read without the owner
  sql`SELECT ${holder}.id FROM ${caseLawDecisions} ${holder}`;

export const ownerOnAnotherAlias = (holder: SQL, other: SQL): SQL =>
  // oxlint-disable-next-line citation-holder-read-owner/citation-holder-read-owner -- fixture: the owner names another relation
  sql`SELECT ${holder}.id FROM ${caseLawDecisions} ${holder} WHERE ${resolvableHolderSql(other)}`;

export const literalCandidate = (): SQL =>
  // oxlint-disable-next-line citation-holder-read-owner/citation-holder-read-owner -- fixture: a literal candidate alias without the owner
  sql`SELECT cited.id FROM ${caseLawDecisions} cited`;

export const ownerOutsideTemplate = (holder: SQL): SQL => {
  const filter = resolvableHolderSql(holder);
  // oxlint-disable-next-line citation-holder-read-owner/citation-holder-read-owner -- fixture: the owner is not applied in the statement
  return sql`SELECT ${holder}.id FROM ${caseLawDecisions} ${holder} WHERE ${filter}`;
};

export const unnamedRole = (id: string): SQL =>
  // oxlint-disable-next-line citation-holder-read-owner/citation-holder-read-owner -- fixture: a read without an alias names no role
  sql`SELECT id FROM ${caseLawDecisions} WHERE id = ${id}`;

// oxlint-disable-next-line citation-holder-read-owner/citation-holder-read-owner -- fixture: a builder read names no role
export const builderRead = () => builder.from(caseLawDecisions);

export const unboundLinked = (): SQL =>
  // oxlint-disable-next-line citation-holder-read-owner/citation-holder-read-owner -- fixture: a role alias without the join that binds it
  sql`SELECT linked.id FROM ${caseLawDecisions} linked WHERE linked.citation_key = 'k'`;

export const linkedBoundElsewhere = (): SQL =>
  // oxlint-disable-next-line citation-holder-read-owner/citation-holder-read-owner -- fixture: the links of another row's canonical decision
  sql`SELECT linked.id FROM ${caseLawDecisions} linked LEFT JOIN LATERAL (SELECT 1 FROM citations WHERE cited_decision_id = ${canonicalDecisionIdSql(sql.raw("other.id"))} LIMIT 1) edge ON true`;

export const linkedThroughCopy = (): SQL =>
  // expect-clean: citation-holder-read-owner/citation-holder-read-owner
  sql`SELECT linked.id FROM ${caseLawDecisions} linked LEFT JOIN LATERAL (SELECT 1 FROM citations WHERE cited_decision_id = ${canonicalDecisionIdSql(sql.raw("linked.id"))} LIMIT 1) edge ON true`;

export const citingBoundElsewhere = (holderId: string): SQL =>
  // oxlint-disable-next-line citation-holder-read-owner/citation-holder-read-owner -- fixture: a citing alias bound to another interpolation
  sql`SELECT 1 FROM ${caseLawDecisions} citing WHERE citing.id = ${holderId}`;

export const literalTable = (): SQL =>
  // oxlint-disable-next-line citation-holder-read-owner/citation-holder-read-owner -- fixture: the table named in SQL text
  sql`SELECT cited.id FROM case_law_decisions cited`;

export const negatedOwner = (holder: SQL): SQL =>
  // oxlint-disable-next-line citation-holder-read-owner/citation-holder-read-owner -- fixture: the owner negated
  sql`SELECT 1 FROM ${caseLawDecisions} ${holder} WHERE NOT ${resolvableHolderSql(holder)}`;

export const ownerInNegatedGroup = (holder: SQL): SQL =>
  // oxlint-disable-next-line citation-holder-read-owner/citation-holder-read-owner -- fixture: the owner in a negated group
  sql`SELECT 1 FROM ${caseLawDecisions} ${holder} WHERE NOT (${holder}.id IS NOT NULL AND ${resolvableHolderSql(holder)})`;

export const ownerIsNotTrue = (holder: SQL): SQL =>
  // oxlint-disable-next-line citation-holder-read-owner/citation-holder-read-owner -- fixture: the owner tested for falsehood
  sql`SELECT 1 FROM ${caseLawDecisions} ${holder} WHERE ${resolvableHolderSql(holder)} IS NOT TRUE`;

export const ownerUnderOr = (holder: SQL): SQL =>
  // oxlint-disable-next-line citation-holder-read-owner/citation-holder-read-owner -- fixture: the owner as one side of an OR
  sql`SELECT 1 FROM ${caseLawDecisions} ${holder} WHERE true OR ${resolvableHolderSql(holder)}`;

export const ownerInNoClause = (holder: SQL): SQL =>
  // oxlint-disable-next-line citation-holder-read-owner/citation-holder-read-owner -- fixture: the owner selected, not filtered on
  sql`SELECT ${resolvableHolderSql(holder)} FROM ${caseLawDecisions} ${holder}`;

export const bindingUnderOr = (): SQL =>
  // oxlint-disable-next-line citation-holder-read-owner/citation-holder-read-owner -- fixture: a role binding as one side of an OR
  sql`SELECT 1 FROM ${caseLawDecisions} citing WHERE citing.id = c.citing_decision_id OR true`;

export const groupedUnowned = (groupKey: SQL): SQL =>
  // oxlint-disable-next-line citation-holder-read-owner/citation-holder-read-owner -- fixture: a grouped read is a candidate read too
  sql`SELECT ruling.id FROM ${caseLawDecisions} ruling WHERE ruling.language_group_key = ${groupKey} GROUP BY ruling.language, ruling.id`;

export const aggregatedUnowned = (groupKey: SQL): SQL =>
  // oxlint-disable-next-line citation-holder-read-owner/citation-holder-read-owner -- fixture: ids gathered by an aggregate
  sql`SELECT array_agg(ruling.id) FROM ${caseLawDecisions} ruling WHERE ruling.language_group_key = ${groupKey} GROUP BY ruling.language`;

export const secondAliasUnowned = (groupKey: SQL): SQL =>
  // oxlint-disable-next-line citation-holder-read-owner/citation-holder-read-owner -- fixture: the owner on one alias does not cover another
  sql`SELECT member.id FROM ${caseLawDecisions} ruling, ${caseLawDecisions} member WHERE ruling.language_group_key = ${groupKey} AND ${resolvableHolderSql(sql.raw("ruling"))}`;

export const countedOwned = (groupKey: SQL): SQL =>
  // expect-clean: citation-holder-read-owner/citation-holder-read-owner
  sql`SELECT ruling.language, count(*) FROM ${caseLawDecisions} ruling WHERE ruling.language_group_key = ${groupKey} AND ${resolvableHolderSql(sql.raw("ruling"))} GROUP BY ruling.language`;

// oxlint-disable-next-line citation-holder-read-owner/citation-holder-read-owner -- fixture: the table named in raw SQL text
export const rawTable = sql.raw("SELECT id FROM case_law_decisions");

export const ownedInGroup = (holder: SQL): SQL =>
  // expect-clean: citation-holder-read-owner/citation-holder-read-owner
  sql`SELECT 1 FROM ${caseLawDecisions} ${holder} WHERE (${holder}.id IS NOT NULL AND ${resolvableHolderSql(holder)}) AND (${holder}.court = 'a' OR ${holder}.court = 'b')`;

export const ownedOnJoin = (holder: SQL): SQL =>
  // expect-clean: citation-holder-read-owner/citation-holder-read-owner
  sql`SELECT 1 FROM identifiers identifier JOIN ${caseLawDecisions} ${holder} ON ${holder}.id = identifier.decision_id AND ${resolvableHolderSql(holder)} WHERE NOT EXISTS (SELECT 1 WHERE false OR true)`;

export const owned = (holder: SQL): SQL =>
  // expect-clean: citation-holder-read-owner/citation-holder-read-owner
  sql`SELECT ${holder}.id FROM ${caseLawDecisions} ${holder} WHERE ${resolvableHolderSql(holder)}`;

export const ownedLiteral = (): SQL =>
  // expect-clean: citation-holder-read-owner/citation-holder-read-owner
  sql`SELECT cited.id FROM ${caseLawDecisions} AS cited WHERE ${resolvableHolderSql(sql.raw("cited"))}`;

export const roles = (): SQL =>
  // expect-clean: citation-holder-read-owner/citation-holder-read-owner
  sql`SELECT 1 FROM ${caseLawDecisions} citing, ${caseLawDecisions} linked WHERE citing.id = c.citing_decision_id AND linked.id = c.cited_decision_id`;

export const citingById = (citingDecisionId: string): SQL =>
  // expect-clean: citation-holder-read-owner/citation-holder-read-owner
  sql`SELECT 1 FROM ${caseLawDecisions} citing WHERE citing.id = ${citingDecisionId}::uuid`;

export const arrival = (): SQL =>
  // expect-clean: citation-holder-read-owner/citation-holder-read-owner
  sql`SELECT 1 FROM ${caseLawDecisions} arriving_decision WHERE arriving_decision.id = arriving.decision_id`;

// expect-clean: citation-holder-read-owner/citation-holder-read-owner
export const metadata = [getColumns(caseLawDecisions), caseLawDecisions.id];
