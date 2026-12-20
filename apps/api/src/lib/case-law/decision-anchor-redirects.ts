/**
 * The decision anchor redirects: where each block anchor a decision's
 * document no longer holds went. Written in the decision write's transaction
 * from the replaced and the new document (`planAnchorRedirects`), read by the
 * public redirect route. One owner for both sides.
 */

import { and, eq, inArray, sql } from "drizzle-orm";

import {
  DECISION_ANCHOR_REDIRECT,
  type DecisionAnchorRedirect,
} from "@stll/api-contract/case-law-anchor-redirects";
import {
  nextAnchorRedirects,
  planAnchorRedirects,
  type ReplacedBlockAnchor,
} from "@stll/legal-ast/anchor-redirects";
import type { CitationDocument } from "@stll/legal-ast/document-ast";

import { caseLawDecisionAnchorRedirects } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import { jsonbParameter } from "@/api/lib/db/incoming-rows";

type AnchorRedirectExecutor = Pick<Transaction, "execute" | "select">;

/** The redirects each of these decisions stores; none for one that has none. */
const readStoredRedirects = async (
  tx: AnchorRedirectExecutor,
  decisionIds: readonly SafeId<"caseLawDecision">[],
) => {
  const rows = await tx
    .select({
      decisionId: caseLawDecisionAnchorRedirects.decisionId,
      fromAnchor: caseLawDecisionAnchorRedirects.fromAnchor,
      toAnchor: caseLawDecisionAnchorRedirects.toAnchor,
    })
    .from(caseLawDecisionAnchorRedirects)
    .where(
      inArray(caseLawDecisionAnchorRedirects.decisionId, [...decisionIds]),
    );
  const stored = new Map(
    decisionIds.map((decisionId) => [
      decisionId,
      new Map<string, string | null>(),
    ]),
  );
  for (const { decisionId, fromAnchor, toAnchor } of rows) {
    stored.get(decisionId)?.set(fromAnchor, toAnchor);
  }
  return stored;
};

const sameRedirects = (
  left: ReadonlyMap<string, string | null>,
  right: ReadonlyMap<string, string | null>,
): boolean =>
  left.size === right.size &&
  [...left].every(([from, to]) => right.has(from) && right.get(from) === to);

type DecisionAnchorMoveOptions = {
  decisionId: SafeId<"caseLawDecision">;
  /** The anchors and words of the document this write replaced. */
  replaced: readonly ReplacedBlockAnchor[];
  /** The document this write stored. */
  current: CitationDocument;
};

/** Where a decision's anchors go when one document replaces another. */
export type DecisionAnchorMove = {
  decisionId: SafeId<"caseLawDecision">;
  /** Each replaced anchor the new document no longer has, and its successor. */
  step: ReadonlyMap<string, string | null>;
  currentAnchors: ReadonlySet<string>;
};

/** Read off the two documents alone, so a caller may plan it before its locks. */
export const planDecisionAnchorMove = ({
  decisionId,
  replaced,
  current,
}: DecisionAnchorMoveOptions): DecisionAnchorMove => ({
  decisionId,
  step: planAnchorRedirects(replaced, current),
  currentAnchors: new Set(current.allBlocks().map(({ anchorId }) => anchorId)),
});

/** Plan and write one decision's move ({@link writeDecisionAnchorMovesTx}). */
export const writeDecisionAnchorRedirectsTx = async (
  tx: AnchorRedirectExecutor,
  options: DecisionAnchorMoveOptions,
): Promise<void> => {
  await writeDecisionAnchorMovesTx(tx, [planDecisionAnchorMove(options)]);
};

/**
 * Record where the replaced documents' anchors went and carry the stored
 * redirects through this write: the same three statements for one decision
 * or a chunk of them. The caller holds the decisions' row locks, so writes of
 * one decision's redirects are serialized with its document.
 */
