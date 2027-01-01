import { createContext, type ReactNode, use, useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  SHAREPOINT_LINK_DESTINATION,
  SHAREPOINT_WRITE_RUN_OUTCOME,
} from "@stll/api-contract/sharepoint";
import {
  checkSharepointFileName,
  SHAREPOINT_FILE_NAME_FORBIDDEN_CHARACTERS,
  SHAREPOINT_FILE_NAME_MAX_LENGTH,
  splitSharepointFileName,
} from "@stll/api-contract/sharepoint-file-name";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogFormState,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { Field, FieldError, FieldLabel } from "@stll/ui/field";
import { Input } from "@stll/ui/input";
import {
  ListItem,
  ListItemContent,
  ListItemMedia,
  ListItemTitle,
} from "@stll/ui/list";
import { stellaToast } from "@stll/ui/toast";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { EntityKindIcon } from "@/components/workspaces/entity-kind-icon";
import { SharepointAccessWarningStep } from "@/features/sharepoint/sharepoint-access-warning-dialog";
import { isSharepointAccessWarningRefusal } from "@/features/sharepoint/sharepoint-access-warning.logic";
import {
  SHAREPOINT_ACCESS,
  SHAREPOINT_FILE_GRANT,
  SHAREPOINT_WRITE_ACCESS,
  sharepointWriteAccess,
  sharepointWriteAllowed,
} from "@/features/sharepoint/sharepoint-access.logic";
import {
  ConnectAction,
  PanelLoader,
  PanelMessage,
  SharepointBreadcrumb,
  SharepointLocationList,
  useSharepointPlaceName,
} from "@/features/sharepoint/sharepoint-browser";
import { useSharepointAccess } from "@/features/sharepoint/sharepoint-hooks";
import {
  SHAREPOINT_PICKER_START,
  sharepointBreadcrumb,
  sharepointFolderDestination,
  sharepointFolderName,
  type SharepointPickerLocation,
} from "@/features/sharepoint/sharepoint-picker.logic";
import type {
  SharepointChildItem,
  SharepointDocumentRef,
} from "@/features/sharepoint/sharepoint-queries";
import type { TranslationKey } from "@/i18n/types";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { APIError, unwrapApiResponse } from "@/lib/errors/api";
import { readQueryResult } from "@/lib/errors/query-result";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import { publishPendingPdf } from "@/lib/pdf/page-editor/publish-pending-pdf";
import { useResourceMutation } from "@/lib/workspace-realtime";

import {
  SHAREPOINT_FILE_NAME_PROBLEM_KEY,
  sharepointNameRefusalKey,
} from "./sharepoint-save.logic";
import {
  SHAREPOINT_WRITE_WAIT,
  waitForSharepointWriteRun,
} from "./sharepoint-write-run";
import {
  useSharepointWriteWait,
  useUnconfirmedWriteNotice,
} from "./use-sharepoint-write-wait";

type CreateLinkBody = Parameters<
  ReturnType<ReturnType<typeof api.sharepoint.links>>["post"]
>[0];

/** The matter's saves without a confirmed start; they outlive the dialog. */
export const useSharepointSaveSubmit = (workspaceId: string) =>
  useIdempotentSubmit(["sharepoint-save", workspaceId]);

type PostSharepointLinkOptions = {
  workspaceId: string;
  entityId: string;
  body: CreateLinkBody;
  submit: ReturnType<typeof useIdempotentSubmit>;
  stillWaiting: () => boolean;
};

/**
 * Saves a document's current version as a new SharePoint or OneDrive file
 * and links the document to it, kept up to date by the caller. Answers what
 * is known of the save; `ended` means the file exists. The same save sent
 * again before its start was confirmed finds the run the first one started.
 */
