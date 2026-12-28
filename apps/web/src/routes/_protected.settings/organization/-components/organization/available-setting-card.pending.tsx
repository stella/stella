import type { ReactNode } from "react";

import { SwitchFace } from "@stll/ui/control-face";
import { SettingsRow } from "@stll/ui/settings";
import { cn } from "@stll/ui/utils";

import { PendingText } from "@/components/pending-text";
import type { PendingTextKey } from "@/components/pending-text";
import { SettingsSectionPending } from "@/routes/_protected.settings/-components/settings-section.pending";

/*
 * An AI setting that needs something of the organization's
 * (`AvailableSettingControl`), beside its pending phase: the switch's caption
 * and quiet line at the start, the switch at the end, and why it cannot be
 * turned on under them. It saves as soon as it is flipped. The live card puts
 * its `Switch` in; the pending phase its face, off (the setting waits on
 * data). Its full wording is the page's closed "Details".
 */

export type AvailableSettingCopy = {
  /** Names the row's caption, line and switch (`settingsRowIds`). */
  id: string;
  /** Its own section, or a row of the section it is put in. */
  section: PendingTextKey | null;
  title: PendingTextKey;
  /** The row's one quiet line. */
  summary: PendingTextKey;
  /**
   * What turning it on needs. An administrator can add an AI key on this very
   * page, so that switch stays and says so; without a decision model there is
   * nothing to do here, so that one is left out.
   */
  whileUnavailable: "explained" | "leftOut";
};

/** The verification verdicts' copy. */
export const VERIFICATION_DECISION_MODEL_COPY = {
  id: "ai-verification-decision-model",
  section: "settings.organization.verificationDecisionModel.section",
  title: "settings.organization.verificationDecisionModel.title",
  summary: "settings.organization.verificationDecisionModel.summary",
  unavailable: "settings.organization.verificationDecisionModel.unavailable",
  whileUnavailable: "leftOut",
} as const satisfies AvailableSettingCopy & { unavailable: string };

/** The copy of suggested skill wording for changes in the law. */
export const LAW_SUGGESTIONS_COPY = {
  id: "ai-law-suggestions",
  section: null,
  title: "settings.organization.lawSuggestions.title",
  summary: "settings.organization.lawSuggestions.summary",
  unavailable: "settings.organization.lawSuggestions.unavailable",
  whileUnavailable: "explained",
} as const satisfies AvailableSettingCopy & { unavailable: string };

type AvailableSettingFrameProps = Pick<
  AvailableSettingCopy,
  "id" | "section" | "summary" | "title"
> & {
  /** The switch. */
  control: ReactNode;
  detail?: ReactNode;
  titleInTrigger?: boolean;
  /** Why the switch cannot be turned on, when it cannot. */
  notice?: ReactNode;
};

/** The setting's row, in both phases. */
export const AvailableSettingFrame = ({
  control,
  detail,
  titleInTrigger = false,
  id,
  notice,
  section,
  summary,
  title,
}: AvailableSettingFrameProps) => {
  const row = (
    <SettingsRow
      description={<PendingText barClassName="w-72 max-w-full" id={summary} />}
      footer={notice}
      id={id}
      interaction="label"
      title={
        <span className={cn(titleInTrigger && "sr-only")}>
          <PendingText barClassName="w-48" id={title} />
        </span>
      }
    >
      {detail}
      {control}
    </SettingsRow>
  );
  return section === null ? (
    row
  ) : (
    <SettingsSectionPending title={section}>{row}</SettingsSectionPending>
  );
};

/** The row while the AI configuration is read. */
export const AvailableSettingCardPending = ({
  id,
  section,
  summary,
  title,
}: AvailableSettingCopy) => (
  <AvailableSettingFrame
    control={<SwitchFace />}
    id={id}
    section={section}
    summary={summary}
    title={title}
  />
);
