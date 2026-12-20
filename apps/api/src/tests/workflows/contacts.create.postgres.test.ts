import { panic } from "better-result";
import { and, eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import { isHttpStatusResponse } from "@stll/http-wire/status";

import { safeDbFromScoped } from "@/api/db/safe-db";
import { contacts } from "@/api/db/schema";
import createContact from "@/api/handlers/contacts/create";
import getContact from "@/api/handlers/contacts/get";
import { encodeResponseOutput } from "@/api/http/input";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { cents } from "@/api/lib/money";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { brandPersistedContactId } from "@/api/lib/safe-id-boundaries";
import { SEARCH_PROJECTION_KIND } from "@/api/lib/search/projection-repair-queue";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { withContactParties } from "@/api/tests/helpers/contact-parties";
import {
  createTestHandlerContext,
  NO_AUDIT,
} from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  createContact,
  "correcting the responsible attorney creates one contact with the assigned member and partial birth date visible in detail",
  async (verify, databaseUrl) => {
    await withContactParties(
      databaseUrl,
      async ({ scopedDb, organizationId, userId, read, before }) => {
        const owner = {
          scopedDb,
          safeDb: safeDbFromScoped(scopedDb),
          memberRole: sessionMemberRole("owner"),
          session: { activeOrganizationId: organizationId },
          user: { id: userId },
        };
        const dateOfBirth = {
          precision: "month",
          year: 1991,
          month: 6,
        } as const;
        const fields = {
          type: "person",
          displayName: "Alex Example",
          nationalityCodes: ["CZ", "SK"],
          currency: "EUR",
          defaultHourlyRate: cents(12_345),
        };
        const input = (responsibleAttorneyId: string) => {
          const request = new Request("https://example.test/v1/contacts", {
            method: "PUT",
          });
          return createTestHandlerContext<
            Parameters<typeof createContact.handler>[0]
          >({
            ...owner,
            request,
            route: "/v1/contacts",
            params: {},
            query: {},
            audit: createAuditRecorder({
              organizationId,
              workspaceId: null,
              userId,
              request,
              server: null,
            }),
            body: v.parse(createContact.config.body, {
              ...fields,
              dateOfBirth,
              responsibleAttorneyId,
            }),
          });
        };
        const expectedFields = {
          ...fields,
          organizationId,
          createdBy: userId,
          responsibleAttorneyId: userId,
          prefix: null,
          firstName: null,
          middleName: null,
          lastName: null,
          suffix: null,
          organizationName: null,
          sanctionsMonitoringMode: "included",
          notes: null,
          emails: null,
          phones: null,
          addresses: null,
          tags: null,
          metadata: null,
          color: null,
          timeBillingFormat: "categories",
          registrationNumber: null,
          taxId: null,
          vatId: null,
          vatPayer: null,
          bankAccounts: null,
          billingAddress: null,
          paymentTermDays: null,
          invoiceLanguage: null,
          originatingAttorneyId: null,
          externalSource: null,
          externalId: null,
          externalChangeKey: null,
          importedAt: null,
        };
        const birthColumns = {
          dateOfBirthYear: 1991,
          dateOfBirthMonth: 6,
          dateOfBirthDay: null,
        };
        const readStoredTimestamps = async (id: string) =>
          await scopedDb(
            async (tx) =>
              (
                await tx
                  .select({
                    createdAt: contacts.createdAt,
                    updatedAt: contacts.updatedAt,
                  })
                  .from(contacts)
                  .where(
                    and(
                      eq(contacts.organizationId, organizationId),
                      eq(contacts.id, brandPersistedContactId(id)),
                    ),
                  )
              ).at(0) ?? panic("Missing created contact"),
          );
        const details = async () =>
          await scopedDb(
            async (tx) =>
              await tx
                .select({
                  id: contacts.id,
                  responsibleAttorneyId: contacts.responsibleAttorneyId,
                  dateOfBirthYear: contacts.dateOfBirthYear,
                  dateOfBirthMonth: contacts.dateOfBirthMonth,
                  dateOfBirthDay: contacts.dateOfBirthDay,
                  defaultHourlyRate: contacts.defaultHourlyRate,
                  currency: contacts.currency,
                })
                .from(contacts)
                .where(
                  and(
                    eq(contacts.organizationId, organizationId),
                    eq(contacts.displayName, fields.displayName),
                  ),
                ),
          );
        await verify({
          read: async () => ({ ...(await read()), details: await details() }),
          before: { ...before, details: [] },
          refused: input(mintAuthProviderId<"user">()),
          refusal: {
            code: 400,
            response: { message: "User is not a member of this organization" },
          },
          retry: () => input(userId),
          replay: "stored-response",
          seededIds: [...before.contacts].map((row) => row.id),
          createdResponse: {
            idKey: "id",
            expected: (id) => ({ ...expectedFields, ...birthColumns, id }),
            readStoredTimestamps,
          },
          created: (id) => ({
            ...before,
            contacts: new Set([
              ...before.contacts,
              { id, displayName: fields.displayName },
            ]),
            events: [
              {
                workspaceId: null,
                userId,
                action: AUDIT_ACTION.CREATE,
                resourceId: id,
                resourceType: AUDIT_RESOURCE_TYPE.CONTACT,
              },
            ],
            repairs: new Set([
              { kind: SEARCH_PROJECTION_KIND.contact, sourceId: id },
            ]),
            details: [
              {
                id,
                responsibleAttorneyId: userId,
                ...birthColumns,
                defaultHourlyRate: fields.defaultHourlyRate,
                currency: fields.currency,
              },
            ],
          }),
        });
        const row =
          (await details()).at(0) ?? panic("Missing contact for detail");
        const detail = await getContact.handler(
          createTestHandlerContext<Parameters<typeof getContact.handler>[0]>({
            ...owner,
            audit: NO_AUDIT,
            params: { contactId: row.id },
          }),
        );
        if (isHttpStatusResponse(detail)) {
          return panic("Expected the created contact to be readable");
        }
        deepStrictEqual(detail, {
          ...expectedFields,
          id: row.id,
          ...(await readStoredTimestamps(row.id)),
          dateOfBirth,
          originatingAttorney: null,
          responsibleAttorney: { id: userId, name: "Reviewer", image: null },
          clientMatterCount: 0,
          clientMatters: [],
          partyMatters: [],
          partyCount: 0,
        });
        const encoded = await encodeResponseOutput(
          getContact.config.response[200],
          {
            ...detail,
            internalOnly: true,
          },
        );
        deepStrictEqual(encoded, detail);
        deepStrictEqual(
          await Response.json(encoded).json(),
          await Response.json(detail).json(),
        );
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
