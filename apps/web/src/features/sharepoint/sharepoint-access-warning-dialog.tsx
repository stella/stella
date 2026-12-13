import { useQuery } from "@tanstack/react-query";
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
import { UserText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

import {
  SHAREPOINT_ACCESS_AUDIENCE,
  sharepointReadersPreview,
} from "./sharepoint-access-warning.logic";
import { useSharepointViewer } from "./sharepoint-hooks";
import { sharepointMatterReadersOptions } from "./sharepoint-queries";

type SharepointAccessWarningDialogProps = {
  workspaceId: string;
  open: boolean;
  /** The action the member confirms, such as importing. */
  confirmLabel: string;
  pending: boolean;
  onConfirm: () => void;
  onCancel: () => void;
};

/**
 * Asks the member to confirm that everyone who can open the matter will
 * read the files they bring in from SharePoint, whatever SharePoint allows
 * those people, and names them.
 */
export const SharepointAccessWarningDialog = ({
  workspaceId,
  open,
  confirmLabel,
  pending,
  onConfirm,
  onCancel,
}: SharepointAccessWarningDialogProps) => {
  const t = useTranslations();
  return (
    <AlertDialog
      onOpenChange={(next) => {
        if (!next && !pending) {
          onCancel();
        }
      }}
      open={open}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t("sharepoint.accessWarning.title")}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {t("sharepoint.accessWarning.description")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {open && <SharepointMatterReaders workspaceId={workspaceId} />}
        <AlertDialogFooter>
          <AlertDialogClose
            disabled={pending}
            render={<Button variant="outline" />}
          >
            {t("common.cancel")}
          </AlertDialogClose>
          <Button loading={pending} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
};

/** Who the matter's visibility lets in, and everyone else who can open it. */
export const SharepointMatterReaders = ({
  workspaceId,
}: {
  workspaceId: string;
}) => {
  const t = useTranslations();
  const viewer = useSharepointViewer();
  const view = queryView(
    useQuery(sharepointMatterReadersOptions({ viewer, workspaceId })),
  );
  useQueryViewError(view, "SharepointAccessWarningDialog:readers");
  if (view.type !== "items") {
    return <QueryViewFeedback view={view} />;
  }
  const { visibility, readers } = view.items;
  const { shown, more } = sharepointReadersPreview(readers);
  return (
    <div className="flex flex-col gap-2 text-sm">
      <p>{t(SHAREPOINT_ACCESS_AUDIENCE[visibility])}</p>
      {shown.length > 0 && (
        <>
          <p className="text-muted-foreground">
            {t("sharepoint.accessWarning.readers")}
          </p>
          <ul className="flex flex-col gap-1">
            {shown.map((reader) => (
              <li key={reader.userId}>
                <UserText className="font-medium">{reader.name}</UserText>{" "}
                <UserText className="text-muted-foreground">
                  {reader.email}
                </UserText>
              </li>
            ))}
          </ul>
          {more > 0 && (
            <p className="text-muted-foreground">
              {t("sharepoint.accessWarning.more", { count: more })}
            </p>
          )}
        </>
      )}
      <QueryViewFeedback view={view} />
    </div>
  );
};