export const postSharepointLink = async ({
  workspaceId,
  entityId,
  body,
  submit,
  stillWaiting,
}: PostSharepointLinkOptions) => {
  const started = await submit.run({
    operation: `sharepoint-save:${workspaceId}:${entityId}`,
    body,
    send: async (submitted, replay) =>
      await invokeCapability("sharepoint.links.create", async (capability) =>
        unwrapApiResponse(
          await api.sharepoint
            .links({ workspaceId })({ entityId })
            .post(submitted, {
              ...capability,
              headers: {
                "Idempotency-Key": replay.headers["Idempotency-Key"],
                ...capability.headers,
              },
            }),
        ),
      ),
  });
  const write = readQueryResult(
    await waitForSharepointWriteRun({ workspaceId, started, stillWaiting }),
  );
  return write.type === SHAREPOINT_WRITE_WAIT.ended &&
    write.outcome !== SHAREPOINT_WRITE_RUN_OUTCOME.created
    ? SHAREPOINT_WRITE_WAIT.unconfirmed
    : write.type;
};

type FolderLocation = Extract<SharepointPickerLocation, { type: "folder" }>;

type SaveRequest = {
  folder: FolderLocation;
  fileName: string;
  confirmAccessWarning: boolean;
};

type SaveVariables = SharepointDocumentRef & SaveRequest;

/** A name SharePoint refused, kept until the name changes. */
type RefusedName = { fileName: string; messageKey: TranslationKey };

/** A save waiting for the member to confirm who will read the file. */
type AccessWarningState =
  { type: "closed" } | { type: "confirming"; request: SaveRequest };

type SharepointSaveDialogProps = SharepointDocumentRef & {
  /** The current version's file name, offered as the new file's name. */
  fileName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

type SharepointSaveTarget = SharepointDocumentRef & { fileName: string };

const SharepointSaveDialogContext = createContext<
  ((target: SharepointSaveTarget) => void) | null
>(null);

export const useOpenSharepointSaveDialog = () =>
  use(SharepointSaveDialogContext) ??
  panic("SharePoint save requires a dialog host");

/** The Versions facet can remount when its current field is published. */
export const SharepointSaveDialogHost = ({
  children,
}: {
  children: ReactNode;
}) => {
  const [target, setTarget] = useState<SharepointSaveTarget | null>(null);
  return (
    <SharepointSaveDialogContext value={setTarget}>
      {children}
      {target !== null && (
        <SharepointSaveDialog
          {...target}
          open
          onOpenChange={(open) => {
            if (!open) {
              setTarget(null);
            }
          }}
        />
      )}
    </SharepointSaveDialogContext>
  );
};

export const SharepointSaveDialog = ({
  workspaceId,
  entityId,
  fileName,
  open,
  onOpenChange,
}: SharepointSaveDialogProps) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const startWait = useSharepointWriteWait();
  const submit = useSharepointSaveSubmit(workspaceId);
  const queryClient = useQueryClient();
  const notifyUnconfirmed = useUnconfirmedWriteNotice();
  const [refusedName, setRefusedName] = useState<RefusedName | null>(null);
  const [accessWarning, setAccessWarning] = useState<AccessWarningState>({
    type: "closed",
  });
  const save = useResourceMutation({
    resource: { mutation: "createSharepointLink" },
    mutationFn: async ({
      folder,
      fileName: name,
      confirmAccessWarning,
      ...document
    }: SaveVariables) => {
      if ((await publishPendingPdf(queryClient, document)) === null) {
        return null;
      }
      return await postSharepointLink({
        ...document,
        submit,
        stillWaiting: startWait(),
        body: {
          destination: {
            type: SHAREPOINT_LINK_DESTINATION.folder,
            ...sharepointFolderDestination(folder),
          },
          fileName: name,
          ...(confirmAccessWarning ? { confirmAccessWarning: true } : {}),
        },
      });
    },
    onSuccess: (known) => {
      if (known === null) {
        return;
      }
      switch (known) {
        case SHAREPOINT_WRITE_WAIT.ended:
          stellaToast.add({
            type: "success",
            title: t("sharepoint.save.saved"),
          });
          onOpenChange(false);
          return;
        // The file may exist: the dialog closes rather than offer to save it
        // again.
        case SHAREPOINT_WRITE_WAIT.unconfirmed:
          notifyUnconfirmed();
          onOpenChange(false);
          return;
        case SHAREPOINT_WRITE_WAIT.left:
          return;
        default:
          known satisfies never;
          panic("Unhandled SharePoint save outcome");
      }
    },
    onError: (error, { folder, fileName: name, confirmAccessWarning }) => {
      // The organization asks who will read the file: nothing was saved,
      // so the member confirms and the same save goes again.
      if (!confirmAccessWarning && isSharepointAccessWarningRefusal(error)) {
        setAccessWarning({
          type: "confirming",
          request: { folder, fileName: name, confirmAccessWarning },
        });
        return;
      }
      const messageKey = APIError.is(error)
        ? sharepointNameRefusalKey(error.code)
        : null;
      if (messageKey !== null) {
        setRefusedName({ fileName: name, messageKey });
        return;
      }
      notifyUserError(error, t("sharepoint.save.failed"));
      analytics.captureError(error, {
        fingerprintKey: "SharepointSaveDialog:failure",
        scope: { type: "handler", handlerId: "SharepointSaveDialog:failure" },
      });
    },
  });
  // A running save keeps the dialog open: its outcome lands in it.
  const requestOpenChange = (next: boolean) => {
    if (!next && save.isPending) {
      return;
    }
    if (!next) {
      setRefusedName(null);
      setAccessWarning({ type: "closed" });
    }
    onOpenChange(next);
  };
  return (
    <Dialog onOpenChange={requestOpenChange} open={open}>
      {/* Mount only while open so each open starts at the site list. */}
      {open ? (
        <SaveDialogBody
          accessWarning={accessWarning}
          fileName={fileName}
          onAccessWarningBack={() => setAccessWarning({ type: "closed" })}
          pending={save.isPending}
          refusedName={refusedName}
          save={(request) => {
            setAccessWarning({ type: "closed" });
            save.mutate({ workspaceId, entityId, ...request });
          }}
          workspaceId={workspaceId}
        />
      ) : null}
    </Dialog>
  );
};