export const writeDecisionAnchorMovesTx = async (
  tx: AnchorRedirectExecutor,
  moves: readonly DecisionAnchorMove[],
): Promise<void> => {
  if (moves.length === 0) {
    return;
  }
  const stored = await readStoredRedirects(
    tx,
    moves.map(({ decisionId }) => decisionId),
  );
  const changed = moves.flatMap(({ decisionId, step, currentAnchors }) => {
    const before = stored.get(decisionId) ?? new Map<string, string | null>();
    const next = nextAnchorRedirects({ stored: before, step, currentAnchors });
    return sameRedirects(before, next) ? [] : [{ decisionId, next }];
  });
  if (changed.length === 0) {
    return;
  }
  // audit: skip — background case-law ingestion pipeline; public case-law data, not user actions
  await tx.execute(sql`
    DELETE FROM ${caseLawDecisionAnchorRedirects}
    WHERE ${inArray(
      caseLawDecisionAnchorRedirects.decisionId,
      changed.map(({ decisionId }) => decisionId),
    )}
  `);
  const rows = changed.flatMap(({ decisionId, next }) =>
    [...next].map(([fromAnchor, toAnchor]) => ({
      decisionId,
      fromAnchor,
      toAnchor,
    })),
  );
  if (rows.length === 0) {
    return;
  }
  // audit: skip — background case-law ingestion pipeline; public case-law data, not user actions
  await tx.execute(sql`
    INSERT INTO ${caseLawDecisionAnchorRedirects} (decision_id, from_anchor, to_anchor)
    SELECT redirect."decisionId", redirect."fromAnchor", redirect."toAnchor"
    FROM jsonb_to_recordset(${jsonbParameter(rows)})
      AS redirect("decisionId" uuid, "fromAnchor" text, "toAnchor" text)
  `);
};

/**
 * Add where each move's anchors went beside the redirects a decision already
 * has: one stored for the same anchor stands. The caller holds the decisions'
 * row locks.
 */
export const addDecisionAnchorMovesTx = async (
  tx: Pick<Transaction, "execute">,
  moves: readonly DecisionAnchorMove[],
): Promise<void> => {
  const moved = moves.flatMap(({ decisionId, step }) =>
    [...step].map(([fromAnchor, toAnchor]) => ({
      decisionId,
      fromAnchor,
      toAnchor,
    })),
  );
  if (moved.length === 0) {
    return;
  }
  // audit: skip — background case-law ingestion pipeline; public case-law data, not user actions
  await tx.execute(sql`
    INSERT INTO ${caseLawDecisionAnchorRedirects} (decision_id, from_anchor, to_anchor)
    SELECT redirect."decisionId", redirect."fromAnchor", redirect."toAnchor"
    FROM jsonb_to_recordset(${jsonbParameter(moved)})
      AS redirect("decisionId" uuid, "fromAnchor" text, "toAnchor" text)
    ON CONFLICT DO NOTHING
  `);
};

type ReadDecisionAnchorRedirectsOptions = {
  decisionId: SafeId<"caseLawDecision">;
  anchors: readonly string[];
};

/** What the stored redirects say about each asked anchor, in asked order. */
export const readDecisionAnchorRedirects = async (
  tx: CaseLawPublicReadTransaction,
  { decisionId, anchors }: ReadDecisionAnchorRedirectsOptions,
): Promise<{ anchor: string; redirect: DecisionAnchorRedirect }[]> => {
  const rows = await tx
    .select({
      fromAnchor: caseLawDecisionAnchorRedirects.fromAnchor,
      toAnchor: caseLawDecisionAnchorRedirects.toAnchor,
    })
    .from(caseLawDecisionAnchorRedirects)
    .where(
      and(
        eq(caseLawDecisionAnchorRedirects.decisionId, decisionId),
        sql`${caseLawDecisionAnchorRedirects.fromAnchor} IN (
          SELECT jsonb_array_elements_text(${JSON.stringify(anchors)}::text::jsonb)
        )`,
      ),
    );
  const found = new Map(
    rows.map(({ fromAnchor, toAnchor }) => [fromAnchor, toAnchor]),
  );
  return anchors.map((anchor) => {
    if (!found.has(anchor)) {
      return {
        anchor,
        redirect: { type: DECISION_ANCHOR_REDIRECT.NOT_REDIRECTED },
      };
    }
    const target = found.get(anchor) ?? null;
    return {
      anchor,
      redirect:
        target === null
          ? { type: DECISION_ANCHOR_REDIRECT.GONE }
          : { type: DECISION_ANCHOR_REDIRECT.MOVED, anchorId: target },
    };
  });
};
