import { useState } from "react";

import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { TEMPLATE_GUIDANCE_MAX_LENGTH } from "@stll/api-contract/limits";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogFormState,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { Label } from "@stll/ui/label";
import { Textarea } from "@stll/ui/textarea";

import type { TemplatePatch } from "@/features/knowledge/member/use-update-template";
import { useUpdateTemplate } from "@/features/knowledge/member/use-update-template";
import type { KnowledgeTemplate } from "@/features/knowledge/views/templates/templates-seam";
import { detached } from "@/lib/detached";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import { TemplateLanguagesField } from "@/routes/knowledge/-components/template-languages-field";

type TemplateGuidanceDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  template: Pick<
    KnowledgeTemplate,
    "id" | "whenToUse" | "whenNotToUse" | "languages" | "updatedAt"
  >;
};

/** Usage guidance (when to use, when not to) and the template's languages. */
export const TemplateGuidanceDialog = ({
  open,
  onOpenChange,
  template,
}: TemplateGuidanceDialogProps) => (
  <Dialog onOpenChange={onOpenChange} open={open}>
    {/* Mount only while open so each open re-seeds from the template. */}
    {open ? (
      <TemplateGuidanceDialogBody
        onOpenChange={onOpenChange}
        template={template}
      />
    ) : null}
  </Dialog>
);

const TemplateGuidanceDialogBody = ({
  onOpenChange,
  template,
}: Omit<TemplateGuidanceDialogProps, "open">) => {
  const t = useTranslations();
  const updateTemplate = useUpdateTemplate();
  const [version] = useState(() => ({ current: template.updatedAt }));
  // What the dialog opened with: a refresh meanwhile is not the person's edit.
  const [opened] = useState(() => ({
    whenToUse: template.whenToUse ?? "",
    whenNotToUse: template.whenNotToUse ?? "",
    languages: template.languages,
  }));
  const [whenToUse, setWhenToUse] = useState(opened.whenToUse);
  const [whenNotToUse, setWhenNotToUse] = useState(opened.whenNotToUse);
  const [languages, setLanguages] = useState<string[]>(opened.languages);
  const [saving, setSaving] = useState(false);

  const languagesChanged =
    JSON.stringify(languages) !== JSON.stringify(opened.languages);

  const handleSave = async () => {
    // Only the edited fields: another member may have saved the others since.
    const patch: TemplatePatch = {
      ...(whenToUse !== opened.whenToUse && {
        whenToUse: whenToUse.trim() || null,
      }),
      ...(whenNotToUse !== opened.whenNotToUse && {
        whenNotToUse: whenNotToUse.trim() || null,
      }),
      ...(languagesChanged && { languages }),
    };
    if (Object.keys(patch).length === 0) {
      onOpenChange(false);
      return;
    }
    setSaving(true);
    const saved = await Result.tryPromise(
      async () =>
        await updateTemplate({ templateId: template.id, version, patch }),
    );
    setSaving(false);

    if (saved.isErr()) {
      notifyUserError(saved.error.cause, t("templates.saveFailed"), {
        description: userErrorFromThrown(
          saved.error,
          t("common.unexpectedError"),
        ),
      });
      return;
    }

    onOpenChange(false);
  };

  return (
    <DialogPopup className="sm:max-w-lg">
      <DialogFormState
        dirty={
          whenToUse !== opened.whenToUse ||
          whenNotToUse !== opened.whenNotToUse ||
          languagesChanged
        }
        onDiscard={() => {
          setWhenToUse(opened.whenToUse);
          setWhenNotToUse(opened.whenNotToUse);
          setLanguages(opened.languages);
        }}
      />
      <DialogHeader>
        <DialogTitle>{t("templates.usageGuidance")}</DialogTitle>
      </DialogHeader>
      <DialogPanel>
        <fieldset className="grid min-w-0 gap-4" disabled={saving}>
          <div className="grid gap-1.5">
            <Label htmlFor="template-when-to-use">
              {t("common.whenToUse")}
            </Label>
            <Textarea
              className="min-h-[60px]"
              id="template-when-to-use"
              maxLength={TEMPLATE_GUIDANCE_MAX_LENGTH}
              onChange={(e) => setWhenToUse(e.target.value)}
              placeholder={t("templates.whenToUsePlaceholder")}
              value={whenToUse}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="template-when-not-to-use">
              {t("templates.whenNotToUse")}
            </Label>
            <Textarea
              className="min-h-[60px]"
              id="template-when-not-to-use"
              maxLength={TEMPLATE_GUIDANCE_MAX_LENGTH}
              onChange={(e) => setWhenNotToUse(e.target.value)}
              placeholder={t("templates.whenNotToUsePlaceholder")}
              value={whenNotToUse}
            />
          </div>
          <TemplateLanguagesField
            languages={languages}
            onChange={setLanguages}
            storedLanguages={template.languages}
          />
        </fieldset>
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
              disabled={saving}
              disabledReason={t("common.saving")}
              onClick={() => {
                detached(handleSave(), "template-guidance-dialog.save");
              }}
            >
              {t("common.save")}
            </Button>
          }
        />
      </DialogFooter>
    </DialogPopup>
  );
};
