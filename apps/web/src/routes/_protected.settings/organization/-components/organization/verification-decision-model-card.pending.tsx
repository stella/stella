import type { ReactNode } from "react";

import { SwitchFace } from "@stll/ui/control-face";
import { SettingsRow } from "@stll/ui/settings";

import { PendingText } from "@/components/pending-text";
import { SettingsFoldPending } from "@/routes/_protected.settings/-components/settings-fold.pending";
import { SettingsSectionPending } from "@/routes/_protected.settings/-components/settings-section.pending";

/*
 * Document verification (`VerificationDecisionModelControl`), beside its
 * pending phase: the switch's caption and quiet line at the start, the
 * switch at the end, and why it cannot be turned on under them. It saves as
 * soon as it is flipped, so it stands apart from the rows that wait for the
 * page's save. The live card puts its `Switch` in; the pending phase its
 * face, off (the setting waits on data).
 */

/** Names the row's caption, line and switch (`settingsRowIds`). */
export const VERIFICATION_DECISION_MODEL_ROW_ID =
  "ai-verification-decision-model";

type VerificationDecisionModelFrameProps = {
  /** The switch. */
  control: ReactNode;
  /** Why the switch cannot be turned on, when it cannot. */
  notice?: ReactNode;
  /** The closed details, or their face. */
  details: ReactNode;
};

/** The document verification section, in both phases. */
export const VerificationDecisionModelFrame = ({
  control,
  details,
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
    {details}
  </SettingsSectionPending>
);

/** The section while the AI configuration is read. */
export const VerificationDecisionModelCardPending = () => (
  <VerificationDecisionModelFrame
    control={<SwitchFace />}
    details={<SettingsFoldPending />}
  />
);
