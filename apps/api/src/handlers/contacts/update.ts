import { Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { updateContactBodySchema } from "@stll/api-contract/contact-write";
import { currencyMinorUnitDigits } from "@stll/money";
import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";

import type { Transaction } from "@/api/db/root";
import type { SafeDb } from "@/api/db/safe-db-types";
import { contacts } from "@/api/db/schema";
import { mergeContactMetadata } from "@/api/handlers/contacts/contact-metadata";
import {
  dateOfBirthFromColumns,
  dateOfBirthToColumns,
  validatePersonDetails,
} from "@/api/handlers/contacts/person-details";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { patchContactTaxIdentifiers } from "@/api/lib/billing/invoice-prefill.logic";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { withAggregateRowQuery } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { cents } from "@/api/lib/money";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { hasMemberPermission } from "@/api/lib/permission-authorization";
import { pickDefined } from "@/api/lib/pick-defined";
import { announceContactSetChanged } from "@/api/lib/resource-realtime";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import {
  flushContactSearchRepairs,
  flushSearchRepairsAfterCommit,
} from "@/api/lib/search/projection-repair-flush";
import { enqueueContactSearchRepairs } from "@/api/lib/search/projection-repair-queue";
import { lockOrgUserIdsForAssignment } from "@/api/lib/validated-org-user-id";
import { enforceWritePrecondition } from "@/api/lib/write-contract/write-contract";

const updateContactParamsSchema = v.object({
  contactId: resourceIdSchema("contact"),
});

export type UpdateContactHandlerProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  contactId: SafeId<"contact">;
  recordAuditEvent: AuditRecorder;
  body: v.InferOutput<typeof updateContactBodySchema>;
};

type ContactRateUpdatesOptions = {
  tx: Transaction;
  contactId: SafeId<"contact">;
  organizationId: SafeId<"organization">;
  sourceCurrency: string | null;
  storedRate: number | null;
  currency: string | null | undefined;
  defaultHourlyRate: number | null | undefined;
};

const contactRateUpdates = async ({
  tx,
  contactId,
  organizationId,
  sourceCurrency,
  storedRate,
  currency,
  defaultHourlyRate,
}: ContactRateUpdatesOptions) => {
  if (defaultHourlyRate !== undefined) {
    return Result.ok({
      defaultHourlyRate:
        defaultHourlyRate === null ? null : cents(defaultHourlyRate),
    });
  }
  const exponentShift =
    storedRate !== null &&
    sourceCurrency &&
    currency &&
    currency !== sourceCurrency
      ? currencyMinorUnitDigits(currency) -
        currencyMinorUnitDigits(sourceCurrency)
      : 0;

  // Numeric arithmetic preserves integer precision before the API's safe
  // number boundary; refuse the entire update before any field is written.
  if (exponentShift > 0) {
    const beyondRange = await tx
      .select({ id: contacts.id })
      .from(contacts)
      .where(
        and(
          eq(contacts.id, contactId),
          eq(contacts.organizationId, organizationId),
          sql`ABS(ROUND(${contacts.defaultHourlyRate} * power(10::numeric, ${exponentShift}))) > ${Number.MAX_SAFE_INTEGER}`,
        ),
      )
      .limit(1);
    if (beyondRange.length > 0) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Currency change would put the contact rate out of range",
        }),
      );
    }
  }

  if (exponentShift === 0) {
    return Result.ok({ defaultHourlyRate: undefined });
  }
  return Result.ok({
    defaultHourlyRate: sql`ROUND(${contacts.defaultHourlyRate} * power(10::numeric, ${exponentShift}))::bigint`,
  });
};

const personDetailUpdates = ({
  dateOfBirth,
  nationalityCodes,
}: Pick<
  UpdateContactHandlerProps["body"],
  "dateOfBirth" | "nationalityCodes"
>) => ({
  ...(dateOfBirth === undefined ? {} : dateOfBirthToColumns(dateOfBirth)),
  ...(nationalityCodes === undefined
    ? {}
    : {
        nationalityCodes: Array.isArray(nationalityCodes)
          ? nationalityCodes
          : [],
      }),
});

type LockContactAtVersionOptions = Pick<
  UpdateContactHandlerProps,
  "contactId" | "organizationId"
> & { tx: Transaction; expectedUpdatedAt: string };

/** Lock the contact and read what the update validates against, refusing a
 *  caller who read an older version. */
