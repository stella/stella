import { panic, Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  CORRESPONDENCE_SOURCE_CHANGED_CODE,
  type ParsedCorrespondence,
} from "@stll/api-contract/correspondence";
import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";

import {
  correspondence,
  correspondenceAttachments,
  correspondenceSources,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { announceCorrespondenceChanged } from "@/api/lib/email/correspondence/realtime";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { sanitizeEmailBodyHtml } from "@/api/lib/files/email-to-html";

type DeliveredCorrespondenceKeyOptions = Pick<
  Extract<ParsedCorrespondence, { source: "delivery" }>,
  "intake" | "messageId" | "contentHash"
>;

/** The key a delivered email's record has in its matter. */
export const deliveredCorrespondenceKey = ({
  intake,
  messageId,
  contentHash,
}: DeliveredCorrespondenceKeyOptions) =>
  hashSha256Hex(
    JSON.stringify([intake, messageId?.trim() ?? null, contentHash]),
  );

// The system issues a data-box message ID once, so every file of one message
// converges on one record in the matter.
//
// For email, the source is part of the key: a delivered message and an
// uploaded file of the same message stay separate records. Each email file is
// its own record, so deleting one copy never removes another file's record.
// A certified email file is keyed the same way: a transport envelope and the
// receipts about it are separate provider messages.
const correspondenceDedupKey = (parsed: ParsedCorrespondence) => {
  if (parsed.channel === "data_box") {
    return hashSha256Hex(
      JSON.stringify([parsed.channel, parsed.dataBox.messageId]),
    );
  }
  switch (parsed.source) {
    case "delivery":
      return deliveredCorrespondenceKey(parsed);
    case "upload":
      return hashSha256Hex(
        JSON.stringify([parsed.source, parsed.sourceEntityId]),
      );
    default:
      parsed satisfies never;
      return panic("Unhandled correspondence source");
  }
};

const provenanceColumns = (parsed: ParsedCorrespondence) => {
  switch (parsed.source) {
    case "delivery":
      return {
        source: parsed.source,
        sourceEntityId: null,
        intake: parsed.intake,
        authenticatedSenderAddress: parsed.authenticatedSender.address,
        originalSignature: parsed.originalSignature,
        spf: parsed.authenticatedSender.spf,
        dkim: parsed.authenticatedSender.dkim,
        dmarc: parsed.authenticatedSender.dmarc,
        alignedIdentifier: parsed.authenticatedSender.alignedIdentifier,
      };
    case "upload":
      return {
        source: parsed.source,
        sourceEntityId: parsed.sourceEntityId,
        intake: null,
        authenticatedSenderAddress: null,
        originalSignature: parsed.originalSignature,
        spf: null,
        dkim: null,
        dmarc: null,
        alignedIdentifier: null,
      };
    default:
      parsed satisfies never;
      return panic("Unhandled correspondence source");
  }
};

type DerivedContent = Omit<
  typeof correspondence.$inferSelect,
  | "id"
  | "organizationId"
  | "workspaceId"
  | "entityFeatureGate"
  | "handlingState"
  | "assigneeId"
  | "createdAt"
  | "updatedAt"
  // Import provenance belongs to the correspondence import contract; content
  // derived from a delivered or uploaded message never sets or clears it.
  | "externalSource"
  | "externalId"
  | "externalChangeKey"
  | "importedAt"
>;

/**
 * Explicitly excludes workflow state, filing history, record identity and
 * import provenance.
 */
export const prepareCorrespondenceContent = (parsed: ParsedCorrespondence) =>
  ({
    direction: parsed.direction,
    channel: parsed.channel,
    ...provenanceColumns(parsed),
    messageId: parsed.messageId,
    dataBox: parsed.dataBox,
    certifiedEmail: parsed.certifiedEmail,
    contentHash: parsed.contentHash,
    dedupKey: correspondenceDedupKey(parsed),
    from: parsed.from,
    to: parsed.to,
    cc: parsed.cc,
    subject: parsed.subject,
    sentAt: parsed.sentAt === null ? null : new Date(parsed.sentAt),
    receivedAt: new Date(parsed.receivedAt),
    inReplyTo: parsed.inReplyTo,
    references: parsed.references,
    bodyText: parsed.bodyText,
    bodyHtml:
      parsed.bodyHtml === null ? null : sanitizeEmailBodyHtml(parsed.bodyHtml),
  }) satisfies DerivedContent;

type PersistContentOptions = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  content: ReturnType<typeof prepareCorrespondenceContent>;
  recordAuditEvent: AuditRecorder;
};

