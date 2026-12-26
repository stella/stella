import type { ComponentProps, ReactNode } from "react";

import {
  FaceLabelPending,
  FieldFace,
  FieldTriggerFace,
  InputFace,
  LabelFace,
  SwitchFace,
} from "@stll/ui/control-face";
import { SettingsPanel, SettingsRow, SettingsSection } from "@stll/ui/settings";

import { PendingText } from "@/components/pending-text";
import type { PendingTextKey } from "@/components/pending-text";

/*
 * The matter numbering page's layout, drawn by both phases: the number's
 * rows (shown beside the name or not, its pattern, a custom pattern, its
 * digits and the next number), then the pattern new documents are named by.
 * The live card fills the rows with its controls; the pending phase with
 * their faces, so the card that loads lands in its own box.
 */

type MatterNumberingCardFrameProps = {
  /** The number's `SettingsRow`s. */
  children: ReactNode;
  /** The document name pattern's field and its sample name. */
  documentNaming: ReactNode;
};

/** The matter numbering card, in both phases. */
export const MatterNumberingCardFrame = ({
  children,
  documentNaming,
}: MatterNumberingCardFrameProps) => (
  <>
    <SettingsSection>{children}</SettingsSection>
    <SettingsSection>
      <SettingsPanel>
        <div className="flex flex-col gap-3">{documentNaming}</div>
      </SettingsPanel>
    </SettingsSection>
  </>
);

/** The next matter's number, at the end of its row. */
export const NextMatterNumberRow = ({ children }: { children: ReactNode }) => (
  <SettingsRow
    title={
      <PendingText
        barClassName="w-28"
        id="organization.matterNumber.nextPreview"
      />
    }
  >
    {children}
  </SettingsRow>
);

/** The next number while it is worked out. */
export const NextMatterNumberPending = () => (
  <FaceLabelPending className="w-16" />
);

const RowPending = ({
  children,
  control,
  description,
  label,
}: {
  label: PendingTextKey;
  description?: PendingTextKey | undefined;
  control?: ComponentProps<typeof SettingsRow>["control"];
  /** The control's face. */
  children: ReactNode;
}) => (
  <SettingsRow
    control={control}
    description={
      description !== undefined && (
        <PendingText barClassName="w-72 max-w-full" id={description} />
      )
    }
    title={<PendingText barClassName="w-32" id={label} />}
  >
    {children}
  </SettingsRow>
);

const PickerFacePending = () => (
  <FieldTriggerFace className="w-72 max-sm:w-full">
    <FaceLabelPending className="w-32" />
  </FieldTriggerFace>
);

/**
 * The card while the organization's settings load. A stored custom pattern
 * adds its row once the settings are there.
 */
export const MatterNumberingCardPending = () => (
  <MatterNumberingCardFrame
    documentNaming={
      <FieldFace>
        <LabelFace>
          <PendingText
            barClassName="w-24"
            id="organization.documentNaming.pattern"
          />
        </LabelFace>
        <InputFace>
          <FaceLabelPending className="w-48" />
        </InputFace>
      </FieldFace>
    }
  >
    <RowPending
      description="organization.matterNumber.showInTitleDescription"
      label="organization.matterNumber.showInTitle"
    >
      <SwitchFace />
    </RowPending>
    <RowPending control="fill" label="organization.matterNumber.pattern">
      <PickerFacePending />
    </RowPending>
    <RowPending
      control="fill"
      description="organization.matterNumber.paddingDescription"
      label="organization.matterNumber.padding"
    >
      <PickerFacePending />
    </RowPending>
    <NextMatterNumberRow>
      <NextMatterNumberPending />
    </NextMatterNumberRow>
  </MatterNumberingCardFrame>
);
