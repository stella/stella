import { panic, Result } from "better-result";
import { and, asc, count, eq } from "drizzle-orm";

import {
  MATTER_DEADLINE_LIMITS,
  MATTER_DEADLINE_REFUSAL_CODE,
  MATTER_DEADLINE_SOURCE_TYPE,
  MATTER_DEADLINE_STATUS,
  type MatterDeadline,
  type MatterDeadlineComputation,
  type MatterDeadlineProvision,
} from "@stll/api-contract/matter-deadlines";

import {
  abortableTx,
  abortTransaction,
  type SafeDb,
  type SafeDbError,
} from "@/api/db/safe-db";
import { matterDeadlines } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";
import { boundedAll } from "@/api/lib/db/bounded-all";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transitionBatch } from "@/api/lib/db/transitions";
import { loadCurrentExtractedContents } from "@/api/lib/document-content-provenance";
import { AGENDA_ITEM_KIND } from "@/api/lib/entity-constants";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { resolveMatterLinkProvisions } from "@/api/lib/legal-search/legislation-matter-link-provisions";
import type { LegislationReadDb } from "@/api/lib/legislation-public-read-db";
import { createTaskEntityHandler } from "@/api/lib/tasks/create-task-entity";
import type { TaskDeploymentFeatures } from "@/api/lib/tasks/deployment-features";
import { authorizedWorkspaceIds } from "@/api/lib/workspaces/authorized-workspace-ids";

import { computeMatterDeadline } from "./compute";
import { locateDeadlineQuote } from "./quote-span";
import type { ProposeMatterDeadlineInput } from "./schemas";
import { type MatterDeadlineRow, serializeMatterDeadline } from "./serialize";

