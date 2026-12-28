import { and, eq, getColumns, sql } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";

import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import { hasDocumentBlocks } from "@stll/legal-ast/document-types";
import { sha256Hex } from "@stll/sha256/bun";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawDecisions as decisions, caseLawSources } from "@/api/db/schema";
import type { CaseLawRereadPriorState } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { DecisionRowWrite } from "@/api/handlers/case-law/ingestion/pipeline/decision-row-context";
import type { describeRowUpdateTx } from "@/api/handlers/case-law/ingestion/pipeline/decision-row-update";
import type { ProtectedReplacement } from "@/api/handlers/case-law/ingestion/pipeline/types";
import { loadableDecisionSql } from "@/api/lib/case-law/loadable-decision";
import { evaluateRereadGate } from "@/api/lib/case-law/reread-gate";
import { Stream } from "@/api/lib/case-law/reread-original-extract";
import { settleRereadItemTx } from "@/api/lib/case-law/reread-store";
import { decisionStateSql } from "@/api/lib/case-law/saved-decision-state";
import { lockPendingReplacementTx } from "@/api/lib/db/aggregate-lock";
import { corpusContentHash } from "@/api/lib/legal-search/corpus-content-hash";
import { decisionSections } from "@/api/lib/legal-search/decision-payload";
import { RAW_SOURCE_FAMILY } from "@/api/lib/legal-search/raw-source-family";
import { rawDocumentPayloadKey } from "@/api/lib/legal-search/raw-source-storage";

export const readerContextColumns = {
  sourceUrl: decisions.sourceUrl,
  documentUrl: decisions.documentUrl,
  contentType: decisions.sourceRawContentType,
  parserVersion: decisions.parserVersion,
  parsedOriginal: decisions.parsedSourceRawS3Key,
};
export const replacementIdentity = {
  id: decisions.id,
  caseNumber: decisions.caseNumber,
  caseNumberType: decisions.caseNumberType,
  court: decisions.court,
  courtId: decisions.courtId,
  country: decisions.country,
  language: decisions.language,
  sheetNumber: decisions.sheetNumber,
  decisionDate: decisions.decisionDate,
  decisionType: decisions.decisionType,
  ecli: decisions.ecli,
  sourceDocumentId: decisions.sourceDocumentId,
  sourceRawS3Key: decisions.sourceRawS3Key,
  contentHash: decisions.contentHash,
  textS3Key: decisions.textS3Key,
  normalizedS3Key: decisions.normalizedS3Key,
  astS3Key: decisions.astS3Key,
  redactedAt: decisions.redactedAt,
  retiredAt: decisions.retiredAt,
  withdrawnAt: decisions.textWithdrawnAt,
  metadata: decisions.metadata,
};

type Owner = Pick<DecisionRowWrite, "decisionId" | "sourceId">;
const verified = Symbol("verified replacement");
export type VerifiedReplacement = Pick<
  ProtectedReplacement,
  "item" | "gate"
> & {
  readonly [verified]: true;
};

/** Reproduce the verdict from owned bytes, without trusting a caller's verdict or hashes. */
export const verifyReplacementInput = (
  { gate, original, prior, item }: ProtectedReplacement,
  {
    sourceId,
    decisionId,
    sourceRawS3Key,
    input,
  }: Owner & { sourceRawS3Key: string; input: IngestionResult },
): VerifiedReplacement | null => {
  const { source, oldRow, newDoc, rawKey, rawHash } = gate.preconditions;
  if (
    oldRow.id !== decisionId ||
    oldRow.sourceRawS3Key !== sourceRawS3Key ||
    rawKey !== sourceRawS3Key ||
    sha256Hex(original) !== rawHash ||
    rawDocumentPayloadKey(
      { family: RAW_SOURCE_FAMILY.CASE_LAW, sourceId, documentId: decisionId },
      rawHash,
    ) !== rawKey ||
    input.rawHash !== rawHash ||
    input.sourceRawObjects !== undefined ||
    (input.sourceRaw !== undefined && sha256Hex(input.sourceRaw) !== rawHash) ||
    (input.sourceRawBytes !== undefined &&
      sha256Hex(input.sourceRawBytes) !== rawHash) ||
    !priorTextAgrees(prior) ||
    prior.ast === null ||
    !hasDocumentBlocks(prior.ast) ||
    corpusContentHash(prior) !== oldRow.contentHash ||
    !isDeepStrictEqual(prior.ast.blocks, oldRow.blocks)
  ) {
    return null;
  }
  const decision = evaluateRereadGate({
    source,
    oldRow,
    newDoc,
    rawKey,
    rawBytes: original,
  });
  // No references to caller-owned objects may outlive this synchronous check.
  return isDeepStrictEqual(gate, decision)
    ? { [verified]: true, item: { ...item }, gate: structuredClone(decision) }
    : null;
};

