import { useId } from "react";

import { useTranslations } from "use-intl";

import { TEMPLATE_GUIDANCE_MAX_LENGTH } from "@stll/api-contract/limits";
import { Label } from "@stll/ui/label";
import { Textarea } from "@stll/ui/textarea";
import { cn } from "@stll/ui/utils";

import {
  templateFieldsScopeId,
  useUpdateTemplate,
} from "@/features/knowledge/member/use-update-template";
import { useFormatter } from "@/i18n/formatting-context";
import { INLINE_FIELD_SAVE } from "@/routes/knowledge/-components/use-last-field-save";

import { FieldSaveConflict } from "./field-save-conflict";
import { type FieldRefresh, useTextFieldSave } from "./use-text-field-save";

/** Both guidance notes, each saved on blur as its own field of the template
 *  (the same fields the list's guidance dialog writes). Keyed on templateId so
 *  switching templates resets the local drafts. */
export const GuidanceFields = ({
  templateId,
  updatedAt,
  refresh,
  version,
  whenToUse,
  whenNotToUse,
}: {
  templateId: string;
  updatedAt: string;
  refresh: FieldRefresh;
  version: { current: string };
  whenToUse: string | null;
  whenNotToUse: string | null;
}) => {
  const t = useTranslations();
  const updateTemplate = useUpdateTemplate();
  const scopeId = templateFieldsScopeId(templateId);
  const whenNote = useTextFieldSave({
    updatedAt,
    refresh,
    value: whenToUse,
    field: "whenToUse",
    scopeId,
    persist: async (next, draftRevision) =>
      await updateTemplate({
        draftRevision,
        templateId,
        version,
        patch: { whenToUse: next },
        meta: INLINE_FIELD_SAVE,
      }),
    failureTitle: t("templates.saveFailed"),
  });
  const whenNotNote = useTextFieldSave({
    updatedAt,
    refresh,
    value: whenNotToUse,
    field: "whenNotToUse",
    scopeId,
    persist: async (next, draftRevision) =>
      await updateTemplate({
        draftRevision,
        templateId,
        version,
        patch: { whenNotToUse: next },
        meta: INLINE_FIELD_SAVE,
      }),
    failureTitle: t("templates.saveFailed"),
  });

  return (
    <div className="flex flex-col gap-4 p-4">
      <FieldSaveConflict
        choice={whenNote.choice}
        title={t("folio.versionConflictTitle")}
      />
      <GuidanceNote
        label={t("common.whenToUse")}
        onBlur={() => whenNote.save(whenNote.text)}
        onChange={whenNote.change}
        placeholder={t("templates.whenToUsePlaceholder")}
        value={whenNote.text}
      />
      <FieldSaveConflict
        choice={whenNotNote.choice}
        title={t("folio.versionConflictTitle")}
      />
      <GuidanceNote
        label={t("templates.whenNotToUse")}
        onBlur={() => whenNotNote.save(whenNotNote.text)}
        onChange={whenNotNote.change}
        placeholder={t("templates.whenNotToUsePlaceholder")}
        value={whenNotNote.text}
      />
    </div>
  );
};

// The live counter nudges authors well before the shared input limit.
const GUIDANCE_RECOMMENDED_LENGTH = 500;

/** One guidance note: label, a height-capped textarea that scrolls internally
 *  once it fills, and a live character count that warns past the soft limit. */
const GuidanceNote = ({
  label,
  value,
  onChange,
  onBlur,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (next: string) => void;
  onBlur: () => void;
  placeholder: string;
}) => {
  const id = useId();
  const format = useFormatter();
  const overRecommended = value.length > GUIDANCE_RECOMMENDED_LENGTH;
  return (
    <div className="flex flex-col gap-1.5">
      <Label className="text-sm" htmlFor={id}>
        {label}
      </Label>
      <Textarea
        id={id}
        maxLength={TEMPLATE_GUIDANCE_MAX_LENGTH}
        onBlur={onBlur}
        onChange={(e) => onChange(e.target.value)}
        maxRows={8}
        placeholder={placeholder}
        value={value}
      />
      <span
        className={cn(
          "text-2xs self-end tabular-nums",
          overRecommended ? "text-warning" : "text-muted-foreground",
        )}
      >
        {format.number(value.length)}
      </span>
    </div>
  );
};
