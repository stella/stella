/**
 * Opening durable review runs for a whole matter.
 *
 * Running a playbook over a files table is one review per document, not one
 * review of a table: each document gets its own run, pinned to its own version
 * and content hash, carrying the playbook snapshot by value exactly as a
 * single-document review does. What differs is who executes them — see
 * `PlaybookRunProjection`.
 */

import { panic } from "better-result";
import { and, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { PlaybookRunProjection } from "@stll/api-contract";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import {
  documentReviewRuns,
  entities,
  fields,
  properties,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { readBounded, readCapped } from "@/api/lib/db/read-bounded";
import { NEUTRAL_PERSPECTIVE } from "@/api/lib/document-review/contract";
import {
  DOCUMENT_REVIEW_RUN_ACTIVE_STATUSES,
  DOCUMENT_REVIEW_RUN_EXECUTOR,
} from "@/api/lib/document-review/run-contract";
import type {
  DocumentReviewRunBasis,
  DocumentReviewRunExecutor,
  PinnedPlaybook,
} from "@/api/lib/document-review/run-contract";
import { planReviewRun } from "@/api/lib/document-review/run-plan";
import { LIMITS } from "@/api/lib/limits";
import { isTakenByDocTypeGate } from "@/api/lib/workflow/materialize-playbook-run";
import type { DocTypeGate } from "@/api/lib/workflow/materialize-playbook-run";
import { PLAYBOOK_RUN_PROJECTION } from "@/api/lib/workflow/playbook-run-projection";

/**
 * Documents one playbook run opens durable review runs for.
 *
 * A module constant rather than a `LIMITS` entry: `LIMITS` is served whole on
 * the workspace read, so every field added there is paid for on a hot route by
 * every client, and nothing outside this module needs this number.
 *
 * The bound is about how much one run may write, not about how many documents a
 * matter may hold: each run pins the playbook snapshot by value.
 */
export const PLAYBOOK_RUN_DOCUMENTS_MAX = 500;

type CreatedTableRun = {
  runId: SafeId<"documentReviewRun">;
  entityId: SafeId<"entity">;
};

export type CreatePlaybookTableRunsResult = {
  runs: CreatedTableRun[];
  /** Documents already holding an active review; a second one would spend
   *  twice and race the first to the same findings. */
  skippedActiveCount: number;
  skippedNotDocxCount: number;
  skippedUnclassifiedCount: number;
  skippedTypeMismatchCount: number;
  /** Documents past `PLAYBOOK_RUN_DOCUMENTS_MAX` that this run does not cover.
   *  Never silently zero: the caller reports or refuses. */
  uncoveredCount: number;
  /** The finding count every created run promises. */
  expectedFindingCount: number;
};

export type CreatePlaybookTableRunsArgs = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  playbook: PinnedPlaybook;
  /** Resolved document-type gate, or null for a workspace-wide playbook. */
  docTypeGate: DocTypeGate | null;
  projection: PlaybookRunProjection;
};

/** One DOCX document of the matter, pinned as the run will record it. */
type TargetDocument = {
  entityId: SafeId<"entity">;
  entityVersionId: SafeId<"entityVersion">;
  fileFieldId: SafeId<"field">;
  contentSha256: string;
};

type LoadTargetDocumentsOptions = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  docTypeGate: DocTypeGate | null;
  projection: PlaybookRunProjection;
};

const gate = alias(fields, "gate");
const gateValue = sql<string | null>`nullif(${gate.content}->>'value', '')`;

type ReadTakenTypeNamesOptions = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  docTypeGate: DocTypeGate;
};

/** The type names the matter's documents have that the gate takes, as they are
 *  spelled there: which names mean one type is decided in one place, not in
 *  the query. */
const readTakenTypeNames = async ({
  tx,
  workspaceId,
  docTypeGate,
}: ReadTakenTypeNamesOptions): Promise<string[]> => {
  const read = await readBounded(
    tx
      .selectDistinct({ name: gateValue })
      .from(gate)
      .innerJoin(entities, eq(entities.currentVersionId, gate.entityVersionId))
      .where(
        and(
          eq(gate.workspaceId, workspaceId),
          eq(gate.propertyId, docTypeGate.propertyId),
        ),
      ),
    LIMITS.entitiesCount,
  );
  if (read.type === "overflow") {
    return panic("A matter has more type names than documents", {
      cap: read.cap,
    });
  }
  return read.rows.flatMap(({ name }) =>
    name !== null && isTakenByDocTypeGate(docTypeGate, name) ? [name] : [],
  );
};