type SaveDialogBodyProps = {
  workspaceId: string;
  fileName: string;
  pending: boolean;
  refusedName: RefusedName | null;
  accessWarning: AccessWarningState;
  onAccessWarningBack: () => void;
  save: (request: SaveRequest) => void;
};

const SaveDialogBody = (props: SaveDialogBodyProps) => {
  const t = useTranslations();
  const access = useSharepointAccess();
  const body = (() => {
    if (access.type === "error") {
      return (
        <PanelMessage>
          <QueryViewFeedback view={access} />
        </PanelMessage>
      );
    }
    if (access.type !== "items") {
      return <PanelLoader />;
    }
    if (access.items.type !== SHAREPOINT_ACCESS.enabled) {
      return (
        <PanelMessage>
          <p className="text-sm text-pretty">{t("sharepoint.askAdmin")}</p>
        </PanelMessage>
      );
    }
    if (!sharepointWriteAllowed(access.items.enabledCapabilities)) {
      return (
        <PanelMessage>
          <p className="text-sm text-pretty">
            {t("errors.apiCodes.sharepointWriteNotGranted")}
          </p>
        </PanelMessage>
      );
    }
    const write = sharepointWriteAccess(access.items.connection);
    switch (write) {
      case SHAREPOINT_WRITE_ACCESS.notConnected:
        return (
          <PanelMessage>
            <ConnectAction
              capabilities={SHAREPOINT_FILE_GRANT.write}
              refusal={{ type: "not-connected" }}
            />
          </PanelMessage>
        );
      case SHAREPOINT_WRITE_ACCESS.reconnectRequired:
        return (
          <PanelMessage>
            <ConnectAction
              capabilities={SHAREPOINT_FILE_GRANT.write}
              refusal={{ type: "reconnect-required" }}
            />
          </PanelMessage>
        );
      case SHAREPOINT_WRITE_ACCESS.notGranted:
        return (
          <PanelMessage>
            <ConnectAction
              capabilities={SHAREPOINT_FILE_GRANT.write}
              refusal={{ type: "write-not-granted" }}
            />
          </PanelMessage>
        );
      case SHAREPOINT_WRITE_ACCESS.granted:
        return <SaveSteps {...props} />;
      default:
        write satisfies never;
        return panic("Unknown SharePoint write access");
    }
  })();
  return (
    <DialogPopup size="lg">
      <DialogHeader>
        <DialogTitle>{t("sharepoint.save.title")}</DialogTitle>
        <DialogDescription>
          {t.rich("sharepoint.save.description", {
            fileName: props.fileName,
            bdi: (chunks: ReactNode) => <BidiText>{chunks}</BidiText>,
          })}
        </DialogDescription>
      </DialogHeader>
      {body}
    </DialogPopup>
  );
};

