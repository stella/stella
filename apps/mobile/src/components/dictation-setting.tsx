import { Suspense, use, useState, useTransition } from "react";
import type { ReactNode } from "react";

import type { Result } from "better-result";
import { View } from "react-native";
import { useTranslations } from "use-intl";

import {
  DESKTOP_DICTATION_CLEANUP_STYLES,
  DESKTOP_DICTATION_TRANSLATION_LANGUAGES,
} from "@stll/api-contract/desktop-dictation-cleanup";
import type {
  DesktopDictationCleanupStyle,
  DesktopDictationTranslationLanguage,
} from "@stll/api-contract/desktop-dictation-cleanup";
import type { DesktopDictationModels } from "@stll/api-contract/desktop-dictation-transcription";
import { displayLanguageName } from "@stll/locales";
import type { DictationCitationForm } from "@stll/transcript/citations";
import { DottedDetail } from "@stll/ui/dotted-detail";
import { Text } from "@stll/ui/text";

import { DictationLearnedSetting } from "@/components/dictation-learned-setting";
import { PickerRow } from "@/components/picker-row";
import { SettingChoices, SettingFold } from "@/components/setting-choices";
import { SettingSwitch } from "@/components/setting-switch";
import { SettingsCard, SettingsTitle } from "@/components/settings-card";
import type { AccessTokenSource, StoredSession } from "@/connection/session";
import { CheckIcon } from "@/icons.gen";
import { deviceAccountStore } from "@/native/account-store";
import { DICTATION_ROUTE_AVAILABLE } from "@/native/dictation-device";
import {
  setKeyboardCloudModels,
  setKeyboardMicrophone,
} from "@/native/keyboard-dictation";
import type { ApiError } from "@/state/api-request";
import { readDictationModels } from "@/state/dictation";
import { modelChoice, modelDisclosure } from "@/state/dictation-disclosure";
import type { ModelChoice } from "@/state/dictation-disclosure";
import {
  DEFAULT_DICTATION_PREFERENCES,
  needsModelPicker,
  shownModel,
  writeDictationPreferences,
} from "@/state/dictation-preferences";
import type {
  DictationMicrophone,
  DictationPreferences,
} from "@/state/dictation-preferences";
import {
  pullDictationPreferences,
  pushDictationPreferences,
} from "@/state/dictation-preferences-sync";
import { useUiColors } from "@/theme";

/**
 * How this account dictates on this phone: the model, with where it runs and
 * whether its provider keeps the audio said beside it, whether stella AI
 * tidies the text (and while it does, in which style and language),
 * whether dictated legal citations are written in citation form, and
 * whether the iPhone's own microphone records. All are kept on the phone,
 * so the choice shows what was written, not what was tapped.
 */
export const DictationSetting = ({
  session,
  source,
}: {
  session: StoredSession;
  source: AccessTokenSource;
}) => {
  const read = async () =>
    (
      await pullDictationPreferences({
        account: session,
        fetch,
        source,
        store: deviceAccountStore,
      })
    ).unwrapOr(DEFAULT_DICTATION_PREFERENCES);
  const t = useTranslations("settings");
  const [stored, setStored] = useState(read);
  const [models] = useState(
    async () => await readDictationModels({ fetch, source }),
  );
  const [saving, startSaving] = useTransition();

  const save = (
    change: (current: DictationPreferences) => DictationPreferences,
  ) => {
    startSaving(async () => {
      const current = await stored;
      const updated = change(current);
      await writeDictationPreferences(
        deviceAccountStore,
        session,
        updated,
      ).catch(() => undefined);
      const synced = await pushDictationPreferences({
        account: session,
        fetch,
        local: updated,
        source,
        store: deviceAccountStore,
      }).catch(() => updated);
      setStored(Promise.resolve(synced));
    });
  };

  return (
    <View className="gap-5">
      <Suspense fallback={null}>
        <DictationChoices
          disabled={saving}
          models={models}
          onCitations={(citations) => {
            save((current) => ({ ...current, citations }));
          }}
          onCleanup={(cleanup) => {
            save((current) => ({ ...current, cleanup }));
          }}
          onEnabled={(enabled) => {
            save((current) => ({ ...current, enabled }));
          }}
          onMicrophone={(microphone) => {
            setKeyboardMicrophone(microphone);
            save((current) => ({ ...current, microphone }));
          }}
          onModel={(choice) => {
            void (async () => {
              const offered = await models;
              if (offered.isOk()) {
                setKeyboardCloudModels(
                  offered.value.models.map(({ displayName, id }) => ({
                    id,
                    label: displayName,
                  })),
                  choice.modelId,
                );
              }
            })();
            save((current) => ({ ...current, ...choice }));
          }}
          onStyle={(style) => {
            save((current) => ({ ...current, style }));
          }}
          onTranslateTo={(translateTo) => {
            save((current) => ({ ...current, translateTo }));
          }}
          stored={stored}
          learned={
            <SettingFold title={t("dictationLearnedTitle")} last>
              {() => (
                <DictationLearnedSetting session={session} source={source} />
              )}
            </SettingFold>
          }
        />
      </Suspense>
    </View>
  );
};

