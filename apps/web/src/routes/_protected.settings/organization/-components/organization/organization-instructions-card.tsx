import { useId, useRef, useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { MarkdownHybridEditor } from "@stll/markdown-editor";
import type { MarkdownHybridEditorHandle } from "@stll/markdown-editor";
import { Button } from "@stll/ui/button";

import { useBlockingSubmission } from "@/components/blocking-form";
import { isSafeMarkdownPreviewImageSrc } from "@/components/markdown-preview.logic";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { UnsavedWorkDialog } from "@/components/unsaved-work-dialog";
import { usePermissions } from "@/hooks/use-permissions";
import { useUnsavedWork } from "@/hooks/use-unsaved-work";
import { useFormatter } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { openIsolatedWindow } from "@/lib/open-isolated-window";
import { queryView } from "@/lib/query-view.logic";
import { resourceMutation } from "@/lib/workspace-realtime";
import {
  organizationSettingsKeys,
  organizationSettingsOptions,
} from "@/queries/organization-settings";
import type { OrganizationSettings } from "@/queries/organization-settings";
import { useSettingsMutation } from "@/routes/_protected.settings/organization/-hooks/use-settings-mutation";

import {
  ORGANIZATION_INSTRUCTIONS_ACTIONS_CLASS,
  OrganizationInstructionsCardFrame,
  OrganizationInstructionsCardPending,
} from "./organization-instructions-card.pending";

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
    return <QueryViewFeedback view={view} />;
  }
  return (
    <>
      <QueryViewFeedback view={view} />
      <OrganizationInstructionsEditor
        key={activeOrganizationId}
        settings={view.items}
      />
    </>
  );
};

const OrganizationInstructionsEditor = ({
  settings,
}: {
  settings: OrganizationSettings;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const headingId = useId();
  const descriptionId = useId();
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
  const blocker = useUnsavedWork({
    surface: "ai-provider-settings",
    guard: "confirm-navigation",
    isDirty: canEdit && dirty,
  });
  const queryClient = useQueryClient();
  const saveSetting = resourceMutation({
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
    mutationFn: saveSetting,
    declaredWriteScope: organizationSettingsKeys.all,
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

  const submission = useBlockingSubmission({
    busy: mutation.isPending,
    onSubmit: async () => {
      const next = editor.current?.captureForSave() ?? draft;
      setDraft(next);
      if (next.length > settings.aiInstructionsMaxLength) {
        setEditorRevision((revision) => revision + 1);
        return;
      }
      await mutation.submit(next);
    },
  });

  const resolveInstructionsSaveDisabledReason = () => {
    if (submission.pending) {
      return t("common.saving");
    }
    if (tooLong) {
      return t("organization.aiInstructions.tooLong", {
        maxLength: format.number(settings.aiInstructionsMaxLength),
      });
    }
    return t("common.noChangesToSave");
  };

  return (
    <>
      <OrganizationInstructionsCardFrame
        lengthLine={t("organization.aiInstructions.characterCount", {
          count: format.number(characterCount),
          maxLength: format.number(settings.aiInstructionsMaxLength),
        })}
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
            readOnly={!canEdit || submission.pending}
          />
        }
        headingId={headingId}
      >
        {tooLong && (
          <p role="alert" className="text-destructive text-xs">
            {t("organization.aiInstructions.tooLong", {
              maxLength: format.number(settings.aiInstructionsMaxLength),
            })}
          </p>
        )}
        {canEdit && (
          <div className={ORGANIZATION_INSTRUCTIONS_ACTIONS_CLASS}>
            <Button
              size="sm"
              loading={submission.pending}
              disabled={!dirty || tooLong || submission.pending}
              disabledReason={resolveInstructionsSaveDisabledReason()}
              onClick={submission.submit}
            >
              {t("common.save")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={draft.length === 0 || submission.pending}
              disabledReason={
                submission.pending
                  ? t("common.saving")
                  : t("common.noTextToRemove")
              }
              onClick={() => {
                editor.current?.resetMarkdown("");
                setDraft("");
              }}
            >
              {t("common.remove")}
            </Button>
          </div>
        )}
      </OrganizationInstructionsCardFrame>
      <UnsavedWorkDialog blocker={blocker} />
    </>
  );
};
