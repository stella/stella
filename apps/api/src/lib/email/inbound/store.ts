import { panic, Result } from "better-result";
import { and, eq, exists, isNotNull, or, sql } from "drizzle-orm";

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
  correspondenceAllowedSenders,
  correspondenceFilers,
  matterInboundAddresses,
  workspaces,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { transactionRole } from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { announceCorrespondenceChanged } from "@/api/lib/email/correspondence/realtime";
import { deliveredCorrespondenceKey } from "@/api/lib/email/correspondence/uploaded-content";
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
import { isRecord } from "@/api/lib/type-guards";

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

type AuthenticatedDelivery = Extract<
  PersistInboundDeliveryOptions["delivery"],
  { status: "refused" | "unchecked" | "candidate" }
>;

/** The key of the record this email has if an earlier attempt filed it. */
const recordKeyOf = (delivery: AuthenticatedDelivery) =>
  delivery.status === "candidate"
    ? deliveredCorrespondenceKey(delivery.message)
    : delivery.recordKey;

type IsAmongFilersOptions = {
  tx: InboundTransaction;
  organizationId: SafeId<"organization">;
  sender: string;
};

/**
 * Whether an address belongs to a filer of the record: a member's own, their
 * alias, or a shared mailbox. A filing names the person, not the address used,
 * so every address approved for them counts, also one revoked since: in doubt
 * the email is kept.
 */
const isAmongFilers = ({ tx, organizationId, sender }: IsAmongFilersOptions) =>
  exists(
    tx
      .select({ id: correspondenceFilers.id })
      .from(correspondenceFilers)
      .leftJoin(
        correspondenceAllowedSenders,
        and(
          eq(correspondenceAllowedSenders.organizationId, organizationId),
          eq(correspondenceAllowedSenders.address, sender),
          or(
            eq(
              correspondenceAllowedSenders.id,
              correspondenceFilers.filedByAllowedSenderId,
            ),
            eq(
              correspondenceAllowedSenders.ownerUserId,
              correspondenceFilers.filedByUserId,
            ),
          ),
        ),
      )
      .where(
        and(
          eq(correspondenceFilers.workspaceId, correspondence.workspaceId),
          eq(correspondenceFilers.correspondenceId, correspondence.id),
          or(
            isNotNull(correspondenceAllowedSenders.id),
            sql`lower(${correspondenceFilers.filedByDisplay}->>'email') = lower(${sender})`,
          ),
        ),
      ),
  );

type IsRecordFiledOptions = {
  tx: InboundTransaction;
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
  recordKey: string | null;
  /** Only a record this address had filed; null for anybody's. */
  filedBy: string | null;
};

const isRecordFiled = async ({
  tx,
  workspaceId,
  organizationId,
  recordKey,
  filedBy,
}: IsRecordFiledOptions) => {
  if (recordKey === null) {
    return false;
  }
  // sql-perf-allow: index correspondence_ws_dedup_uidx; bounded by the one record a key can have
  const records = await tx
    .select({ id: correspondence.id })
    .from(correspondence)
    .where(
      and(
        eq(correspondence.workspaceId, workspaceId),
        eq(correspondence.organizationId, organizationId),
        eq(correspondence.dedupKey, recordKey),
        filedBy === null
          ? undefined
          : or(
              eq(correspondence.authenticatedSenderAddress, filedBy),
              isAmongFilers({ tx, organizationId, sender: filedBy }),
            ),
      ),
    )
    .limit(1);
  return records.length > 0;
};

type SettleListedEmailOptions<TTransaction extends InboundTransaction> = {
  tx: TTransaction;
  workerRole: string;
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
  dropId: SafeId<"correspondenceDropLog">;
  notices: InboundRefusalNotices<TTransaction>;
};

/** Removes the entry of an email that has a record, and its notice. */
const settleListedEmail = async <TTransaction extends InboundTransaction>({
  notices,
  ...email
}: SettleListedEmailOptions<TTransaction>) => {
  const outdated = await closeInboundDrop(email);
  if (outdated) {
    await notices.withdraw({ ...email, ...outdated });
  }
};

