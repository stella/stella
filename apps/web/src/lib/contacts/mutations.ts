import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type { ContactType } from "@stll/api-contract";
import type { DialogFailureTarget } from "@stll/ui/dialog-failure";

import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { contactsKeys } from "@/lib/contacts/queries";
import type { contactOptions } from "@/lib/contacts/queries";
import { detached } from "@/lib/detached";
import { toAPIError, unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import { useObservedMutationState } from "@/lib/idempotency/use-observed-mutation-state";
import type { NonEmptyPatch } from "@/lib/mutation-command";
import type { SafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";
import { workspacesKeys } from "@/lib/workspaces/queries";

type ContactDetail = NonNullable<
  Awaited<ReturnType<NonNullable<ReturnType<typeof contactOptions>["queryFn"]>>>
>;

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

type CreateContactOptions = {
  /** The dialog the contact is created from; it shows the failure. */
  dialog?: DialogFailureTarget | undefined;
};

export const useCreateContact = ({ dialog }: CreateContactOptions = {}) => {
  const analytics = useAnalytics();
  const t = useTranslations();
  const queryClient = useQueryClient();

  return useIdempotentMutation({
    mutationFn: resourceMutation({
      mutation: "createContact",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async (vars: CreateContactVars, request: IdempotentRequest) =>
        unwrapApiResponse(await api.contacts.put(vars, request)),
    }),
    onMutate: () => dialog?.clear(),
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useCreateContact:failure",
        scope: { type: "handler", handlerId: "useCreateContact:failure" },
      });
      notifyUserError(error, t("errors.actionFailed"), { dialog });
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
} & ContactUpdate;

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

export const useUpdateContact = () => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();

  const updateContact = resourceMutation({
    mutation: "updateContact",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async ({
      contactId,
      organizationId: _organizationId,
      ...body
    }: UpdateContactVars) =>
      await invokeCapability("contacts.update", async (request) =>
        unwrapApiResponse(
          await api.contacts({ contactId }).post(body, request),
        ),
      ),
  });

  return useMutation({
    mutationKey: CONTACT_UPDATE_KEY,
    mutationFn: updateContact,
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
