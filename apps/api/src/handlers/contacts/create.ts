import { panic, Result } from "better-result";
import { count, eq } from "drizzle-orm";
import * as v from "valibot";

import { contactCreateFieldsSchema } from "@stll/api-contract/contact-write";
import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";

import type { Transaction } from "@/api/db/root";
import type { SafeDb } from "@/api/db/safe-db-types";
import { contacts } from "@/api/db/schema";
import { lockContactCapacity } from "@/api/handlers/contacts/contact-capacity";
import { mintContactId } from "@/api/handlers/contacts/contact-id";
import { fingerprintContactImport } from "@/api/handlers/contacts/contact-import-receipt";
import { normalizeContactMetadata } from "@/api/handlers/contacts/contact-metadata";
import {
  dateOfBirthToColumns,
  validatePersonDetails,
} from "@/api/handlers/contacts/person-details";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { contactTaxIdentifiers } from "@/api/lib/billing/invoice-prefill.logic";
import { contactMoneyResponse } from "@/api/lib/billing/response-schemas";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { authorizeOrganizationReplayWith } from "@/api/lib/idempotency/organization-replay-authorization";
import { externalRefSchema } from "@/api/lib/imports/external-ref";
import {
  externalRefValues,
  readExternalRefIds,
} from "@/api/lib/imports/upsert-by-external-id";
import { LIMITS } from "@/api/lib/limits";
import { cents } from "@/api/lib/money";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { hasMemberPermission } from "@/api/lib/permission-authorization";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import { announceContactSetChanged } from "@/api/lib/resource-realtime";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import {
  flushContactSearchRepairs,
  flushSearchRepairsAfterCommit,
} from "@/api/lib/search/projection-repair-flush";
import { enqueueContactSearchRepairs } from "@/api/lib/search/projection-repair-queue";
import { lockOrgUserIdsForAssignment } from "@/api/lib/validated-org-user-id";

export const createContactBodySchema = v.strictObject({
  ...contactCreateFieldsSchema.entries,
  external: v.optional(externalRefSchema),
});

export type CreateContactBody = v.InferOutput<typeof createContactBodySchema>;

export type CreateContactHandlerProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
  contactId?: SafeId<"contact">;
  body: CreateContactBody;
};

/**
 * Count existing org contacts and report whether `additionalCount` more
 * would exceed `LIMITS.contactsCount`. Shared by the single-create handler
 * (additionalCount: 1) and the bulk-import handler (additionalCount: batch
 * size), which also uses the returned `total` to compute remaining capacity.
 */
export const checkContactsCountLimit = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
  additionalCount: number,
): Promise<{ total: number; wouldExceed: boolean }> => {
  const [totalRow] = await tx
    .select({ total: count() })
    .from(contacts)
    .where(eq(contacts.organizationId, organizationId));

  const total = totalRow?.total ?? 0;

  return { total, wouldExceed: total + additionalCount > LIMITS.contactsCount };
};

export type InsertContactRowProps = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
  contactId?: SafeId<"contact">;
  body: CreateContactBody;
};

/**
 * Tx-scoped insert + audit event, reused by the single-create handler and
 * the bulk-import handler so both write identical rows/audit shapes inside
 * whichever transaction the caller already has open.
 */
export const insertContactRow = async ({
  tx,
  organizationId,
  userId,
  recordAuditEvent,
  contactId,
  body,
}: InsertContactRowProps) => {
  const id = contactId ?? mintContactId();
  const [row] = await tx
    .insert(contacts)
    .values({
      id,
      organizationId,
      type: body.type,
      prefix: body.prefix,
      firstName: body.firstName,
      middleName: body.middleName,
      lastName: body.lastName,
      suffix: body.suffix,
      ...(body.dateOfBirth === undefined
        ? {}
        : dateOfBirthToColumns(body.dateOfBirth)),
      nationalityCodes: body.nationalityCodes,
      organizationName: body.organizationName,
      displayName: body.displayName,
      notes: body.notes,
      emails: body.emails,
      phones: body.phones,
      addresses: body.addresses,
      metadata: normalizeContactMetadata(body.metadata),
      tags: body.tags,
      color: body.color,
      registrationNumber: body.registrationNumber,
      ...contactTaxIdentifiers({
        taxId: body.taxId ?? null,
        vatId: body.vatId ?? null,
      }),
      vatPayer: body.vatPayer,
      bankAccounts: body.bankAccounts,
      billingAddress: body.billingAddress,
      defaultHourlyRate:
        body.defaultHourlyRate === undefined
          ? body.defaultHourlyRate
          : cents(body.defaultHourlyRate),
      currency: body.currency,
      paymentTermDays: body.paymentTermDays,
      invoiceLanguage: body.invoiceLanguage,
      originatingAttorneyId: body.originatingAttorneyId,
      responsibleAttorneyId: body.responsibleAttorneyId,
      ...externalRefValues({
        external: body.external ?? null,
        externalChangeKey: fingerprintContactImport([body]),
        importedAt: new Date(),
      }),
      createdBy: userId,
    })
    .returning();

  if (row) {
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.CREATE,
      resourceType: AUDIT_RESOURCE_TYPE.CONTACT,
      resourceId: row.id,
      workspaceId: null,
      changes: {
        created: {
          old: null,
          new: {
            type: row.type,
            displayName: row.displayName,
          },
        },
      },
    });
    await enqueueContactSearchRepairs(tx, [row.id]);
  }

  return row;
};

