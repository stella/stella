import { useId, useState } from "react";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import {
  LIBRARY_EDITION_LABEL_MAX_LENGTH,
  LIBRARY_JURISDICTION_MAX_LENGTH,
  LIBRARY_WORK_TITLE_MAX_LENGTH,
} from "@stll/api-contract/library";
import { Badge } from "@stll/ui/badge";
import { Button } from "@stll/ui/button";
import { DestructiveConfirmDialog } from "@stll/ui/destructive-confirm-dialog";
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
import { FileInput } from "@stll/ui/file-input";
import { Form } from "@stll/ui/form";
import { PlusIcon, Trash2Icon, UploadIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import { ScrollArea } from "@stll/ui/scroll-area";
import { stellaToast } from "@stll/ui/toast";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import {
  libraryKeys,
  libraryWorksOptions,
} from "@/features/library/library-queries";
import { usePermissions } from "@/hooks/use-permissions";
import { api } from "@/lib/api";
import { optionalArray } from "@/lib/arrays";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import { KnowledgeMemberOnly } from "@/routes/knowledge/-knowledge-member-only";
import { LibraryPending } from "@/routes/knowledge/-member/library.pending";

type LibraryWorksResponse = Awaited<
  ReturnType<(typeof api)["library"]["works"]["get"]>
>;
type LibraryWorksData = Exclude<
  NonNullable<Extract<LibraryWorksResponse, { data: unknown }>["data"]>,
  Response
>;
type LibraryWorkItem = LibraryWorksData["items"][number];

const CreateWorkDialog = ({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: () => Promise<void>;
}) => {
  const t = useTranslations();
  const [title, setTitle] = useState("");
  const [authorsInput, setAuthorsInput] = useState("");
  const [jurisdiction, setJurisdiction] = useState("CZE");
  const [primaryActEli, setPrimaryActEli] = useState("");
  const createWorkMutation = useMutation({
    mutationFn: async ({
      trimmedTitle,
      authors,
      trimmedJurisdiction,
      trimmedEli,
    }: {
      trimmedTitle: string;
      authors: string[];
      trimmedJurisdiction: string;
      trimmedEli: string;
    }) => {
      await invokeCapability("library.create", async (request) =>
        unwrapApiResponse(
          await api.library.works.put(
            {
              title: trimmedTitle,
              authors,
              workKind: "commentary",
              ...(trimmedJurisdiction.length > 0
                ? { jurisdiction: trimmedJurisdiction }
                : {}),
              ...(trimmedEli.length > 0 ? { primaryActEli: trimmedEli } : {}),
            },
            request,
          ),
        ),
      );
      return trimmedTitle;
    },
    onSuccess: async (createdTitle) => {
      onOpenChange(false);
      setTitle("");
      setAuthorsInput("");
      setPrimaryActEli("");
      await onCreated();
      stellaToast.success(createdTitle);
    },
    onError: (error) => {
      notifyUserError(error, t("common.unexpectedError"));
    },
  });
  const busy = createWorkMutation.isPending;

  const titleInputId = useId();
  const authorsInputId = useId();
  const jurisdictionInputId = useId();
  const eliInputId = useId();

  const dirty =
    title.trim().length > 0 ||
    authorsInput.trim().length > 0 ||
    primaryActEli.trim().length > 0;

  const submit = () => {
    const trimmedTitle = title.trim();
    if (trimmedTitle.length === 0 || busy) {
      return;
    }
    const authors = authorsInput
      .split(",")
      .map((author) => author.trim())
      .filter((author) => author.length > 0);
    createWorkMutation.mutate({
      trimmedTitle,
      authors,
      trimmedJurisdiction: jurisdiction.trim(),
      trimmedEli: primaryActEli.trim(),
    });
  };

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{t("internalLibrary.newWork")}</DialogTitle>
          <DialogDescription>
            {t("internalLibrary.description")}
          </DialogDescription>
        </DialogHeader>
        <Form
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <DialogPanel className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor={titleInputId}>{t("clauses.titleLabel")}</Label>
              <Input
                id={titleInputId}
                maxLength={LIBRARY_WORK_TITLE_MAX_LENGTH}
                onChange={(event) => {
                  setTitle(event.target.value);
                }}
                placeholder={t("internalLibrary.workTitlePlaceholder")}
                required
                value={title}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={authorsInputId}>
                {t("internalLibrary.authorsLabel")}
              </Label>
              <Input
                id={authorsInputId}
                onChange={(event) => {
                  setAuthorsInput(event.target.value);
                }}
                placeholder={t("internalLibrary.authorsPlaceholder")}
                value={authorsInput}
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor={jurisdictionInputId}>
                  {t("onboarding.stepJurisdiction")}
                </Label>
                <Input
                  id={jurisdictionInputId}
                  maxLength={LIBRARY_JURISDICTION_MAX_LENGTH}
                  onChange={(event) => {
                    setJurisdiction(event.target.value);
                  }}
                  value={jurisdiction}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={eliInputId}>
                  {t("internalLibrary.primaryActEliLabel")}
                </Label>
                <Input
                  id={eliInputId}
                  onChange={(event) => {
                    setPrimaryActEli(event.target.value);
                  }}
                  placeholder="eli/cz/sb/2012/89"
                  value={primaryActEli}
                />
              </div>
            </div>
          </DialogPanel>
          <DialogFooter>
            <DialogFormState dirty={dirty} />
            <DialogClose render={<Button variant="outline" />}>
              {t("common.cancel")}
            </DialogClose>
            <Button
              disabled={busy || title.trim().length === 0}
              disabledReason={
                busy
                  ? t("common.loading")
                  : t("internalLibrary.workTitlePlaceholder")
              }
              type="submit"
            >
              {t("common.save")}
            </Button>
          </DialogFooter>
        </Form>
      </DialogPopup>
    </Dialog>
  );
};

