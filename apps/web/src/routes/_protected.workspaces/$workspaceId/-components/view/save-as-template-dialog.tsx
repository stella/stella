import { useState } from "react";

import { useTranslations } from "use-intl";

import { DEFAULT_VARCHAR_MAX_LENGTH } from "@stll/api-contract/limits";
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
import { useIsMounted, useLatest } from "@stll/ui/effects";
import { Field, FieldError, FieldLabel } from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { Input } from "@stll/ui/input";
import { stellaToast } from "@stll/ui/toast";

import { useSingleFlight } from "@/hooks/use-single-flight";
import { detached } from "@/lib/detached";
import type { ViewLayout } from "@/lib/types";
import { useCreateViewTemplate } from "@/routes/_protected.workspaces/$workspaceId/-mutations/view-templates";

type SaveAsTemplateDialogProps = {
  workspaceId: string;
  layout: ViewLayout;
  defaultName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

type SaveTemplateHandlers = {
  onSettled: () => void;
  onSuccess: () => void;
};

type SaveAsTemplateDialogViewProps = {
  defaultName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The server's verdict on the name, shown under it until it changes. */
  nameIssue: string | undefined;
  onNameIssueClear: () => void;
  /** Whether a save is in flight. */
  pending: boolean;
  save: (name: string, handlers: SaveTemplateHandlers) => void;
};

export const SaveAsTemplateDialog = ({
  workspaceId,
  layout,
  ...props
}: SaveAsTemplateDialogProps) => {
  const isMounted = useIsMounted();
  const openRef = useLatest(props.open);
  const [nameIssue, setNameIssue] = useState<string | undefined>();
  const createTemplate = useCreateViewTemplate((issue) => {
    if (!isMounted() || !openRef.current) {
      return false;
    }
    setNameIssue(issue);
    return true;
  });
  return (
    <SaveAsTemplateDialogView
      {...props}
      nameIssue={nameIssue}
      onNameIssueClear={() => setNameIssue(undefined)}
      pending={createTemplate.isPending}
      save={(name, handlers) => {
        createTemplate.mutate({ workspaceId, name, layout }, handlers);
      }}
    />
  );
};

export const SaveAsTemplateDialogView = ({
  defaultName,
  nameIssue,
  onNameIssueClear,
  open,
  onOpenChange,
  pending,
  save,
}: SaveAsTemplateDialogViewProps) => {
  const t = useTranslations();
  const [name, setName] = useState(defaultName);
  const submitOnce = useSingleFlight();

  const handleOpenChange = (next: boolean) => {
    if (next) {
      setName(defaultName);
      onNameIssueClear();
    }
    onOpenChange(next);
  };

  const trimmed = name.trim();
  const canSubmit = trimmed.length > 0 && !pending;

  const saveTemplate = (settled: () => void) => {
    if (!canSubmit) {
      settled();
      return;
    }
    save(trimmed, {
      onSettled: settled,
      onSuccess: () => {
        stellaToast.add({
          title: t("workspaces.views.templates.created"),
          type: "success",
        });
        onOpenChange(false);
      },
    });
  };
  const handleSubmit = () => {
    detached(submitOnce.runSettled(saveTemplate), "save-as-template.submit");
  };

  return (
    <Dialog onOpenChange={handleOpenChange} open={open}>
      <DialogPopup className="sm:max-w-sm">
        <DialogFormState
          dirty={name !== defaultName}
          onDiscard={() => {
            setName(defaultName);
            onNameIssueClear();
          }}
        />
        <Form
          onSubmit={(e) => {
            e.preventDefault();
            handleSubmit();
          }}
        >
          <DialogHeader>
            <DialogTitle>{t("workspaces.views.saveAsTemplate")}</DialogTitle>
            <DialogDescription>
              {t("workspaces.views.templates.description")}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <Field invalid={nameIssue !== undefined}>
              <FieldLabel>
                {t("workspaces.views.templates.nameLabel")}
              </FieldLabel>
              <Input
                autoFocus
                maxLength={DEFAULT_VARCHAR_MAX_LENGTH}
                onChange={(e) => {
                  setName(e.target.value);
                  onNameIssueClear();
                }}
                placeholder={t("workspaces.views.templates.namePlaceholder")}
                value={name}
              />
              {nameIssue !== undefined && (
                <FieldError match>{nameIssue}</FieldError>
              )}
            </Field>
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
                  disabled={!canSubmit}
                  disabledReason={
                    pending ? t("common.saving") : t("common.enterName")
                  }
                  loading={pending}
                  type="submit"
                >
                  {t("workspaces.views.templates.save")}
                </Button>
              }
            />
          </DialogFooter>
        </Form>
      </DialogPopup>
    </Dialog>
  );
};
