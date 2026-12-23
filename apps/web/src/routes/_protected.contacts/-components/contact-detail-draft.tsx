import { useRef, useState } from "react";
import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useLatestCallback, useMountEffect } from "@stll/ui/effects";
import { stellaToast } from "@stll/ui/toast";

import { UnsavedWorkDialog } from "@/components/unsaved-work-dialog";
import { useUnsavedWork } from "@/hooks/use-unsaved-work";
import { useUpdateContact } from "@/lib/contacts/mutations";
import type { ContactUpdate } from "@/lib/contacts/mutations";
import { notifyUserProblem } from "@/lib/errors/user-toast";
import type { ContactData } from "@/routes/_protected.contacts/-components/types";

// A refresh owns untouched fields. Only a user edit can create a patch,
// and a divergent read of that same field cannot be resolved by leaving.
export const useDetailDraft = <T,>(current: T, key: (value: T) => string) => {
  const [edit, setEdit] = useState<{ base: string; value: T } | null>(null);
  const latest = key(current);
  // An empty date can still carry the selected precision. Keep this UI
  // choice while the source is unchanged but never publish it as an edit.
  const active =
    edit !== null && (edit.base === latest || key(edit.value) !== edit.base)
      ? edit
      : null;
  const dirty = active !== null && key(active.value) !== latest;
  return {
    value: active === null ? current : active.value,
    dirty,
    conflict: dirty && active.base !== latest,
    change: (value: T) =>
      setEdit({
        base: dirty && key(value) !== latest ? active.base : latest,
        value,
      }),
    release: () => setEdit((pending) => (pending === edit ? null : pending)),
  };
};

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
    if (updateContact.isPending) {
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
  form: { blocker, conflicts, dirty, pending, save },
  children,
}: ContactDetailFormProps) => {
  const t = useTranslations();
  return (
    <>
      <fieldset disabled={pending} inert={pending}>
        {children}
      </fieldset>
      <UnsavedWorkDialog blocker={blocker} />
      {conflicts.length > 0 && (
        <div className="flex flex-col gap-2">
          <p role="alert">
            {conflicts.map(({ label }) => label).join(", ")}.{" "}
            {t("errors.apiCodes.versionConflict")}{" "}
            {t("common.reloadDiscardChanges")}
          </p>
          <Button
            className="self-start"
            type="button"
            onClick={() => {
              for (const draft of conflicts) {
                draft.release();
              }
            }}
          >
            {t("common.reload")}
          </Button>
        </div>
      )}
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