const lockContactAtVersion = async ({
  tx,
  contactId,
  organizationId,
  expectedUpdatedAt,
}: LockContactAtVersionOptions) => {
  const { rows } = await withAggregateRowQuery({
    aggregate: "contact",
    id: { id: contactId, organizationId },
    tx,
    mode: "update",
    select: (lockTx) =>
      lockTx
        .select({
          id: contacts.id,
          organizationId: contacts.organizationId,
          type: contacts.type,
          metadata: contacts.metadata,
          currency: contacts.currency,
          defaultHourlyRate: contacts.defaultHourlyRate,
          dateOfBirthYear: contacts.dateOfBirthYear,
          dateOfBirthMonth: contacts.dateOfBirthMonth,
          dateOfBirthDay: contacts.dateOfBirthDay,
          nationalityCodes: contacts.nationalityCodes,
          taxId: contacts.taxId,
          vatId: contacts.vatId,
          updatedAt: contacts.updatedAt,
        })
        .from(contacts),
  });
  const contact = rows.at(0);
  if (!contact) {
    return { kind: "not_found" as const };
  }
  const conflict = enforceWritePrecondition({
    type: "updatedAt",
    field: "expectedUpdatedAt",
    storedUpdatedAt: contact.updatedAt,
    expectedUpdatedAt,
    resource: "Contact",
  });
  return conflict
    ? { kind: "invalid" as const, error: conflict }
    : { kind: "locked" as const, contact };
};

// Shared contact-update logic reused by the HTTP handler and the
// `save_contact` MCP tool, so both emit identical audit events and
// search-index writes.
const CONTACT_REPAIR_KEY = "updateContactHandler.flushContactSearchRepairs";

