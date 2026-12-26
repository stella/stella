import { useId, useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useMountEffect } from "@stll/ui/effects";
import { InlineRenameInput } from "@stll/ui/inline-rename";
import { TruncatedText } from "@stll/ui/truncated-text";

import { useInlineRename } from "@/hooks/use-inline-rename";
import { useFormattingLocale } from "@/i18n/formatting-context";
import {
  useContactFieldPending,
  useUpdateContact,
} from "@/lib/contacts/mutations";
import type { ContactUpdate } from "@/lib/contacts/mutations";
import { contactOptions } from "@/lib/contacts/queries";
import { isContactChangedError } from "@/lib/contacts/save-contact-fields";
import { detached } from "@/lib/detached";
import { notifyUserProblem } from "@/lib/errors/user-toast";
import { DETAIL_ROW_LABEL_CLASS } from "@/routes/_protected.contacts/-components/detail-section.pending";
import { EditConflict } from "@/routes/_protected.contacts/-components/edit-conflict";
import {
  buildContactRatePayload,
  buildNumericContactPayload,
  buildTextContactPayload,
  contactRateInput,
  EDITABLE_FIELD_POLICY,
  getEditableFieldInputAttributes,
  isNumericEditableField,
} from "@/routes/_protected.contacts/-components/editable-row.logic";
import { InfoRow } from "@/routes/_protected.contacts/-components/info-row";
import type {
  ContactData,
  EditableField,
} from "@/routes/_protected.contacts/-components/types";
import { useCanEditContact } from "@/routes/_protected.contacts/-components/use-can-edit-contact";

type EditableRowProps = {
  label: string;
  contact: ContactData;
  /** Told why the draft was refused, or null: as the row appears, and each time
   *  the draft is committed, changed or given up. */
  onDraftChecked?: ((problem: string | null) => void) | undefined;
  /** The row opens as a field: what was pressed to bring it was its value. */
  startsEditing?: boolean | undefined;
} & (
  | { field: "defaultHourlyRate"; value?: never }
  | {
      field: Exclude<EditableField, "defaultHourlyRate">;
      value: string | null | undefined;
    }
);

/** What the field does once its save is answered. */
type SaveSettled = {
  onSaved?: () => void;
  onChanged?: () => void;
};

/** One field of the contact: edited in place, or read by who may not. */
export const EditableRow = (props: EditableRowProps) => {
  const locale = useFormattingLocale();
  if (useCanEditContact()) {
    return <EditableRowField {...props} />;
  }
  const { contact, field, label, value } = props;
  const fact =
    field === "defaultHourlyRate"
      ? contactRateInput(contact.defaultHourlyRate, contact.currency, locale)
      : value;
  return fact ? <InfoRow label={label} value={fact} /> : null;
};