type FindSourceContentOptions = Pick<
  PersistContentOptions,
  "organizationId" | "workspaceId" | "content"
> & { tx: Pick<Transaction, "select"> };

const findSourceContent = async ({
  tx,
  organizationId,
  workspaceId,
  content,
}: FindSourceContentOptions) =>
  content.sourceEntityId === null
    ? []
    : await tx
        .select({
          id: correspondence.id,
          contentHash: correspondence.contentHash,
          dedupKey: correspondence.dedupKey,
        })
        .from(correspondenceSources)
        .innerJoin(
          correspondence,
          and(
            eq(correspondence.id, correspondenceSources.correspondenceId),
            eq(correspondence.workspaceId, correspondenceSources.workspaceId),
            eq(
              correspondence.organizationId,
              correspondenceSources.organizationId,
            ),
          ),
        )
        .where(
          and(
            eq(correspondenceSources.organizationId, organizationId),
            eq(correspondenceSources.workspaceId, workspaceId),
            eq(correspondenceSources.entityId, content.sourceEntityId),
          ),
        )
        .unionAll(
          tx
            .select({
              id: correspondence.id,
              contentHash: correspondence.contentHash,
              dedupKey: correspondence.dedupKey,
            })
            .from(correspondence)
            .where(
              and(
                eq(correspondence.organizationId, organizationId),
                eq(correspondence.workspaceId, workspaceId),
                eq(correspondence.sourceEntityId, content.sourceEntityId),
              ),
            ),
        )
        .limit(1);

type SourceLifetimeReadOptions = {
  tx: Pick<Transaction, "execute">;
  workspaceId: SafeId<"workspace">;
  sourceEntityId: SafeId<"entity">;
};

const sourceHasOtherCopies = async ({
  tx,
  workspaceId,
  sourceEntityId,
}: SourceLifetimeReadOptions) => {
  const rows = executedRows(
    await tx.execute(sql`
      SELECT public.correspondence_has_other_sources(${workspaceId}, ${sourceEntityId}) AS has_other_sources
    `),
  );
  return v.parse(
    v.object({ has_other_sources: v.nullable(v.boolean()) }),
    rows.at(0),
  ).has_other_sources;
};

type LockSourceContentOptions = FindSourceContentOptions & {
  tx: Pick<Transaction, "select" | "execute">;
};

const sourceConflict = () =>
  new HandlerError({
    status: 409,
    code: CORRESPONDENCE_SOURCE_CHANGED_CODE,
    message: "The source update conflicts with another correspondence record",
  });

/**
 * The record this file backs, locked before its source set is read. Removing
 * another copy transitions the same record under this row lock (its trigger
 * locks the record after the deleted file), so the survivor decision below
 * never reads a source set that a concurrent removal or re-filing is changing.
 */
const lockSourceContent = async (options: LockSourceContentOptions) => {
  const { tx, workspaceId } = options;
  const [candidate] = await findSourceContent(options);
  if (candidate === undefined) {
    return Result.ok(undefined);
  }
  const record = await withAggregateLock({
    tx,
    aggregate: "correspondence",
    id: { id: candidate.id, workspaceId },
    mode: "update",
  });
  switch (record.status) {
    case "locked":
    case "missing":
      break;
    case "busy":
      return Result.err(record.error);
    default:
      record satisfies never;
      return panic("Unhandled correspondence record lock");
  }
  // Read again under the lock: a removal committed while this waited may have
  // moved the record to this file or left this file without a record.
  const [current] = await findSourceContent(options);
  if (
    current !== undefined &&
    (record.status !== "locked" || current.id !== candidate.id)
  ) {
    return Result.err(sourceConflict());
  }
  return Result.ok(current);
};

