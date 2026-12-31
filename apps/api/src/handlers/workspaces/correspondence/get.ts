import { panic, Result } from "better-result";
import { and, asc, eq, sql } from "drizzle-orm";

import {
  CORRESPONDENCE_MAX_ATTACHMENTS,
  type CorrespondenceDataBoxContactMatches,
  type CorrespondenceDataBoxContacts,
} from "@stll/api-contract/correspondence";
import type { DataBoxEnvelope } from "@stll/api-contract/data-box";

import {
  contacts,
  correspondence,
  correspondenceAllowedSenders,
  correspondenceAttachments,
  correspondenceCoverings,
  correspondenceFilers,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { readCursorPage } from "@/api/lib/db/read-bounded";
import { readCoverings } from "@/api/lib/email/correspondence/coverings";
import { readOrganizationDataBoxIds } from "@/api/lib/email/correspondence/data-box/organization-boxes";
import {
  readCorrespondenceChannel,
  readCorrespondenceProvenance,
} from "@/api/lib/email/correspondence/provenance";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";

type CorrespondenceRow = typeof correspondence.$inferSelect;

const CORRESPONDENCE_DETAIL_COLUMNS = {
  id: correspondence.id,
  direction: correspondence.direction,
  channel: correspondence.channel,
  source: correspondence.source,
  sourceEntityId: correspondence.sourceEntityId,
  intake: correspondence.intake,
  authenticatedSenderAddress: correspondence.authenticatedSenderAddress,
  originalSignature: correspondence.originalSignature,
  messageId: correspondence.messageId,
  dataBox: correspondence.dataBox,
  certifiedEmail: correspondence.certifiedEmail,
  from: correspondence.from,
  to: correspondence.to,
  cc: correspondence.cc,
  subject: correspondence.subject,
  sentAt: correspondence.sentAt,
  receivedAt: correspondence.receivedAt,
  inReplyTo: correspondence.inReplyTo,
  references: correspondence.references,
  bodyText: correspondence.bodyText,
  bodyHtml: correspondence.bodyHtml,
  spf: correspondence.spf,
  dkim: correspondence.dkim,
  dmarc: correspondence.dmarc,
  alignedIdentifier: correspondence.alignedIdentifier,
  handlingState: correspondence.handlingState,
  assigneeId: correspondence.assigneeId,
  createdAt: correspondence.createdAt,
  updatedAt: correspondence.updatedAt,
};

const UNPROJECTED_DETAIL_COLUMNS = [
  "externalSource", // Reserved for the correspondence import contract.
  "externalId", // Reserved for the correspondence import contract.
  "externalChangeKey", // Reserved for the correspondence import contract.
  "importedAt", // Reserved for the correspondence import contract.
  "entityFeatureGate", // RLS state is internal to the gate.
  "organizationId", // Tenant scope comes from the authorized session.
  "workspaceId", // Matter scope comes from the authorized route.
  "contentHash", // Internal content fingerprint for ingestion.
  "dedupKey", // Internal replay identity.
] as const satisfies readonly (keyof CorrespondenceRow)[];

type MissingDetailColumn = UnprojectedColumns<
  CorrespondenceRow,
  typeof CORRESPONDENCE_DETAIL_COLUMNS,
  (typeof UNPROJECTED_DETAIL_COLUMNS)[number]
>;
type UnexpectedDetailColumn = UnbackedProjectionKeys<
  CorrespondenceRow,
  typeof CORRESPONDENCE_DETAIL_COLUMNS,
  (typeof UNPROJECTED_DETAIL_COLUMNS)[number]
>;
true satisfies MissingDetailColumn extends never ? true : never;
true satisfies UnexpectedDetailColumn extends never ? true : never;

const MAX_FILERS_PER_RECORD = 10_000;
const MAX_CONTACT_MATCHES_PER_BOX = 5;

type MatchDataBoxContactsOptions = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  boxId: string;
};

