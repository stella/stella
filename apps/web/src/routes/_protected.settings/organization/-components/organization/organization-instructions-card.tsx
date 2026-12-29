import { useId, useRef, useState } from "react";
import type { ReactNode } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { MarkdownHybridEditor } from "@stll/markdown-editor";
import type { MarkdownHybridEditorHandle } from "@stll/markdown-editor";
import { Button } from "@stll/ui/button";

import { isSafeMarkdownPreviewImageSrc } from "@/components/markdown-preview.logic";
import { UnsavedWorkDialog } from "@/components/unsaved-work-dialog";
import { usePermissions } from "@/hooks/use-permissions";
import { useUnsavedWork } from "@/hooks/use-unsaved-work";
import { useFormatter } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { openIsolatedWindow } from "@/lib/open-isolated-window";
import { SETTINGS_SAVE_ORDER } from "@/lib/organization/settings-save-order.logic";
import { useSettingsMutation } from "@/lib/organization/use-settings-mutation";
import { queryView } from "@/lib/query-view.logic";
import { resourceMutation } from "@/lib/workspace-realtime";
import { organizationSettingsOptions } from "@/queries/organization-settings";
import type { OrganizationSettings } from "@/queries/organization-settings";
import { SettingsFeedbackRow } from "@/routes/_protected.settings/-components/settings-feedback-row";

import { AIFirmRule } from "./ai-firm-rule";
import {
  OrganizationInstructionsCardFrame,
  OrganizationInstructionsCardPending,
} from "./organization-instructions-card.pending";

/** The share of the limit from which the characters used are shown. */
const LENGTH_SHOWN_FROM = 0.8;

export const OrganizationInstructionsCard = () => {
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const view = queryView(
    useQuery(
      organizationSettingsOptions({
        organizationId: activeOrganizationId,
        userId,
      }),
    ),
  );
  if (view.type === "pending") {
    return <OrganizationInstructionsCardPending />;
  }
  if (view.type !== "items") {
    return <SettingsFeedbackRow view={view} />;
  }
  return (
    <OrganizationInstructionsEditor
      key={activeOrganizationId}
      notice={<SettingsFeedbackRow view={view} />}
      settings={view.items}
    />
  );
};

const OrganizationInstructionsEditor = ({
  notice,
  settings,
}: {
  /** A failed refetch's row. */
  notice: ReactNode;
  settings: OrganizationSettings;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const headingId = useId();
  const descriptionId = useId();
  const queryClient = useQueryClient();
  const editor = useRef<MarkdownHybridEditorHandle>(null);
  const canEdit = usePermissions({ organizationSettings: ["update"] });
  const [editorRevision, setEditorRevision] = useState(0);
  const [draft, setDraft] = useState(settings.aiInstructions);
  const [saved, setSaved] = useState(settings.aiInstructions);
  const [serverInstructions, setServerInstructions] = useState(
    settings.aiInstructions,
  );
  const dirty = draft !== saved;
  if (settings.aiInstructions !== serverInstructions) {
    setServerInstructions(settings.aiInstructions);
    setSaved(settings.aiInstructions);
    if (!dirty) {
      setDraft(settings.aiInstructions);
      setEditorRevision((revision) => revision + 1);
    }
  }
  const characterCount = draft.length;
  const tooLong = characterCount > settings.aiInstructionsMaxLength;
  const lengthShown =
    dirty ||
    characterCount >= settings.aiInstructionsMaxLength * LENGTH_SHOWN_FROM;
  const blocker = useUnsavedWork({
    surface: "ai-provider-settings",
    guard: "confirm-navigation",
    isDirty: canEdit && dirty,
  });
  const saveInstructions = resourceMutation({
    mutation: "updateOrganizationSettings",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (aiInstructions: string) =>
      await invokeCapability("organization-settings.update", async (request) =>
        unwrapApiResponse(
          await api["organization-settings"].post({ aiInstructions }, request),
        ),
      ),
  });
  const mutation = useSettingsMutation({
    exceptionScope: {
      type: "handler",
      handlerId: "OrganizationInstructionsEditor.save",
    },
    mutationFn: saveInstructions,
    saveOrder: SETTINGS_SAVE_ORDER.organizationSettings,
    successToast: { title: t("common.saved") },
    errorToast: { title: t("errors.actionFailed") },
    onSuccess: (_data, aiInstructions) => {
      setSaved(aiInstructions);
      setEditorRevision((revision) => revision + 1);
    },
    // captureForSave locks the editor; remount even when a fast rejection
    // settles before React renders the mutation's pending state.
    onError: () => setEditorRevision((revision) => revision + 1),
  });

  const savedStatus = saved.trim()
    ? t("settings.organization.aiPage.instructionsSet")
    : t("common.none");
  const tooLongMessage = t("organization.aiInstructions.tooLong", {
    maxLength: format.number(settings.aiInstructionsMaxLength),
  });

  return (
    <>
      <AIFirmRule
        title={t("organization.aiInstructions.title")}
        detail={t("organization.aiInstructions.description")}
        status={dirty ? t("common.unsavedChanges") : savedStatus}
      >
        <OrganizationInstructionsCardFrame
          descriptionId={descriptionId}
          editor={
            <MarkdownHybridEditor
              key={editorRevision}
              ref={editor}
              markdown={draft}
              allowsImageSource={isSafeMarkdownPreviewImageSrc}
              label={t("markdownEditor.rawLabel")}
              onOpenLink={openIsolatedWindow}
              onMarkdownChange={setDraft}
              changeEmission="immediate"
              placeholder={
                canEdit
                  ? t("organization.aiInstructions.placeholder")
                  : undefined
              }
              readOnly={!canEdit || mutation.isPending}
            />
          }
          footer={
            lengthShown ||
            (canEdit && draft.length > 0) ||
            mutation.isPending ? (
              <>
                {lengthShown && (
                  <p className="text-muted-foreground me-auto text-xs tabular-nums">
                    {t("organization.aiInstructions.characterCount", {
                      count: format.number(characterCount),
                      maxLength: format.number(
                        settings.aiInstructionsMaxLength,
                      ),
                    })}
                  </p>
                )}
                {canEdit && draft.length > 0 && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={mutation.isPending}
                    disabledReason={t("common.saving")}
                    onClick={() => {
                      editor.current?.resetMarkdown("");
                      setDraft("");
                    }}
                  >
                    {t("common.remove")}
                  </Button>
                )}
                {canEdit && (dirty || mutation.isPending) && (
                  <Button
                    size="sm"
                    variant="outline"
                    loading={mutation.isPending}
                    disabled={tooLong || mutation.isPending}
                    disabledReason={
                      mutation.isPending ? t("common.saving") : tooLongMessage
                    }
                    onClick={() => {
                      const next = editor.current?.captureForSave() ?? draft;
                      setDraft(next);
                      if (next.length > settings.aiInstructionsMaxLength) {
                        setEditorRevision((revision) => revision + 1);
                        return;
                      }
                      mutation.mutate(next);
                    }}
                  >
                    {t("common.save")}
                  </Button>
                )}
              </>
            ) : undefined
          }
          headingId={headingId}
          problem={
            tooLong ? (
              <p role="alert" className="text-destructive text-xs">
                {tooLongMessage}
              </p>
            ) : undefined
          }
        />
      </AIFirmRule>
      {notice}
      <UnsavedWorkDialog blocker={blocker} />
    </>
  );
};
