import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { QueryKey } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type { ContactType } from "@stll/api-contract";
import { useIsMounted } from "@stll/ui/effects";

import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { contactOptions, contactsKeys } from "@/lib/contacts/queries";
import type { ContactDetail } from "@/lib/contacts/queries";
import {
  ContactFieldChangedError,
  isContactChangedError,
  saveContactFields,
} from "@/lib/contacts/save-contact-fields";
import { detached } from "@/lib/detached";
import { toAPIError, unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import { useObservedMutationState } from "@/lib/idempotency/use-observed-mutation-state";
import type { NonEmptyPatch } from "@/lib/mutation-command";
import type { SafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";
import { workspacesKeys } from "@/lib/workspaces/queries";

export type PersonDateOfBirth = NonNullable<ContactDetail["dateOfBirth"]>;

type BankAccount = {
  iban?: string;
  bic?: string;
  accountNumber?: string;
  bankName?: string;
  currency?: string;
};

type BillingAddress = {
  line1?: string;
  line2?: string;
  city?: string;
  state?: string;
  postalCode?: string;
  country?: string;
};

type ContactEmail = {
  type: "work" | "personal" | "other";
  address: string;
  isPrimary: boolean;
  label?: string;
};

type ContactPhone = {
  type: "mobile" | "office" | "home" | "fax" | "other";
  number: string;
  isPrimary: boolean;
  label?: string;
};

type ContactDataBox = {
  id: string;
  isPrimary: boolean;
  label?: string;
};

type ContactCustomField = {
  id: string;
  label: string;
  value: string;
};

type ContactMetadata = {
  dataBoxes?: ContactDataBox[];
  customFields?: ContactCustomField[];
};

type ContactMetadataSection =
  | { dataBoxes: ContactDataBox[]; customFields?: never }
  | { customFields: ContactCustomField[]; dataBoxes?: never };

type CreateContactVars = {
  type: ContactType;
  displayName: string;
  firstName?: string;
  lastName?: string;
  organizationName?: string;
  prefix?: string;
  middleName?: string;
  suffix?: string;
  notes?: string;
  emails?: ContactEmail[];
  phones?: ContactPhone[];
  metadata?: ContactMetadata;
  color?: string;
  registrationNumber?: string;
  taxId?: string;
  vatId?: string;
  vatPayer?: boolean | null;
  bankAccounts?: BankAccount[];
  billingAddress?: BillingAddress;
  defaultHourlyRate?: number;
  currency?: string;
  paymentTermDays?: number;
  originatingAttorneyId?: SafeId<"user">;
  responsibleAttorneyId?: SafeId<"user">;
  dateOfBirth?: PersonDateOfBirth;
  nationalityCodes?: string[];
};

/** `sharedSubmission` is the key of the shared flight the write runs in. */
export const useCreateContact = (sharedSubmission?: QueryKey) => {
  const analytics = useAnalytics();
  const t = useTranslations();
  const queryClient = useQueryClient();

  return useIdempotentMutation({
    sharedSubmission,
    mutationFn: resourceMutation({
      mutation: "createContact",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async (vars: CreateContactVars, request: IdempotentRequest) =>
        unwrapApiResponse(await api.contacts.put(vars, request)),
    }),
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useCreateContact:failure",
        scope: { type: "handler", handlerId: "useCreateContact:failure" },
      });
      notifyUserError(error, t("errors.actionFailed"));
    },
  });
};

export type ContactUpdateFields = {
  displayName: string;
  type: ContactType;
  firstName: string | null;
  lastName: string | null;
  organizationName: string | null;
  prefix: string | null;
  middleName: string | null;
  suffix: string | null;
  notes: string | null;
  emails: ContactEmail[] | null;
  phones: ContactPhone[] | null;
  metadata: ContactMetadataSection;
  color: string | null;
  registrationNumber: string | null;
  taxId: string | null;
  vatId: string | null;
  vatPayer: boolean | null;
  bankAccounts: BankAccount[] | null;
  billingAddress: BillingAddress | null;
  defaultHourlyRate: number | null;
  currency: string | null;
  paymentTermDays: number | null;
  originatingAttorneyId: SafeId<"user"> | null;
  responsibleAttorneyId: SafeId<"user"> | null;
  dateOfBirth: PersonDateOfBirth | null;
  nationalityCodes: string[] | null;
};

export type ContactUpdate = NonEmptyPatch<ContactUpdateFields>;

type UpdateContactVars = {
  organizationId: SafeId<"organization">;
  contactId: SafeId<"contact">;
  /** The contact as the person saw it when they saved. */
  read: ContactDetail;
} & ContactUpdate;

type SendContactUpdateVars = Pick<
  UpdateContactVars,
  "organizationId" | "contactId"
> & { body: ContactUpdate & { expectedUpdatedAt: string } };

const CONTACT_UPDATE_KEY = [...contactsKeys.all, "update"] as const;