const STYLE_KEYS = {
  polished: {
    title: "dictationStylePolished",
    hint: "dictationStylePolishedHint",
  },
  casual: { title: "dictationStyleCasual", hint: "dictationStyleCasualHint" },
  notes: { title: "dictationStyleNotes", hint: "dictationStyleNotesHint" },
  verbatim: {
    title: "dictationStyleVerbatim",
    hint: "dictationStyleVerbatimHint",
  },
} as const satisfies Record<
  DesktopDictationCleanupStyle,
  { title: string; hint: string }
>;

const DictationChoices = ({
  learned,
  disabled,
  models,
  onCitations,
  onCleanup,
  onEnabled,
  onMicrophone,
  onModel,
  onStyle,
  onTranslateTo,
  stored,
}: {
  disabled: boolean;
  learned: ReactNode;
  models: Promise<Result<DesktopDictationModels, ApiError>>;
  onCitations: (citations: DictationCitationForm) => void;
  onCleanup: (cleanup: boolean) => void;
  onEnabled: (enabled: boolean) => void;
  onMicrophone: (microphone: DictationMicrophone) => void;
  onModel: (choice: ModelChoice) => void;
  onStyle: (style: DesktopDictationCleanupStyle) => void;
  onTranslateTo: (
    translateTo: DesktopDictationTranslationLanguage | null,
  ) => void;
  stored: Promise<DictationPreferences>;
}) => {
  const t = useTranslations("settings");
  const preferences = use(stored);
  const offered = use(models);
  const keyboard = useTranslations("keyboardDictation");
  const showCleanup = preferences.cleanup;
  return (
    <>
      <SettingsCard>
        {showCleanup ? (
          <>
            <SettingChoices
              title={t("dictationStyle")}
              hideHintWhenOpen
              detail={t("textRecipient")}
              disabled={disabled}
              onPick={onStyle}
              hint={
                preferences.style === "polished" ? t("styleWording") : undefined
              }
              rows={DESKTOP_DICTATION_CLEANUP_STYLES.map((id) => ({
                id,
                title: t(STYLE_KEYS[id].title),
                notes: [t(STYLE_KEYS[id].hint)],
              }))}
              selected={preferences.style}
            />
            <SettingChoices
              title={t("dictationTranslate")}
              disabled={disabled}
              onPick={onTranslateTo}
              detail={[t("textRecipient"), t("dictationTranslateHint")].join(
                " ",
              )}
              rows={[
                { id: null, title: keyboard("warmOff") },
                ...DESKTOP_DICTATION_TRANSLATION_LANGUAGES.map((id) => ({
                  id,
                  title: displayLanguageName(id),
                })),
              ]}
              selected={preferences.translateTo}
            />
          </>
        ) : null}

        <SettingSwitch
          variant="settings"
          last
          title={t("dictationEnabled")}
          checked={preferences.enabled}
          disabled={disabled}
          onCheckedChange={onEnabled}
        />
      </SettingsCard>
      <SettingsCard title={t("formatting")}>
        <SettingSwitch
          variant="settings"
          title={t("cleanupTitle")}
          detail={[t("cleanupDetail"), t("cleanupPrivacy")].join(" ")}
          hint={t("cleanupRecipient")}
          checked={preferences.cleanup}
          disabled={disabled}
          onCheckedChange={onCleanup}
        />
        <SettingSwitch
          variant="settings"
          title={t("dictationCitations")}
          detail={t("dictationCitationsHint")}
          hint={t("citationExample")}
          checked={preferences.citations === "written"}
          disabled={disabled}
          onCheckedChange={(checked) =>
            onCitations(checked ? "written" : "as-dictated")
          }
        />

        {learned}
      </SettingsCard>
      <SettingsCard>
        {DICTATION_ROUTE_AVAILABLE ? (
          <SettingSwitch
            variant="settings"
            title={t("dictationBuiltInMicrophone")}
            hint={t("headphones")}
            detail={t("dictationBuiltInMicrophoneHint")}
            checked={preferences.microphone === "built-in"}
            disabled={disabled}
            onCheckedChange={(checked) =>
              onMicrophone(checked ? "built-in" : "system")
            }
          />
        ) : null}
        <TranscriptionSetting
          preferences={preferences}
          offered={offered}
          disabled={disabled}
          onModel={onModel}
        />
      </SettingsCard>
    </>
  );
};

