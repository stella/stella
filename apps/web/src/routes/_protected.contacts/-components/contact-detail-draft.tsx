import { useRef, useState } from "react";
import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useLatestCallback, useMountEffect } from "@stll/ui/effects";
import { stellaToast } from "@stll/ui/toast";

import { DraftConflictNotice } from "@/components/draft-conflict-notice";
import { UnsavedWorkDialog } from "@/components/unsaved-work-dialog";
import { useCanEditContact } from "@/hooks/use-can-edit-contact";
import type { useDetailDraft } from "@/hooks/use-detail-draft";
import { useUnsavedWork } from "@/hooks/use-unsaved-work";
import { useUpdateContact } from "@/lib/contacts/mutations";
import type { ContactUpdate } from "@/lib/contacts/mutations";
import { notifyUserProblem } from "@/lib/errors/user-toast";
import type { ContactData } from "@/routes/_protected.contacts/-components/types";

type DetailDraft = Pick<
  ReturnType<typeof useDetailDraft>,
  "conflict" | "dirty" | "release"
> & { label: string };

type ContactDetailFormOptions = {
  contact: ContactData;
  surface: "contact-billing-address" | "contact-person-details";
  drafts: readonly DetailDraft[];
  /** Why the drafts cannot be saved as they are; null when they can. */
  problem: string | null;
  /** The write that stores the drafts; read only while one is dirty. */
  patch: () => ContactUpdate;
};

/** One saved group of a contact's details: its drafts, their write, and what
 *  happens to them when someone leaves or the contact changes elsewhere. */
export const useContactDetailForm = ({
  contact,
  surface,
  drafts,
  problem,
  patch,
}: ContactDetailFormOptions) => {
  const t = useTranslations();
  const canEdit = useCanEditContact();
  const updateContact = useUpdateContact();
  const [scope] = useState(() => ({
    organizationId: contact.organizationId,
    contactId: contact.id,
  }));
  const conflicts = drafts.filter((draft) => draft.conflict);
  const conflict = conflicts.length > 0;
  const dirty = drafts.some((draft) => draft.dirty);
  const requiresDecision =
    conflict || problem !== null || updateContact.isError;
  const blocker = useUnsavedWork({
    surface,
    guard: "confirm-navigation",
    isDirty: dirty,
    shouldBlockNavigation: () => requiresDecision,
  });

  const submitted = useRef(false);
  const save = () => {
    if (!dirty || conflict || submitted.current) {
      return;
    }
    if (problem !== null) {
      notifyUserProblem("expected", problem);
      return;
    }
    submitted.current = true;
    updateContact.mutate(
      { ...scope, ...patch() },
      {
        onSuccess: () => {
          for (const draft of drafts) {
            draft.release();
          }
          stellaToast.add({ title: t("contacts.saved"), type: "success" });
        },
        onError: () => {
          submitted.current = false;
        },
      },
    );
  };

  /** Every edit goes through here: a new edit ends the last refusal. */
  const change = (apply: () => void) => {
    if (!canEdit || updateContact.isPending) {
      return;
    }
    submitted.current = false;
    if (updateContact.isError) {
      updateContact.reset();
    }
    apply();
  };

  const flush = useLatestCallback(() => {
    if (!requiresDecision) {
      save();
    }
  });
  useMountEffect(() => () => flush());

  return {
    blocker,
    canEdit,
    change,
    conflicts,
    dirty,
    pending: updateContact.isPending,
    save,
  };
};

type ContactDetailFormProps = {
  form: ReturnType<typeof useContactDetailForm>;
  children: ReactNode;
};

/** The group's fields, over the choice a conflict needs or the save button. */
export const ContactDetailForm = ({
  form: { blocker, canEdit, conflicts, dirty, pending, save },
  children,
}: ContactDetailFormProps) => {
  const t = useTranslations();
  return (
    <>
      <fieldset disabled={pending || !canEdit} inert={pending}>
        {children}
      </fieldset>
      <UnsavedWorkDialog blocker={blocker} />
      <DraftConflictNotice conflicts={conflicts} />
      {dirty && conflicts.length === 0 && (
        <div className="mt-4 flex justify-end">
          <Button loading={pending} onClick={save} type="button">
            {t("common.save")}
          </Button>
        </div>
      )}
    </>
  );
};