// A detail row may remount before the POST or its authoritative detail
// refresh completes. Rates and their currency share the same edit boundary.
export const useContactFieldPending = (
  {
    organizationId,
    contactId,
  }: Pick<UpdateContactVars, "organizationId" | "contactId">,
  field: keyof ContactUpdateFields,
) =>
  useObservedMutationState({
    filters: { mutationKey: CONTACT_UPDATE_KEY, status: "pending" },
    select: ({ variables }) => {
      if (
        typeof variables !== "object" ||
        variables === null ||
        !("organizationId" in variables) ||
        variables.organizationId !== organizationId ||
        !("contactId" in variables) ||
        variables.contactId !== contactId
      ) {
        return false;
      }
      return (
        field in variables ||
        (field === "currency" && "defaultHourlyRate" in variables) ||
        (field === "defaultHourlyRate" && "currency" in variables)
      );
    },
  }).some(Boolean);

type UseUpdateContactOptions = {
  contactId: SafeId<"contact">;
  /** Where a change by someone else to the saved field is settled: beside the
   *  field, which then says so itself, or by a notice on the page. */
  changeShows: "beside-field" | "as-notice";
};

export const useUpdateContact = ({
  contactId: scopedContactId,
  changeShows,
}: UseUpdateContactOptions) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const isMounted = useIsMounted();

  const updateContact = resourceMutation({
    mutation: "updateContact",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async ({
      organizationId,
      contactId,
      body,
    }: SendContactUpdateVars) => {
      const saved = await invokeCapability("contacts.update", async (request) =>
        unwrapApiResponse(
          await api.contacts({ contactId }).post(body, request),
        ),
      );
      // A contact nobody has open is not read again, and the next save
      // still needs the version this one left.
      queryClient.setQueryData(
        contactOptions(organizationId, contactId).queryKey,
        (held) =>
          held?.updatedAt === body.expectedUpdatedAt
            ? { ...held, updatedAt: saved.updatedAt }
            : held,
      );
      return saved;
    },
  });

  return useMutation({
    mutationKey: CONTACT_UPDATE_KEY,
    // One save of a contact at a time, so each is sent against the version the
    // one before it left.
    scope: { id: `contact-update:${scopedContactId}` },
    // Its fields also save while they close. Offline that text waits for the
    // connection: a refusal would find no field to put it back into.
    networkMode: "online",
    mutationFn: async ({
      contactId,
      organizationId,
      read,
      ...fields
    }: UpdateContactVars) => {
      const options = contactOptions(organizationId, contactId);
      return await saveContactFields({
        fields,
        read,
        newest: queryClient.getQueryData(options.queryKey) ?? read,
        readAgain: async () => {
          // A read begun before the refusal can be older than the change, and
          // one that waits for the connection waits for this save too.
          await queryClient.cancelQueries({
            queryKey: options.queryKey,
            exact: true,
          });
          return await queryClient.query({ ...options, staleTime: 0 });
        },
        send: async (body) =>
          await updateContact({ organizationId, contactId, body }),
      });
    },
    onSuccess: async (_data, vars) => {
      // Mutation callbacks outlive page observers. Use the submitted scope even
      // when the route has moved to another contact or organization meanwhile.
      detached(
        queryClient.invalidateQueries({
          queryKey: contactsKeys.lists(vars.organizationId),
        }),
        "contacts.update-lists",
      );
      if (
        vars.displayName !== undefined ||
        vars.responsibleAttorneyId !== undefined
      ) {
        detached(
          queryClient.invalidateQueries({ queryKey: workspacesKeys.all }),
          "contacts.update-workspaces",
        );
      }
      // Detail must settle before another array edit can read its source data.
      await queryClient.invalidateQueries({
        queryKey: contactsKeys.byId(vars.organizationId, vars.contactId),
      });
    },
    onError: (error) => {
      if (isContactChangedError(error)) {
        const isShownBesideField =
          ContactFieldChangedError.is(error) &&
          changeShows === "beside-field" &&
          isMounted();
        if (!isShownBesideField) {
          notifyUserProblem("contact-edit", t("contacts.changedMeanwhile"));
        }
        return;
      }
      analytics.captureError(error, {
        fingerprintKey: "useUpdateContact:failure",
        scope: { type: "handler", handlerId: "useUpdateContact:failure" },
      });
      notifyUserError(error, t("errors.actionFailed"));
    },
  });
};

type DeleteContactVars = {
  contactId: string;
};

export const useDeleteContact = () => {
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const deleteContact = resourceMutation({
    mutation: "deleteContact",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async ({ contactId }: DeleteContactVars) =>
      await invokeCapability("contacts.delete", async (request) => {
        const response = await api
          .contacts({ contactId })
          .delete(undefined, request);

        if (response.error) {
          throw toAPIError(response.error);
        }
      }),
  });

  return useMutation({
    mutationFn: deleteContact,
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useDeleteContact:failure",
        scope: { type: "handler", handlerId: "useDeleteContact:failure" },
      });
    },
  });
};
