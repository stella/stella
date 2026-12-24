import { useState } from "react";

import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { documentNamePatternProblem } from "@stll/api-contract/document-name";
import { Button } from "@stll/ui/button";
import { useDebouncedValue } from "@stll/ui/effects";
import { Field, FieldLabel } from "@stll/ui/field";
import { Input } from "@stll/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { SwitchField } from "@stll/ui/switch";

import { DocumentNamePatternField } from "@/components/document-name-pattern-field";
import { MatterNumberPreview } from "@/components/matter-number-preview.pending";
import {
  QueryViewFeedback,
  SettledQueryViewFeedback,
} from "@/components/query-view-feedback";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { unwrapApiResponse } from "@/lib/errors/api";
import {
  organizationSettingsKeys,
  organizationSettingsOptions,
} from "@/lib/organization/settings-queries";
import { queryView } from "@/lib/query-view.logic";
import { resourceMutation, useResourceQuery } from "@/lib/workspace-realtime";
import {
  MatterNumberingCardFrame,
  MatterNumberingCardPending,
  MatterNumberPreviewPending,
} from "@/routes/_protected.settings/organization/-components/organization/matter-numbering-card.pending";
import { SETTINGS_SAVE_ORDER } from "@/routes/_protected.settings/organization/-hooks/settings-save-order.logic";
import { useSettingsMutation } from "@/routes/_protected.settings/organization/-hooks/use-settings-mutation";

const PATTERN_PRESETS = [
  { value: "{SEQ}", key: "sequential" as const },
  { value: "{YYYY}/{SEQ}", key: "yearSequential" as const },
  {
    value: "{YYYY}-{MM}/{SEQ}",
    key: "yearMonthSequential" as const,
  },
] as const;

const PADDING_OPTIONS = [2, 3, 4, 5, 6] as const;

export const MatterNumberingCard = () => {
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const settingsQuery = useQuery(
    organizationSettingsOptions({
      organizationId: activeOrganizationId,
      userId,
    }),
  );
  const settingsView = queryView(settingsQuery);
  const settings =
    settingsView.type === "items" ? settingsView.items : undefined;

  if (settingsView.type === "pending") {
    return <MatterNumberingCardPending />;
  }
  if (!settings) {
    return <QueryViewFeedback view={settingsView} />;
  }

  return (
    <>
      <QueryViewFeedback view={settingsView} />
      <MatterNumberingCardBody
        // A new organization mounts a new body, so its preview never starts
        // from the last organization's number.
        key={activeOrganizationId}
        settings={settings}
      />
    </>
  );
};

type MatterNumberingSettings = {
  documentNamePattern: string | null;
  matterNumberPattern: string;
  matterNumberPadding: number;
  matterNumberingEnabled: boolean;
};

type MatterNumberingUpdate = Partial<
  Pick<MatterNumberingSettings, "documentNamePattern">
> &
  (
    | Pick<
        MatterNumberingSettings,
        "matterNumberPattern" | "matterNumberPadding"
      >
    | { matterNumberPattern?: never; matterNumberPadding?: never }
  );

/**
 * A field that shows the stored value until it is edited. The edit outlives
 * reads of other values and ends once the stored value catches up with it.
 */
const useStoredDraft = <TValue extends string | number>(stored: TValue) => {
  const [draft, setDraft] = useState<{ value: TValue } | null>(null);
  const openDraft = draft?.value === stored ? null : draft;
  if (draft !== openDraft) {
    setDraft(openDraft);
  }
  const edit = (value: TValue) => setDraft({ value });
  return [draft === null ? stored : draft.value, edit] as const;
};

