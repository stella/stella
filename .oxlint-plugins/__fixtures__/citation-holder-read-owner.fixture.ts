import { getColumns, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { caseLawDecisions } from "@/api/db/schema";
import { resolvableHolderSql } from "@/api/lib/case-law/citation-resolution";

declare const builder: { from: (table: unknown) => unknown };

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

export const owned = (holder: SQL): SQL =>
  // expect-clean: citation-holder-read-owner/citation-holder-read-owner
  sql`SELECT ${holder}.id FROM ${caseLawDecisions} ${holder} WHERE ${resolvableHolderSql(holder)}`;

export const ownedLiteral = (): SQL =>
  // expect-clean: citation-holder-read-owner/citation-holder-read-owner
  sql`SELECT cited.id FROM ${caseLawDecisions} AS cited WHERE ${resolvableHolderSql(sql.raw("cited"))}`;

export const roles = (): SQL =>
  // expect-clean: citation-holder-read-owner/citation-holder-read-owner
  sql`SELECT citing.id FROM ${caseLawDecisions} citing, ${caseLawDecisions} linked WHERE linked.id = citing.id`;

// expect-clean: citation-holder-read-owner/citation-holder-read-owner
export const metadata = [getColumns(caseLawDecisions), caseLawDecisions.id];
