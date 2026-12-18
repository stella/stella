import { useRef, useState } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useLatestCallback, useMountEffect } from "@stll/ui/effects";
import { Textarea } from "@stll/ui/textarea";

import { UnsavedWorkDialog } from "@/components/unsaved-work-dialog";
import { useUnsavedWork } from "@/hooks/use-unsaved-work";
import { useUpdateContact } from "@/lib/contacts/mutations";
import type { ContactData } from "@/routes/_protected.contacts/-components/types";

export const ContactNotesEditor = ({ contact }: { contact: ContactData }) => {
  const t = useTranslations();
  const updateContact = useUpdateContact();
  const [scope] = useState(() => ({
    organizationId: contact.organizationId,
    contactId: contact.id,
  }));
  const current = contact.notes ?? "";
  const [edit, setEdit] = useState<{ base: string; text: string } | null>(null);
  const draft = edit?.text ?? current;
  const conflict = edit !== null && edit.base !== current && draft !== current;
  const blocker = useUnsavedWork({
    surface: "contact-notes",
    guard: "confirm-navigation",
    isDirty: conflict,
  });
  const skipNextSaveRef = useRef(false);
  const submittedDraft = useRef<string | undefined>(undefined);

  const saveDraft = () => {
    if (draft === current || draft === submittedDraft.current) {
      return;
    }
    submittedDraft.current = draft;
    updateContact.mutate(
      {
        ...scope,
        notes: draft.trim().length === 0 ? null : draft,
      },
      {
        onSuccess: () => {
          setEdit((active) => (active === edit ? null : active));
        },
        onError: () => {
          // Keep the text available for correction or retry on the next blur.
          submittedDraft.current = undefined;
        },
      },
    );
  };

  // An incidental blur or an unmount must never choose between two edits.
  const handleSave = () => {
    if (skipNextSaveRef.current) {
      skipNextSaveRef.current = false;
      return;
    }
    if (!conflict) {
      saveDraft();
    }
  };
  const flush = useLatestCallback(handleSave);
  useMountEffect(() => () => flush());

  return (
    <>
      <Textarea
        aria-label={t("common.notes")}
        className="min-h-28"
        disabled={updateContact.isPending}
        onBlur={handleSave}
        onChange={(event) => {
          submittedDraft.current = undefined;
          const text = event.currentTarget.value;
          setEdit(
            text === current ? null : { base: edit?.base ?? current, text },
          );
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            skipNextSaveRef.current = true;
            setEdit(null);
            event.preventDefault();
            event.currentTarget.blur();
          }
        }}
        placeholder="—"
        value={draft}
      />
      <UnsavedWorkDialog blocker={blocker} />
      {conflict && (
        <div role="alert" className="grid gap-2 text-sm">
          <p>{t("clauses.saveConflictDescription")}</p>
          <p className="wrap-break-word whitespace-pre-wrap" dir="auto">
            {current || "—"}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              disabled={updateContact.isPending}
              disabledReason={t("common.saving")}
              onClick={saveDraft}
            >
              {t("clauses.keepMyText")}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={updateContact.isPending}
              disabledReason={t("common.saving")}
              onClick={() => setEdit(null)}
            >
              {t("clauses.takeTheirText")}
            </Button>
          </div>
        </div>
      )}
    </>
  );
};