type PlanContentOptions = LockSourceContentOptions & {
  readSourceLifetime: () => Promise<boolean | null>;
};

/** Only reads and the source record's lock happen before the target is admitted. */
const planCorrespondenceContent = async (options: PlanContentOptions) => {
  const { tx, organizationId, workspaceId, content } = options;
  const locked = await lockSourceContent(options);
  if (locked.isErr()) {
    return Result.err(locked.error);
  }
  const previous = locked.value;
  const [target] = await tx
    .select({ id: correspondence.id, contentHash: correspondence.contentHash })
    .from(correspondence)
    .where(
      and(
        eq(correspondence.organizationId, organizationId),
        eq(correspondence.workspaceId, workspaceId),
        eq(correspondence.dedupKey, content.dedupKey),
      ),
    )
    .limit(1);
  if (
    target !== undefined &&
    target.id !== previous?.id &&
    target.contentHash !== content.contentHash
  ) {
    return Result.ok({ type: "invalid_content" as const });
  }
  const hasOtherSources =
    previous !== undefined &&
    content.sourceEntityId !== null &&
    (previous.contentHash !== content.contentHash ||
      previous.dedupKey !== content.dedupKey)
      ? await options.readSourceLifetime()
      : false;
  if (hasOtherSources === null) {
    return Result.ok({ type: "invalid_content" as const });
  }
  if (
    previous !== undefined &&
    hasOtherSources &&
    previous.dedupKey === content.dedupKey &&
    previous.contentHash !== content.contentHash
  ) {
    return Result.ok({ type: "invalid_content" as const });
  }
  if (
    previous !== undefined &&
    !hasOtherSources &&
    target !== undefined &&
    target.id !== previous.id
  ) {
    return Result.err(sourceConflict());
  }
  return Result.ok({
    type: "ready" as const,
    previous,
    target,
    hasOtherSources,
  });
};

/**
 * The caller holds the matter and current source generation through this
 * write; the record this source backs is locked here before its source set is
 * read.
 */
