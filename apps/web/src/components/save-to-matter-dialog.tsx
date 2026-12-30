import { useState } from "react";

import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DialogFooter,
  DialogFormState,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";

import {
  MatterTargetPicker,
  useResolveMatterTarget,
} from "@/components/matter-target-picker";
import type { MatterTarget } from "@/components/matter-target-picker.logic";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";

/** Where a file is saved: a matter, and a folder in it or its root. */
export type SaveToMatterDestination = {
  workspaceId: string;
  parentId: string | null;
};

/**
 * Picks the matter (or a new one) a file is saved to. It stays open while it
 * works, so what it picked for one file never reaches the next one.
 */
export const SaveToMatterDialog = ({
  excludeWorkspaceId,
  finalFocus,
  onClose,
  onSave,
  open,
  saving,
}: {
  /** The matter the file is in already. */
  excludeWorkspaceId?: string | undefined;
  /** Where focus goes on close, when the save replaces what opened it. */
  finalFocus?: React.ComponentProps<typeof DialogPopup>["finalFocus"];
  onClose: () => void;
  onSave: (destination: SaveToMatterDestination) => Promise<boolean>;
  open: boolean;
  saving: boolean;
}) => {
  const t = useTranslations();
  const resolveTarget = useResolveMatterTarget();
  const [matterTarget, setMatterTarget] = useState<MatterTarget | null>(null);
  const [resolving, setResolving] = useState(false);
  const busy = saving || resolving;

  const close = () => {
    setMatterTarget(null);
    onClose();
  };
  const submit = (target: MatterTarget) => {
    setResolving(true);
    detached(
      (async () => {
        const resolved = await resolveTarget(target);
        setResolving(false);
        if (Result.isError(resolved)) {
          notifyUserError(resolved.error, t("errors.actionFailed"));
          return;
        }
        if (target.type === "pending") {
          // A staged folder now exists; keep it so a retry after a failed
          // save does not create a second one.
          setMatterTarget({
            type: "existing",
            workspaceId: resolved.value.workspaceId,
            parentId: resolved.value.parentId,
          });
        }
        if (await onSave(resolved.value)) {
          close();
        }
      })(),
      "save-to-matter-dialog.save",
    );
  };

  return (
    <Dialog
      onOpenChange={(next) => {
        if (!next) {
          close();
        }
      }}
      open={open}
    >
      <DialogPopup className="max-w-lg" finalFocus={finalFocus}>
        <DialogFormState
          dirty={matterTarget !== null}
          onDiscard={() => setMatterTarget(null)}
          submitting={busy}
        />
        <DialogHeader>
          <DialogTitle>{t("common.selectAMatter")}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <MatterTargetPicker
            excludeWorkspaceId={excludeWorkspaceId}
            onChange={setMatterTarget}
            value={matterTarget}
          />
        </DialogPanel>
        <DialogFooter>
          <DecisionBar
            footer
            cancel={
              <Button
                disabled={busy}
                disabledReason={busy ? t("common.saving") : undefined}
                onClick={close}
                variant="outline"
              >
                {t("common.cancel")}
              </Button>
            }
            main={
              <Button
                disabled={matterTarget === null || busy}
                disabledReason={
                  busy ? t("common.saving") : t("common.selectAMatter")
                }
                onClick={() => {
                  if (matterTarget !== null) {
                    submit(matterTarget);
                  }
                }}
              >
                {busy ? t("common.loading") : t("common.save")}
              </Button>
            }
          />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};