const loadTargetDocuments = async ({
  tx,
  workspaceId,
  docTypeGate,
  projection,
}: LoadTargetDocumentsOptions) => {
  const classification =
    docTypeGate === null
      ? sql`null`
      : sql`case
    when ${gateValue} is null then 'unclassified'
    when ${notInArray(gateValue, await readTakenTypeNames({ tx, workspaceId, docTypeGate }))} then 'mismatch'
    end`;

  // Materialized columns read only the system file column, so a run on any other
  // file would never receive its findings. The review worker reads the run's own
  // file, so it covers them all.
  const columnsReadCondition =
    projection === PLAYBOOK_RUN_PROJECTION.COLUMNS
      ? inArray(
          fields.propertyId,
          tx
            .select({ id: properties.id })
            .from(properties)
            .where(
              and(
                eq(properties.workspaceId, workspaceId),
                eq(properties.system, true),
              ),
            ),
        )
      : undefined;

  // The totals and the bounded selection must describe the same snapshot,
  // including when no document qualifies for a run.
  const candidates = tx.$with("candidates").as(
    tx
      .select({
        entityId: sql`${entities.id}`.mapWith(entities.id).as("entity_id"),
        createdAt: entities.createdAt,
        reason:
          sql`case when ${fields.content}->>'mimeType' is distinct from ${DOCX_MIME_TYPE}
        then 'not_docx' else ${classification} end`.as("reason"),
        entityVersionId: fields.entityVersionId,
        fileFieldId: fields.id,
        content: fields.content,
      })
      .from(entities)
      .innerJoin(
        fields,
        and(
          eq(fields.entityVersionId, entities.currentVersionId),
          eq(fields.workspaceId, workspaceId),
          columnsReadCondition,
          sql`${fields.content}->>'type' = 'file'`,
        ),
      )
      .leftJoin(
        gate,
        docTypeGate === null
          ? sql`false`
          : and(
              eq(gate.entityVersionId, entities.currentVersionId),
              eq(gate.workspaceId, workspaceId),
              eq(gate.propertyId, docTypeGate.propertyId),
            ),
      )
      .where(
        and(
          eq(entities.workspaceId, workspaceId),
          eq(entities.kind, "document"),
        ),
      ),
  );
  const totals = tx
    .select({
      skippedNotDocxCount:
        sql`count(*) filter (where ${candidates.reason} = 'not_docx')`
          .mapWith(Number)
          .as("not_docx"),
      skippedTypeMismatchCount:
        sql`count(*) filter (where ${candidates.reason} = 'mismatch')`
          .mapWith(Number)
          .as("mismatch"),
      skippedUnclassifiedCount:
        sql`count(*) filter (where ${candidates.reason} = 'unclassified')`
          .mapWith(Number)
          .as("unclassified"),
      uncoveredCount:
        sql`greatest(count(*) filter (where ${candidates.reason} is null) - ${PLAYBOOK_RUN_DOCUMENTS_MAX}, 0)`
          .mapWith(Number)
          .as("uncovered"),
    })
    .from(candidates)
    .as("totals");
  const targets = tx
    .select()
    .from(candidates)
    .where(isNull(candidates.reason))
    .as("targets");
  const query = tx
    .with(candidates)
    .select()
    .from(totals)
    .leftJoin(targets, sql`true`)
    .orderBy(targets.createdAt, targets.entityId, targets.fileFieldId);
  const read = await readCapped(query, PLAYBOOK_RUN_DOCUMENTS_MAX);
  const rows = read.type === "complete" ? read.rows : read.shown;
  const documents: TargetDocument[] = [];
  for (const { targets: row } of rows) {
    if (!row || row.content.type !== "file") {
      continue;
    }
    documents.push({
      entityId: row.entityId,
      entityVersionId: row.entityVersionId,
      fileFieldId: row.fileFieldId,
      contentSha256: row.content.sha256Hex,
    });
  }
  const counts =
    rows.at(0)?.totals ??
    panic("Missing document totals from ungrouped aggregate");
  if ((read.type === "partial") !== counts.uncoveredCount > 0) {
    panic("Document selection and coverage totals disagree");
  }
  return { covered: documents, counts };
};

