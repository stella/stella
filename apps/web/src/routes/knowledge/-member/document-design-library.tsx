import { useId, useState } from "react";

import { Link } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  type DesignOptions,
  MAX_DESIGN_NAME_LENGTH,
} from "@stll/api-contract/document-design";
import { MAX_ORGANIZATION_LETTERHEAD_BYTES } from "@stll/api-contract/organization-letterhead";
import { Button } from "@stll/ui/button";
import { DestructiveConfirmDialog } from "@stll/ui/destructive-confirm-dialog";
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
import { PlusIcon, Trash2Icon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { TruncatedText } from "@stll/ui/truncated-text";

import {
  BlockingFields,
  useBlockingSubmission,
} from "@/components/blocking-form";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import {
  useDocumentDesigns,
  useDocumentDesignWrites,
} from "@/features/style-sets/document-design-queries";
import { isDocxFile } from "@/lib/consts";
import { notifyUserProblem } from "@/lib/errors/user-toast";
import { uploadFileTooLargeMessage } from "@/lib/files/upload-file-validation";
import {
  StyleSetDefaultBadge,
  StyleSetList,
  StyleSetRow,
} from "@/routes/knowledge/-member/styles.pending";

type NamedItem = { id: string; name: string };
type Catalog = ReturnType<typeof useDocumentDesigns>;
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

const DesignDescription = ({
  options,
  styles,
  catalog,
}: {
  options: DesignOptions;
  styles: readonly NamedItem[];
  catalog: Catalog;
}) => {
  const t = useTranslations();
  const { stationery } = options;
  const style =
    options.styleSetId === null
      ? t("styleSets.stellaStyle")
      : styles.find(({ id }) => id === options.styleSetId)?.name;
  const letterhead = () => {
    switch (stationery.type) {
      case "organization":
        return catalog.configured
          ? t("styleSets.compose.defaultLetterhead")
          : undefined;
      case "none":
        return t("styleSets.compose.none");
      case "named":
        return catalog.letterheads.find(({ id }) => id === stationery.id)?.name;
      default:
        stationery satisfies never;
        return panic("Unknown stationery");
    }
  };
  const paper = letterhead();
  const parts = [style, paper];
  if (options.cover) {
    parts.push(t("styleSets.compose.cover"));
  }
  if (options.contents) {
    parts.push(t("styleSets.compose.contents"));
  }
  if (options.body === "outline") {
    parts.push(t("styleSets.compose.outline"));
  }
  if (options.body === "agreement") {
    parts.push(t("styleSets.compose.agreement"));
  }
  if (options.annex) {
    parts.push(t("styleSets.compose.annex"));
  }
  return (
    <TruncatedText className="text-muted-foreground text-xs">
      {style && paper ? parts.join(" · ") : t("styleSets.compose.missing")}
    </TruncatedText>
  );
};

export const DocumentDesignLibrary = ({
  styles,
}: {
  styles: readonly NamedItem[];
}) => {
  const t = useTranslations();
  const catalog = useDocumentDesigns();
  const writes = useDocumentDesignWrites();
  const [adding, setAdding] = useState(false);
  const [target, setTarget] = useState<Removal | null>(null);
  const remove = async () => {
    if (!target || !catalog.canManage) {
      return "keep-open";
    }
    return (await writes.remove({ type: target.type, id: target.id }))
      ? "close"
      : "keep-open";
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
  if (catalog.failed || catalog.pending) {
    return (
      <div className="p-6">
        {catalog.roleFailed ? (
          <QueryViewFeedback view={catalog.roleView} />
        ) : (
          <QueryViewFeedback view={catalog.view} />
        )}
      </div>
    );
  }
  return (
    <>
      <section className="border-t py-4">
        <h2 className="px-6 text-sm font-medium">
          {t("styleSets.compose.saved")}
        </h2>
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
        </StyleSetList>
      </section>
      {(catalog.canManage ||
        catalog.configured ||
        catalog.letterheads.length > 0) && (
        <section className="border-t py-4">
          <div className="flex flex-wrap items-center justify-between gap-3 px-6">
            <h2 className="text-sm font-medium">
              {t("styleSets.compose.letterheads")}
            </h2>
            {catalog.canManage && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => setAdding(true)}
              >
                <PlusIcon />
                {t("styleSets.compose.addLetterhead")}
              </Button>
            )}
          </div>
          <StyleSetList>
            {(catalog.canManage || catalog.configured) && (
              <StyleSetRow
                name={
                  <span className="text-sm font-medium">
                    {t("styleSets.compose.defaultLetterhead")}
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
        </section>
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
