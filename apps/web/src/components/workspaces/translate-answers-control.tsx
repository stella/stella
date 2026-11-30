import { useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { LanguagesIcon } from "@stll/ui/icons";
import { Popover, PopoverPopup, PopoverTrigger } from "@stll/ui/popover";
import { stellaToast } from "@stll/ui/toast";

import { DocumentLanguagePicker } from "@/components/document-language-picker";
import { isDocumentTranslationTargetCode } from "@/components/document-language-picker.logic";
import { api } from "@/lib/api";
import type { DeepLTargetLanguageCode } from "@/lib/deepl/languages";
import { detached } from "@/lib/detached";
import { toAPIError } from "@/lib/errors/api";
import { userErrorMessage } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import { CapabilityAction } from "@/lib/organization/feature-access/capability-actions";
import { entitiesKeys } from "@/lib/workspaces/queries/entities";

type TranslateAnswersControlProps = {
  workspaceId: string;
  /** The view's visible AI columns. */
  propertyIds: readonly string[];
  /** The selected rows; when empty, the whole table is translated. */
  entityIds: readonly string[];
  /** The language this view's answers were last translated into. */
  language: string | undefined;
  onLanguageChange: (language: DeepLTargetLanguageCode) => void;
};

/**
 * Translates a table view's AI answers into one language, without re-running
 * the extraction: the selected rows, or the whole table when none are.
 */
export const TranslateAnswersControl = ({
  workspaceId,
  propertyIds,
  entityIds,
  language,
  onLanguageChange,
}: TranslateAnswersControlProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [target, setTarget] = useState<DeepLTargetLanguageCode | null>(
    language !== undefined && isDocumentTranslationTargetCode(language)
      ? language
      : null,
  );

  const translate = async (targetLang: DeepLTargetLanguageCode) => {
    setPending(true);
    try {
      const response = await api
        .workspaces({ workspaceId })
        .cells.translate.post({
          targetLang,
          propertyIds: [...propertyIds],
          ...(entityIds.length > 0 && { entityIds: [...entityIds] }),
        });
      if (response.error) {
        notifyUserError(
          toAPIError(response.error),
          userErrorMessage(response.error, t("errors.actionFailed")),
        );
        return;
      }
      onLanguageChange(targetLang);
      setOpen(false);
      const { translated, failed } = response.data;
      stellaToast.add(
        failed > 0
          ? {
              title: t("aiColumns.translateFailed", { failed, translated }),
              type: "warning",
            }
          : {
              title: t("aiColumns.translateDone", { count: translated }),
              type: "success",
            },
      );
      await queryClient.invalidateQueries({
        queryKey: entitiesKeys.all(workspaceId),
      });
    } catch (error) {
      notifyUserError(error, t("errors.actionFailed"));
    } finally {
      setPending(false);
    }
  };

  const label = t("aiColumns.translateAnswers");
  let disabledReason = t("aiColumns.translatePickLanguage");
  if (propertyIds.length === 0) {
    disabledReason = t("aiColumns.translateNoColumns");
  } else if (pending) {
    disabledReason = t("common.running");
  }
  return (
    <Popover onOpenChange={setOpen} open={open}>
      <PopoverTrigger
        render={
          <Button
            aria-label={label}
            size="icon-xs"
            tooltip={label}
            variant="ghost"
          />
        }
      >
        <LanguagesIcon className="size-3.5" />
      </PopoverTrigger>
      <PopoverPopup align="end" className="w-72" side="bottom">
        <div className="flex flex-col gap-3">
          <DocumentLanguagePicker
            id="translate-answers-target"
            label={t("translate.dialog.targetLanguage")}
            onChange={setTarget}
            value={target}
          />
          <CapabilityAction action={{ capability: "ai" }} surface="control">
            {(capabilityProps) => (
              <Button
                disabled={
                  propertyIds.length === 0 || target === null || pending
                }
                disabledReason={disabledReason}
                onClick={() => {
                  if (target !== null) {
                    detached(translate(target), "translate-answers.translate");
                  }
                }}
                size="sm"
                {...capabilityProps}
              >
                {entityIds.length > 0
                  ? t("aiColumns.translateSelectedRows", {
                      count: entityIds.length,
                    })
                  : t("aiColumns.translateTable")}
              </Button>
            )}
          </CapabilityAction>
        </div>
      </PopoverPopup>
    </Popover>
  );
};