// Read-only: contacts whose data boxes list the box ID, served by
// contacts_data_box_ids_idx. Contact box IDs are stored lowercase, as are
// envelope box IDs.
const matchDataBoxContacts = async ({
  tx,
  organizationId,
  boxId,
}: MatchDataBoxContactsOptions): Promise<CorrespondenceDataBoxContactMatches> => {
  const page = await readCursorPage(
    tx
      .select({ contactId: contacts.id, displayName: contacts.displayName })
      .from(contacts)
      .where(
        and(
          eq(contacts.organizationId, organizationId),
          sql`(${contacts.metadata} -> 'dataBoxes') @> ${JSON.stringify([{ id: boxId }])}::text::jsonb`,
        ),
      )
      .orderBy(asc(contacts.displayName), asc(contacts.id)),
    {
      limit: MAX_CONTACT_MATCHES_PER_BOX,
      cursorForItem: ({ contactId }) => contactId,
    },
  );
  return { matches: page.items, hasMore: page.nextCursor !== null };
};

type ReadDataBoxContactsOptions = Omit<MatchDataBoxContactsOptions, "boxId"> & {
  envelope: DataBoxEnvelope;
};

const readDataBoxContacts = async ({
  envelope,
  ...options
}: ReadDataBoxContactsOptions): Promise<CorrespondenceDataBoxContacts> => {
  // One transaction runs one statement at a time; read the parties in turn.
  const sender = await matchDataBoxContacts({
    ...options,
    boxId: envelope.sender.boxId,
  });
  const recipient = await matchDataBoxContacts({
    ...options,
    boxId: envelope.recipient.boxId,
  });
  return { sender, recipient };
};

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Read one matter correspondence record with its filers and attachments. coverings summarises what forwarders sent with an original (own text, further files); read each in full by its id. coveringOf names the original such a message belongs to. When intake is not direct, from, to, and the message date (sentAt) are asserted by the forwarder and are not verified; authentication verdicts in authenticatedSender describe the delivery, not the extracted original. A record whose source is upload was read from the file sourceEntityId in the matter (an email file, or a data-box .zfo file); its headers are as stated in that file and are not verified. A data_box record carries its envelope in dataBox, the linked files as attachments (compare their count with dataBox.expectedAttachmentCount when present to detect incomplete filing), and in dataBoxContacts the organization contacts whose data boxes list the sender or recipient box ID (null on email). A pec record is an uploaded Italian certified email: certifiedEmail carries the provider's certification data as stated in the file (kind, certified sender and recipients, delivery outcome, certification time, provider message ID; the provider signature is not verified), and from, to, subject and body are the original message's when the file carries it.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "correspondence",
    consumesServices: false,
  },
  access: "read",
  params: workspaceParams({
    correspondenceId: resourceIdSchema("correspondence"),
  }),
} satisfies WorkspaceHandlerConfig;

