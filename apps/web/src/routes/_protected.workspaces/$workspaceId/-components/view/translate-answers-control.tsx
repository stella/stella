import { useState } from "react";
import type { RefObject } from "react";

import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useLatestCallback } from "@stll/ui/effects";
import { Popover, PopoverPopup } from "@stll/ui/popover";
import { stellaToast } from "@stll/ui/toast";

import { isDocumentTranslationTargetCode } from "@/components/document-language-picker.logic";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import type { DeepLTargetLanguageCode } from "@/lib/deepl/languages";
import { unwrapApiResponse } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import { CapabilityAction } from "@/lib/organization/feature-access/capability-actions";
import {
  type ChangedEntities,
  useResourceMutation,
} from "@/lib/workspace-realtime";
import { DocumentLanguagePicker } from "@/routes/_protected.workspaces/$workspaceId/-components/document-language-picker";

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
  /** The button whose menu opens this; the popover stands under it. */
  anchor: RefObject<HTMLElement | null>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

/** One run as it was started: the view may change before it ends. */
type TranslationRun = Pick<
  TranslateAnswersControlProps,
  "workspaceId" | "viewId" | "propertyIds" | "entityIds"
> & { targetLang: DeepLTargetLanguageCode };

/** The rows each request names; one `undefined` slice is the whole table. */
const rowSlices = (
  entityIds: readonly string[] | undefined,
): (readonly string[] | undefined)[] => {
  if (entityIds === undefined) {
    return [undefined];
  }
  const slices: (readonly string[])[] = [];
  for (let at = 0; at < entityIds.length; at += ROW_IDS_PER_REQUEST) {
    slices.push(entityIds.slice(at, at + ROW_IDS_PER_REQUEST));
  }
  return slices;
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
  anchor,
  open,
  onOpenChange,
}: TranslateAnswersControlProps) => {
  const t = useTranslations();
  // The run outlives the render that started it; save the language into the
  // layout as it is when the run ends, not as it was when it began.
  const saveLanguage = useLatestCallback(onLanguageChange);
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

  const notifyFailure = (error: unknown) => {
    notifyUserError(
      error,
      userErrorFromThrown(error, t("errors.actionFailed")),
    );
  };

  const translation = useResourceMutation({
    resource: { mutation: "translateAnswers" },
    mutationFn: async (run: TranslationRun) => {
      const columns = [...run.propertyIds];
      const changedEntityIds = new Set<string>();
      let translated = 0;
      let failed = 0;
      setProgress(0);
      const translateBatch = async (
        rows: readonly string[] | undefined,
        cursor: string | null,
      ) =>
        await invokeCapability("matters.cells.translate", async (request) =>
          unwrapApiResponse(
            await api
              .workspaces({ workspaceId: run.workspaceId })
              .cells.translate.post(
                {
                  targetLang: run.targetLang,
                  propertyIds: columns,
                  ...(rows !== undefined && { entityIds: [...rows] }),
                  ...(cursor !== null && { cursor }),
                },
                request,
              ),
          ),
        );
      // Each request translates one bounded batch and says where the next
      // one starts, so a table of any size is a run of short requests.
      const result = await Result.tryPromise({
        try: async () => {
          for (const rows of rowSlices(run.entityIds)) {
            let cursor: string | null = null;
            do {
              const page = await translateBatch(rows, cursor);
              translated += page.translated;
              failed += page.failed;
              for (const entityId of page.changedEntityIds) {
                changedEntityIds.add(entityId);
              }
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
      // Batches before a failed one are already written, and the failed one
      // may be: no answer names its rows.
      const changedEntities: ChangedEntities = Result.isError(result)
        ? { type: "unknown" }
        : { type: "named", entityIds: [...changedEntityIds] };
      return { result, translated, failed, changedEntities };
    },
    onSuccess: ({ result, translated, failed }, run) => {
      if (Result.isError(result)) {
        notifyFailure(result.error);
        return;
      }
      saveLanguage(run.targetLang, run.viewId);
      onOpenChange(false);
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
    },
    onError: notifyFailure,
  });
  const pending = translation.isPending;

  let disabledReason = t("aiColumns.translatePickLanguage");
  if (propertyIds.length === 0) {
    disabledReason = t("aiColumns.translateNoColumns");
  } else if (entityIds?.length === 0) {
    disabledReason = t("aiColumns.noRowsToRun");
  } else if (pending) {
    disabledReason = t("common.running");
  }
  return (
    <Popover onOpenChange={onOpenChange} open={open}>
      <PopoverPopup
        align="end"
        anchor={anchor}
        aria-label={t("aiColumns.translateAnswers")}
        className="w-72"
        finalFocus={anchor}
        side="bottom"
      >
        <div className="flex flex-col gap-3">
          <DocumentLanguagePicker
            id="translate-answers-target"
            label={t("translate.dialog.targetLanguage")}
            onChange={(next) => {
              setPicked({ viewId, target: next });
            }}
            value={target}
          />
          <CapabilityAction
            action={{ capability: "ai", actionKind: "cells.translate" }}
            surface="control"
          >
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
                    translation.mutate({
                      workspaceId,
                      viewId,
                      targetLang: target,
                      propertyIds,
                      entityIds,
                    });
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
