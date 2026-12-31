import { type ReactNode, useId, useState } from "react";

import { useTranslations } from "use-intl";

import { isolatedText } from "@stll/api-contract/display-name";
import { MAX_DESIGN_NAME_LENGTH } from "@stll/api-contract/document-design";
import { MAX_ORGANIZATION_LETTERHEAD_BYTES } from "@stll/api-contract/organization-letterhead";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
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
import {
  ChevronDownIcon,
  PlusIcon,
  Trash2Icon,
  UploadIcon,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@stll/ui/menu";
import { TruncatedText } from "@stll/ui/truncated-text";

import {
  BlockingFields,
  useBlockingSubmission,
} from "@/components/blocking-form";
import { OrganizationLetterheadRow } from "@/components/letterhead/organization-letterhead-row";
import {
  BUILT_IN_STYLE_NAME,
  StyleSetDefaultBadge,
  StyleSetRow,
} from "@/components/letterhead/style-set-list.pending";
import { SettledQueryViewFeedback } from "@/components/query-view-feedback";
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
  StyleSetsBody,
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
          <DecisionBar
            footer
            cancel={
              <DialogClose render={<Button variant="outline" />}>
                {t("common.cancel")}
              </DialogClose>
            }
            main={
              <Button
                disabled={!file || !name.trim() || submission.pending}
                disabledReason={
                  submission.pending ? t("common.uploading") : reason
                }
                onClick={submission.submit}
              >
                {submission.pending ? t("common.uploading") : t("common.save")}
              </Button>
            }
          />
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
        aria-label={t("common.removeNamed", { name: item.name })}
        disabled={writes.saving}
        disabledReason={t("common.saving")}
        onClick={() => setTarget(item)}
        size="icon-sm"
        variant="ghost"
      >
        <Trash2Icon />
      </Button>
    );
  const addStyle = styleActions && (
    <Menu>
      <MenuTrigger render={<Button size="sm" />}>
        <PlusIcon />
        {t("styleSets.compose.addStyle")}
        <ChevronDownIcon />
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
  );
  const styleSets = (
    <StyleSetSection
      title={t("folio.textFormattingGroup")}
      actions={
        catalog.designs.length === 0 || catalog.failed || catalog.opening
          ? addStyle
          : null
      }
    >
      {children}
      <StyleSetRow
        description={
          <TruncatedText className="text-muted-foreground text-xs">
            {t("styleSets.compose.standardFormatting")}
          </TruncatedText>
        }
        name={
          <TruncatedText className="text-sm font-medium">
            {BUILT_IN_STYLE_NAME}
          </TruncatedText>
        }
        trailing={
          <StyleSetDefaultBadge>
            {t("styleSets.defaultBadge")}
          </StyleSetDefaultBadge>
        }
      />
    </StyleSetSection>
  );
  // The organization's letterhead has a read of its own, so it stays in reach
  // while the saved designs load or cannot be read.
  const letterheads = (catalog.canManage ||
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
            {t("styleSets.compose.addLetterhead")}
          </Button>
        )
      }
    >
      {(catalog.canManage || catalog.configured) && (
        <OrganizationLetterheadRow />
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
    </StyleSetSection>
  );
  const uploadDialog = catalog.canManage && adding && (
    <UploadLetterhead
      upload={writes.uploadLetterhead}
      close={() => setAdding(false)}
    />
  );
  // Letterheads can be removed while the saved designs are read again, so the
  // question stands beside both views.
  const removeDialog = catalog.canManage && target && (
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
      inputLabel={t("common.typeNameToConfirm")}
      loading={writes.saving}
      onConfirm={remove}
      onOpenChange={(open) => {
        if (!open) {
          setTarget(null);
        }
      }}
      open
      phrase="in-title"
      title={t(
        target.type === "design"
          ? "styleSets.compose.removeDesignTitle"
          : "styleSets.compose.removeLetterheadTitle",
        { name: isolatedText(target.name) },
      )}
    />
  );
  if (catalog.failed || catalog.opening) {
    return (
      <StyleSetsBody>
        {/* Only a refusal stands over the lists: a line about loading would
            push them down and up again. */}
        {catalog.roleFailed ? (
          <SettledQueryViewFeedback view={catalog.roleView} />
        ) : (
          <SettledQueryViewFeedback view={catalog.view} />
        )}
        {styleSets}
        {letterheads}
        {uploadDialog}
        {removeDialog}
      </StyleSetsBody>
    );
  }
  return (
    <StyleSetsBody>
      {catalog.designs.length > 0 && (
        <StyleSetSection
          title={t("styleSets.compose.paired")}
          actions={addStyle}
        >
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
                      {t("styleSets.defaultBadge")}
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
        </StyleSetSection>
      )}
      {styleSets}
      {letterheads}
      {uploadDialog}
      {removeDialog}
    </StyleSetsBody>
  );
};
