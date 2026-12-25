import type { ReactNode } from "react";

import { SwitchFace } from "@stll/ui/control-face";
import { SettingsRow } from "@stll/ui/settings";

import { PendingText } from "@/components/pending-text";
import { SettingsSectionPending } from "@/routes/_protected.settings/-components/settings-section.pending";

/*
 * Document verification (`VerificationDecisionModelControl`): the switch's
 * caption and quiet line at the start, the switch at the end. It saves as
 * soon as it is flipped, so it stands apart from the rows that wait for the
 * page's save. The page's pending phase draws it where the cached settings
 * admit the feature.
 */

/** Names the row's caption, line and switch (`settingsRowIds`). */
export const VERIFICATION_DECISION_MODEL_ROW_ID =
  "ai-verification-decision-model";

type VerificationDecisionModelFrameProps = {
  /** The switch. */
  control: ReactNode;
  /** That the model behind a switch left on is gone. */
  notice?: ReactNode;
};

/** The document verification section. */
export const VerificationDecisionModelFrame = ({
  control,
  notice,
}: VerificationDecisionModelFrameProps) => (
  <SettingsSectionPending title="settings.organization.verificationDecisionModel.section">
    <SettingsRow
      description={
        <PendingText
          barClassName="w-72 max-w-full"
          id="settings.organization.verificationDecisionModel.summary"
        />
      }
      footer={notice}
      id={VERIFICATION_DECISION_MODEL_ROW_ID}
      interaction="label"
      title={
        <PendingText
          barClassName="w-48"
          id="settings.organization.verificationDecisionModel.title"
        />
      }
    >
      {control}
    </SettingsRow>
  </SettingsSectionPending>
);

/** The section while the setting is read. */
export const VerificationDecisionModelSectionPending = () => (
  <VerificationDecisionModelFrame control={<SwitchFace />} />
);
