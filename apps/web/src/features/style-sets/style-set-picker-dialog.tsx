import { useId, useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type {
  DocumentStarter,
  Stationery,
} from "@stll/api-contract/document-design";
import { DEFAULT_VARCHAR_MAX_LENGTH } from "@stll/api-contract/limits";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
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
import { CheckIcon, FileTextIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { BlockingFields } from "@/components/blocking-form";
import { FramePart } from "@/components/frame-part";
import { styleSetsOptions } from "@/features/style-sets/style-set-queries";
import { getAnalytics } from "@/lib/analytics/provider";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { notifyUserError } from "@/lib/errors/user-toast";

export type StyleSelection =
  { type: "stella" } | { type: "custom"; styleSetId: string };

type PickerProps = {
  onOpenChange: (open: boolean) => void;
  initialName: string;
  title: string;
};

type TemplatePickerProps = PickerProps & {
  kind: "template";
  onCreate: (name: string, style: StyleSelection) => Promise<boolean>;
};

export type DocumentDesign = {
  stationery: Stationery;
  starter?: DocumentStarter;
};

export type DocumentPickerProps = PickerProps & {
  kind: "document";
  onCreate: (
    name: string,
    style: StyleSelection,
    design: DocumentDesign,
  ) => Promise<boolean>;
};

type StyleSetPickerDialogProps = (TemplatePickerProps | DocumentPickerProps) & {
  open: boolean;
};

const loadDocumentComposer = async () => {
  const module = await import("./document-composer");
  return { default: module.DocumentComposer };
};

export const StyleSetPickerDialog = ({
  open,
  ...picker
}: StyleSetPickerDialogProps) => {
  const t = useTranslations();
  return (
    <Dialog onOpenChange={picker.onOpenChange} open={open}>
      {open &&
        (picker.kind === "document" ? (
          <FramePart
            load={loadDocumentComposer}
            props={picker}
            pending={
              <DialogPopup>
                <DialogHeader>
                  <DialogTitle>{picker.title}</DialogTitle>
                  <DialogDescription>{t("common.loading")}</DialogDescription>
                </DialogHeader>
              </DialogPopup>
            }
            place={{
              surface: "dialog",
              wrap: (notice) => (
                <DialogPopup>
                  <DialogHeader>
                    <DialogTitle>{picker.title}</DialogTitle>
                  </DialogHeader>
                  <DialogPanel>{notice}</DialogPanel>
                </DialogPopup>
              ),
            }}
          />
        ) : (
          <StyleSetPickerDialogBody {...picker} />
        ))}
    </Dialog>
  );
};

type StyleSetCreateDisabledReasonOptions = {
  creating: boolean;
  name: string;
  t: (
    key:
      | "common.creating"
      | "knowledge.playbooks.nameRequired"
      | "styleSets.loadFailed",
  ) => string;
};

const styleSetCreateDisabledReason = ({
  creating,
  name,
  t,
}: StyleSetCreateDisabledReasonOptions) => {
  if (creating) {
    return t("common.creating");
  }
  if (name.trim() === "") {
    return t("knowledge.playbooks.nameRequired");
  }
  return t("styleSets.loadFailed");
};

const StyleSetPickerDialogBody = ({
  initialName,
  onCreate,
  onOpenChange,
  title,
}: PickerProps & {
  onCreate: TemplatePickerProps["onCreate"];
}) => {
  const t = useTranslations();
  const nameId = useId();
  const organizationId = useAuthenticatedUser().activeOrganizationId;
  const { data, isLoading, isError } = useQuery(
    styleSetsOptions(organizationId),
  );
  const [name, setName] = useState(initialName);
  const [selection, setSelection] = useState<StyleSelection>({
    type: "stella",
  });
  const [creating, setCreating] = useState(false);
  const createDisabledReason = styleSetCreateDisabledReason({
    creating,
    name,
    t,
  });

  const submit = async () => {
    const normalizedName = name.trim();
    if (normalizedName === "") {
      return;
    }
    setCreating(true);
    const created = await onCreate(normalizedName, selection);
    setCreating(false);
    if (created) {
      onOpenChange(false);
    }
  };

  const handleSubmit = () => {
    submit().catch((error: unknown) => {
      getAnalytics().captureError(error, {
        fingerprintKey: "StyleSetPickerDialogBody.handleSubmit:failure",
        scope: {
          type: "handler",
          handlerId: "StyleSetPickerDialogBody.handleSubmit:failure",
        },
      });
      setCreating(false);
      notifyUserError(error, t("errors.actionFailed"));
    });
  };

  return (
    <DialogPopup className="sm:max-w-lg">
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>
          {t("styleSets.pickerDescription")}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel className="space-y-4">
        <BlockingFields
          pending={creating}
          dirty={name !== initialName || selection.type !== "stella"}
          onDiscard={() => {
            setName(initialName);
            setSelection({ type: "stella" });
          }}
        >
          <Field>
            <FieldLabel htmlFor={nameId}>{t("common.name")}</FieldLabel>
            <Input
              autoFocus
              id={nameId}
              maxLength={DEFAULT_VARCHAR_MAX_LENGTH}
              onChange={(event) => setName(event.target.value)}
              value={name}
            />
          </Field>
          <div className="space-y-2">
            <p className="text-sm font-medium">
              {t("knowledge.library.kinds.styles.title")}
            </p>
            <div className="max-h-64 space-y-2 overflow-y-auto">
              <StyleChoice
                description={t("styleSets.stellaDescription")}
                name={t("styleSets.stellaStyle")}
                onSelect={() => setSelection({ type: "stella" })}
                selected={selection.type === "stella"}
              />
              {data?.items.map((styleSet) => (
                <StyleChoice
                  description={t("styleSets.savedDescription")}
                  key={styleSet.id}
                  name={styleSet.name}
                  onSelect={() =>
                    setSelection({ type: "custom", styleSetId: styleSet.id })
                  }
                  selected={
                    selection.type === "custom" &&
                    selection.styleSetId === styleSet.id
                  }
                />
              ))}
              {isLoading && (
                <p className="text-muted-foreground p-2 text-sm">
                  {t("common.loading")}
                </p>
              )}
              {isError && (
                <p className="text-destructive p-2 text-sm">
                  {t("styleSets.loadFailed")}
                </p>
              )}
            </div>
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
              disabled={
                creating ||
                name.trim() === "" ||
                (selection.type === "custom" && isError)
              }
              disabledReason={createDisabledReason}
              onClick={handleSubmit}
            >
              {creating ? t("common.loading") : t("styleSets.create")}
            </Button>
          }
        />
      </DialogFooter>
    </DialogPopup>
  );
};

type StyleChoiceProps = {
  name: string;
  description: string;
  selected: boolean;
  onSelect: () => void;
};

const StyleChoice = ({
  name,
  description,
  selected,
  onSelect,
}: StyleChoiceProps) => (
  <Button
    aria-pressed={selected}
    className="flex w-full"
    onClick={onSelect}
    variant="plain"
  >
    <div
      className={cn(
        "flex w-full items-center gap-3 rounded-lg border p-3",
        selected && "border-foreground/30 bg-muted",
      )}
    >
      <div className="bg-muted flex size-9 shrink-0 items-center justify-center rounded-lg">
        <FileTextIcon className="text-muted-foreground size-4" />
      </div>
      <div className="min-w-0 flex-1">
        <TruncatedText className="text-sm font-medium" render={<p />}>
          {name}
        </TruncatedText>
        <TruncatedText className="text-muted-foreground text-xs" render={<p />}>
          {description}
        </TruncatedText>
      </div>
      {selected && <CheckIcon className="size-4 shrink-0" />}
    </div>
  </Button>
);
