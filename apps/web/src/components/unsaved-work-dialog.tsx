import { useRef } from "react";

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

import type { LeaveRisk } from "@/hooks/open-work";
import type { useUnsavedWork } from "@/hooks/use-unsaved-work";

type LeaveGuardProps = {
  blocker: ReturnType<typeof useUnsavedWork>;
  /** The unfinished work; an editor asks about its own changes. */
  risk?: LeaveRisk;
};

export const UnsavedWorkDialog = ({
  blocker,
  risk = "unsaved-changes",
}: LeaveGuardProps) => {
  const common = useTranslations("common");
  const session = useTranslations("session");
  const backRef = useRef<HTMLButtonElement>(null);
  const signOut = [session("unsavedSignOutTitle"), common("signOut")] as const;
  const texts = {
    "unsaved-changes": [
      common("leaveUnsavedTitle"),
      common("leaveUnsavedAction"),
      common("leaveUnsavedDescription"),
    ],
    "unfinished-work": [
      session("leaveTitle"),
      session("leaveAction"),
      session("unfinishedWork"),
    ],
    "other-tab": [...signOut, session("unsavedInOtherTab")],
    "both-tabs": [...signOut, session("unsavedInBothTabs")],
  } as const satisfies Record<LeaveRisk, unknown>;
  const [title, leave, description] = texts[risk];
  const isHere = risk === "unsaved-changes" || risk === "unfinished-work";
  return (
    <AlertDialog
      open={blocker.status === "blocked"}
      onOpenChange={(open) => {
        if (!open && blocker.status === "blocked") {
          blocker.reset();
        }
      }}
    >
      <AlertDialogPopup initialFocus={backRef}>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <DecisionBar
            footer
            cancel={
              <AlertDialogClose
                ref={backRef}
                render={<Button variant="outline" />}
              >
                {common(isHere ? "goBackToEditing" : "back")}
              </AlertDialogClose>
            }
            main={
              <Button
                variant={risk === "unfinished-work" ? "default" : "destructive"}
                onClick={() => {
                  if (blocker.status === "blocked") {
                    // Closing several tabs can ask about the next draft in
                    // this same open dialog, without running initialFocus again.
                    backRef.current?.focus();
                    blocker.proceed();
                  }
                }}
              >
                {leave}
              </Button>
            }
          />
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
};
