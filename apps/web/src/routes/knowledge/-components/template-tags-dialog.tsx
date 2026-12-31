import { useState } from "react";

import { Result } from "better-result";
import { useTranslations } from "use-intl";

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
import { XIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";

import Tooltip from "@/components/tooltip";
import { useUpdateTemplate } from "@/features/knowledge/member/use-update-template";
import type { KnowledgeTemplate } from "@/features/knowledge/views/templates/templates-seam";
import { optionalArray } from "@/lib/arrays";
import { detached } from "@/lib/detached";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import { filterTemplateTagSuggestions } from "@/routes/knowledge/-components/template-studio-search.logic";

type TemplateTagsDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  template: Pick<KnowledgeTemplate, "id" | "tags" | "updatedAt">;
  suggestions: string[];
};

export const TemplateTagsDialog = ({
  open,
  onOpenChange,
  template,
  suggestions,
}: TemplateTagsDialogProps) => (
  <Dialog onOpenChange={onOpenChange} open={open}>
    {/* Mount only while open so each open re-seeds from the template. */}
    {open ? (
      <TemplateTagsDialogBody
        onOpenChange={onOpenChange}
        suggestions={suggestions}
        template={template}
      />
    ) : null}
  </Dialog>
);

const TemplateTagsDialogBody = ({
  onOpenChange,
  template,
  suggestions,
}: Omit<TemplateTagsDialogProps, "open">) => {
  const t = useTranslations();
  const updateTemplate = useUpdateTemplate();
  const [version] = useState(() => ({ current: template.updatedAt }));
  // What the dialog opened with: a refresh meanwhile is not the person's edit.
  const [opened] = useState(() => optionalArray(template.tags));
  const [tags, setTags] = useState<string[]>(opened);
  const [input, setInput] = useState("");
  const [saving, setSaving] = useState(false);

  const addTag = (value: string) => {
    const tag = value.trim();
    if (!tag || tags.includes(tag)) {
      setInput("");
      return;
    }
    setTags((current) => [...current, tag]);
    setInput("");
  };

  const matchingSuggestions = filterTemplateTagSuggestions(
    suggestions,
    tags,
    input,
  );

  const handleSave = async () => {
    // A tag typed but not yet turned into a chip is saved with the others.
    const typed = input.trim();
    const next = typed === "" || tags.includes(typed) ? tags : [...tags, typed];
    if (JSON.stringify(next) === JSON.stringify(opened)) {
      onOpenChange(false);
      return;
    }
    setSaving(true);
    const saved = await Result.tryPromise(
      async () =>
        await updateTemplate({
          templateId: template.id,
          version,
          patch: { tags: next },
        }),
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
    <DialogPopup className="sm:max-w-sm">
      <DialogFormState
        dirty={JSON.stringify(tags) !== JSON.stringify(opened) || input !== ""}
        onDiscard={() => {
          setTags(opened);
          setInput("");
        }}
      />
      <DialogHeader>
        <DialogTitle>{t("templates.addTag")}</DialogTitle>
      </DialogHeader>
      <DialogPanel>
        <fieldset className="grid min-w-0 gap-3" disabled={saving}>
          {tags.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {tags.map((tag) => (
                <span
                  className="bg-muted text-foreground flex items-center gap-1 rounded-full py-0.5 ps-2 pe-1 text-xs font-medium"
                  key={tag}
                >
                  {tag}
                  <Tooltip
                    content={t("common.remove")}
                    render={
                      <Button
                        aria-label={t("common.remove")}
                        onClick={() =>
                          setTags((current) => current.filter((x) => x !== tag))
                        }
                        size="inline"
                        variant="muted"
                      />
                    }
                  >
                    <XIcon className="size-3" />
                  </Tooltip>
                </span>
              ))}
            </div>
          )}

          <Input
            aria-label={t("templates.tags")}
            autoFocus
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addTag(input);
              }
            }}
            placeholder={t("templates.tagPlaceholder")}
            value={input}
          />

          {matchingSuggestions.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {matchingSuggestions.map((tag) => (
                <Button
                  key={tag}
                  onClick={() => addTag(tag)}
                  size="chip"
                  variant="secondary"
                >
                  {tag}
                </Button>
              ))}
            </div>
          )}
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
                detached(handleSave(), "template-list.save");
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
