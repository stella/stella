import { useRef, useState } from "react";

import { Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { useLatestCallback } from "@stll/ui/effects";
import { ArrowLeftIcon } from "@stll/ui/icons";

import { SAVE_ANSWER_WAIT_MS } from "@/hooks/open-work";
import type { UnsavedWorkBlocker } from "@/hooks/use-unsaved-work";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";

type LeaveConfirmDialogProps = {
  /** The navigation the editor's unsaved work holds back. */
  blocker: UnsavedWorkBlocker;
  discardLabel: string;
  /** Resolves true once nothing is left unsaved; it says itself why not. */
  save: () => Promise<boolean>;
  /** Says what could not be saved when `save` throws instead. */
  saveFailedTitle: string;
};

type AskedNavigation = Extract<UnsavedWorkBlocker, { status: "blocked" }>;

/** While a save runs no other choice is taken, unless its answer is late: a
 *  save that hangs must not keep the person in. */
type SaveState = "idle" | "saving" | "late";

/** Asks what becomes of an editor's unsaved work before a navigation leaves
 *  it: save and go, drop it and go, or stay. */
export const LeaveConfirmDialog = ({
  blocker,
  discardLabel,
  save,
  saveFailedTitle,
}: LeaveConfirmDialogProps) => {
  const t = useTranslations();
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const backToEditing = useRef<HTMLButtonElement>(null);
  const mustWait = saveState === "saving";

  // Another navigation can take the place of the one asked about while the
  // save runs. It has a question of its own.
  const isStillAsked = useLatestCallback(
    ({ proceed }: AskedNavigation) =>
      blocker.status === "blocked" && blocker.proceed === proceed,
  );

  const saveAndLeave = async (asked: AskedNavigation) => {
    setSaveState("saving");
    const lateTimer = setTimeout(
      () => setSaveState("late"),
      SAVE_ANSWER_WAIT_MS,
    );
    const saved = await Result.tryPromise({
      try: async () => await save(),
      catch: (error) => error,
    });
    clearTimeout(lateTimer);
    setSaveState("idle");
    if (saved.isErr()) {
      notifyUserError(saved.error, saveFailedTitle);
    }
    if (!isStillAsked(asked)) {
      return;
    }
    if (saved.unwrapOr(false)) {
      asked.proceed();
    } else {
      asked.reset();
    }
  };

  const chooseFor = (choice: (asked: AskedNavigation) => void) => {
    if (blocker.status === "blocked" && !mustWait) {
      choice(blocker);
    }
  };

  return (
    <AlertDialog
      onOpenChange={(open) => {
        if (!open) {
          chooseFor(({ reset }) => reset());
        }
      }}
      open={blocker.status === "blocked"}
    >
      <AlertDialogPopup initialFocus={backToEditing}>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("common.confirmAction")}</AlertDialogTitle>
          <AlertDialogDescription>
            {t("common.unsavedLeaveConfirm")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <DecisionBar
            footer
            destructive={
              <Button
                disabled={mustWait}
                disabledReason={t("common.saving")}
                onClick={() => {
                  chooseFor(({ proceed }) => proceed());
                }}
                variant="destructive"
              >
                {discardLabel}
              </Button>
            }
            others={[
              <AlertDialogClose
                key="back"
                ref={backToEditing}
                render={
                  <Button
                    disabled={mustWait}
                    disabledReason={t("common.saving")}
                    variant="outline"
                  />
                }
              >
                <DirectionalIcon icon={ArrowLeftIcon} />
                {t("common.goBackToEditing")}
              </AlertDialogClose>,
            ]}
            main={
              <Button
                loading={saveState !== "idle"}
                onClick={() => {
                  chooseFor((asked) => {
                    detached(
                      saveAndLeave(asked),
                      "leave-confirm-dialog.save-and-leave",
                    );
                  });
                }}
              >
                {t("common.saveAndLeave")}
              </Button>
            }
          />
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
};
