import { useId } from "react";
import type { ReactElement, ReactNode } from "react";

import { useForm, useSelector } from "@tanstack/react-form";
import { useTranslations } from "use-intl";

import { DEFAULT_INVOICE_LAYOUT, INVOICE_LAYOUTS } from "@stll/api-contract";
import type {
  InvoiceLayout,
  SELLER_PROFILE_TEXT_FIELDS,
} from "@stll/api-contract";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import { DialogFooter, DialogPanel } from "@stll/ui/dialog";
import { Field, FieldError, FieldLabel } from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import { Separator } from "@stll/ui/separator";
import { SwitchField } from "@stll/ui/switch";
import { Textarea } from "@stll/ui/textarea";
import { cn } from "@stll/ui/utils";

import { DEFAULT_CURRENCY } from "@/components/billing/format-currency";
import type { TranslationKey } from "@/i18n/types";
import { detached } from "@/lib/detached";
import { CallerFeatureGate } from "@/lib/organization/feature-access/access";
import type { FeatureAdmission } from "@/lib/organization/feature-access/access";
import { CALLER_FEATURE } from "@/lib/organization/feature-access/surfaces";
import type {
  SellerProfile,
  SellerProfileInput,
} from "@/lib/organization/seller-profiles";
import { schemaFormOptions, toFormErrors } from "@/lib/schema";

import {
  SELLER_PROFILE_LIMITS,
  sellerProfileFormSchema,
} from "./seller-profile-form.logic";
import type { SellerProfileTextField } from "./seller-profile-form.logic";

const FIELD_LABELS = {
  legalName: "billing.sellerProfiles.legalName",
  registrationId: "billing.sellerProfiles.registrationId",
  taxId: "common.taxId",
  vatId: "common.vatId",
  registerEntry: "billing.sellerProfiles.registerEntry",
  barRegistration: "billing.sellerProfiles.barRegistration",
  addressLine1: "contacts.importStudio.fields.address_line_1",
  addressLine2: "contacts.importStudio.fields.address_line_2",
  city: "contacts.fields.billingAddressCity",
  postalCode: "contacts.fields.billingAddressPostalCode",
  country: "common.country",
  email: "billing.sellerProfiles.replyEmail",
  iban: "common.anonymizationLabels.iban",
  bic: "billing.sellerProfiles.bic",
  accountNumber: "common.anonymizationLabels.bankAccountNumber",
  defaultCurrency: "billing.sellerProfiles.defaultCurrency",
  footerNotes: "billing.sellerProfiles.footerNotes",
} as const satisfies Record<SellerProfileTextField, string>;

const INVOICE_LAYOUT_COPY = {
  clarity: {
    title: "billing.sellerProfiles.invoiceLayouts.clarity.title",
    description: "billing.sellerProfiles.invoiceLayouts.clarity.description",
  },
  chambers: {
    title: "billing.sellerProfiles.invoiceLayouts.chambers.title",
    description: "billing.sellerProfiles.invoiceLayouts.chambers.description",
  },
} as const satisfies Record<
  InvoiceLayout,
  { title: TranslationKey; description: TranslationKey }
>;

type SellerProfileFieldGroupEntry =
  SellerProfileTextField | "vatPayer" | "invoiceLayout";

const LEGACY_BANK_FIELDS: ReadonlySet<SellerProfileFieldGroupEntry> = new Set([
  "iban",
  "bic",
  "accountNumber",
]);

const FIELD_GROUPS = [
  [
    "legalName",
    "registrationId",
    "taxId",
    "vatId",
    "vatPayer",
    "registerEntry",
    "barRegistration",
  ],
  ["addressLine1", "addressLine2", "city", "postalCode", "country", "email"],
  ["iban", "bic", "accountNumber", "defaultCurrency"],
  ["invoiceLayout", "footerNotes"],
] as const satisfies readonly (readonly SellerProfileFieldGroupEntry[])[];

// Compile-time guard: every text field from the API contract belongs to a group.
true satisfies Exclude<
  (typeof SELLER_PROFILE_TEXT_FIELDS)[number],
  (typeof FIELD_GROUPS)[number][number]
