import { useId, useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useMountEffect } from "@stll/ui/effects";
import { InlineRenameInput } from "@stll/ui/inline-rename";
import { TruncatedText } from "@stll/ui/truncated-text";

import { useInlineRename } from "@/hooks/use-inline-rename";
import { useUnsavedField } from "@/hooks/use-unsaved-field";
import { useFormattingLocale } from "@/i18n/formatting-context";
import {
  useContactFieldPending,
  useUpdateContact,
} from "@/lib/contacts/mutations";
import type { ContactUpdate } from "@/lib/contacts/mutations";
import { contactOptions } from "@/lib/contacts/queries";
import { detached } from "@/lib/detached";
import { notifyUserProblem } from "@/lib/errors/user-toast";
import { DETAIL_ROW_LABEL_CLASS } from "@/routes/_protected.contacts/-components/detail-section.pending";
import { EditConflict } from "@/routes/_protected.contacts/-components/edit-conflict";
import {
  buildContactRatePayload,
  buildNumericContactPayload,
  buildTextContactPayload,
  contactRateInput,
  draftAsStored,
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
  onRefused?: () => void;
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
  // The field stays, with this text, until its save is answered: one that came
  // back would take the focus from where the person went on.
  const [sent, setSent] = useState<string | null>(null);
  const isSame = (draft: string, held: string) => {
    const { currency } = contact;
    return (
      draftAsStored({ field, draft, currency, locale }) ===
      draftAsStored({ field, draft: held, currency, locale })
    );
  };
  const isChange = (draft: string) =>
    !isSame(draft, base) && !isSame(draft, current);
  const isConflict = (draft: string) => base !== current && isChange(draft);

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

    const store = async () => {
      // The mutation says itself why it was refused.
      const saved = await Result.tryPromise(
        async () =>
          await updateContact.mutateAsync({
            ...scope,
            read: contact,
            ...payload,
          }),
      );
      return Result.isOk(saved);
    };
    const send = async () => {
      setSent(trimmed);
      const isStored = await trackSave(store);
      (isStored ? settle.onSaved : settle.onRefused)?.();
      setSent(null);
    };
    detached(send(), "editable-row.save");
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
    onCommit: (trimmed, { setError }) => {
      // Written differently only, or stored by a save whose answer was lost.
      if (!isChange(trimmed)) {
        return;
      }
      save(trimmed, {
        // The text can be edited again; a change meanwhile brings its choice.
        onRefused: () => {
          setError(t("errors.actionFailed"));
        },
      });
    },
  });
  const typed = rename.state.mode === "edit" ? rename.state.draft : sent;
  // A conflict in the open field reports itself.
  const conflict =
    rename.state.mode === "edit" && isConflict(rename.state.draft);
  const trackSave = useUnsavedField(
    typed !== null && isChange(typed) && !conflict ? typed.trim() : null,
  );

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

  if (typed !== null) {
    const draft = typed;
    const commit = () => {
      onDraftChecked?.(draftProblem(draft));
      detached(rename.commit(), "editable-row.commit");
    };
    const close = () => {
      onDraftChecked?.(null);
      rename.cancel();
    };
    // A conflict shows its own text, with the choice beside it.
    const error =
      rename.state.mode === "view" || rename.state.error === undefined
        ? null
        : numberProblem(draft);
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
          // Leaving it again sends a refused text again.
          onBlur={commit}
          onCommit={commit}
          onValueChange={(next) => {
            onDraftChecked?.(null);
            rename.setDraft(next);
          }}
          onCancel={() => {
            if (sent === null) {
              close();
            }
          }}
          readOnly={sent !== null}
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
            onKeepMine={() => save(draft.trim(), { onSaved: close })}
            onTakeTheirs={close}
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
