import type { ReactNode } from "react";

import type { ListGroupTitleTone } from "@stll/ui/list-shell";
import { SettingsSection } from "@stll/ui/settings";

import { PendingText } from "@/components/pending-text";
import type { PendingTextKey } from "@/components/pending-text";

/*
 * A `SettingsSection` (`@stll/ui/settings`) whose title and line are static
 * messages, drawn through `PendingText` so the header that loads keeps its
 * box. Its rows and panels are the caller's. A section whose title is data
 * renders `SettingsSection`.
 *
 * It reads no provider, so a pending view the server paints before the app
 * mounts draws it, and the page that loads draws the real section in the
 * same box.
 */

type SettingsSectionPendingProps = {
  title: PendingTextKey;
  description?: PendingTextKey | undefined;
  tone?: ListGroupTitleTone | undefined;
  /** A quiet trailing action on the header row. */
  action?: ReactNode;
  /** `SettingsRow`s and `SettingsPanel`s. */
  children: ReactNode;
};

/** A settings section whose title and line are static messages. */
export const SettingsSectionPending = ({
  action,
  children,
  description,
  title,
  tone,
}: SettingsSectionPendingProps) => (
  <SettingsSection
    action={action}
    description={
      description === undefined ? undefined : (
        <PendingText barClassName="w-72 max-w-full" id={description} />
      )
    }
    title={<PendingText barClassName="w-28" id={title} />}
    tone={tone}
  >
    {children}
  </SettingsSection>
);