> extends never
  ? true
  : never;

/** A new profile has no logo yet: the upload needs the saved profile's id. */
type SellerProfileFormSubject =
  { type: "new" } | { type: "saved"; profile: SellerProfile; logo: ReactNode };

type SellerProfileFormProps = {
  subject: SellerProfileFormSubject;
  pending: boolean;
  onCancel: () => void;
  onSubmit: (values: SellerProfileInput) => Promise<void>;
};

export const SellerProfileForm = ({
  subject,
  pending,
  onCancel,
  onSubmit,
}: SellerProfileFormProps) => {
  const t = useTranslations();
  const id = useId();
  const schema = sellerProfileFormSchema({
    required: t("common.required"),
    invalidField: t("errors.actionFailed"),
    invalidEmail: t("contacts.communication.invalidEmail"),
    invalidIban: t("billing.sellerProfiles.invalidIban"),
    invalidBic: t("billing.sellerProfiles.invalidBic"),
    invalidCurrency: t("billing.sellerProfiles.invalidCurrency"),
    vatPayerRequiresVatId: t("billing.sellerProfiles.vatPayerRequiresVatId"),
  });
  const form = useForm(
    schemaFormOptions({
      schema,
      submitValues: "schema-output",
      defaultValues: sellerProfileDefaults(
        subject.type === "saved" ? subject.profile : undefined,
      ),
      onSubmit: async ({ value }) => {
        if (pending) {
          return;
        }
        await onSubmit(value);
      },
    }),
  );
  const { errors, dirty } = useSelector(form.store, (state) => ({
    errors: toFormErrors(state.fieldMeta),
    dirty: !state.isDefaultValue,
  }));
  const isSubmitting = useSelector(form.store, (state) => state.isSubmitting);
  const disabled = pending || isSubmitting;

  const renderField = (name: SellerProfileFieldGroupEntry) => {
    if (name === "vatPayer") {
      return (
        <form.Field key={name} name="vatPayer">
          {(field) => (
            <Field className="self-center" name={field.name}>
              <SwitchField
                checked={field.state.value}
                description={t("billing.sellerProfiles.vatPayerHelp")}
                disabled={disabled}
                disabledReason={t("common.saving")}
                id={`${id}-vatPayer`}
                label={t("common.vatPayer")}
                onCheckedChange={(checked) => field.handleChange(checked)}
              />
            </Field>
          )}
        </form.Field>
      );
    }

    if (name === "invoiceLayout") {
      return (
        <form.Field key={name} name="invoiceLayout">
          {(field) => (
            <Field className="sm:col-span-2" name={field.name}>
              <fieldset className="flex min-w-0 flex-col gap-2">
                <Label className="mb-2" render={<legend />}>
                  {t("billing.sellerProfiles.invoiceLayout")}
                </Label>
                {INVOICE_LAYOUTS.map((layout) => (
                  <Label key={layout} variant="choice-card">
                    <input
                      checked={field.state.value === layout}
                      className="accent-primary mt-0.5 size-4 shrink-0"
                      name={`${id}-invoiceLayout`}
                      onBlur={field.handleBlur}
                      onChange={() => field.handleChange(layout)}
                      type="radio"
                      value={layout}
                    />
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span className="text-sm font-medium">
                        {t(INVOICE_LAYOUT_COPY[layout].title)}
                      </span>
                      <span className="text-muted-foreground text-xs">
                        {t(INVOICE_LAYOUT_COPY[layout].description)}
                      </span>
                    </span>
                  </Label>
                ))}
              </fieldset>
              <FieldError />
            </Field>
          )}
        </form.Field>
      );
    }

    const control = (
      <form.Field key={name} name={name}>
        {(field) => (
          <Field
            name={field.name}
            className={cn(name === "footerNotes" && "sm:col-span-2")}
          >
            <FieldLabel htmlFor={`${id}-${name}`}>
              {t(FIELD_LABELS[name])}
            </FieldLabel>
            {name === "footerNotes" ? (
              <Textarea
                id={`${id}-${name}`}
                maxLength={SELLER_PROFILE_LIMITS[name]}
                onBlur={field.handleBlur}
                onChange={(event) =>
                  field.handleChange(event.currentTarget.value)
                }
                rows={3}
                value={field.state.value}
              />
            ) : (
              <Input
                id={`${id}-${name}`}
                dir={
                  name === "iban" ||
                  name === "bic" ||
                  name === "email" ||
                  name === "accountNumber" ||
                  name === "defaultCurrency"
                    ? "ltr"
                    : undefined
                }
                maxLength={SELLER_PROFILE_LIMITS[name]}
                onBlur={field.handleBlur}
                onChange={(event) =>
                  field.handleChange(event.currentTarget.value)
                }
                required={name === "legalName" || name === "defaultCurrency"}
                value={field.state.value}
              />
            )}
            <FieldError />
          </Field>
        )}
      </form.Field>
    );
    return name === "email" ? (
      <CallerFeatureGate key={name} feature={CALLER_FEATURE.invoiceLinks}>
        {(admission) => (
          <SellerReplyEmailField admission={admission}>
            {control}
          </SellerReplyEmailField>
        )}
      </CallerFeatureGate>
    ) : (
      control
    );
  };

  return (
    <Form
      dirty={dirty}
      onDiscard={() => form.reset()}
      layout="sections"
      errors={errors}
      onSubmit={(event) => {
        event.preventDefault();
        if (disabled) {
          return;
        }
        detached(form.handleSubmit(), "seller-profile-form.submit");
      }}
    >
      <DialogPanel>
        {subject.type === "saved" && (
          <div className="mb-5 flex flex-col gap-5">
            {subject.logo}
            <Separator />
          </div>
        )}
        <fieldset className="flex min-w-0 flex-col gap-5" disabled={disabled}>
          {FIELD_GROUPS.map((group, groupIndex) => {
            const visibleFields =
              subject.type === "saved"
                ? group.filter((field) => !LEGACY_BANK_FIELDS.has(field))
                : group;
            if (visibleFields.length === 0) {
              return null;
            }
            return (
              <div key={group[0]} className="flex flex-col gap-5">
                {groupIndex > 0 && <Separator />}
                <div className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2">
                  {visibleFields.map(renderField)}
                </div>
              </div>
            );
          })}
        </fieldset>
      </DialogPanel>
      <DialogFooter>
        <DecisionBar
          footer
          cancel={
            <Button
              type="button"
              variant="outline"
              disabled={disabled}
              disabledReason={t("common.saving")}
              onClick={onCancel}
            >
              {t("common.cancel")}
            </Button>
          }
          main={
            <Button
              type="submit"
              disabled={disabled}
              disabledReason={t("common.saving")}
            >
              {t("common.save")}
            </Button>
          }
        />
      </DialogFooter>
    </Form>
  );
};