type Settlement = Parameters<typeof settleRereadItemTx>[1]["outcome"];

export const settleReplacementTx = async (
  tx: Transaction,
  item: ProtectedReplacement["item"],
  outcome: Settlement,
) => {
  if (!(await settleRereadItemTx(tx, { ...item, outcome }))) {
    tx.rollback();
  }
};

export const finishPendingReplacement = async (
  scopedDb: ScopedDb,
  owner: Owner & Pick<ProtectedReplacement, "item">,
) =>
  await scopedDb(async (tx) => {
    if (await lockPendingReplacementTx(tx, owner)) {
      await settleReplacementTx(tx, owner.item, { state: "moved" });
    }
  });

type Update = Awaited<ReturnType<typeof describeRowUpdateTx>>;
type Allowed = Extract<VerifiedReplacement["gate"], { type: "allow" }>;

export function priorTextAgrees({
  ast,
  text,
  sections,
}: ProtectedReplacement["prior"]) {
  const body = text?.replace(Stream.gaps, "");
  return (
    !!body &&
    !!ast &&
    hasDocumentBlocks(ast) &&
    ast.blocks
      .map((b) => b.plainText)
      .join("")
      .replace(Stream.gaps, "") === body &&
    sections
      ?.map((s) => (s.title ?? "") + s.text)
      .join("")
      .replace(Stream.gaps, "") === body
  );
}

export const payloadMismatch = (
  corpusPayload: ProtectedReplacement["prior"],
  gate: Allowed,
) => {
  const { newDoc } = gate.preconditions;
  const { ast, text, sections } = corpusPayload;
  if (text === null || !ast || !hasDocumentBlocks(ast)) {
    return "text";
  }
  // Fulltext stores the bodies. Check the printed characters independently
  // with the number fields and punctuation witnessed on the retained page.
  let visible = "";
  for (const [index, block] of ast.blocks.entries()) {
    const marker = gate.markers.get(index);
    const number = block.type === "paragraph" ? block.number : undefined;
    if (marker?.match(/\d+/u)?.at(0) !== number?.toString()) {
      return "number";
    }
    visible += (marker ?? "") + block.plainText.replace(Stream.gaps, "");
  }
  const expectedSections = decisionSections({ fulltext: text });
  if (sha256Hex(visible) !== gate.visibleHash) {
    return "marker";
  }
  if (
    !isDeepStrictEqual(ast.blocks, newDoc.blocks) ||
    text !==
      ast.blocks
        .map((block) => block.plainText)
        .join("\n\n")
        .replace(/\n{3,}/gu, "\n\n")
        .trim()
  ) {
    return "text";
  }
  if (
    !isDeepStrictEqual(
      sections,
      expectedSections.length ? expectedSections : null,
    )
  ) {
    return "sections";
  }
  return corpusContentHash(corpusPayload) === newDoc.contentHash
    ? null
    : "hash";
};
const matchesCorpus = (
  plan: DecisionRowWrite["plan"],
  set: Update["set"],
  gate: Allowed,
) => {
  const { ast, text, sections } = plan.corpusPayload;
  return (
    payloadMismatch(plan.corpusPayload, gate) === null &&
    plan.pendingMirrorPayload === null &&
    (plan.storedPayloadUnchanged ||
      ("fulltext" in set &&
        "sections" in set &&
        "documentAst" in set &&
        set.fulltext === text &&
        isDeepStrictEqual(set.sections, sections) &&
        isDeepStrictEqual(set.documentAst, ast)))
  );
};

const matchesWrittenPayload = (
  {
    plan,
    result,
    persistedSourceDocumentId,
    persistedDecisionDate,
  }: DecisionRowWrite,
  set: Update["set"],
  gate: Allowed,
) => {
  const { newDoc } = gate.preconditions;
  const { docketColumns } = plan;
  return (
    matchesCorpus(plan, set, gate) &&
    (!newDoc.textFields ||
      isDeepStrictEqual(result.textFields, newDoc.textFields)) &&
    docketColumns.caseNumber === newDoc.caseNumber &&
    docketColumns.caseNumberType === newDoc.caseNumberType &&
    result.court === newDoc.court &&
    (result.courtId ?? null) === newDoc.courtId &&
    result.country === newDoc.country &&
    result.language === newDoc.language &&
    (result.sheetNumber ?? null) === newDoc.sheetNumber &&
    (result.ecli ?? null) === newDoc.ecli &&
    (result.sourceDocumentId ?? null) === newDoc.sourceDocumentId &&
    (persistedSourceDocumentId ?? null) === newDoc.sourceDocumentId &&
    (persistedDecisionDate ?? null) === newDoc.decisionDate &&
    (result.decisionType ?? null) === newDoc.decisionType &&
    (newDoc.metadata?.["judge"] ?? null) === newDoc.judge &&
    isDeepStrictEqual(set.metadata, newDoc.metadata)
  );
};