const UploadEditionDialog = ({
  work,
  onClose,
  onUploaded,
}: {
  work: LibraryWorkItem | null;
  onClose: () => void;
  onUploaded: () => Promise<void>;
}) => {
  const t = useTranslations();
  const [editionLabel, setEditionLabel] = useState("");
  const [sourceFile, setSourceFile] = useState<File | null>(null);
  const editionLabelInputId = useId();
  const fileLabelId = useId();

  const dirty = editionLabel.trim().length > 0 || sourceFile !== null;

  const handleClose = () => {
    setEditionLabel("");
    setSourceFile(null);
    onClose();
  };

  const uploadEditionMutation = useMutation({
    mutationFn: async ({
      workId,
      trimmedLabel,
      file,
    }: {
      workId: string;
      trimmedLabel: string;
      file: File;
    }) => {
      await invokeCapability("library.editions.create", async (request) =>
        unwrapApiResponse(
          await api.library
            .works({ workId: toSafeId<"libraryWork">(workId) })
            .editions.post(
              {
                editionLabel: trimmedLabel,
                source: file,
              },
              request,
            ),
        ),
      );
      return trimmedLabel;
    },
    onSuccess: async (uploadedLabel) => {
      handleClose();
      await onUploaded();
      stellaToast.success(uploadedLabel);
    },
    onError: (error) => {
      notifyUserError(error, t("common.unexpectedError"));
    },
  });
  const busy = uploadEditionMutation.isPending;

  const submit = () => {
    if (!work || !sourceFile || busy) {
      return;
    }
    const trimmedLabel = editionLabel.trim();
    if (trimmedLabel.length === 0) {
      return;
    }
    uploadEditionMutation.mutate({
      workId: work.id,
      trimmedLabel,
      file: sourceFile,
    });
  };

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open) {
          handleClose();
        }
      }}
      open={work !== null}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{t("internalLibrary.uploadEdition")}</DialogTitle>
          <DialogDescription>
            {t("internalLibrary.supportedFormatsHint")}
          </DialogDescription>
        </DialogHeader>
        <Form
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <DialogPanel className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor={editionLabelInputId}>
                {t("internalLibrary.editionLabel")}
              </Label>
              <Input
                id={editionLabelInputId}
                maxLength={LIBRARY_EDITION_LABEL_MAX_LENGTH}
                onChange={(event) => {
                  setEditionLabel(event.target.value);
                }}
                placeholder={t("internalLibrary.editionLabelPlaceholder")}
                required
                value={editionLabel}
              />
            </div>
            <div className="space-y-1.5">
              <Label id={fileLabelId}>{t("common.chooseFile")}</Label>
              <FileInput
                accept=".docx,.pdf,.epub"
                aria-labelledby={fileLabelId}
                chooseLabel={t("common.chooseFile")}
                emptyLabel={t("common.noFileChosen")}
                file={sourceFile}
                onFileChange={setSourceFile}
              />
            </div>
          </DialogPanel>
          <DialogFooter>
            <DialogFormState dirty={dirty} />
            <DialogClose render={<Button variant="outline" />}>
              {t("common.cancel")}
            </DialogClose>
            <Button
              disabled={
                busy || editionLabel.trim().length === 0 || sourceFile === null
              }
              disabledReason={
                busy
                  ? t("common.loading")
                  : t("internalLibrary.supportedFormatsHint")
              }
              type="submit"
            >
              {t("internalLibrary.uploadEdition")}
            </Button>
          </DialogFooter>
        </Form>
      </DialogPopup>
    </Dialog>
  );
};