const EditableRowField = ({
  label,
  value,
  field,
  contact,
  onDraftChecked,
  startsEditing = false,
}: EditableRowProps) => {
  const t = useTranslations();
  const locale = useFormattingLocale();
  const updateContact = useUpdateContact({
    contactId: contact.id,
    changeShows: "beside-field",
  });
  const queryClient = useQueryClient();
  const [scope] = useState(() => ({
    organizationId: contact.organizationId,
    contactId: contact.id,
  }));

  const labelId = useId();
  const buttonId = useId();
  const pending = useContactFieldPending(scope, field);
  const policy = EDITABLE_FIELD_POLICY[field];
  const inputAttributes = getEditableFieldInputAttributes(field);

  const rateNeedsCurrency = field === "defaultHourlyRate" && !contact.currency;
  const displayValue =
    field === "defaultHourlyRate"
      ? contactRateInput(contact.defaultHourlyRate, contact.currency, locale)
      : value;
  const errorId = useId();
  const numberProblem = (draft: string): string | null => {
    const isInvalid =
      field === "defaultHourlyRate"
        ? buildContactRatePayload({
            trimmedInput: draft.trim(),
            currency: contact.currency,
            locale,
          }).status === "invalid"
        : isNumericEditableField(field) &&
          buildNumericContactPayload(field, draft.trim()).status === "invalid";
    return isInvalid ? t("billing.invalidNumberFormat") : null;
  };
  const current = displayValue ?? "";
  // What the record held as the field opened: a draft never replaces a value
  // that arrived later without asking.
  const [base, setBase] = useState(current);
  const isConflict = (draft: string) =>
    base !== current &&
    draft.trim() !== base.trim() &&
    draft.trim() !== current.trim();

  const draftProblem = (draft: string): string | null =>
    numberProblem(draft) ??
    (isConflict(draft) ? t("clauses.saveConflictDescription") : null);

  const save = (trimmed: string, settle: SaveSettled) => {
    if (
      policy.valueKind === "text" &&
      policy.maxLength !== null &&
      trimmed.length > policy.maxLength
    ) {
      notifyUserProblem("contact-edit", t("errors.actionFailed"));
      return;
    }

    let payload: ContactUpdate;
    if (field === "defaultHourlyRate") {
      // Cleanup retains this row's currency even after its keyed replacement.
      // Read the cache at commit time so the old draft cannot cross currencies.
      const currentContact = queryClient.getQueryData(
        contactOptions(scope.organizationId, scope.contactId).queryKey,
      );
      if (!currentContact || currentContact.currency !== contact.currency) {
        return;
      }
      const result = buildContactRatePayload({
        trimmedInput: trimmed,
        currency: contact.currency,
        locale,
      });
      if (result.status === "invalid") {
        return;
      }
      payload = result.payload;
    } else if (isNumericEditableField(field)) {
      const result = buildNumericContactPayload(field, trimmed);
      if (result.status === "invalid") {
        return;
      }
      payload = result.payload;
    } else {
      if (field === "displayName" && !trimmed) {
        notifyUserProblem("contact-edit", t("errors.actionFailed"));
        return;
      }
      payload = buildTextContactPayload(field, trimmed);
    }

    updateContact.mutate(
      {
        ...scope,
        read: contact,
        ...payload,
      },
      {
        onSuccess: () => settle.onSaved?.(),
        onError: (error) => {
          if (isContactChangedError(error)) {
            settle.onChanged?.();
          }
        },
      },
    );
  };
  const rename = useInlineRename({
    initial: current,
    commitOnUnmount: true,
    // Every contact field handles the empty case explicitly in
    // `onCommit`: `displayName` toasts (it's required), the
    // numeric fields parse to `null`, and the remaining optional
    // strings send `null` to clear a previously saved value.
    // Declaring a validator opts out of the hook's
    // default "empty draft silently cancels" so users can wipe
    // optional rows such as prefix, tax ID, currency, default
    // hourly rate, or payment terms back to empty.
    // A number that cannot be read keeps its text, with the reason beside it.
    // Neither is a draft sent over a value that changed under it.
    validate: draftProblem,
    onCommit: (trimmed, { setError }) =>
      save(trimmed, {
        // The text comes back into the field, with the choice beside it.
        onChanged: () => {
          setError(t("contacts.changedMeanwhile"));
        },
      }),
  });

  const startEditing = () => {
    setBase(current);
    rename.startEditing();
  };

  useMountEffect(() => {
    // A new row holds no refused draft, whatever the one it replaces said.
    onDraftChecked?.(null);
    if (startsEditing) {
      rename.startEditing();
    }
  });

  if (rename.state.mode === "edit") {
    const { draft } = rename.state;
    const conflict = isConflict(draft);
    // A conflict shows its own text, with the choice beside it.
    const error =
      rename.state.error === undefined ? null : numberProblem(draft);
    return (
      <div className="flex flex-wrap items-baseline gap-2">
        {label && <span className={DETAIL_ROW_LABEL_CLASS}>{label}</span>}
        <InlineRenameInput
          {...inputAttributes}
          aria-describedby={error === null ? undefined : errorId}
          aria-invalid={error === null ? undefined : true}
          aria-label={label}
          className="text-sm"
          dir={policy.valueKind === "text" ? "auto" : undefined}
          maxLength={
            policy.valueKind === "text"
              ? (policy.maxLength ?? undefined)
              : undefined
          }
          onCommit={() => {
            onDraftChecked?.(draftProblem(draft));
            detached(rename.commit(), "editable-row.commit");
          }}
          onValueChange={(next) => {
            onDraftChecked?.(null);
            rename.setDraft(next);
          }}
          onCancel={() => {
            onDraftChecked?.(null);
            rename.cancel();
          }}
          value={draft}
        />
        {error !== null && (
          <span
            className="text-destructive-foreground text-xs"
            id={errorId}
            role="alert"
          >
            {error}
          </span>
        )}
        {conflict && (
          <EditConflict
            isSaving={pending}
            keepMineProblem={numberProblem(draft)}
            // The text stays in the field until it is saved: the record may
            // change again before that.
            onKeepMine={() => save(draft.trim(), { onSaved: rename.cancel })}
            onTakeTheirs={() => {
              onDraftChecked?.(null);
              rename.cancel();
            }}
            surface="contact-field"
            theirs={current}
          />
        )}
      </div>
    );
  }

  return (
    <div className="flex items-baseline gap-2">
      {label && (
        <span className={DETAIL_ROW_LABEL_CLASS} id={labelId}>
          {label}
        </span>
      )}
      {/* Without a currency there is nothing to edit yet: the hint stands as
          plain text (a disabled Button would dim the already subtle hint). */}
      {rateNeedsCurrency ? (
        <TruncatedText className="text-muted-foreground text-sm">
          {t("contacts.billing.selectCurrencyForRate")}
        </TruncatedText>
      ) : (
        <Button
          aria-labelledby={label ? `${labelId} ${buttonId}` : undefined}
          className="min-w-0 overflow-hidden"
          disabled={pending}
          disabledReason={t("common.saving")}
          id={buttonId}
          onClick={startEditing}
          variant="plain"
        >
          <TruncatedText className="hover:text-foreground cursor-text text-sm whitespace-pre">
            {displayValue || <span className="text-muted-foreground">—</span>}
          </TruncatedText>
        </Button>
      )}
    </div>
  );
};