type KeepIfFiledOptions<TTransaction extends InboundTransaction> =
  SettleListedEmailOptions<TTransaction> &
    Pick<IsRecordFiledOptions, "recordKey" | "filedBy">;

/**
 * Keeps an email that has a record, which may still wait for attachments only
 * this message holds: it is no refused email. Null where it has none.
 */
const keepIfFiled = async <TTransaction extends InboundTransaction>({
  recordKey,
  filedBy,
  ...listed
}: KeepIfFiledOptions<TTransaction>) => {
  const { tx, workspaceId, organizationId } = listed;
  if (
    !(await isRecordFiled({
      tx,
      workspaceId,
      organizationId,
      recordKey,
      filedBy,
    }))
  ) {
    return null;
  }
  await settleListedEmail(listed);
  announceCorrespondenceChanged(workspaceId);
  return { status: "kept" } as const;
};

type SettleUnfiledEmailOptions<TTransaction extends InboundTransaction> = {
  tx: TTransaction;
  workerRole: string;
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
  const { tx, workerRole, workspaceId, organizationId, filer } = people;
  const kept = await keepIfFiled({
    tx,
    workerRole,
    workspaceId,
    organizationId,
    dropId,
    notices,
    recordKey: delivery.recordKey,
    filedBy: null,
  });
  if (kept) {
    return kept;
  }
  const noticeKey = await recordInboundDrop({
    tx,
    dropId,
    workspaceId,
    organizationId,
    sender: delivery.sender,
    receivedAt,
    reason:
      delivery.status === "refused" ? delivery.reason : "check_unavailable",
    attachmentName: delivery.attachmentName,
    noticeKey: inboundNoticeKey({ workspaceId, filer, receivedAt }),
  });
  announceCorrespondenceChanged(workspaceId);
  if (noticeKey !== null) {
    await notices.tell({ ...people, dropId, noticeKey });
  }
  return delivery.status === "refused"
    ? { status: "dropped", reason: delivery.reason }
    : { status: "kept" };
};

/** The matter a token names, read in the worker's own role. */
const openTokenLookup = async (tx: InboundTransaction, token: string) => {
  const session = executedRows(
    await tx.execute(
      sql`select set_config('app.inbound_token', ${token}, true), current_user as role`,
    ),
  ).at(0);
  const workerRole = isRecord(session) ? session["role"] : null;
  if (typeof workerRole !== "string") {
    return panic("The receiving worker has no role");
  }
  const hints = await tx
    .select({
      workspaceId: matterInboundAddresses.workspaceId,
      organizationId: matterInboundAddresses.organizationId,
    })
    .from(matterInboundAddresses)
    .where(eq(matterInboundAddresses.token, token))
    .limit(1);
  return { workerRole, hint: hints.at(0) ?? null };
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
            const { workerRole, hint } = await openTokenLookup(tx, token);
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
            // An email this sender had filed before they, or the address, lost
            // the right to is kept. A stranger who sends the same one is refused.
            const dropUnlessFiled = async (
              authenticated: AuthenticatedDelivery,
              reason: "revoked_address" | "unauthorized_sender",
            ) =>
              (await keepIfFiled({
                ...listed,
                workerRole,
                notices,
                recordKey: recordKeyOf(authenticated),
                filedBy: authenticated.sender,
              })) ?? (await drop(reason));
            if (address.revokedAt || matter.status !== "active") {
              return delivery.status === "drop" ||
                delivery.status === "unverified"
                ? await drop("revoked_address")
                : await dropUnlessFiled(delivery, "revoked_address");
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
              return accepted.reason === "sender-not-authorized"
                ? await dropUnlessFiled(delivery, "unauthorized_sender")
                : await drop("authentication_failed");
            }
            if (
              delivery.status === "refused" ||
              delivery.status === "unchecked"
            ) {
              return await settleUnfiledEmail({
                tx,
                workerRole,
                workspaceId: matter.id,
                organizationId: matter.organizationId,
                filer: accepted.filer,
                addressCreatedBy: brandNullablePersistedUserId(
                  address.createdBy,
                ),
                leadUserId: brandNullablePersistedUserId(matter.leadUserId),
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
            await settleListedEmail({ ...listed, workerRole, notices });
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