type CreateContactOutcome =
  | { kind: "limit_reached" }
  | { kind: "invalid_attorney" }
  | { kind: "external_ref_taken"; contactId: SafeId<"contact"> }
  | { kind: "created"; row: typeof contacts.$inferSelect | undefined };

// Shared contact-creation logic reused by the HTTP handler and the
// `save_contact` MCP tool, so both emit identical audit events and
// search-index writes.
export const createContactHandler = async function* ({
  safeDb,
  organizationId,
  userId,
  recordAuditEvent,
  contactId,
  body,
}: CreateContactHandlerProps) {
  const personDetailsError = validatePersonDetails(body);
  if (personDetailsError) {
    return Result.err(personDetailsError);
  }
  const outcome = yield* Result.await(
    safeDb(async (tx): Promise<CreateContactOutcome> => {
      await lockContactCapacity(tx, organizationId);

      const { wouldExceed } = await checkContactsCountLimit(
        tx,
        organizationId,
        1,
      );
      if (wouldExceed) {
        return { kind: "limit_reached" };
      }

      // The capacity lock serializes contact creation in the organization,
      // so this read cannot race another create of the same ref.
      if (body.external !== undefined) {
        const existing = await readExternalRefIds({
          tx,
          table: contacts,
          organizationId,
          refs: [body.external],
        });
        const [takenContactId] = existing.values();
        if (takenContactId !== undefined) {
          return { kind: "external_ref_taken", contactId: takenContactId };
        }
      }

      const attorneyIds: string[] = [];
      if (body.originatingAttorneyId) {
        attorneyIds.push(body.originatingAttorneyId);
      }
      if (body.responsibleAttorneyId) {
        attorneyIds.push(body.responsibleAttorneyId);
      }

      const validAttorneyIds = await lockOrgUserIdsForAssignment({
        tx,
        userIds: attorneyIds.map(brandPersistedUserId),
        organizationId,
      });
      if (!validAttorneyIds) {
        return { kind: "invalid_attorney" };
      }

      const row = await insertContactRow({
        tx,
        organizationId,
        userId,
        recordAuditEvent,
        ...(contactId === undefined ? {} : { contactId }),
        body,
      });

      return { kind: "created", row };
    }),
  );

  if (outcome.kind === "limit_reached") {
    return Result.err(
      new HandlerError({ status: 400, message: "Contacts limit reached" }),
    );
  }

  if (outcome.kind === "external_ref_taken") {
    return Result.err(
      new HandlerError({
        status: 409,
        message: `Contact ${outcome.contactId} already has this external source and id`,
      }),
    );
  }

  if (outcome.kind === "invalid_attorney") {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "User is not a member of this organization",
      }),
    );
  }

  const created = outcome.row ?? panic("Contact insert returned no row");

  flushSearchRepairsAfterCommit({
    flush: flushContactSearchRepairs,
    ids: [created.id],
    context: handlerErrorContext(
      "createContactHandler.flushContactSearchRepairs",
    ),
  });

  announceContactSetChanged(organizationId);
  return Result.ok(created);
};

/** A contact's own rate is set by those who may read billing. */
const authorizeRequestedRate = ({
  body: { defaultHourlyRate },
  memberRole,
}: {
  body: Pick<
    v.InferOutput<typeof createContactBodySchema>,
    "defaultHourlyRate"
  >;
  memberRole: AuthorizedMemberRole;
}): Result<void, HandlerError> =>
  defaultHourlyRate === undefined ||
  hasMemberPermission(memberRole, BILLING_MATTER_READ_PERMISSION)
    ? Result.ok(undefined)
    : Result.err(new HandlerError({ status: 403, message: "Forbidden" }));

const createContact = createSafeRootHandler(
  {
    effect: "write",
    moneyResponse: contactMoneyResponse,
    contract: "patch",
    idempotency: { type: "replay" },
    description:
      "Create an organization address-book contact. Supply type " +
      "(person or organization) and displayName; other fields are optional. " +
      "Refuses the contact limit, attorney IDs outside this organization, " +
      "and an external source/id already used by another contact.",
    permissions: { contact: ["create"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "tool", name: "save_contact" },
    body: createContactBodySchema,
  },
  async function* ({
    safeDb,
    session,
    user,
    body,
    memberRole,
    recordAuditEvent,
  }) {
    yield* authorizeRequestedRate({ body, memberRole });
    return yield* createContactHandler({
      safeDb,
      organizationId: session.activeOrganizationId,
      userId: user.id,
      recordAuditEvent,
      body,
    });
  },
  {
    authorize: authorizeOrganizationReplayWith(
      async (context) => await Promise.resolve(authorizeRequestedRate(context)),
    ),
  },
);

export default createContact;
