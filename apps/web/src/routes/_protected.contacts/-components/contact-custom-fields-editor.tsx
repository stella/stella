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
import {
  DetailRows,
  DetailSection,
} from "@/routes/_protected.contacts/-components/detail-section.pending";
import { InfoRow } from "@/routes/_protected.contacts/-components/info-row";
import type {
  ContactCustomField,
  ContactData,
} from "@/routes/_protected.contacts/-components/types";
import { useCanEditContact } from "@/routes/_protected.contacts/-components/use-can-edit-contact";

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
  const canEdit = useCanEditContact();
  const [adding, setAdding] = useState(false);
  const [labelDraft, setLabelDraft] = useState("");
  const [valueDraft, setValueDraft] = useState("");
  const metadata = getContactMetadata(contact);
  const customFields = normalizeOptionalArray(metadata.customFields);

  const closeAdding = () => {
    setLabelDraft("");
    setValueDraft("");
    setAdding(false);
  };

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
        setAdding(true);
      },
    );
    closeAdding();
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

  if (!canEdit) {
    return (
      <DetailSection title={t("contacts.customFields.title")}>
        <DetailRows>
          {customFields.map(({ id, label, value }) => (
            <InfoRow key={id} label={label} value={value} />
          ))}
        </DetailRows>
      </DetailSection>
    );
  }

  return (
    <DetailSection
      action={
        adding ? (
          <Button onClick={closeAdding} size="sm" variant="ghost">
            {t("common.cancel")}
          </Button>
        ) : (
          <Button onClick={() => setAdding(true)} size="sm" variant="ghost">
            <PlusIcon />
            {t("contacts.customFields.addField")}
          </Button>
        )
      }
      surface="bare"
      title={t("contacts.customFields.title")}
    >
      {(adding || customFields.length > 0) && (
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
          {adding && (
            <Form
              action={() => {
                addCustomField();
              }}
            >
              <div className={CUSTOM_FIELD_ROW_CLASS}>
                <Input
                  aria-label={t("contacts.customFields.labelPlaceholder")}
                  // The row opens on a press that asks for it.
                  autoFocus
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
          )}
        </div>
      )}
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
        aria-label={t("common.removeNamed", { name: field.label })}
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
