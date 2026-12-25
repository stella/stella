import type { ReactNode } from "react";

import { ButtonFace, FaceLabelPending } from "@stll/ui/control-face";
import { PlusIcon } from "@stll/ui/icons";
import { SettingsPanel, SettingsSection } from "@stll/ui/settings";

import { PendingText } from "@/components/pending-text";

/*
 * The AI providers section (`AIProviderRows`), beside its pending phase: the
 * title, the add action and one quiet line over the provider rows. The live
 * section puts its add button and its rows in; the pending phase the add
 * button's face and one row in the shape of the empty list's line, so an
 * organization without keys loads in place. It never draws a stored key: none
 * is known yet.
 */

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
  addAction,
  children,
  description,
}: {
  /** The add provider button, or its face. */
  addAction?: ReactNode;
  /** The provider rows, then what belongs to all of them. */
  children: ReactNode;
  /** Whether the organization needs a key, once that is known. */
  description?: ReactNode;
}) => (
  <SettingsSection
    action={addAction}
    description={description}
    title={
      <PendingText
        barClassName="w-24"
        id="organization.aiConfig.providersPanel"
      />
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
  <AIProviderRowsFrame
    description={<ProviderKeyNeedPending />}
    addAction={
      <ButtonFace size="sm" variant="ghost">
        <PlusIcon />
        <PendingText
          barClassName="w-20"
          id="organization.aiConfig.addProvider"
        />
      </ButtonFace>
    }
  >
    <SettingsPanel inset="flush">
      <div className="flex min-h-14 items-center px-4 text-sm">
        <FaceLabelPending className="w-40" />
      </div>
    </SettingsPanel>
  </AIProviderRowsFrame>
);
