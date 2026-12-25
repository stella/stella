import type { ReactNode } from "react";

import { SwitchFace } from "@stll/ui/control-face";
import { SettingsRow } from "@stll/ui/settings";

import { PendingText } from "@/components/pending-text";
import { SettingsFoldPending } from "@/routes/_protected.settings/-components/settings-fold.pending";
import { SettingsSectionPending } from "@/routes/_protected.settings/-components/settings-section.pending";

/*
 * Where AI runs (`WhereAIRunsSection`), beside its pending phase: whether AI
 * actions run on members' computers, then the most chat may do there without
 * asking. Both save as soon as they are changed. The pending phase draws the
 * first row; the second is offered per person and joins once read.
 */

/** Names the desktop row's title, line and switch (`settingsRowIds`). */
export const DESKTOP_AI_ACTIONS_ROW_ID = "ai-desktop-actions";

/** The section in both phases. */
export const WhereAIRunsFrame = ({
  children,
  details,
}: {
  children: ReactNode;
  /** The closed details, or their face. */
  details: ReactNode;
}) => (
  <SettingsSectionPending title="settings.organization.aiPage.runs">
    {children}
    {details}
  </SettingsSectionPending>
);

/** The desktop row in both phases. */
export const DesktopAIActionsFrame = ({
  children,
  notice,
}: {
  /** The switch, or its face. */
  children?: ReactNode;
  /** A failed read's line. */
  notice?: ReactNode;
}) => (
  <SettingsRow
    description={
      <PendingText
        barClassName="w-80 max-w-full"
        id="settings.organization.desktopAIActions.summary"
      />
    }
    footer={notice}
    id={DESKTOP_AI_ACTIONS_ROW_ID}
    interaction="label"
    title={
      <PendingText
        barClassName="w-56"
        id="settings.organization.desktopAIActions.title"
      />
    }
  >
    {children}
  </SettingsRow>
);

/** The desktop row while the organization settings are read. */
export const DesktopAIActionsPending = () => (
  <DesktopAIActionsFrame>
    <SwitchFace />
  </DesktopAIActionsFrame>
);

/** The section while the organization settings are read. */
export const WhereAIRunsSectionPending = () => (
  <WhereAIRunsFrame details={<SettingsFoldPending />}>
    <DesktopAIActionsPending />
  </WhereAIRunsFrame>
);