type SaveStep =
  | { type: "browse"; location: SharepointPickerLocation }
  | { type: "confirm"; folder: FolderLocation };

const SaveSteps = ({
  workspaceId,
  fileName,
  pending,
  refusedName,
  accessWarning,
  onAccessWarningBack,
  save,
}: SaveDialogBodyProps) => {
  const t = useTranslations();
  const [step, setStep] = useState<SaveStep>({
    type: "browse",
    location: SHAREPOINT_PICKER_START,
  });
  const { stem, extension } = splitSharepointFileName(fileName);
  const [name, setName] = useState(stem);
  const dirty = (
    <DialogFormState dirty={step.type === "confirm" || name !== stem} />
  );
  switch (step.type) {
    case "browse":
      return (
        <>
          {dirty}
          <BrowseStep
            location={step.location}
            onChoose={(folder) => setStep({ type: "confirm", folder })}
            onNavigate={(location) => setStep({ type: "browse", location })}
          />
        </>
      );
    case "confirm":
      if (accessWarning.type === "confirming") {
        const { request } = accessWarning;
        return (
          <SharepointAccessWarningStep
            confirmLabel={t("common.save")}
            dismissLabel={t("common.back")}
            onConfirm={() => save({ ...request, confirmAccessWarning: true })}
            onDismiss={onAccessWarningBack}
            pending={false}
            workspaceId={workspaceId}
          />
        );
      }
      return (
        <>
          {dirty}
          <ConfirmStep
            extension={extension}
            folder={step.folder}
            name={name}
            onBack={() => setStep({ type: "browse", location: step.folder })}
            onNameChange={setName}
            onSave={() =>
              save({
                folder: step.folder,
                fileName: name + extension,
                confirmAccessWarning: false,
              })
            }
            pending={pending}
            refusedName={refusedName}
          />
        </>
      );
    default:
      step satisfies never;
      return panic("Unknown SharePoint save step");
  }
};

const BrowseStep = ({
  location,
  onNavigate,
  onChoose,
}: {
  location: SharepointPickerLocation;
  onNavigate: (location: SharepointPickerLocation) => void;
  onChoose: (folder: FolderLocation) => void;
}) => {
  const t = useTranslations();
  return (
    <>
      <DialogPanel className="flex min-h-80 flex-col gap-3">
        <SharepointBreadcrumb location={location} onNavigate={onNavigate} />
        <SharepointLocationList
          location={location}
          onNavigate={onNavigate}
          renderItem={(item) => <FolderContentRow item={item} />}
        />
      </DialogPanel>
      <DialogFooter>
        <DecisionBar
          footer
          cancel={
            <DialogClose render={<Button variant="outline" />}>
              {t("common.cancel")}
            </DialogClose>
          }
          main={
            <Button
              disabled={location.type !== "folder"}
              disabledReason={t("sharepoint.save.openFolderFirst")}
              onClick={() => {
                if (location.type === "folder") {
                  onChoose(location);
                }
              }}
            >
              {t("sharepoint.save.chooseFolder")}
            </Button>
          }
        />
      </DialogFooter>
    </>
  );
};

