import type { ReactNode } from "react";

import {
  ButtonFace,
  FaceLabelPending,
  FieldTriggerFace,
  FormFace,
  InputFace,
} from "@stll/ui/control-face";
import { PlusIcon, Trash2Icon, UploadIcon } from "@stll/ui/icons";
import { SettingsPanel, SettingsRow } from "@stll/ui/settings";

import { PendingText } from "@/components/pending-text";
import { SettingsFoldPending } from "@/routes/_protected.settings/-components/settings-fold.pending";
import { SettingsSectionPending } from "@/routes/_protected.settings/-components/settings-section.pending";

/*
 * The list of terms that are always anonymized, drawn by both phases: the
 * line that adds a term, the terms, and the closed fold on the files an
 * import reads. The live card (`./anonymization-deny-list-card.tsx`) fills
 * it; while only the terms load it shows `AnonymizationEntriesPending` in
 * their place.
 */

type AnonymizationDenyListFrameProps = {
  /** The import button. */
  importAction: ReactNode;
  /** The form that adds a term. */
  addTerm: ReactNode;
  /** A failed read's row, then the terms' rows. */
  children: ReactNode;
  /** The closed fold on the import's files. */
  details: ReactNode;
};

/** The list's section, in both phases. */
export const AnonymizationDenyListFrame = ({
  addTerm,
  children,
  details,
  importAction,
}: AnonymizationDenyListFrameProps) => (
  <SettingsSectionPending
    action={importAction}
    description="settings.organization.anonymization.listDescription"
    title="settings.organization.anonymization.listTitle"
  >
    <SettingsPanel>{addTerm}</SettingsPanel>
    {children}
    {details}
  </SettingsSectionPending>
);

/** The term's field: on a phone it takes a line of its own. */
export const ANONYMIZATION_TERM_CLASS =
  "min-w-0 flex-1 basis-56 max-sm:basis-full";

/** The box of the picker for the term's kind: under the field on a phone, it
 *  keeps the room its name needs beside the add button. */
export const ANONYMIZATION_KIND_CLASS =
  "w-52 max-sm:w-auto max-sm:min-w-40 max-sm:flex-1";

/** Placeholder terms while the list loads. */
const ENTRY_ROWS_PENDING = [
  { key: "a", term: "w-40", label: "w-20" },
  { key: "b", term: "w-56", label: "w-24" },
  { key: "c", term: "w-32", label: "w-16" },
] as const;

/** The terms while they load. */
export const AnonymizationEntriesPending = () =>
  ENTRY_ROWS_PENDING.map((row) => (
    <SettingsRow
      description={<FaceLabelPending className={row.label} />}
      key={row.key}
      title={<FaceLabelPending className={row.term} />}
    >
      <ButtonFace className="me-0.5" size="icon-sm" variant="ghost">
        <Trash2Icon className="size-4" />
      </ButtonFace>
    </SettingsRow>
  ));

/** The section in the page's pending phase. The kind picker shows the kind a
 *  new term starts with. */
export const AnonymizationDenyListCardPending = () => (
  <AnonymizationDenyListFrame
    addTerm={
      <FormFace density="compact" layout="inline">
        <div className={ANONYMIZATION_TERM_CLASS}>
          <InputFace>
            <PendingText
              barClassName="w-32"
              id="settings.organization.anonymization.addPlaceholder"
            />
          </InputFace>
        </div>
        <div className={ANONYMIZATION_KIND_CLASS}>
          <FieldTriggerFace>
            <span className="text-foreground">
              <PendingText
                barClassName="w-24"
                id="common.anonymizationLabels.miscellaneous"
              />
            </span>
          </FieldTriggerFace>
        </div>
        <ButtonFace size="sm" variant="ghost">
          <PlusIcon />
          <PendingText barClassName="w-8" id="common.add" />
        </ButtonFace>
      </FormFace>
    }
    details={<SettingsFoldPending />}
    importAction={
      <ButtonFace size="sm" variant="ghost">
        <UploadIcon />
        <PendingText barClassName="w-12" id="common.import" />
      </ButtonFace>
    }
  >
    <AnonymizationEntriesPending />
  </AnonymizationDenyListFrame>
);
