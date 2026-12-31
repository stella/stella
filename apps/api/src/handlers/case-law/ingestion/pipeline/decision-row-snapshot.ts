import { eq, type SQL, sql } from "drizzle-orm";

import type { DecisionIdentifierType } from "@stll/legal-ast/decision-identifier";

import {
  caseLawDecisionAliases,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawHeldDecisionAttachments,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { ObservedDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import type { isSolePublisherHostTx } from "@/api/handlers/case-law/ingestion/pipeline/held-decision-attachment";
import type { SafeId } from "@/api/lib/branded-types";
import { canonicalDecisionIdSql } from "@/api/lib/case-law/decision-alias";
import type { DecisionIdentifierClaim } from "@/api/lib/case-law/decision-identifier-claims";
import { keepsRulingIdentity } from "@/api/lib/case-law/ruling-identity-match";
import { rowHoldsDocumentFor } from "@/api/lib/case-law/stored-payload";
import { lockCaseLawDecisionSnapshot } from "@/api/lib/db/aggregate-lock";
import type { HeldDecisionAttachment } from "@/api/lib/legal-search/held-decision-attachment";

/** Decision state locked before binding publisher identities or refreshing the row. */
export const replacedDecisionState = async (
  tx: Transaction,
  id: SafeId<"caseLawDecision">,
): Promise<{
  citationKey: string | null;
  country: string;
  court: string;
  courtId: string | null;
  caseNumber: string;
  ecli: string | null;
  docketFamilyKey: string | null;
  language: string;
  decisionDate: string | null;
  holdsDocument: boolean;
  metadata: Record<string, unknown> | null;
  textWithdrawnAt: Date | null;
  textS3Key: string | null;
  normalizedS3Key: string | null;
  astS3Key: string | null;
  identifiers: {
    type: DecisionIdentifierType;
    normalizedValue: string;
    value: string;
    declaredAt: Date | null;
    independentClaims: DecisionIdentifierClaim[];
  }[];
} | null> => {
  const rows = await lockCaseLawDecisionSnapshot({
    tx,
    decisions: caseLawDecisions,
    decisionId: id,
    holdsDocument: rowHoldsDocumentFor(caseLawDecisions),
  });
  const row = rows.at(0);
  if (!row) {
    return null;
  }
  const identifiers = await tx
    .select({
      type: caseLawDecisionIdentifiers.type,
      normalizedValue: caseLawDecisionIdentifiers.normalizedValue,
      value: caseLawDecisionIdentifiers.value,
      declaredAt: caseLawDecisionIdentifiers.declaredAt,
      independentClaims: caseLawDecisionIdentifiers.independentClaims,
    })
    .from(caseLawDecisionIdentifiers)
    .where(eq(caseLawDecisionIdentifiers.decisionId, id));
  return { ...row, caseNumber: row.storedCaseNumber, identifiers };
};

/** Only a row still eligible for this write can conflict. Aliases are one hop. */
export const attachmentBindingTx = async (
  tx: Transaction,
  where: SQL | undefined,
  documentId: string | undefined,
) => {
  const d = caseLawDecisions;
  const a = caseLawHeldDecisionAttachments;
  const aliases = caseLawDecisionAliases;
  const ids = caseLawDecisionSourceIdentities;
  const owns = (document: typeof a.sourceDocumentId | SQL) => sql<boolean>`
    CASE WHEN ${d.sourceDocumentId} = ${document} THEN true ELSE EXISTS (
      SELECT 1 FROM ${ids} WHERE ${ids.sourceId} = ${d.sourceId}
        AND ${ids.sourceDocumentId} = ${document} AND ${ids.decisionId} = ${d.id}
    ) END`;
  const [binding] = await tx
    .select({
      sourceId: d.sourceId,
      exact:
        documentId === undefined
          ? sql<boolean>`false`
          : owns(sql`${documentId}`),
      // A publisher record attached to a different ruling must also stay
      // consistent with that ruling, even after its publisher id changes.
      dependency: sql<boolean | null>`(
      SELECT bool_or(other_record) FROM (
        SELECT (${a.sourceId} <> ${d.sourceId} OR NOT ${owns(a.sourceDocumentId)}) AS other_record
        FROM (
          SELECT ${d.id} AS host_id UNION ALL
          SELECT ${aliases.retiredDecisionId} FROM ${aliases}
          WHERE ${aliases.canonicalDecisionId} = ${d.id}
        ) hosts JOIN ${a} ON ${a.hostDecisionId} = hosts.host_id
        UNION ALL
        SELECT true FROM ${ids}
          JOIN ${a} ON ${a.sourceId} = ${ids.sourceId}
            AND ${a.sourceDocumentId} = ${ids.sourceDocumentId}
          WHERE ${ids.decisionId} = ${d.id} AND ${a.hostDecisionId} IS NOT NULL
            AND ${canonicalDecisionIdSql(a.hostDecisionId)} <> ${d.id}
      ) bindings
    )`,
    })
    .from(d)
    .where(where);
  return !binding || binding.dependency === null ? undefined : binding;
};

export type PublisherHostCheck = {
  declaration: HeldDecisionAttachment<string>;
  isSolePublisherHostTx: typeof isSolePublisherHostTx;
};

type RulingCheckOptions = {
  id: SafeId<"caseLawDecision">;
  binding:
    | NonNullable<Awaited<ReturnType<typeof attachmentBindingTx>>>
    | { where: SQL | undefined };
  stored: Parameters<typeof keepsRulingIdentity>[0];
  incoming: ObservedDecision["observed"];
  check: (PublisherHostCheck & { observation: ObservedDecision }) | undefined;
  sourceId: SafeId<"caseLawSource">;
  printedCaseNumber: string | undefined;
  decisionDate: string | null | undefined;
  replayCaseNumber: string | undefined;
};

// The identity pass checks before reserving any new publisher id. The row
// writer repeats the check under exclusive graph admission, closing the
// interval in which a competing host or another attachment could appear.
export const checkRulingWriteTx = async (
  tx: Transaction,
  {
    id,
    binding: candidate,
    stored,
    incoming,
    check,
    ...options
  }: RulingCheckOptions,
): Promise<"ordinary" | "conflict" | "correct-court"> => {
  if (keepsRulingIdentity(stored, incoming, options)) {
    return "ordinary";
  }
  const binding =
    "where" in candidate
      ? await attachmentBindingTx(
          tx,
          candidate.where,
          incoming.sourceDocumentId,
        )
      : candidate;
  if (!binding) {
    return "ordinary";
  }
  const { sourceId } = options;
  if (
    binding.dependency ||
    !binding.exact ||
    binding.sourceId !== sourceId ||
    !check ||
    check.declaration.recordKind === "companion" ||
    // Sanitization also projects a rejected publisher date to null. Only
    // an explicit refutation means the date was stated absent.
    (options.decisionDate === null &&
      !incoming.refutedFields?.includes("decisionDate")) ||
    !keepsRulingIdentity(stored, incoming, { ...options, mode: "own-court" })
  ) {
    return "conflict";
  }
  return (await check.isSolePublisherHostTx(tx, {
    id,
    sourceId,
    observation: check.observation,
    declaration: check.declaration,
  }))
    ? "correct-court"
    : "conflict";
};
