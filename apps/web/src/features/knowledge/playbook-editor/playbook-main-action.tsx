import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";

import { isCapabilityActionVisible } from "@/lib/organization/feature-access/action-capabilities.logic";
import {
  CapabilityAction,
  useActionCapabilities,
} from "@/lib/organization/feature-access/capability-actions";

export type PlaybookSaveButton = {
  disabled: boolean;
  disabledReason: string;
  loading: boolean;
  onSave: () => void;
};

type PlaybookMainActionProps = {
  /** Checks a contract against the saved playbook; undefined where it cannot. */
  onCheck: (() => void) | undefined;
  /** Something on screen is not saved, or was never saved. */
  unsaved: boolean;
  save: PlaybookSaveButton;
};

/**
 * Saves while something is unsaved and checks a contract otherwise, so a check
 * never runs on rules other than the ones on screen. One button for both: the
 * focus stays on it when it changes, and the second press of a double click on
 * Save is still counted as one.
 */
export const PlaybookMainAction = ({
  onCheck,
  unsaved,
  save,
}: PlaybookMainActionProps) => {
  const t = useTranslations();
  const chat = {
    capability: onCheck === undefined ? null : "chat",
  } as const;
  const resolved = useActionCapabilities(chat);
  const availability = resolved.capabilities.chat.type;
  // Until it is known whether a chat can start, the button holds its place.
  const pending = availability === "pending";
  const check =
    !unsaved &&
    availability !== "error" &&
    (pending || isCapabilityActionVisible(chat, resolved))
      ? onCheck
      : undefined;
  return (
    <CapabilityAction
      action={check === undefined || pending ? { capability: null } : chat}
      surface="control"
    >
      {(capabilityProps) => (
        <Button
          disabled={check === undefined ? save.disabled : pending}
          disabledReason={check === undefined ? save.disabledReason : undefined}
          loading={check === undefined && save.loading}
          onClick={(event) => {
            if (check === undefined) {
              save.onSave();
              return;
            }
            if (event.detail <= 1) {
              check();
            }
          }}
          type="button"
          {...capabilityProps}
        >
          <span className="grid">
            <span aria-hidden className="invisible col-start-1 row-start-1">
              {t("common.save")}
            </span>
            {onCheck !== undefined && (
              <span aria-hidden className="invisible col-start-1 row-start-1">
                {t("knowledge.playbooks.checkContract")}
              </span>
            )}
            <span className="col-start-1 row-start-1">
              {check === undefined
                ? t("common.save")
                : t("knowledge.playbooks.checkContract")}
            </span>
          </span>
        </Button>
      )}
    </CapabilityAction>
  );
};