export const createPlaybookTableRuns = async ({
  tx,
  workspaceId,
  organizationId,
  userId,
  playbook,
  docTypeGate,
  projection,
}: CreatePlaybookTableRunsArgs): Promise<CreatePlaybookTableRunsResult> => {
  // Under `columns` the property DAG carries the run, so it starts already
  // claimed and no job is enqueued for it. Under `none` the review worker owns
  // it, and it waits in `queued` for the job the caller enqueues. Which one it
  // is decides what the run can promise, so the executor is resolved before the
  // plan rather than after it.
  const startsClaimed = projection === PLAYBOOK_RUN_PROJECTION.COLUMNS;
  const executor: DocumentReviewRunExecutor = startsClaimed
    ? DOCUMENT_REVIEW_RUN_EXECUTOR.TABLE
    : DOCUMENT_REVIEW_RUN_EXECUTOR.WORKER;
  // A table run compares against the playbook alone: no reference document is
  // pinned, so there is no side for a comparison to be judged for.
  const basis: DocumentReviewRunBasis = {
    playbook,
    references: [],
    perspective: NEUTRAL_PERSPECTIVE,
  };
  const { expectedFindingCount } = planReviewRun({ basis, executor });
  if (expectedFindingCount === 0) {
    return {
      runs: [],
      skippedActiveCount: 0,
      uncoveredCount: 0,
      skippedNotDocxCount: 0,
      skippedUnclassifiedCount: 0,
      skippedTypeMismatchCount: 0,
      expectedFindingCount: 0,
    };
  }

  const { covered, counts } = await loadTargetDocuments({
    tx,
    workspaceId,
    docTypeGate,
    projection,
  });
  // The worker dispatcher refuses partial batches. An inserted queued run
  // would have no job and would block a later review of the same document.
  if (covered.length === 0 || (!startsClaimed && counts.uncoveredCount > 0)) {
    return {
      runs: [],
      skippedActiveCount: 0,
      ...counts,
      expectedFindingCount,
    };
  }

  const active = await tx
    .select({ entityId: documentReviewRuns.entityId })
    .from(documentReviewRuns)
    .where(
      and(
        eq(documentReviewRuns.workspaceId, workspaceId),
        inArray(
          documentReviewRuns.entityId,
          covered.map((document) => document.entityId),
        ),
        inArray(documentReviewRuns.status, [
          ...DOCUMENT_REVIEW_RUN_ACTIVE_STATUSES,
        ]),
      ),
    );
  const busyEntityIds = new Set(active.map((row) => row.entityId));

  const pending = covered.filter(
    (document) => !busyEntityIds.has(document.entityId),
  );
  if (pending.length === 0) {
    return {
      runs: [],
      skippedActiveCount: covered.length,
      ...counts,
      expectedFindingCount,
    };
  }

  const status = startsClaimed ? "running" : "queued";
  const startedAt = startsClaimed ? new Date() : null;

  const offered = pending.map((document) => ({
    runId: createSafeId<"documentReviewRun">(),
    entityId: document.entityId,
    fileFieldId: document.fileFieldId,
    entityVersionId: document.entityVersionId,
    contentSha256: document.contentSha256,
  }));

  // One statement for the whole matter, with the pinned snapshot bound once
  // instead of once per document. A row-per-document insert would ship the
  // playbook snapshot again for every document — the bytes the run pins by
  // value, multiplied by the size of the matter — so the documents ride in as a
  // five-column VALUES list and the constants are joined onto them.
  //
  // `::text::jsonb`, never a bare `::jsonb`: a bare cast fixes the bind
  // parameter's type, so the driver re-encodes the already-serialized string
  // and the column ends up holding a jsonb *string* instead of the object.
  const documentsPayload = JSON.stringify(
    offered.map((run) => ({
      id: run.runId,
      entity_id: run.entityId,
      file_field_id: run.fileFieldId,
      entity_version_id: run.entityVersionId,
      content_sha256: run.contentSha256,
    })),
  );

  // audit: skip — the caller audits the playbook run once.
  await tx.execute(sql`
    INSERT INTO ${documentReviewRuns} (
      id, organization_id, workspace_id, entity_id, file_field_id,
      entity_version_id, content_sha256, playbook_definition_id, basis,
      status, executor, total, requested_by, started_at
    )
    SELECT target.id,
           ${organizationId}::varchar,
           ${workspaceId}::uuid,
           target.entity_id,
           target.file_field_id,
           target.entity_version_id,
           target.content_sha256,
           ${playbook.definitionId}::uuid,
           ${JSON.stringify(basis)}::text::jsonb,
           ${status}::text,
           ${executor}::text,
           ${expectedFindingCount}::integer,
           ${userId}::text,
           ${startedAt}::timestamptz
      FROM jsonb_to_recordset(${documentsPayload}::text::jsonb)
        AS target(id uuid, entity_id uuid, file_field_id uuid, entity_version_id uuid, content_sha256 varchar)
    ON CONFLICT DO NOTHING`);

  // Read back what actually landed rather than assuming it was everything
  // offered: the active-run check above loses a race against a review started
  // in the same instant, the partial unique index catches it, and that loser
  // simply gets no run. A `RETURNING` clause would say the same thing, but the
  // two drivers in play disagree on the shape of a raw statement's result, so
  // the confirmation is a plain typed read.
  const created = await tx
    .select({
      runId: documentReviewRuns.id,
      entityId: documentReviewRuns.entityId,
    })
    .from(documentReviewRuns)
    .where(
      and(
        eq(documentReviewRuns.workspaceId, workspaceId),
        inArray(
          documentReviewRuns.id,
          offered.map((run) => run.runId),
        ),
      ),
    );

  return {
    runs: created,
    skippedActiveCount: covered.length - created.length,
    ...counts,
    expectedFindingCount,
  };
};
