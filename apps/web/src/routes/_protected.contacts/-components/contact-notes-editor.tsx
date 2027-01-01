import { useRef, useState } from "react";

import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useLatestCallback, useMountEffect } from "@stll/ui/effects";
import { PlusIcon } from "@stll/ui/icons";
import { Textarea } from "@stll/ui/textarea";

import { useUnsavedField } from "@/hooks/use-unsaved-field";
import { useUpdateContact } from "@/lib/contacts/mutations";
import { detached } from "@/lib/detached";
import { DetailSection } from "@/routes/_protected.contacts/-components/detail-section.pending";
import { EditConflict } from "@/routes/_protected.contacts/-components/edit-conflict";
import type { ContactData } from "@/routes/_protected.contacts/-components/types";
import { useCanEditContact } from "@/routes/_protected.contacts/-components/use-can-edit-contact";

/** The note on the contact: edited in place, or read by who may not. */
export const ContactNotesEditor = ({ contact }: { contact: ContactData }) => {
  const t = useTranslations();
  if (useCanEditContact()) {
    return <NotesField contact={contact} />;
  }
  return contact.notes ? (
    <DetailSection surface="bare" title={t("common.notes")}>
      <NoteText>{contact.notes}</NoteText>
    </DetailSection>
  ) : null;
};

const NoteText = ({ children }: { children: string }) => (
  <p
    className="px-1 text-sm leading-6 wrap-break-word whitespace-pre-wrap select-text"
    dir="auto"
  >
    {children}
  </p>
);

const NotesField = ({ contact }: { contact: ContactData }) => {
  const t = useTranslations();
  const updateContact = useUpdateContact({
    contactId: contact.id,
    changeShows: "beside-field",
  });
  const [scope] = useState(() => ({
    organizationId: contact.organizationId,
    contactId: contact.id,
  }));
  const current = contact.notes ?? "";
  const [edit, setEdit] = useState<{ base: string; text: string } | null>(null);
  // The field shows while someone is in it or its text is not saved yet; the
  // rest of the time the note is plain text.
  const [isOpen, setIsOpen] = useState(false);
  const showsField = isOpen || edit !== null;
  const draft = edit?.text ?? current;
  /** What a save would store; a fresh read may already hold it. */
  const note = draft.trim().length === 0 ? null : draft;
  const isStored = edit === null || (note ?? "") === current;
  const conflict = !isStored && edit.base !== current;
  const skipNextSaveRef = useRef(false);
  const submittedDraft = useRef<string | undefined>(undefined);
  // A conflict asks about the text itself.
  const trackSave = useUnsavedField(conflict || isStored ? null : draft);

  const saveDraft = () => {
    if (isStored) {
      setEdit(null);
      return;
    }
    if (draft === submittedDraft.current) {
      return;
    }
    submittedDraft.current = draft;
    const save = async () => {
      const saved = await Result.tryPromise({
        try: async () =>
          await updateContact.mutateAsync({
            ...scope,
            read: contact,
            notes: note,
          }),
        catch: (error) => error,
      });
      if (saved.isErr()) {
        // Keep the text available for correction or retry on the next blur.
        submittedDraft.current = undefined;
        return false;
      }
      setEdit((active) => (active === edit ? null : active));
      return true;
    };
    detached(trackSave(save), "contact-notes-editor.save");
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

  const field = (
    <>
      <Textarea
        aria-label={t("common.notes")}
        autoFocus={isOpen}
        className="min-h-28"
        disabled={updateContact.isPending}
        onBlur={() => {
          setIsOpen(false);
          handleSave();
        }}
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
        onFocus={() => setIsOpen(true)}
        value={draft}
      />
      {conflict && (
        <EditConflict
          isSaving={updateContact.isPending}
          onKeepMine={saveDraft}
          onTakeTheirs={() => {
            setEdit(null);
            setIsOpen(false);
          }}
          surface="contact-notes"
          theirs={current}
        />
      )}
    </>
  );

  return (
    <DetailSection
      action={
        !showsField && current !== "" ? (
          <Button
            aria-label={`${t("common.edit")}: ${t("common.notes")}`}
            onClick={() => setIsOpen(true)}
            size="sm"
            variant="ghost"
          >
            {t("common.edit")}
          </Button>
        ) : undefined
      }
      surface="bare"
      title={t("common.notes")}
    >
      {showsField && field}
      {!showsField && current !== "" && <NoteText>{current}</NoteText>}
      {!showsField && current === "" && (
        <Button
          className="self-start"
          onClick={() => setIsOpen(true)}
          size="sm"
          variant="ghost"
        >
          <PlusIcon />
          {t("contacts.addNote")}
        </Button>
      )}
    </DetailSection>
  );
};
