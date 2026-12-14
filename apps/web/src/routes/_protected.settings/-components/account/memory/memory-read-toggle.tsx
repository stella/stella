import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { Switch } from "@stll/ui/switch";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { useAnalytics } from "@/lib/analytics/provider";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { notifyUserError } from "@/lib/errors/user-toast";
import { updateMemoryPreferences } from "@/lib/memory-api";
import type { MemoryReadMode } from "@/lib/memory-api";
import { queryView } from "@/lib/query-view.logic";
import { memoryPreferencesOptions } from "@/routes/_protected.settings/-queries/memories";

const MEMORY_READ_TOGGLE_LABEL_ID = "memory-read-mode-label";
const MEMORY_READ_TOGGLE_DESCRIPTION_ID = "memory-read-mode-description";

type MemoryReadToggleProps = {
  activeOrganizationId: string;
};

export const MemoryReadToggle = ({
  activeOrganizationId,
}: MemoryReadToggleProps) => {
  const t = useTranslations("memory");
  const commonT = useTranslations("common");
  const tErrors = useTranslations("errors");
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const { id: userId } = useAuthenticatedUser();

  const preferencesOpts = memoryPreferencesOptions({
    activeOrganizationId,
    userId,
  });
  const preferencesQuery = useQuery(preferencesOpts);
  const preferencesView = queryView(preferencesQuery);

  const updatePreferences = useMutation({
    mutationFn: async (readMode: MemoryReadMode) =>
      await updateMemoryPreferences(readMode),
    onSuccess: (data) => {
      queryClient.setQueryData(preferencesOpts.queryKey, data);
    },
    onError: (error: unknown) => {
      analytics.captureError(error, {
        fingerprintKey: "MemoryReadToggle:failure",
        scope: { type: "handler", handlerId: "MemoryReadToggle:failure" },
      });
      notifyUserError(error, tErrors("actionFailed"));
    },
  });

  const loadedReadMode =
    preferencesView.type === "items" ? preferencesView.items.readMode : "on";
  const readMode =
    updatePreferences.isPending && updatePreferences.variables !== undefined
      ? updatePreferences.variables
      : loadedReadMode;
  const isEnabled = readMode === "on";
  const isDisabled =
    preferencesView.type !== "items" || updatePreferences.isPending;

  return (
    <div className="bg-card flex flex-col gap-3 rounded-lg border p-4">
      <div className="flex items-start justify-between gap-4">
        <div className="flex flex-col gap-1">
          <p className="text-sm font-medium" id={MEMORY_READ_TOGGLE_LABEL_ID}>
            {t("readMode.title")}
          </p>
          <p
            className="text-muted-foreground text-xs text-pretty"
            id={MEMORY_READ_TOGGLE_DESCRIPTION_ID}
          >
            {t("readMode.description")}
          </p>
        </div>
        <Switch
          aria-describedby={MEMORY_READ_TOGGLE_DESCRIPTION_ID}
          aria-labelledby={MEMORY_READ_TOGGLE_LABEL_ID}
          checked={isEnabled}
          disabled={isDisabled}
          disabledReason={commonT("loading")}
          onCheckedChange={(checked) => {
            updatePreferences.mutate(checked ? "on" : "paused");
          }}
        />
      </div>
      {preferencesView.type === "error" ||
      (preferencesView.type === "items" &&
        preferencesView.refetchError !== undefined) ? (
        <QueryViewFeedback view={preferencesView} />
      ) : null}
    </div>
  );
};
