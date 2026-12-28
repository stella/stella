import { Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";

import {
  SETTING_ORGANIZATION_ID,
  SETTING_USER_ID,
  SETTING_WORKSPACE_ACCESS_MODE,
  SETTING_WORKSPACE_IDS,
  stella,
  WORKSPACE_ACCESS_MODE,
} from "@/api/db/rls";
import {
  correspondence,
  matterInboundAddresses,
  workspaces,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { transactionRole } from "@/api/lib/db/aggregate-lock";
import { announceCorrespondenceChanged } from "@/api/lib/email/correspondence/realtime";
import {
  evaluateInboundAcceptance,
  type InboundFiler,
} from "@/api/lib/email/inbound/acceptance";
import {
  closeInboundDrop,
  inboundNoticeKey,
  recordInboundDrop,
} from "@/api/lib/email/inbound/drop-log";
import {
  type InboundDeliveryOutcome,
  type InboundDeliveryStore,
  InboundPersistenceError,
  type PersistInboundDeliveryOptions,
} from "@/api/lib/email/inbound/ingest";
import type { InboundRefusalNotices } from "@/api/lib/email/inbound/refusal-notice";
import {
  type InboundTransaction,
  lookupInboundPrimaryAccount,
  resolveInboundSender,
} from "@/api/lib/email/inbound/sender";
import {
  brandDerivedCorrespondenceDropId,
  brandNullablePersistedUserId,
} from "@/api/lib/safe-id-boundaries";

export type FileInboundCandidateOptions<
  TTransaction extends InboundTransaction,
> = {
  tx: TTransaction;
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
  filer: InboundFiler;
  delivery: Extract<
    PersistInboundDeliveryOptions["delivery"],
    { status: "candidate" }
  >;
};

type CreateInboundStoreOptions<TTransaction extends InboundTransaction> = {
  database: {
    transaction: <TResult>(
      work: (tx: TTransaction) => Promise<TResult>,
    ) => Promise<TResult>;
  };
  fileCandidate: (
    options: FileInboundCandidateOptions<TTransaction>,
  ) => Promise<
    Result<
      Extract<InboundDeliveryOutcome, { status: "filed" | "duplicate" }>,
      InboundPersistenceError
    >
  >;
  /** Told only of an email whose sender may file into the matter. */
  notices: InboundRefusalNotices<TTransaction>;
};

type IsRecordFiledOptions = {
  tx: InboundTransaction;
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
  recordKey: string;
};

const isRecordFiled = async ({
  tx,
  workspaceId,
  organizationId,
  recordKey,
}: IsRecordFiledOptions) => {
  const records = await tx
    .select({ id: correspondence.id })
    .from(correspondence)
    .where(
      and(
        eq(correspondence.workspaceId, workspaceId),
        eq(correspondence.organizationId, organizationId),
        eq(correspondence.dedupKey, recordKey),
      ),
    )
    .limit(1);
  return records.length > 0;
};

type SettleUnfiledEmailOptions<TTransaction extends InboundTransaction> = {
  tx: TTransaction;
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
  filer: InboundFiler;
  addressCreatedBy: SafeId<"user"> | null;
  leadUserId: SafeId<"user"> | null;
  delivery: Extract<
    PersistInboundDeliveryOptions["delivery"],
    { status: "refused" | "unchecked" }
  >;
  dropId: SafeId<"correspondenceDropLog">;
  receivedAt: string;
  notices: InboundRefusalNotices<TTransaction>;
};

/** Lists an email its sender could have filed, and tells one person of it. */
const settleUnfiledEmail = async <TTransaction extends InboundTransaction>({
  delivery,
  dropId,
  receivedAt,
  notices,
  ...people
}: SettleUnfiledEmailOptions<TTransaction>): Promise<InboundDeliveryOutcome> => {
  const { tx, workspaceId, organizationId, filer } = people;
  // An earlier attempt filed it and still owes it attachments: it is no refused
  // email, and only this message can complete it. Known only here, past the
  // sender check, so that nobody else can have a message kept by sending a
  // filed one again.
  if (
    delivery.recordKey !== null &&
    (await isRecordFiled({
      tx,
      workspaceId,
      organizationId,
      recordKey: delivery.recordKey,
    }))
  ) {
    return { status: "kept" };
  }
  const noticeKey = inboundNoticeKey({ workspaceId, filer, receivedAt });
  const { isUntold } = await recordInboundDrop({
    tx,
    dropId,
    workspaceId,
    organizationId,
    sender: delivery.sender,
    receivedAt,
    reason:
      delivery.status === "refused" ? delivery.reason : "check_unavailable",
    attachmentName: delivery.attachmentName,
    noticeKey,
  });
  announceCorrespondenceChanged(workspaceId);
  if (isUntold) {
    await notices.tell({ ...people, dropId, noticeKey });
  }
  return delivery.status === "refused"
    ? { status: "dropped", reason: delivery.reason }
    : { status: "kept" };
};

// Only the receiving worker owns this connection. A token resolves its tenant;
// no HTTP or MCP caller can supply a workspace or organization to this store.
export const createInboundMailStore =
  <TTransaction extends InboundTransaction>({
    database,
    fileCandidate,
    notices,
  }: CreateInboundStoreOptions<TTransaction>): InboundDeliveryStore =>
  async ({ token, deliveryKey, receivedAt, delivery }) => {
    const aborted: { error: InboundPersistenceError | null } = { error: null };
    return await Result.tryPromise({
      try: async () =>
        await database.transaction(
          async (tx): Promise<InboundDeliveryOutcome> => {
            await tx.execute(
              sql`select set_config('app.inbound_token', ${token}, true)`,
            );
            const hints = await tx
              .select({
                workspaceId: matterInboundAddresses.workspaceId,
                organizationId: matterInboundAddresses.organizationId,
              })
              .from(matterInboundAddresses)
              .where(eq(matterInboundAddresses.token, token))
              .limit(1);
            const hint = hints.at(0);
            if (!hint) {
              return { status: "dropped", reason: "unknown_recipient" };
            }
            const primaryUserId =
              delivery.status === "drop" || delivery.status === "unverified"
                ? null
                : await lookupInboundPrimaryAccount({
                    tx,
                    organizationId: hint.organizationId,
                    sender: delivery.sender,
                  });
            const setMatterContext = async () => {
              await tx.execute(sql`select
          ${transactionRole(tx, stella.name)},
          set_config(${SETTING_USER_ID}, '', true),
          set_config(${SETTING_ORGANIZATION_ID}, ${hint.organizationId}, true),
          set_config(${SETTING_WORKSPACE_ACCESS_MODE}, ${WORKSPACE_ACCESS_MODE.explicit}, true),
          set_config(${SETTING_WORKSPACE_IDS}, ${`{${hint.workspaceId}}`}, true)`);
            };
            await setMatterContext();
            const matters = await tx
              .select({
                id: workspaces.id,
                organizationId: workspaces.organizationId,
                status: workspaces.status,
                leadUserId: workspaces.leadUserId,
              })
              .from(workspaces)
              .where(
                and(
                  eq(workspaces.id, hint.workspaceId),
                  eq(workspaces.organizationId, hint.organizationId),
                ),
              )
              .limit(1)
              .for("update");
            const matter = matters.at(0);
            if (!matter) {
              return { status: "dropped", reason: "unknown_recipient" };
            }
            const addresses = await tx
              .select({
                revokedAt: matterInboundAddresses.revokedAt,
                createdBy: matterInboundAddresses.createdBy,
              })
              .from(matterInboundAddresses)
              .where(
                and(
                  eq(matterInboundAddresses.workspaceId, matter.id),
                  eq(
                    matterInboundAddresses.organizationId,
                    matter.organizationId,
                  ),
                  eq(matterInboundAddresses.token, token),
                ),
              )
              .limit(1)
              .for("update");
            const address = addresses.at(0);
            if (!address) {
              return { status: "dropped", reason: "unknown_recipient" };
            }
            const dropId = brandDerivedCorrespondenceDropId(
              matter.id,
              deliveryKey,
            );
            const listed = {
              tx,
              dropId,
              workspaceId: matter.id,
              organizationId: matter.organizationId,
              sender: delivery.sender,
              receivedAt,
            };
            const drop = async (
              reason: Extract<
                InboundDeliveryOutcome,
                { status: "dropped" }
              >["reason"],
            ) => {
              await recordInboundDrop({
                ...listed,
                reason,
                attachmentName: null,
                noticeKey: null,
              });
              announceCorrespondenceChanged(matter.id);
              return { status: "dropped", reason } as const;
            };
            if (address.revokedAt || matter.status !== "active") {
              return await drop("revoked_address");
            }
            if (delivery.status === "drop") {
              return await drop(delivery.reason);
            }
            if (delivery.status === "unverified") {
              await recordInboundDrop({
                ...listed,
                reason: "check_unavailable",
                attachmentName: null,
                noticeKey: null,
              });
              announceCorrespondenceChanged(matter.id);
              return { status: "kept" };
            }
            const membership = await resolveInboundSender({
              tx,
              primaryUserId,
              workspaceId: matter.id,
              organizationId: matter.organizationId,
              sender: delivery.sender,
              receivedAt,
            });
            await setMatterContext();
            const accepted = evaluateInboundAcceptance({
              outerSender: delivery.sender,
              authentication: delivery.authentication,
              membership,
              scan: "pass",
            });
            if (accepted.status === "drop") {
              return await drop(
                accepted.reason === "sender-not-authorized"
                  ? "unauthorized_sender"
                  : "authentication_failed",
              );
            }
            const people = {
              tx,
              workspaceId: matter.id,
              organizationId: matter.organizationId,
              filer: accepted.filer,
              addressCreatedBy: brandNullablePersistedUserId(address.createdBy),
              leadUserId: brandNullablePersistedUserId(matter.leadUserId),
            };
            if (
              delivery.status === "refused" ||
              delivery.status === "unchecked"
            ) {
              return await settleUnfiledEmail({
                ...people,
                delivery,
                dropId,
                receivedAt,
                notices,
              });
            }
            const filed = await fileCandidate({
              tx,
              workspaceId: matter.id,
              organizationId: matter.organizationId,
              filer: accepted.filer,
              delivery,
            });
            if (filed.isErr()) {
              aborted.error = filed.error;
              return tx.rollback();
            }
            await setMatterContext();
            const outdated = await closeInboundDrop(listed);
            if (outdated) {
              await notices.withdraw({ ...people, ...outdated });
            }
            return filed.value;
          },
        ),
      catch: (cause) =>
        aborted.error ??
        new InboundPersistenceError({
          message: "Inbound transaction could not complete",
          cause,
        }),
    });
  };