type MatterScope = {
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

const COMPUTE_REFUSAL = {
  invalid_trigger_date: MATTER_DEADLINE_REFUSAL_CODE.triggerDateInvalid,
  date_outside_calendar: MATTER_DEADLINE_REFUSAL_CODE.dateOutsideCalendar,
  period_out_of_range: MATTER_DEADLINE_REFUSAL_CODE.periodOutOfRange,
} as const;

/** Count the period with the engine, or refuse with the next step to take. */
export const computeMatterDeadlineOrRefuse = (
  input: Parameters<typeof computeMatterDeadline>[0],
): Result<MatterDeadlineComputation, HandlerError> =>
  computeMatterDeadline(input).mapError(
    (failure) =>
      new HandlerError({
        status: 422,
        code: COMPUTE_REFUSAL[failure.code],
        message: failure.message,
        hint: failure.hint,
      }),
  );

/** The provision at the version applied, checked against the corpus. */
const resolveProvision = async (
  provision: NonNullable<ProposeMatterDeadlineInput["provision"]>,
  legislationDb: LegislationReadDb,
): Promise<Result<MatterDeadlineProvision, HandlerError>> => {
  const [resolution] = await resolveMatterLinkProvisions({
    items: [provision],
    legislationDb,
  });
  if (
    resolution?.status === "rejected" &&
    resolution.reason === "structure_unavailable"
  ) {
    return Result.err(
      new HandlerError({
        status: 422,
        code: MATTER_DEADLINE_REFUSAL_CODE.provisionUnchecked,
        message: `Provision ${provision.provisionId} of ${provision.statuteId} at ${provision.version} could not be checked: the stored version has no readable structure.`,
        hint: "Read the text with read_statute and propose the deadline without a provision.",
      }),
    );
  }
  if (resolution?.status !== "available") {
    return Result.err(
      new HandlerError({
        status: 422,
        code: MATTER_DEADLINE_REFUSAL_CODE.provisionNotFound,
        message: `Provision ${provision.provisionId} of ${provision.statuteId} is not in the legislation corpus at ${provision.version}.`,
        hint: "Find the provision with search_legislation and pass the statute id, provision id and version it returns, or propose the deadline without a provision.",
      }),
    );
  }
  return Result.ok({
    statuteId: resolution.item.statuteId,
    provisionId: resolution.item.provisionId,
    appliedVersion: resolution.item.version,
    jurisdiction: resolution.item.jurisdiction,
  });
};

type DocumentExcerpt = {
  entityId: SafeId<"entity">;
  versionId: SafeId<"entityVersion">;
  quote: string;
  span: { start: number; end: number };
};

/**
 * Find the quote in the document's current text and pin the version it was
 * found in. The quote is stored as it sits in that text, so a passage copied
 * across a line break reads back exactly as the document has it.
 */
const verifyExcerpt = async (
  scope: MatterScope,
  documentId: SafeId<"entity">,
  quote: string,
): Promise<Result<DocumentExcerpt, HandlerError | SafeDbError>> => {
  const loaded = await scope.safeDb(async (tx) => {
    const permitted = (
      await authorizedWorkspaceIds(tx, {
        organizationId: scope.organizationId,
        workspaceIds: [scope.workspaceId],
      })
    ).unwrap("The scoped workspace authorization read must succeed");
    const content = (
      await loadCurrentExtractedContents(tx, {
        entityIds: [documentId],
        organizationId: scope.organizationId,
        workspaceIds: permitted,
      })
    ).find(
      (row) =>
        row.entityId === documentId && row.workspaceId === scope.workspaceId,
    );
    if (content !== undefined || !permitted.includes(scope.workspaceId)) {
      return { content, pending: false };
    }
    // A document of this matter with no text yet (still being read, or a
    // file whose text cannot be read) is unavailable, not missing.
    const document = await tx.query.entities.findFirst({
      where: {
        id: documentId,
        workspaceId: scope.workspaceId,
        kind: "document",
      },
      columns: { id: true },
      with: { currentVersion: { columns: { deletedAt: true } } },
    });
    return {
      content,
      pending:
        document?.currentVersion !== undefined &&
        document.currentVersion !== null &&
        document.currentVersion.deletedAt === null,
    };
  });
  if (loaded.isErr()) {
    return Result.err(loaded.error);
  }
  const { content, pending } = loaded.value;
  if (content === undefined && pending) {
    return Result.err(
      new HandlerError({
        status: 409,
        code: MATTER_DEADLINE_REFUSAL_CODE.documentTextUnavailable,
        message: "The quoted document has no extracted text to quote.",
        hint: "Propose again once read_document shows the document's text; if it never does, give the deadline as a lawyer's instruction instead.",
      }),
    );
  }
  if (content === undefined) {
    return Result.err(
      new HandlerError({
        status: 404,
        code: MATTER_DEADLINE_REFUSAL_CODE.documentNotFound,
        message:
          "The quoted document is not a readable document of this matter.",
        hint: "Pass the id of a document in this matter (list_documents lists them), or give the deadline as a lawyer's instruction instead.",
      }),
    );
  }
  const span = locateDeadlineQuote(content.text, quote);
  if (span === null) {
    return Result.err(
      new HandlerError({
        status: 422,
        code: MATTER_DEADLINE_REFUSAL_CODE.quoteNotFound,
        message: "The quote is not in the document's current text.",
        hint: "Copy the passage that states the deadline word for word from read_document, then propose again.",
      }),
    );
  }
  return Result.ok({
    entityId: documentId,
    versionId: content.currentVersionId,
    quote: content.text.slice(span.start, span.end),
    span,
  });
};

/**
 * Record a computed deadline on the matter as a proposal. Nothing reaches
 * the matter's calendar until a member confirms it.
 */
export const proposeMatterDeadline = async (
  scope: MatterScope & {
    recordAuditEvent: AuditRecorder;
    legislationDb: LegislationReadDb;
    input: ProposeMatterDeadlineInput;
  },
): Promise<Result<MatterDeadline, HandlerError | SafeDbError>> => {
  const { input } = scope;
  const computation = computeMatterDeadlineOrRefuse(input);
  if (computation.isErr()) {
    return Result.err(computation.error);
  }
  let provision: MatterDeadlineProvision | null = null;
  if (input.provision !== undefined) {
    const resolved = await resolveProvision(
      input.provision,
      scope.legislationDb,
    );
    if (resolved.isErr()) {
      return Result.err(resolved.error);
    }
    provision = resolved.value;
  }
  let excerpt: DocumentExcerpt | null = null;
  if (input.source.type === MATTER_DEADLINE_SOURCE_TYPE.DOCUMENT_EXCERPT) {
    const verified = await verifyExcerpt(
      scope,
      input.source.documentId,
      input.source.quote,
    );
    if (verified.isErr()) {
      return Result.err(verified.error);
    }
    excerpt = verified.value;
  }
  const { value: computed } = computation;
  const id = createSafeId<"matterDeadline">();
  const written = await abortableTx(scope.safeDb, async (tx) => {
    // The matter row serializes proposals, so the count below sees every
    // committed sibling instead of racing one.
    await withAggregateLock({
      aggregate: "workspace",
      id: { id: scope.workspaceId, organizationId: scope.organizationId },
      mode: "update",
      tx,
    });
    const [held] = await tx
      .select({ total: count() })
      .from(matterDeadlines)
      .where(eq(matterDeadlines.workspaceId, scope.workspaceId));
    if ((held?.total ?? 0) >= MATTER_DEADLINE_LIMITS.perMatter) {
      return abortTransaction(
        new HandlerError({
          status: 409,
          code: MATTER_DEADLINE_REFUSAL_CODE.limitReached,
          message: `This matter holds ${MATTER_DEADLINE_LIMITS.perMatter} deadlines, the most it may.`,
          hint: "Every deadline stays on record, dismissed ones included; add further deadlines to the matter as tasks.",
        }),
      );
    }
    const [row] = await tx
      .insert(matterDeadlines)
      .values({
        id,
        workspaceId: scope.workspaceId,
        label: input.label,
        status: MATTER_DEADLINE_STATUS.PROPOSED,
        jurisdiction: computed.jurisdiction,
        triggerDate: computed.triggerDate,
        periodAmount: computed.period.amount,
        periodUnit: computed.period.unit,
        nominalEndDate: computed.nominalEndDate,
        computedDate: computed.computedDate,
        shifts: computed.shifts,
        ruleSource: computed.ruleSource,
        holidayCoverage: computed.holidayCoverage,
        provisionStatuteId: provision?.statuteId ?? null,
        provisionId: provision?.provisionId ?? null,
        provisionAppliedVersion: provision?.appliedVersion ?? null,
        provisionJurisdiction: provision?.jurisdiction ?? null,
        sourceType: input.source.type,
        sourceEntityId: excerpt?.entityId ?? null,
        sourceEntityVersionId: excerpt?.versionId ?? null,
        sourceQuote: excerpt?.quote ?? null,
        sourceQuoteStart: excerpt?.span.start ?? null,
        sourceQuoteEnd: excerpt?.span.end ?? null,
        sourceInstruction:
          input.source.type === MATTER_DEADLINE_SOURCE_TYPE.LAWYER_INSTRUCTION
            ? input.source.instruction
            : null,
        proposedByUserId: scope.userId,
      })
      .returning();
    const inserted = row ?? panic("Matter deadline insert returned no row");
    await scope.recordAuditEvent(
      tx,
      deadlineAuditEvent(scope.workspaceId, {
        action: AUDIT_ACTION.CREATE,
        before: null,
        after: inserted,
      }),
    );
    return inserted;
  });
  return written.map(serializeMatterDeadline);
};

const auditView = (row: MatterDeadlineRow) => ({
  id: row.id,
  label: row.label,
  status: row.status,
  computedDate: row.computedDate,
  sourceType: row.sourceType,
  taskEntityId: row.taskEntityId,
});

/** The audit event of one deadline change, recorded on its matter. */
const deadlineAuditEvent = (
  workspaceId: SafeId<"workspace">,
  change: {
    action: (typeof AUDIT_ACTION)["CREATE" | "UPDATE"];
    before: MatterDeadlineRow | null;
    after: MatterDeadlineRow;
  },
) => ({
  action: change.action,
  resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
  resourceId: workspaceId,
  changes: {
    matterDeadline: {
      old: change.before === null ? null : auditView(change.before),
      new: auditView(change.after),
    },
  },
});

const notFound = () =>
  new HandlerError({
    status: 404,
    code: MATTER_DEADLINE_REFUSAL_CODE.notFound,
    message: "Deadline not found",
    hint: "List the matter's deadlines to find its id.",
  });

const notProposed = (row: MatterDeadlineRow) =>
  new HandlerError({
    status: 409,
    code: MATTER_DEADLINE_REFUSAL_CODE.notProposed,
    message: `This deadline was already ${row.status}.`,
    hint: "Reload the matter's deadlines; propose it again if it still applies.",
  });

const inMatter = (
  workspaceId: SafeId<"workspace">,
  deadlineId: SafeId<"matterDeadline">,
) =>
  and(
    eq(matterDeadlines.id, deadlineId),
    eq(matterDeadlines.workspaceId, workspaceId),
  );

/** The proposal as read now, or the refusal to decide it. */
const readProposal = async (
  tx: Transaction,
  workspaceId: SafeId<"workspace">,
  deadlineId: SafeId<"matterDeadline">,
): Promise<MatterDeadlineRow> => {
  const [row] = await tx
    .select()
    .from(matterDeadlines)
    .where(inMatter(workspaceId, deadlineId));
  if (row === undefined) {
    return abortTransaction(notFound());
  }
  if (row.status !== MATTER_DEADLINE_STATUS.PROPOSED) {
    return abortTransaction(notProposed(row));
  }
  return row;
};

type Decision = {
  to:
    | typeof MATTER_DEADLINE_STATUS.CONFIRMED
    | typeof MATTER_DEADLINE_STATUS.DISMISSED;
  decidedByUserId: SafeId<"user">;
  decidedAt: Date;
  taskEntityId: SafeId<"entity"> | null;
};

/**
 * Decide a proposal only if it is still one, and audit the decision. The
 * transition checks the status in its own update, so a decision that
 * commits first makes this one lose instead of being overwritten.
 */
const decideProposal = async (
  tx: Transaction,
  scope: {
    workspaceId: SafeId<"workspace">;
    recordAuditEvent: AuditRecorder;
  },
  proposal: MatterDeadlineRow,
  { to, ...decided }: Decision,
): Promise<MatterDeadlineRow> => {
  const after: MatterDeadlineRow = { ...proposal, ...decided, status: to };
  const moved = await transitionBatch({
    tx,
    spec: TRANSITIONS.matterDeadlines,
    ids: [proposal.id],
    options: {
      from: [MATTER_DEADLINE_STATUS.PROPOSED],
      to,
      set: decided,
      guard: eq(matterDeadlines.workspaceId, scope.workspaceId),
    },
    recordTransitionAuditEvent: async (auditTx) => {
      await scope.recordAuditEvent(
        auditTx,
        deadlineAuditEvent(scope.workspaceId, {
          action: AUDIT_ACTION.UPDATE,
          before: proposal,
          after,
        }),
      );
    },
  });
  if (moved.length === 0) {
    const [current] = await tx
      .select()
      .from(matterDeadlines)
      .where(inMatter(scope.workspaceId, proposal.id));
    return abortTransaction(
      current === undefined ? notFound() : notProposed(current),
    );
  }
  return after;
};

const obligationDescription = (row: MatterDeadlineRow) =>
  `${row.label}: ${String(row.periodAmount)} ${row.periodUnit} from ${row.triggerDate} (${row.ruleSource})`;

/**
 * A member confirms a proposal: it is filed as the matter's deadline task,
 * which owns the live due date from then on, and the proposal records it.
 */
export const confirmMatterDeadline = async (
  scope: MatterScope & {
    recordAuditEvent: AuditRecorder;
    deadlineId: SafeId<"matterDeadline">;
    taskFeatures: TaskDeploymentFeatures;
  },
): Promise<
  Result<
    { deadline: MatterDeadline; taskEntityId: SafeId<"entity"> },
    HandlerError | SafeDbError
  >
> => {
  const taskEntityId = createSafeId<"entity">();
  const written = await abortableTx(scope.safeDb, async (tx) => {
    // Task creation takes the same matter fence; taking it first keeps one
    // lock order with proposals.
    await withAggregateLock({
      aggregate: "workspace",
      id: { id: scope.workspaceId, organizationId: scope.organizationId },
      mode: "update",
      tx,
    });
    const proposal = await readProposal(
      tx,
      scope.workspaceId,
      scope.deadlineId,
    );
    const task = await Result.gen(() =>
      createTaskEntityHandler({
        tx,
        workspaceId: scope.workspaceId,
        userId: scope.userId,
        recordAuditEvent: scope.recordAuditEvent,
        entityId: taskEntityId,
        body: {
          name: proposal.label,
          agendaKind: AGENDA_ITEM_KIND.DEADLINE,
          dueDate: proposal.computedDate,
        },
        features: scope.taskFeatures,
        ...(scope.taskFeatures.governedWorkflow
          ? {
              workObligationSource:
                proposal.sourceEntityId === null
                  ? {
                      type: "manual" as const,
                      description: obligationDescription(proposal),
                    }
                  : {
                      type: "document" as const,
                      description: obligationDescription(proposal),
                      entityId: proposal.sourceEntityId,
                    },
            }
          : {}),
      }),
    );
    if (task.isErr()) {
      return abortTransaction(task.error);
    }
    // A dismissal that commits first makes this lose, which rolls the task
    // back with it.
    return await decideProposal(tx, scope, proposal, {
      to: MATTER_DEADLINE_STATUS.CONFIRMED,
      decidedByUserId: scope.userId,
      decidedAt: new Date(),
      taskEntityId: task.value.entityId,
    });
  });
  return written.map((row) => ({
    deadline: serializeMatterDeadline(row),
    taskEntityId,
  }));
};

/** A member dismisses a proposal: it stays on record, never filed. */
export const dismissMatterDeadline = async (
  scope: MatterScope & {
    recordAuditEvent: AuditRecorder;
    deadlineId: SafeId<"matterDeadline">;
  },
): Promise<Result<MatterDeadline, HandlerError | SafeDbError>> => {
  const written = await abortableTx(scope.safeDb, async (tx) => {
    const proposal = await readProposal(
      tx,
      scope.workspaceId,
      scope.deadlineId,
    );
    return await decideProposal(tx, scope, proposal, {
      to: MATTER_DEADLINE_STATUS.DISMISSED,
      decidedByUserId: scope.userId,
      decidedAt: new Date(),
      taskEntityId: null,
    });
  });
  return written.map(serializeMatterDeadline);
};

/** Every deadline on the matter, soonest first. */
export const listMatterDeadlines = async ({
  safeDb,
  workspaceId,
}: Pick<MatterScope, "safeDb" | "workspaceId">): Promise<
  Result<MatterDeadline[], SafeDbError>
> =>
  (
    await safeDb(
      async (tx) =>
        await boundedAll({
          invariant:
            "MATTER_DEADLINE_LIMITS.perMatter, enforced by the propose operation",
          max: MATTER_DEADLINE_LIMITS.perMatter,
          table: "matter_deadlines",
          query: (limit) =>
            tx
              .select()
              .from(matterDeadlines)
              .where(eq(matterDeadlines.workspaceId, workspaceId))
              .orderBy(
                asc(matterDeadlines.computedDate),
                asc(matterDeadlines.id),
              )
              .limit(limit),
        }),
    )
  ).map((rows) => rows.map(serializeMatterDeadline));
