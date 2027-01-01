/**
 * Moves the comments written on list items (`legal_list_item_comments`) into
 * `comments`, where a list item's comments are read, as it is a task. One
 * statement adds a row and removes the one it came from: a row is in exactly
 * one of the tables, and a moved comment its author deletes later stays
 * deleted. Ids are kept.
 *
 * A comment whose mentions are still owed stays, as they read it here, also
 * from a server of the release before. The move is complete only once the old
 * table is empty, so a row left waiting, or written by that release, is
 * pending until a later pass moves it.
 */
import { panic } from "better-result";

import { isRecord } from "@/api/lib/type-guards";

import {
  createPendingRowBackfill,
  type PendingRowBackfillOptions,
} from "./pending-row-backfill";

const BATCH = 500;

const decodeId = (row: unknown): string =>
  isRecord(row) && typeof row["id"] === "string"
    ? row["id"]
    : panic("Invalid list comment row");

const MENTIONS_SENT = `NOT EXISTS (
  SELECT 1 FROM public.owed_work AS mentions
   WHERE mentions.kind = 'list_comment_mention'
     AND mentions.source_id = legal_list_item_comments.id)`;

export const createListCommentMove = ({
  batchSize = BATCH,
  ...options
}: PendingRowBackfillOptions = {}) =>
  createPendingRowBackfill(
    {
      name: "list-comments-into-comments",
      introducedBy: "20261226024042_comments",
      tableName: "legal_list_item_comments",
      pending: "true",
      reason: "comments on list items await their move into comments",
      batchSize,
      walk: { workspaceSized: true, needsIndexes: [] },
      // A moved row leaves the pending rows, so each batch takes the next
      // ones without a cursor.
      batch: async ({ tx, size, owed }) => {
        const moved = (
          await tx.query(
            `WITH picked AS (
               SELECT legal_list_item_comments.id
                 FROM public.legal_list_item_comments
                WHERE ${owed} AND ${MENTIONS_SENT}
                ORDER BY legal_list_item_comments.id
                LIMIT $1
             ),
             taken AS (
               DELETE FROM public.legal_list_item_comments
                USING picked
                WHERE legal_list_item_comments.id = picked.id
               RETURNING legal_list_item_comments.*
             )
             INSERT INTO public.comments
               (id, workspace_id, entity_id, body, author_id, created_at)
             SELECT id, workspace_id, item_entity_id, body, author_id, created_at
               FROM taken
             RETURNING id::text AS id`,
            [size],
          )
        ).map(decodeId);
        return { cursor: null, done: moved.length === 0, value: moved.length };
      },
    },
    options,
  );

export const LIST_COMMENT_MOVE = createListCommentMove();
