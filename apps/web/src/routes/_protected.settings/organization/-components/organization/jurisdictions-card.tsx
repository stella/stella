import { useOptimistic, useRef, useState, useTransition } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { JurisdictionPicker } from "@/features/organization/components/jurisdiction-picker";
import { usePermissions } from "@/hooks/use-permissions";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { unwrapApiResponse } from "@/lib/errors/api";
import { jurisdictionChange } from "@/lib/jurisdictions";
import type { PracticeJurisdiction } from "@/lib/jurisdictions";
import { organizationSettingsOptions } from "@/lib/organization/settings-queries";
import { queryView } from "@/lib/query-view.logic";
import { resourceMutation } from "@/lib/workspace-realtime";
import {
  OrganizationJurisdictionsCardFrame,
  OrganizationJurisdictionsCardPending,
} from "@/routes/_protected.settings/organization/-components/organization/jurisdictions-card.pending";
import { SETTINGS_SAVE_ORDER } from "@/routes/_protected.settings/organization/-hooks/settings-save-order.logic";
import { useSettingsMutation } from "@/routes/_protected.settings/organization/-hooks/use-settings-mutation";

export const OrganizationJurisdictionsCard = () => {
  const t = useTranslations();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const queryClient = useQueryClient();
  const canEdit = usePermissions({ organizationSettings: ["update"] });
  const settingsQuery = useQuery(
    organizationSettingsOptions({
      organizationId: activeOrganizationId,
      userId,
    }),
  );
  const settingsView = queryView(settingsQuery);
  const settings =
    settingsView.type === "items" ? settingsView.items : undefined;
  const serverSelected = settings ? settings.practiceJurisdictions : [];

  // `useOptimistic` mirrors the server value and applies the latest user
  // intent until the wrapping transition settles. When the mutation
  // rejects (or the request unmounts), React automatically reverts the
  // optimistic value back to the passthrough server state — no manual
  // rollback needed.
  const [optimisticSelected, applyOptimisticSelection] = useOptimistic(
    serverSelected,
    (_current, next: PracticeJurisdiction[]) => next,
  );
  const [immediateSelected, setImmediateSelected] = useState<
    PracticeJurisdiction[] | null
  >(null);
  const selectionGenerationRef = useRef(0);
  const selected = immediateSelected ?? optimisticSelected;
  const [, startSelectionTransition] = useTransition();

  const saveJurisdictions = resourceMutation({
    mutation: "updatePracticeJurisdictions",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (change: ReturnType<typeof jurisdictionChange>) =>
      unwrapApiResponse(
        await api["organization-settings"]["practice-jurisdictions"].post(
          change,
        ),
      ),
  });
  const updateMutation = useSettingsMutation({
    exceptionScope: {
      type: "handler",
      handlerId:
        "OrganizationJurisdictionsCard.updateMutation.useSettingsMutation",
    },
    mutationFn: saveJurisdictions,
    saveOrder: SETTINGS_SAVE_ORDER.organizationSettings,
    errorToast: { title: t("errors.actionFailed") },
  });

  if (settingsView.type === "pending") {
    return <OrganizationJurisdictionsCardPending />;
  }
  if (settingsView.type !== "items") {
    return <QueryViewFeedback view={settingsView} />;
  }

  return (
    <OrganizationJurisdictionsCardFrame
      feedback={<QueryViewFeedback view={settingsView} />}
    >
      <JurisdictionPicker
        disabled={!canEdit}
        disabledReason={t("errors.api.forbidden")}
        onChange={(next) => {
          const generation = selectionGenerationRef.current + 1;
          selectionGenerationRef.current = generation;
          const change = jurisdictionChange({ from: selected, to: next });
          setImmediateSelected(next);
          startSelectionTransition(async () => {
            applyOptimisticSelection(next);
            // The error toast is surfaced via the mutation's `onError`.
            // Settling as a Result lets the transition resolve, and React
            // reverts `optimisticSelected` to the server value.
            const result = await Result.tryPromise({
              try: async () => await updateMutation.mutateAsync(change),
              catch: (error) => error,
            });
            result.unwrapOr(undefined);
            if (selectionGenerationRef.current === generation) {
              setImmediateSelected(null);
            }
          });
        }}
        selected={selected}
      />
    </OrganizationJurisdictionsCardFrame>
  );
};
