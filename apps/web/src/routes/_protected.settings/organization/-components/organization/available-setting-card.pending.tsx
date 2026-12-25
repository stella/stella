import type { ReactNode } from "react";

import { SwitchFace } from "@stll/ui/control-face";
import { SettingsRow, SettingsSection } from "@stll/ui/settings";

import { PendingText } from "@/components/pending-text";
import type { PendingTextKey } from "@/components/pending-text";

/*
 * The row of an AI setting that needs something of the organization's
 * (`AvailableSettingControl`), beside its pending phase: the switch's caption
 * and quiet line at the start, the switch at the end, and why it cannot be
 * turned on under them. The live card puts its `Label` and `Switch` in; the
 * pending phase their faces, off (the setting waits on data).
 */

/** A setting's texts; `unavailable` says what turning it on needs. */
export type AvailableSettingCopy = {
  title: PendingTextKey;
  description: PendingTextKey;
};

/** The verification verdicts' copy. */
export const VERIFICATION_DECISION_MODEL_COPY = {
  title: "settings.organization.verificationDecisionModel.title",
  description: "settings.organization.verificationDecisionModel.description",
  unavailable: "settings.organization.verificationDecisionModel.unavailable",
} as const satisfies AvailableSettingCopy & { unavailable: string };

/** The copy of suggested skill wording for changes in the law. */
export const LAW_SUGGESTIONS_COPY = {
  title: "settings.organization.lawSuggestions.title",
  description: "settings.organization.lawSuggestions.description",
  unavailable: "settings.organization.lawSuggestions.unavailable",
} as const satisfies AvailableSettingCopy & { unavailable: string };

type AvailableSettingFrameProps = {
  /** The switch's caption. */
  label: ReactNode;
  description: ReactNode;
  /** The switch. */
  control: ReactNode;
  /** Why the switch cannot be turned on, when it cannot. */
  notice?: ReactNode;
};

/** The setting's row, in both phases. */
export const AvailableSettingFrame = ({
  control,
  description,
  label,
  notice,
}: AvailableSettingFrameProps) => (
  <SettingsSection>
    <SettingsRow description={description} footer={notice} title={label}>
      {control}
    </SettingsRow>
  </SettingsSection>
);

/** The row while the AI configuration is read. */
export const AvailableSettingCardPending = ({
  description,
  title,
}: AvailableSettingCopy) => (
  <AvailableSettingFrame
    control={<SwitchFace />}
    description={
      <PendingText barClassName="w-96 max-w-full" id={description} />
    }
    label={
      // The live `Label` with its `text-sm font-medium` caption.
      <span className="text-foreground inline-flex items-center gap-2 text-sm font-medium sm:text-sm/4">
        <PendingText barClassName="w-48" id={title} />
      </span>
    }
  />
);