const getCorrespondence = createSafeHandler(
  config,
  async function* ({
    params: { correspondenceId },
    safeDb,
    session,
    workspaceId,
  }) {
    const result = yield* Result.await(
      safeDb(async (tx) => {
        // Read the envelope and links in one statement. Under READ COMMITTED
        // a concurrent replacement could otherwise change the filing between reads.
        const files = correspondenceAttachments;
        type Attachment = Pick<
          typeof files.$inferSelect,
          "entityId" | "filename" | "mediaType" | "byteSize" | "scanVerdict"
        >;
        const [detail] = await tx
          .select({
            ...CORRESPONDENCE_DETAIL_COLUMNS,
            coveringOf: correspondenceCoverings.originalId,
            attachments: sql<Attachment[]>`(
              SELECT coalesce(jsonb_agg(link.file ORDER BY link.ordinal), '[]'::jsonb)
              FROM (
                SELECT ${files.ordinal} AS ordinal, jsonb_build_object(
                  'entityId', ${files.entityId},
                  'filename', ${files.filename},
                  'mediaType', ${files.mediaType},
                  'byteSize', ${files.byteSize},
                  'scanVerdict', ${files.scanVerdict}
                ) AS file
                FROM ${files}
                WHERE ${files.workspaceId} = ${workspaceId}
                  AND ${files.correspondenceId} = ${correspondenceId}
                ORDER BY ${files.ordinal}
                LIMIT ${CORRESPONDENCE_MAX_ATTACHMENTS + 1}
              ) AS link
            )`,
          })
          .from(correspondence)
          .leftJoin(
            correspondenceCoverings,
            and(
              eq(correspondenceCoverings.coveringId, correspondence.id),
              eq(
                correspondenceCoverings.workspaceId,
                correspondence.workspaceId,
              ),
            ),
          )
          .where(
            and(
              eq(correspondence.workspaceId, workspaceId),
              eq(correspondence.id, correspondenceId),
            ),
          )
          .limit(1);
        if (detail === undefined) {
          return null;
        }
        const { attachments, ...row } = detail;
        const filers = await tx
          .select({
            userId: correspondenceFilers.filedByUserId,
            userDisplay: correspondenceFilers.filedByDisplay,
            approvedByDisplay: correspondenceAllowedSenders.approvedByDisplay,
            allowedSenderId: correspondenceFilers.filedByAllowedSenderId,
            address: correspondenceAllowedSenders.address,
            approvedBy: correspondenceAllowedSenders.approvedBy,
            filedAt: correspondenceFilers.filedAt,
          })
          .from(correspondenceFilers)
          .leftJoin(
            correspondenceAllowedSenders,
            eq(
              correspondenceFilers.filedByAllowedSenderId,
              correspondenceAllowedSenders.id,
            ),
          )
          .where(
            and(
              eq(
                correspondenceFilers.organizationId,
                session.activeOrganizationId,
              ),
              eq(correspondenceFilers.workspaceId, workspaceId),
              eq(correspondenceFilers.correspondenceId, correspondenceId),
            ),
          )
          .orderBy(asc(correspondenceFilers.filedAt))
          .limit(MAX_FILERS_PER_RECORD + 1);
        if (filers.length > MAX_FILERS_PER_RECORD) {
          return panic("Correspondence filer count exceeds the bounded read");
        }
        if (attachments.length > CORRESPONDENCE_MAX_ATTACHMENTS) {
          return panic(
            "Correspondence attachment count exceeds the accepted limit",
          );
        }
        const organizationBoxIds =
          row.channel === "data_box"
            ? await readOrganizationDataBoxIds(tx, session.activeOrganizationId)
            : [];
        const coveringsOf = await readCoverings({
          tx,
          workspaceId,
          originalIds: [correspondenceId],
        });
        const channel = readCorrespondenceChannel(row, organizationBoxIds);
        const dataBoxContacts =
          channel.channel === "data_box"
            ? await readDataBoxContacts({
                tx,
                organizationId: session.activeOrganizationId,
                envelope: channel.dataBox,
              })
            : null;
        const {
          channel: _channel,
          dataBox: _dataBox,
          certifiedEmail: _certifiedEmail,
          source,
          sourceEntityId,
          intake,
          originalSignature,
          authenticatedSenderAddress,
          spf,
          dkim,
          dmarc,
          alignedIdentifier,
          ...record
        } = row;
        return {
          record: {
            ...record,
            coverings: coveringsOf(record.id),
            ...channel,
            ...readCorrespondenceProvenance({
              source,
              sourceEntityId,
              intake,
              originalSignature,
              authenticatedSenderAddress,
              spf,
              dkim,
              dmarc,
              alignedIdentifier,
            }),
          },
          filers: filers.map((filer) => {
            if (filer.userId !== null) {
              if (filer.userDisplay === null) {
                return panic("Missing filer display snapshot");
              }
              return {
                type: "user" as const,
                userId: filer.userId,
                userName:
                  filer.userDisplay.status === "active"
                    ? filer.userDisplay.name
                    : null,
                userStatus: filer.userDisplay.status,
                filedAt: filer.filedAt,
              };
            }
            if (
              filer.allowedSenderId === null ||
              filer.address === null ||
              filer.approvedBy === null ||
              filer.approvedByDisplay === null
            ) {
              return panic("Incomplete mailbox filer provenance");
            }
            return {
              type: "shared_mailbox" as const,
              allowedSenderId: filer.allowedSenderId,
              address: filer.address,
              approvedBy: filer.approvedBy,
              approvedByName:
                filer.approvedByDisplay.status === "active"
                  ? filer.approvedByDisplay.name
                  : null,
              approvedByStatus: filer.approvedByDisplay.status,
              filedAt: filer.filedAt,
            };
          }),
          attachments,
          dataBoxContacts,
        };
      }),
    );
    if (result === null) {
      return Result.err(
        new HandlerError({ status: 404, message: "Correspondence not found" }),
      );
    }
    return Result.ok(result);
  },
);

export default getCorrespondence;