/** What the folder holds besides folders, so a taken name shows before saving. */
const FolderContentRow = ({ item }: { item: SharepointChildItem }) => (
  <ListItem>
    <ListItemMedia>
      <EntityKindIcon
        fileName={item.name}
        kind="document"
        mimeType={item.mimeType}
      />
    </ListItemMedia>
    <ListItemContent>
      <ListItemTitle>
        <bdi>{item.name}</bdi>
      </ListItemTitle>
    </ListItemContent>
  </ListItem>
);

const ConfirmStep = ({
  extension,
  folder,
  name,
  pending,
  refusedName,
  onNameChange,
  onBack,
  onSave,
}: {
  extension: string;
  folder: FolderLocation;
  name: string;
  pending: boolean;
  refusedName: RefusedName | null;
  onNameChange: (name: string) => void;
  onBack: () => void;
  onSave: () => void;
}) => {
  const t = useTranslations();
  const placeName = useSharepointPlaceName();
  const path = sharepointBreadcrumb(folder)
    .slice(1)
    .map((crumb) => placeName(crumb.label));
  const fileName = name + extension;
  const checked = checkSharepointFileName(
    name === "" || name.endsWith(".") ? name : fileName,
  );
  const nameError = (() => {
    if (checked.type === "invalid") {
      return t(SHAREPOINT_FILE_NAME_PROBLEM_KEY[checked.problem], {
        limit: SHAREPOINT_FILE_NAME_MAX_LENGTH,
        characters: SHAREPOINT_FILE_NAME_FORBIDDEN_CHARACTERS.join(" "),
      });
    }
    if (splitSharepointFileName(fileName).extension !== extension) {
      return t("errors.apiCodes.sharepointInvalidFileName");
    }
    return refusedName?.fileName === fileName
      ? t(refusedName.messageKey)
      : null;
  })();
  return (
    <>
      <DialogPanel className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <p className="text-sm text-pretty">
            {t.rich("sharepoint.save.confirm", {
              folder: sharepointFolderName(folder),
              bdi: (chunks: ReactNode) => <BidiText>{chunks}</BidiText>,
            })}
          </p>
          <p className="text-muted-foreground text-xs">
            <BidiText>{path.join(" / ")}</BidiText>
          </p>
        </div>
        <Field invalid={nameError !== null} name="fileName">
          <FieldLabel>{t("sharepoint.save.fileName")}</FieldLabel>
          <div className="flex items-center gap-2">
            <Input
              disabled={pending}
              onChange={(event) => onNameChange(event.target.value)}
              value={name}
            />
            {extension !== "" && (
              <BidiText className="text-muted-foreground text-sm">
                {extension}
              </BidiText>
            )}
          </div>
          <FieldError match={nameError !== null} role="alert">
            {nameError}
          </FieldError>
        </Field>
        <p className="text-muted-foreground text-xs text-pretty">
          {t("sharepoint.sync.consent")}
        </p>
      </DialogPanel>
      <DialogFooter>
        <DecisionBar
          footer
          cancel={
            <Button
              disabled={pending}
              disabledReason={t("common.saving")}
              onClick={onBack}
              variant="outline"
            >
              {t("common.back")}
            </Button>
          }
          main={
            <Button
              disabled={nameError !== null}
              disabledReason={nameError}
              loading={pending}
              onClick={onSave}
            >
              {t("common.save")}
            </Button>
          }
        />
      </DialogFooter>
    </>
  );
};