function sellerProfileDefaults(profile: SellerProfile | undefined) {
  return {
    ...sellerIdentityDefaults(profile),
    legalName: profile?.legalName ?? "",
    vatPayer: profile?.vatPayer ?? false,
    addressLine1: profile?.addressLine1 ?? "",
    addressLine2: profile?.addressLine2 ?? "",
    city: profile?.city ?? "",
    postalCode: profile?.postalCode ?? "",
    country: profile?.country ?? "",
    email: profile?.email ?? "",
    iban: profile?.iban ?? "",
    bic: profile?.bic ?? "",
    accountNumber: profile?.accountNumber ?? "",
    defaultCurrency: profile?.defaultCurrency ?? DEFAULT_CURRENCY,
    footerNotes: profile?.footerNotes ?? "",
    invoiceLayout: profile?.invoiceLayout ?? DEFAULT_INVOICE_LAYOUT,
  };
}

function sellerIdentityDefaults(profile: SellerProfile | undefined) {
  return {
    registrationId: profile?.registrationId ?? "",
    taxId: profile?.taxId ?? "",
    vatId: profile?.vatId ?? "",
    registerEntry: profile?.registerEntry ?? "",
    barRegistration: profile?.barRegistration ?? "",
  };
}

const SellerReplyEmailField = ({
  children,
}: {
  admission: FeatureAdmission<"invoice-links">;
  children: ReactElement;
}): ReactElement => children;