const MemberLibraryPage = () => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const organizationId = useAuthenticatedUser().activeOrganizationId;
  const worksQuery = useQuery(libraryWorksOptions(organizationId));
  const view = queryView(worksQuery);
  const canCreate = usePermissions({ libraryWork: ["create"] });
  const canDelete = usePermissions({ libraryWork: ["delete"] });

  const [createOpen, setCreateOpen] = useState(false);
  const [uploadTarget, setUploadTarget] = useState<LibraryWorkItem | null>(
    null,
  );
  const [deleteTarget, setDeleteTarget] = useState<LibraryWorkItem | null>(
    null,
  );
  const invalidate = async () => {
    await queryClient.invalidateQueries({
      queryKey: libraryKeys.all(organizationId),
    });
  };

  const deleteWorkMutation = useMutation({
    mutationFn: async (workId: string) => {
      await invokeCapability("library.delete", async (request) =>
        unwrapApiResponse(
          await api.library
            .works({ workId: toSafeId<"libraryWork">(workId) })
            .delete(undefined, request),
        ),
      );
    },
    onSuccess: async () => {
      setDeleteTarget(null);
      await invalidate();
    },
    onError: (error) => {
      notifyUserError(error, t("common.unexpectedError"));
    },
  });
  const deleting = deleteWorkMutation.isPending;

  const handleDeleteWork = () => {
    if (!deleteTarget || deleting) {
      return;
    }
    deleteWorkMutation.mutate(deleteTarget.id);
  };

  if (worksQuery.isLoading) {
    return <LibraryPending />;
  }

  const works = optionalArray(worksQuery.data?.items);

  return (
    <ScrollArea className="h-full">
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 px-6 py-8">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <h1 className="text-xl font-semibold tracking-tight">
              {t("internalLibrary.title")}
            </h1>
            <p className="text-muted-foreground text-sm">
              {t("internalLibrary.description")}
            </p>
          </div>
          {canCreate ? (
            <Button
              onClick={() => {
                setCreateOpen(true);
              }}
              size="sm"
            >
              <PlusIcon className="size-4" />
              {t("internalLibrary.newWork")}
            </Button>
          ) : null}
        </div>

        {view.type === "error" ? (
          <QueryViewFeedback message={t("internalLibrary.title")} view={view} />
        ) : null}

        {view.type !== "error" && works.length === 0 ? (
          <div className="text-muted-foreground rounded-lg border border-dashed p-8 text-center text-sm">
            {t("internalLibrary.empty")}
          </div>
        ) : null}

        {view.type !== "error" && works.length > 0 ? (
          <div className="flex flex-col divide-y rounded-lg border">
            {works.map((work) => (
              <div key={work.id} className="flex flex-col gap-3 p-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{work.title}</span>
                      <Badge>{work.workKind}</Badge>
                      {work.jurisdiction ? (
                        <Badge>{work.jurisdiction}</Badge>
                      ) : null}
                    </div>
                    {work.authors.length > 0 ? (
                      <p className="text-muted-foreground text-xs">
                        {work.authors.join(", ")}
                      </p>
                    ) : null}
                    {work.primaryActEli ? (
                      <p className="text-muted-foreground font-mono text-xs">
                        {work.primaryActEli}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {canCreate ? (
                      <Button
                        onClick={() => {
                          setUploadTarget(work);
                        }}
                        size="sm"
                        variant="outline"
                      >
                        <UploadIcon className="size-4" />
                        {t("internalLibrary.uploadEdition")}
                      </Button>
                    ) : null}
                    {canDelete ? (
                      <Button
                        aria-label={t("common.delete")}
                        onClick={() => {
                          setDeleteTarget(work);
                        }}
                        size="icon-sm"
                        variant="ghost"
                      >
                        <Trash2Icon className="size-4" />
                      </Button>
                    ) : null}
                  </div>
                </div>

                {work.editions.length === 0 ? (
                  <p className="text-muted-foreground text-xs">
                    {t("internalLibrary.noEditions")}
                  </p>
                ) : (
                  <div className="flex flex-col gap-1.5 ps-2">
                    {work.editions.map((edition) => (
                      <div
                        key={edition.id}
                        className="bg-muted/40 flex flex-wrap items-center justify-between gap-2 rounded-md px-3 py-1.5 text-xs"
                      >
                        {edition.activeRevisionId ? (
                          <Link
                            className="font-medium underline-offset-4 hover:underline"
                            params={{
                              editionId: edition.id,
                              workId: work.id,
                            }}
                            to="/knowledge/library/$workId/$editionId"
                          >
                            {edition.editionLabel} · {edition.sourceFilename}
                          </Link>
                        ) : (
                          <span className="font-medium">
                            {edition.editionLabel} · {edition.sourceFilename}
                          </span>
                        )}
                        {edition.latestRevision ? (
                          <div className="flex items-center gap-1.5">
                            <Badge>{edition.latestRevision.parseStatus}</Badge>
                            <Badge>
                              {edition.latestRevision.citationStatus}
                            </Badge>
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        ) : null}

        <CreateWorkDialog
          onCreated={invalidate}
          onOpenChange={setCreateOpen}
          open={createOpen}
        />

        <UploadEditionDialog
          onClose={() => {
            setUploadTarget(null);
          }}
          onUploaded={invalidate}
          work={uploadTarget}
        />

        <DestructiveConfirmDialog
          cancelLabel={t("common.cancel")}
          confirmLabel={t("common.delete")}
          confirmation={deleteTarget?.title ?? ""}
          description={t("internalLibrary.deleteConfirmDescription")}
          inputLabel={t("clauses.titleLabel")}
          onConfirm={handleDeleteWork}
          onOpenChange={(open) => {
            if (!open) {
              setDeleteTarget(null);
            }
          }}
          open={deleteTarget !== null}
          title={t("internalLibrary.deleteConfirmTitle")}
        />
      </div>
    </ScrollArea>
  );
};

export const LibraryPage = () => (
  <KnowledgeMemberOnly pending={<LibraryPending />}>
    {() => <MemberLibraryPage />}
  </KnowledgeMemberOnly>
);
