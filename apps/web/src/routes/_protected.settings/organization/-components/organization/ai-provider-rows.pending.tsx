import type { ReactNode } from "react";

import { ButtonFace, FaceLabelPending } from "@stll/ui/control-face";
import { PlusIcon, Trash2Icon } from "@stll/ui/icons";
import { LIST_ITEM_ROW_CLASS } from "@stll/ui/list-shell";
import { SettingsSection } from "@stll/ui/settings";
import { cn } from "@stll/ui/utils";

import { PendingText } from "@/components/pending-text";
import { SettingsFoldPending } from "@/routes/_protected.settings/-components/settings-fold.pending";

/*
 * The AI providers section (`AIProviderRows`), beside its pending phase: the
 * title, the add action and one quiet line over the provider rows. The live
 * section puts its add button and its rows in; the pending phase the add
 * button's face, one placeholder row in a stored provider's shape (name, the
 * modes it serves, masked key, replace and remove) and the closed Advanced
 * fold, as most configured organizations have.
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
  /** Whether the organization needs a key, or the generic line. */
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

/** The providers group while the stored configuration is read. */
export const AIProviderRowsPending = () => (
  <AIProviderRowsFrame
    description={
      <PendingText
        barClassName="w-72 max-w-full"
        id="organization.aiConfig.providersDescription"
      />
    }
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
    <li aria-hidden="true" className="flex">
      <div className={cn(LIST_ITEM_ROW_CLASS, "flex-col items-stretch")}>
        <div className={AI_PROVIDER_ROW_LINE_CLASS}>
          <span className={AI_PROVIDER_NAME_CLASS}>
            <span className="text-sm font-medium">
              <FaceLabelPending className="w-20" />
            </span>
            <span className="text-xs">
              <FaceLabelPending className="w-40" />
            </span>
          </span>
          <span className={AI_PROVIDER_KEY_CLASS}>
            <span className="font-mono text-xs">
              <FaceLabelPending className="w-28" />
            </span>
            <ButtonFace size="sm" variant="ghost">
              <PendingText
                barClassName="w-16"
                id="organization.aiConfig.replaceKey"
              />
            </ButtonFace>
            <ButtonFace size="icon" variant="ghost">
              <Trash2Icon />
            </ButtonFace>
          </span>
        </div>
      </div>
    </li>
    <SettingsFoldPending label="common.advanced" />
  </AIProviderRowsFrame>
);
