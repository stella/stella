import { useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { api } from "@/lib/api";
import { APIError, unwrapApiResponse } from "@/lib/errors/api";
import { resourceMutation } from "@/lib/workspace-realtime";
import { SETTINGS_SAVE_ORDER } from "@/routes/_protected.settings/organization/-hooks/settings-save-order.logic";

import type {
  KeySettingsDraft,
  SectionFeedback,
  SectionSaveOutcome,
} from "../-components/organization/ai-settings-section";
import { useSettingsMutation } from "./use-settings-mutation";

type KeySection = "deepl" | "search" | "fetch";
type KeyChange = Extract<KeySettingsDraft, { action: "set" | "cleared" }>;

const sendDeepLKey = async (change: KeyChange) => {
  switch (change.action) {
    case "set":
      return unwrapApiResponse(
        await api["organization-settings"].deepl.post({
          apiKey: change.apiKey.trim(),
        }),
      );
    case "cleared":
      return unwrapApiResponse(
        await api["organization-settings"].deepl.delete(),
      );
    default:
      change satisfies never;
      return panic("Unhandled DeepL key change");
  }
};

const sendWebSearchKey = async (
  kind: Exclude<KeySection, "deepl">,
  change: KeyChange,
) => {
  switch (change.action) {
    case "set":
      return unwrapApiResponse(
        await api["organization-settings"]["web-search-key"].post({
          kind,
          apiKey: change.apiKey.trim(),
        }),
      );
    case "cleared":
      return unwrapApiResponse(
        await api["organization-settings"]["web-search-key"].delete({ kind }),
      );
    default:
      change satisfies never;
      return panic("Unhandled web search key change");
  }
};

const useKeySection = (section: KeySection) => {
  const t = useTranslations("common");
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<KeySettingsDraft>({ action: "untouched" });
  const [feedback, setFeedback] = useState<SectionFeedback>({ status: "idle" });
  const saveKey = resourceMutation({
    mutation: "changeOrganizationServiceKey",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (change: KeyChange) =>
      section === "deepl"
        ? await sendDeepLKey(change)
        : await sendWebSearchKey(section, change),
  });
  const mutation = useSettingsMutation({
    exceptionScope: (change) => ({
      type: "handler",
      handlerId: `settings.key.${section}.${change.action}`,
    }),
    saveOrder:
      section === "deepl"
        ? SETTINGS_SAVE_ORDER.deepLKey
        : SETTINGS_SAVE_ORDER.webSearchKeys,
    mutationFn: saveKey,
    onSuccess: () => {
      setDraft({ action: "untouched" });
      setFeedback({ status: "idle" });
    },
  });
  return {
    draft,
    feedback,
    disabled: mutation.isPending,
    isDirty: draft.action === "set" || draft.action === "cleared",
    canSave: draft.action !== "set" || draft.apiKey.trim().length > 0,
    onEdit: () => {
      setDraft({ action: "editing" });
      setFeedback({ status: "idle" });
    },
    onCancel: () => {
      setDraft({ action: "untouched" });
      setFeedback({ status: "idle" });
    },
    onChange: (apiKey: string) => {
      setDraft(
        apiKey.length === 0 ? { action: "editing" } : { action: "set", apiKey },
      );
      setFeedback({ status: "idle" });
    },
    onRemove: () => {
      setDraft({ action: "cleared" });
      setFeedback({ status: "idle" });
    },
    save: async (): Promise<SectionSaveOutcome> => {
      if (draft.action === "untouched" || draft.action === "editing") {
        return "unchanged";
      }
      setFeedback({ status: "saving" });
      const result = await Result.tryPromise({
        try: async () => await mutation.mutateAsync(draft),
        catch: (error: unknown) => error,
      });

      if (Result.isError(result)) {
        const error = result.error;
        setFeedback({
          status: "error",
          message: APIError.is(error)
            ? (error.rawMessage ?? error.message)
            : t("somethingWentWrong"),
        });
        return "failed";
      }
      return "saved";
    },
  };
};

export const useAISettingsKeys = () => {
  const sections = {
    deepl: useKeySection("deepl"),
    search: useKeySection("search"),
    fetch: useKeySection("fetch"),
  } satisfies Record<KeySection, ReturnType<typeof useKeySection>>;
  return sections;
};
