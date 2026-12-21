import { useId, useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { DEFAULT_VARCHAR_MAX_LENGTH } from "@stll/api-contract/limits";
import { Button } from "@stll/ui/button";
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
import { useDocumentLetterhead } from "@/components/letterhead/use-document-letterhead";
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

type DocumentPickerProps = PickerProps & {
  kind: "document";
  onCreate: (
    name: string,
    style: StyleSelection,
    applyLetterhead: boolean,
  ) => Promise<boolean>;
};

type StyleSetPickerDialogProps = (TemplatePickerProps | DocumentPickerProps) & {
  open: boolean;
};

export const StyleSetPickerDialog = ({
  open,
  ...picker
}: StyleSetPickerDialogProps) => (
  <Dialog onOpenChange={picker.onOpenChange} open={open}>
    {open &&
      (picker.kind === "document" ? (
        <DocumentStyleSetPicker {...picker} />
      ) : (
        <StyleSetPickerDialogBody {...picker} />
      ))}
  </Dialog>
);

// The library stores a reusable template. Only a document made from it
// receives stationery, so later fills can opt out or use a replacement.
const DocumentStyleSetPicker = ({
  onCreate,
  ...props
}: DocumentPickerProps) => {
  const letterhead = useDocumentLetterhead(false);
  const createDocument = async (name: string, selection: StyleSelection) =>
    await onCreate(name, selection, letterhead.applyLetterhead);
  return (
    <StyleSetPickerDialogBody
      {...props}
      letterhead={letterhead}
      onCreate={createDocument}
    />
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
  letterhead,
  onCreate,
  onOpenChange,
  title,
}: PickerProps & {
  onCreate: TemplatePickerProps["onCreate"];
  letterhead?: ReturnType<typeof useDocumentLetterhead>;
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
            <p className="text-sm font-medium">{t("styleSets.title")}</p>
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
          {letterhead?.control}
        </BlockingFields>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="outline" />}>
          {t("common.cancel")}
        </DialogClose>
        <Button
          disabled={
            (letterhead !== undefined && letterhead.disabledReason !== null) ||
            creating ||
            name.trim() === "" ||
            (selection.type === "custom" && isError)
          }
          disabledReason={letterhead?.disabledReason ?? createDisabledReason}
          onClick={handleSubmit}
        >
          {creating ? t("common.loading") : t("styleSets.create")}
        </Button>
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
