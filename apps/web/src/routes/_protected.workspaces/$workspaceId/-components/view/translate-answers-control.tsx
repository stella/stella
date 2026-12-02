import { useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useLatestCallback } from "@stll/ui/effects";
import { LanguagesIcon } from "@stll/ui/icons";
import { Popover, PopoverPopup, PopoverTrigger } from "@stll/ui/popover";
import { stellaToast } from "@stll/ui/toast";

import { DocumentLanguagePicker } from "@/components/document-language-picker";
import { isDocumentTranslationTargetCode } from "@/components/document-language-picker.logic";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import type { DeepLTargetLanguageCode } from "@/lib/deepl/languages";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import { CapabilityAction } from "@/lib/organization/feature-access/capability-actions";
import { entitiesKeys } from "@/lib/workspaces/queries/entities";

/** The most row ids one request names; a longer selection goes in slices. */
const ROW_IDS_PER_REQUEST = 500;

type TranslateAnswersControlProps = {
  workspaceId: string;
  viewId: string;
  /** The view's visible AI columns. */
  propertyIds: readonly string[];
  /**
   * The selected rows that can be translated, or `undefined` when no row is
   * selected and the whole table is meant.
   */
  entityIds: readonly string[] | undefined;
  /** The language this view's answers were last translated into. */
  language: string | undefined;
  /** Saves the language on the view that started the run. */
  onLanguageChange: (language: DeepLTargetLanguageCode, viewId: string) => void;
};

/**
 * Translates a table view's AI answers into one language, without re-running
 * the extraction: the selected rows, or the whole table when none are.
 */
export const TranslateAnswersControl = ({
  workspaceId,
  viewId,
  propertyIds,
  entityIds,
  language,
  onLanguageChange,
}: TranslateAnswersControlProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  // The run outlives the render that started it; save the language into the
  // layout as it is when the run ends, not as it was when it began.
  const saveLanguage = useLatestCallback(onLanguageChange);
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [progress, setProgress] = useState(0);
  // The picked language belongs to the view it was picked on; another view
  // opens on its own saved language.
  const [picked, setPicked] = useState<{
    viewId: string;
    target: DeepLTargetLanguageCode | null;
  } | null>(null);
  const savedTarget =
    language !== undefined && isDocumentTranslationTargetCode(language)
      ? language
      : null;
  const target = picked?.viewId === viewId ? picked.target : savedTarget;

  const translate = async (targetLang: DeepLTargetLanguageCode) => {
    const startedViewId = viewId;
    const rowSlices: (readonly string[] | undefined)[] = [];
    if (entityIds === undefined) {
      rowSlices.push(undefined);
    } else {
      for (let at = 0; at < entityIds.length; at += ROW_IDS_PER_REQUEST) {
        rowSlices.push(entityIds.slice(at, at + ROW_IDS_PER_REQUEST));
      }
    }
    const columns = [...propertyIds];
    let translated = 0;
    let failed = 0;
    setProgress(0);
    setPending(true);
    const translateBatch = async (
      rows: readonly string[] | undefined,
      cursor: string | null,
    ) =>
      await invokeCapability("matters.cells.translate", async (request) =>
        unwrapApiResponse(
          await api.workspaces({ workspaceId }).cells.translate.post(
            {
              targetLang,
              propertyIds: columns,
              ...(rows !== undefined && { entityIds: [...rows] }),
              ...(cursor !== null && { cursor }),
            },
            request,
          ),
        ),
      );
    // Each request translates one bounded batch and says where the next one
    // starts, so a table of any size is a run of short requests.
    const result = await Result.tryPromise({
      try: async () => {
        for (const rows of rowSlices) {
          let cursor: string | null = null;
          do {
            const page = await translateBatch(rows, cursor);
            translated += page.translated;
            failed += page.failed;
            setProgress(translated);
            if (page.nextCursor !== null && page.nextCursor === cursor) {
              panic("The translation cursor did not advance");
            }
            cursor = page.nextCursor;
          } while (cursor !== null);
        }
      },
      catch: (cause) => cause,
    });
    setPending(false);
    // Batches before a failed one are already written.
    detached(
      queryClient.invalidateQueries({
        queryKey: entitiesKeys.all(workspaceId),
      }),
      "translate-answers.invalidate",
    );
    if (Result.isError(result)) {
      notifyUserError(
        result.error,
        userErrorFromThrown(result.error, t("errors.actionFailed")),
      );
      return;
    }
    saveLanguage(targetLang, startedViewId);
    setOpen(false);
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
  };

  const label = t("aiColumns.translateAnswers");
  let disabledReason = t("aiColumns.translatePickLanguage");
  if (propertyIds.length === 0) {
    disabledReason = t("aiColumns.translateNoColumns");
  } else if (entityIds?.length === 0) {
    disabledReason = t("aiColumns.noRowsToRun");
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
            onChange={(next) => {
              setPicked({ viewId, target: next });
            }}
            value={target}
          />
          <CapabilityAction action={{ capability: "ai" }} surface="control">
            {(capabilityProps) => (
              <Button
                disabled={
                  propertyIds.length === 0 ||
                  entityIds?.length === 0 ||
                  target === null ||
                  pending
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
                {entityIds === undefined
                  ? t("aiColumns.translateTable")
                  : t("aiColumns.translateSelectedRows", {
                      count: entityIds.length,
                    })}
              </Button>
            )}
          </CapabilityAction>
          {pending && progress > 0 && (
            <p aria-live="polite" className="text-muted-foreground text-xs">
              {t("aiColumns.translateDone", { count: progress })}
            </p>
          )}
          {entityIds === undefined && (
            <p className="text-muted-foreground text-xs">
              {t("aiColumns.translateTableScope")}
            </p>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
};
