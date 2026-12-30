import { useId } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPanel,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { UserText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import { DialogFooter, DialogFormState, DialogPanel } from "@stll/ui/dialog";
import { Heading } from "@stll/ui/heading";
import { ScrollArea } from "@stll/ui/scroll-area";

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
        {/* The panel pads the list, loading and failure included, and
            scrolls it between the fixed header and footer. */}
        {open && (
          <ScrollArea axis="vertical" scrollFade>
            <AlertDialogPanel>
              <SharepointMatterReaders workspaceId={workspaceId} />
            </AlertDialogPanel>
          </ScrollArea>
        )}
        <AlertDialogFooter>
          <DecisionBar
            footer
            cancel={
              <AlertDialogClose
                disabled={pending}
                render={<Button variant="outline" />}
              >
                {t("common.cancel")}
              </AlertDialogClose>
            }
            main={
              <Button loading={pending} onClick={onConfirm}>
                {confirmLabel}
              </Button>
            }
          />
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
};

type SharepointAccessWarningStepProps = {
  workspaceId: string;
  /** The action the member confirms, such as importing. */
  confirmLabel: string;
  /** Where declining leads, such as back to the picker. */
  dismissLabel: string;
  pending: boolean;
  onConfirm: () => void;
  onDismiss: () => void;
};

/**
 * The same question asked inside a dialog the member already has open, in
 * place of its content: a second modal over it would fight it for focus.
 */
export const SharepointAccessWarningStep = ({
  workspaceId,
  confirmLabel,
  dismissLabel,
  pending,
  onConfirm,
  onDismiss,
}: SharepointAccessWarningStepProps) => {
  const t = useTranslations();
  const titleId = useId();
  return (
    <>
      <DialogFormState dirty />
      <DialogPanel className="flex min-h-80 flex-col gap-3">
        <section
          aria-labelledby={titleId}
          className="flex flex-col gap-2 text-sm"
        >
          <Heading level={3} variant="label" id={titleId}>
            {t("sharepoint.accessWarning.title")}
          </Heading>
          <p className="text-pretty">
            {t("sharepoint.accessWarning.description")}
          </p>
          <SharepointMatterReaders workspaceId={workspaceId} />
        </section>
      </DialogPanel>
      <DialogFooter>
        <DecisionBar
          footer
          cancel={
            <Button
              disabled={pending}
              disabledReason={t("common.saving")}
              onClick={onDismiss}
              variant="outline"
            >
              {dismissLabel}
            </Button>
          }
          main={
            <Button loading={pending} onClick={onConfirm}>
              {confirmLabel}
            </Button>
          }
        />
      </DialogFooter>
    </>
  );
};

/** Who the matter's visibility lets in, and everyone else who can open it. */
const SharepointMatterReaders = ({ workspaceId }: { workspaceId: string }) => {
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
              // A long address wraps instead of widening the dialog past a
              // narrow screen.
              <li className="wrap-anywhere" key={reader.userId}>
                <UserText className="font-medium">{reader.name}</UserText>{" "}
                <UserText className="text-muted-foreground">
                  {reader.email}
                </UserText>
              </li>
            ))}
          </ul>
          {more > 0 && (
            <p className="text-muted-foreground">
              {t("common.otherPeople", { count: more })}
            </p>
          )}
        </>
      )}
      <QueryViewFeedback view={view} />
    </div>
  );
};
