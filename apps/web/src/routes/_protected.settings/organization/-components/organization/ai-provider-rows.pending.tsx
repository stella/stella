import type { ReactNode } from "react";

import { FaceLabelPending } from "@stll/ui/control-face";
import { SettingsRow, SettingsSection } from "@stll/ui/settings";

import { PendingText } from "@/components/pending-text";

/** A provider row's first line: picker or name, key, actions. */
export const AI_PROVIDER_ROW_LINE_CLASS =
  "flex min-w-0 flex-wrap items-center gap-2";

/** A stored provider's name over the modes it serves. */
export const AI_PROVIDER_NAME_CLASS =
  "flex min-w-36 flex-1 basis-36 flex-col gap-0.5";

/** A stored provider's masked key and its actions, at the row's end. */
export const AI_PROVIDER_KEY_CLASS =
  "ms-auto flex max-w-full flex-wrap items-center justify-end gap-2";

/** The providers section in both phases. */
export const AIProviderRowsFrame = ({
  children,
  description,
}: {
  /** The provider rows, then what belongs to all of them. */
  children: ReactNode;
  /** Whether the organization needs a key, once that is known. */
  description?: ReactNode;
}) => (
  <SettingsSection
    description={description}
    title={
      <PendingText barClassName="w-24" id="organization.aiConfig.yourAI" />
    }
  >
    {children}
  </SettingsSection>
);

/** The section's line until it is known whether the organization needs a key. */
export const ProviderKeyNeedPending = () => (
  <FaceLabelPending className="w-72 max-w-full" />
);

/** The providers group while the stored configuration is read. */
export const AIProviderRowsPending = () => (
  <AIProviderRowsFrame>
    <SettingsRow title={<FaceLabelPending className="w-36" />} />
    <SettingsRow title={<FaceLabelPending className="w-40" />} />
    <SettingsRow title={<FaceLabelPending className="w-32" />} />
  </AIProviderRowsFrame>
);