const TranscriptionSetting = ({
  preferences,
  offered,
  disabled,
  onModel,
}: {
  preferences: DictationPreferences;
  offered: Result<DesktopDictationModels, ApiError>;
  disabled: boolean;
  onModel: (choice: ModelChoice) => void;
}) => {
  const t = useTranslations("settings");
  const ui = useUiColors();
  const automatic = useTranslations("keyboard")("languageAuto");

  const list = offered.isOk() ? offered.value.models : [];
  // A picked model with no row, the list unreadable or the model withdrawn,
  // is still what a dictation names, so it keeps a row of its own, named by
  // its id; a withdrawn one says so until another is picked.
  const { selected, standing } = shownModel(
    preferences,
    offered.isOk() ? list : null,
  );
  const defaultId = offered.isOk() ? offered.value.defaultModelId : null;
  const fallback = list.find((model) => model.id === defaultId);
  const effective = selected ?? defaultId;
  const unknownProvider = t("unknownModelProvider");
  let modelNote = offered.isOk() ? null : t("dictationModelsUnavailable");
  if (standing === "withdrawn") {
    modelNote = t("dictationModelWithdrawnHint");
  }
  const pickable = needsModelPicker(list, defaultId, selected);
  const option = (
    model: DesktopDictationModels["models"][number] | undefined,
    title: string,
  ) => ({
    notes: [
      ...(model?.provider && !model.retainsData && model.provider !== title
        ? [model.provider]
        : []),
      ...(model?.outsideRegion === true
        ? [t("dictationModelOutsideRegion")]
        : []),
    ],
    ...modelDisclosure(model, null, unknownProvider),
  });
  const saved = modelDisclosure(undefined, preferences, unknownProvider);
  const rows = [
    {
      id: null,
      title: fallback
        ? [automatic, fallback.displayName].join(" · ")
        : automatic,
      ...option(fallback, fallback?.displayName ?? automatic),
      choice: modelChoice(null),
    },
    ...list.map((model) => ({
      id: model.id,
      title: model.displayName,
      choice: modelChoice(model),
      ...option(model, model.displayName),
    })),
    ...(standing !== "listed" && selected !== null
      ? [
          {
            id: selected,
            title: selected,
            choice: null,
            notes: [
              ...(standing === "withdrawn"
                ? [t("dictationModelWithdrawn")]
                : []),
              ...(saved.outsideRegion
                ? [t("dictationModelOutsideRegion")]
                : []),
            ],
            ...saved,
          },
        ]
      : []),
  ];

  const current = rows.find((row) => row.id === selected);
  const title = selected === null ? automatic : (current?.title ?? automatic);
  const single = rows.find((row) => row.id === effective);
  const shown = single?.title ?? title;
  return (
    <>
      <SettingFold
        last
        title={t("dictationTranscription")}
        value={pickable ? title : shown}
        disabled={disabled}
        hint={t("audioServer")}
      >
        {(close) => (
          <>
            {pickable ? (
              <View accessibilityRole="radiogroup" className="-mx-3">
                {rows.map((row, index) => (
                  <PickerRow
                    accessibilityRole="radio"
                    accessibilityState={{
                      selected: row.id === selected,
                      disabled,
                    }}
                    disabled={disabled}
                    key={row.id ?? "default"}
                    onPress={() => {
                      close();
                      if (row.choice) {
                        onModel(row.choice);
                      }
                    }}
                    last={index === rows.length - 1}
                  >
                    <View className="flex-1 gap-0.5">
                      <SettingsTitle>{row.title}</SettingsTitle>
                      {row.retention || row.notes.length === 0 ? null : (
                        <Text variant="caption">{row.notes.join(" · ")}</Text>
                      )}
                      {row.retention ? (
                        <View className="flex-row items-start gap-2">
                          <View className="bg-warning mt-1.5 size-2 rounded-full" />
                          <View className="flex-1 gap-0.5">
                            <Text variant="caption">
                              {t("retentionShort", { provider: row.retention })}
                            </Text>
                            {row.notes.length === 0 ? null : (
                              <Text variant="caption">
                                {row.notes.join(" · ")}
                              </Text>
                            )}
                          </View>
                        </View>
                      ) : null}
                    </View>
                    {row.id === selected ? (
                      <CheckIcon color={ui.foreground} size={18} />
                    ) : null}
                  </PickerRow>
                ))}
              </View>
            ) : null}
            {current?.retention ? null : (
              <Text variant="caption">{t("dictationAudioStorage")}</Text>
            )}
          </>
        )}
      </SettingFold>
      <View className="px-4">
        {current?.outsideRegion ? (
          <Text variant="caption">{t("dictationModelOutsideRegion")}</Text>
        ) : null}
        {current?.retention ? (
          <AudioStorageNote provider={current.retention} />
        ) : null}
        {modelNote === null ? null : <Text variant="caption">{modelNote}</Text>}
      </View>
    </>
  );
};

const AudioStorageNote = ({ provider }: { provider: string }) => {
  const t = useTranslations("settings");
  return (
    <View accessibilityRole="alert" className="flex-row items-start gap-2">
      <View className="bg-warning mt-5 size-2 rounded-full" />
      <View className="flex-1">
        <DottedDetail
          size="settings"
          title={t("dictationRetainsTitle", { provider })}
          detail={t("dictationModelRetainsWarning", { provider })}
        >
          {t("dictationRetainsTitle", { provider })}
        </DottedDetail>
      </View>
    </View>
  );
};