const MatterNumberingCardBody = ({
  settings,
}: {
  settings: MatterNumberingSettings;
}) => {
  const t = useTranslations();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const queryClient = useQueryClient();

  const [pattern, setPattern] = useStoredDraft(settings.matterNumberPattern);
  const [padding, setPadding] = useStoredDraft(settings.matterNumberPadding);
  // Empty leaves uploaded names alone.
  const [namePattern, setNamePattern] = useStoredDraft(
    settings.documentNamePattern ?? "",
  );
  const namePatternProblem =
    namePattern === "" ? null : documentNamePatternProblem(namePattern);
  const [customChosen, setCustomChosen] = useState(false);
  const isCustom =
    customChosen || !PATTERN_PRESETS.some((preset) => preset.value === pattern);
  const debouncedPattern = useDebouncedValue(pattern, 300);
  const debouncedPadding = useDebouncedValue(padding, 300);
  const previewQuery = useResourceQuery({
    resourceReads: {
      resources: [RESOURCE_TYPE.ORGANIZATION, RESOURCE_TYPE.NUMBER_SERIES],
      scope: {
        type: "organization",
        organizationId: activeOrganizationId,
      },
    },
    queryKey: [
      ...organizationSettingsKeys.byOrganization(activeOrganizationId),
      "matter-number-preview",
      debouncedPattern,
      debouncedPadding,
    ],
    queryFn: async ({ signal }) =>
      unwrapApiResponse(
        await api["organization-settings"].preview.post(
          {
            matterNumberPattern: debouncedPattern,
            matterNumberPadding: debouncedPadding,
          },
          { fetch: { signal } },
        ),
      ),
    // A new pattern keeps the last number in the chip until its own
    // preview arrives, so typing never empties the row. The body is keyed by
    // organization, so the number kept is always this organization's.
    placeholderData: keepPreviousData,
  });
  const previewView = queryView(previewQuery);
  const previewData =
    previewView.type === "items" ? previewView.items : undefined;
  const preview = previewData?.preview ?? null;

  const numberingToggle = useSettingsMutation({
    exceptionScope: {
      type: "handler",
      handlerId: "MatterNumberingCardBody.numberingToggle.useSettingsMutation",
    },
    mutationFn: resourceMutation({
      mutation: "updateOrganizationSettings",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async (enabled: boolean) =>
        unwrapApiResponse(
          await api["organization-settings"].post({
            matterNumberingEnabled: enabled,
          }),
        ),
    }),
    saveOrder: SETTINGS_SAVE_ORDER.organizationSettings,
    successToast: { title: t("success.matterNumberingUpdated") },
    errorToast: { title: t("errors.actionFailed") },
  });

  const saveNumbering = resourceMutation({
    mutation: "updateOrganizationSettings",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (next: MatterNumberingUpdate) =>
      unwrapApiResponse(await api["organization-settings"].post(next)),
  });
  const updateMutation = useSettingsMutation({
    exceptionScope: {
      type: "handler",
      handlerId: "MatterNumberingCardBody.updateMutation.useSettingsMutation",
    },
    mutationFn: saveNumbering,
    // The saved values are stored before the fields unlock, so an edit made
    // while they are read back is compared with them.
    onSuccess: (_, next) => {
      queryClient.setQueryData(
        organizationSettingsOptions({
          organizationId: activeOrganizationId,
          userId,
        }).queryKey,
        (current) =>
          current === undefined ? current : { ...current, ...next },
      );
    },
    saveOrder: SETTINGS_SAVE_ORDER.organizationSettings,
    successToast: { title: t("success.matterNumberingUpdated") },
    errorToast: { title: t("errors.actionFailed") },
  });

  const selectedPreset = isCustom ? "custom" : pattern;
  const saving = updateMutation.isPending;
  const storedNamePattern = namePattern === "" ? null : namePattern;
  // The number format is one value to the server, so its pattern and padding go
  // together. An unedited part is left out, so a save never writes back an
  // older read of it.
  const update: MatterNumberingUpdate = {
    ...((pattern !== settings.matterNumberPattern ||
      padding !== settings.matterNumberPadding) && {
      matterNumberPattern: pattern,
      matterNumberPadding: padding,
    }),
    ...(storedNamePattern !== settings.documentNamePattern && {
      documentNamePattern: storedNamePattern,
    }),
  };
  const unchanged = Object.keys(update).length === 0;
  const saveDisabledReason = () => {
    if (saving) {
      return t("common.saving");
    }
    return namePatternProblem === null
      ? t("common.noChangesToSave")
      : t("organization.documentNaming.invalid");
  };

  return (
    <MatterNumberingCardFrame
      numberingToggle={
        <SwitchField
          checked={settings.matterNumberingEnabled}
          description={t("organization.matterNumber.showInTitleDescription")}
          disabled={numberingToggle.isPending}
          disabledReason={t("common.saving")}
          label={t("organization.matterNumber.showInTitle")}
          onCheckedChange={(checked) => {
            numberingToggle.mutate(checked);
          }}
        />
      }
      pattern={
        <Field>
          <FieldLabel>{t("organization.matterNumber.pattern")}</FieldLabel>
          <Select
            disabled={saving}
            onValueChange={(val) => {
              if (!val) {
                return;
              }

              if (val === "custom") {
                setCustomChosen(true);
                return;
              }

              setCustomChosen(false);
              setPattern(val);
            }}
            value={selectedPreset}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {[
                ...PATTERN_PRESETS.map((p) => (
                  <SelectItem key={p.value} value={p.value}>
                    {t(`organization.matterNumber.presets.${p.key}`)}
                  </SelectItem>
                )),
                <SelectItem key="custom" value="custom">
                  {t("common.custom")}
                </SelectItem>,
              ]}
            </SelectPopup>
          </Select>
        </Field>
      }
      customPattern={
        isCustom && (
          <Field>
            <Input
              aria-label={t("organization.matterNumber.pattern")}
              disabled={saving}
              onChange={(e) => {
                // Typing a preset's own pattern keeps the field open.
                setCustomChosen(true);
                setPattern(e.target.value);
              }}
              placeholder="{YYYY}/{SEQ}"
              value={pattern}
            />
            <p className="text-muted-foreground text-xs">
              {t("organization.matterNumber.tokenHelp")}
            </p>
          </Field>
        )
      }
      padding={
        <Field>
          <FieldLabel>{t("organization.matterNumber.padding")}</FieldLabel>
          <Select
            disabled={saving}
            onValueChange={(val) => {
              if (val) {
                setPadding(Number(val));
              }
            }}
            value={String(padding)}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {PADDING_OPTIONS.map((p) => (
                <SelectItem key={p} value={String(p)}>
                  {p}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <p className="text-muted-foreground text-xs">
            {t("organization.matterNumber.paddingDescription")}
          </p>
        </Field>
      }
      preview={
        <>
          {previewView.type === "pending" ? (
            <MatterNumberPreviewPending />
          ) : (
            preview && (
              <MatterNumberPreview
                label={t("organization.matterNumber.nextPreview")}
              >
                {preview}
              </MatterNumberPreview>
            )
          )}
          <SettledQueryViewFeedback view={previewView} />
        </>
      }
      documentNaming={
        <DocumentNamePatternField
          disabled={saving}
          onChange={setNamePattern}
          problem={namePatternProblem}
          value={namePattern}
        />
      }
      save={
        <Button
          className="self-start"
          disabled={saving || unchanged || namePatternProblem !== null}
          disabledReason={saveDisabledReason()}
          loading={saving}
          onClick={() => updateMutation.mutate(update)}
          size="sm"
        >
          {t("common.saveChanges")}
        </Button>
      }
    />
  );
};