export const updateContactHandler = async function* ({
  safeDb,
  organizationId,
  contactId,
  recordAuditEvent,
  body,
}: UpdateContactHandlerProps) {
  const attorneyIds = [body.originatingAttorneyId, body.responsibleAttorneyId]
    .filter((id) => id !== undefined && id !== null)
    .filter((id) => id.length > 0);

  const {
    expectedUpdatedAt,
    defaultHourlyRate,
    metadata,
    dateOfBirth,
    nationalityCodes,
    ...rest
  } = body;

  const outcome = yield* Result.await(
    safeDb(async (tx) => {
      const validAttorneyIds = await lockOrgUserIdsForAssignment({
        tx,
        userIds: attorneyIds.map(brandPersistedUserId),
        organizationId,
      });
      if (!validAttorneyIds) {
        return {
          kind: "invalid" as const,
          error: new HandlerError({
            status: 400,
            message: "User is not a member of this organization",
          }),
        };
      }
      const locked = await lockContactAtVersion({
        tx,
        contactId,
        organizationId,
        expectedUpdatedAt,
      });
      if (locked.kind !== "locked") {
        return locked;
      }
      const existing = locked.contact;

      const error = validatePersonDetails({
        type: body.type ?? existing.type,
        dateOfBirth:
          dateOfBirth === undefined
            ? dateOfBirthFromColumns(existing)
            : dateOfBirth,
        nationalityCodes:
          nationalityCodes === undefined
            ? existing.nationalityCodes
            : nationalityCodes,
      });
      if (error) {
        return { kind: "invalid" as const, error };
      }

      const rateUpdates = await contactRateUpdates({
        tx,
        contactId,
        organizationId,
        sourceCurrency: existing.currency,
        storedRate: existing.defaultHourlyRate,
        currency: body.currency,
        defaultHourlyRate,
      });
      if (rateUpdates.isErr()) {
        return { kind: "invalid" as const, error: rateUpdates.error };
      }

      const updates = {
        ...pickDefined(rest, [
          "type",
          "prefix",
          "firstName",
          "middleName",
          "lastName",
          "suffix",
          "organizationName",
          "displayName",
          "notes",
          "emails",
          "phones",
          "addresses",
          "color",
          "tags",
          "registrationNumber",
          "vatPayer",
          "bankAccounts",
          "billingAddress",
          "currency",
          "paymentTermDays",
          "invoiceLanguage",
          "originatingAttorneyId",
          "responsibleAttorneyId",
        ]),
        ...(metadata === undefined
          ? {}
          : { metadata: mergeContactMetadata(existing.metadata, metadata) }),
        ...personDetailUpdates({ dateOfBirth, nationalityCodes }),
        ...pickDefined(rateUpdates.value, ["defaultHourlyRate"]),
        ...(rest.taxId === undefined && rest.vatId === undefined
          ? {}
          : patchContactTaxIdentifiers({
              stored: { taxId: existing.taxId, vatId: existing.vatId },
              taxId: rest.taxId,
              vatId: rest.vatId,
            })),
      };
      if (Object.keys(updates).length === 0) {
        return {
          kind: "updated" as const,
          row: { id: existing.id, updatedAt: existing.updatedAt },
          changed: false,
        };
      }

      const rows = await tx
        .update(contacts)
        .set({
          type: updates.type,
          prefix: updates.prefix,
          firstName: updates.firstName,
          middleName: updates.middleName,
          lastName: updates.lastName,
          suffix: updates.suffix,
          organizationName: updates.organizationName,
          displayName: updates.displayName,
          notes: updates.notes,
          emails: updates.emails,
          phones: updates.phones,
          addresses: updates.addresses,
          color: updates.color,
          tags: updates.tags,
          registrationNumber: updates.registrationNumber,
          taxId: updates.taxId,
          vatId: updates.vatId,
          vatPayer: updates.vatPayer,
          bankAccounts: updates.bankAccounts,
          billingAddress: updates.billingAddress,
          currency: updates.currency,
          paymentTermDays: updates.paymentTermDays,
          invoiceLanguage: updates.invoiceLanguage,
          originatingAttorneyId: updates.originatingAttorneyId,
          responsibleAttorneyId: updates.responsibleAttorneyId,
          metadata: updates.metadata,
          dateOfBirthYear: updates.dateOfBirthYear,
          dateOfBirthMonth: updates.dateOfBirthMonth,
          dateOfBirthDay: updates.dateOfBirthDay,
          nationalityCodes: updates.nationalityCodes,
          defaultHourlyRate: updates.defaultHourlyRate,
          // The wire token has millisecond precision; even writes in one
          // clock tick must invalidate the version read before them.
          updatedAt: sql`greatest(date_trunc('milliseconds', clock_timestamp()), date_trunc('milliseconds', ${contacts.updatedAt}) + interval '1 millisecond')`,
        })
        .where(
          and(
            eq(contacts.id, contactId),
            eq(contacts.organizationId, organizationId),
          ),
        )
        .returning({ id: contacts.id, updatedAt: contacts.updatedAt });
      const row = rows.at(0);
      if (!row) {
        return { kind: "not_found" as const };
      }

      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.CONTACT,
        resourceId: contactId,
        workspaceId: null,
        changes: { fields: { old: null, new: Object.keys(updates) } },
      });
      await enqueueContactSearchRepairs(tx, [contactId]);
      return { kind: "updated" as const, row, changed: true };
    }),
  );

  if (outcome.kind === "not_found") {
    return Result.err(
      new HandlerError({ status: 404, message: "Contact not found" }),
    );
  }
  if (outcome.kind === "invalid") {
    return Result.err(outcome.error);
  }
  const saved = {
    id: outcome.row.id,
    updatedAt: outcome.row.updatedAt.toISOString(),
  };
  if (!outcome.changed) {
    return Result.ok(saved);
  }

  flushSearchRepairsAfterCommit({
    flush: flushContactSearchRepairs,
    ids: [contactId],
    context: handlerErrorContext(CONTACT_REPAIR_KEY),
  });

  announceContactSetChanged(organizationId);
  return Result.ok(saved);
};

const updateContactById = createSafeRootHandler(
  {
    effect: "write",
    contract: "replace",
    precondition: {
      type: "deferred",
      baselineId: "apps/api/src/handlers/contacts/update.ts",
    },
    description:
      "Change a contact in the organization address book, writing only the " +
      "fields you pass and clearing a nullable one when you pass null. " +
      "metadata is merged into the stored object rather than replacing it. " +
      "Send the updatedAt read with the contact as expectedUpdatedAt; a " +
      "contact changed since then is a 409 and nothing is written. " +
      "An attorney id that is not a member of the organization is refused, " +
      "and an unknown contact is a 404.",
    permissions: { contact: ["update"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "covered", by: "save_contact" },
    params: updateContactParamsSchema,
    body: updateContactBodySchema,
  },
  async function* ({
    safeDb,
    session,
    params,
    body,
    memberRole,
    recordAuditEvent,
  }) {
    if (
      (body.defaultHourlyRate !== undefined || body.currency !== undefined) &&
      !hasMemberPermission(memberRole, BILLING_MATTER_READ_PERMISSION)
    ) {
      return Result.err(
        new HandlerError({ status: 403, message: "Forbidden" }),
      );
    }
    return yield* updateContactHandler({
      safeDb,
      organizationId: session.activeOrganizationId,
      contactId: params.contactId,
      recordAuditEvent,
      body,
    });
  },
);

export default updateContactById;