/** describeRowUpdateTx already owns this decision FOR UPDATE and read its identifiers. */
export const admitReplacementTx = async (
  tx: Transaction,
  write: DecisionRowWrite,
  {
    replacement: { item, gate },
    set,
    replacedState,
  }: {
    replacement: VerifiedReplacement;
    set: Update["set"];
    replacedState: Update["replacedState"];
  },
): Promise<CaseLawRereadPriorState | null> => {
  const { sourceId, decisionId } = write;
  if (
    replacedState === null ||
    !(await lockPendingReplacementTx(tx, { sourceId, decisionId, item }))
  ) {
    return null;
  }
  // The main assignment, review extraction, mirror settlement and database
  // triggers all update this row. Bind every assignment to its schema column
  // and keep the whole preimage so later writes need no parallel field list.
  const columns = getColumns(decisions) satisfies Record<
    keyof typeof set,
    unknown
  >;
  const [row] = await tx
    .select({
      decisionState: sql<string>`${decisionStateSql(columns)}`,
      source: caseLawSources.adapterKey,
      sourceHash: decisions.sourceHash,
      reader: readerContextColumns,
      observationOrder: decisions.sourceObservationOrder,
      loadable: loadableDecisionSql(),
      identity: replacementIdentity,
    })
    .from(decisions)
    .innerJoin(caseLawSources, eq(caseLawSources.id, decisions.sourceId))
    .where(and(eq(decisions.id, decisionId), eq(decisions.sourceId, sourceId)))
    .limit(1);
  if (!row) {
    return null;
  }
  if (
    item.readerContext !== undefined &&
    JSON.stringify(row.reader) !== item.readerContext
  ) {
    return null;
  }
  const { identity } = row;
  const { textS3Key, normalizedS3Key, astS3Key } = identity;
  const judge = identity.metadata?.["judge"] ?? null;
  const { blocks: _blocks, ...expected } = gate.preconditions.oldRow;
  if (
    (row.reader.parsedOriginal !== null &&
      row.reader.parsedOriginal !== identity.sourceRawS3Key) ||
    row.source !== gate.preconditions.source ||
    row.sourceHash !== gate.preconditions.rawHash ||
    write.result.rawHash !== row.sourceHash ||
    write.rawArtifact.sourceRawS3Key !== identity.sourceRawS3Key ||
    !isDeepStrictEqual({ ...identity, judge }, expected) ||
    (judge !== null && typeof judge !== "string") ||
    !textS3Key ||
    !normalizedS3Key ||
    !astS3Key ||
    identity.redactedAt !== null ||
    identity.withdrawnAt !== null ||
    !row.loadable
  ) {
    return null;
  }
  switch (gate.type) {
    case "refuse":
      await settleReplacementTx(tx, item, {
        state: "refused",
        refusalReason: gate.reason,
      });
      return null;
    case "unchanged":
      await settleReplacementTx(tx, item, { state: "unchanged" });
      return null;
    case "allow":
      if (!matchesWrittenPayload(write, set, gate)) {
        return null;
      }
      break;
  }
  return {
    decisionState: row.decisionState,
    textS3Key,
    normalizedS3Key,
    astS3Key,
    sourceRawS3Key: identity.sourceRawS3Key,
    parsedSourceRawS3Key: row.reader.parsedOriginal,
    contentHash: identity.contentHash,
    caseNumber: identity.caseNumber,
    caseNumberType: identity.caseNumberType,
    court: identity.court,
    courtId: identity.courtId,
    ecli: identity.ecli,
    decisionDate: identity.decisionDate,
    decisionType: identity.decisionType,
    sourceDocumentId: identity.sourceDocumentId,
    judge,
    identifiers: replacedState.identifiers.map(({ type, value }) => ({
      type,
      value,
    })),
    parserVersion: row.reader.parserVersion,
    observationOrder: row.observationOrder?.toString() ?? null,
    newObservationOrder: write.observationOrder.toString(),
  };
};
