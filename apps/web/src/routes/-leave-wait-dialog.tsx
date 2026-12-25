import { panic } from "better-result";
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
import { Loader } from "@stll/ui/loader";

import type { LeaveWait } from "@/hooks/settle-open-work";

const useWaitTexts = ({ change, work }: LeaveWait) => {
  const common = useTranslations("common");
  const title =
    change === "sign-out"
      ? common("signingOut")
      : common("switchingOrganization");
  switch (work) {
    case "write":
      return { title, description: common("saving") };
    case "upload":
      return { title, description: common("uploading") };
    case "download":
      return { title, description: common("downloading") };
    default:
      work satisfies never;
      return panic(`Unhandled page work: ${String(work)}`);
  }
};

/** Names what a change of the session waits for, and offers to give it up. */
export const LeaveWaitDialog = ({ wait }: { wait: LeaveWait }) => {
  const common = useTranslations("common");
  const { title, description } = useWaitTexts(wait);
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open) {
          wait.cancel();
        }
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <div className="flex items-center gap-2">
            <Loader size="sm" variant="decorative" />
            <AlertDialogDescription>{description}</AlertDialogDescription>
          </div>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="ghost" />}>
            {common("cancel")}
          </AlertDialogClose>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
};