const writeCorrespondenceContent = async ({
  tx,
  organizationId,
  workspaceId,
  content,
  recordAuditEvent,
}: PersistContentOptions) => {
  const planned = await planCorrespondenceContent({
    tx,
    organizationId,
    workspaceId,
    content,
    readSourceLifetime: async () => {
      if (content.sourceEntityId === null) {
        return panic("A delivered message has no uploaded source lifetime");
      }
      return await sourceHasOtherCopies({
        tx,
        workspaceId,
        sourceEntityId: content.sourceEntityId,
      });
    },
  });
  if (planned.isErr()) {
    return Result.err(planned.error);
  }
  const plan = planned.value;
  if (plan.type === "invalid_content") {
    return Result.ok({ status: "invalid_content" as const });
  }
  let previous = plan.previous;
  if (
    previous !== undefined &&
    plan.hasOtherSources &&
    content.sourceEntityId !== null
  ) {
    // The remaining copies still own their original message and workflow.
    // Admission above also checked a matching target before this unlink.
    await tx
      .delete(correspondenceSources)
      .where(
        and(
          eq(correspondenceSources.organizationId, organizationId),
          eq(correspondenceSources.workspaceId, workspaceId),
          eq(correspondenceSources.correspondenceId, previous.id),
          eq(correspondenceSources.entityId, content.sourceEntityId),
        ),
      );
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.CORRESPONDENCE,
      resourceId: previous.id,
      workspaceId,
      metadata: { sourceRemoved: true },
    });
    previous = undefined;
  }
  if (previous !== undefined) {
    const refreshed =
      previous.contentHash !== content.contentHash ||
      previous.dedupKey !== content.dedupKey;
    if (refreshed) {
      await tx
        .update(correspondence)
        .set({
          direction: content.direction,
          channel: content.channel,
          source: content.source,
          sourceEntityId: content.sourceEntityId,
          intake: content.intake,
          authenticatedSenderAddress: content.authenticatedSenderAddress,
          originalSignature: content.originalSignature,
          messageId: content.messageId,
          dataBox: content.dataBox,
          certifiedEmail: content.certifiedEmail,
          contentHash: content.contentHash,
          dedupKey: content.dedupKey,
          from: content.from,
          to: content.to,
          cc: content.cc,
          subject: content.subject,
          sentAt: content.sentAt,
          receivedAt: content.receivedAt,
          inReplyTo: content.inReplyTo,
          references: content.references,
          bodyText: content.bodyText,
          bodyHtml: content.bodyHtml,
          spf: content.spf,
          dkim: content.dkim,
          dmarc: content.dmarc,
          alignedIdentifier: content.alignedIdentifier,
          updatedAt: new Date(),
        } satisfies DerivedContent & { updatedAt: Date })
        .where(
          and(
            eq(correspondence.id, previous.id),
            eq(correspondence.workspaceId, workspaceId),
            eq(correspondence.organizationId, organizationId),
          ),
        );
      // These links describe the parsed generation; the matter documents and
      // their user-authored metadata/annotations remain independent entities.
      await tx
        .delete(correspondenceAttachments)
        .where(
          and(
            eq(correspondenceAttachments.correspondenceId, previous.id),
            eq(correspondenceAttachments.workspaceId, workspaceId),
            eq(correspondenceAttachments.organizationId, organizationId),
          ),
        );
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.CORRESPONDENCE,
        resourceId: previous.id,
        workspaceId,
        metadata: { subject: content.subject, contentRefreshed: true },
      });
    }
    return Result.ok({
      id: previous.id,
      contentHash: content.contentHash,
      status: refreshed ? ("refreshed" as const) : ("existing" as const),
    });
  }
  if (plan.target !== undefined) {
    return Result.ok({
      id: plan.target.id,
      contentHash: plan.target.contentHash,
      status: "existing" as const,
    });
  }
  const [inserted] = await tx
    .insert(correspondence)
    .values({ ...content, organizationId, workspaceId })
    .onConflictDoNothing({
      target: [correspondence.workspaceId, correspondence.dedupKey],
    })
    .returning({ id: correspondence.id });
  if (inserted !== undefined) {
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.CREATE,
      resourceType: AUDIT_RESOURCE_TYPE.CORRESPONDENCE,
      resourceId: inserted.id,
      workspaceId,
      metadata: { subject: content.subject },
    });
    return Result.ok({
      id: inserted.id,
      contentHash: content.contentHash,
      status: "created" as const,
    });
  }
  // A concurrent filing of the same message committed the record after this
  // plan read none; the unique key waited for it, so this read sees it.
  const [winner] = await tx
    .select({ id: correspondence.id, contentHash: correspondence.contentHash })
    .from(correspondence)
    .where(
      and(
        eq(correspondence.organizationId, organizationId),
        eq(correspondence.workspaceId, workspaceId),
        eq(correspondence.dedupKey, content.dedupKey),
      ),
    )
    .limit(1);
  if (winner === undefined) {
    return Result.err(
      new HandlerError({
        status: 409,
        code: CORRESPONDENCE_SOURCE_CHANGED_CODE,
        message: "The filing conflicts with another correspondence record",
      }),
    );
  }
  if (winner.contentHash !== content.contentHash) {
    return Result.ok({ status: "invalid_content" as const });
  }
  return Result.ok({
    id: winner.id,
    contentHash: winner.contentHash,
    status: "existing" as const,
  });
};

/**
 * The one writer of filed content, whichever way a message arrives, so every
 * filing also reaches the open views of its matter. An existing record counts
 * too: its caller may add a filer or a source to it in this transaction.
 */
export const persistCorrespondenceContent = async (
  options: PersistContentOptions,
) => {
  const written = await writeCorrespondenceContent(options);
  if (written.isOk() && written.value.status !== "invalid_content") {
    announceCorrespondenceChanged(options.workspaceId);
  }
  return written;
};
