import { useState } from "react";
import { useFormStatus } from "react-dom";

import { useTranslations } from "use-intl";

import { CONTACT_WRITE_LIMITS } from "@stll/api-contract/limits";
import { Button } from "@stll/ui/button";
import { Form } from "@stll/ui/form";
import { PlusIcon, Trash2Icon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";

import { normalizeOptionalArray } from "@/lib/arrays";
import { detached } from "@/lib/detached";
import { notifyUserProblem } from "@/lib/errors/user-toast";
import { createUuid } from "@/lib/uuid";
import { useContactPatch } from "@/routes/_protected.contacts/-components/contact-caches";
import { getContactMetadata } from "@/routes/_protected.contacts/-components/contact-metadata";
import { DetailSection } from "@/routes/_protected.contacts/-components/detail-section.pending";
import type {
  ContactCustomField,
  ContactData,
} from "@/routes/_protected.contacts/-components/types";

// A saved field's row and the row that adds one share their columns: label,
// value, action.
const CUSTOM_FIELD_ROW_CLASS =
  "grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto]";

export const ContactCustomFieldsEditor = ({
  contact,
}: {
  contact: ContactData;
}) => {
  const t = useTranslations();
  const { isPending, saveContactPatch, saveContactPatchAsync } =
    useContactPatch(contact);
  const [labelDraft, setLabelDraft] = useState("");
  const [valueDraft, setValueDraft] = useState("");
  const metadata = getContactMetadata(contact);
  const customFields = normalizeOptionalArray(metadata.customFields);

  const addCustomField = () => {
    const label = labelDraft.trim();
    if (!label) {
      return;
    }

    // Captured before the optimistic clear below so the rollback callback
    // can restore what the user had typed.
    const previousValueDraft = valueDraft;
    saveContactPatch(
      {
        metadata: {
          customFields: [
            ...customFields,
            {
              id: createUuid(),
              label,
              value: valueDraft.trim(),
            },
          ],
        },
      },
      () => {
        setLabelDraft(label);
        setValueDraft(previousValueDraft);
      },
    );
    setLabelDraft("");
    setValueDraft("");
  };

  const updateCustomField = async (
    fieldId: string,
    patch: ContactCustomField,
  ) => {
    const label = patch.label.trim();
    const value = patch.value.trim();

    if (!label) {
      notifyUserProblem("expected", t("contacts.customFields.labelRequired"));
      return false;
    }

    return await saveContactPatchAsync({
      metadata: {
        customFields: customFields.map((field) =>
          field.id === fieldId
            ? {
                ...patch,
                label,
                value,
              }
            : field,
        ),
      },
    });
  };

  const removeCustomField = (fieldId: string) => {
    saveContactPatch({
      metadata: {
        customFields: customFields.filter((field) => field.id !== fieldId),
      },
    });
  };

  return (
    <DetailSection
      className="md:col-span-2"
      title={t("contacts.customFields.title")}
    >
      <div className="space-y-3">
        {customFields.map((field) => {
          const handleSave = async (patch: ContactCustomField) =>
            await updateCustomField(field.id, patch);
          return (
            <CustomFieldRow
              disabled={isPending}
              field={field}
              key={field.id}
              onRemove={() => removeCustomField(field.id)}
              onSave={handleSave}
            />
          );
        })}
        {customFields.length === 0 && (
          <p className="text-muted-foreground text-sm">
            {t("contacts.customFields.empty")}
          </p>
        )}
        <Form
          action={() => {
            addCustomField();
          }}
        >
          <div className={CUSTOM_FIELD_ROW_CLASS}>
            <Input
              aria-label={t("contacts.customFields.labelPlaceholder")}
              disabled={isPending}
              maxLength={CONTACT_WRITE_LIMITS.customFieldMaxLength.label}
              onChange={(event) => setLabelDraft(event.currentTarget.value)}
              placeholder={t("contacts.customFields.labelPlaceholder")}
              value={labelDraft}
            />
            <Input
              aria-label={t("common.value")}
              disabled={isPending}
              maxLength={CONTACT_WRITE_LIMITS.customFieldMaxLength.value}
              onChange={(event) => setValueDraft(event.currentTarget.value)}
              placeholder={t("common.value")}
              value={valueDraft}
            />
            <AddCustomFieldSubmitButton
              disabled={isPending || labelDraft.trim().length === 0}
              disabledReason={
                isPending ? t("common.saving") : t("common.enterName")
              }
              label={t("contacts.customFields.addField")}
            />
          </div>
        </Form>
      </div>
    </DetailSection>
  );
};

const AddCustomFieldSubmitButton = ({
  disabled,
  disabledReason,
  label,
}: {
  disabled: boolean;
  disabledReason: string;
  label: string;
}) => {
  const t = useTranslations();
  const { pending } = useFormStatus();
  return (
    <Button
      disabled={disabled || pending}
      disabledReason={pending ? t("common.saving") : disabledReason}
      type="submit"
    >
      <PlusIcon className="size-4" />
      {label}
    </Button>
  );
};

const CustomFieldRow = ({
  disabled,
  field,
  onRemove,
  onSave,
}: {
  disabled: boolean;
  field: ContactCustomField;
  onRemove: () => void;
  onSave: (field: ContactCustomField) => Promise<boolean>;
}) => {
  const t = useTranslations();
  const [labelDraft, setLabelDraft] = useState<string | null>(null);
  const [valueDraft, setValueDraft] = useState<string | null>(null);
  const label = labelDraft ?? field.label;
  const value = valueDraft ?? field.value;

  const save = async () => {
    if (label === field.label && value === field.value) {
      setLabelDraft(null);
      setValueDraft(null);
      return;
    }

    const nextField = {
      ...field,
      label: label.trim(),
      value: value.trim(),
    };

    if (!(await onSave(nextField))) {
      return;
    }

    setLabelDraft(null);
    setValueDraft(null);
  };

  return (
    <div className={CUSTOM_FIELD_ROW_CLASS}>
      <Input
        aria-label={t("contacts.customFields.label")}
        disabled={disabled}
        maxLength={CONTACT_WRITE_LIMITS.customFieldMaxLength.label}
        onBlur={() => {
          detached(save(), "contact-custom-fields-editor.save");
        }}
        onChange={(event) => setLabelDraft(event.currentTarget.value)}
        value={label}
      />
      <Input
        aria-label={t("contacts.customFields.value")}
        disabled={disabled}
        maxLength={CONTACT_WRITE_LIMITS.customFieldMaxLength.value}
        onBlur={() => {
          detached(save(), "contact-custom-fields-editor.save");
        }}
        onChange={(event) => setValueDraft(event.currentTarget.value)}
        value={value}
      />
      <Button
        aria-label={t("contacts.customFields.removeField")}
        disabled={disabled}
        disabledReason={t("common.saving")}
        onClick={onRemove}
        size="icon-sm"
        type="button"
        variant="ghost"
      >
        <Trash2Icon className="size-4" />
      </Button>
    </div>
  );
};
