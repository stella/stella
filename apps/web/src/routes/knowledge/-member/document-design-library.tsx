import { type ReactNode, useId, useState } from "react";

import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { MAX_DESIGN_NAME_LENGTH } from "@stll/api-contract/document-design";
import { MAX_ORGANIZATION_LETTERHEAD_BYTES } from "@stll/api-contract/organization-letterhead";
import { Button } from "@stll/ui/button";
import { DestructiveConfirmDialog } from "@stll/ui/destructive-confirm-dialog";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { Field, FieldLabel } from "@stll/ui/field";
import { FileInput } from "@stll/ui/file-input";
import { CogIcon, PlusIcon, Trash2Icon, UploadIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@stll/ui/menu";
import { TruncatedText } from "@stll/ui/truncated-text";

import {
  BlockingFields,
  useBlockingSubmission,
} from "@/components/blocking-form";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { DesignDescription } from "@/features/style-sets/design-description";
import {
  useDocumentDesigns,
  useDocumentDesignWrites,
} from "@/features/style-sets/document-design-queries";
import { isDocxFile } from "@/lib/consts";
import { APIError } from "@/lib/errors/api";
import { describeUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { uploadFileTooLargeMessage } from "@/lib/files/upload-file-validation";
import {
  StyleSetDefaultBadge,
  StyleSetList,
  StyleSetRow,
  StyleSetSection,
} from "@/routes/knowledge/-member/styles.pending";

type NamedItem = { id: string; name: string };
type Removal = NamedItem & { type: "letterhead" | "design" };

const UploadLetterhead = ({
  upload,
  close,
}: {
  upload: ReturnType<typeof useDocumentDesignWrites>["uploadLetterhead"];
  close: () => void;
}) => {
  const nameId = useId();
  const fileLabel = useId();
  const t = useTranslations();
  const [name, setName] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const onFileChange = (next: File) => {
    if (!isDocxFile(next)) {
      setFile(null);
      notifyUserProblem("expected", t("templates.invalidFileType"));
      return;
    }
    if (next.size > MAX_ORGANIZATION_LETTERHEAD_BYTES) {
      setFile(null);
      notifyUserProblem(
        "expected",
        uploadFileTooLargeMessage(MAX_ORGANIZATION_LETTERHEAD_BYTES),
      );
      return;
    }
    setFile(next);
  };
  const submission = useBlockingSubmission({
    onSubmit: async () => {
      if (file && name.trim() && (await upload(name.trim(), file))) {
        close();
      }
    },
  });
  const reason = name.trim() ? t("common.selectFile") : t("common.enterName");
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          close();
        }
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{t("styleSets.compose.addLetterhead")}</DialogTitle>
          <DialogDescription>
            {t("styleSets.compose.addHint")}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="space-y-4">
          <BlockingFields
            dirty={name !== "" || file !== null}
            pending={submission.pending}
          >
            <Field>
              <FieldLabel htmlFor={nameId}>
                {t("styleSets.compose.letterheadName")}
              </FieldLabel>
              <Input
                autoFocus
                id={nameId}
                maxLength={MAX_DESIGN_NAME_LENGTH}
                onChange={(event) => setName(event.currentTarget.value)}
                value={name}
              />
            </Field>
            <div className="space-y-1.5">
              <span id={fileLabel} className="text-sm font-medium">
                {t("styleSets.sourceDocument")}
              </span>
              <FileInput
                accept=".docx"
                aria-labelledby={fileLabel}
                chooseLabel={t("common.chooseFile")}
                emptyLabel={t("common.noFileChosen")}
                file={file}
                onFileChange={onFileChange}
              />
            </div>
          </BlockingFields>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>
            {t("common.cancel")}
          </DialogClose>
          <Button
            disabled={!file || !name.trim() || submission.pending}
            disabledReason={submission.pending ? t("common.uploading") : reason}
            onClick={submission.submit}
          >
            {submission.pending ? t("common.uploading") : t("common.save")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};

export const DocumentDesignLibrary = ({
  styles,
  children,
  styleActions,
}: {
  children?: ReactNode;
  styleActions?: { onCreate: () => void; onImport: () => void } | undefined;
  styles: readonly NamedItem[];
}) => {
  const t = useTranslations();
  const catalog = useDocumentDesigns();
  const writes = useDocumentDesignWrites();
  const [adding, setAdding] = useState(false);
  const [target, setTarget] = useState<Removal | null>(null);
  const remove = async (): Promise<DestructiveConfirmOutcome> => {
    if (!target || !catalog.canManage) {
      return "done";
    }
    await writes.remove({ type: target.type, id: target.id });
    return "done";
  };
  const removeButton = (item: Removal) =>
    catalog.canManage && (
      <Button
        aria-label={t("common.remove")}
        disabled={writes.saving}
        disabledReason={t("common.saving")}
        onClick={() => setTarget(item)}
        size="icon-xs"
        variant="ghost"
      >
        <Trash2Icon />
      </Button>
    );
  const styleSets = (
    <StyleSetSection
      title={t("styleSets.title")}
      actions={
        styleActions && (
          <Menu>
            <MenuTrigger render={<Button size="xs" variant="ghost" />}>
              <PlusIcon />
              {t("common.add")}
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem onClick={styleActions.onCreate}>
                <PlusIcon />
                {t("styleSets.editor.createTitle")}
              </MenuItem>
              <MenuItem onClick={styleActions.onImport}>
                <UploadIcon />
                {t("styleSets.import")}
              </MenuItem>
            </MenuPopup>
          </Menu>
        )
      }
    >
      <StyleSetList>
        <StyleSetRow
          description={
            <TruncatedText className="text-muted-foreground text-xs">
              {t("styleSets.stellaDescription")}
            </TruncatedText>
          }
          name={
            <TruncatedText className="text-sm font-medium">
              {t("styleSets.stellaStyle")}
            </TruncatedText>
          }
          trailing={
            <div className="flex items-center gap-2">
              <StyleSetDefaultBadge>
                {t("styleSets.compose.defaultStyle")}
              </StyleSetDefaultBadge>
              {styleActions && (
                <Button
                  aria-label={t("styleSets.editor.createFromStella")}
                  onClick={styleActions.onCreate}
                  size="icon-xs"
                  variant="ghost"
                >
                  <CogIcon />
                </Button>
              )}
            </div>
          }
        />
        {children}
      </StyleSetList>
    </StyleSetSection>
  );
  if (catalog.failed || catalog.pending) {
    return (
      <>
        <div className="p-6">
          {catalog.roleFailed ? (
            <QueryViewFeedback view={catalog.roleView} />
          ) : (
            <QueryViewFeedback view={catalog.view} />
          )}
        </div>
        {styleSets}
      </>
    );
  }
  return (
    <>
      <StyleSetSection title={t("styleSets.compose.saved")}>
        {catalog.designs.length === 0 && (
          <p className="text-muted-foreground px-6 pt-2 text-sm">
            {t("styleSets.compose.empty")}
          </p>
        )}
        <StyleSetList>
          {catalog.designs.map((design) => (
            <StyleSetRow
              key={design.id}
              name={
                <TruncatedText className="text-sm font-medium">
                  {design.name}
                </TruncatedText>
              }
              description={
                <DesignDescription
                  compact
                  options={design.options}
                  styles={styles}
                  catalog={catalog}
                />
              }
              trailing={
                <div className="flex items-center gap-2">
                  {design.isDefault && (
                    <StyleSetDefaultBadge>
                      {t("styleSets.compose.defaultDesign")}
                    </StyleSetDefaultBadge>
                  )}
                  {removeButton({
                    type: "design",
                    id: design.id,
                    name: design.name,
                  })}
                </div>
              }
            />
          ))}
        </StyleSetList>
      </StyleSetSection>
      {styleSets}
      {(catalog.canManage ||
        catalog.configured ||
        catalog.letterheads.length > 0) && (
        <StyleSetSection
          title={t("styleSets.compose.letterheads")}
          actions={
            catalog.canManage && (
              <Button
                aria-label={t("styleSets.compose.addLetterhead")}
                variant="ghost"
                size="xs"
                onClick={() => setAdding(true)}
              >
                <PlusIcon />
                {t("common.add")}
              </Button>
            )
          }
        >
          <StyleSetList>
            {(catalog.canManage || catalog.configured) && (
              <StyleSetRow
                name={
                  <span className="text-sm font-medium">
                    {t("common.letterhead.title")}
                  </span>
                }
                description={
                  catalog.canManage && (
                    <Link
                      className="text-muted-foreground text-xs underline"
                      to="/settings/organization/general"
                    >
                      {t("styleSets.compose.manageDefault")}
                    </Link>
                  )
                }
                trailing={
                  catalog.configured ? (
                    <StyleSetDefaultBadge>
                      {t("styleSets.defaultBadge")}
                    </StyleSetDefaultBadge>
                  ) : (
                    t("common.none")
                  )
                }
              />
            )}
            {catalog.letterheads.map(({ id, name }) => (
              <StyleSetRow
                key={id}
                name={
                  <TruncatedText className="text-sm font-medium">
                    {name}
                  </TruncatedText>
                }
                description={null}
                trailing={removeButton({ type: "letterhead", id, name })}
              />
            ))}
          </StyleSetList>
        </StyleSetSection>
      )}
      {catalog.canManage && adding && (
        <UploadLetterhead
          upload={writes.uploadLetterhead}
          close={() => setAdding(false)}
        />
      )}
      {catalog.canManage && target && (
        <DestructiveConfirmDialog
          cancelLabel={t("common.cancel")}
          confirmation={target.name}
          confirmLabel={t("common.remove")}
          description={
            target.type === "design"
              ? t("styleSets.compose.removeDesign")
              : t("styleSets.compose.removeLetterhead")
          }
          describeFailure={(error) =>
            APIError.is(error) && error.status === 409
              ? t("styleSets.compose.inUse")
              : describeUserError(error, t("errors.actionFailed"))
          }
          inputLabel={t("admin.deleteTypeToConfirm", { name: target.name })}
          loading={writes.saving}
          onConfirm={remove}
          onOpenChange={(open) => {
            if (!open) {
              setTarget(null);
            }
          }}
          open
          title={t("common.confirmAction")}
        />
      )}
    </>
  );
};
